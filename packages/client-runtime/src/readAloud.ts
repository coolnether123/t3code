import {
  SPEECH_SYNTHESIS_MAX_TEXT,
  speechSpeedAppliedByProvider,
  type EnvironmentId,
  type ReadAloudReadyBehavior,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisLevel,
  type SpeechSynthesisTimings,
  type SpeechSynthesisWord,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import type { PreparedConnection } from "./connection/model.ts";
import {
  cancelSpeechSynthesis,
  getSpeechSynthesisModels,
  getSpeechSynthesisTimings,
  prepareSpeechSynthesis,
  startSpeechSynthesis,
} from "./voice-input/index.ts";
import {
  READ_ALOUD_LEVEL_INTERVAL_MS,
  readAloudBlockFrom,
  readAloudPosition,
  readAloudSectionOffset,
  readAloudSentenceStart,
  readAloudSpeech,
  smoothReadAloudLevel,
  splitReadAloudSpans,
  spokenWordAt,
  type ReadAloudSpeech,
  type ReadAloudPosition,
  type ReadAloudWords,
  type SpeakMath,
} from "@t3tools/shared/read-aloud";
import { prepareReadAloudEmoji } from "./readAloudEmoji.ts";
import { mSource, msg, type M } from "gt-i18n";

const WARM_INTERVAL_MS = 4 * 60_000;
const OTIS_DEFAULT_MODEL = "breeze-tts-2";
const OTIS_DEFAULT_VOICE = "otis";

/**
 * Resolves effective read-aloud settings for one-click Speak: when the saved provider is `"off"`
 * and an environment is connected, defaults seamlessly to Otis voice on that environment.
 */
export function resolveEffectiveReadAloudSettings(
  settings: ReadAloudSettings,
  fallbackEnvironmentId: EnvironmentId | null | undefined,
): ReadAloudSettings {
  if (settings.provider === "off" && fallbackEnvironmentId) {
    return {
      ...settings,
      provider: "otis",
      environmentId: fallbackEnvironmentId,
      model: OTIS_DEFAULT_MODEL,
      voice: OTIS_DEFAULT_VOICE,
    };
  }
  if (settings.provider === "otis" && !settings.environmentId && fallbackEnvironmentId) {
    return {
      ...settings,
      environmentId: fallbackEnvironmentId,
      model: settings.model || OTIS_DEFAULT_MODEL,
      voice: settings.voice || OTIS_DEFAULT_VOICE,
    };
  }
  return settings;
}

/**
 * Asks an environment to load its local model before playback, at most once per interval for each
 * environment and model. A failed request is retried the next time.
 */
export function createReadAloudWarmup(
  warm: (environmentId: EnvironmentId, model: string) => Promise<unknown>,
  now: () => number = Date.now,
) {
  const requested = new Map<string, number>();
  return (settings: ReadAloudSettings) => {
    if (settings.provider !== "local" || !settings.environmentId) return;
    const key = JSON.stringify([settings.environmentId, settings.model]);
    const last = requested.get(key);
    if (last !== undefined && now() - last < WARM_INTERVAL_MS) return;
    requested.set(key, now());
    void warm(settings.environmentId, settings.model).catch(() => requested.delete(key));
  };
}

/** A word as UTF-16 offsets in the text a playback speaks. */
export type SpokenWord = { readonly start: number; readonly end: number };

export type ReadAloudProcessingPhase = "connecting" | "generating" | "buffering" | "ready";

export type ReadAloudProgress = {
  readonly currentSeconds: number;
  readonly bufferedSeconds: number;
  readonly durationSeconds: number | null;
  readonly readyToPlay: boolean;
  readonly canSeek: boolean;
};

export const EMPTY_READ_ALOUD_PROGRESS: ReadAloudProgress = {
  currentSeconds: 0,
  bufferedSeconds: 0,
  durationSeconds: null,
  readyToPlay: false,
  canSeek: false,
};

export type ReadAloudGenerationUpdate = {
  readonly phase?: ReadAloudProcessingPhase;
  readonly totalChunks?: number;
  readonly completedChunks?: number;
  readonly bufferedSeconds?: number;
  readonly durationSeconds?: number | null;
  readonly audioDone?: boolean;
  readonly failed?: boolean;
};

export type SpeechPlayback = {
  play: () => Promise<void>;
  pause: () => void;
  stop: () => void;
  finished: Promise<void>;
  /** Reports each word as it is spoken, and null when none is; returns the unsubscribe. */
  words?: (listener: (word: SpokenWord | null) => void) => () => void;
  /** Moves to the word at offset `at` of the text it speaks; false while its time is unknown. */
  seek?: (at: number) => boolean;
  /** Moves directly to `seconds` into the current audio; false if unsupported. */
  seekSeconds?: (seconds: number) => boolean;
  /** Plays at `speed` from now on, for players that can change rate mid-speech. */
  setSpeed?: (speed: number) => void;
  /** Reports how loud what plays is, from 0 to 1, while it plays; returns the unsubscribe. */
  levels?: (listener: (level: number) => void) => () => void;
  /** Reports high-frequency playback/buffer progress for scrubbers without re-rendering state. */
  subscribeProgress?: (listener: (progress: ReadAloudProgress) => void) => () => void;
  /** Reports synthesis chunk / completion progress while generating. */
  subscribeGeneration?: (listener: (update: ReadAloudGenerationUpdate) => void) => () => void;
  /** Resolves when pre-rendered audio is ready for immediate playback (Notify-when-ready mode). */
  readyToPlay?: Promise<void>;
};

/** What a read-aloud message is reading now, for clients to highlight. */
export type ReadAloudHighlight = ReadAloudPosition & { readonly id: string };

/** Index of the word being spoken at `seconds`: the last one started, or -1 before the first. */
// A seek to a word's start can land up to an MP3 frame before it; that still counts as the word.
const WORD_START_TOLERANCE_SECONDS = 0.06;

function wordIndexAt(words: ReadonlyArray<SpeechSynthesisWord>, seconds: number) {
  let low = 0;
  let high = words.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((words[middle]?.startSeconds ?? Infinity) <= seconds + WORD_START_TOLERANCE_SECONDS) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
}

/** Spreads the words of `text` over its audio by length, with longer pauses after punctuation. */
function estimateWordTimings(text: string, durationSeconds: number): SpeechSynthesisWord[] {
  const matches = [...text.matchAll(/\S+/g)];
  const weights = matches.map(
    ([word]) =>
      word.length + 1 + (/[.!?。！？]$/u.test(word) ? 4 : /[,;:，、；：]$/u.test(word) ? 2 : 0),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let elapsed = 0;
  return matches.map((match, index) => {
    const startSeconds = (elapsed / total) * durationSeconds;
    elapsed += weights[index] ?? 0;
    return {
      start: match.index,
      end: match.index + match[0].length,
      startSeconds,
      endSeconds: (elapsed / total) * durationSeconds,
    };
  });
}

export type PlaybackClock = {
  readonly seconds: number;
  readonly rate: number;
  readonly playing: boolean;
};

/** The loudness at `seconds`: the nearest level, or 0 past the levels that have arrived. */
function levelAt(levels: ReadonlyArray<SpeechSynthesisLevel>, seconds: number) {
  let low = 0;
  let high = levels.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (levels[middle]!.seconds <= seconds) low = middle + 1;
    else high = middle - 1;
  }
  const before = levels[high];
  const after = levels[low];
  if (!after) {
    // Past the last level by more than the spacing between levels, the audio is not measured yet.
    const spacing = before && levels[high - 1] ? before.seconds - levels[high - 1]!.seconds : 0;
    return before && seconds - before.seconds <= spacing ? before.level : 0;
  }
  return !before || after.seconds - seconds < seconds - before.seconds ? after.level : before.level;
}

export type TimedWordsMeta = {
  readonly bufferedSeconds: number;
  readonly durationSeconds: number | null;
  readonly audioDone: boolean;
  readonly failed: boolean;
  readonly totalChunks: number | undefined;
  readonly completedChunks: number | undefined;
};

/**
 * Follows a synthesis' word timings on its audio clock; players call `refresh` when the clock
 * moves. Words missing from the environment are estimated once it reports the audio length.
 * `levels` also follows the loudness it measured, for players that cannot measure their audio.
 */
export function createTimedWords(input: {
  readonly text: string;
  readonly load: (
    after: number,
    levelsAfter: number | undefined,
    signal: AbortSignal,
  ) => Promise<SpeechSynthesisTimings>;
  readonly clock: () => PlaybackClock;
  readonly levels?: boolean;
  readonly onMeta?: (meta: TimedWordsMeta) => void;
}) {
  const loading = new AbortController();
  const listeners = new Set<(word: SpokenWord | null) => void>();
  const metaListeners = new Set<(meta: TimedWordsMeta) => void>();
  if (input.onMeta) metaListeners.add(input.onMeta);
  let words: ReadonlyArray<SpeechSynthesisWord> = [];
  const levels: SpeechSynthesisLevel[] = [];
  let estimated = false;
  let current = -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let meta: TimedWordsMeta = {
    bufferedSeconds: 0,
    durationSeconds: null,
    audioDone: false,
    failed: false,
    totalChunks: undefined,
    completedChunks: undefined,
  };
  const emitMeta = (next: TimedWordsMeta) => {
    meta = next;
    for (const listener of metaListeners) listener(next);
  };
  const refresh = () => {
    clearTimeout(timer);
    timer = undefined;
    if (loading.signal.aborted) return;
    const clock = input.clock();
    const index = wordIndexAt(words, clock.seconds);
    if (index !== current) {
      current = index;
      const word = words[index];
      for (const listener of listeners)
        listener(word ? { start: word.start, end: word.end } : null);
    }
    const next = words[index + 1];
    if (clock.playing && next)
      // oxlint-disable-next-line effecttsgo/global-timers -- Players call this outside an Effect runtime.
      timer = setTimeout(
        refresh,
        Math.max(
          0,
          ((next.startSeconds - WORD_START_TOLERANCE_SECONDS - clock.seconds) /
            Math.max(clock.rate, 0.1)) *
            1000,
        ),
      );
  };
  const load = async () => {
    const received: SpeechSynthesisWord[] = [];
    for (;;) {
      const timings = await input.load(
        received.length,
        input.levels ? levels.length : undefined,
        loading.signal,
      );
      received.push(...timings.words);
      levels.push(...(timings.levels ?? []));
      words = received;
      const audioDone = meta.audioDone || timings.audioDone === true || timings.done;
      const failed = meta.failed || timings.failed === true;
      const bufferedSeconds = Math.max(
        meta.bufferedSeconds,
        timings.bufferedSeconds ?? 0,
        timings.durationSeconds ?? 0,
      );
      const durationSeconds =
        timings.durationSeconds ??
        (audioDone && bufferedSeconds > 0 ? bufferedSeconds : meta.durationSeconds);
      const totalChunks = timings.totalChunks ?? meta.totalChunks;
      const completedChunks = timings.completedChunks ?? meta.completedChunks;
      emitMeta({
        bufferedSeconds,
        durationSeconds,
        audioDone,
        failed,
        totalChunks,
        completedChunks,
      });
      if (timings.done && words.length === 0 && durationSeconds) {
        words = estimateWordTimings(input.text, durationSeconds);
        estimated = true;
      }
      refresh();
      if (timings.done) return;
    }
  };
  // Highlighting and progress polling are best effort; audio plays on without it.
  void load().catch(() => {});
  return {
    subscribe: (listener: (word: SpokenWord | null) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeMeta: (listener: (value: TimedWordsMeta) => void) => {
      metaListeners.add(listener);
      listener(meta);
      return () => {
        metaListeners.delete(listener);
      };
    },
    getMeta: () => meta,
    refresh,
    /**
     * Reports the measured loudness at the playing position each meter interval, smoothed as a
     * player measuring its own audio would; returns the way to stop.
     */
    followLevels: (listener: (level: number) => void) => {
      let level = 0;
      // oxlint-disable-next-line effecttsgo/global-timers -- Players call this outside an Effect runtime.
      const interval = setInterval(() => {
        const clock = input.clock();
        const next = smoothReadAloudLevel(
          level,
          clock.playing ? levelAt(levels, clock.seconds) : 0,
        );
        if (next !== level) listener((level = next));
      }, READ_ALOUD_LEVEL_INTERVAL_MS);
      return () => {
        clearInterval(interval);
        listener(0);
      };
    },
    /** When the word holding offset `at` starts, once its timing has arrived. */
    secondsAt: (at: number) => {
      // An estimate can land words early or late, so seeking to one skips or repeats speech.
      if (estimated) return undefined;
      const word = words.find((entry) => entry.end > at);
      // Timings group only at spaces, so one can span sentences that no space separates; its start
      // is an earlier sentence's.
      return word && word.start >= spokenWordAt(input.text, at).start
        ? word.startSeconds
        : undefined;
    },
    /** When `at` starts, falling back to estimated timings when exact timings are absent. */
    estimatedSecondsAt: (at: number) => {
      const word = words.find((entry) => entry.end > at);
      return word ? word.startSeconds : undefined;
    },
    stop: () => {
      loading.abort();
      clearTimeout(timer);
      listeners.clear();
      metaListeners.clear();
    },
  };
}

/** Runs an environment speech request in the client's connection runtime. */
export type RunEnvironmentSpeech = <A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
) => Promise<A>;

/**
 * Speech made on the read-aloud environment, for clients to play with their own player.
 * `connection` finds a connected environment, or null.
 */
export function createEnvironmentReadAloud(options: {
  readonly connection: (environmentId: EnvironmentId) => PreparedConnection | null;
  readonly run: RunEnvironmentSpeech;
}) {
  // A reply read in chunks asks for the catalog once, keyed by the reading's signal.
  const catalogs = new WeakMap<AbortSignal, Promise<SpeechSynthesisCatalog>>();
  const connected = (environmentId: EnvironmentId | null) => {
    const prepared = environmentId ? options.connection(environmentId) : null;
    if (!prepared)
      throw new Error("Connect to the read-aloud environment selected in Settings → Voice.");
    return prepared;
  };
  return {
    warm: createReadAloudWarmup(async (environmentId, model) => {
      const prepared = options.connection(environmentId);
      if (!prepared) throw new Error("The read-aloud environment is not connected.");
      await options.run(prepareSpeechSynthesis(prepared, model));
    }),
    /** Starts speech for `text` from offset `from`; the player plays `url` at `rate(speed)`. */
    start: async (
      text: string,
      settings: ReadAloudSettings,
      signal: AbortSignal,
      from: number | undefined,
      startOptions?: { readonly hold?: boolean },
    ) => {
      const { provider } = settings;
      if (provider === "off") throw new Error("Enable read aloud in Settings → Voice.");
      if (provider === "system") throw new Error("System voices are read on this device.");
      const prepared = connected(settings.environmentId);
      let pending = catalogs.get(signal);
      if (!pending) {
        pending = options.run(getSpeechSynthesisModels(prepared, provider), signal);
        catalogs.set(signal, pending);
      }
      const catalog = await pending;
      signal.throwIfAborted();
      if (catalog.error) throw new Error(catalog.error);
      const model = settings.model || catalog.defaultModel;
      const { url, token } = await options.run(
        startSpeechSynthesis(prepared, provider, {
          text,
          model,
          voice: settings.voice,
          speed: settings.speed,
          language: settings.language,
          ...(from === undefined ? {} : { from }),
          ...(startOptions?.hold ? { hold: true } : {}),
        }),
        signal,
      );
      let cancelled = false;
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        void options.run(cancelSpeechSynthesis(prepared, token)).catch(() => {});
      };
      if (signal.aborted) {
        cancel();
        signal.throwIfAborted();
      }
      // Audio a provider already sped up plays at 1×; later speed changes are relative to it.
      const synthesizedSpeed = speechSpeedAppliedByProvider(catalog, model) ? settings.speed : 1;
      return {
        url,
        token,
        cancel,
        rate: (speed: number) => speed / synthesizedSpeed,
        /** The audio from `seconds` on, for players that cannot seek a stream of unknown length. */
        urlAt: (seconds: number) => {
          const at = new URL(url);
          at.searchParams.set("at", String(seconds));
          return at.toString();
        },
        /** Follows the speech's word timings, and with `levels` its loudness, on `clock`. */
        timedWords: (
          clock: () => PlaybackClock,
          levels: boolean,
          onMeta?: (meta: TimedWordsMeta) => void,
        ) =>
          createTimedWords({
            text,
            load: (after, levelsAfter, loading) =>
              options.run(getSpeechSynthesisTimings(prepared, token, after, levelsAfter), loading),
            clock,
            levels,
            ...(onMeta ? { onMeta } : {}),
          }),
      };
    },
  };
}

