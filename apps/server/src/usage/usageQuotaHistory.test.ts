import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Schema from "effect/Schema";
import {
  cachedQuotaFile,
  decodeQuotaHistory,
  QuotaCostAccumulator,
  readQuotaHistory,
  validQuotaIntervals,
} from "./usageQuotaHistory.ts";
import { createOverrideRateTable } from "./usagePricing.ts";
import { EMPTY_TOTALS, type UsageRecord } from "./usageTranscripts.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";

const sample = {
  ObservedAt: "2026-07-21T12:00:00-05:00",
  RemainingPercent: 12,
  ResetsAt: "2026-07-24T22:24:49-05:00",
};
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const document = (Samples: unknown[]) => ({
  Snapshot: { MainLimit: { LimitId: "codex", Window: { DurationMinutes: 10080 } } },
  Samples,
});
const intervals = [
  { id: "one", sinceTime: "2026-07-21T16:00:00Z", untilTime: "2026-07-21T17:00:00Z" },
];

describe("saved quota history", () => {
  it.effect("shares decoded quota files and invalidates on replacement and archive changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = path.join(dir, "quota.json");
      yield* fs.writeFileString(file, encodeJson(document([sample])));
      let reads = 0;
      const read = cachedQuotaFile(
        fs,
        path,
        file,
        readQuotaHistory(file).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              reads++;
            }),
          ),
        ),
        true,
      );
      const [a, b] = yield* Effect.all([read, read], { concurrency: "unbounded" });
      expect(a.status).toBe("ready");
      expect(a).toBe(b);
      expect(yield* read).toBe(a);
      expect(reads).toBe(1);
      yield* fs.writeFileString(file, encodeJson(document([])));
      expect((yield* read).samples).toHaveLength(0);
      yield* fs.makeDirectory(file + ".archive");
      yield* fs.writeFileString(path.join(file + ".archive", "bad.json"), "{}");
      expect((yield* read).status).toBe("invalid");
      expect(reads).toBe(3);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );

  it("returns credit readings and keeps histories without credits compatible", () => {
    const credits = { hasCredits: true, unlimited: false, balance: "49537.6424375" };
    const result = decodeQuotaHistory(
      document([
        { ...sample, ObservedAt: "2026-07-20T17:00:00Z" },
        { ...sample, Credits: credits },
      ]),
    );
    expect(result.status).toBe("ready");
    expect(result.samples).toMatchObject([{ remainingPercent: 12 }, { credits }]);
    expect(result.samples[0]).not.toHaveProperty("credits");
    expect(
      decodeQuotaHistory(
        document([{ ...sample, Credits: { ...credits, balance: "private text" } }]),
      ).samples[0],
    ).not.toHaveProperty("credits");
  });

  it("imports only sanitized observations and deduplicates timestamps", () => {
    const result = decodeQuotaHistory({
      ...document([sample, sample]),
      Snapshot: {
        MainLimit: { LimitId: "codex", Window: { DurationMinutes: 10080 } },
        EmergencyResetCount: 3,
        FetchedAt: "2026-07-21T12:00:00-05:00",
      },
      OtherPrivateData: "not returned",
    });
    expect(result.samples).toEqual([
      {
        observedAt: "2026-07-21T17:00:00.000Z",
        remainingPercent: 12,
        resetsAt: "2026-07-25T03:24:49.000Z",
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("not returned");
    expect(result.bankedResetCount).toBe(3);
    expect(result.bankedResetCheckedAt).toBe("2026-07-21T17:00:00.000Z");
  });
  it("rejects malformed, conflicting, non-weekly, and other-account-limit records", () => {
    expect(decodeQuotaHistory(document([{ ...sample, RemainingPercent: 101 }])).status).toBe(
      "invalid",
    );
    expect(decodeQuotaHistory(document([sample, { ...sample, RemainingPercent: 13 }])).status).toBe(
      "invalid",
    );
    expect(decodeQuotaHistory({ Samples: [sample] }).status).toBe("invalid");
    expect(decodeQuotaHistory(document([{ ...sample, ObservedAt: "bad" }])).status).toBe("invalid");
    const malformedCount = decodeQuotaHistory({
      ...document([sample]),
      Snapshot: {
        MainLimit: { LimitId: "codex", Window: { DurationMinutes: 10080 } },
        EmergencyResetCount: -1,
      },
    });
    expect(malformedCount.status).toBe("ready");
    expect(malformedCount.bankedResetCount).toBeUndefined();
  });
  it.effect("reports missing input without inventing a balance", () =>
    Effect.gen(function* () {
      expect(yield* readQuotaHistory(null)).toMatchObject({ status: "missing", samples: [] });
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("reads saved files and rejects truncated or oversized history", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quota-history-test-" });
      const file = path.join(directory, "state.json");
      expect((yield* readQuotaHistory(file)).status).toBe("missing");
      yield* fs.writeFileString(
        file,
        '{"Snapshot":{"MainLimit":{"LimitId":"codex","Window":{"DurationMinutes":10080}}},"Samples":[{"ObservedAt":"2026-07-21T17:00:00Z","RemainingPercent":12,"ResetsAt":"2026-07-25T03:24:49Z"}]}',
      );
      expect(yield* readQuotaHistory(file)).toMatchObject({
        status: "ready",
        samples: [{ remainingPercent: 12 }],
      });
      yield* fs.writeFileString(file, '{"Samples":[');
      expect((yield* readQuotaHistory(file)).status).toBe("invalid");
      yield* fs.writeFileString(file, " ".repeat(2 * 1024 * 1024 + 1));
      expect((yield* readQuotaHistory(file)).status).toBe("invalid");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("loads archived observations without replacing the active snapshot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quota-archive-test-" });
      const file = path.join(directory, "state.json");
      const archived = { ...sample, ObservedAt: "2026-07-20T12:00:00-05:00" };
      yield* fs.writeFileString(file, encodeJson(document([sample])));
      const archiveDir = `${file}.archive`;
      yield* fs.makeDirectory(archiveDir);
      const archiveText = `${encodeJson({ Samples: [archived, sample] })}\n`;
      const crypto = yield* Digest.Digest;
      const name = `${Buffer.from(yield* crypto.digest(Digest.sha256, Buffer.from(archiveText))).toString("hex")}.json`;
      yield* fs.writeFileString(path.join(archiveDir, name), archiveText);
      expect((yield* readQuotaHistory(file)).samples.map((row) => row.observedAt)).toEqual([
        "2026-07-20T17:00:00.000Z",
        "2026-07-21T17:00:00.000Z",
      ]);
      yield* fs.writeFileString(path.join(archiveDir, name), `${archiveText} `);
      expect((yield* readQuotaHistory(file)).status).toBe("invalid");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("rejects conflicting archived readings and oversized archive collections", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quota-archive-test-" });
      const file = path.join(directory, "state.json");
      yield* fs.writeFileString(file, encodeJson(document([sample])));
      const archiveDir = `${file}.archive`;
      yield* fs.makeDirectory(archiveDir);
      const archiveText = encodeJson({ Samples: [{ ...sample, RemainingPercent: 11 }] });
      const crypto = yield* Digest.Digest;
      const name = `${Buffer.from(yield* crypto.digest(Digest.sha256, Buffer.from(archiveText))).toString("hex")}.json`;
      yield* fs.writeFileString(path.join(archiveDir, name), archiveText);
      expect((yield* readQuotaHistory(file)).status).toBe("invalid");
      yield* fs.writeFileString(path.join(archiveDir, name), " ".repeat(256 * 1024 + 1));
      expect((yield* readQuotaHistory(file)).status).toBe("invalid");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it("bounds and validates cost intervals independently of client schemas", () => {
    expect(validQuotaIntervals(intervals, "2026-07-19", "2026-07-23")).toBe(true);
    expect(validQuotaIntervals([...intervals, ...intervals], "2026-07-19", "2026-07-23")).toBe(
      false,
    );
    expect(validQuotaIntervals(intervals, "2026-07-21", "2026-07-21")).toBe(false);
    expect(
      validQuotaIntervals([{ ...intervals[0]!, untilTime: "bad" }], "2026-07-19", "2026-07-23"),
    ).toBe(false);
  });
});

describe("quota cost matching", () => {
  const record = (timestamp: string, model = "unknown"): UsageRecord => ({
    timestampMs: Date.parse(timestamp),
    provider: "codex",
    model,
    sessionId: "chat",
    totals: { ...EMPTY_TOTALS, uncachedInputTokens: 100 },
    dedupeKey: null,
    reportedCostUsd: 2,
  });
  it("uses inclusive starts and exclusive ends for quota intervals", () => {
    const accumulator = new QuotaCostAccumulator(intervals, new Map());
    accumulator.add(record(intervals[0]!.sinceTime));
    accumulator.add(record("2026-07-21T16:30:00Z"));
    accumulator.add(record(intervals[0]!.untilTime));
    accumulator.add(record("2026-07-21T17:00:01Z"));
    expect(accumulator.rows[0]).toMatchObject({ records: 2, costUsd: 4 });
    expect(accumulator.rows[0]?.models).toMatchObject([
      { model: "unknown", costUsd: 4, records: 2, totals: { uncachedInputTokens: 200 } },
    ]);
  });
  it("assigns a shared boundary to the next adjacent interval exactly once", () => {
    const adjacent = [
      ...intervals,
      {
        id: "two",
        sinceTime: intervals[0]!.untilTime,
        untilTime: "2026-07-21T18:00:00Z",
      },
    ];
    const accumulator = new QuotaCostAccumulator(adjacent, new Map());
    accumulator.add(record(intervals[0]!.untilTime));
    expect(accumulator.rows.map((row) => row.records)).toEqual([0, 1]);
  });
  it("excludes other providers and Spark's independent quota", () => {
    const accumulator = new QuotaCostAccumulator(intervals, new Map());
    accumulator.add({ ...record("2026-07-21T16:30:00Z"), provider: "claude" });
    accumulator.add(record("2026-07-21T16:30:00Z", "gpt-5.3-codex-spark"));
    expect(accumulator.rows[0]?.records).toBe(0);
  });
  it("excludes Qwen CLI runs from the OpenAI subscription conversion", () => {
    const accumulator = new QuotaCostAccumulator(intervals, new Map());
    accumulator.add(record("2026-07-21T16:30:00Z", "gpt-6-astra"));
    for (const model of [
      "qwen36-35b-a3b-256k-iq4xs-mec128-thinking",
      "qwen38-27b-96k-q3",
      "local/qwen38-27b",
    ]) {
      accumulator.add({ ...record("2026-07-21T16:30:00Z", model), reportedCostUsd: null });
    }
    expect(accumulator.rows[0]).toMatchObject({ records: 1, costUsd: 2, unpricedRecords: 0 });
    expect(accumulator.rows[0]?.models.map((row) => row.model)).toEqual(["gpt-6-astra"]);
  });
  it("keeps unknown prices visible as missing, not free usage", () => {
    const accumulator = new QuotaCostAccumulator(intervals, new Map());
    accumulator.add({ ...record("2026-07-21T16:30:00Z"), reportedCostUsd: null });
    expect(accumulator.rows[0]).toMatchObject({ records: 1, costUsd: 0, unpricedRecords: 1 });
  });
  it("uses custom prices when quota records have no provider-reported cost", () => {
    const accumulator = new QuotaCostAccumulator(
      intervals,
      new Map([
        [
          "example-model",
          {
            inputCostPerToken: 1e-6,
            outputCostPerToken: 1e-6,
            cacheReadCostPerToken: 1e-6,
            cacheCreationCostPerToken: 1e-6,
          },
        ],
      ]),
      createOverrideRateTable({
        "example-model": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 8 },
      }),
    );
    accumulator.add({
      ...record("2026-07-21T16:30:00Z", "example-model"),
      reportedCostUsd: null,
    });
    expect(accumulator.rows[0]).toMatchObject({ records: 1, unpricedRecords: 0 });
    expect(accumulator.rows[0]?.costUsd).toBeCloseTo(0.0004, 12);
    expect(accumulator.rows[0]?.models).toMatchObject([
      { model: "example-model", unpricedRecords: 0 },
    ]);
    expect(accumulator.rows[0]?.models[0]?.costUsd).toBeCloseTo(0.0004, 12);
  });
});
