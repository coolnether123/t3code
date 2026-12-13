import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeSqlite from "node:sqlite";
import * as Path from "effect/Path";
import { describe, expect, it } from "@effect/vitest";
import { beforeEach, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { HttpClient } from "effect/http";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  UsageDay,
  type UsageSummary,
} from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { make } from "./UsageService.ts";
import { UsageScanClient } from "./usageScanClient.ts";
import { quotaCostLedgerKey, readQuotaCostLedger } from "./usageQuotaCostLedger.ts";
import { encodeScanCache, type ScanCache } from "./usageScanCache.ts";
import { initialCodexScanState, type UsageRecord } from "./usageTranscripts.ts";
import {
  readDirectoryVolumeId,
  listTranscriptFilesBounded,
  readRepeatedInputRecords,
  readTranscriptRecords,
  readTranscriptPrefixFingerprint,
  readTranscriptCursorGuard,
  transcriptCursorIsLineBoundary,
} from "./usageTranscriptReader.ts";

const files = [
  { path: "/fixture/large.jsonl", size: 200_000_040, mtimeMs: Date.parse("2026-08-30T23:00:00Z") },
  { path: "/fixture/small.jsonl", size: 70_000_060, mtimeMs: Date.parse("2026-08-30T22:00:00Z") },
];
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const emptyScanCache = encodeJson(encodeScanCache(new Map()));
let inventoryComplete = true;
vi.mock("./usageTranscriptReader.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./usageTranscriptReader.ts")>()),
  listTranscriptFilesBounded: vi.fn(async (root: string) => ({
    files: /[\\/]sessions$/.test(root) && !/[\\/]codex-home[\\/]/.test(root) ? files : [],
    complete: inventoryComplete,
  })),
  readDirectoryVolumeId: vi.fn(async () => "fixture"),
  readTranscriptPrefixFingerprint: vi.fn(async () => "archive-signature"),
  readTranscriptCursorGuard: vi.fn(async () => "cursor-v1"),
  transcriptCursorIsLineBoundary: vi.fn(async () => true),
  readTranscriptRecords: vi.fn(async (filePath: string) => ({
    records: [],
    nextByte: files.find((file) => file.path === filePath)?.size ?? Number.MAX_SAFE_INTEGER,
    discardedLines: 0,
    discardingLine: false,
    codexState: initialCodexScanState(),
  })),
  readRepeatedInputRecords: vi.fn(async () => null),
}));

/** Rows the durable scan store holds for each transcript. */
const storedFiles = (stateDir: string) => {
  const db = new NodeSqlite.DatabaseSync(`${stateDir}/usage-scan-cache.sqlite`, { readOnly: true });
  try {
    return db
      .prepare("SELECT path, mtime_ms, scan_cursor, record_count FROM files ORDER BY path")
      .all() as unknown as ReadonlyArray<{
      readonly path: string;
      readonly mtime_ms: number;
      readonly scan_cursor: number | null;
      readonly record_count: number;
    }>;
  } finally {
    db.close();
  }
};