/** Where in the speech the word at or after markdown offset `from` starts. */
function spokenWordStart(speech: ReadAloudSpeech, from: number, resumeAt?: number) {
  // A hard chunk split can fall inside a word. Looking it up in the whole reply would
  // replay the previous chunk. Reuse the boundary if it still maps to the same source.
  if (resumeAt !== undefined && speech.sources[resumeAt] === from) return resumeAt;
  const at = speech.sources.findIndex((source) => source >= from);
  return at === -1 ? undefined : spokenWordAt(speech.text, at).start;
}

/** Whether a reading is idle, making speech, ready to play, playing, paused, or failed, and for which message. */
export type ReadAloudState = {
  readonly id: string | null;
  readonly status: "idle" | "loading" | "ready" | "playing" | "paused" | "error";
  readonly error?: string;
  readonly provider?: ReadAloudSettings["provider"];
  readonly phase?: ReadAloudProcessingPhase;
  readonly totalChunks?: number;
  readonly completedChunks?: number;
  readonly readyBehavior?: ReadAloudReadyBehavior;
};

/**
 * What message `id`'s read-aloud button does now: read it, play ready audio, resume it, stop it, or
 * cancel the speech still being made for it.
 */
export function readAloudButtonAction(state: ReadAloudState, id: string) {
  if (state.id !== id) return "read" as const;
  if (state.status === "loading") return "cancel" as const;
  if (state.status === "playing") return "stop" as const;
  if (state.status === "ready") return "play" as const;
  return state.status === "paused" ? ("resume" as const) : ("read" as const);
}

