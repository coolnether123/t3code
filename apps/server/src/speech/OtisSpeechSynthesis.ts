// oxlint-disable effecttsgo/node-builtin-import -- Loopback Otis speech gateway uses raw node:http (agent: false, explicit abort, no Node fetch idle timeout) and reads the local token file directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  SpeechSynthesisError,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisRequest,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { SpeechSynthesisPart } from "./CloudSpeech.ts";
import {
  isEncodableFormat,
  MAX_SYNTHESIS_BYTES,
  speechSentenceSpans,
  splitAtPunctuation,
  streamingMp3Encoder,
} from "./synthesisAudio.ts";

export const OTIS_DEFAULT_MODEL = "breeze-tts-2";
export const OTIS_DEFAULT_VOICE = "otis";
const OTIS_DEFAULT_URL = "http://127.0.0.1:8798";
const OTIS_MAX_SPAN_CHARS = 1600;
const CONTROL_TIMEOUT_MS = 5_000;
const CANCEL_TIMEOUT_MS = 2_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const VOICE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface OtisSpeechConfig {
  readonly baseUrl?: string;
  readonly tokenFile?: string;
}

interface ParsedOrigin {
  readonly hostname: string;
  readonly port: number;
  readonly origin: string;
}

/** Validates that `raw` is a strict loopback HTTP origin (`http://127.0.0.1[:port]`). */
export function parseOtisSpeechBaseUrl(raw: string): ParsedOrigin {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Otis speech service URL is invalid.");
  }
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Otis speech service URL must be a loopback http://127.0.0.1 origin.");
  }
  const port = url.port ? Number(url.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Otis speech service URL has an invalid port.");
  }
  return {
    hostname: url.hostname,
    port,
    origin: `http://${url.hostname}${url.port ? `:${url.port}` : ""}`,
  };
}

function defaultTokenFile() {
  const localAppData =
    process.env.LOCALAPPDATA ?? NodePath.join(NodeOS.homedir(), "AppData", "Local");
  return NodePath.join(localAppData, "Otis", "speech-service", "otis-local.token");
}

function resolveBaseUrl(config?: OtisSpeechConfig) {
  return (
    config?.baseUrl ??
    process.env.OTIS_SPEECH_SERVICE_URL ??
    process.env.OTIS_SPEECH_URL ??
    OTIS_DEFAULT_URL
  );
}

function resolveTokenFile(config?: OtisSpeechConfig) {
  return (
    config?.tokenFile ??
    process.env.OTIS_SPEECH_SERVICE_TOKEN_FILE ??
    process.env.OTIS_SPEECH_TOKEN_FILE ??
    defaultTokenFile()
  );
}

async function readOtisToken(tokenFile: string): Promise<string> {
  if (!NodePath.isAbsolute(tokenFile)) {
    throw new Error("Otis speech token file path must be absolute.");
  }
  let raw: string;
  try {
    raw = await NodeFSP.readFile(tokenFile, "utf8");
  } catch {
    throw new Error("Otis speech service token file could not be read.");
  }
  const token = raw.trim();
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error("Otis speech service token file is invalid.");
  }
  return token;
}

interface RawResponse {
  readonly statusCode: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly response: NodeHttp.IncomingMessage;
}

function openLoopbackRequest(input: {
  readonly origin: ParsedOrigin;
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly token: string;
  readonly body?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const signals: AbortSignal[] = [];
    if (input.signal) signals.push(input.signal);
    if (input.timeoutMs !== undefined) signals.push(AbortSignal.timeout(input.timeoutMs));
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    if (signal?.aborted) {
      reject(new Error("Otis speech request aborted."));
      return;
    }

    const bodyBuffer = input.body !== undefined ? Buffer.from(input.body, "utf8") : undefined;
    const headers: Record<string, string | number> = {
      authorization: `Bearer ${input.token}`,
      accept: "application/json, audio/pcm;q=0.9, */*;q=0.1",
      ...(bodyBuffer !== undefined
        ? {
            "content-type": "application/json",
            "content-length": bodyBuffer.byteLength,
          }
        : {}),
    };

    const req = NodeHttp.request(
      {
        hostname: input.origin.hostname,
        port: input.origin.port,
        method: input.method,
        path: input.path,
        headers,
        agent: false,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.destroy();
          cleanup();
          reject(new Error("Otis speech service redirect refused."));
          return;
        }
        cleanup();
        resolve({ statusCode, headers: res.headers, response: res });
      },
    );

    const onAbort = () => {
      req.destroy(new Error("Otis speech request aborted."));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.on("error", () => {
      cleanup();
      reject(new Error("Otis speech service is unreachable."));
    });

    if (bodyBuffer !== undefined) req.write(bodyBuffer);
    req.end();
  });
}

