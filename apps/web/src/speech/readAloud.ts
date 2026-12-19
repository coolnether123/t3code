import type { ReadAloudSettings, SpeechSynthesisTimings } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import { prepareReadAloudMath } from "./readAloudMath";
import {
  createEnvironmentReadAloud,
  createReadAloudController,
  createTimedWords,
  type ReadAloudGenerationUpdate,
  type ReadAloudOrigin,
  type ReadAloudProgress,
  type SpeechPlayback,
  type SpokenWord,
} from "@t3tools/client-runtime/read-aloud";
import { spokenWordAt } from "@t3tools/shared/read-aloud";
import { readPreparedConnection } from "../state/session";
import { toastManager } from "../components/ui/toast";
import { canCapturePlayback, playbackLevels } from "./playbackLevels";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

export type { ReadAloudOrigin } from "@t3tools/client-runtime/read-aloud";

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
  const state = readAloudController.getSnapshot();
  if (state.id === id && state.origin) return state.origin;
  return originById.get(id) ?? null;
}

export interface CachedReadAloudAudio {
  readonly key: string;
  readonly text: string;
  readonly blob: Blob;
  readonly objectUrl: string;
  readonly timings?: SpeechSynthesisTimings;
  readonly durationSeconds: number | null;
}

const MAX_AUDIO_CACHE_ENTRIES = 8;

export function createReadAloudAudioCache(
  maxEntries = MAX_AUDIO_CACHE_ENTRIES,
  maxBytes = 32 * 1024 * 1024,
) {
  let bytes = 0;
  const entries = new Map<string, CachedReadAloudAudio>();

  const get = (key: string): CachedReadAloudAudio | undefined => {
    const existing = entries.get(key);
    if (!existing) return undefined;
    // Refresh LRU recency.
    entries.delete(key);
    entries.set(key, existing);
    return existing;
  };

  const set = (input: Omit<CachedReadAloudAudio, "objectUrl">) => {
    if (input.blob.size > maxBytes) return;
    const previous = entries.get(input.key);
    if (previous) {
      bytes -= previous.blob.size;
      URL.revokeObjectURL(previous.objectUrl);
      entries.delete(input.key);
    }
    const entry = { ...input, objectUrl: URL.createObjectURL(input.blob) };
    entries.set(input.key, entry);
    bytes += input.blob.size;
    while (entries.size > maxEntries || bytes > maxBytes) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = entries.get(oldestKey);
      entries.delete(oldestKey);
      if (oldest) {
        bytes -= oldest.blob.size;
        URL.revokeObjectURL(oldest.objectUrl);
      }
    }
    return entry;
  };

  const clear = () => {
    for (const entry of entries.values()) {
      URL.revokeObjectURL(entry.objectUrl);
    }
    entries.clear();
    bytes = 0;
  };

  const size = () => entries.size;

  return { get, set, clear, size, peek: (key: string) => entries.get(key) };
}

export const readAloudAudioCache = createReadAloudAudioCache(MAX_AUDIO_CACHE_ENTRIES);