export interface ReadAloudControllerHooks {
  readonly onReady?: (info: {
    readonly id: string;
    readonly durationSeconds: number | null;
  }) => void;
}

export function createReadAloudController(
  /** `from` is the offset in `text` where the audio should start, after a spoken lead-in. */
  prepare: (
    text: string,
    settings: ReadAloudSettings,
    signal: AbortSignal,
    from?: number,
    options?: {
      readonly hold?: boolean;
      readonly id?: string;
      readonly isFullMessage?: boolean;
    },
  ) => Promise<SpeechPlayback>,
  getMessages: () => Promise<M> = async () => mSource,
  /** Words for the reply's formulas when replies render them, so they are not read as TeX. */
  prepareMath: (markdown: string) => SpeakMath | undefined | Promise<SpeakMath | undefined> = () =>
    undefined,
  hooks?: ReadAloudControllerHooks,
) {
  let state: ReadAloudState = { id: null, status: "idle" };
  let progress: ReadAloudProgress = EMPTY_READ_ALOUD_PROGRESS;
  let active: AbortController | null = null;
  let playback: SpeechPlayback | null = null;
  let disposing = false;
  const dispose = (current: SpeechPlayback) => {
    disposing = true;
    try {
      current.stop();
    } finally {
      disposing = false;
    }
  };
  let paused = false;
  let starting = false;
  // The spoken range of the chunk `playback` speaks, and the word it is on, for seeking. Its
  // audio begins at `chunkFrom`, after any lead-in that was spoken only for context.
  let chunkStart = 0;
  let chunkFrom = 0;
  let chunkEnd = 0;
  let spokenAt = 0;
  const levelListeners = new Set<(level: number) => void>();
  let unlevel: (() => void) | null = null;
  let unprogress: (() => void) | null = null;
  let ungeneration: (() => void) | null = null;
  let resumePending: (() => void) | null = null;
  let switchToPlayPending: (() => void) | null = null;
  const waitForResume = async () => {
    if (paused)
      await new Promise<void>((resolve) => {
        resumePending = resolve;
      });
  };
  const listeners = new Set<() => void>();
  const publish = (next: ReadAloudState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const progressListeners = new Set<() => void>();
  const publishProgress = (next: ReadAloudProgress) => {
    if (
      next.currentSeconds === progress.currentSeconds &&
      next.bufferedSeconds === progress.bufferedSeconds &&
      next.durationSeconds === progress.durationSeconds &&
      next.readyToPlay === progress.readyToPlay &&
      next.canSeek === progress.canSeek
    ) {
      return;
    }
    progress = next;
    for (const listener of progressListeners) listener();
  };
  // Separate from `state` so a new word re-renders only the message being read.
  let highlight: ReadAloudHighlight | null = null;
  let unfollow: (() => void) | null = null;
  const highlightListeners = new Set<() => void>();
  const publishHighlight = (next: ReadAloudHighlight | null) => {
    if (next === highlight) return;
    highlight = next;
    for (const listener of highlightListeners) listener();
  };
  // Players measure loudness only while something shows it.
  const followLevels = () => {
    unlevel?.();
    unlevel =
      playback?.levels?.((level) => {
        for (const listener of levelListeners) listener(level);
      }) ?? null;
  };
  const stopLevels = () => {
    unlevel?.();
    unlevel = null;
    for (const listener of levelListeners) listener(0);
  };
  const stopFollowing = () => {
    stopLevels();
    unfollow?.();
    unfollow = null;
    unprogress?.();
    unprogress = null;
    ungeneration?.();
    ungeneration = null;
    publishHighlight(null);
    publishProgress(EMPTY_READ_ALOUD_PROGRESS);
  };
  // What `start` reads, so a jump within the same reply reads it again with the same settings.
  let reading: {
    readonly id: string;
    readonly markdown: string;
    readonly settings: ReadAloudSettings;
    readonly words: ReadAloudWords;
  } | null = null;
  // Counts starts and user stops, so a start still waiting for its words knows it was superseded.
  let requests = 0;
  const release = () => {
    reading = null;
    stopFollowing();
    active?.abort();
    active = null;
    paused = false;
    starting = false;
    resumePending?.();
    resumePending = null;
    switchToPlayPending?.();
    switchToPlayPending = null;
    if (playback) dispose(playback);
    playback = null;
    publish({ id: null, status: "idle" });
  };
  const stop = () => {
    requests++;
    release();
  };
  /**
   * Reads `markdown` aloud from the top, or from the first block that ends after markdown offset
   * `from`, such as the paragraph a user picks.
   * Speech is made only from that block on, so a jump does not wait for what comes before it.
   * On a speed change, `resumeAt` keeps the spoken offset and preserves the current pause state.
   */
  const start = async (
    id: string,
    markdown: string,
    settings: ReadAloudSettings,
    from?: number,
    fromWord = false,
    resumeAt?: number,
    keepPaused?: boolean,
  ) => {
    const request = ++requests;
    // Only replies with formulas or emoji wait for their words, so others start in the same turn.
    const pendingMath = prepareMath(markdown);
    const pendingEmoji = prepareReadAloudEmoji(markdown);
    const words: ReadAloudWords = {
      math: pendingMath instanceof Promise ? await pendingMath.catch(() => undefined) : pendingMath,
      emoji: pendingEmoji && (await pendingEmoji.catch(() => undefined)),
    };
    if (request !== requests) return;
    const speech = readAloudSpeech(markdown, settings.skipCodeBlocks, words);
    const offset =
      from === undefined
        ? 0
        : fromWord
          ? spokenWordStart(speech, from, resumeAt)
          : readAloudBlockFrom(speech, from)?.spokenStart;
    // Nothing is read after `from`, such as in a skipped closing code block: keep reading.
    if (offset === undefined) return;
    // Read after the wait, so a pause or resume made meanwhile is kept.
    const startPaused = keepPaused ?? (resumeAt !== undefined && paused);
    release();
    if (settings.provider === "off") return;
    const initialReadyBehavior: ReadAloudReadyBehavior = settings.readyBehavior ?? "play";
    reading = {
      id,
      markdown,
      settings: { ...settings, readyBehavior: initialReadyBehavior },
      words,
    };
    // Environments make speech picked up mid-sentence from the sentence's start, for context.
    // Platform engines cannot start partway into their audio, so they start at the word.
    const leadIn =
      fromWord && settings.provider !== "system"
        ? readAloudSentenceStart(speech.text, offset)
        : offset;
    // Platform speech engines cap utterance length; environments stream a whole reply.
    const chunks = splitReadAloudSpans(
      speech.text.slice(leadIn),
      settings.provider === "system" ? undefined : SPEECH_SYNTHESIS_MAX_TEXT,
    ).map((chunk) => ({ ...chunk, start: leadIn + chunk.start }));
    if (!chunks.length) return;
    paused = startPaused;
    const owner = new AbortController();
    active = owner;
    try {
      for (const chunk of chunks) {
        const currentSettings = reading?.settings ?? settings;
        const currentBehavior = currentSettings.readyBehavior ?? "play";
        publish({
          id,
          status: paused ? "paused" : "loading",
          provider: currentSettings.provider,
          phase: "connecting",
          readyBehavior: currentBehavior,
        });
        const fromOffset = Math.max(
          0,
          Math.min(offset, chunk.start + chunk.text.length) - chunk.start,
        );
        spokenAt = chunk.start + fromOffset;
        // A speed picked during the reading applies to the chunks after it too.
        const next = await prepare(
          chunk.text,
          currentSettings,
          owner.signal,
          fromOffset > 0 ? fromOffset : undefined,
          {
            hold: currentBehavior === "notify",
            id,
            isFullMessage: chunks.length === 1 && leadIn === 0 && fromOffset === 0,
          },
        );
        if (active !== owner) {
          dispose(next);
          return;
        }
        playback = next;
        chunkStart = chunk.start;
        chunkFrom = chunk.start + fromOffset;
        chunkEnd = chunk.start + chunk.text.length;
        if (next.words)
          unfollow = next.words((word) => {
            if (word) spokenAt = chunk.start + word.start;
            const position =
              word && readAloudPosition(speech, chunk.start + word.start, chunk.start + word.end);
            publishHighlight(position ? { id, ...position } : null);
          });
        if (next.subscribeProgress) {
          unprogress = next.subscribeProgress((nextProgress) => {
            if (active === owner) publishProgress(nextProgress);
          });
        }
        if (next.subscribeGeneration) {
          ungeneration = next.subscribeGeneration((update) => {
            if (active !== owner) return;
            const nextPhase = update.phase ?? state.phase;
            const nextTotal = update.totalChunks ?? state.totalChunks;
            const nextCompleted = update.completedChunks ?? state.completedChunks;
            if (
              nextPhase !== state.phase ||
              nextTotal !== state.totalChunks ||
              nextCompleted !== state.completedChunks
            ) {
              publish({
                ...state,
                ...(nextPhase !== undefined ? { phase: nextPhase } : {}),
                ...(nextTotal !== undefined ? { totalChunks: nextTotal } : {}),
                ...(nextCompleted !== undefined ? { completedChunks: nextCompleted } : {}),
              });
            }
          });
        }
        if (levelListeners.size) followLevels();
        // Playback can fail while the platform is still activating its audio session.
        void next.finished.catch(() => {});

        // Notify-when-ready: finish buffering in the background, then wait in `"ready"` until Play
        // (or immediately begin playing if the user toggles back to `"play"` mid-generation).
        if (!paused && (reading?.settings.readyBehavior ?? "play") === "notify") {
          if (next.readyToPlay) {
            const readyOutcome = await new Promise<"ready" | "switch-to-play">(
              (resolve, reject) => {
                let settled = false;
                switchToPlayPending = () => {
                  if (settled) return;
                  settled = true;
                  switchToPlayPending = null;
                  resolve("switch-to-play");
                };
                next.readyToPlay!.then(
                  () => {
                    if (settled) return;
                    settled = true;
                    switchToPlayPending = null;
                    resolve("ready");
                  },
                  (err) => {
                    if (settled) return;
                    settled = true;
                    switchToPlayPending = null;
                    reject(err);
                  },
                );
              },
            );
            if (active !== owner) return;
            if (readyOutcome === "switch-to-play") {
              void next.readyToPlay.catch(() => {});
            }
          }
          if (
            active === owner &&
            !paused &&
            (reading?.settings.readyBehavior ?? "play") === "notify"
          ) {
            publishProgress({ ...progress, readyToPlay: true });
            publish({
              ...state,
              id,
              status: "ready",
              phase: "ready",
              readyBehavior: "notify",
            });
            hooks?.onReady?.({ id, durationSeconds: progress.durationSeconds });
            await new Promise<void>((resolve) => {
              resumePending = resolve;
            });
            if (active !== owner) return;
          }
        }

        await waitForResume();
        if (active !== owner) return;
        do {
          starting = true;
          await next.play();
          if (active !== owner) return;
          starting = false;
          if (paused) {
            next.pause();
            await waitForResume();
            if (active !== owner) return;
          } else break;
        } while (active === owner);
        publish({
          ...state,
          id,
          status: "playing",
          readyBehavior: reading?.settings.readyBehavior ?? "play",
        });
        await next.finished;
        if (active !== owner) return;
        stopFollowing();
        dispose(next);
        playback = null;
      }
      if (active === owner) release();
    } catch (error) {
      if (active !== owner) return;
      const message =
        error instanceof Error
          ? error.message
          : (await getMessages())(msg("Could not read this response."));
      if (active !== owner) return;
      release();
      publish({ id, status: "error", error: message });
    }
  };
  const isReading = (id: string) =>
    reading?.id === id && state.status !== "idle" && state.status !== "error";
  const controller = {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getProgress: () => progress,
    subscribeProgress: (listener: () => void) => {
      progressListeners.add(listener);
      return () => {
        progressListeners.delete(listener);
      };
    },
    getHighlight: () => highlight,
    getReadingMarkdown: (id: string) => (reading?.id === id ? reading.markdown : undefined),
    subscribeHighlight: (listener: () => void) => {
      highlightListeners.add(listener);
      return () => {
        highlightListeners.delete(listener);
      };
    },
    stop,
    pause() {
      if (disposing || !active || (state.status !== "playing" && state.status !== "loading"))
        return;
      paused = true;
      publish({ ...state, status: "paused" });
      if (!starting) playback?.pause();
    },
    async resume() {
      if ((state.status !== "paused" && state.status !== "ready") || !active) return;
      paused = false;
      if (resumePending) {
        const resume = resumePending;
        resumePending = null;
        publish({ ...state, status: "loading" });
        resume();
        return;
      }
      if (starting || !playback) {
        publish({ ...state, status: "loading" });
        return;
      }
      const owner = active;
      const id = state.id;
      try {
        starting = true;
        publish({ ...state, status: "loading" });
        await playback.play();
        if (active === owner) {
          starting = false;
          if (paused) playback.pause();
          else publish({ ...state, status: "playing" });
        }
      } catch {
        if (active !== owner) return;
        const resolve = await getMessages();
        if (active === owner) {
          release();
          publish({ id, status: "error", error: resolve(msg("Could not resume speech.")) });
        }
      }
    },
    start,
    /** What message `id`'s read-aloud button does; see `readAloudButtonAction`. */
    async toggle(id: string, markdown: string, settings: ReadAloudSettings) {
      const action = readAloudButtonAction(state, id);
      if (action === "stop" || action === "cancel") stop();
      else if (action === "resume" || action === "play") await controller.resume();
      else await start(id, markdown, settings);
    },
    /** Live-toggles Play when ready vs Notify when ready, even mid-generation. */
    setReadyBehavior(behavior: ReadAloudReadyBehavior) {
      if (reading) {
        reading = { ...reading, settings: { ...reading.settings, readyBehavior: behavior } };
      }
      if (state.status !== "idle" && state.status !== "error") {
        publish({ ...state, readyBehavior: behavior });
      }
      if (behavior === "play") {
        if (switchToPlayPending) {
          const trigger = switchToPlayPending;
          switchToPlayPending = null;
          trigger();
        } else if (state.status === "ready") {
          void controller.resume();
        }
      }
    },
    /** Whether message `id` is being read, paused, ready, or made into speech. */
    isReading,
    /**
     * While message `id` is being read, reads it again from markdown offset `from` with the same
     * settings; null when it is not being read.
     */
    jump(id: string, from: number) {
      return reading && isReading(id) ? start(id, reading.markdown, reading.settings, from) : null;
    },
    /**
     * While message `id` is being read, moves to the word at markdown offset `from`: within the
     * audio when its time is known, otherwise by reading again from that word. Null when `id` is
     * not being read.
     */
    seek(id: string, from: number) {
      if (!reading || !isReading(id)) return null;
      const speech = readAloudSpeech(
        reading.markdown,
        reading.settings.skipCodeBlocks,
        reading.words,
      );
      const at = spokenWordStart(speech, from);
      if (at === undefined) return null;
      if (at >= chunkFrom && at < chunkEnd && playback?.seek?.(at - chunkStart))
        return Promise.resolve();
      return start(id, reading.markdown, reading.settings, from, true);
    },
    /** Seeks directly to an absolute time in seconds, clamped to available audio. */
    seekSeconds(targetSeconds: number) {
      if (!playback?.seekSeconds || !Number.isFinite(targetSeconds)) return false;
      const max = progress.durationSeconds ?? progress.bufferedSeconds;
      const clamped = Math.max(0, max > 0 ? Math.min(targetSeconds, max) : targetSeconds);
      return playback.seekSeconds(clamped);
    },
    /** Skips forward or backward by `deltaSeconds` (e.g. -5 / +5), clamped safely. */
    skipBy(deltaSeconds: number) {
      return controller.seekSeconds(progress.currentSeconds + deltaSeconds);
    },
    /** Skips to the previous (-1) or next (+1) heading or block section in the current reply. */
    skipSection(direction: -1 | 1) {
      if (!reading || !isReading(reading.id)) return null;
      const speech = readAloudSpeech(
        reading.markdown,
        reading.settings.skipCodeBlocks,
        reading.words,
      );
      const targetOffset = readAloudSectionOffset(speech, spokenAt, direction);
      if (targetOffset === null) return null;
      if (
        targetOffset >= chunkFrom &&
        targetOffset < chunkEnd &&
        playback?.seek?.(targetOffset - chunkStart)
      ) {
        spokenAt = targetOffset;
        return Promise.resolve();
      }
      const sourceOffset = speech.sources.slice(targetOffset).find((source) => source >= 0);
      if (sourceOffset === undefined) return null;
      return start(
        reading.id,
        reading.markdown,
        reading.settings,
        sourceOffset,
        true,
        targetOffset,
        state.status === "paused" || state.status === "ready",
      );
    },
    /** Reads on at `speed`; players that cannot change rate read again from the current word. */
    setSpeed(speed: number) {
      if (!reading) return null;
      const current = reading;
      reading = { ...current, settings: { ...current.settings, speed } };
      if (playback?.setSpeed) {
        playback.setSpeed(speed);
        return Promise.resolve();
      }
      const speech = readAloudSpeech(
        current.markdown,
        current.settings.skipCodeBlocks,
        current.words,
      );
      const from = speech.sources.slice(spokenAt).find((source) => source >= 0);
      return from === undefined
        ? null
        : start(current.id, current.markdown, reading.settings, from, true, spokenAt);
    },
    /** How loud the reply being read is, from 0 to 1, while it plays. */
    subscribeLevel(listener: (level: number) => void) {
      levelListeners.add(listener);
      if (levelListeners.size === 1) followLevels();
      return () => {
        levelListeners.delete(listener);
        if (levelListeners.size) return;
        unlevel?.();
        unlevel = null;
      };
    },
  };
  return controller;
}