async function readResponseJson(
  res: NodeHttp.IncomingMessage,
  signal?: AbortSignal,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  const onAbort = () => res.destroy();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of res) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
      size += buf.byteLength;
      if (size > MAX_JSON_BYTES) {
        res.destroy();
        throw new Error("Otis speech response exceeded size limit.");
      }
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks, size).toString("utf8");
    return text.trim() ? JSON.parse(text) : {};
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function drainResponse(res: NodeHttp.IncomingMessage) {
  try {
    res.resume();
    for await (const _ of res) {
      // Drain body cleanly.
    }
  } catch {
    res.destroy();
  }
}

/** Splits sentences longer than `maxChars` at punctuation while keeping exact UTF-16 offsets. */
export function otisSentenceSpans(text: string, maxChars = OTIS_MAX_SPAN_CHARS) {
  const result: Array<{ readonly text: string; readonly start: number; readonly end: number }> = [];
  const pushSub = (slice: string, baseStart: number) => {
    const trimmedStart = slice.length - slice.trimStart().length;
    const trimmed = slice.trim();
    if (!trimmed) return;
    const start = baseStart + trimmedStart;
    if (trimmed.length <= maxChars) {
      result.push({ text: trimmed, start, end: start + trimmed.length });
      return;
    }
    const halves = splitAtPunctuation(trimmed);
    if (!halves || halves[0] === undefined || halves[1] === undefined) {
      result.push({ text: trimmed, start, end: start + trimmed.length });
      return;
    }
    const [left, right] = halves;
    pushSub(left, start);
    pushSub(right, start + left.length);
  };
  for (const span of speechSentenceSpans(text)) {
    pushSub(span.text, span.start);
  }
  return result;
}

