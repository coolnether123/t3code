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
const PIPELINE_READ_AHEAD = 2;
const SILENCE_AMPLITUDE = 256; // ~-42 dBFS in PCM16
const MAX_BOUNDARY_SILENCE_MS = 120;
const KEPT_BOUNDARY_SILENCE_MS = 40;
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
    if (!result.length && maxChars > 360 && trimmed.length > 360) {
      const opening = trimmed.slice(0, 360);
      const mark = [...opening.matchAll(/[,;:—，、；：]/gu)].at(-1);
      const split = mark && mark.index >= 180 ? mark.index + 1 : opening.lastIndexOf(" ");
      const end = split > 0 ? split : /[\uD800-\uDBFF]$/.test(opening) ? 359 : 360;
      pushSub(trimmed.slice(0, end), start);
      pushSub(trimmed.slice(end), start + end);
      return;
    }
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

/**
 * Streaming PCM16LE mono boundary silence trimmer for inter-clip joins.
 * Trims leading/trailing near-zero runs exceeding `MAX_BOUNDARY_SILENCE_MS` (~120 ms)
 * down to `KEPT_BOUNDARY_SILENCE_MS` (~40 ms) while preserving mid-clip pauses intact.
 */
export function createClipBoundaryTrimmer(
  sampleRate: number,
  options: { readonly trimLeading: boolean; readonly trimTrailing: boolean },
) {
  const maxSilenceSamples = Math.max(1, Math.round((sampleRate * MAX_BOUNDARY_SILENCE_MS) / 1000));
  const keptSilenceSamples = Math.max(
    0,
    Math.min(maxSilenceSamples, Math.round((sampleRate * KEPT_BOUNDARY_SILENCE_MS) / 1000)),
  );
  const fadeSamples = Math.max(2, Math.round(sampleRate * 0.005));
  let fadeIn = 0;
  let tail: Uint8Array = new Uint8Array(0);
  const fade = (samples: Uint8Array, leading: boolean) => {
    const view = new DataView(samples.buffer, samples.byteOffset, samples.byteLength);
    const count = Math.min(leading ? fadeIn : fadeSamples, samples.length / 2);
    for (let i = 0; i < count; i++) {
      const gain = leading
        ? (fadeSamples - fadeIn + i) / (fadeSamples - 1)
        : (count - 1 - i) / Math.max(1, count - 1);
      view.setInt16(i * 2, Math.round(view.getInt16(i * 2, true) * gain), true);
    }
    if (leading) fadeIn -= count;
  };
  let carryByte: number | null = null;
  let seenSpeech = !options.trimLeading;
  let leadingSilenceChunks: Uint8Array[] = [];
  let leadingSilenceSamples = 0;
  let trailingSilenceChunks: Uint8Array[] = [];
  let trailingSilenceSamples = 0;

  const concatBytes = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
    if (chunks.length === 0 || totalBytes <= 0) return new Uint8Array(0);
    if (chunks.length === 1 && chunks[0]!.byteLength === totalBytes) return chunks[0]!;
    const out = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      const remaining = totalBytes - offset;
      if (remaining <= 0) break;
      const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
      out.set(slice, offset);
      offset += slice.byteLength;
    }
    return out;
  };

  const sliceTailBytes = (chunks: readonly Uint8Array[], keepBytes: number): Uint8Array => {
    if (keepBytes <= 0 || chunks.length === 0) return new Uint8Array(0);
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const startByte = Math.max(0, total - keepBytes);
    const out = new Uint8Array(Math.min(total, keepBytes));
    let seen = 0;
    let written = 0;
    for (const chunk of chunks) {
      const chunkEnd = seen + chunk.byteLength;
      if (chunkEnd > startByte) {
        const localStart = Math.max(0, startByte - seen);
        const slice = chunk.subarray(localStart);
        out.set(slice, written);
        written += slice.byteLength;
      }
      seen = chunkEnd;
    }
    return out;
  };

  const isLoud = (buf: Uint8Array, sampleIndex: number) => {
    const offset = sampleIndex * 2;
    const raw = buf[offset]! | (buf[offset + 1]! << 8);
    const signed = raw >= 0x8000 ? raw - 0x10000 : raw;
    return Math.abs(signed) > SILENCE_AMPLITUDE;
  };

  const alignChunk = (chunk: Uint8Array): Uint8Array => {
    if (chunk.byteLength === 0) return chunk;
    let combined = chunk;
    if (carryByte !== null) {
      combined = new Uint8Array(chunk.byteLength + 1);
      combined[0] = carryByte;
      combined.set(chunk, 1);
      carryByte = null;
    }
    if (combined.byteLength % 2 === 1) {
      carryByte = combined[combined.byteLength - 1]!;
      return combined.subarray(0, combined.byteLength - 1);
    }
    return combined;
  };

  const push = (rawChunk: Uint8Array): Uint8Array => {
    const aligned = alignChunk(rawChunk);
    if (aligned.byteLength === 0) return new Uint8Array(0);
    if (!options.trimLeading && !options.trimTrailing) return aligned;

    const sampleCount = aligned.byteLength / 2;
    let activeStartSample = 0;
    const outputParts: Uint8Array[] = [];
    let outputBytes = 0;

    if (!seenSpeech) {
      let firstLoud = -1;
      for (let i = 0; i < sampleCount; i++) {
        if (isLoud(aligned, i)) {
          firstLoud = i;
          break;
        }
      }
      if (firstLoud === -1) {
        leadingSilenceChunks.push(aligned.slice());
        leadingSilenceSamples += sampleCount;
        // Keep memory bounded while trimming very long leading silence.
        if (leadingSilenceSamples > maxSilenceSamples * 2 && keptSilenceSamples > 0) {
          const tail = sliceTailBytes(leadingSilenceChunks, keptSilenceSamples * 2);
          leadingSilenceChunks = [tail];
          // Keep leadingSilenceSamples > maxSilenceSamples so we remember it exceeded threshold.
          leadingSilenceSamples = maxSilenceSamples + 1;
        }
        return new Uint8Array(0);
      }

      seenSpeech = true;
      const totalLeading = leadingSilenceSamples + firstLoud;
      if (firstLoud > 0) {
        leadingSilenceChunks.push(aligned.subarray(0, firstLoud * 2).slice());
      }
      if (totalLeading > maxSilenceSamples) fadeIn = fadeSamples;
      const keepCount = totalLeading > maxSilenceSamples ? keptSilenceSamples : totalLeading;
      if (keepCount > 0) {
        const kept = sliceTailBytes(leadingSilenceChunks, keepCount * 2);
        if (kept.byteLength > 0) {
          outputParts.push(kept);
          outputBytes += kept.byteLength;
        }
      }
      leadingSilenceChunks = [];
      leadingSilenceSamples = 0;
      activeStartSample = firstLoud;
    }

    let active = aligned.subarray(activeStartSample * 2);
    if (fadeIn) {
      active = new Uint8Array(active);
      fade(active, true);
    }
    if (!options.trimTrailing) {
      if (active.byteLength > 0) {
        outputParts.push(active);
        outputBytes += active.byteLength;
      }
      return concatBytes(outputParts, outputBytes);
    }

    const activeSamples = active.byteLength / 2;
    let lastLoud = -1;
    for (let i = activeSamples - 1; i >= 0; i--) {
      if (isLoud(active, i)) {
        lastLoud = i;
        break;
      }
    }

    if (lastLoud === -1) {
      trailingSilenceChunks.push(active.slice());
      trailingSilenceSamples += activeSamples;
      return concatBytes(outputParts, outputBytes);
    }

    // Retain just the last ramp until we know whether the following silence is a join.
    const loudEndByte = (lastLoud + 1) * 2;
    const parts = [tail, ...trailingSilenceChunks, active.subarray(0, loudEndByte)];
    const length = tail.length + trailingSilenceSamples * 2 + loudEndByte;
    const keep = Math.min(length, fadeSamples * 2);
    tail = sliceTailBytes(parts, keep);
    outputParts.push(concatBytes(parts, length - keep));
    outputBytes += length - keep;
    trailingSilenceChunks = [];
    trailingSilenceSamples = 0;

    const tailSilence = active.subarray(loudEndByte);
    if (tailSilence.byteLength > 0) {
      trailingSilenceChunks.push(tailSilence.slice());
      trailingSilenceSamples = tailSilence.byteLength / 2;
    }

    return concatBytes(outputParts, outputBytes);
  };

  const flush = (): Uint8Array => {
    if (!seenSpeech) {
      // Clip was entirely near-silent: emit a brief capped silence slice so audio stays non-empty.
      const keep = Math.min(leadingSilenceSamples, Math.max(1, keptSilenceSamples));
      const out = sliceTailBytes(leadingSilenceChunks, keep * 2);
      leadingSilenceChunks = [];
      leadingSilenceSamples = 0;
      return out;
    }
    if (!options.trimTrailing) return new Uint8Array(0);
    if (trailingSilenceSamples > maxSilenceSamples) fade(tail, false);
    const keepSamples =
      trailingSilenceSamples > maxSilenceSamples ? keptSilenceSamples : trailingSilenceSamples;
    const out = concatBytes([tail, ...trailingSilenceChunks], tail.length + keepSamples * 2);
    tail = new Uint8Array(0);
    trailingSilenceChunks = [];
    trailingSilenceSamples = 0;
    return out;
  };

  return { push, flush };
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
            let ackChain = Promise.resolve();

            interface PipelinedClip {
              readonly jobId: string;
              readonly ready: Promise<{
                readonly rate: number;
                readonly deliveryToken: string;
              }>;
              readonly nextChunk: () => Promise<Uint8Array | null>;
              readonly getTotalBytes: () => number;
              readonly destroy: () => void;
            }

            const activeClips = new Map<number, PipelinedClip>();

            const startPipelinedClip = (clipIndex: number): PipelinedClip => {
              const jobId = jobIds[clipIndex]!;
              const buffered: Uint8Array[] = [];
              let done = false;
              let streamError: Error | null = null;
              let totalBytes = 0;
              let waiter: (() => void) | null = null;
              let activeResponse: NodeHttp.IncomingMessage | null = null;

              const wake = () => {
                const notify = waiter;
                waiter = null;
                notify?.();
              };

              const destroy = () => {
                activeResponse?.destroy();
              };

              const ready = (async () => {
                const streamRes = await openLoopbackRequest({
                  origin,
                  method: "GET",
                  path: `/v1/speech/jobs/${encodeURIComponent(jobId)}/stream`,
                  token,
                  signal: abort.signal,
                });
                activeResponse = streamRes.response;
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
                const deliveryToken =
                  typeof deliveryHeader === "string" ? deliveryHeader.trim() : "";

                const onAbort = () => streamRes.response.destroy();
                abort.signal.addEventListener("abort", onAbort, { once: true });
                void (async () => {
                  try {
                    for await (const rawChunk of streamRes.response) {
                      if (abort.signal.aborted) break;
                      const chunk =
                        rawChunk instanceof Uint8Array
                          ? new Uint8Array(
                              rawChunk.buffer,
                              rawChunk.byteOffset,
                              rawChunk.byteLength,
                            )
                          : Buffer.from(rawChunk as string);
                      totalBytes += chunk.byteLength;
                      if (totalBytes > MAX_SYNTHESIS_BYTES) {
                        streamRes.response.destroy();
                        throw new Error("Otis speech chunk exceeded maximum audio size.");
                      }
                      buffered.push(chunk);
                      wake();
                    }
                  } catch (error) {
                    if (!abort.signal.aborted) {
                      streamError =
                        error instanceof Error ? error : new Error("Otis speech stream failed.");
                    }
                  } finally {
                    abort.signal.removeEventListener("abort", onAbort);
                    done = true;
                    wake();
                  }
                })();

                return { rate, deliveryToken };
              })();
              // Prevent unhandled rejection if an earlier clip fails or aborts before we await this one.
              void ready.catch(() => {});

              const nextChunk = async (): Promise<Uint8Array | null> => {
                while (buffered.length === 0) {
                  if (streamError) throw streamError;
                  if (done || abort.signal.aborted) return null;
                  await new Promise<void>((resolve) => {
                    waiter = resolve;
                  });
                }
                return buffered.shift()!;
              };

              return {
                jobId,
                ready,
                nextChunk,
                getTotalBytes: () => totalBytes,
                destroy,
              };
            };

            const schedulePrefetch = (fromIndex: number) => {
              const limit = Math.min(jobIds.length - 1, fromIndex + PIPELINE_READ_AHEAD);
              for (let i = fromIndex; i <= limit; i++) {
                if (!activeClips.has(i) && !abort.signal.aborted) {
                  activeClips.set(i, startPipelinedClip(i));
                }
              }
            };

            try {
              schedulePrefetch(0);

              for (let index = 0; index < jobIds.length; index++) {
                schedulePrefetch(index);
                const jobId = jobIds[index]!;
                const span = spans[index]!;
                const clip = activeClips.get(index)!;
                const { rate, deliveryToken } = await clip.ready;

                if (!encoder || encoderRate !== rate) {
                  if (encoder) {
                    const flushed = encoder.flush();
                    if (flushed.length) Queue.offerUnsafe(queue, flushed);
                  }
                  encoder = await streamingMp3Encoder(rate, 1);
                  encoderRate = rate;
                }

                const trimmer = createClipBoundaryTrimmer(rate, {
                  trimLeading: index > 0,
                  trimTrailing: index < jobIds.length - 1,
                });

                const pushEncoded = (pcmBytes: Uint8Array) => {
                  if (pcmBytes.byteLength === 0 || !encoder) return;
                  const { pcm, mp3 } = encoder.push(pcmBytes);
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
                };

                for (;;) {
                  const chunk = await clip.nextChunk();
                  if (chunk === null) break;
                  if (abort.signal.aborted) break;
                  pushEncoded(trimmer.push(chunk));
                }

                if (abort.signal.aborted) {
                  await cancelUnfinished();
                  return;
                }
                const totalBytes = clip.getTotalBytes();
                if (totalBytes === 0 || totalBytes % 2 !== 0) {
                  throw new Error("Otis speech stream ended with incomplete PCM audio.");
                }
                pushEncoded(trimmer.flush());

                activeClips.delete(index);
                unfinishedJobIds.delete(jobId);
                Queue.offerUnsafe(queue, {
                  progress: { totalChunks: spans.length, completedChunks: index + 1 },
                });
                if (deliveryToken) {
                  ackChain = ackChain.then(() => ackOtisJob(origin, token, jobId, deliveryToken));
                }
              }
            } finally {
              for (const clip of activeClips.values()) {
                clip.destroy();
              }
              activeClips.clear();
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
