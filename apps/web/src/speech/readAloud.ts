import type { ScopedThreadRef } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import { prepareReadAloudMath } from "./readAloudMath";
import {
  createEnvironmentReadAloud,
  createReadAloudController,
  EMPTY_READ_ALOUD_PROGRESS,
  type ReadAloudGenerationUpdate,
  type ReadAloudProgress,
  type SpeechPlayback,
  type SpokenWord,
} from "@t3tools/client-runtime/read-aloud";
import { spokenWordAt } from "@t3tools/shared/read-aloud";
import { readPreparedConnection } from "../state/session";
import { toastManager } from "../components/ui/toast";
import { canCapturePlayback, playbackLevels } from "./playbackLevels";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

export interface ReadAloudOrigin {
  readonly threadRef: ScopedThreadRef;
  readonly routeThreadKey: string;
}

const originById = new Map<string, ReadAloudOrigin>();

export function setReadAloudOrigin(id: string, origin: ReadAloudOrigin) {
  originById.set(id, origin);
  if (originById.size > 32) {
    const oldest = originById.keys().next().value;
    if (oldest !== undefined) originById.delete(oldest);
  }
}

export function getReadAloudOrigin(id: string | null | undefined): ReadAloudOrigin | null {
  if (!id) return null;
  return originById.get(id) ?? null;
}

export interface CachedReadAloudAudio {
  readonly key: string;
  readonly text: string;
  readonly blob: Blob;
  readonly objectUrl: string;
  readonly durationSeconds: number | null;
}

const MAX_AUDIO_CACHE_ENTRIES = 8;

export function createReadAloudAudioCache(maxEntries = MAX_AUDIO_CACHE_ENTRIES) {
  const entries = new Map<string, CachedReadAloudAudio>();

  const get = (key: string): CachedReadAloudAudio | undefined => {
    const existing = entries.get(key);
    if (!existing) return undefined;
    // Refresh LRU recency.
    entries.delete(key);
    entries.set(key, existing);
    return existing;
  };

  const set = (input: {
    readonly key: string;
    readonly text: string;
    readonly blob: Blob;
    readonly durationSeconds: number | null;
    readonly existingObjectUrl?: string;
  }): CachedReadAloudAudio => {
    const previous = entries.get(input.key);
    if (previous) {
      if (previous.objectUrl !== input.existingObjectUrl) {
        URL.revokeObjectURL(previous.objectUrl);
      }
      entries.delete(input.key);
    }
    const objectUrl = input.existingObjectUrl ?? URL.createObjectURL(input.blob);
    const entry: CachedReadAloudAudio = {
      key: input.key,
      text: input.text,
      blob: input.blob,
      objectUrl,
      durationSeconds: input.durationSeconds,
    };
    entries.set(input.key, entry);
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = entries.get(oldestKey);
      entries.delete(oldestKey);
      if (oldest) URL.revokeObjectURL(oldest.objectUrl);
    }
    return entry;
  };

  const clear = () => {
    for (const entry of entries.values()) {
      URL.revokeObjectURL(entry.objectUrl);
    }
    entries.clear();
  };

  const size = () => entries.size;

  return { get, set, clear, size };
}

export const readAloudAudioCache = createReadAloudAudioCache(MAX_AUDIO_CACHE_ENTRIES);

export function readAloudAudioCacheKey(id: string, provider: string, voice: string): string {
  return `${id}:${provider}:${voice}`;
}

function formatDurationCompact(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/** Subtle two-tone chime when Notify-when-ready finishes preparing speech. */
function playReadyChime() {
  try {
    const AudioCtx =
      window.AudioContext ??
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [587.33, 880]; // D5 -> A5
    notes.forEach((freq, index) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + index * 0.085);
      gain.gain.setValueAtTime(0.0001, now + index * 0.085);
      gain.gain.exponentialRampToValueAtTime(0.055, now + index * 0.085 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + index * 0.085 + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + index * 0.085);
      osc.stop(now + index * 0.085 + 0.17);
    });
    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 450);
  } catch {
    // AudioContext may be unavailable or blocked before user gesture.
  }
}