function formatVoiceDisplayName(name: string, speaksFor?: unknown): string {
  if (name === OTIS_DEFAULT_VOICE) return "Otis";
  if (name.startsWith("hw-") && typeof speaksFor === "string" && speaksFor.trim()) {
    return speaksFor.trim();
  }
  return name
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function degradedCatalog(error: string): SpeechSynthesisCatalog {
  return {
    defaultModel: OTIS_DEFAULT_MODEL,
    apiKeyProvider: null,
    supportsModelSelection: false,
    supportsVoiceSelection: true,
    speedAppliedByProvider: false,
    error,
    models: [],
  };
}

function healthyCatalog(
  voices: ReadonlyArray<string>,
  voiceNames: Record<string, string>,
): SpeechSynthesisCatalog {
  return {
    defaultModel: OTIS_DEFAULT_MODEL,
    apiKeyProvider: null,
    supportsModelSelection: false,
    supportsVoiceSelection: true,
    speedAppliedByProvider: false,
    models: [
      {
        id: OTIS_DEFAULT_MODEL,
        name: "Otis",
        description: "Local Otis speech service.",
        voices,
        voiceNames,
        languages: ["en"],
        speedAppliedByProvider: false,
      },
    ],
  };
}

interface OtisVoiceEntry {
  readonly name?: unknown;
  readonly status?: unknown;
  readonly breezeStatus?: unknown;
  readonly speaksFor?: unknown;
}

async function fetchOtisCatalog(config?: OtisSpeechConfig): Promise<SpeechSynthesisCatalog> {
  let origin: ParsedOrigin;
  let token: string;
  try {
    origin = parseOtisSpeechBaseUrl(resolveBaseUrl(config));
    token = await readOtisToken(resolveTokenFile(config));
  } catch (error) {
    return degradedCatalog(
      error instanceof Error ? error.message : "Otis speech service is not configured.",
    );
  }

  try {
    const { statusCode, response } = await openLoopbackRequest({
      origin,
      method: "GET",
      path: "/v1/speech/voices",
      token,
      timeoutMs: CONTROL_TIMEOUT_MS,
    });

    if (statusCode === 401 || statusCode === 403) {
      await drainResponse(response);
      return degradedCatalog("Otis speech service rejected authentication.");
    }

    if (statusCode === 404 || statusCode === 405 || statusCode === 501) {
      await drainResponse(response);
      // Older speech service without /v1/speech/voices: fall back to ["otis"] if status is healthy.
      const statusRes = await openLoopbackRequest({
        origin,
        method: "GET",
        path: "/v1/speech/status",
        token,
        timeoutMs: CONTROL_TIMEOUT_MS,
      });
      await drainResponse(statusRes.response);
      if (statusRes.statusCode >= 200 && statusRes.statusCode < 300) {
        return healthyCatalog([OTIS_DEFAULT_VOICE], { [OTIS_DEFAULT_VOICE]: "Otis" });
      }
      return degradedCatalog(`Otis speech service is unavailable (${statusRes.statusCode}).`);
    }

    if (statusCode < 200 || statusCode >= 300) {
      await drainResponse(response);
      return degradedCatalog(`Otis speech service returned HTTP ${statusCode}.`);
    }

    const parsed = (await readResponseJson(response)) as {
      readonly voices?: unknown;
      readonly liveStatus?: unknown;
    };
    const rawVoices = Array.isArray(parsed?.voices) ? (parsed.voices as OtisVoiceEntry[]) : [];
    const liveObserved = parsed?.liveStatus === "observed";
    const kept = rawVoices.filter(
      (entry): entry is OtisVoiceEntry & { readonly name: string } =>
        typeof entry?.name === "string" &&
        VOICE_PATTERN.test(entry.name) &&
        entry.status === "kept" &&
        (!liveObserved || entry.breezeStatus !== "missing"),
    );

    const seen = new Set<string>();
    const ordered: Array<OtisVoiceEntry & { readonly name: string }> = [];
    for (const entry of kept) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      ordered.push(entry);
    }
    ordered.sort((left, right) => {
      if (left.name === OTIS_DEFAULT_VOICE) return -1;
      if (right.name === OTIS_DEFAULT_VOICE) return 1;
      return left.name.localeCompare(right.name);
    });

    if (ordered.length === 0) {
      return healthyCatalog([OTIS_DEFAULT_VOICE], { [OTIS_DEFAULT_VOICE]: "Otis" });
    }

    const voices = ordered.map((entry) => entry.name);
    const voiceNames: Record<string, string> = {};
    for (const entry of ordered) {
      voiceNames[entry.name] = formatVoiceDisplayName(entry.name, entry.speaksFor);
    }
    return healthyCatalog(voices, voiceNames);
  } catch (error) {
    return degradedCatalog(
      error instanceof Error
        ? error.message
        : `Otis speech service is not reachable at ${origin.origin}.`,
    );
  }
}

async function cancelOtisJob(origin: ParsedOrigin, token: string, jobId: string) {
  try {
    const { response } = await openLoopbackRequest({
      origin,
      method: "DELETE",
      path: `/v1/speech/jobs/${encodeURIComponent(jobId)}`,
      token,
      timeoutMs: CANCEL_TIMEOUT_MS,
    });
    await drainResponse(response);
  } catch {
    // Best-effort cancellation on cleanup.
  }
}

