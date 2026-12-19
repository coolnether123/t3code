import {
  createEnvironmentReadAloud,
  createReadAloudController,
  EMPTY_READ_ALOUD_PROGRESS,
  type ReadAloudGenerationUpdate,
  type ReadAloudProgress,
  type SpeechPlayback,
  type SpokenWord,
} from "@t3tools/client-runtime/read-aloud";
import { speakSpeechMath } from "@t3tools/client-runtime/voice-input";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { spokenWordAt, type SpeakMath } from "@t3tools/shared/read-aloud";
import { getLocale, getMessages, msg } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import { createAudioPlayer } from "expo-audio";
import { File, Paths } from "expo-file-system";
import * as Haptics from "expo-haptics";
import * as Notifications from "expo-notifications";
import * as Speech from "expo-speech";
import * as Option from "effect/Option";
import { AppState, Platform } from "react-native";
import type { EnvironmentId, ReadAloudSettings } from "@t3tools/contracts";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentSession } from "../../state/session";
import { createAudioPlaybackSession, disposeAudioPlayer } from "../../lib/audioSession";
import { uuidv4 } from "../../lib/uuid";
import { runSpeech } from "../voice-input/voiceDestination";

function formatDurationCompact(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function pauseInBackground(settings: ReadAloudSettings) {
  const shouldPause = !settings.backgroundPlayback && AppState.currentState !== "active";
  if (shouldPause) readAloudController.pause();
  return shouldPause;
}

function watchForeground(settings: ReadAloudSettings) {
  const subscription = AppState.addEventListener("change", (state) => {
    if (!settings.backgroundPlayback && state !== "active") {
      // Allow Notify-when-ready pre-rendering/buffering to finish in the background without pausing.
      const snapshot = readAloudController.getSnapshot();
      if (
        snapshot.status === "ready" ||
        (snapshot.status === "loading" && snapshot.readyBehavior === "notify")
      ) {
        return;
      }
      readAloudController.pause();
    }
  });
  return () => subscription.remove();
}

function systemPlayback(text: string, settings: ReadAloudSettings): SpeechPlayback {
  let done: () => void = () => {};
  let fail: (error: Error) => void = () => {};
  const finished = new Promise<void>((resolve, reject) => {
    done = resolve;
    fail = reject;
  });
  let started = false;
  let offset = 0;
  let generation = 0;
  const listeners = new Set<(word: SpokenWord | null) => void>();
  const player = {
    play() {
      if (pauseInBackground(settings)) return;
      if (started && Platform.OS === "ios") {
        void Speech.resume().catch(fail);
        return;
      }
      started = true;
      const current = ++generation;
      const start = offset;
      Speech.speak(text.slice(start), {
        ...(settings.voice ? { voice: settings.voice } : {}),
        ...(settings.language !== "auto" ? { language: settings.language } : {}),
        rate: settings.speed,
        useApplicationAudioSession: true,
        onBoundary: (event: { charIndex: number }) => {
          if (current !== generation) return;
          offset = start + event.charIndex;
          const word = spokenWordAt(text, offset);
          for (const listener of listeners) listener(word);
        },
        onDone: () => {
          if (current === generation) done();
        },
        onError: (error) => {
          if (current === generation) fail(error);
        },
      });
    },
    pause() {
      if (Platform.OS === "ios") void Speech.pause().catch(fail);
      else {
        generation++;
        void Speech.stop().catch(fail);
      }
    },
  };
  const stopWatching = watchForeground(settings);
  const session = createAudioPlaybackSession(
    player,
    false,
    (requested) => {
      if (!requested) readAloudController.pause();
    },
    settings.backgroundPlayback,
  );
  return {
    play: async () => {
      if (pauseInBackground(settings)) return;
      if (!(await session.play())) throw new Error("Finish recording before reading aloud.");
    },
    pause: () => session.pause(),
    stop: () => {
      stopWatching();
      session.pause();
      generation++;
      void Speech.stop().catch(() => {});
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

/** The whole speech as a file, once the environment has finished making it. */
async function downloadSpeech(url: string, signal: AbortSignal) {
  const file = new File(Paths.cache, `read-aloud-${uuidv4()}.mp3`);
  try {
    return await File.downloadFileAsync(url, file, { signal, idempotent: true });
  } catch (error) {
    deleteSpeech(file);
    throw error;
  }
}

function deleteSpeech(file: File) {
  try {
    if (file.exists) file.delete();
  } catch {}
}

const connection = (environmentId: EnvironmentId) =>
  Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
const environmentReadAloud = createEnvironmentReadAloud({ connection, run: runSpeech });

export const warmReadAloud = environmentReadAloud.warm;

/**
 * Words for the reply's formulas when replies render math, as screen readers say them. React Native
 * cannot run Speech Rule Engine, so the read-aloud environment reads them; without math rendering,
 * or without an environment, the reply's TeX is what is read.
 */
function prepareReadAloudMath(markdown: string): Promise<SpeakMath> | undefined {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences) || !preferences.value.mathRenderingEnabled)
    return undefined;
  const environmentId = preferences.value.readAloud?.environmentId;
  const prepared = environmentId ? connection(environmentId) : null;
  const formulas = markdownMathRanges(markdown);
  if (!prepared || formulas.length === 0) return undefined;
  return runSpeech(speakSpeechMath(prepared, formulas, getLocale())).then(
    ({ words }) => {
      const spoken = new Map(formulas.map((formula, index) => [formula.tex, words[index]]));
      return (tex: string) => spoken.get(tex) ?? undefined;
    },
    // An environment without formula speech reads the TeX, as the reply would without rendering.
    () => () => undefined,
  );
}

export const readAloudController = createReadAloudController(
  async (text, settings, signal, from, options) => {
    if (settings.provider === "system") {
      const voices =
        settings.voice || Platform.OS === "android" ? await Speech.getAvailableVoicesAsync() : [];
      signal.throwIfAborted();
      return systemPlayback(text, {
        ...settings,
        voice: voices.some((voice) => voice.identifier === settings.voice) ? settings.voice : "",
      });
    }
    const speech = await environmentReadAloud.start(text, settings, signal, from, options);
    signal.throwIfAborted();
    let file: File | null = null;
    let positionRequest: AbortController | undefined;
    let seekVersion = 0;
    let pendingTarget: number | undefined;
    let player: ReturnType<typeof createAudioPlayer> | null = null;
    let opensAt = 0;
    let stopped = false;
    let readyFlag = false;
    let currentSpeed = settings.speed;
    let lastKnownCurrentSeconds = 0;
    let lastKnownDurationSeconds: number | null = null;

    const progressListeners = new Set<(progress: ReadAloudProgress) => void>();
    const generationListeners = new Set<(update: ReadAloudGenerationUpdate) => void>();
    let latestGeneration: ReadAloudGenerationUpdate = { phase: "generating" };

    let done: () => void = () => {};
    let fail: (error: Error) => void = () => {};
    const finished = new Promise<void>((resolve, reject) => {
      done = resolve;
      fail = reject;
    });

    const stopWatching = watchForeground(settings);
    const session = createAudioPlaybackSession(
      {
        play() {
          if (stopped || signal.aborted || pauseInBackground(settings)) return;
          const activePlayer = ensurePlayer();
          if (settings.backgroundPlayback)
            activePlayer.setActiveForLockScreen(true, { title: "T3 Code", artist: "Read aloud" });
          activePlayer.play();
        },
        pause: (deactivateSession) => player?.pause(deactivateSession),
      },
      false,
      (requested, reason) => {
        if (!requested) {
          if (reason !== "pause" && settings.backgroundPlayback)
            player?.setActiveForLockScreen(false);
          if (!stopped && !signal.aborted) readAloudController.pause();
        }
      },
      settings.backgroundPlayback,
      // Native lock-screen Play bypasses JS, so a paused player must keep revocable ownership.
      settings.backgroundPlayback,
    );

    const emitProgress = () => {
      if (stopped) return;
      const meta = timed.getMeta();
      const playerCurrent =
        pendingTarget ?? (player ? opensAt + (player.currentTime ?? 0) : lastKnownCurrentSeconds);
      const durationSeconds =
        meta.durationSeconds ??
        (lastKnownDurationSeconds && lastKnownDurationSeconds > 0
          ? lastKnownDurationSeconds
          : null);
      const bufferedSeconds = Math.max(
        meta.bufferedSeconds,
        file ? (durationSeconds ?? 0) : 0,
        playerCurrent,
      );
      const snapshot: ReadAloudProgress = {
        currentSeconds: playerCurrent,
        bufferedSeconds,
        durationSeconds,
        readyToPlay: readyFlag,
        canSeek: true,
      };
      for (const listener of progressListeners) listener(snapshot);
    };

    // The environment measures the loudness: iOS cannot tap a stream of unknown length, and
    // Android samples only with the microphone permission.
    const timed = speech.timedWords(
      () => ({
        seconds: player ? opensAt + (player.currentTime ?? 0) : lastKnownCurrentSeconds,
        rate: player?.playbackRate ?? speech.rate(currentSpeed),
        playing: player?.playing ?? false,
      }),
      true,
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
        for (const listener of generationListeners) listener(latestGeneration);
        emitProgress();
      },
    );

    const ensurePlayer = () => {
      if (player) return player;
      const created = createAudioPlayer(file?.uri ?? speech.url, { updateInterval: 150 });
      const targetRate = speech.rate(currentSpeed);
      if (targetRate !== 1) created.setPlaybackRate(targetRate);
      created.addListener("playbackStatusUpdate", (status) => {
        if (stopped || signal.aborted || player !== created) return;
        if (typeof status.currentTime === "number" && Number.isFinite(status.currentTime)) {
          lastKnownCurrentSeconds = opensAt + status.currentTime;
        }
        if (
          typeof status.duration === "number" &&
          Number.isFinite(status.duration) &&
          status.duration > 0
        ) {
          lastKnownDurationSeconds = opensAt + status.duration;
        }
        timed.refresh();
        emitProgress();
        if (status.didJustFinish) done();
        else if (status.error) fail(new Error("Could not play the generated speech."));
        else if (status.playing && session.requested) options?.onPlay?.();
        else if (
          session.requested &&
          status.isLoaded &&
          // ExoPlayer can be ready with no known duration for streamed speech.
          (Platform.OS === "android"
            ? status.playbackState === "ready"
            : status.duration > 0 && status.currentTime < status.duration) &&
          !status.playing &&
          !status.isBuffering &&
          status.timeControlStatus === "paused" &&
          readAloudController.getSnapshot().status === "playing"
        )
          readAloudController.pause();
      });
      player = created;
      return created;
    };

    const prepareReady = async (abort: AbortSignal) => {
      if (file) return;
      const downloaded = await downloadSpeech(speech.url, AbortSignal.any([signal, abort]));
      if (stopped || signal.aborted || abort.aborted) {
        deleteSpeech(downloaded);
        return;
      }
      file = downloaded;
      if (player) {
        opensAt = 0;
        player.replace(downloaded.uri);
      }
      readyFlag = true;
      emitProgress();
    };
    const needsFile = () => Platform.OS === "ios" && speech.rate(currentSpeed) !== 1 && !file;
    const seekToSeconds = (seconds: number) => {
      if (stopped || signal.aborted || !Number.isFinite(seconds)) return false;
      const target = Math.max(0, seconds);
      const version = ++seekVersion;
      positionRequest?.abort();
      pendingTarget = target;
      if (needsFile()) return true;
      const activePlayer = ensurePlayer();
      if (Platform.OS === "android" && !file) {
        // ExoPlayer cannot seek a stream of unknown length; the environment opens it there.
        opensAt = target;
        lastKnownCurrentSeconds = target;
        const url = speech.urlAt(target);
        activePlayer.replace(url);
        pendingTarget = undefined;
        const request = new AbortController();
        positionRequest = request;
        void speech.readSeekStart(url, request.signal).then((actual) => {
          if (stopped || signal.aborted || version !== seekVersion || actual === undefined || file)
            return;
          opensAt = actual;
          timed.refresh();
          emitProgress();
        });
        timed.refresh();
        emitProgress();
      } else {
        lastKnownCurrentSeconds = target;
        void activePlayer.seekTo(target).then(
          () => {
            if (stopped || signal.aborted || version !== seekVersion) return;
            pendingTarget = undefined;
            timed.refresh();
            emitProgress();
          },
          (error: Error) => {
            if (!stopped && !signal.aborted && version === seekVersion) fail(error);
          },
        );
      }
      return true;
    };

    return {
      play: async () => {
        if (stopped || signal.aborted || pauseInBackground(settings)) return;
        // AVPlayer ignores non-unit rates on streams of unknown length, even after leaving Notify.
        if (needsFile()) await prepareReady(signal);
        if (stopped || signal.aborted || pauseInBackground(settings)) return;
        // A focus loss during activation leaves a paused player whose rate can still change.
        ensurePlayer();
        if (pendingTarget !== undefined) seekToSeconds(pendingTarget);
        if (!(await session.play())) throw new Error("Finish recording before reading aloud.");
      },
      pause: () => session.pause(),
      stop: () => {
        stopped = true;
        positionRequest?.abort();
        seekVersion++;
        timed.stop();
        speech.cancel();
        stopWatching();
        session.stop();
        if (player) {
          disposeAudioPlayer(player);
          player = null;
        }
        if (file) {
          deleteSpeech(file);
          file = null;
        }
        progressListeners.clear();
        generationListeners.clear();
        done();
      },
      finished,
      prepareReady,
      words: (listener) => timed.subscribe(listener),
      seek: (at) => {
        const seconds = timed.secondsAt(at);
        if (seconds === undefined) return false;
        return seekToSeconds(seconds);
      },
      seekSeconds: seekToSeconds,
      // A new rate is ignored on an iOS stream, so the controller reads on from the current word.
      canSetSpeed: () => Platform.OS !== "ios" || Boolean(file),
      setSpeed: (speed: number) => {
        currentSpeed = speed;
        player?.setPlaybackRate(speech.rate(speed));
        timed.refresh();
      },
      levels: (listener) => timed.followLevels(listener),
      subscribeProgress: (listener) => {
        progressListeners.add(listener);
        listener({
          ...EMPTY_READ_ALOUD_PROGRESS,
          currentSeconds: lastKnownCurrentSeconds,
          bufferedSeconds: timed.getMeta().bufferedSeconds,
          durationSeconds: timed.getMeta().durationSeconds,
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
      const ready = readAloudController.getReadingToken();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      if (AppState.currentState !== "active") {
        void Promise.all([Notifications.getPermissionsAsync(), getMessages()])
          .then(([perms, resolve]) => {
            if (
              !perms.granted ||
              ready?.aborted ||
              readAloudController.getSnapshot().status !== "ready" ||
              AppState.currentState === "active"
            )
              return;
            const body =
              durationSeconds !== null && durationSeconds > 0
                ? resolve(msg("{duration} ready to listen."), {
                    duration: formatDurationCompact(durationSeconds),
                  })
                : resolve(msg("Audio is ready to play."));
            return Notifications.scheduleNotificationAsync({
              content: { title: resolve(msg("Read aloud is ready")), body },
              trigger: null,
            });
          })
          .catch(() => {});
      }
    },
  },
);
