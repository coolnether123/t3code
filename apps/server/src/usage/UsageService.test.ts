import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
// @effect-diagnostics nodeBuiltinImport:off - the suite seeds and grows real
// transcript trees on disk, outside the service's Effect FileSystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  Environment as HostProcessEnvironment,
  HomeDirectory as HostHomeDirectory,
  Hostname as HostHostname,
} from "@t3tools/shared/HostProcess";
import {
  UsageDay,
  UsageSummary as UsageSummarySchema,
  USAGE_CONTRACT_VERSION,
  UsageReport as UsageReportSchema,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type UsageReportInput,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
import * as UsageProjection from "./UsageProjection.ts";
import * as ServerSettings from "../serverSettings.ts";
import { vi } from "vite-plus/test";
import * as UsageService from "./UsageService.ts";
import { UsageScanStore } from "./usageScanStore.ts";
import { initialCodexScanState } from "./usageTranscripts.ts";
import { projectText } from "../../scripts/usage-export.mjs";

const isUsageSummary = Schema.is(UsageSummarySchema);
const isUsageReport = Schema.is(UsageReportSchema);

const encodeProof = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function claudeLine(
  id: number,
  outputTokens: number,
  model = "claude-fable-5",
  sessionId = "session-1",
): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: `req_${id}`,
    sessionId,
    message: {
      id: `msg_${id}`,
      model,
      usage: { input_tokens: 10, output_tokens: outputTokens },
    },
  })}\n`;
}

function codexTranscript(sessionId: string, outputTokens: number, turnId?: string): string {
  return [
    JSON.stringify({
      type: "session_meta",
      timestamp: "2026-08-01T10:00:00Z",
      payload: { type: "session_meta", id: sessionId },
    }),
    JSON.stringify({
      type: "turn_context",
      timestamp: "2026-08-01T10:00:01Z",
      payload: {
        type: "turn_context",
        model: "gpt-5.6-sol",
        ...(turnId === undefined ? {} : { turn_id: turnId }),
      },
    }),
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-08-01T10:00:02Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 10,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: outputTokens,
            reasoning_output_tokens: 0,
          },
        },
      },
    }),
  ].join("\n");
}

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};

const setup = Effect.gen(function* () {
  const home = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-service-test-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );
  const transcriptDir = NodePath.join(home, "claude", "projects", "proj");
  yield* Effect.promise(() => NodeFSP.mkdir(transcriptDir, { recursive: true }));
  return {
    home,
    transcript: NodePath.join(transcriptDir, "session.jsonl"),
    settings: {
      providerInstances: {
        claudeAgent: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { homePath: NodePath.join(home, "claude") },
        },
        codex: {
          driver: ProviderDriverKind.make("codex"),
          config: { homePath: NodePath.join(home, "codex") },
        },
      },
    },
  };
});

const grantUsageAccess = (
  settings: Parameters<typeof ServerSettings.layerTest>[0],
): Parameters<typeof ServerSettings.layerTest>[0] =>
  settings?.providerInstances === undefined
    ? settings
    : {
        ...settings,
        providerInstances: Object.fromEntries(
          Object.entries(settings.providerInstances).map(([id, instance]) => [
            id,
            { enabled: true, usageAccess: "allowed", ...instance },
          ]),
        ),
      };

const serviceLayers = (input: {
  readonly prefix: string;
  readonly home: string;
  readonly configBaseDir?: string;
  readonly hostname?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly onRatesFetch?: () => void;
  readonly neverRates?: boolean;
  /** Defaults to an unavailable price document. */
  readonly ratesDocument?: unknown;
}) =>
  ServerConfig.layerTest(process.cwd(), input.configBaseDir ?? { prefix: input.prefix }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostHomeDirectory, input.home)),
    Layer.provideMerge(Layer.succeed(HostHostname, input.hostname ?? "test-host")),
    Layer.provideMerge(Layer.mock(AntigravityUsage.AntigravityUsage)({})),
    Layer.provideMerge(Layer.mock(CursorUsageAccounts.CursorUsageAccounts)({})),
    Layer.provideMerge(
      Layer.succeed(MuseUsageHome.MuseUsageHome, { resolve: () => Effect.succeedNone }),
    ),
    Layer.provideMerge(ServerSettings.layerTest(grantUsageAccess(input.settings))),
    Layer.provideMerge(
      Layer.succeed(CodexUsageHistory.CodexUsageHistory, {
        resolve: () => Effect.succeed(new Map()),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            input.onRatesFetch?.();
            return HttpClientResponse.fromWeb(request, Response.json(input.ratesDocument ?? {}));
          }).pipe(
            Effect.filterOrElse(
              () => input.neverRates !== true,
              () => Effect.never,
            ),
          ),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(HostProcessEnvironment, {
        GROK_HOME: NodePath.join(input.home, "grok"),
        ...input.environment,
      }),
    ),
  );

function totalOutputTokens(summary: { buckets: readonly { totals: { outputTokens: number } }[] }) {
  return summary.buckets.reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);
}

describe("UsageService", () => {
  it.live("reads an enabled instanceâ€™s history only while access is allowed", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      const claude = {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { homePath: NodePath.join(home, "claude") },
      };
      yield* Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const setClaude = (instance: ProviderInstanceConfig) =>
          Effect.flatMap(settingsService.getSettings, (current) =>
            settingsService.updateSettings({
              providerInstances: {
                ...current.providerInstances,
                [ProviderInstanceId.make("claudeAgent")]: instance,
              },
            }),
          );
        // layerService grants every initial instance, so the grant is withdrawn here.
        yield* setClaude({ ...claude, enabled: true });
        const service = yield* UsageService.make;
        const asked = yield* service.readSummary(WINDOW);
        assert.isFalse(asked.buckets.some((bucket) => bucket.provider === "claude"));
        assert.isFalse(asked.sources.some((source) => source.fingerprint.provider === "claude"));

        yield* setClaude({ ...claude, enabled: true, usageAccess: "allowed" });
        const allowed = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(allowed), 5);

        // Denying stops counting history already scanned, and a denied agent is not asked again.
        yield* setClaude({ ...claude, enabled: true, usageAccess: "denied" });
        const denied = yield* service.readSummary(WINDOW);
        assert.isFalse(denied.buckets.some((bucket) => bucket.provider === "claude"));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          serviceLayers({
            prefix: "usage-service-access-request-test",
            home,
            settings,
          }),
        ),
      );
    }),
  );

  it.live("keeps provider usage available when a transcript is replaced by an archive", () =>
    Effect.gen(function* () {
      const { makeProviderUsageReader } = yield* Effect.promise(() =>
        vi.importActual<typeof import("./usageProviderReaders.ts")>("./usageProviderReaders.ts"),
      );
      const { home, settings } = yield* setup;
      const dir = NodePath.join(home, "pi-sessions");
      const transcript = NodePath.join(dir, "session.jsonl");
      const text = [
        JSON.stringify({ type: "session", id: "pi-session" }),
        JSON.stringify({
          type: "usage",
          id: "pi-usage",
          timestamp: "2026-08-01T10:00:00Z",
          provider: "anthropic",
          model: "claude-fable-5",
          usage: { input: 10, output: 7 },
        }),
        "",
      ].join("\n");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(dir);
        await NodeFSP.writeFile(transcript, text);
      });
      const layers = serviceLayers({
        prefix: "usage-provider-archive",
        home,
        settings: {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [ProviderInstanceId.make("pi")]: {
              driver: ProviderDriverKind.make("pi"),
              config: {},
              environment: [{ name: "PI_CODING_AGENT_SESSION_DIR", value: dir, sensitive: false }],
            },
          },
        },
        configBaseDir: NodePath.join(home, "state"),
      });
      const read = () =>
        Effect.gen(function* () {
          const { readProviderUsage: reader } = yield* makeProviderUsageReader;
          const settingsService = yield* ServerSettings.ServerSettingsService;
          const currentSettings = yield* settingsService.getSettings;
          const scan = () =>
            reader({
              settings: currentSettings,
              windowStartMs: Date.parse("2026-07-31"),
              retentionCutoffMs: Date.parse("2025-08-01"),
              awaitRefresh: true,
              providers: ["pi"],
            });
          const first = yield* scan();
          assert.strictEqual(first[0]?.status ?? "ok", "ok");
          assert.strictEqual(
            first[0]?.files?.flatMap((file) => file.records)[0]?.totals.outputTokens,
            7,
            JSON.stringify(first),
          );
          return scan;
        }).pipe(Effect.provide(layers));
      const scan = yield* read();
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript + ".zst", NodeZlib.zstdCompressSync(text));
        await NodeFSP.unlink(transcript);
      });
      const archived = yield* scan();
      assert.strictEqual(archived[0]?.status ?? "ok", "ok");
      assert.lengthOf(archived[0]?.files ?? [], 1);
      assert.strictEqual(archived[0]?.files?.[0]?.records[0]?.totals.outputTokens, 7);
      const restarted = yield* read();
      const persisted = yield* restarted();
      assert.strictEqual(persisted[0]?.status ?? "ok", "ok");
      assert.lengthOf(persisted[0]?.files ?? [], 1);
    }).pipe(Effect.scoped),
  );

  it.live("keeps the first host identity across recreation and explicit override removal", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      for (const [hostname, override, expected] of [
        ["container-a", undefined, "container-a"],
        ["container-b", undefined, "container-a"],
        ["container-c", "physical-host", "physical-host"],
        ["container-d", undefined, "container-a"],
      ] as const) {
        const summary = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          return yield* service.readSummary(WINDOW);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            serviceLayers({
              prefix: "usage-host-id",
              home,
              settings,
              hostname,
              configBaseDir: NodePath.join(home, "usage-host-id"),
              environment: override === undefined ? {} : { T3CODE_HOST_ID: override },
            }),
          ),
        );
        const source = summary.sources.find((source) => source.fingerprint.provider === "claude");
        assert.strictEqual(source?.fingerprint.hostId, expected);
      }
    }).pipe(Effect.scoped),
  );

  it.live("concurrent initialization keeps one host identity across service recreation", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      const prefix = "usage-host-id-race";
      const hostIdPath = NodePath.join(home, prefix, "usage-host-id");
      const bothRead = yield* Deferred.make<void>();
      let reads = 0;
      const summaries = yield* Effect.forEach(
        ["container-a", "container-b"],
        (hostname) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            let firstRead = true;
            const service = yield* UsageService.make.pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fileSystem,
                readFileString: (path, encoding) =>
                  Effect.gen(function* () {
                    if (path !== hostIdPath || !firstRead) {
                      return yield* fileSystem.readFileString(path, encoding);
                    }
                    firstRead = false;
                    // Both instances observe the missing file before either can create it.
                    const result = yield* Effect.exit(fileSystem.readFileString(path, encoding));
                    reads += 1;
                    if (reads === 2) yield* Deferred.succeed(bothRead, undefined);
                    yield* Deferred.await(bothRead);
                    return yield* result;
                  }),
              }),
            );
            return yield* service.readSummary(WINDOW);
          }).pipe(
            Effect.scoped,
            Effect.provide(
              serviceLayers({
                prefix,
                home,
                settings,
                hostname,
                configBaseDir: NodePath.join(home, prefix),
              }),
            ),
          ),
        { concurrency: "unbounded" },
      );
      const persisted = yield* Effect.promise(() => NodeFSP.readFile(hostIdPath, "utf8"));
      const hostId = persisted.trim();
      assert.include(["container-a", "container-b"], hostId);
      const restarted = yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        return yield* service.readSummary(WINDOW);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          serviceLayers({
            prefix,
            home,
            settings,
            hostname: "container-c",
            configBaseDir: NodePath.join(home, prefix),
          }),
        ),
      );
      for (const summary of [...summaries, restarted]) {
        const source = summary.sources.find((source) => source.fingerprint.provider === "claude");
        assert.strictEqual(source?.fingerprint.hostId, hostId);
      }
    }).pipe(Effect.scoped),
  );

  it.live("retains reconciled Codex usage and diagnostics through restart and repair", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const configBaseDir = NodePath.join(home, "reconciled-state");
      const dir = NodePath.join(home, "codex", "sessions");
      const transcript = NodePath.join(dir, "rollout.jsonl");
      const counter = (input: number, output: number, totalInput: number, totalOutput: number) =>
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-08-01T10:00:02Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: input, output_tokens: output },
              total_token_usage: { input_tokens: totalInput, output_tokens: totalOutput },
            },
          },
        });
      const prefix =
        [
          JSON.stringify({ type: "session_meta", payload: { id: "native-run" } }),
          JSON.stringify({
            type: "turn_context",
            payload: { model: "gpt-6-astra", turn_id: "native-turn" },
          }),
          counter(100, 20, 100, 20),
          counter(20, 5, 100, 20),
        ].join("\n") + "\n";
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(transcript, prefix + counter(10, 2, 130, 28) + "\n");
      });
      const layers = serviceLayers({ prefix: "reconciled-codex", home, settings, configBaseDir });
      const input: UsageSummaryInput = { ...WINDOW, providers: ["codex"], groupBy: "run" };
      const first = yield* UsageService.make.pipe(Effect.provide(layers));
      const cold = yield* first.readSummary(input);
      assert.strictEqual(totalOutputTokens(cold), 20);
      assert.strictEqual(
        cold.sources.find((source) => source.fingerprint.provider === "codex")?.malformedRecords,
        1,
      );
      const restarted = yield* UsageService.make.pipe(Effect.provide(layers));
      const warm = yield* restarted.readSummary(input);
      assert.strictEqual(totalOutputTokens(warm), 20);
      assert.strictEqual(
        warm.sources.find((source) => source.fingerprint.provider === "codex")?.status,
        "partial",
      );
      assert.strictEqual(warm.buckets[0]?.runId, "native-run");
      yield* Effect.promise(() =>
        NodeFSP.writeFile(transcript, prefix + counter(10, 2, 110, 22) + "\n"),
      );
      const repaired = yield* restarted.readSummary({ ...input, refresh: true });
      assert.strictEqual(totalOutputTokens(repaired), 22);
      const source = repaired.sources.find((source) => source.fingerprint.provider === "codex");
      assert.strictEqual(source?.malformedRecords, 0);
      assert.strictEqual(source?.status, "ok");
    }).pipe(Effect.scoped),
  );

  it.live("keeps the contract-7 request and response consumed by Otis", () =>
    Effect.gen(function* () {
      const { home, settings, transcript } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      const service = yield* UsageService.make.pipe(
        Effect.provide(serviceLayers({ prefix: "usage-contract-seven", home, settings })),
      );
      const current = yield* service.readSummary(WINDOW);
      assert.strictEqual(current.contractVersion, USAGE_CONTRACT_VERSION);
      const summary = yield* service.readSummary({
        ...WINDOW,
        clientContractVersion: 7,
        resolution: "day",
        groupBy: "model",
        includeQuotaHistory: false,
        includeRepeatedInput: false,
      });
      assert.strictEqual(summary.contractVersion, 7);
      assert.strictEqual(isUsageSummary(summary), true);
      assert.strictEqual(
        summary.buckets.some((bucket) => bucket.provider === "claude"),
        true,
      );
      const report = yield* service.readReport({ ...WINDOW, mode: "overview", refresh: false });
      assert.strictEqual(report.mode, "overview");
      assert.strictEqual(isUsageReport(report), true);
    }).pipe(Effect.scoped),
  );

  it.live("rebuilds a stale Codex cache row and prices native worker usage", () =>
    Effect.gen(function* () {
      const { home, settings, transcript } = yield* setup;
      const configBaseDir = NodePath.join(home, "usage-state");
      const stateDir = NodePath.join(configBaseDir, "userdata");
      const dir = NodePath.join(home, "codex", "sessions");
      const rollout = NodePath.join(dir, "rollout.jsonl");
      const nativeSessionId = "codex-worker-session";
      const workerUsage = {
        input_tokens: 14_322_122,
        cached_input_tokens: 14_022_528,
        output_tokens: 49_156,
        total_tokens: 14_371_278,
      };
      const workerTranscript = [
        { type: "session_meta", payload: { id: nativeSessionId } },
        { type: "turn_context", payload: { model: "gpt-6.2-sol", turn_id: "worker-turn" } },
        {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: workerUsage,
              total_token_usage: workerUsage,
            },
          },
        },
      ]
        .map((entry) => JSON.stringify({ timestamp: "2026-08-01T10:00:00Z", ...entry }))
        .join("\n");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.mkdir(stateDir, { recursive: true });
        await NodeFSP.writeFile(rollout, workerTranscript + "\n");
        await NodeFSP.writeFile(transcript, claudeLine(1, 5));
        const stats = await NodeFSP.stat(rollout);
        const store = UsageScanStore.open(NodePath.join(stateDir, "usage-scan-cache.sqlite"));
        try {
          store.set(rollout, {
            provider: "codex",
            size: stats.size,
            mtimeMs: stats.mtimeMs,
            records: [],
            codexState: { ...initialCodexScanState(), parserRevision: 1 },
          });
        } finally {
          store.close();
        }
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "usage-worker-report",
            home,
            settings,
            configBaseDir,
            ratesDocument: {
              "gpt-6.2-sol": {
                input_cost_per_token: 2e-6,
                cache_read_input_token_cost: 1e-7,
                output_cost_per_token: 1e-5,
              },
              "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
            },
          }),
        ),
      );
      yield* service.refreshRates;
      const overview = yield* service.readReport({ ...WINDOW, mode: "overview" });
      const models = yield* service.readReport({ ...WINDOW, mode: "models" });
      const runs = yield* service.readReport({
        ...WINDOW,
        mode: "runs",
        providers: ["codex"],
        runIds: [nativeSessionId],
      });
      assert.strictEqual(overview.mode, "overview");
      assert.strictEqual(models.mode, "models");
      assert.strictEqual(runs.mode, "runs");
      const codex = models.rows.find((row) => row.model === "gpt-6.2-sol");
      assert.closeTo(codex?.costUsd ?? -1, 2.4930008, 1e-12);
      assert.strictEqual(models.rows.length, 2);
      assert.strictEqual(
        overview.totals.records,
        models.rows.reduce((n, row) => n + row.records, 0),
      );
      assert.closeTo(
        overview.totals.costUsd,
        models.rows.reduce((n, row) => n + row.costUsd, 0),
        1e-12,
      );
      assert.strictEqual(runs.runs[0]?.runId, nativeSessionId);
      assert.strictEqual(runs.runs[0]?.totals.uncachedInputTokens, 299_594);
      assert.strictEqual(runs.runs[0]?.totals.cachedInputTokens, 14_022_528);
      assert.strictEqual(runs.runs[0]?.totals.outputTokens, 49_156);
      assert.strictEqual(runs.runs[0]?.costUsd, codex?.costUsd);
    }).pipe(Effect.scoped),
  );

  it.live(
    "dual-reads prompts, admits a receipt-gated subscriber and independently falls back",
    () =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        const environment: NodeJS.ProcessEnv = {
          T3_OTIS_USAGE_ORIGIN: "http://127.0.0.1:5197",
          T3_OTIS_USAGE_MODE: "dual",
          T3_OTIS_USAGE_TOKEN: "synthetic-token",
        };
        const service = yield* UsageService.make.pipe(
          Effect.provideService(HostProcessEnvironment, environment),
          Effect.provide(serviceLayers({ prefix: "otis-prompt-subscriber", home, settings })),
        );
        const input = {
          mode: "prompts" as const,
          sinceDay: UsageDay.make("2026-08-01"),
          untilDay: UsageDay.make("2026-08-01"),
          timeZone: "UTC",
        };
        const producer = yield* service.readReport({ ...input, promptSource: "t3" }).pipe(
          Effect.provideService(UsageProjection.UsageProjection, {
            getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 1 }),
            listPromptUsageMessages: () =>
              Effect.succeed([
                {
                  messageId: "synthetic",
                  threadId: "thread",
                  createdAt: "2026-08-01T10:00:00Z",
                  text: "build build",
                  textLength: 11,
                },
              ]),
          } as never),
        );
        const analytics = {
          ...producer,
          schemaVersion: 1,
          authority: "Otis:usage-analytics",
          sourceId: "t3-local",
          countingPolicy: "unicode-runs-nfkc-v1",
          status: "available",
          window: {
            ...input,
            sinceTime: "2026-08-01T00:00:00.000Z",
            untilTime: "2026-08-02T00:00:00.000Z",
          },
          coverage: { ...producer.coverage, sourceMessages: 1 },
          freshness: {
            status: "current",
            sourceObservedAt: producer.readAt,
            ageMs: 0,
            revision: 1,
          },
        };
        vi.stubEnv("T3_OTIS_USAGE_ORIGIN", "http://127.0.0.1:5197");
        vi.stubEnv("T3_OTIS_USAGE_TOKEN", "synthetic-token");
        vi.stubEnv("T3_OTIS_USAGE_MODE", "dual");
        vi.stubGlobal("fetch", async () => Response.json(analytics));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            vi.unstubAllEnvs();
            vi.unstubAllGlobals();
          }),
        );
        let localReads = 0;
        const read = (forced = false) =>
          service.readReport({ ...input, ...(forced ? { promptSource: "t3" as const } : {}) }).pipe(
            Effect.provideService(UsageProjection.UsageProjection, {
              readPromptWordIndex: () => {
                localReads++;
                return Effect.succeed(producer);
              },
            } as never),
          );
        assert.strictEqual((yield* read()).analytics?.parity, "matched");
        assert.strictEqual(localReads, 1);
        const receipt = NodePath.join(home, "synthetic-parity.json");
        const proof = yield* encodeProof({
          schemaVersion: 1,
          reportContractVersion: 1,
          countingPolicy: "unicode-runs-nfkc-v1",
          matched: true,
          sourceDrift: false,
          windows: [{ matched: true }],
        });
        yield* Effect.promise(() => NodeFSP.writeFile(receipt, proof));
        vi.stubEnv("T3_OTIS_USAGE_MODE", "otis");
        vi.stubEnv("T3_OTIS_USAGE_PARITY_RECEIPT", receipt);
        environment.T3_OTIS_USAGE_MODE = "otis";
        environment.T3_OTIS_USAGE_PARITY_RECEIPT = receipt;
        assert.strictEqual((yield* read()).analytics?.parity, "cutover-verified");
        assert.strictEqual(localReads, 1);
        assert.isUndefined((yield* read(true)).analytics);
        assert.strictEqual(localReads, 2);
        vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
        assert.strictEqual((yield* read()).analytics?.reason, "otis-unavailable");
        assert.strictEqual(localReads, 3);
        vi.stubGlobal("fetch", async () => Response.json(analytics));
        assert.strictEqual((yield* read()).analytics?.authority, "Otis");
        yield* Effect.promise(() => NodeFSP.unlink(receipt));
        assert.strictEqual((yield* read()).analytics?.parity, "matched");
        assert.strictEqual(localReads, 4);
      }).pipe(Effect.scoped),
  );
  it.live("reads prompt projections without fetching pricing or scanning provider history", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      let ratesFetches = 0;
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "prompt-usage-service",
            home,
            settings,
            onRatesFetch: () => {
              ratesFetches++;
            },
          }),
        ),
      );
      const input = {
        mode: "prompts" as const,
        sinceDay: UsageDay.make("2026-08-01"),
        untilDay: UsageDay.make("2026-08-01"),
        timeZone: "UTC",
      };
      const missing = yield* service.readReport(input);
      assert.strictEqual(missing.coverage.status, "missing");
      let queries = 0;
      const report = yield* service.readReport(input).pipe(
        Effect.provideService(UsageProjection.UsageProjection, {
          getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 1 }),
          listPromptUsageMessages: (bounds: { sinceTime: string; untilTime: string }) => {
            queries++;
            assert.strictEqual(bounds.sinceTime, "2026-08-01T00:00:00.000Z");
            assert.strictEqual(bounds.untilTime, "2026-08-02T00:00:00.000Z");
            return Effect.succeed([
              {
                messageId: "m",
                threadId: "t",
                createdAt: "2026-08-01T10:00:00Z",
                text: "build build",
                textLength: 11,
              },
            ]);
          },
        } as never),
      );
      assert.strictEqual(queries, 1);
      assert.strictEqual(report.totals.prompts, 1);
      assert.strictEqual(report.totals.words, 2);
      assert.strictEqual(report.coverage.status, "complete");
      assert.strictEqual(ratesFetches, 0);
      let indexedReads = 0;
      const indexed = yield* service.readReport({ ...input, keyword: "build" }).pipe(
        Effect.provideService(UsageProjection.UsageProjection, {
          readPromptWordIndex: (request: UsageReportInput) => {
            indexedReads++;
            assert.strictEqual(request.keyword, "build");
            return Effect.succeed({ ...report, keyword: { word: "build", count: 2, prompts: 1 } });
          },
          listPromptUsageMessages: () =>
            Effect.die("Legacy scan should not run when the index is present"),
        } as never),
      );
      assert.strictEqual(indexedReads, 1);
      assert.strictEqual(indexed.keyword?.count, 2);
      const indexFailure = yield* service.readReport({ ...input, keyword: "build" }).pipe(
        Effect.provideService(UsageProjection.UsageProjection, {
          readPromptWordIndex: () => Effect.die("Fixture index unavailable"),
        } as never),
      );
      assert.strictEqual(indexFailure.coverage.status, "missing");
      assert.isUndefined(indexFailure.keyword);
      assert.include(indexFailure.coverage.reasons, "projection-read-failed");
      let sequence = 1;
      const changing = yield* service.readReport(input).pipe(
        Effect.provideService(UsageProjection.UsageProjection, {
          getSnapshotSequence: () => Effect.succeed({ snapshotSequence: sequence++ }),
          listPromptUsageMessages: () => Effect.succeed([]),
        } as never),
      );
      assert.strictEqual(changing.coverage.status, "partial");
      assert.include(changing.coverage.reasons, "projection-changed");
    }).pipe(Effect.scoped),
  );
  it.live("uses cached disk rates for the first summary", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      const configBaseDir = NodePath.join(home, "usage-service-cached-rates-state");
      const stateDir = NodePath.join(configBaseDir, "userdata");
      yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true }));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(stateDir, "usage-model-rates.json"),
          '{"fetchedAtMs":1700000000000,"document":{"claude-fable-5":{"input_cost_per_token":0.00001,"output_cost_per_token":0.00005}}}',
        ),
      );
      let ratesFetches = 0;
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "usage-service-cached-rates-test",
            home,
            settings,
            configBaseDir,
            neverRates: true,
            onRatesFetch: () => {
              ratesFetches += 1;
            },
          }),
        ),
      );

      const summary = yield* service.readSummary(WINDOW);
      assert.strictEqual(summary.pricing.status, "cached");
      assert.strictEqual(summary.pricing.knownModels, 1);
      assert.closeTo(summary.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);
      assert.strictEqual(summary.buckets[0]?.unpricedRecords, 0);
      assert.strictEqual(ratesFetches, 1);
    }).pipe(Effect.scoped),
  );

  it.live("does not let a stalled rates request consume the usage read budget", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      let ratesFetches = 0;
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "usage-service-stalled-rates-test",
            home,
            settings,
            neverRates: true,
            onRatesFetch: () => {
              ratesFetches += 1;
            },
          }),
        ),
      );

      const result = yield* service.readSummary(WINDOW).pipe(Effect.timeoutOption(2_000));
      assert.isTrue(result._tag === "Some", "usage read should finish while rates are stalled");
      if (result._tag === "Some") {
        assert.strictEqual(result.value.buckets[0]?.unpricedRecords, 1);
        assert.strictEqual(result.value.pricing.knownModels, 0);
      }
      assert.strictEqual(ratesFetches, 1);
    }).pipe(Effect.scoped),
  );

  it.live("counts a migrated rollout once across shared and isolated homes", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      yield* Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const sharedFile = NodePath.join(
          home,
          "codex",
          "sessions",
          "2026",
          "08",
          "rollout-2026-08-01T10-00-00-019e487f-1234-7abc-8def-0123456789ab.jsonl",
        );
        const isolatedFile = NodePath.join(
          serverConfig.baseDir,
          "codex-home",
          "codex",
          "sessions",
          "2026",
          "08",
          "rollout-2026-08-01T10-00-00-019e487f-1234-7abc-8def-0123456789ab.jsonl",
        );
        const contents = codexTranscript("019e487f-1234-7abc-8def-0123456789ab", 10);
        yield* Effect.promise(() =>
          NodeFSP.mkdir(NodePath.dirname(sharedFile), { recursive: true }),
        );
        yield* Effect.promise(() =>
          NodeFSP.mkdir(NodePath.dirname(isolatedFile), { recursive: true }),
        );
        yield* Effect.promise(() => NodeFSP.writeFile(sharedFile, contents));
        yield* Effect.promise(() => NodeFSP.writeFile(isolatedFile, contents));

        const service = yield* UsageService.make;
        const summary = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(summary), 10);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          serviceLayers({ prefix: "usage-service-codex-isolation-test", home, settings }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.live("labels beneficiaries independently of accounts and counts an exported copy once", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      yield* Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const rollout = (root: string, id: string) =>
          NodePath.join(root, "sessions", "2026", "08", `rollout-2026-08-01T10-00-00-${id}.jsonl`);
        const shared = "019e487f-1234-7abc-8def-0123456789ab";
        const remote = "019e487f-1234-7abc-8def-0123456789ac";
        const local = "019e487f-1234-7abc-8def-0123456789ad";
        const imported = NodePath.join(home, "imports", "elora-christine-codex");
        const files = [
          [rollout(NodePath.join(home, "codex"), shared), codexTranscript(shared, 10)],
          [rollout(NodePath.join(home, "codex"), local), codexTranscript(local, 5)],
          [rollout(imported, shared), projectText("codex", codexTranscript(shared, 10))],
          [rollout(imported, remote), projectText("codex", codexTranscript(remote, 20))],
        ] as const;
        for (const [file, contents] of files) {
          yield* Effect.promise(() => NodeFSP.mkdir(NodePath.dirname(file), { recursive: true }));
          yield* Effect.promise(() => NodeFSP.writeFile(file, contents));
        }
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(serverConfig.stateDir, "usage-imports.json"),
            JSON.stringify({
              version: 1,
              defaultAccount: "jared",
              sources: [{ provider: "codex", path: imported, account: "christine" }],
            }),
          ),
        );

        const beneficiaryFile = NodePath.join(serverConfig.stateDir, "usage-beneficiaries.json");
        const attribution = {
          version: 1,
          sources: [],
          sessions: [{ provider: "codex", sessionId: remote, beneficiary: "Jared" }],
        };
        yield* Effect.promise(() =>
          NodeFSP.writeFile(beneficiaryFile, JSON.stringify(attribution)),
        );

        const service = yield* UsageService.make;
        const summary = yield* service.readSummary({ ...WINDOW, groupBy: "session" });
        // The copied rollout counts once, under whichever folder held it first.
        assert.strictEqual(totalOutputTokens(summary), 35);
        const byAccount = new Map<string | undefined, number>();
        for (const bucket of summary.buckets) {
          byAccount.set(
            bucket.account,
            (byAccount.get(bucket.account) ?? 0) + bucket.totals.outputTokens,
          );
        }
        assert.deepStrictEqual([...byAccount.keys()].toSorted(), ["christine", "jared"]);
        assert.isAtLeast(byAccount.get("christine") ?? 0, 20);
        assert.isAtLeast(byAccount.get("jared") ?? 0, 5);
        const remoteBucket = summary.buckets.find((bucket) => bucket.sessionId === remote);
        assert.strictEqual(remoteBucket?.account, "christine");
        assert.strictEqual(remoteBucket?.beneficiary, "Jared");
        assert.strictEqual(
          summary.buckets.find((bucket) => bucket.sessionId === local)?.beneficiary,
          "unattributed",
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            beneficiaryFile,
            JSON.stringify({
              ...attribution,
              defaultLocalBeneficiary: "Jared",
              sources: [
                {
                  provider: "codex",
                  path: NodePath.join(imported, "sessions"),
                  beneficiary: "Christine",
                },
              ],
            }),
          ),
        );
        const refreshed = yield* service.readSummary({ ...WINDOW, groupBy: "session" });
        assert.strictEqual(
          refreshed.buckets.find((bucket) => bucket.sessionId === local)?.beneficiary,
          "Jared",
        );
        assert.strictEqual(totalOutputTokens(refreshed), 35);
      }).pipe(
        Effect.scoped,
        Effect.provide(serviceLayers({ prefix: "usage-service-accounts-test", home, settings })),
      );
    }).pipe(Effect.scoped),
  );

  it.live("returns an idempotent native session and turn attribution", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const sessions = NodePath.join(home, "codex", "sessions", "2026", "08");
      yield* Effect.promise(() => NodeFSP.mkdir(sessions, { recursive: true }));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(
            sessions,
            "rollout-2026-08-01T10-00-00-019e487f-1234-7abc-8def-000000000001.jsonl",
          ),
          codexTranscript("parent-session", 30, "parent-turn"),
        ),
      );
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(
            sessions,
            "rollout-2026-08-01T10-01-00-019e487f-1234-7abc-8def-000000000002.jsonl",
          ),
          codexTranscript("child-session", 20, "child-turn"),
        ),
      );

      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "usage-service-attribution-test",
            home,
            settings,
            ratesDocument: {
              "gpt-5.6-sol": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
            },
          }),
        ),
      );
      const input: UsageSummaryInput = {
        ...WINDOW,
        providers: ["codex"],
        sessionIds: ["child-session"],
        turnIds: ["child-turn"],
        groupBy: "turn",
      };
      yield* service.refreshRates;
      const first = yield* service.readSummary(input);
      const replay = yield* service.readSummary(input);

      assert.deepStrictEqual(replay.buckets, first.buckets);
      assert.lengthOf(first.buckets, 1);
      assert.deepInclude(first.buckets[0], {
        day: UsageDay.make("2026-08-01"),
        provider: "codex",
        model: "gpt-5.6-sol",
        sessionId: "child-session",
        turnId: "child-turn",
        serviceTier: "unknown",
        serviceTierSource: "unknown",
        totals: {
          uncachedInputTokens: 10,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 20,
          reasoningTokens: 0,
        },
        cacheSavingsUsd: 0,
        costSource: "modelPriced",
        records: 1,
        unpricedRecords: 0,
        sessions: 1,
      });
      assert.closeTo(first.buckets[0]?.costUsd ?? -1, 0.00005, 1e-12);
      assert.strictEqual(
        first.sources.every((source) => source.fingerprint.provider === "codex"),
        true,
      );
      assert.match(first.pricing.revision ?? "", /^[a-f0-9]{64}$/);
    }).pipe(Effect.scoped),
  );

  it.live("filters a runs report by exact provider-native session ID", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          transcript,
          `${claudeLine(1, 5, "claude-fable-5", "selected-run")}${claudeLine(2, 7, "claude-fable-5", "other-run")}${claudeLine(3, 9, "claude-fable-5", "missing-run")}`,
        ),
      );
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "usage-service-runs-filter-test",
            home,
            settings,
            ratesDocument: {
              "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
            },
          }),
        ),
      );
      const input: UsageReportInput = {
        mode: "runs",
        sinceDay: UsageDay.make("2026-08-01"),
        untilDay: UsageDay.make("2026-08-01"),
        timeZone: "UTC",
        providers: ["claude"],
        runIds: ["selected-run"],
      };

      const report = yield* service.readReport(input);
      assert.strictEqual(report.mode, "runs");
      if (report.mode !== "runs") return;
      assert.deepStrictEqual(
        report.runs.map((run) => run.runId),
        ["selected-run"],
      );
      assert.strictEqual(report.runs[0]?.totals.outputTokens, 5);
      assert.strictEqual(report.runCoverage.status, "filtered");
      assert.strictEqual(report.threadMappingStatus, "notRequested");
      assert.strictEqual(report.runs[0]?.threadMapping, "unavailable");

      const allRuns = { ...input, runIds: undefined };
      const mapped = yield* service.readReport(allRuns).pipe(
        Effect.provideService(UsageProjection.UsageProjection, {
          findThreadMappingsByProviderSessionIds: (ids: readonly string[]) => {
            assert.deepStrictEqual([...ids].sort(), ["missing-run", "other-run", "selected-run"]);
            return Effect.succeed([
              {
                providerName: "claudeAgent",
                providerSessionId: "selected-run",
                threadId: "thread-selected",
                threadCount: 1,
              },
              {
                providerName: "claudeAgent",
                providerSessionId: "other-run",
                threadId: "thread-one",
                threadCount: 2,
              },
            ]);
          },
        } as never),
      );
      assert.strictEqual(mapped.mode, "runs");
      if (mapped.mode !== "runs") return;
      assert.strictEqual(mapped.threadMappingStatus, "complete");
      const byId = new Map(mapped.runs.map((run) => [run.runId, run]));
      assert.deepInclude(byId.get("selected-run"), {
        threadId: "thread-selected",
        threadMapping: "matched",
      });
      assert.deepInclude(byId.get("other-run"), { threadId: null, threadMapping: "ambiguous" });
      assert.deepInclude(byId.get("missing-run"), { threadId: null, threadMapping: "missing" });
      assert.deepStrictEqual(mapped.dailyRuns.map((run) => run.threadMapping).sort(), [
        "ambiguous",
        "matched",
        "missing",
      ]);

      const failed = yield* service.readReport(allRuns).pipe(
        Effect.provideService(UsageProjection.UsageProjection, {
          findThreadMappingsByProviderSessionIds: () => Effect.die("fixture lookup failure"),
        } as never),
      );
      assert.strictEqual(failed.mode, "runs");
      if (failed.mode !== "runs") return;
      assert.strictEqual(failed.threadMappingStatus, "partial");
      assert.strictEqual(
        failed.runs.every((run) => run.threadMapping === "unavailable" && run.threadId === null),
        true,
      );
    }).pipe(Effect.scoped),
  );

  it.live("projects repeated Codex input separately from the full session total", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const codexHome = NodePath.join(home, "codex");
      const skillPath = NodePath.join(codexHome, "skills", "unslop", "SKILL.md");
      const unusedSkillPath = NodePath.join(codexHome, "skills", "never-used", "SKILL.md");
      const sessions = NodePath.join(codexHome, "sessions", "2026", "08");
      const skillText = "# Unslop\nUse plain language.\n";
      yield* Effect.promise(() => NodeFSP.mkdir(NodePath.dirname(skillPath), { recursive: true }));
      yield* Effect.promise(() =>
        NodeFSP.mkdir(NodePath.dirname(unusedSkillPath), { recursive: true }),
      );
      yield* Effect.promise(() => NodeFSP.mkdir(sessions, { recursive: true }));
      yield* Effect.promise(() => NodeFSP.writeFile(skillPath, skillText));
      yield* Effect.promise(() => NodeFSP.writeFile(unusedSkillPath, "# Never used\n"));
      const transcript = [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-08-01T10:00:00Z",
          payload: { type: "session_meta", id: "repeated-session", cwd: "C:/project" },
        }),
        JSON.stringify({
          type: "turn_context",
          timestamp: "2026-08-01T10:00:01Z",
          payload: { type: "turn_context", model: "gpt-5.6-sol", turn_id: "repeated-turn" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-08-01T10:00:02Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 40,
                cache_write_input_tokens: 10,
                output_tokens: 2,
                reasoning_output_tokens: 0,
              },
            },
          },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-08-01T10:00:03Z",
          payload: {
            type: "function_call_output",
            id: "skill-read-1",
            costUSD: 0.25,
            output: skillText,
          },
        }),
      ].join("\n");
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(sessions, "rollout-2026-08-01T10-00-00-repeated-session.jsonl"),
          transcript,
        ),
      );

      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "usage-service-repeated-input-test",
            home,
            settings,
            ratesDocument: {
              "gpt-5.6-sol": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
            },
          }),
        ),
      );
      yield* service.refreshRates;
      const ordinary = yield* service.readSummary({
        ...WINDOW,
        providers: ["codex"],
        groupBy: "turn",
      } as UsageSummaryInput);
      const summary = yield* service.readSummary({
        ...WINDOW,
        providers: ["codex"],
        groupBy: "turn",
        includeRepeatedInput: true,
      } as UsageSummaryInput);
      assert.deepStrictEqual(summary.buckets, ordinary.buckets);
      assert.deepStrictEqual(summary.sources, ordinary.sources);
      assert.deepStrictEqual(summary.pricing, ordinary.pricing);
      assert.deepInclude(summary.buckets[0], {
        totals: {
          uncachedInputTokens: 50,
          cachedInputTokens: 40,
          cacheCreationTokens: 10,
          outputTokens: 2,
          reasoningTokens: 0,
        },
      });
      const repeated = summary.repeatedInput;
      assert.ok(repeated);
      assert.lengthOf(repeated.items, 1);
      assert.lengthOf(repeated.catalog ?? [], 2);
      assert.deepInclude(repeated.catalog?.[0], {
        displayName: "unslop",
        observed: true,
        confidence: "confirmedPayload",
      });
      assert.isString(repeated.catalog?.[0]?.firstObservedAt);
      assert.isString(repeated.catalog?.[0]?.lastObservedAt);
      assert.deepInclude(
        repeated.catalog?.find((item) => item.displayName === "never-used"),
        {
          observed: false,
          firstObservedAt: null,
          lastObservedAt: null,
          confidence: null,
          occurrences: 0,
          estimatedApiCostUsd: null,
        },
      );
      assert.strictEqual(repeated.items[0]?.sourceKind, "skill");
      assert.strictEqual(repeated.items[0]?.displayName, "unslop");
      assert.strictEqual(repeated.items[0]?.occurrences, 1);
      assert.strictEqual(repeated.items[0]?.fullSessionInputTokens.exact, 50);
      assert.strictEqual(repeated.items[0]?.fullSessionInputTokens.cached, 40);
      assert.strictEqual(repeated.items[0]?.fullSessionInputTokens.cacheWrite, 10);
      assert.isAtLeast(
        (repeated.items[0]?.directTokens.exact ?? 0) +
          (repeated.items[0]?.directTokens.estimated ?? 0),
        0,
      );
      assert.isNotNull(repeated.items[0]?.modelCosts[0]?.estimatedApiCostUsd);
      assert.strictEqual(repeated.items[0]?.modelCosts[0]?.estimatedApiCostUsd, 0.25);
      assert.strictEqual(repeated.items[0]?.modelCosts[0]?.priceStatus, "providerReported");

      // Quota history is the reset-monitor projection, not ordinary Usage.
      // An opt-in repeated-input flag must not route data through that path.
      const historyOnly = yield* service.readSummary({
        ...WINDOW,
        providers: ["codex"],
        includeRepeatedInput: true,
        quotaHistoryOnly: true,
      } as UsageSummaryInput);
      assert.isUndefined(
        (historyOnly as UsageSummary & { readonly repeatedInput?: unknown }).repeatedInput,
      );
      const quotaProjection = yield* service.readSummary({
        ...WINDOW,
        providers: ["codex"],
        includeRepeatedInput: true,
        quotaIntervals: [],
      } as UsageSummaryInput);
      assert.isUndefined(
        (quotaProjection as UsageSummary & { readonly repeatedInput?: unknown }).repeatedInput,
      );
    }).pipe(Effect.scoped),
  );

  it.live("reprices unchanged transcripts when custom prices are added, edited, or removed", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5, "example-model")));

      yield* Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const service = yield* UsageService.make;

        const original = yield* service.readSummary(WINDOW);
        assert.strictEqual(original.buckets[0]?.costUsd, 0);
        assert.strictEqual(original.buckets[0]?.unpricedRecords, 1);

        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
          },
        });
        const overridden = yield* service.readSummary(WINDOW);
        assert.closeTo(overridden.buckets[0]?.costUsd ?? -1, 0.00006, 1e-12);
        assert.strictEqual(overridden.buckets[0]?.costSource, "modelPriced");
        assert.strictEqual(overridden.buckets[0]?.unpricedRecords, 0);
        assert.deepStrictEqual(overridden.buckets[0]?.totals, original.buckets[0]?.totals);

        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 16 },
          },
        });
        const edited = yield* service.readSummary(WINDOW);
        assert.closeTo(edited.buckets[0]?.costUsd ?? -1, 0.00012, 1e-12);

        yield* settingsService.updateSettings({ usagePriceOverrides: { "example-model": null } });
        const restored = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(restored.buckets, original.buckets);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          serviceLayers({ prefix: "usage-service-price-overrides-test", home, settings }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.live("counts appended usage on a rescan of a grown transcript", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));

      const service = yield* UsageService.make.pipe(
        Effect.provide(serviceLayers({ prefix: "usage-service-grow-test", home, settings })),
      );

      yield* service.refreshRates;
      const first = yield* service.readSummary(WINDOW);
      assert.strictEqual(totalOutputTokens(first), 5);

      yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 7)));
      const second = yield* service.readSummary(WINDOW);
      assert.strictEqual(totalOutputTokens(second), 12);
    }).pipe(Effect.scoped),
  );

  it.live("reuses an unchanged transcript's priced index without decoding it", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(transcript, claudeLine(1, 5) + claudeLine(2, 7)),
      );

      const service = yield* UsageService.make.pipe(
        Effect.provide(serviceLayers({ prefix: "usage-service-index-test", home, settings })),
      );

      yield* service.refreshRates;
      const first = yield* service.readSummary(WINDOW);
      const loads = vi.spyOn(UsageScanStore.prototype, "load");
      try {
        const second = yield* service.readSummary({ ...WINDOW, groupBy: "session" });
        assert.strictEqual(totalOutputTokens(second), totalOutputTokens(first));
        assert.strictEqual(loads.mock.calls.length, 0);

        yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(3, 11)));
        const grown = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(grown), 23);
      } finally {
        loads.mockRestore();
      }
    }).pipe(Effect.scoped),
  );

  it.live("does not share an in-flight scan after custom prices change", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5, "example-model")));

      yield* Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const fileSystem = yield* FileSystem.FileSystem;
        const firstScanStarted = yield* Deferred.make<void>();
        const secondScanStarted = yield* Deferred.make<void>();
        const releaseRates = yield* Deferred.make<void>();
        let homeProbes = 0;
        const service = yield* UsageService.make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            exists: (path) =>
              fileSystem.exists(path).pipe(
                Effect.tap(() => {
                  if (path !== NodePath.join(home, "claude", ".claude", "projects"))
                    return Effect.void;
                  homeProbes += 1;
                  return Deferred.succeed(
                    homeProbes === 1 ? firstScanStarted : secondScanStarted,
                    undefined,
                  );
                }),
              ),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Deferred.await(releaseRates).pipe(
                Effect.as(HttpClientResponse.fromWeb(request, Response.json({}))),
              ),
            ),
          ),
        );

        const first = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Deferred.await(firstScanStarted);
        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
          },
        });
        const second = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Deferred.await(secondScanStarted);
        yield* Deferred.succeed(releaseRates, undefined);

        const original = yield* Fiber.join(first);
        const updated = yield* Fiber.join(second);
        assert.strictEqual(original.buckets[0]?.costUsd, 0);
        assert.closeTo(updated.buckets[0]?.costUsd ?? -1, 0.00006, 1e-12);
      }).pipe(
        Effect.scoped,
        Effect.provide(serviceLayers({ prefix: "usage-service-price-race-test", home, settings })),
      );
    }).pipe(Effect.scoped),
  );

  it.live("shares pricing across concurrent reads and sees later transcript usage", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));

      let ratesFetches = 0;
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "usage-service-flight-test",
            home,
            settings,
            ratesDocument: {
              "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
            },
            onRatesFetch: () => {
              ratesFetches += 1;
            },
          }),
        ),
      );

      yield* service.refreshRates;
      const [first, second] = yield* Effect.all(
        [service.readSummary(WINDOW), service.readSummary(WINDOW)],
        { concurrency: 2 },
      );
      assert.deepStrictEqual(first.buckets, second.buckets);
      assert.strictEqual(ratesFetches, 1);

      assert.strictEqual(totalOutputTokens(first), 5);
      yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 7)));
      const later = yield* service.readSummary({ ...WINDOW, refresh: true });
      assert.strictEqual(totalOutputTokens(later), 12);
      assert.strictEqual(ratesFetches, 1);
    }).pipe(Effect.scoped),
  );

  it.live("refetches a rate table inside its TTL only when the client asks", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));

      let ratesFetches = 0;
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "usage-service-rates-refresh-test",
            home,
            settings,
            ratesDocument: {
              "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
            },
            onRatesFetch: () => {
              ratesFetches += 1;
            },
          }),
        ),
      );

      yield* service.refreshRates;
      const first = yield* service.readSummary(WINDOW);
      assert.strictEqual(ratesFetches, 1);
      assert.strictEqual(first.pricing.status, "fresh");

      // Inside the daily TTL a plain rescan keeps the cached table.
      yield* TestClock.adjust(Duration.minutes(2));
      yield* service.readSummary(WINDOW);
      assert.strictEqual(ratesFetches, 1);

      // An explicit refresh fetches again so a newly listed model gets priced.
      // A burst of refreshes shares that one fetch.
      const [refreshed] = yield* Effect.all([service.refreshRates, service.refreshRates], {
        concurrency: 2,
      });
      assert.strictEqual(ratesFetches, 2);
      assert.strictEqual(refreshed.status, "fresh");
      assert.strictEqual(refreshed.knownModels, 1);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.live("does not orphan an in-flight scan when its first caller is interrupted", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({ prefix: "usage-service-interruption-test", home, settings }),
        ),
      );

      let orphanedAt: number | undefined;
      // oxlint-disable-next-line t3code/no-polling-loop-in-tests -- Fixed-count scheduler interruption matrix; each iteration exercises a different interruption point.
      for (let interruptAt = 1; interruptAt <= 31; interruptAt += 1) {
        const tasks: Array<() => void> = [];
        const dispatcher: Scheduler.SchedulerDispatcher = {
          scheduleTask: (task) => tasks.push(task),
          flush: () => {
            let task: (() => void) | undefined;
            while ((task = tasks.shift()) !== undefined) task();
          },
        };

        let requestFiber: Fiber.Fiber<unknown, unknown> | undefined;
        let requestChecks = 0;
        const scheduler: Scheduler.Scheduler = {
          executionMode: "async",
          makeDispatcher: () => dispatcher,
          shouldYield: (fiber) => {
            if (fiber !== requestFiber) return false;
            requestChecks += 1;
            if (requestChecks !== interruptAt) return false;
            fiber.interruptUnsafe();
            return true;
          },
        };

        // Each candidate needs a distinct key because the broken case leaves
        // its entry in the service's private in-flight map. The invalid window
        // keeps the real scan synchronous once its detached fiber starts.
        const input: UsageSummaryInput = {
          ...WINDOW,
          sinceDay: UsageDay.make("2026-09-01"),
          untilDay: UsageDay.make(`2026-08-${String(interruptAt).padStart(2, "0")}`),
        };
        const first = yield* service
          .readSummary(input)
          .pipe(
            Effect.exit,
            Effect.provideService(Scheduler.Scheduler, scheduler),
            Effect.forkChild,
          );
        requestFiber = first;
        yield* Effect.yieldNow;
        dispatcher.flush();

        const second = yield* service.readSummary(input).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => "success" as const,
          }),
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        dispatcher.flush();
        const secondExit = second.pollUnsafe();
        if (secondExit === undefined) {
          second.interruptUnsafe();
          orphanedAt = interruptAt;
          break;
        }
        if (Exit.isFailure(secondExit)) {
          assert.fail("the matching request fiber was interrupted");
        }
        assert.strictEqual(secondExit.value, "invalidWindow");
      }

      assert.isUndefined(
        orphanedAt,
        `interruption left the next matching request pending at scheduler check ${orphanedAt}`,
      );
    }).pipe(Effect.scoped),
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