const testLayer = Layer.mergeAll(
  Layer.mock(AntigravityUsage.AntigravityUsage)({}),
  Layer.mock(CursorUsageAccounts.CursorUsageAccounts)({}),
  Layer.succeed(CodexUsageHistory.CodexUsageHistory, {
    resolve: () => Effect.succeed(new Map()),
  }),
  Layer.succeed(MuseUsageHome.MuseUsageHome, { resolve: () => Effect.succeedNone }),
  ServerSettings.layerTest({
    providerInstances: {
      [ProviderInstanceId.make("codex")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        usageAccess: "allowed",
      },
      [ProviderInstanceId.make("claudeAgent")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        usageAccess: "allowed",
      },
    },
  }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-scan-budget-test-" }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

beforeEach(() => {
  vi.spyOn(UsageScanClient.prototype, "listTranscriptFilesBounded").mockImplementation(
    listTranscriptFilesBounded,
  );
  vi.spyOn(UsageScanClient.prototype, "readTranscriptRecords").mockImplementation(
    readTranscriptRecords,
  );
  vi.spyOn(UsageScanClient.prototype, "readTranscriptPrefixFingerprint").mockImplementation(
    readTranscriptPrefixFingerprint,
  );
  inventoryComplete = true;
  vi.mocked(listTranscriptFilesBounded).mockReset();
  vi.mocked(readTranscriptRecords).mockReset();
  vi.mocked(readRepeatedInputRecords).mockReset();
  vi.mocked(transcriptCursorIsLineBoundary).mockReset();
  vi.mocked(readTranscriptPrefixFingerprint).mockReset().mockResolvedValue("archive-signature");
  vi.mocked(readTranscriptCursorGuard).mockReset().mockResolvedValue("cursor-v1");
});

describe("incremental scan integration", () => {
  it.effect("backfills older Codex files and keeps that coverage after a newer read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const timestampMs = Date.parse("2026-08-30T18:00:00Z");
      yield* TestClock.setTime(Date.parse("2026-11-23T18:00:00Z"));
      vi.mocked(listTranscriptFilesBounded).mockImplementation(async (root, sinceMs, provider) => ({
        files:
          provider === "codex" &&
          /[\\/]sessions$/.test(root) &&
          !/[\\/]codex-home[\\/]/.test(root) &&
          sinceMs <= timestampMs
            ? [{ path: path.join(root, "historical.jsonl"), size: 100, mtimeMs: timestampMs }]
            : [],
        complete: true,
      }));
      vi.mocked(readTranscriptRecords).mockResolvedValue({
        records: [
          {
            provider: "codex",
            timestampMs,
            model: "gpt-6.2-sol",
            sessionId: "older-session",
            totals: {
              uncachedInputTokens: 100,
              cachedInputTokens: 25,
              cacheCreationTokens: 0,
              outputTokens: 10,
              reasoningTokens: 5,
            },
            reportedCostUsd: null,
            dedupeKey: "older-usage",
          },
        ],
        nextByte: 100,
        discardedLines: 0,
        discardingLine: false,
        codexState: initialCodexScanState(),
      });
      const service = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () => Effect.succeed(true),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const narrow = {
        sinceDay: UsageDay.make("2026-11-23"),
        untilDay: UsageDay.make("2026-11-23"),
        timeZone: "UTC",
        refresh: true,
        providers: ["codex"] as const,
      };
      expect((yield* service.readReport({ ...narrow, mode: "overview" })).totals.records).toBe(0);
      yield* service.refreshHistory(["codex"]);
      expect(storedFiles(config.stateDir).map((file) => file.record_count)).toEqual([1]);
      yield* TestClock.adjust("16 minutes");
      yield* service.readReport({ ...narrow, mode: "overview" });
      const db = new NodeSqlite.DatabaseSync(
        path.join(config.stateDir, "usage-scan-cache.sqlite"),
        { readOnly: true },
      );
      try {
        expect(
          db.prepare("SELECT MIN(since_ms) AS start FROM coverage WHERE provider = 'codex'").get()
            ?.start,
        ).toBe(0);
      } finally {
        db.close();
      }
      const older = yield* service.readReport({
        ...narrow,
        mode: "overview",
        sinceDay: UsageDay.make("2026-08-24"),
        untilDay: UsageDay.make("2026-08-31"),
      });
      expect(older.totals.records).toBe(1);
      expect(older.totals.totals.outputTokens).toBe(10);
      expect(older.coverage.providers).toEqual([
        { provider: "codex", status: "complete", records: 1 },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );

  it.effect(
    "resumes append offsets after restart, rebuilds one rewrite, and deduplicates a laptop import",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const laptopHome = path.join(config.stateDir, "laptop");
        yield* fs.makeDirectory(path.join(laptopHome, "sessions"), { recursive: true });
        yield* fs.writeFileString(
          path.join(config.stateDir, "usage-imports.json"),
          encodeJson({
            version: 1,
            defaultMachine: "PC",
            sources: [{ provider: "codex", path: laptopHome, machine: "Laptop" }],
          }),
        );
        const now = Date.parse("2026-12-04T18:00:00Z");
        yield* TestClock.setTime(now);
        const day = Date.parse("2026-03-01T18:00:00Z");
        let size = 1024;
        let modified = now - 5000;
        const scans: Array<{ machine: string; start: number }> = [];
        const record = (suffix: string, tokens: number, timestampMs = day): UsageRecord => ({
          provider: "codex",
          model: "gpt-6.2-sol",
          timestampMs,
          sessionId: suffix,
          totals: {
            uncachedInputTokens: tokens,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: tokens,
            reasoningTokens: 0,
          },
          reportedCostUsd: null,
          dedupeKey: suffix,
        });
        vi.mocked(listTranscriptFilesBounded).mockImplementation(async (root) => {
          if (!/[\\/]sessions$/.test(root) || /[\\/]codex-home[\\/]/.test(root))
            return { files: [], complete: true };
          const laptop = root === path.join(laptopHome, "sessions");
          return {
            files: [
              {
                path: path.join(root, laptop ? "laptop.jsonl" : "pc.jsonl"),
                size: laptop ? 1024 : size,
                mtimeMs: laptop ? now - 5000 : modified,
                fileId: laptop ? "laptop-file" : "pc-file",
              },
            ],
            complete: true,
          };
        });
        const firstRecords = Array.from({ length: 2048 }, (_, index) =>
          record("pc-" + index, 2, day + index * 60_000),
        );
        vi.mocked(readTranscriptRecords).mockImplementation(
          async (filename, _provider, options) => {
            const laptop = path.basename(filename) === "laptop.jsonl";
            const start = options?.startByte ?? 0;
            scans.push({ machine: laptop ? "Laptop" : "PC", start });
            return {
              records: laptop
                ? [record("pc-0", 2), record("laptop-only", 7)]
                : start > 0
                  ? [record("append", 11)]
                  : size === 3000
                    ? [record("rewritten", 13)]
                    : firstRecords,
              nextByte: laptop ? 1024 : size,
              discardedLines: 0,
              discardingLine: false,
              codexState: initialCodexScanState(),
            };
          },
        );
        const serviceFactory = make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (candidate) =>
              /[\\/]sessions$/.test(candidate) ? Effect.succeed(true) : fs.exists(candidate),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Offline fixture")),
          ),
        );
        const query = {
          mode: "providers" as const,
          sinceDay: UsageDay.make("2000-01-01"),
          untilDay: UsageDay.make("2026-12-04"),
          timeZone: "America/Chicago",
          providers: ["codex"] as const,
        };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* serviceFactory;
            yield* service.refreshHistory(["codex"]);
            vi.mocked(listTranscriptFilesBounded).mockClear();
            vi.mocked(readTranscriptRecords).mockClear();
            const report = yield* TestClock.withLive(
              service.readReport(query).pipe(Effect.timeout("5 seconds")),
            );
            expect(report.rows.map((row) => [row.machine, row.totals.outputTokens]).sort()).toEqual(
              [
                ["Laptop", 7],
                ["PC", 4096],
              ],
            );
            expect(listTranscriptFilesBounded).not.toHaveBeenCalled();
            expect(readTranscriptRecords).not.toHaveBeenCalled();
          }),
        );
        scans.length = 0;
        size = 2048;
        modified += 1000;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* serviceFactory;
            yield* service.refreshHistory(["codex"]);
            expect(scans).toEqual([{ machine: "PC", start: 1024 }]);
            const report = yield* service.readReport(query);
            expect(report.rows.find((row) => row.machine === "PC")?.totals.outputTokens).toBe(4107);
            scans.length = 0;
            size = 3000;
            modified += 1000;
            vi.mocked(readTranscriptCursorGuard).mockResolvedValue("cursor-v2");
            yield* service.refreshHistory(["codex"]);
            expect(scans).toEqual([{ machine: "PC", start: 0 }]);
            const rewritten = yield* service.readReport(query);
            expect(
              rewritten.rows.map((row) => [row.machine, row.totals.outputTokens]).sort(),
            ).toEqual([
              ["Laptop", 9],
              ["PC", 13],
            ]);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );

  it.effect("resumes archive replacement across restart and invalidates a changed signature", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      let archive = false;
      let signature = "one";
      let original = "";
      let compressed = "";
      const mtimeMs = Date.parse("2026-08-30T23:00:00Z");
      const record = (tokens: number): UsageRecord => ({
        provider: "codex",
        model: "gpt-5.6-sol",
        sessionId: "session-a",
        timestampMs: mtimeMs,
        totals: {
          uncachedInputTokens: tokens,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
        dedupeKey: null,
      });
      vi.mocked(readTranscriptPrefixFingerprint).mockImplementation(async () => signature);
      vi.mocked(listTranscriptFilesBounded).mockImplementation(async (root) => {
        if (!/[\\/]sessions$/.test(root) || /[\\/]codex-home[\\/]/.test(root))
          return { files: [], complete: true };
        original = path.join(root, "replacement.jsonl");
        compressed = `${original}.zst`;
        return {
          files: [{ path: archive ? compressed : original, size: 100, mtimeMs }],
          complete: true,
        };
      });
      vi.mocked(readTranscriptRecords).mockImplementation(async (filePath, _provider, options) => {
        const start = options?.startByte ?? 0;
        const partial = filePath.endsWith(".zst") && signature === "one" && start === 0;
        return {
          records: [
            record(filePath.endsWith(".zst") && signature === "two" ? 30 : start > 0 ? 10 : 20),
          ],
          nextByte: partial ? 200 : filePath.endsWith(".zst") ? 300 : 100,
          ...(filePath.endsWith(".zst") ? { decodedSize: 300 } : {}),
          discardedLines: 0,
          discardingLine: false,
          codexState: initialCodexScanState(),
        };
      });
      const input = {
        sinceDay: UsageDay.make("2026-08-29"),
        untilDay: UsageDay.make("2026-09-02"),
        timeZone: "UTC",
        providers: ["codex"] as const,
        refresh: true,
      };
      const run = () =>
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* make.pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                exists: (filePath) => Effect.succeed(!(archive && filePath === original)),
                readFileString: (filePath, ...args) =>
                  filePath.endsWith("usage-scan-cache.json")
                    ? Effect.succeed(emptyScanCache)
                    : fs.readFileString(filePath, ...args),
              }),
              Effect.provideService(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("Offline fixture")),
              ),
            );
            return yield* service.scanSummary(input);
          }),
        );
      const first = yield* run();
      expect(first.buckets[0]!.totals.uncachedInputTokens).toBe(20);
      archive = true;
      const partial = yield* run();
      expect(partial.buckets[0]!.totals.uncachedInputTokens).toBe(20);
      expect(partial.sources.some((source) => source.status === "partial")).toBe(true);
      expect(
        storedFiles(config.stateDir).find((entry) => entry.path === compressed)?.scan_cursor,
      ).toBe(200);
      const resumed = yield* run();
      expect(resumed.buckets[0]!.totals.uncachedInputTokens).toBe(30);
      expect(storedFiles(config.stateDir).some((entry) => entry.path === original)).toBe(false);
      signature = "two";
      const changed = yield* run();
      expect(changed.buckets[0]!.totals.uncachedInputTokens).toBe(30);
      expect(vi.mocked(readTranscriptRecords).mock.calls.at(-1)?.[2]?.startByte).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );
  it.effect("persists transcript gap estimates once and reuses the closed period", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const persisted = yield* Deferred.make<void>();
      yield* TestClock.setTime(Date.parse("2026-09-21T00:00:00Z"));
      const file = {
        path: "/fixture/gap.jsonl",
        size: 100,
        mtimeMs: Date.parse("2026-09-18T00:00:00Z"),
      };
      vi.mocked(listTranscriptFilesBounded).mockImplementation(async (root) => ({
        files: /[\\/]sessions$/.test(root) && !/[\\/]codex-home[\\/]/.test(root) ? [file] : [],
        complete: true,
      }));
      vi.mocked(readTranscriptRecords).mockResolvedValue({
        records: [
          {
            provider: "codex",
            model: "fixture",
            sessionId: "gap",
            timestampMs: file.mtimeMs,
            reportedCostUsd: 3,
            dedupeKey: "gap-record",
            totals: {
              uncachedInputTokens: 10,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 1,
              reasoningTokens: 0,
            },
          },
        ],
        nextByte: file.size,
        discardedLines: 0,
        discardingLine: false,
        codexState: initialCodexScanState(),
      });
      const service = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () => Effect.succeed(true),
          readFileString: (filePath, ...args) =>
            filePath.endsWith("usage-scan-cache.json")
              ? Effect.succeed(emptyScanCache)
              : fs.readFileString(filePath, ...args),
          rename: (from, to) =>
            fs
              .rename(from, to)
              .pipe(
                Effect.tap(() =>
                  to.endsWith("usage-quota-cost-ledger-by-account.json")
                    ? Deferred.succeed(persisted, undefined)
                    : Effect.void,
                ),
              ),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const input = {
        sinceDay: UsageDay.make("2026-09-15"),
        untilDay: UsageDay.make("2026-09-21"),
        timeZone: "UTC",
        providers: ["codex"] as const,
        quotaIntervals: [
          {
            id: "transcript-window:gap",
            sinceTime: "2026-09-17T00:00:00Z",
            untilTime: "2026-09-19T00:00:00Z",
          },
        ],
      };
      const first = yield* service.scanSummary(input);
      expect(
        first.quotaCostSnapshots?.some((row) => row.costUsd === 3 && row.estimatedFromTranscripts),
      ).toBe(true);
      yield* Deferred.await(persisted);
      const saved = yield* readQuotaCostLedger(
        path.join(config.stateDir, "usage-quota-cost-ledger-by-account.json"),
      );
      expect(saved.some((row) => row.costUsd === 3 && row.estimatedFromTranscripts)).toBe(true);
      vi.mocked(readTranscriptRecords).mockClear();
      const second = yield* service.scanSummary(input);
      expect(second.quotaCosts?.some((row) => row.costUsd === 3 && row.complete)).toBe(true);
      expect(readTranscriptRecords).not.toHaveBeenCalled();
      const filtered = yield* service.scanSummary({ ...input, sessionIds: ["missing-session"] });
      expect(filtered.quotaCosts?.every((row) => row.costUsd === 0)).toBe(true);
      expect(filtered.quotaCostSnapshots).toEqual([]);
      const whole = yield* service.scanSummary(input);
      expect(whole.quotaCosts?.some((row) => row.costUsd === 3)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );
  it.effect("shares one cold scan for concurrent summary and overlapping reset periods", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      const volumes = new Map<
        string,
        { callers: number; ready: ReturnType<typeof Promise.withResolvers<void>> }
      >();
      const originalVolume = vi.mocked(readDirectoryVolumeId).getMockImplementation()!;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => vi.mocked(readDirectoryVolumeId).mockImplementation(originalVolume)),
      );
      // Finish every request's asynchronous source discovery before opening the scan batch.
      vi.mocked(readDirectoryVolumeId).mockImplementation(async (root) => {
        let volume = volumes.get(root);
        if (!volume) {
          volume = { callers: 0, ready: Promise.withResolvers<void>() };
          volumes.set(root, volume);
        }
        if (++volume.callers === 3) volume.ready.resolve();
        await volume.ready.promise;
        return "fixture";
      });
      let reads = 0;
      const service = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          // Keep quota/rate history on this PC out of the cold-scan fixture.
          exists: (file) => Effect.succeed(/[\\/]sessions$/.test(file)),
          readFileString: (file) =>
            file.endsWith("usage-scan-cache.json")
              ? Effect.gen(function* () {
                  reads++;
                  yield* Deferred.succeed(readStarted, undefined);
                  yield* Deferred.await(releaseRead);
                  return emptyScanCache;
                })
              : Effect.succeed("[]"),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const input = {
        sinceDay: UsageDay.make("2026-08-29"),
        untilDay: UsageDay.make("2026-09-02"),
        timeZone: "UTC",
        providers: ["codex"] as const,
      };
      const periods = [
        { id: "wide", sinceTime: "2026-08-30T00:00:00Z", untilTime: "2026-09-01T00:00:00Z" },
        { id: "narrow", sinceTime: "2026-08-30T12:00:00Z", untilTime: "2026-08-31T12:00:00Z" },
      ];
      const requests = yield* Effect.all(
        [
          service.scanSummary(input),
          ...periods.map((period) => service.scanSummary({ ...input, quotaIntervals: [period] })),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(readStarted);
      yield* Deferred.succeed(releaseRead, undefined);
      const results = yield* Fiber.join(requests);
      expect(reads).toBe(1);
      expect(results[0]?.quotaCosts).toBeUndefined();
      expect(results[1]?.quotaCosts?.every((row) => row.intervalId === "wide")).toBe(true);
      expect(results[2]?.quotaCosts?.every((row) => row.intervalId === "narrow")).toBe(true);
      const mainInventories = vi
        .mocked(listTranscriptFilesBounded)
        .mock.calls.filter(
          ([root]) => /[\\/]sessions$/.test(root) && !/[\\/]codex-home[\\/]/.test(root),
        );
      expect(mainInventories).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );
  it.effect.each([false, true])(
    "bounds stalled settings with quota history %s",
    (includeQuotaHistory) =>
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const started = yield* Deferred.make<void>();
        const service = yield* make.pipe(
          Effect.provideService(ServerSettings.ServerSettingsService, {
            ...settings,
            getSettings: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Offline fixture")),
          ),
        );
        let completed: Exit.Exit<unknown, unknown> | undefined;
        yield* service
          .scanSummary({
            sinceDay: UsageDay.make("2026-08-29"),
            untilDay: UsageDay.make("2026-09-02"),
            timeZone: "UTC",
            includeQuotaHistory,
          })
          .pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                completed = exit;
              }),
            ),
            Effect.forkChild,
          );
        yield* Deferred.await(started);
        yield* TestClock.adjust("12 seconds");
        expect(completed).toBeDefined();
        if (completed !== undefined) {
          expect(Exit.isFailure(completed)).toBe(true);
          expect(encodeJson(completed)).toContain("before source coverage could be established");
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );

  it.effect("keeps a shared wait inside each caller's original deadline", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const settings = yield* ServerSettings.ServerSettingsService;
      const settingsStarted = yield* Deferred.make<void>();
      const releaseSettings = yield* Deferred.make<void>();
      const cacheStarted = yield* Deferred.make<void>();
      let settingsReads = 0;
      const service = yield* make.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...settings,
          getSettings: Effect.gen(function* () {
            settingsReads += 1;
            if (settingsReads === 1) {
              yield* Deferred.succeed(settingsStarted, undefined);
              yield* Deferred.await(releaseSettings);
            }
            return yield* settings.getSettings;
          }),
        }),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () => Effect.succeed(true),
          readDirectory: (directory) =>
            directory.endsWith("native-cli-receipts")
              ? Effect.succeed([])
              : fs.readDirectory(directory),
          realPath: (path) => Effect.succeed(path),
          readFileString: (path) =>
            path.endsWith("usage-scan-cache.json")
              ? Deferred.succeed(cacheStarted, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(""),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const input = {
        sinceDay: UsageDay.make("2026-08-29"),
        untilDay: UsageDay.make("2026-09-02"),
        timeZone: "UTC",
        providers: ["codex"] as const,
      };
      let waiterCompleted = false;
      let ownerCompleted = false;
      const waiter = yield* service.scanSummary(input).pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            waiterCompleted = true;
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(settingsStarted);
      yield* TestClock.adjust("4 seconds");
      const owner = yield* service.scanSummary(input).pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            ownerCompleted = true;
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(cacheStarted);
      yield* Deferred.succeed(releaseSettings, undefined);
      yield* TestClock.adjust("8 seconds");
      expect(waiterCompleted).toBe(true);
      const waitingResult = yield* Fiber.join(waiter);
      expect(waitingResult.scanDurationMs).toBe(12_000);
      expect(waitingResult.sources.length).toBeGreaterThan(0);
      expect(waitingResult.sources.every((source) => source.status === "partial")).toBe(true);
      expect(ownerCompleted).toBe(false);
      yield* TestClock.adjust("4 seconds");
      const ownerResult = yield* Fiber.join(owner);
      expect(ownerResult.sources.every((source) => source.status === "partial")).toBe(true);
      expect(settingsReads).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );

  it.effect("keeps warm totals through partial inventory and complete transcript deletion", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nowMs = Date.parse("2026-09-20T12:00:00Z");
      const path = yield* Path.Path;
      yield* TestClock.setTime(nowMs);

      const usage: UsageRecord = {
        provider: "codex",
        model: "gpt-5.6-sol",
        sessionId: "warm-session",
        timestampMs: nowMs - 60_000,
        totals: {
          uncachedInputTokens: 10,
          cachedInputTokens: 2,
          cacheCreationTokens: 0,
          outputTokens: 3,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
        dedupeKey: "warm-record",
      };
      const warm = { path: "", size: 1_000, mtimeMs: nowMs - 30_000 };
      let root = "";
      let phase: "present" | "partial" | "deleted" = "present";

      vi.mocked(readTranscriptRecords).mockClear();
      const originalListing = vi.mocked(listTranscriptFilesBounded).getMockImplementation()!;
      const originalRead = vi.mocked(readTranscriptRecords).getMockImplementation()!;
      try {
        vi.mocked(listTranscriptFilesBounded).mockImplementation(async (candidate) => {
          const primary =
            /[\\/]sessions$/.test(candidate) && !/[\\/]codex-home[\\/]/.test(candidate);
          if (!primary) return { files: [], complete: true };
          root = candidate;
          warm.path = path.join(candidate, "warm.jsonl");
          if (phase === "partial") return { files: [], complete: false };
          if (phase === "deleted") return { files: [], complete: true };
          return { files: [{ ...warm }], complete: true };
        });
        vi.mocked(readTranscriptRecords).mockImplementation(
          async (filePath, _provider, options) => ({
            records: filePath === warm.path && (options?.startByte ?? 0) === 0 ? [usage] : [],
            nextByte: warm.size,
            discardedLines: 0,
            discardingLine: false,
            codexState: initialCodexScanState(),
          }),
        );

        const service = yield* make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(true),
            readFileString: (path, ...args) =>
              path.endsWith("usage-scan-cache.json")
                ? Effect.succeed(emptyScanCache)
                : fs.readFileString(path, ...args),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Offline fixture")),
          ),
        );
        const input = {
          sinceDay: UsageDay.make("2026-09-19"),
          untilDay: UsageDay.make("2026-09-21"),
          timeZone: "UTC",
          providers: ["codex"] as const,
          refresh: true,
        };
        const total = (summary: UsageSummary) =>
          summary.buckets.reduce((sum, bucket) => sum + bucket.totals.uncachedInputTokens, 0);
        const rootSource = (summary: UsageSummary) =>
          summary.sources.find((source) => source.fingerprint.resolvedHomePath === root);

        const first = yield* service.scanSummary(input);
        expect(total(first)).toBe(10);
        expect(rootSource(first)?.status).toBe("ok");
        expect(readTranscriptRecords).toHaveBeenCalledTimes(1);

        vi.mocked(transcriptCursorIsLineBoundary).mockClear();
        phase = "partial";
        const partial = yield* service.scanSummary(input);
        expect(total(partial)).toBe(10);
        expect(rootSource(partial)?.status).toBe("partial");
        expect(readTranscriptRecords).toHaveBeenCalledTimes(1);

        phase = "present";
        const complete = yield* service.scanSummary(input);
        expect(total(complete)).toBe(10);
        expect(rootSource(complete)?.status).toBe("ok");
        expect(readTranscriptRecords).toHaveBeenCalledTimes(1);

        expect(transcriptCursorIsLineBoundary).not.toHaveBeenCalled();
        phase = "deleted";
        const deleted = yield* service.scanSummary(input);
        expect(total(deleted)).toBe(10);
        expect(rootSource(deleted)?.status).toBe("ok");
        expect(readTranscriptRecords).toHaveBeenCalledTimes(1);

        const persistedCache = encodeJson(
          encodeScanCache(
            new Map([
              [
                warm.path,
                {
                  size: warm.size,
                  mtimeMs: nowMs - 200 * 24 * 60 * 60 * 1000,
                  provider: "codex",
                  records: [usage],
                },
              ],
            ]) satisfies ScanCache,
            [
              {
                provider: "codex",
                rootPath: root,
                sinceMs: nowMs - 90 * 24 * 60 * 60 * 1000,
                scannedAtMs: nowMs,
                volumeId: "fixture",
              },
            ],
          ),
        );
        vi.mocked(readTranscriptRecords).mockClear();
        const restartedService = yield* make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (candidate) => Effect.succeed(candidate !== root),
            readFileString: (candidate, ...args) =>
              candidate.endsWith("usage-scan-cache.json")
                ? Effect.succeed(persistedCache)
                : fs.readFileString(candidate, ...args),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Offline fixture")),
          ),
        );
        const afterRestart = yield* restartedService.scanSummary(input);
        expect(total(afterRestart)).toBe(10);
        expect(rootSource(afterRestart)?.status).toBe("partial");
        expect(rootSource(afterRestart)?.fingerprint.volumeId).toBe("fixture");
        expect(readTranscriptRecords).not.toHaveBeenCalled();
      } finally {
        vi.mocked(listTranscriptFilesBounded).mockImplementation(originalListing);
        vi.mocked(readTranscriptRecords).mockImplementation(originalRead);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );

  it.effect("resumes persisted chunks with exact token totals and no duplicate records", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const record = (
        dedupeKey: string,
        timestampMs: number,
        uncachedInputTokens: number,
        cachedInputTokens: number,
        outputTokens: number,
      ): UsageRecord => ({
        provider: "codex",
        model: "gpt-5.6-sol",
        sessionId: "session-a",
        timestampMs,
        totals: {
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens: 0,
          outputTokens,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
        dedupeKey,
      });
      const firstRecord = record("first", Date.parse("2026-08-30T23:00:00Z"), 10, 2, 3);
      const secondRecord = record("second", Date.parse("2026-08-30T23:01:00Z"), 30, 4, 5);
      const chunkFile = { ...files[0]!, path: "" };
      const path = yield* Path.Path;
      let completePass = false;
      let missingSource = false;
      const listing = async (root: string) => {
        const primary = /[\\/]sessions$/.test(root) && !/[\\/]codex-home[\\/]/.test(root);
        if (primary) chunkFile.path = path.join(root, "large.jsonl");
        return { files: primary ? [{ ...chunkFile }] : [], complete: true };
      };
      vi.mocked(listTranscriptFilesBounded).mockImplementation(listing);
      vi.mocked(readTranscriptRecords).mockImplementation(async (filePath, _provider, options) => {
        const firstChunk = filePath === chunkFile.path ? [firstRecord] : [];
        const completeRecords = filePath === chunkFile.path ? [firstRecord, secondRecord] : [];
        const startByte = options?.startByte ?? 0;
        return {
          records:
            startByte === 0
              ? completePass
                ? completeRecords
                : firstChunk
              : [...firstChunk, ...completeRecords.slice(1)],
          nextByte: completePass || startByte > 0 ? Number.MAX_SAFE_INTEGER : 10,
          discardedLines: 0,
          discardingLine: false,
          codexState: initialCodexScanState(),
        };
      });
      try {
        const config = yield* ServerConfig.ServerConfig;
        const input = {
          sinceDay: UsageDay.make("2026-08-29"),
          untilDay: UsageDay.make("2026-09-02"),
          timeZone: "UTC",
          providers: ["codex"] as const,
          refresh: true,
        };
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const firstService = yield* make.pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                exists: (path) => Effect.succeed(!missingSource || path !== chunkFile.path),
                readFileString: (path, ...args) =>
                  path.endsWith("usage-scan-cache.json")
                    ? Effect.succeed(emptyScanCache)
                    : fs.readFileString(path, ...args),
              }),
              Effect.provideService(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("Offline fixture")),
              ),
            );
            const partial = yield* firstService.scanSummary(input);
            missingSource = true;
            vi.mocked(listTranscriptFilesBounded).mockResolvedValue({ files: [], complete: true });
            vi.mocked(readTranscriptRecords).mockClear();
            const missing = yield* firstService.scanSummary(input);
            expect(
              missing.sources.some((source) =>
                source.message?.includes("no longer have source files"),
              ),
            ).toBe(true);
            expect(missing.buckets[0]!.totals.uncachedInputTokens).toBe(10);
            expect(readTranscriptRecords).not.toHaveBeenCalled();
            missingSource = false;
            vi.mocked(listTranscriptFilesBounded).mockImplementation(listing);
            const resumed = yield* firstService.scanSummary(input);
            expect(resumed.sources.every((source) => source.status === "ok")).toBe(true);
            expect(resumed.buckets[0]!.totals.uncachedInputTokens).toBe(40);
            return partial;
          }),
        );
        expect(first.sources.some((source) => source.status === "partial")).toBe(true);
        expect(storedFiles(config.stateDir)).toEqual([
          { path: chunkFile.path, mtime_ms: files[0]!.mtimeMs, scan_cursor: null, record_count: 2 },
        ]);

        completePass = true;
        vi.mocked(readTranscriptRecords).mockClear();
        const resumedService = yield* make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(true),
            readFileString: (path, ...args) =>
              path.endsWith("usage-scan-cache.json")
                ? Effect.succeed(emptyScanCache)
                : fs.readFileString(path, ...args),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Offline fixture")),
          ),
        );
        const resumed = yield* resumedService.scanSummary(input);
        expect(vi.mocked(readTranscriptRecords)).not.toHaveBeenCalled();
        expect(
          vi.mocked(readTranscriptRecords).mock.calls.map(([, , options]) => options?.startByte),
        ).toEqual([]);

        vi.mocked(readTranscriptRecords).mockClear();
        const completeService = yield* make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(true),
            readFileString: (path, ...args) =>
              path.endsWith("usage-scan-cache.json")
                ? Effect.succeed(emptyScanCache)
                : fs.readFileString(path, ...args),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Offline fixture")),
          ),
        );
        const complete = yield* completeService.scanSummary(input);
        expect(resumed.buckets.map(({ totals }) => totals)).toEqual(
          complete.buckets.map(({ totals }) => totals),
        );
        expect(resumed.buckets[0]!.totals).toEqual({
          uncachedInputTokens: 40,
          cachedInputTokens: 6,
          cacheCreationTokens: 0,
          outputTokens: 8,
          reasoningTokens: 0,
        });
      } finally {
        vi.mocked(listTranscriptFilesBounded).mockImplementation(async (root: string) => ({
          files: /[\\/]sessions$/.test(root) && !/[\\/]codex-home[\\/]/.test(root) ? files : [],
          complete: inventoryComplete,
        }));
        vi.mocked(readTranscriptRecords).mockImplementation(async () => ({
          records: [],
          nextByte: Number.MAX_SAFE_INTEGER,
          discardedLines: 0,
          discardingLine: false,
          codexState: initialCodexScanState(),
        }));
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "returns an explicit partial summary at the response deadline and releases the scan",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const fingerprint = {
          hostId: "fixture",
          provider: "codex" as const,
          resolvedHomePath: "/sessions",
          volumeId: "fixture",
        };
        const saved = {
          key: quotaCostLedgerKey(fingerprint, "cycle"),
          fingerprint,
          intervalId: "cycle",
          sinceTime: "2026-08-31T00:00:00Z",
          untilTime: "2026-08-31T01:00:00Z",
          costUsd: 125,
          records: 4,
          unpricedRecords: 0,
          recordedAt: "2026-08-31T02:00:00Z",
          firstRemainingPercent: 100,
          lastRemainingPercent: 80,
          resetsAt: "2026-09-07T00:00:00Z",
        };
        yield* fs.writeFileString(
          path.join(config.stateDir, "usage-quota-cost-ledger-by-account.json"),
          encodeJson({ version: 1, rows: [saved] }),
        );
        const firstCacheRead = yield* Deferred.make<void>();
        const releaseCacheLoad = yield* Deferred.make<void>();
        let stallCacheLoad = true;
        let cacheReads = 0;
        const service = yield* make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(stallCacheLoad),
            readFileString: (path, ...args) =>
              path.endsWith("usage-scan-cache.json")
                ? Effect.gen(function* () {
                    cacheReads += 1;
                    if (stallCacheLoad) {
                      yield* Deferred.succeed(firstCacheRead, undefined);
                      yield* Deferred.await(releaseCacheLoad);
                    }
                    return emptyScanCache;
                  })
                : fs.readFileString(path, ...args),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Offline fixture")),
          ),
        );
        const input = {
          sinceDay: UsageDay.make("2026-08-29"),
          untilDay: UsageDay.make("2026-09-02"),
          timeZone: "UTC",
          providers: ["codex"] as const,
          quotaIntervals: [
            { id: "cycle", sinceTime: "2026-08-31T00:00:00Z", untilTime: "2026-08-31T01:00:00Z" },
          ],
        };
        const first = yield* service.scanSummary(input).pipe(Effect.forkChild);
        yield* Deferred.await(firstCacheRead);
        yield* TestClock.adjust("12 seconds");
        const partial = yield* Fiber.join(first);
        expect(partial.buckets).toEqual([]);
        expect(partial.quotaCosts).toEqual([]);
        expect(partial.quotaCostSnapshots).toEqual([saved]);
        expect(partial.quotaHistory).toBeDefined();
        expect(partial.sources.every((source) => source.fingerprint.volumeId === "fixture")).toBe(
          true,
        );
        expect(partial.pricing.status).toBe("unavailable");
        expect(partial.sources).not.toHaveLength(0);
        expect(partial.sources.every((source) => source.status === "partial")).toBe(true);
        expect(
          partial.sources.every((source) => source.message?.includes("response budget expired")),
        ).toBe(true);

        expect(partial.sources.every((source) => source.refreshing === true)).toBe(true);
        const waiting = yield* Effect.forkChild(
          service.scanSummary({ ...input, awaitRefresh: true }),
          { startImmediately: true },
        );
        yield* TestClock.adjust("13 seconds");
        expect(waiting.pollUnsafe()).toBeUndefined();
        stallCacheLoad = false;
        yield* Deferred.succeed(releaseCacheLoad, undefined);
        const retry = yield* Fiber.join(waiting);
        expect(retry.sources.every((source) => source.status === "missing")).toBe(true);
        expect(cacheReads).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );

  it.effect("serves report snapshots while a background scan is blocked", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* TestClock.setTime(Date.parse("2026-08-31T01:00:00Z"));
      const fileSize = 100;
      vi.mocked(listTranscriptFilesBounded).mockImplementation(async (root) => ({
        files:
          /[\\/]sessions$/.test(root) && !/[\\/]codex-home[\\/]/.test(root)
            ? [
                {
                  path: path.join(root, "fixture.jsonl"),
                  size: fileSize,
                  mtimeMs: Date.parse("2026-08-30T23:00:00Z"),
                },
              ]
            : [],
        complete: true,
      }));
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      vi.mocked(readTranscriptRecords).mockImplementation(async (filePath) => {
        started.resolve();
        await release.promise;
        return {
          records: [
            {
              provider: "codex",
              model: "gpt-6.2-sol",
              timestampMs: Date.parse("2026-08-30T23:00:00Z"),
              sessionId: "codex-worker-session",
              totals: {
                uncachedInputTokens: 10,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 5,
                reasoningTokens: 0,
              },
              reportedCostUsd: null,
              dedupeKey: filePath,
            },
          ],
          nextByte: fileSize,
          discardedLines: 0,
          discardingLine: false,
          codexState: initialCodexScanState(),
        };
      });
      const service = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: (path) => (/[\\/]sessions$/.test(path) ? Effect.succeed(true) : fs.exists(path)),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const input = {
        sinceDay: UsageDay.make("2026-08-30"),
        untilDay: UsageDay.make("2026-08-30"),
        timeZone: "UTC",
        providers: ["codex"] as const,
      };
      const first = yield* service.refreshHistory(["codex"]).pipe(Effect.forkChild);
      yield* Effect.raceFirst(
        Effect.promise(() => started.promise),
        Fiber.join(first).pipe(
          Effect.andThen(Effect.die("The background writer never reached the transcript")),
        ),
      );
      const partial = yield* service.readReport({ ...input, mode: "overview" });
      expect(partial.coverage.status).toBe("partial");
      expect(partial.totals.records).toBe(0);

      release.resolve();
      yield* Fiber.join(first);
      vi.mocked(listTranscriptFilesBounded).mockClear();
      vi.mocked(readTranscriptRecords).mockClear();
      const models = yield* service.readReport({ ...input, mode: "models" });
      const overview = yield* service.readReport({ ...input, mode: "overview" });
      expect(models.rows[0]?.totals.outputTokens).toBeGreaterThan(0);
      expect(overview.totals.records).toBe(models.rows[0]?.records);
      expect(models.readAt).toBe(overview.readAt);
      expect(listTranscriptFilesBounded).not.toHaveBeenCalled();
      expect(readTranscriptRecords).not.toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );

  it.effect("marks totals partial when transcript inventory reaches its response budget", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      inventoryComplete = false;
      try {
        const service = yield* make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(true),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Offline fixture")),
          ),
        );
        const summary = yield* service.scanSummary({
          sinceDay: UsageDay.make("2026-08-29"),
          untilDay: UsageDay.make("2026-09-02"),
          timeZone: "UTC",
          providers: ["codex"],
          refresh: true,
        });
        expect(summary.sources).not.toHaveLength(0);
        expect(summary.sources.every((source) => source.status === "partial")).toBe(true);
        expect(summary.sources.every((source) => source.message?.includes("response budget"))).toBe(
          true,
        );
      } finally {
        inventoryComplete = true;
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "reprices cached Codex history after a manual tier correction without rereading transcripts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fetchedAtMs = yield* Clock.currentTimeMillis;
        const usage = {
          provider: "codex" as const,
          model: "gpt-5.6-sol",
          sessionId: "session",
          timestampMs: Date.parse("2026-08-31T01:00:00Z"),
          totals: {
            uncachedInputTokens: 1_000,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 100,
            reasoningTokens: 0,
          },
          reportedCostUsd: null,
          dedupeKey: null,
        };
        const cache = encodeScanCache(
          new Map(
            files.map((file, index) => [
              file.path,
              {
                ...file,
                provider: "codex" as const,
                records: index === 0 ? [usage] : [],
                codexState: initialCodexScanState(),
              },
            ]),
          ),
        );
        let corrections = "[]";
        vi.mocked(readTranscriptRecords).mockClear();
        const service = yield* make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(true),
            readFileString: (path, ...args) => {
              if (path.endsWith("usage-scan-cache.json")) return Effect.succeed(encodeJson(cache));
              if (path.endsWith("usage-codex-fast-windows.json"))
                return Effect.succeed(corrections);
              if (path.endsWith("usage-model-rates.json"))
                return Effect.succeed(
                  encodeJson({
                    fetchedAtMs,
                    document: {
                      "gpt-5.6-sol": {
                        input_cost_per_token: 4e-6,
                        output_cost_per_token: 20e-6,
                        input_cost_per_token_priority: 8e-6,
                        output_cost_per_token_priority: 40e-6,
                      },
                    },
                  }),
                );
              return fs.readFileString(path, ...args);
            },
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Offline fixture")),
          ),
        );
        const input = {
          sinceDay: UsageDay.make("2026-08-29"),
          untilDay: UsageDay.make("2026-09-02"),
          timeZone: "UTC",
          refresh: true,
          quotaIntervals: [
            { id: "cycle", sinceTime: "2026-08-30T23:00:00Z", untilTime: "2026-08-31T03:00:00Z" },
          ],
        };
        const before = yield* service.scanSummary(input);
        corrections = encodeJson([
          {
            sinceTime: "2026-08-30T23:00:00Z",
            untilTime: "2026-08-31T03:00:00Z",
            note: "User report",
          },
        ]);
        const after = yield* service.scanSummary(input);
        expect(before.buckets[0]!.costUsd).toBeCloseTo(0.006);
        expect(after.buckets[0]!.costUsd).toBeCloseTo(0.012);
        expect(after.buckets[0]!.totals).toEqual(before.buckets[0]!.totals);
        expect(after.quotaCosts!.reduce((sum, row) => sum + row.costUsd, 0)).toBeCloseTo(0.012);
        expect(readTranscriptRecords).not.toHaveBeenCalled();
        corrections = "[]";
        const removed = yield* service.scanSummary(input);
        expect(removed.buckets[0]!.costUsd).toBeCloseTo(0.006);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("serves a cached window while another range is blocked on the scan semaphore", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const loading = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let directoryExists = false;
      const service = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () => Effect.succeed(directoryExists),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const cachedInput = {
        sinceDay: UsageDay.make("2026-08-29"),
        untilDay: UsageDay.make("2026-09-02"),
        timeZone: "UTC",
        quotaIntervals: [],
      };
      yield* service.scanSummary(cachedInput);
      directoryExists = true;
      vi.mocked(readTranscriptRecords).mockImplementationOnce(async () => {
        loading.resolve();
        await release.promise;
        return {
          records: [],
          nextByte: Number.MAX_SAFE_INTEGER,
          discardedLines: 0,
          discardingLine: false,
          codexState: initialCodexScanState(),
        };
      });
      const blocked = yield* service
        .scanSummary({ ...cachedInput, sinceDay: UsageDay.make("2026-08-28") })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => loading.promise);
      // Keep a generous guard so a semaphore regression cannot hang the suite;
      // this is not a cache-latency target.
      const cached = yield* service
        .scanSummary(cachedInput)
        .pipe(Effect.timeout(1_000), Effect.exit);
      expect(cached._tag).toBe("Success");
      release.resolve();
      yield* Fiber.join(blocked);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("keeps scanning after the reader that started the scan is cancelled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const reading = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const service = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () => Effect.succeed(true),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const input = {
        sinceDay: UsageDay.make("2026-08-29"),
        untilDay: UsageDay.make("2026-09-02"),
        timeZone: "UTC",
        providers: ["codex"] as const,
        refresh: true,
      };
      vi.mocked(readTranscriptRecords).mockClear();
      vi.mocked(readTranscriptRecords).mockImplementationOnce(async (filePath) => {
        reading.resolve();
        await release.promise;
        return {
          records: [],
          nextByte: files.find((file) => file.path === filePath)?.size ?? Number.MAX_SAFE_INTEGER,
          discardedLines: 0,
          discardingLine: false,
          codexState: initialCodexScanState(),
        };
      });
      const first = yield* service.scanSummary(input).pipe(Effect.forkChild);
      yield* Effect.promise(() => reading.promise);
      yield* Fiber.interrupt(first);
      const retry = yield* service.scanSummary(input).pipe(Effect.exit, Effect.forkChild);
      release.resolve();
      expect((yield* Fiber.join(retry))._tag).toBe("Success");
      // A restarted scan would read the blocked transcript from its first byte again.
      const readsFromStart = vi
        .mocked(readTranscriptRecords)
        .mock.calls.filter(([, , options]) => (options?.startByte ?? 0) === 0)
        .map(([filePath]) => filePath);
      expect(readsFromStart.toSorted()).toEqual(files.map((file) => file.path).toSorted());
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("continues the legacy cache import after its first reader is cancelled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const loading = yield* Deferred.make<void>();
      const releaseLoad = yield* Deferred.make<void>();
      let cacheReads = 0;
      const service = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () => Effect.succeed(false),
          readFileString: (path, ...args) =>
            path.endsWith("usage-scan-cache.json")
              ? Effect.gen(function* () {
                  cacheReads += 1;
                  yield* Deferred.succeed(loading, undefined);
                  yield* Deferred.await(releaseLoad);
                  return emptyScanCache;
                })
              : fs.readFileString(path, ...args),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const input = {
        sinceDay: UsageDay.make("2026-08-29"),
        untilDay: UsageDay.make("2026-09-02"),
        timeZone: "UTC",
        quotaIntervals: [],
        refresh: true,
      };
      const first = yield* service.scanSummary(input).pipe(Effect.forkChild);
      yield* Deferred.await(loading);
      yield* Fiber.interrupt(first);
      const retry = yield* service.scanSummary(input).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.succeed(releaseLoad, undefined);
      expect((yield* Fiber.join(retry))._tag).toBe("Success");
      expect(cacheReads).toBe(1);
      yield* service.scanSummary(input);
      expect(cacheReads).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps scan progress durable without a flush when the service closes", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* make.pipe(
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("Offline fixture")),
            ),
          );
          yield* service.scanSummary({
            sinceDay: UsageDay.make("2026-08-29"),
            untilDay: UsageDay.make("2026-09-02"),
            timeZone: "UTC",
            quotaIntervals: [],
            refresh: true,
          });
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...(yield* FileSystem.FileSystem),
            exists: () => Effect.succeed(true),
          }),
        ),
      );
      // Both bounded chunks fit the budget even though the whole files do not.
      expect(storedFiles(config.stateDir).map((row) => row.path)).toEqual(
        files.map((file) => file.path),
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("uses validated append cursors for both the scan budget and actual reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const listed = [
        ...files.map((file) => ({ ...file, fileId: file.path })),
        { path: "/fixture/replaced.jsonl", size: 300, mtimeMs: files[0]!.mtimeMs, fileId: "new" },
      ];
      vi.mocked(listTranscriptFilesBounded).mockImplementation(async (root) => ({
        files: /[\\/]sessions$/.test(root) && !/[\\/]codex-home[\\/]/.test(root) ? listed : [],
        complete: true,
      }));
      const cache = encodeScanCache(
        new Map(
          listed.map((file, index) => [
            file.path,
            {
              fileId: file.path,
              size: file.size - (index === 0 ? 40 : 60),
              mtimeMs: file.mtimeMs - 1,
              provider: "codex" as const,
              records: [],
              codexState: initialCodexScanState(),
            },
          ]),
        ),
      );
      const writes: string[] = [];
      vi.mocked(readTranscriptRecords).mockClear();
      vi.mocked(transcriptCursorIsLineBoundary).mockClear();
      const service = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () => Effect.succeed(true),
          readFileString: (path, ...args) =>
            path.endsWith("usage-scan-cache.json")
              ? Effect.succeed(JSON.stringify(cache))
              : fs.readFileString(path, ...args),
          writeFileString: (path, contents, ...args) => {
            writes.push(path);
            return fs.writeFileString(path, contents, ...args);
          },
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const result = yield* service.scanSummary({
        sinceDay: UsageDay.make("2026-08-29"),
        untilDay: UsageDay.make("2026-09-02"),
        timeZone: "UTC",
        quotaIntervals: [],
        refresh: true,
      });
      expect(result.sources.every((source) => source.status === "ok")).toBe(true);
      expect(readTranscriptRecords).toHaveBeenCalledTimes(3);
      expect(readTranscriptRecords).toHaveBeenCalledWith(
        listed[2]!.path,
        "codex",
        expect.objectContaining({ startByte: 0, fileId: "new" }),
      );
      expect(readTranscriptRecords).toHaveBeenCalledWith(
        files[0]!.path,
        "codex",
        expect.objectContaining({ startByte: 200_000_000 }),
      );
      expect(readTranscriptRecords).toHaveBeenCalledWith(
        files[1]!.path,
        "codex",
        expect.objectContaining({ startByte: 70_000_000 }),
      );
      expect(transcriptCursorIsLineBoundary).toHaveBeenCalledTimes(2);
      // The retired whole-document cache is never rewritten.
      expect(writes.some((path) => path.includes("usage-scan-cache.json"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rechecks a warm-looking file when an earlier scan skipped a line", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cache = encodeScanCache(
        new Map(
          files.map((file, index) => [
            file.path,
            {
              size: file.size,
              mtimeMs: file.mtimeMs,
              provider: "codex" as const,
              records: [],
              codexState: initialCodexScanState(),
              ...(index === 0 ? { scanSkippedLines: 1 } : {}),
            },
          ]),
        ),
      );
      vi.mocked(readTranscriptRecords).mockClear();
      const service = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () => Effect.succeed(true),
          readFileString: (path, ...args) =>
            path.endsWith("usage-scan-cache.json")
              ? Effect.succeed(JSON.stringify(cache))
              : fs.readFileString(path, ...args),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const result = yield* service.scanSummary({
        sinceDay: UsageDay.make("2026-08-29"),
        untilDay: UsageDay.make("2026-09-02"),
        timeZone: "UTC",
        providers: ["codex"],
        quotaIntervals: [],
        refresh: true,
      });
      expect(readTranscriptRecords).toHaveBeenCalledTimes(1);
      expect(readTranscriptRecords).toHaveBeenCalledWith(
        files[0]!.path,
        "codex",
        expect.objectContaining({ startByte: 0 }),
      );
      expect(result.sources.every((source) => source.status === "ok")).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("defers old warm entries until repeated-input metadata is rebuilt", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const encodedCache = encodeScanCache(
        new Map(
          files.map((file) => [
            file.path,
            {
              ...file,
              provider: "codex" as const,
              records: [],
              codexState: initialCodexScanState(),
            },
          ]),
        ),
      );
      const oldCache = encodeJson(encodedCache);
      vi.mocked(readTranscriptRecords).mockClear();
      vi.mocked(readRepeatedInputRecords).mockClear();
      const service = yield* make.pipe(
        Effect.provideService(HostProcess.Environment, { CODEX_HOME: baseDir + "/codex-fixture" }),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () => Effect.succeed(true),
          readFileString: (path, ...args) =>
            path.endsWith("usage-scan-cache.json")
              ? Effect.succeed(oldCache)
              : fs.readFileString(path, ...args),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Offline fixture")),
        ),
      );
      const result = yield* service.scanSummary({
        sinceDay: UsageDay.make("2026-08-29"),
        untilDay: UsageDay.make("2026-09-02"),
        timeZone: "UTC",
        providers: ["codex"],
        includeRepeatedInput: true,
        refresh: true,
      });

      const codexSource = result.sources.find((source) => source.fingerprint.provider === "codex");
      expect(codexSource?.status).toBe("partial");
      expect(readTranscriptRecords).not.toHaveBeenCalled();
      expect(readRepeatedInputRecords).toHaveBeenCalledTimes(1);
      expect(readRepeatedInputRecords).toHaveBeenCalledWith(
        files[1]!.path,
        expect.objectContaining({ startByte: 0 }),
      );
      expect(readRepeatedInputRecords).not.toHaveBeenCalledWith(files[0]!.path, expect.anything());
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stores each rescanned transcript with its newest mtime", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const originalMtime = files[0]!.mtimeMs;
      const originalSizes = files.map((file) => file.size);
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        files[0]!.size = 10_000;
        files[1]!.size = 20_000;
        const service = yield* make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(true),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Offline fixture")),
          ),
        );
        const input = {
          sinceDay: UsageDay.make("2026-08-29"),
          untilDay: UsageDay.make("2026-09-02"),
          timeZone: "UTC",
          quotaIntervals: [],
          refresh: true,
        };
        for (const [offset, sinceDay] of [
          [0, "2026-08-29"],
          [1_000, "2026-08-28"],
          [2_000, "2026-08-27"],
        ] as const) {
          files[0]!.mtimeMs = originalMtime + offset;
          const summary = yield* service.scanSummary({
            ...input,
            sinceDay: UsageDay.make(sinceDay),
          });
          expect(summary.sources.every((source) => source.status === "ok")).toBe(true);
        }
        expect(
          storedFiles(config.stateDir).find((row) => row.path === files[0]!.path)?.mtime_ms,
        ).toBe(originalMtime + 2_000);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            files[0]!.mtimeMs = Date.parse("2026-08-30T23:00:00Z");
            files.forEach((file, index) => {
              file.size = originalSizes[index]!;
            });
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

vi.mock("./usageProviderReaders.ts", async () => {
  const Effect = await import("effect/Effect");
  return {
    makeProviderUsageReader: Effect.succeed({
      readProviderUsage: () => Effect.succeed([]),
      accessRequests: () => Effect.succeed([]),
    }),
  };
});
