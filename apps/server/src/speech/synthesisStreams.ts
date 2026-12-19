import {
  SPEECH_SYNTHESIS_AUDIO_PATH,
  SpeechSynthesisError,
  type ServerSettingsError,
  type SpeechSynthesisLevel,
  type SpeechSynthesisProvider,
  type SpeechSynthesisRequest,
  type SpeechSynthesisTimings,
  type SpeechSynthesisWord,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as CloudSpeech from "./CloudSpeech.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as OtisSpeechSynthesis from "./OtisSpeechSynthesis.ts";
import * as SpeechAligner from "./SpeechAligner.ts";
import { MP3_ENCODER_DELAY_SAMPLES, mp3Duration, speechLevels } from "./synthesisTimings.ts";

// A started stream nobody opens is abandoned.
const UNREAD_GRACE: Duration.Input = "30 seconds";
// Players reconnect, such as Safari probing a byte range before the real request.
const RECONNECT_GRACE: Duration.Input = "5 seconds";
// Finished audio stays for players that re-request it after playing.
const FINISHED_RETENTION: Duration.Input = "2 minutes";
// Notify-when-ready pre-rendered streams stay around much longer while the user finishes reading.
const PREPARE_UNREAD_GRACE: Duration.Input = "10 minutes";
const PREPARE_FINISHED_RETENTION: Duration.Input = "15 minutes";
// A timings read answers by then even when nothing changed, so a lost client is not held.
const TIMINGS_WAIT: Duration.Input = "10 seconds";
// Near-boundary seeks (e.g. rounding at the end of buffered audio) clamp to the final frame.
const SEEK_BOUNDARY_TOLERANCE_SECONDS = 0.1;

const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

function joined(chunks: ReadonlyArray<Uint8Array>) {
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

type JobProgress = {
  readonly count: number;
  readonly words: number;
  readonly levels: number;
  readonly bufferedSeconds: number;
  readonly totalChunks: number | undefined;
  readonly completedChunks: number | undefined;
  readonly done: boolean;
  /** Every word is timed; can trail `done` while the last audio is aligned. */
  readonly timed: boolean;
};

type Job = {
  readonly chunks: Uint8Array[];
  readonly offsets: number[];
  complete?: Uint8Array;
  readonly words: SpeechSynthesisWord[];
  readonly levels: SpeechSynthesisLevel[];
  readonly duration: ReturnType<typeof mp3Duration>;
  readonly progress: SubscriptionRef.SubscriptionRef<JobProgress>;
  readonly hold: boolean;
  fiber?: Fiber.Fiber<void>;
  alignment?: Fiber.Fiber<void>;
  failed: boolean;
  readers: number;
  everRead: boolean;
  idle: number;
};

export type SpeechSynthesisAudioRead =
  | {
      readonly kind: "complete";
      readonly bytes: Uint8Array;
      readonly startSeconds: number;
    }
  | {
      readonly kind: "stream";
      readonly stream: Stream.Stream<Uint8Array>;
      readonly startSeconds: number;
    };

export class SpeechSynthesisStreams extends Context.Service<
  SpeechSynthesisStreams,
  {
    /** Resolves with a token once the first audio (or chunk progress / hold) exists, so provider errors surface here. */
    readonly start: (
      provider: SpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) => Effect.Effect<string, SpeechSynthesisError | ServerSettingsError>;
    /**
     * The audio from its start, or from the frame playing at `at` seconds, then live as it is
     * produced; `undefined` once expired or before that audio exists.
     */
    readonly read: (
      token: string,
      at?: number,
    ) => Effect.Effect<Stream.Stream<Uint8Array> | undefined>;
    /** Audio stream or complete buffer plus its exact start time for HTTP range and header support. */
    readonly readAudio?: (
      token: string,
      at?: number,
    ) => Effect.Effect<SpeechSynthesisAudioRead | undefined>;
    /**
     * Words after the first `after`, once there are any or synthesis ends; with `levelsAfter`,
     * levels after that many too, and new levels or chunk/buffer progress answer as well.
     */
    readonly timings: (
      token: string,
      after: number,
      levelsAfter?: number,
    ) => Effect.Effect<SpeechSynthesisTimings>;
    /** Immediately cancels an active or held synthesis job and interrupts its upstream provider. */
    readonly cancel: (token: string) => Effect.Effect<void>;
  }
>()("t3/speech/synthesisStreams/SpeechSynthesisStreams") {}

function parseByteRange(
  header: string | undefined,
  totalBytes: number,
): { readonly start: number; readonly end: number } | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";
  if (totalBytes === 0) return "invalid";
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, totalBytes - suffix);
    end = totalBytes - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalBytes - 1;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start >= totalBytes ||
      end < start
    ) {
      return "invalid";
    }
    end = Math.min(end, totalBytes - 1);
  }
  return { start, end };
}

