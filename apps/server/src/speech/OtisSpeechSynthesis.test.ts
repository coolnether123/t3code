// oxlint-disable effecttsgo/node-builtin-import -- Test spins up a real loopback HTTP server and writes a temporary token file.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import type { SpeechSynthesisRequest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import {
  createClipBoundaryTrimmer,
  makeOtisSpeechSynthesis,
  otisSentenceSpans,
  parseOtisSpeechBaseUrl,
} from "./OtisSpeechSynthesis.ts";

const VALID_TOKEN = "otis_test_token_0123456789abcdef0123456789abcdef";

const baseRequest: SpeechSynthesisRequest = {
  text: "First sentence. Second sentence.",
  model: "breeze-tts-2",
  voice: "otis",
  speed: 1,
  language: "en",
};

function makePcmTone(sampleRate: number, seconds: number) {
  const samples = Math.round(sampleRate * seconds);
  const buffer = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buffer.writeInt16LE(value, i * 2);
  }
  return buffer;
}

async function withLoopbackServer(
  handler: NodeHttp.RequestListener,
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  const server = NodeHttp.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP server address.");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function withTempTokenFile(contents: string) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-otis-speech-"));
  const file = NodePath.join(dir, "otis-local.token");
  await NodeFSP.writeFile(file, contents, "utf8");
  return {
    file,
    cleanup: () => NodeFSP.rm(dir, { recursive: true, force: true }),
  };
}

it("strictly validates loopback HTTP origins for the Otis speech gateway", () => {
  expect(parseOtisSpeechBaseUrl("http://127.0.0.1:8798")).toEqual({
    hostname: "127.0.0.1",
    port: 8798,
    origin: "http://127.0.0.1:8798",
  });
  for (const invalid of [
    "https://127.0.0.1:8798",
    "http://localhost:8798",
    "http://192.168.1.5:8798",
    "http://user:pass@127.0.0.1:8798",
    "http://127.0.0.1:8798/api",
    "http://127.0.0.1:8798/?foo=1",
    "http://127.0.0.1:8798/#frag",
    "not-a-url",
  ]) {
    expect(() => parseOtisSpeechBaseUrl(invalid)).toThrow();
  }
});

it("sub-splits sentences longer than 1600 chars at punctuation while keeping exact UTF-16 offsets", () => {
  const clause = "This is a moderately long clause with punctuation, ";
  const longSentence = `${clause.repeat(40)}end.`;
  const fullText = `Intro.\n${longSentence}\nOutro.`;
  const spans = otisSentenceSpans(fullText, 1600);
  expect(spans.length).toBeGreaterThan(3);
  for (const span of spans) {
    expect(span.text.length).toBeLessThanOrEqual(1600);
    expect(fullText.slice(span.start, span.end)).toBe(span.text);
  }
  expect(spans[0]!.text).toBe("Intro.");
  expect(spans.at(-1)!.text).toBe("Outro.");
  const opening = "word ".repeat(65) + "😀,";
  const long = " and".repeat(130) + ".";
  const text = opening + long + "\n" + long.trim();
  const split = otisSentenceSpans(text);
  expect(split.map((span) => span.text)).toEqual([opening, long.trim(), long.trim()]);
  for (const span of split) expect(text.slice(span.start, span.end)).toBe(span.text);
});