function systemPlayback(
  text: string,
  voice: string,
  speed: number,
  language: string,
): SpeechPlayback {
  if (!("speechSynthesis" in window))
    throw new Error("System voices are not available in this browser.");
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = speed;
  if (language !== "auto") utterance.lang = language;
  utterance.voice = speechSynthesis.getVoices().find((entry) => entry.voiceURI === voice) ?? null;
  let done: () => void = () => {};
  let reject: (error: Error) => void = () => {};
  const finished = new Promise<void>((resolve, fail) => {
    done = resolve;
    reject = fail;
  });
  utterance.onend = done;
  utterance.onerror = () => reject(new Error("The system voice could not read this response."));
  const listeners = new Set<(word: SpokenWord | null) => void>();
  // Some voices, such as Chrome's network voices, send no boundaries; those read unhighlighted.
  utterance.onboundary = (event) => {
    if (event.name !== "word") return;
    const word = spokenWordAt(text, event.charIndex);
    for (const listener of listeners) listener(word);
  };
  let started = false;
  return {
    play: async () => {
      if (started) speechSynthesis.resume();
      else {
        started = true;
        speechSynthesis.resume();
        speechSynthesis.speak(utterance);
      }
    },
    pause: () => speechSynthesis.pause(),
    stop: () => {
      utterance.onerror = null;
      speechSynthesis.cancel();
      done();
    },
    finished,
    words: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// Each one moves the media clock or starts or stops it.
const CLOCK_EVENTS = [
  "play",
  "playing",
  "pause",
  "seeked",
  "ratechange",
  "waiting",
  "timeupdate",
  "progress",
  "loadedmetadata",
  "durationchange",
] as const;

function cachedAudioPlayback(cached: CachedReadAloudAudio, speed: number): SpeechPlayback {
  const audio = new Audio(cached.objectUrl);
  audio.preload = "auto";
  audio.defaultPlaybackRate = audio.playbackRate = speed;
  let stopped = false;

  let done: () => void = () => {};
  const finished = new Promise<void>((resolve, reject) => {
    done = resolve;
    audio.onended = () => resolve();
    audio.onerror = () => {
      if (!stopped) reject(new Error("Could not play cached speech."));
    };
  });

  const progressListeners = new Set<(progress: ReadAloudProgress) => void>();
  const generationListeners = new Set<(update: ReadAloudGenerationUpdate) => void>();

  const readDuration = (): number | null => {
    if (Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
    return cached.durationSeconds;
  };

  const emitProgress = () => {
    if (stopped) return;
    const durationSeconds = readDuration();
    const currentSeconds = audio.currentTime;
    const snapshot: ReadAloudProgress = {
      currentSeconds,
      bufferedSeconds: durationSeconds ?? currentSeconds,
      durationSeconds,
      readyToPlay: true,
      canSeek: true,
    };
    for (const listener of progressListeners) listener(snapshot);
  };

  for (const type of CLOCK_EVENTS) audio.addEventListener(type, emitProgress);
  let progressTimer: number | null = null;
  const syncProgressTimer = () => {
    const shouldRun = !stopped && !audio.paused;
    if (shouldRun && progressTimer === null) {
      progressTimer = window.setInterval(emitProgress, 120);
    } else if (!shouldRun && progressTimer !== null) {
      window.clearInterval(progressTimer);
      progressTimer = null;
    }
  };
  audio.addEventListener("play", syncProgressTimer);
  audio.addEventListener("pause", syncProgressTimer);
  audio.addEventListener("ended", syncProgressTimer);

  const seekSeconds = (seconds: number) => {
    if (stopped || !Number.isFinite(seconds)) return false;
    audio.currentTime = Math.max(0, seconds);
    emitProgress();
    return true;
  };

  return {
    play: () => audio.play(),
    pause: () => audio.pause(),
    stop: () => {
      stopped = true;
      if (progressTimer !== null) {
        window.clearInterval(progressTimer);
        progressTimer = null;
      }
      for (const type of CLOCK_EVENTS) audio.removeEventListener(type, emitProgress);
      audio.removeEventListener("play", syncProgressTimer);
      audio.removeEventListener("pause", syncProgressTimer);
      audio.removeEventListener("ended", syncProgressTimer);
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      progressListeners.clear();
      generationListeners.clear();
      done();
    },
    finished,
    readyToPlay: Promise.resolve(),
    seekSeconds,
    setSpeed: (nextSpeed) => {
      audio.defaultPlaybackRate = audio.playbackRate = nextSpeed;
    },
    levels: (listener) => (canCapturePlayback(audio) ? playbackLevels(audio, listener) : () => {}),
    subscribeProgress: (listener) => {
      progressListeners.add(listener);
      const durationSeconds = readDuration();
      listener({
        ...EMPTY_READ_ALOUD_PROGRESS,
        currentSeconds: audio.currentTime,
        bufferedSeconds: durationSeconds ?? audio.currentTime,
        durationSeconds,
        readyToPlay: true,
        canSeek: true,
      });
      return () => {
        progressListeners.delete(listener);
      };
    },
    subscribeGeneration: (listener) => {
      generationListeners.add(listener);
      listener({
        phase: "ready",
        audioDone: true,
        durationSeconds: readDuration(),
      });
      return () => {
        generationListeners.delete(listener);
      };
    },
  };
}

const environmentReadAloud = createEnvironmentReadAloud({
  connection: readPreparedConnection,
  run: (effect, signal) => runEnvironmentSpeech(effect, signal && { signal }),
});

export const warmReadAloud = environmentReadAloud.warm;

export const readAloudController = createReadAloudController(
  async (text, settings, signal, from, options) => {
    if (settings.provider === "system")
      return systemPlayback(text, settings.voice, settings.speed, settings.language);

    const cacheKey =
      options?.id && options.isFullMessage !== false && from === undefined
        ? readAloudAudioCacheKey(options.id, settings.provider, settings.voice)
        : null;
    if (cacheKey) {
      const cached = readAloudAudioCache.get(cacheKey);
      if (cached && cached.text === text) {
        return cachedAudioPlayback(cached, settings.speed);
      }
    }

    const speech = await environmentReadAloud.start(text, settings, signal, from, options);
    const audio = new Audio();
    // CORS mode, like the environment's API requests, so the waveform can read what plays.
    audio.crossOrigin = "anonymous";
    audio.defaultPlaybackRate = audio.playbackRate = speech.rate(settings.speed);
    // Where in the speech the element's audio starts, once a seek opened it again.
    let opensAt = 0;
    let blobUrl: string | null = null;
    let blobUrlOwnedByCache = false;
    let srcAssigned = false;
    let stopped = false;
    let readyFlag = false;
    let cacheFetchStarted = false;
    const holdDownloadAbort = new AbortController();

    const assignLiveSrc = () => {
      if (srcAssigned) return;
      srcAssigned = true;
      audio.src = speech.url;
    };

    let done: () => void = () => {};
    const finished = new Promise<void>((resolve, reject) => {
      done = resolve;
      audio.onended = () => resolve();
      audio.onerror = () => {
        if (!stopped) reject(new Error("Could not play the generated speech."));
      };
    });

    const progressListeners = new Set<(progress: ReadAloudProgress) => void>();
    const generationListeners = new Set<(update: ReadAloudGenerationUpdate) => void>();
    let latestGeneration: ReadAloudGenerationUpdate = { phase: "generating" };

    // Safari cannot capture the audio element's output, so the meter follows the loudness the
    // environment measured instead.
    const measured = !canCapturePlayback(audio);

    const readBufferedSeconds = () => {
      let elementBuffered = 0;
      for (let i = 0; i < audio.buffered.length; i++) {
        elementBuffered = Math.max(elementBuffered, opensAt + audio.buffered.end(i));
      }
      const meta = timed.getMeta();
      return Math.max(elementBuffered, meta.bufferedSeconds);
    };

    const readDurationSeconds = (): number | null => {
      const meta = timed.getMeta();
      if (meta.durationSeconds !== null && Number.isFinite(meta.durationSeconds)) {
        return meta.durationSeconds;
      }
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        return opensAt + audio.duration;
      }
      return null;
    };

    const emitProgress = () => {
      if (stopped) return;
      const currentSeconds = srcAssigned ? opensAt + audio.currentTime : 0;
      const bufferedSeconds = readBufferedSeconds();
      const durationSeconds = readDurationSeconds();
      const snapshot: ReadAloudProgress = {
        currentSeconds,
        bufferedSeconds:
          durationSeconds !== null ? Math.max(bufferedSeconds, durationSeconds) : bufferedSeconds,
        durationSeconds,
        readyToPlay: readyFlag,
        canSeek: true,
      };
      for (const listener of progressListeners) listener(snapshot);
    };

    const cacheCompletedAudioInBackground = (durationSeconds: number | null) => {
      if (!cacheKey || cacheFetchStarted || options?.hold) return;
      cacheFetchStarted = true;
      void fetch(speech.url, { credentials: "same-origin" })
        .then(async (response) => {
          if (!response.ok) return;
          const blob = await response.blob();
          if (blob.size <= 0) return;
          readAloudAudioCache.set({
            key: cacheKey,
            text,
            blob,
            durationSeconds: durationSeconds ?? readDurationSeconds(),
          });
        })
        .catch(() => {
          // Caching is best-effort; never interrupt active playback.
        });
    };

    const timed = speech.timedWords(
      () => ({
        seconds: srcAssigned ? opensAt + audio.currentTime : 0,
        rate: audio.playbackRate,
        playing: srcAssigned && !audio.paused,
      }),
      measured,
      (meta) => {
        if (stopped) return;
        const phase = meta.audioDone
          ? readyFlag
            ? ("ready" as const)
            : ("buffering" as const)
          : ("generating" as const);
        latestGeneration = {
          phase,
          ...(meta.totalChunks !== undefined ? { totalChunks: meta.totalChunks } : {}),
          ...(meta.completedChunks !== undefined ? { completedChunks: meta.completedChunks } : {}),
          bufferedSeconds: meta.bufferedSeconds,
          durationSeconds: meta.durationSeconds,
          audioDone: meta.audioDone,
          failed: meta.failed,
        };
        if (meta.audioDone && !meta.failed) {
          cacheCompletedAudioInBackground(meta.durationSeconds);
        }
        for (const listener of generationListeners) listener(latestGeneration);
        emitProgress();
      },
    );

    const onClockEvent = () => {
      timed.refresh();
      emitProgress();
    };
    for (const type of CLOCK_EVENTS) audio.addEventListener(type, onClockEvent);

    let progressTimer: number | null = null;
    const syncProgressTimer = () => {
      const shouldRun = !stopped && srcAssigned && !audio.paused;
      if (shouldRun && progressTimer === null) {
        progressTimer = window.setInterval(emitProgress, 120);
      } else if (!shouldRun && progressTimer !== null) {
        window.clearInterval(progressTimer);
        progressTimer = null;
      }
    };
    audio.addEventListener("play", syncProgressTimer);
    audio.addEventListener("pause", syncProgressTimer);
    audio.addEventListener("ended", syncProgressTimer);

    // In Notify-when-ready mode (`hold`), buffer the completed MP3 into an in-memory Blob URL so
    // playback is instant, exact duration is known, scrubbing is instant, and server TTL never expires it.
    let readyToPlay: Promise<void> | undefined;
    if (options?.hold) {
      readyToPlay = (async () => {
        const response = await fetch(speech.url, {
          signal: AbortSignal.any([signal, holdDownloadAbort.signal]),
          credentials: "same-origin",
        });
        if (!response.ok) {
          throw new Error("Could not prepare the generated speech.");
        }
        const blob = await response.blob();
        if (stopped || signal.aborted || holdDownloadAbort.signal.aborted) return;
        blobUrl = URL.createObjectURL(blob);
        srcAssigned = true;
        audio.src = blobUrl;
        audio.preload = "auto";
        await new Promise<void>((resolve) => {
          if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
            resolve();
            return;
          }
          const finish = () => {
            audio.removeEventListener("loadedmetadata", finish);
            audio.removeEventListener("error", finish);
            window.clearTimeout(timeout);
            resolve();
          };
          const timeout = window.setTimeout(finish, 1500);
          audio.addEventListener("loadedmetadata", finish, { once: true });
          audio.addEventListener("error", finish, { once: true });
          audio.load();
        });
        if (stopped || signal.aborted) return;
        if (cacheKey && blob.size > 0) {
          const cachedEntry = readAloudAudioCache.set({
            key: cacheKey,
            text,
            blob,
            durationSeconds: readDurationSeconds(),
            existingObjectUrl: blobUrl,
          });
          blobUrl = cachedEntry.objectUrl;
          blobUrlOwnedByCache = true;
        }
        readyFlag = true;
        emitProgress();
      })();
    } else {
      assignLiveSrc();
    }

    const seekToSeconds = (seconds: number) => {
      if (stopped || !Number.isFinite(seconds)) return false;
      const target = Math.max(0, seconds);
      if (!srcAssigned) assignLiveSrc();
      if (blobUrl || seekable(audio, target - opensAt)) {
        audio.currentTime = Math.max(0, target - opensAt);
      } else {
        // A live stream ignores seeks beyond what the browser can seek; the environment opens
        // the audio there instead.
        const playing = !audio.paused;
        opensAt = target;
        audio.src = speech.urlAt(target);
        if (playing) void audio.play().catch(() => {});
      }
      timed.refresh();
      emitProgress();
      return true;
    };

    return {
      play: () => {
        // If toggled from Notify -> Play mid-generation before Blob finished, switch seamlessly to live stream.
        if (!srcAssigned) {
          holdDownloadAbort.abort();
          assignLiveSrc();
        }
        return audio.play();
      },
      pause: () => audio.pause(),
      stop: () => {
        stopped = true;
        holdDownloadAbort.abort();
        if (progressTimer !== null) {
          window.clearInterval(progressTimer);
          progressTimer = null;
        }
        for (const type of CLOCK_EVENTS) audio.removeEventListener(type, onClockEvent);
        audio.removeEventListener("play", syncProgressTimer);
        audio.removeEventListener("pause", syncProgressTimer);
        audio.removeEventListener("ended", syncProgressTimer);
        timed.stop();
        speech.cancel();
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        if (blobUrl && !blobUrlOwnedByCache) {
          URL.revokeObjectURL(blobUrl);
        }
        blobUrl = null;
        progressListeners.clear();
        generationListeners.clear();
        done();
      },
      finished,
      ...(readyToPlay ? { readyToPlay } : {}),
      words: (listener) => timed.subscribe(listener),
      seek: (at) => {
        const seconds = timed.secondsAt(at);
        if (seconds === undefined) return false;
        return seekToSeconds(seconds);
      },
      seekSeconds: seekToSeconds,
      setSpeed: (speed) => {
        audio.defaultPlaybackRate = audio.playbackRate = speech.rate(speed);
        timed.refresh();
      },
      levels: (listener) =>
        measured ? timed.followLevels(listener) : playbackLevels(audio, listener),
      subscribeProgress: (listener) => {
        progressListeners.add(listener);
        listener({
          ...EMPTY_READ_ALOUD_PROGRESS,
          currentSeconds: srcAssigned ? opensAt + audio.currentTime : 0,
          bufferedSeconds: readBufferedSeconds(),
          durationSeconds: readDurationSeconds(),
          readyToPlay: readyFlag,
          canSeek: true,
        });
        return () => {
          progressListeners.delete(listener);
        };
      },
      subscribeGeneration: (listener) => {
        generationListeners.add(listener);
        listener(latestGeneration);
        return () => {
          generationListeners.delete(listener);
        };
      },
    };
  },
  getMessages,
  prepareReadAloudMath,
  {
    onReady: ({ durationSeconds }) => {
      playReadyChime();
      void getMessages().then((resolve) => {
        const title = resolve(msg("Read aloud is ready"));
        const description =
          durationSeconds !== null && durationSeconds > 0
            ? resolve(msg("{duration} ready to listen."), {
                duration: formatDurationCompact(durationSeconds),
              })
            : resolve(msg("Audio is buffered and ready to listen."));
        const toastId = toastManager.add({
          type: "info",
          title,
          description,
          actionProps: {
            children: resolve(msg("Play now")),
            onClick: () => {
              void readAloudController.resume();
              toastManager.close(toastId);
            },
          },
        });
        if (
          typeof document !== "undefined" &&
          document.hidden &&
          typeof Notification !== "undefined" &&
          Notification.permission === "granted"
        ) {
          try {
            const notification = new Notification(title, {
              body: description,
            });
            notification.onclick = () => {
              window.focus();
              void readAloudController.resume();
              notification.close();
            };
          } catch {
            // Ignore browser notification errors.
          }
        }
      });
    },
  },
);

function seekable(audio: HTMLAudioElement, seconds: number) {
  if (seconds < 0) return false;
  for (let index = 0; index < audio.seekable.length; index++)
    if (audio.seekable.start(index) <= seconds && seconds <= audio.seekable.end(index)) return true;
  return false;
}