const make = Effect.gen(function* () {
  const cloud = yield* CloudSpeech.CloudSpeech;
  const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
  const otis = yield* OtisSpeechSynthesis.OtisSpeechSynthesis;
  const aligner = yield* SpeechAligner.SpeechAligner;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const jobs = new Map<string, Job>();

  // A later reader or idle period supersedes this one through `job.idle`.
  const expireWhenIdle = Effect.fnUntraced(function* (token: string, job: Job) {
    const generation = ++job.idle;
    const { done } = yield* SubscriptionRef.get(job.progress);
    const delay = done
      ? job.hold
        ? PREPARE_FINISHED_RETENTION
        : FINISHED_RETENTION
      : job.everRead
        ? RECONNECT_GRACE
        : job.hold
          ? PREPARE_UNREAD_GRACE
          : UNREAD_GRACE;
    yield* Effect.sleep(delay);
    if (job.idle !== generation || job.readers > 0) return;
    jobs.delete(token);
    if (job.fiber) yield* Fiber.interrupt(job.fiber);
    if (job.alignment) yield* Fiber.interrupt(job.alignment);
  });

  const start = Effect.fn("SpeechSynthesisStreams.start")(function* (
    provider: SpeechSynthesisProvider,
    request: SpeechSynthesisRequest,
  ) {
    const source: Stream.Stream<
      CloudSpeech.SpeechSynthesisPart,
      SpeechSynthesisError | ServerSettingsError
    > =
      provider === "otis"
        ? otis.stream(request)
        : provider === "local"
          ? local.stream(request)
          : cloud.stream(provider, request);
    const first = yield* Deferred.make<void, SpeechSynthesisError | ServerSettingsError>();
    const hold = request.hold === true;
    const job: Job = {
      chunks: [],
      offsets: [],
      words: [],
      levels: [],
      duration: mp3Duration(),
      progress: yield* SubscriptionRef.make<JobProgress>({
        count: 0,
        words: 0,
        levels: 0,
        bufferedSeconds: 0,
        totalChunks: undefined,
        completedChunks: undefined,
        done: false,
        timed: false,
      }),
      hold,
      failed: false,
      readers: 0,
      everRead: false,
      idle: 0,
    };
    const publishWords = (words: ReadonlyArray<SpeechSynthesisWord>) =>
      words.length
        ? Effect.sync(() => job.words.push(...words)).pipe(
            Effect.andThen(
              SubscriptionRef.update(job.progress, (progress) => ({
                ...progress,
                words: job.words.length,
              })),
            ),
          )
        : Effect.void;
    const publishLevels = (levels: ReadonlyArray<SpeechSynthesisLevel>) =>
      levels.length
        ? Effect.sync(() => job.levels.push(...levels)).pipe(
            Effect.andThen(
              SubscriptionRef.update(job.progress, (progress) => ({
                ...progress,
                levels: job.levels.length,
              })),
            ),
          )
        : Effect.void;
    const initialPrebufferSeconds = provider === "otis" ? 0.5 : 0;
    const publishChunk = (chunk: Uint8Array) =>
      Effect.sync(() => {
        job.offsets.push(job.duration.byteLength);
        job.chunks.push(chunk);
        job.duration.push(chunk);
      }).pipe(
        Effect.andThen(
          SubscriptionRef.update(job.progress, (progress) => ({
            ...progress,
            count: job.chunks.length,
            bufferedSeconds: round(job.duration.seconds),
          })),
        ),
        Effect.andThen(() =>
          job.duration.seconds >= initialPrebufferSeconds
            ? Deferred.succeed(first, undefined)
            : Effect.void,
        ),
      );
    // Speech that starts at a word is made from its sentence's start for context. Its audio is
    // held until that word is timed, then released from the frame it starts in, with the
    // earlier words dropped and later ones shifted to the released audio's clock.
    const from =
      request.from !== undefined && request.from < request.text.length ? request.from : 0;
    const lead =
      from > 0
        ? {
            held: [] as Uint8Array[],
            words: [] as SpeechSynthesisWord[],
            levels: [] as SpeechSynthesisLevel[],
            cut: -1,
            // The whole synthesis, lead-in included, which its PCM and timings are measured on.
            total: mp3Duration(),
          }
        : undefined;
    const publishChunkProgress = (progress: {
      readonly totalChunks: number;
      readonly completedChunks: number;
    }) =>
      SubscriptionRef.update(job.progress, (current) => ({
        ...current,
        totalChunks: progress.totalChunks,
        completedChunks: progress.completedChunks,
      }));
    const shifted = (words: ReadonlyArray<SpeechSynthesisWord>, cut: number) =>
      words
        .filter((word) => word.end > from)
        .map((word) => ({
          ...word,
          startSeconds: round(Math.max(0, word.startSeconds - cut)),
          endSeconds: round(Math.max(0, word.endSeconds - cut)),
        }));
    const shiftedLevels = (levels: ReadonlyArray<SpeechSynthesisLevel>, cut: number) =>
      levels
        .filter((level) => level.seconds >= cut)
        .map((level) => ({ ...level, seconds: round(level.seconds - cut) }));
    // `force` releases what is held once no more timings can come, from the start if need be.
    const release = (force: boolean) =>
      Effect.suspend(() => {
        if (!lead || lead.cut >= 0) return Effect.void;
        const target = lead.words.find((word) => word.end > from)?.startSeconds;
        if (target === undefined && !force) return Effect.void;
        const frame =
          (target === undefined
            ? undefined
            : lead.total.frameAtTime(target, force ? SEEK_BOUNDARY_TOLERANCE_SECONDS : 0)) ??
          (force ? { offset: 0, seconds: 0 } : undefined);
        if (!frame) return Effect.void;
        lead.cut = frame.seconds;
        const words = shifted(lead.words, frame.seconds);
        const levels = shiftedLevels(lead.levels, frame.seconds);
        const bytes = joined(lead.held);
        lead.held = [];
        lead.words = [];
        lead.levels = [];
        const audio = bytes.subarray(frame.offset);
        return (audio.length ? publishChunk(audio) : Effect.void).pipe(
          Effect.andThen(publishWords(words)),
          Effect.andThen(publishLevels(levels)),
        );
      });
    const addWords = (words: ReadonlyArray<SpeechSynthesisWord>) => {
      if (!lead) return publishWords(words);
      if (lead.cut >= 0) return publishWords(shifted(words, lead.cut));
      lead.words.push(...words);
      return release(false);
    };
    // Loudness is measured on the PCM, which is what the MP3 holds after its encoder delay.
    const addLevels = (audio: SpeechAligner.AlignmentAudio) => {
      const levels = speechLevels(
        audio.pcm,
        audio.rate,
        audio.startSeconds + MP3_ENCODER_DELAY_SAMPLES / audio.rate,
      );
      if (!lead) return publishLevels(levels);
      if (lead.cut >= 0) return publishLevels(shiftedLevels(levels, lead.cut));
      lead.levels.push(...levels);
      return Effect.void;
    };
    const addChunk = (chunk: Uint8Array) => {
      if (!lead || lead.cut >= 0) return publishChunk(chunk);
      lead.total.push(chunk);
      lead.held.push(chunk);
      return release(false);
    };
    // Audio that comes without word timings is timed from its PCM, off the audio's own path.
    const pcm = yield* Queue.unbounded<SpeechAligner.AlignmentAudio, Cause.Done>();
    job.alignment = yield* Effect.gen(function* () {
      // Opened on the first PCM, so providers with their own timings never load a model.
      const opened: { session?: SpeechAligner.AlignmentSession | undefined } = {};
      yield* Stream.fromQueue(pcm).pipe(
        Stream.runForEach((part) =>
          Effect.gen(function* () {
            if (!("session" in opened)) {
              opened.session = yield* aligner.session(request.text, request.language);
              // Without a timing model the word is never timed; play from the lead-in instead.
              if (!opened.session) yield* release(true);
            }
            if (opened.session) yield* addWords(yield* opened.session.push(part));
          }),
        ),
      );
      if (opened.session && !job.failed) yield* addWords(yield* opened.session.finish);
      yield* release(true);
    }).pipe(
      Effect.ensuring(
        SubscriptionRef.update(job.progress, (progress) => ({ ...progress, timed: true })),
      ),
      Effect.forkIn(scope),
    );
    job.fiber = yield* source.pipe(
      Stream.runForEach((part) => {
        if ("pcm" in part) return addLevels(part).pipe(Effect.andThen(Queue.offer(pcm, part)));
        if ("progress" in part) return publishChunkProgress(part.progress);
        if (!(part instanceof Uint8Array)) return addWords(part.words);
        return addChunk(part);
      }),
      Effect.onExit((exit) => {
        job.failed = Exit.isFailure(exit);
        Queue.endUnsafe(pcm);
        const alignment = job.alignment;
        // Held audio is released by the alignment once it has timed the last of it.
        return (lead && alignment ? Fiber.await(alignment) : Effect.void).pipe(
          Effect.andThen(release(true)),
          Effect.andThen(
            Effect.suspend(() => {
              if (!job.failed && job.chunks.length === 0) job.failed = true;
              return SubscriptionRef.update(job.progress, (progress) => ({
                ...progress,
                count: job.chunks.length,
                bufferedSeconds: round(job.duration.seconds),
                done: true,
              }));
            }).pipe(
              Effect.andThen(
                Exit.isFailure(exit)
                  ? Deferred.failCause(first, exit.cause)
                  : job.chunks.length
                    ? Deferred.succeed(first, undefined)
                    : Effect.logWarning("Speech synthesis produced no audio.", { provider }).pipe(
                        Effect.andThen(
                          Deferred.fail(
                            first,
                            new SpeechSynthesisError({ provider, reason: "unavailable" }),
                          ),
                        ),
                      ),
              ),
            ),
          ),
        );
      }),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    const synthesis = job.fiber;
    if (!hold) {
      yield* Deferred.await(first).pipe(Effect.onInterrupt(() => Fiber.interrupt(synthesis)));
    }
    const token = yield* random.uuidV4();
    jobs.set(token, job);
    yield* expireWhenIdle(token, job).pipe(Effect.forkIn(scope));
    return token;
  });

  const openRead = Effect.fn("SpeechSynthesisStreams.openRead")(function* (
    token: string,
    at?: number,
  ): Effect.fn.Return<SpeechSynthesisAudioRead | undefined> {
    const job = jobs.get(token);
    if (!job) return undefined;
    const currentProgress = yield* SubscriptionRef.get(job.progress);
    const frame =
      at === undefined
        ? { seconds: 0, offset: 0 }
        : job.duration.frameAtTime(at, SEEK_BOUNDARY_TOLERANCE_SECONDS);
    if (!frame) return undefined;
    const startSeconds = round(frame.seconds);
    if (currentProgress.done && !job.failed) {
      // Rebase the chunk views so live readers keep their indices without retaining two copies.
      if (!job.complete) {
        const complete = joined(job.chunks);
        job.complete = complete;
        for (const [index, offset] of job.offsets.entries()) {
          job.chunks[index] = complete.subarray(offset, job.offsets[index + 1]);
        }
      }
      const bytes = job.complete.subarray(frame.offset);
      job.everRead = true;
      job.idle++;
      yield* expireWhenIdle(token, job).pipe(Effect.forkIn(scope));
      return { kind: "complete" as const, bytes, startSeconds };
    }

    let served = 0;
    let head: Stream.Stream<Uint8Array> = Stream.empty;
    if (at !== undefined) {
      let high = job.offsets.length;
      while (served < high) {
        const middle = (served + high) >>> 1;
        if (job.offsets[middle]! <= frame.offset) served = middle + 1;
        else high = middle;
      }
      const index = served - 1;
      head = Stream.make(job.chunks[index]!.subarray(frame.offset - job.offsets[index]!));
    }
    const tracked = Effect.acquireRelease(
      Effect.sync(() => {
        job.readers++;
        job.everRead = true;
        job.idle++;
      }),
      () =>
        Effect.suspend(() =>
          --job.readers === 0
            ? expireWhenIdle(token, job).pipe(Effect.forkIn(scope), Effect.asVoid)
            : Effect.void,
        ),
    );
    const stream = Stream.unwrap(
      tracked.pipe(
        Effect.as(
          SubscriptionRef.changes(job.progress).pipe(
            Stream.takeUntil((progress) => progress.done),
            Stream.mapAccum(
              () => served,
              (sent, progress) => [
                Math.max(sent, progress.count),
                job.chunks.slice(sent, progress.count),
              ],
            ),
            // A cut-off stream must fail the player rather than end as if complete.
            Stream.concat(
              Stream.suspend(() =>
                job.failed ? Stream.die(new Error("Speech synthesis failed.")) : Stream.empty,
              ),
            ),
            (live) => Stream.concat(head, live),
          ),
        ),
      ),
    );
    return { kind: "stream" as const, stream, startSeconds };
  });

  const read = (token: string, at?: number) =>
    openRead(token, at).pipe(
      Effect.map((result) =>
        !result
          ? undefined
          : result.kind === "complete"
            ? Stream.make(result.bytes)
            : result.stream,
      ),
    );

  const timings = Effect.fn("SpeechSynthesisStreams.timings")(function* (
    token: string,
    after: number,
    levelsAfter?: number,
  ) {
    const job = jobs.get(token);
    if (!job) return { words: [], done: true, audioDone: true };
    const initial = yield* SubscriptionRef.get(job.progress);
    const hasImmediate =
      initial.timed ||
      initial.words > after ||
      (levelsAfter !== undefined && initial.levels > levelsAfter);
    if (!hasImmediate) {
      yield* SubscriptionRef.changes(job.progress).pipe(
        Stream.filter(
          (progress) =>
            progress.timed ||
            progress.words > after ||
            (levelsAfter !== undefined && progress.levels > levelsAfter) ||
            progress.done !== initial.done ||
            progress.totalChunks !== initial.totalChunks ||
            progress.completedChunks !== initial.completedChunks ||
            progress.bufferedSeconds - initial.bufferedSeconds >= 0.5,
        ),
        Stream.runHead,
        Effect.timeoutOption(TIMINGS_WAIT),
      );
    }
    const current = yield* SubscriptionRef.get(job.progress);
    return {
      words: job.words.slice(after),
      ...(levelsAfter === undefined ? {} : { levels: job.levels.slice(levelsAfter) }),
      done: current.timed,
      ...(current.timed && !job.failed ? { durationSeconds: job.duration.seconds } : {}),
      bufferedSeconds: current.bufferedSeconds,
      audioDone: current.done,
      ...(job.failed ? { failed: true } : {}),
      ...(current.totalChunks !== undefined ? { totalChunks: current.totalChunks } : {}),
      ...(current.completedChunks !== undefined
        ? { completedChunks: current.completedChunks }
        : {}),
    };
  });

  const cancel = Effect.fn("SpeechSynthesisStreams.cancel")(function* (token: string) {
    const job = jobs.get(token);
    if (!job) return;
    jobs.delete(token);
    job.idle++;
    if (job.fiber) yield* Fiber.interrupt(job.fiber);
    if (job.alignment) yield* Fiber.interrupt(job.alignment);
  });

  return SpeechSynthesisStreams.of({ start, read, readAudio: openRead, timings, cancel });
});

export const layer = Layer.effect(SpeechSynthesisStreams, make);

export const speechSynthesisAudioRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const streams = yield* SpeechSynthesisStreams;
    return HttpRouter.add(
      "GET",
      SPEECH_SYNTHESIS_AUDIO_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = HttpServerRequest.toURL(request);
        const token = Option.flatMapNullishOr(url, (value) => value.searchParams.get("token"));
        // `at`, in seconds, starts the audio there for players that cannot seek it.
        const at = Option.flatMapNullishOr(url, (value) => value.searchParams.get("at")).pipe(
          Option.map(Number),
          Option.filter((seconds) => Number.isFinite(seconds) && seconds >= 0),
          Option.getOrUndefined,
        );
        if (Option.isNone(token)) return HttpServerResponse.empty({ status: 404 });
        const audio = streams.readAudio
          ? yield* streams.readAudio(token.value, at)
          : yield* streams
              .read(token.value, at)
              .pipe(
                Effect.map((stream) =>
                  stream ? { kind: "stream" as const, stream, startSeconds: at ?? 0 } : undefined,
                ),
              );
        if (!audio) return HttpServerResponse.empty({ status: 404 });
        const startHeaders = {
          "access-control-expose-headers": "X-Audio-Start-Seconds",
          "x-audio-start-seconds": String(audio.startSeconds),
        };
        if (request.method === "HEAD")
          return HttpServerResponse.empty({
            status: 200,
            headers: { ...startHeaders, "cache-control": "no-store" },
          });
        if (audio.kind === "complete") {
          const total = audio.bytes.byteLength;
          const rangeHeader = request.headers["range"];
          const parsedRange = parseByteRange(rangeHeader, total);
          if (parsedRange === "invalid") {
            return HttpServerResponse.empty({
              status: 416,
              headers: {
                "content-range": `bytes */${total}`,
                "accept-ranges": "bytes",
                "cache-control": "no-store, no-transform",
                ...startHeaders,
              },
            });
          }
          if (parsedRange) {
            const slice = audio.bytes.subarray(parsedRange.start, parsedRange.end + 1);
            return HttpServerResponse.uint8Array(slice, {
              status: 206,
              contentType: "audio/mpeg",
              headers: {
                "accept-ranges": "bytes",
                "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${total}`,
                "content-length": String(slice.byteLength),
                "cache-control": "no-store, no-transform",
                ...startHeaders,
              },
            });
          }
          return HttpServerResponse.uint8Array(audio.bytes, {
            status: 200,
            contentType: "audio/mpeg",
            headers: {
              "accept-ranges": "bytes",
              "content-length": String(total),
              "cache-control": "no-store, no-transform",
              ...startHeaders,
            },
          });
        }
        return HttpServerResponse.stream(audio.stream, {
          contentType: "audio/mpeg",
          // no-transform keeps compression and proxies from buffering the live stream.
          headers: {
            "cache-control": "no-store, no-transform",
            ...startHeaders,
          },
        });
      }),
    );
  }),
);