export function readAloudAudioCacheKey(
  id: string,
  settings: ReadAloudSettings,
  model: string,
  synthesizedSpeed: number,
) {
  return JSON.stringify([
    id,
    settings.environmentId,
    settings.provider,
    model,
    settings.voice,
    settings.language,
    synthesizedSpeed,
  ]);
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
  signal: AbortSignal,
  id: string | undefined,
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
  const { disposeMedia } = bindMediaSession(signal, id, () => speed, false);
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
      disposeMedia();
      if (started) speechSynthesis.cancel();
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

let mediaOwner: AbortSignal | undefined;
function bindMediaSession(
  signal: AbortSignal,
  id: string | undefined,
  rate: () => number,
  seekableAudio = true,
) {
  const session = typeof navigator !== "undefined" ? navigator.mediaSession : undefined;
  const actions: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = {
    play: () => void readAloudController.resume(),
    pause: () => readAloudController.pause(),
    stop: () => readAloudController.stop(),
    seekbackward: ({ seekOffset }) => readAloudController.skipBy(-(seekOffset ?? 5)),
    seekforward: ({ seekOffset }) => readAloudController.skipBy(seekOffset ?? 5),
    seekto: ({ seekTime }) => {
      if (seekTime !== undefined) readAloudController.seekSeconds(seekTime);
    },
  };
  if (!seekableAudio) {
    delete actions.seekbackward;
    delete actions.seekforward;
    delete actions.seekto;
  }
  const syncMediaPosition = () => {
    if (!session || signal.aborted) return;
    const { durationSeconds, currentSeconds } = readAloudController.getProgress();
    if (!durationSeconds || !Number.isFinite(durationSeconds)) return;
    try {
      session.setPositionState({
        duration: durationSeconds,
        position: Math.min(durationSeconds, Math.max(0, currentSeconds)),
        playbackRate: rate(),
      });
    } catch {
      /* Some WebViews expose only transport controls. */
    }
  };
  if (!session || signal.aborted) return { syncMediaPosition, disposeMedia: () => {} };
  const transport = (enable: boolean) => {
    for (const [action, handler] of Object.entries(actions)) {
      try {
        session.setActionHandler(
          action as MediaSessionAction,
          enable
            ? (details) => {
                if (!signal.aborted) handler(details);
              }
            : null,
        );
      } catch {
        /* Each platform supports a subset of actions. */
      }
    }
  };
  const sync = () => {
    if (signal.aborted) return;
    session.playbackState =
      readAloudController.getSnapshot().status === "playing" ? "playing" : "paused";
  };
  mediaOwner = signal;
  transport(true);
  sync();
  if (typeof MediaMetadata !== "undefined")
    session.metadata = new MediaMetadata({
      title: getReadAloudOrigin(id)?.threadTitle || "T3 Code",
      artist: "T3 Code",
    });
  const unsubscribe = readAloudController.subscribe(sync);
  const unprogress = readAloudController.subscribeProgress(syncMediaPosition);
  return {
    syncMediaPosition,
    disposeMedia: () => {
      unsubscribe();
      unprogress();
      if (mediaOwner !== signal) return;
      mediaOwner = undefined;
      transport(false);
      session.metadata = null;
      session.playbackState = "none";
      try {
        session.setPositionState?.();
      } catch {
        /* Position state is optional. */
      }
    },
  };
}

export const environmentReadAloud = createEnvironmentReadAloud({
  connection: readPreparedConnection,
  run: (effect, signal) => runEnvironmentSpeech(effect, signal && { signal }),
});

export const warmReadAloud = environmentReadAloud.warm;

export const readAloudController = createReadAloudController(
  async (text, settings, signal, from, options) => {
    if (settings.provider === "system")
      return systemPlayback(
        text,
        settings.voice,
        settings.speed,
        settings.language,
        signal,
        options?.id,
      );

    const voice = await environmentReadAloud.resolveVoice(settings, signal);
    signal.throwIfAborted();
    const key =
      options?.id && options.fullText
        ? readAloudAudioCacheKey(options.id, settings, voice.model, voice.synthesizedSpeed)
        : null;
    const entry = key ? readAloudAudioCache.get(key) : undefined;
    const base = options?.chunkStart ?? 0;
    const offset = base + (from ?? 0);
    const start =
      offset === 0
        ? 0
        : entry?.timings?.words.find((word) => word.end > offset && word.start >= offset)
            ?.startSeconds;
    const cached =
      entry && entry.text === options?.fullText && start !== undefined ? entry : undefined;
    const speech = cached
      ? undefined
      : await environmentReadAloud.start(text, settings, signal, from, options);
    if (signal.aborted) {
      speech?.cancel();
      signal.throwIfAborted();
    }
    const audio = new Audio();
    audio.crossOrigin = "anonymous";
    audio.defaultPlaybackRate = audio.playbackRate = voice.rate(settings.speed);
    const finished = Promise.withResolvers<void>();
    const progressListeners = new Set<(progress: ReadAloudProgress) => void>();
    const generationListeners = new Set<(update: ReadAloudGenerationUpdate) => void>();
    let latestGeneration: ReadAloudGenerationUpdate = { phase: "generating" };
    let stopped = false;
    let playing = false;
    let opensAt = 0;
    let source = "";
    let blob = cached?.blob;
    let localUrl = "";
    let pendingDownload: AbortController | undefined;
    let positionRequest: AbortController | undefined;
    let playVersion = 0;
    let stored = Boolean(cached);
    const measured = !canCapturePlayback(audio);
    const clock = () => ({
      seconds: opensAt + audio.currentTime,
      rate: audio.playbackRate,
      playing: !audio.paused,
    });
    const timed = speech
      ? speech.timedWords(clock, measured)
      : createTimedWords({
          text: cached?.text ?? text,
          clock,
          levels: measured,
          load: async () => ({
            ...cached?.timings,
            words: cached?.timings?.words ?? [],
            done: true,
            ...(cached?.durationSeconds ? { durationSeconds: cached.durationSeconds } : {}),
          }),
        });
    const duration = () =>
      timed.getMeta().durationSeconds ??
      cached?.durationSeconds ??
      ((localUrl || timed.getMeta().audioDone) &&
      Number.isFinite(audio.duration) &&
      audio.duration > 0
        ? opensAt + audio.duration
        : null);
    const emitProgress = () => {
      if (stopped) return;
      const meta = timed.getMeta();
      const durationSeconds = duration();
      let bufferedSeconds = meta.bufferedSeconds;
      for (let i = 0; i < audio.buffered.length; i++)
        bufferedSeconds = Math.max(bufferedSeconds, opensAt + audio.buffered.end(i));
      const snapshot = {
        currentSeconds: clock().seconds,
        bufferedSeconds: blob && durationSeconds ? durationSeconds : bufferedSeconds,
        durationSeconds,
        readyToPlay: Boolean(blob),
        canSeek: true,
      };
      for (const listener of progressListeners) listener(snapshot);
    };
    const assign = (url: string, at: number) => {
      if (source === url) return;
      source = url;
      opensAt = at;
      audio.src = url;
      audio.playbackRate = audio.defaultPlaybackRate;
    };
    const assignLocal = (seconds: number) => {
      if (!blob) return;
      // Playback owns a separate URL so eviction or replacement cannot interrupt it.
      localUrl ||= URL.createObjectURL(blob);
      assign(localUrl, 0);
      audio.currentTime = seconds;
    };
    const remember = () => {
      const meta = timed.getMeta();
      if (
        stored ||
        stopped ||
        signal.aborted ||
        !key ||
        !blob ||
        offset ||
        !meta.done ||
        meta.failed
      )
        return;
      if (readAloudAudioCache.peek(key) !== entry) return;
      stored = true;
      readAloudAudioCache.set({
        key,
        text,
        blob,
        durationSeconds: duration(),
        timings: timed.snapshot(),
      });
    };
    const download = async (abort: AbortSignal) => {
      if (!speech || blob) return;
      const response = await fetch(speech.url, { signal: abort, credentials: "same-origin" });
      if (!response.ok) throw new Error("Could not prepare the generated speech.");
      const result = await response.blob();
      if (stopped || signal.aborted || abort.aborted) return;
      if (!result.size) throw new Error("Could not prepare the generated speech.");
      blob = result;
      remember();
      emitProgress();
    };
    const cacheCompletedAudioInBackground = () => {
      if (
        !speech ||
        blob ||
        pendingDownload ||
        stopped ||
        signal.aborted ||
        !timed.getMeta().audioDone ||
        timed.getMeta().failed
      )
        return;
      const task = new AbortController();
      pendingDownload = task;
      void download(AbortSignal.any([signal, task.signal]))
        .catch(() => {
          // Playback can continue on the live source if local caching fails.
        })
        .finally(() => {
          if (pendingDownload === task) pendingDownload = undefined;
        });
    };
    const prepareReady = async (abort: AbortSignal) => {
      pendingDownload?.abort();
      const task = new AbortController();
      pendingDownload = task;
      const cancel = () => {
        if (pendingDownload === task) pendingDownload = undefined;
        task.abort();
      };
      abort.addEventListener("abort", cancel, { once: true });
      try {
        await download(AbortSignal.any([abort, signal, task.signal]));
        if (stopped || signal.aborted || abort.aborted || task.signal.aborted) return;
        assignLocal(clock().seconds);
        emitProgress();
      } finally {
        abort.removeEventListener("abort", cancel);
        if (pendingDownload === task) pendingDownload = undefined;
      }
    };
    timed.subscribeMeta((meta) => {
      if (stopped || signal.aborted) return;
      latestGeneration = {
        phase: meta.audioDone ? (blob ? "ready" : "buffering") : "generating",
        ...(meta.totalChunks !== undefined ? { totalChunks: meta.totalChunks } : {}),
        ...(meta.completedChunks !== undefined ? { completedChunks: meta.completedChunks } : {}),
        bufferedSeconds: meta.bufferedSeconds,
        durationSeconds: meta.durationSeconds,
        audioDone: meta.audioDone,
        failed: meta.failed,
      };
      remember();
      if (source) cacheCompletedAudioInBackground();
      for (const listener of generationListeners) listener(latestGeneration);
      emitProgress();
    });
    const onClockEvent = () => {
      timed.refresh();
      emitProgress();
    };
    for (const type of CLOCK_EVENTS) audio.addEventListener(type, onClockEvent);
    let timer: number | undefined;
    audio.onplaying = () => {
      if (stopped || audio.paused) return;
      playing = true;
      options?.onPlay?.();
      timer ??= window.setInterval(emitProgress, 120);
    };
    audio.onpause = () => {
      window.clearInterval(timer);
      timer = undefined;
      if (!stopped && playing && audio.paused && !audio.ended && !audio.error) {
        playing = false;
        options?.onPause?.();
      }
    };
    audio.onended = () => finished.resolve();
    audio.onerror = () => {
      if (!stopped) finished.reject(new Error("Could not play the generated speech."));
    };
    const play = async () => {
      if (stopped || signal.aborted) return;
      const version = ++playVersion;
      playing = true;
      if (!source && speech) assign(speech.url, 0);
      cacheCompletedAudioInBackground();
      try {
        await audio.play();
      } catch (error) {
        if (stopped || signal.aborted || version !== playVersion) return;
        playing = false;
        if (error instanceof Error && error.name === "NotAllowedError") {
          options?.onBlocked?.();
          return;
        }
        throw error;
      }
    };
    const seekToSeconds = (target: number) => {
      if (stopped || signal.aborted || !Number.isFinite(target)) return false;
      positionRequest?.abort();
      const resume = playing;
      const changingSource = blob ? !localUrl : !source || !seekable(audio, target - opensAt);
      if (changingSource) {
        playVersion++;
        playing = false;
      }
      if (blob) assignLocal(target);
      else if (changingSource && speech) {
        const url = speech.urlAt(target);
        assign(url, target);
        const request = new AbortController();
        positionRequest = request;
        void speech.readSeekStart(url, request.signal).then((actual) => {
          if (
            actual === undefined ||
            request.signal.aborted ||
            stopped ||
            signal.aborted ||
            source !== url
          )
            return;
          opensAt = actual;
          onClockEvent();
        });
      } else audio.currentTime = Math.max(0, target - opensAt);
      if (changingSource && resume) void play().catch(finished.reject);
      onClockEvent();
      return true;
    };
    if (cached) assignLocal(start ?? 0);
    const { syncMediaPosition, disposeMedia } = bindMediaSession(
      signal,
      options?.id,
      () => audio.playbackRate,
    );
    return {
      play,
      pause: () => {
        playing = false;
        playVersion++;
        audio.pause();
      },
      stop: () => {
        stopped = true;
        disposeMedia();
        playVersion++;
        positionRequest?.abort();
        pendingDownload?.abort();
        window.clearInterval(timer);
        for (const type of CLOCK_EVENTS) audio.removeEventListener(type, onClockEvent);
        timed.stop();
        speech?.cancel();
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        if (localUrl) URL.revokeObjectURL(localUrl);
        progressListeners.clear();
        generationListeners.clear();
        finished.resolve();
      },
      finished: finished.promise,
      prepareReady,
      fullTimeline: Boolean(cached),
      words: timed.subscribe,
      seek: (at) => {
        const seconds = timed.secondsAt(at);
        return seconds !== undefined && seekToSeconds(seconds);
      },
      seekSeconds: seekToSeconds,
      setSpeed: (speed) => {
        audio.defaultPlaybackRate = audio.playbackRate = voice.rate(speed);
        timed.refresh();
        syncMediaPosition();
      },
      levels: (listener) =>
        measured ? timed.followLevels(listener) : playbackLevels(audio, listener),
      subscribeProgress: (listener) => {
        progressListeners.add(listener);
        emitProgress();
        return () => progressListeners.delete(listener);
      },
      subscribeGeneration: (listener) => {
        generationListeners.add(listener);
        listener(latestGeneration);
        return () => generationListeners.delete(listener);
      },
    };
  },
  getMessages,
  prepareReadAloudMath,
  {
    getOrigin: (id) => originById.get(id),
    onReady: ({ id, durationSeconds }) => {
      const ready = readAloudController.getReadingToken();
      const current = () =>
        ready &&
        !ready.aborted &&
        readAloudController.getSnapshot().id === id &&
        readAloudController.getSnapshot().status === "ready";
      playReadyChime();
      void getMessages().then((resolve) => {
        if (!current()) return;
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
              if (current()) void readAloudController.resume();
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
              if (current()) {
                window.focus();
                void readAloudController.resume();
              }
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

if (import.meta.hot) import.meta.hot.dispose(() => readAloudController.stop());

function seekable(audio: HTMLAudioElement, seconds: number) {
  if (seconds < 0) return false;
  for (let index = 0; index < audio.seekable.length; index++)
    if (audio.seekable.start(index) <= seconds && seconds <= audio.seekable.end(index)) return true;
  return false;
}
