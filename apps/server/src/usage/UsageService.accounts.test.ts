import * as HostProcess from "@t3tools/shared/HostProcess";
import { ProviderDriverKind, UsageDay, type UsageSummaryInput } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

// @effect-diagnostics nodeBuiltinImport:off - seed real transcripts and a legacy scan store.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
import * as UsageService from "./UsageService.ts";
import { UsageScanStore } from "./usageScanStore.ts";
import { initialCodexScanState } from "./usageTranscripts.ts";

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
          enabled: true,
          usageAccess: "allowed" as const,
          config: { homePath: NodePath.join(home, "claude") },
        },
        codex: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          usageAccess: "allowed" as const,
          config: { homePath: NodePath.join(home, "codex") },
        },
      },
    },
  };
});

const serviceLayers = (input: {
  readonly home: string;
  readonly configBaseDir: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly ratesDocument: unknown;
}) =>
  ServerConfig.layerTest(process.cwd(), input.configBaseDir).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, input.home)),
    Layer.provideMerge(Layer.succeed(HostProcess.Hostname, "test-host")),
    Layer.provideMerge(
      Layer.succeed(HostProcess.Environment, { GROK_HOME: NodePath.join(input.home, "grok") }),
    ),
    Layer.provideMerge(Layer.mock(AntigravityUsage.AntigravityUsage)({})),
    Layer.provideMerge(Layer.mock(CursorUsageAccounts.CursorUsageAccounts)({})),
    Layer.provideMerge(
      Layer.succeed(MuseUsageHome.MuseUsageHome, { resolve: () => Effect.succeedNone }),
    ),
    Layer.provideMerge(ServerSettings.layerTest(input.settings)),
    Layer.provideMerge(
      Layer.succeed(CodexUsageHistory.CodexUsageHistory, {
        resolve: () => Effect.succeed(new Map()),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() =>
            HttpClientResponse.fromWeb(request, Response.json(input.ratesDocument)),
          ),
        ),
      ),
    ),
  );

it.live(
  "attributes imported transcripts and native worker receipts after rebuilding a stale scan row",
  () =>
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
        const imported = NodePath.join(home, "elora", "claude");
        const receipts = NodePath.join(home, "otis-receipts");
        await NodeFSP.mkdir(imported, { recursive: true });
        await NodeFSP.mkdir(receipts, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(imported, "session.jsonl"),
          claudeLine(2, 8, "claude-fable-5", "elora-session"),
        );
        await NodeFSP.writeFile(
          NodePath.join(receipts, "12345678-1234-1234-1234-123456789abc.json"),
          JSON.stringify({
            provider: "codex-cli",
            account: "christine",
            threadId: nativeSessionId,
          }),
        );
        await NodeFSP.writeFile(
          NodePath.join(stateDir, "usage-imports.json"),
          JSON.stringify({
            version: 1,
            otisReceiptDirectory: receipts,
            sources: [
              { provider: "claude", path: imported, account: "christine", machine: "elora" },
            ],
          }),
        );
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
      const prepare = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare");
      yield* Effect.addFinalizer(() => Effect.sync(() => prepare.mockRestore()));
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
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
      yield* service.refreshHistory();
      assert.isFalse(
        prepare.mock.calls.some(([sql]) => sql.includes("FROM store_meta")),
        "a slow scan-cache query would block the server thread",
      );
      const overview = yield* service.readReport({ ...WINDOW, mode: "overview" });
      const models = yield* service.readReport({ ...WINDOW, mode: "models" });
      const allRuns = yield* service.readReport({ ...WINDOW, mode: "runs" });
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
      assert.strictEqual(models.rows.length, 3);
      assert.deepStrictEqual(
        models.rows
          .filter((row) => row.provider === "claude")
          .map(({ account, machine }) => [account, machine]),
        [
          ["christine", "elora"],
          ["jared", "test-host"],
        ],
      );
      const filtered = yield* service.readReport({
        ...WINDOW,
        mode: "providers",
        accounts: ["jared"],
      });
      assert.strictEqual(filtered.mode, "providers");
      assert.deepStrictEqual(
        filtered.rows.map(({ account, provider }) => [account, provider]),
        [["jared", "claude"]],
      );
      assert.deepStrictEqual(
        overview.accountTotals.map(({ account, records }) => [account, records]),
        [
          ["christine", 2],
          ["jared", 1],
        ],
      );
      assert.deepStrictEqual(
        allRuns.runs.map(({ runId, account, machine }) => [runId, account, machine]).sort(),
        [
          ["codex-worker-session", "christine", "test-host"],
          ["elora-session", "christine", "elora"],
          ["session-1", "jared", "test-host"],
        ],
      );
      assert.deepStrictEqual(
        allRuns.dailyRuns.map(({ runId, account }) => [runId, account]).sort(),
        [
          ["codex-worker-session", "christine"],
          ["elora-session", "christine"],
          ["session-1", "jared"],
        ],
      );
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