async function ackOtisJob(
  origin: ParsedOrigin,
  token: string,
  jobId: string,
  deliveryToken: string,
) {
  if (!IDENTIFIER_PATTERN.test(deliveryToken)) return;
  try {
    const { response } = await openLoopbackRequest({
      origin,
      method: "POST",
      path: `/v1/speech/jobs/${encodeURIComponent(jobId)}/ack`,
      token,
      body: JSON.stringify({ deliveryToken }),
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
    await drainResponse(response);
  } catch {
    // Best-effort delivery receipt.
  }
}

async function submitOtisJobs(input: {
  readonly origin: ParsedOrigin;
  readonly token: string;
  readonly spans: ReadonlyArray<{ readonly text: string }>;
  readonly voice: string;
  readonly signal: AbortSignal;
}) {
  const submitRes = await openLoopbackRequest({
    origin: input.origin,
    method: "POST",
    path: "/v1/speech/jobs",
    token: input.token,
    body: JSON.stringify({
      lines: input.spans.map((span) => ({ input: span.text, voice: input.voice })),
      priority: "call",
      cache: true,
    }),
    signal: input.signal,
  });
  if (submitRes.statusCode !== 200 && submitRes.statusCode !== 202) {
    await drainResponse(submitRes.response);
    throw new Error(`Otis speech job submission failed (${submitRes.statusCode}).`);
  }
  const submitted = (await readResponseJson(submitRes.response, input.signal)) as {
    readonly jobs?: unknown;
  };
  const jobs = Array.isArray(submitted?.jobs) ? submitted.jobs : null;
  if (
    !jobs ||
    jobs.length !== input.spans.length ||
    jobs.some(
      (entry) =>
        !entry ||
        typeof entry !== "object" ||
        typeof (entry as { id?: unknown }).id !== "string" ||
        !IDENTIFIER_PATTERN.test((entry as { id: string }).id),
    )
  ) {
    throw new Error("Otis speech service returned invalid jobs.");
  }
  return jobs.map((entry) => (entry as { id: string }).id);
}

export class OtisSpeechSynthesis extends Context.Service<
  OtisSpeechSynthesis,
  {
    readonly catalog: Effect.Effect<SpeechSynthesisCatalog>;
    readonly stream: (
      request: SpeechSynthesisRequest,
    ) => Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError>;
  }
>()("t3/speech/OtisSpeechSynthesis") {}

export function makeOtisSpeechSynthesis(config?: OtisSpeechConfig) {
  const catalog = Effect.promise(() => fetchOtisCatalog(config));

  const stream = (
    request: SpeechSynthesisRequest,
  ): Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<
          SpeechSynthesisPart,
          SpeechSynthesisError | Cause.Done
        >();
        const spans = otisSentenceSpans(request.text);
        if (spans.length === 0) {
          Queue.endUnsafe(queue);
          return Stream.fromQueue(queue);
        }

        const voice =
          request.voice && VOICE_PATTERN.test(request.voice) ? request.voice : OTIS_DEFAULT_VOICE;

        // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Aborts active loopback HTTP requests on Effect interruption.
        const abort = new AbortController();
        const unfinishedJobIds = new Set<string>();
        let resolvedOrigin: ParsedOrigin | null = null;
        let resolvedToken: string | null = null;

        const cancelUnfinished = () => {
          const origin = resolvedOrigin;
          const token = resolvedToken;
          if (!origin || !token || unfinishedJobIds.size === 0) return Promise.resolve();
          const ids = [...unfinishedJobIds];
          unfinishedJobIds.clear();
          return Promise.allSettled(ids.map((id) => cancelOtisJob(origin, token, id))).then(
            () => {},
          );
        };

        const run = Effect.tryPromise({
          try: async () => {
            const origin = parseOtisSpeechBaseUrl(resolveBaseUrl(config));
            const token = await readOtisToken(resolveTokenFile(config));
            resolvedOrigin = origin;
            resolvedToken = token;

            const jobIds = await submitOtisJobs({
              origin,
              token,
              spans,
              voice,
              signal: abort.signal,
            });
            for (const id of jobIds) unfinishedJobIds.add(id);

            if (abort.signal.aborted) {
              await cancelUnfinished();
              return;
            }

            Queue.offerUnsafe(queue, {
              progress: { totalChunks: spans.length, completedChunks: 0 },
            });

            let encoder: Awaited<ReturnType<typeof streamingMp3Encoder>> | null = null;
            let encoderRate = 0;
            let seconds = 0;

            for (let index = 0; index < jobIds.length; index++) {
              const jobId = jobIds[index]!;
              const span = spans[index]!;
              const streamRes = await openLoopbackRequest({
                origin,
                method: "GET",
                path: `/v1/speech/jobs/${encodeURIComponent(jobId)}/stream`,
                token,
                signal: abort.signal,
              });
              const contentType = String(streamRes.headers["content-type"] ?? "").toLowerCase();
              const rate = Number(streamRes.headers["x-sample-rate"]);
              if (
                streamRes.statusCode !== 200 ||
                !contentType.startsWith("audio/pcm") ||
                !isEncodableFormat(rate, 1)
              ) {
                await drainResponse(streamRes.response);
                throw new Error("Otis speech stream returned invalid audio format.");
              }

              const deliveryHeader = streamRes.headers["x-speech-delivery-token"];
              const deliveryToken = typeof deliveryHeader === "string" ? deliveryHeader.trim() : "";

              if (!encoder || encoderRate !== rate) {
                if (encoder) {
                  const flushed = encoder.flush();
                  if (flushed.length) Queue.offerUnsafe(queue, flushed);
                }
                encoder = await streamingMp3Encoder(rate, 1);
                encoderRate = rate;
              }

              let bytes = 0;
              const onAbort = () => streamRes.response.destroy();
              abort.signal.addEventListener("abort", onAbort, { once: true });
              try {
                for await (const rawChunk of streamRes.response) {
                  if (abort.signal.aborted) break;
                  const chunk =
                    rawChunk instanceof Uint8Array
                      ? new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)
                      : Buffer.from(rawChunk as string);
                  bytes += chunk.byteLength;
                  if (bytes > MAX_SYNTHESIS_BYTES) {
                    streamRes.response.destroy();
                    throw new Error("Otis speech chunk exceeded maximum audio size.");
                  }
                  const { pcm, mp3 } = encoder.push(chunk);
                  if (pcm.length) {
                    Queue.offerUnsafe(queue, {
                      pcm,
                      rate,
                      startSeconds: seconds,
                      span: { start: span.start, end: span.end },
                    });
                    seconds += pcm.length / rate;
                  }
                  if (mp3.length) Queue.offerUnsafe(queue, mp3);
                }
              } finally {
                abort.signal.removeEventListener("abort", onAbort);
              }

              if (abort.signal.aborted) {
                await cancelUnfinished();
                return;
              }
              if (bytes === 0 || bytes % 2 !== 0) {
                throw new Error("Otis speech stream ended with incomplete PCM audio.");
              }

              unfinishedJobIds.delete(jobId);
              Queue.offerUnsafe(queue, {
                progress: { totalChunks: spans.length, completedChunks: index + 1 },
              });
              if (deliveryToken) {
                void ackOtisJob(origin, token, jobId, deliveryToken);
              }
            }

            if (encoder) {
              const tail = encoder.flush();
              if (tail.length) Queue.offerUnsafe(queue, tail);
            }
            Queue.endUnsafe(queue);
          },
          catch: (cause) =>
            new SpeechSynthesisError({
              provider: "otis",
              reason: "unavailable",
              cause,
            }),
        }).pipe(
          Effect.catch((error) =>
            Effect.promise(cancelUnfinished).pipe(Effect.andThen(Queue.fail(queue, error))),
          ),
          Effect.onInterrupt(() =>
            Effect.sync(() => abort.abort()).pipe(Effect.andThen(Effect.promise(cancelUnfinished))),
          ),
        );

        yield* Effect.forkScoped(run);
        return Stream.fromQueue(queue).pipe(
          Stream.ensuring(
            Effect.sync(() => abort.abort()).pipe(Effect.andThen(Effect.promise(cancelUnfinished))),
          ),
        );
      }),
    );

  return OtisSpeechSynthesis.of({ catalog, stream });
}

export const layer = Layer.succeed(OtisSpeechSynthesis, makeOtisSpeechSynthesis());

export const layerWithConfig = (config: OtisSpeechConfig) =>
  Layer.succeed(OtisSpeechSynthesis, makeOtisSpeechSynthesis(config));