it.effect(
  "filters Otis catalog voices to kept & present, puts otis first, and hides token on errors",
  () =>
    Effect.gen(function* () {
      const tokenHolder = yield* Effect.promise(() => withTempTokenFile(`${VALID_TOKEN}\n`));
      yield* Effect.addFinalizer(() => Effect.promise(tokenHolder.cleanup));

      const seenAuth: Array<string | undefined> = [];
      const server = yield* Effect.promise(() =>
        withLoopbackServer((req, res) => {
          seenAuth.push(req.headers.authorization);
          if (req.url === "/v1/speech/voices") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                liveStatus: "observed",
                voices: [
                  { name: "millie", status: "kept", breezeStatus: "present", speaksFor: "Millie" },
                  { name: "otis-old", status: "retired", breezeStatus: "present" },
                  { name: "ghost", status: "kept", breezeStatus: "missing" },
                  {
                    name: "hw-anders",
                    status: "kept",
                    breezeStatus: "present",
                    speaksFor: "Professor Anders",
                  },
                  {
                    name: "otis",
                    status: "kept",
                    breezeStatus: "present",
                    speaksFor: "Otis, everywhere",
                  },
                ],
              }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(server.close));

      const service = makeOtisSpeechSynthesis({
        baseUrl: server.baseUrl,
        tokenFile: tokenHolder.file,
      });
      const catalog = yield* service.catalog;
      expect(seenAuth).toEqual([`Bearer ${VALID_TOKEN}`]);
      expect(catalog.error).toBeUndefined();
      expect(catalog.defaultModel).toBe("breeze-tts-2");
      expect(catalog.apiKeyProvider).toBeNull();
      expect(catalog.supportsModelSelection).toBe(false);
      expect(catalog.supportsVoiceSelection).toBe(true);
      expect(catalog.speedAppliedByProvider).toBe(false);
      expect(catalog.models).toHaveLength(1);
      expect(catalog.models[0]!.voices).toEqual(["otis", "hw-anders", "millie"]);
      expect(catalog.models[0]!.voiceNames).toEqual({
        otis: "Otis",
        "hw-anders": "Professor Anders",
        millie: "Millie",
      });

      // Invalid token file never leaks token text.
      const badToken = yield* Effect.promise(() => withTempTokenFile("secret_too_short"));
      yield* Effect.addFinalizer(() => Effect.promise(badToken.cleanup));
      const degraded = yield* makeOtisSpeechSynthesis({
        baseUrl: server.baseUrl,
        tokenFile: badToken.file,
      }).catalog;
      expect(degraded.error).toBeTruthy();
      expect(degraded.error).not.toContain("secret_too_short");
      expect(degraded.models).toEqual([]);
    }),
);

it.effect(
  "falls back to ['otis'] when /v1/speech/voices is 404 but /v1/speech/status is healthy",
  () =>
    Effect.gen(function* () {
      const tokenHolder = yield* Effect.promise(() => withTempTokenFile(VALID_TOKEN));
      yield* Effect.addFinalizer(() => Effect.promise(tokenHolder.cleanup));

      const server = yield* Effect.promise(() =>
        withLoopbackServer((req, res) => {
          if (req.url === "/v1/speech/voices") {
            res.writeHead(404);
            res.end();
            return;
          }
          if (req.url === "/v1/speech/status") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(404);
          res.end();
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(server.close));

      const catalog = yield* makeOtisSpeechSynthesis({
        baseUrl: server.baseUrl,
        tokenFile: tokenHolder.file,
      }).catalog;
      expect(catalog.error).toBeUndefined();
      expect(catalog.models[0]!.voices).toEqual(["otis"]);
    }),
);

it.effect(
  "submits all sentences in one batch, streams PCM16 into MP3 + pcm + progress parts, and acks each job",
  () =>
    Effect.gen(function* () {
      const tokenHolder = yield* Effect.promise(() => withTempTokenFile(VALID_TOKEN));
      yield* Effect.addFinalizer(() => Effect.promise(tokenHolder.cleanup));

      const submittedBodies: unknown[] = [];
      const acked: Array<{ id: string; deliveryToken: string }> = [];
      const allAcked = Promise.withResolvers<void>();
      const pcmChunk = makePcmTone(24000, 0.25);

      const server = yield* Effect.promise(() =>
        withLoopbackServer(async (req, res) => {
          expect(req.headers.authorization).toBe(`Bearer ${VALID_TOKEN}`);
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const bodyText = Buffer.concat(chunks).toString("utf8");

          if (req.method === "POST" && req.url === "/v1/speech/jobs") {
            const parsed = JSON.parse(bodyText) as {
              lines: Array<{ input: string; voice: string }>;
            };
            submittedBodies.push(parsed);
            res.writeHead(202, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jobs: parsed.lines.map((_, idx) => ({ id: `job_${idx + 1}` })),
              }),
            );
            return;
          }
          const streamMatch = /^\/v1\/speech\/jobs\/([^/]+)\/stream$/.exec(req.url ?? "");
          if (req.method === "GET" && streamMatch) {
            const id = streamMatch[1]!;
            res.writeHead(200, {
              "content-type": "audio/pcm",
              "x-sample-rate": "24000",
              "x-speech-delivery-token": `delivery_${id}`,
            });
            // Send split across odd byte boundary to verify framing safety.
            res.write(pcmChunk.subarray(0, 1001));
            res.end(pcmChunk.subarray(1001));
            return;
          }
          const ackMatch = /^\/v1\/speech\/jobs\/([^/]+)\/ack$/.exec(req.url ?? "");
          if (req.method === "POST" && ackMatch) {
            const parsed = JSON.parse(bodyText) as { deliveryToken: string };
            acked.push({ id: ackMatch[1]!, deliveryToken: parsed.deliveryToken });
            res.writeHead(204);
            res.end();
            if (acked.length >= 2) allAcked.resolve();
            return;
          }
          res.writeHead(404);
          res.end();
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(server.close));

      const service = makeOtisSpeechSynthesis({
        baseUrl: server.baseUrl,
        tokenFile: tokenHolder.file,
      });
      const parts = yield* Stream.runCollect(service.stream(baseRequest));

      expect(submittedBodies).toEqual([
        {
          lines: [
            { input: "First sentence.", voice: "otis" },
            { input: "Second sentence.", voice: "otis" },
          ],
          priority: "call",
          cache: true,
        },
      ]);

      const progresses = parts.flatMap((part) => ("progress" in part ? [part.progress] : []));
      expect(progresses).toEqual([
        { totalChunks: 2, completedChunks: 0 },
        { totalChunks: 2, completedChunks: 1 },
        { totalChunks: 2, completedChunks: 2 },
      ]);

      const pcmParts = parts.flatMap((part) => ("pcm" in part ? [part] : []));
      expect(pcmParts.length).toBeGreaterThanOrEqual(2);
      expect(pcmParts[0]!.span).toEqual({ start: 0, end: "First sentence.".length });
      expect(pcmParts.at(-1)!.span).toEqual({
        start: "First sentence. ".length,
        end: baseRequest.text.length,
      });

      const mp3Bytes = parts
        .filter((part): part is Uint8Array => part instanceof Uint8Array)
        .reduce((sum, bytes) => sum + bytes.byteLength, 0);
      expect(mp3Bytes).toBeGreaterThan(0);

      yield* Effect.promise(() => allAcked.promise);
      expect(acked).toEqual([
        { id: "job_1", deliveryToken: "delivery_job_1" },
        { id: "job_2", deliveryToken: "delivery_job_2" },
      ]);
    }),
);

it.effect("sends DELETE for all unfinished Otis jobs when stream is interrupted mid-flight", () =>
  Effect.gen(function* () {
    const tokenHolder = yield* Effect.promise(() => withTempTokenFile(VALID_TOKEN));
    yield* Effect.addFinalizer(() => Effect.promise(tokenHolder.cleanup));

    const deletedIds: string[] = [];
    const streamingFirst = Promise.withResolvers<void>();
    const allDeleted = Promise.withResolvers<void>();
    const heldResponses: NodeHttp.ServerResponse[] = [];

    const server = yield* Effect.promise(() =>
      withLoopbackServer(async (req, res) => {
        if (req.method === "POST" && req.url === "/v1/speech/jobs") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          res.writeHead(202, { "content-type": "application/json" });
          res.end(JSON.stringify({ jobs: [{ id: "job_a" }, { id: "job_b" }] }));
          return;
        }
        if (req.method === "GET" && req.url === "/v1/speech/jobs/job_a/stream") {
          res.writeHead(200, {
            "content-type": "audio/pcm",
            "x-sample-rate": "24000",
          });
          res.write(makePcmTone(24000, 0.1));
          heldResponses.push(res);
          streamingFirst.resolve();
          return;
        }
        const delMatch = /^\/v1\/speech\/jobs\/([^/]+)$/.exec(req.url ?? "");
        if (req.method === "DELETE" && delMatch) {
          deletedIds.push(delMatch[1]!);
          res.writeHead(204);
          res.end();
          if (deletedIds.length >= 2) allDeleted.resolve();
          return;
        }
        res.writeHead(404);
        res.end();
      }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        for (const held of heldResponses) held.destroy();
        await server.close();
      }),
    );

    const service = makeOtisSpeechSynthesis({
      baseUrl: server.baseUrl,
      tokenFile: tokenHolder.file,
    });
    const fiber = yield* Effect.forkChild(Stream.runDrain(service.stream(baseRequest)));
    yield* Effect.promise(() => streamingFirst.promise);
    yield* Fiber.interrupt(fiber);
    yield* Effect.promise(() => allDeleted.promise);

    expect(deletedIds.toSorted()).toEqual(["job_a", "job_b"]);
  }),
);

it("ramps only trimmed joins across fragmented PCM and leaves inner pauses intact", () => {
  const tone = Array<number>(12).fill(1000);
  const gap = Array<number>(150).fill(0);
  const render = (edge: number[]) => {
    const trimmer = createClipBoundaryTrimmer(1000, { trimLeading: true, trimTrailing: true });
    const raw = new Uint8Array(
      Int16Array.from([...edge, ...tone, ...gap, ...tone, ...edge]).buffer,
    );
    const parts = [];
    for (let i = 0; i < raw.length; i += 3) parts.push(trimmer.push(raw.subarray(i, i + 3)));
    const joined = Buffer.concat([...parts, trimmer.flush()]);
    return [...new Int16Array(joined.buffer, joined.byteOffset, joined.length / 2)];
  };
  expect(render([0])).toEqual([0, ...tone, ...gap, ...tone, 0]);
  expect(render(gap).slice(40, -40)).toEqual([
    0,
    250,
    500,
    750,
    ...tone.slice(4),
    ...gap,
    ...tone.slice(4),
    750,
    500,
    250,
    0,
  ]);
});

it("trims excessive (>120ms) leading/trailing PCM16 silence while preserving mid-clip pauses", () => {
  const rate = 24000;
  const silence = (ms: number) => Buffer.alloc(Math.round((rate * ms) / 1000) * 2);
  const tone = makePcmTone(rate, 0.1); // 100ms tone

  const trimmer = createClipBoundaryTrimmer(rate, { trimLeading: true, trimTrailing: true });
  const raw = Buffer.concat([
    silence(300), // leading excessive silence -> trimmed to 40ms
    tone,
    silence(250), // mid-clip pause -> preserved intact!
    tone,
    silence(350), // trailing excessive silence -> trimmed to 40ms
  ]);
  const out1 = trimmer.push(raw.subarray(0, 1001));
  const out2 = trimmer.push(raw.subarray(1001));
  const out3 = trimmer.flush();
  const totalOutSamples = (out1.byteLength + out2.byteLength + out3.byteLength) / 2;
  // Expected: 40ms + 100ms + 250ms + 100ms + 40ms = 530ms = 12720 samples
  // (sample 0 of the sine wave is 0, so ±1 sample tolerance).
  expect(totalOutSamples).toBeGreaterThanOrEqual(Math.round((rate * 530) / 1000) - 2);
  expect(totalOutSamples).toBeLessThanOrEqual(Math.round((rate * 530) / 1000) + 2);
});

it.effect(
  "pipelines up to 2 read-ahead /stream requests concurrently while preserving strict clip order",
  () =>
    Effect.gen(function* () {
      const tokenHolder = yield* Effect.promise(() => withTempTokenFile(VALID_TOKEN));
      yield* Effect.addFinalizer(() => Effect.promise(tokenHolder.cleanup));

      const openedStreams: string[] = [];
      let concurrentOpens = 0;
      let maxConcurrentOpens = 0;
      const pcmTone = makePcmTone(24000, 0.15);
      const releaseFirst = Promise.withResolvers<void>();

      const server = yield* Effect.promise(() =>
        withLoopbackServer(async (req, res) => {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const bodyText = Buffer.concat(chunks).toString("utf8");

          if (req.method === "POST" && req.url === "/v1/speech/jobs") {
            const parsed = JSON.parse(bodyText) as { lines: unknown[] };
            res.writeHead(202, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jobs: parsed.lines.map((_, idx) => ({ id: `pipe_${idx + 1}` })),
              }),
            );
            return;
          }

          const streamMatch = /^\/v1\/speech\/jobs\/([^/]+)\/stream$/.exec(req.url ?? "");
          if (req.method === "GET" && streamMatch) {
            const id = streamMatch[1]!;
            openedStreams.push(id);
            concurrentOpens += 1;
            maxConcurrentOpens = Math.max(maxConcurrentOpens, concurrentOpens);
            // Release clip 1 as soon as clips 2 and 3 have been opened in parallel.
            if (openedStreams.length >= 3) releaseFirst.resolve();

            res.writeHead(200, {
              "content-type": "audio/pcm",
              "x-sample-rate": "24000",
            });
            if (id === "pipe_1") {
              await releaseFirst.promise;
            }
            res.end(pcmTone);
            concurrentOpens -= 1;
            return;
          }

          res.writeHead(204);
          res.end();
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(server.close));

      const service = makeOtisSpeechSynthesis({
        baseUrl: server.baseUrl,
        tokenFile: tokenHolder.file,
      });
      const req: SpeechSynthesisRequest = {
        ...baseRequest,
        text: "One. Two. Three. Four.",
      };
      const parts = yield* Stream.runCollect(service.stream(req));

      // Clips 1, 2, 3 all opened while clip 1 was still streaming (2-clip read-ahead).
      expect(openedStreams.slice(0, 3).toSorted()).toEqual(["pipe_1", "pipe_2", "pipe_3"]);
      expect(maxConcurrentOpens).toBeGreaterThanOrEqual(2);
      // Strict order of spans preserved in emitted PCM parts.
      const spanStarts = parts
        .flatMap((part) => ("pcm" in part && part.span ? [part.span.start] : []))
        .filter((val, idx, arr) => idx === 0 || arr[idx - 1] !== val);
      expect(spanStarts).toEqual([
        0,
        "One. ".length,
        "One. Two. ".length,
        "One. Two. Three. ".length,
      ]);
    }),
);
