// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure usage summary builder.
import * as NodeCrypto from "node:crypto";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { AntigravityDatabaseReader } from "../provider/Drivers/antigravityUsageReader.ts";
import { makeProviderUsageReader } from "./usageProviderReaders.ts";
import { BUILT_IN_USAGE_DRIVERS } from "../provider/builtInDrivers.ts";
import * as ProviderScanCache from "./usageProviderScanCache.ts";
// Read provider transcripts so usage includes work performed outside T3.

import {
  USAGE_CONTRACT_VERSION,
  CodexSettings,
  ClaudeSettings,
  type WeeklyPlanReadings,
  UsageProviderKind,
  type UsageRepeatedInputCoverageGap,
  type UsageRepeatedInputCatalogItem,
  type UsageRepeatedInputSummary,
  type UsageRepeatedInputBreakdown,
  type UsageRepeatedInputItem,
  type UsageRepeatedInputModelCost,
  UsageDay,
  type UsageQuotaCost,
  type ServerSettings as ServerSettingsValue,
  resolveProviderInstanceEnabled,
  type UsagePricing,
  type UsageReport,
  type UsageReportInput,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Scope from "effect/Scope";
import { HttpClient, HttpClientResponse } from "effect/http";

import { ServerConfig } from "../config.ts";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
import * as UsageProjection from "./UsageProjection.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import {
  codexIsolatedHomePath,
  resolveCodexHomeLayout,
} from "../provider/Drivers/CodexHomeLayout.ts";
import {
  canonicalModelFilter,
  makeDayFormatter,
  resolveModelAliases,
  usageTimestampFilter,
  UsageAggregator,
  makeUsageOwnership,
  usageAccountForEnvironment,
  type UsageDir,
  type UsageOwnership,
  type UsageOwnershipRecord,
} from "./usageAggregation.ts";
import {
  createOverrideRateTable,
  isUnlistedModel,
  parseRateTable,
  type RateTable,
} from "./usagePricing.ts";
import { mergeUsageReads, projectUsageRead, usageReadBatchKey } from "./usageReadBatch.ts";
import { UsageSummaryCache, usageSummaryCacheKey } from "./usageSummaryCache.ts";
import { makeUsageReportCalculation, projectUsageReport } from "./usageReport.ts";
import {
  PromptUsageAccumulator,
  promptUsageTimeBounds,
  validatePromptUsageInput,
} from "./usagePromptReport.ts";
import {
  readOtisPromptReport,
  selectPromptReport,
  usableOtisReport,
} from "./otisPromptSubscriber.ts";
import {
  promptCutoverEnabled,
  requestLocalPromptIndex,
  setPromptIndexCutover,
} from "./promptSubscriberState.ts";
import {
  hashCacheDiscriminator,
  resolveClaudeDesktopLocalAgentDir,
  DESKTOP_HOST_SCOPE_ENV,
  readPhysicalSourceId,
  readDirectoryVolumeId,
  readRepeatedInputRecords,
  readTranscriptCursorGuard,
  transcriptAppendIsSafe,
  selectTranscriptFilesForScan,
  transcriptCursorIsLineBoundary,
  type TranscriptFile,
} from "./usageTranscriptReader.ts";
import {
  aggregateRepeatedInputObservations,
  createPythonTiktokenTokenizer,
  discoverCodexRepeatedInputSources,
  initialRepeatedInputParserState,
  REPEATED_INPUT_CACHE_VERSION,
  type RepeatedInputAggregateResult,
  type RepeatedInputCatalog,
  type RepeatedInputObservation,
  type RepeatedInputParserState,
  type RepeatedInputTokenAttribution,
} from "./usageRepeatedInput.ts";
import {
  decodeScanCacheEntries,
  decodeScanCoverage,
  dedupeWithinFile,
  planTranscriptScan,
  type CachedFile,
  type CachedFileMeta,
} from "./usageScanCache.ts";
import { UsageScanClient } from "./usageScanClient.ts";
import type { HistoryFile } from "./usageScanHistory.ts";
import {
  buildTranscriptUsageIndex,
  DedupeKeyRegistry,
  type TranscriptUsageIndex,
} from "./usageRecordIndex.ts";
import {
  ANTIGRAVITY_QUOTA_HISTORY_FILE,
  CLAUDE_QUOTA_HISTORY_FILE,
  claudeQuotaHistories,
  decodeClaudeQuotaHistory,
  emptyClaudeQuotaHistory,
} from "./claudeQuotaHistory.ts";
import type { UsageRecord } from "./usageTranscripts.ts";
import { CODEX_CREDIT_HISTORY_FILE } from "./CodexCreditSampler.ts";
import {
  applyCodexServiceTier,
  CODEX_FAST_WINDOWS,
  CODEX_TIER_JOURNAL,
  parseCodexFastWindows,
  parseCodexTierJournal,
} from "./codexServiceTier.ts";
import {
  QuotaCostAccumulator,
  cachedQuotaFile,
  quotaHistoryPath,
  readQuotaHistory,
  validQuotaIntervals,
} from "./usageQuotaHistory.ts";
import {
  quotaCostLedgerKey,
  readQuotaCostLedger,
  upsertQuotaCostLedger,
  writeQuotaCostLedger,
  type QuotaCostLedgerRow,
} from "./usageQuotaCostLedger.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/** Rates move rarely; a day-old table keeps the page working offline. */
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;
/** An explicit refresh ignores the TTL, but not a table fetched this recently. */
const RATES_REFRESH_FLOOR_MS = 60 * 1000;
const SUMMARY_CACHE_TTL_MS = 60 * 1000;
/** Store flag written once the pre-SQLite JSON scan cache has been imported. */
const LEGACY_SCAN_CACHE_IMPORT_FLAG = "legacyJsonImportedAt";
/** Records per import transaction; small enough that each write is brief. */
const LEGACY_SCAN_CACHE_IMPORT_BATCH_ROWS = 5_000;
const MAX_SUMMARY_CACHE_ENTRIES = 16;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Keeps a first-time usage read responsive even with very large transcripts. */
const MAX_COLD_SCAN_BYTES_PER_SOURCE = 128 * 1024 * 1024;

/** One complete-line JSONL chunk persisted before the next bounded request resumes it. */
const MAX_TRANSCRIPT_READ_BYTES_PER_FILE = 32 * 1024 * 1024;

/** Leaves enough room in a bounded RPC to scan selected files and serialize its response. */
const MAX_TRANSCRIPT_INVENTORY_DURATION_MS = 2_000;

/** Keep a margin for WebSocket serialization before the consumer's 15-second deadline. */
const MAX_USAGE_READ_DURATION_MS = 12_000;

/** Returned by a read pass that must restart; see `readSummaryUnlocked`. */
const RESTART_READ = Symbol("UsageService.restartRead");
/** The last attempt aggregates record by record and cannot restart. */
const MAX_INDEXED_READ_ATTEMPTS = 3;
const encodeBatchKey = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** Everything a transcript index's prices depend on. */
const transcriptIndexRevisionOf = (
  ratesRevision: string | null,
  knownModels: number,
  priceOverrides: unknown,
  tierJournal: string,
  fastWindows: string,
): string =>
  JSON.stringify([ratesRevision, knownModels, priceOverrides ?? null, tierJournal, fastWindows]);

/** Files changed in this span are checked between complete directory audits. */
const RECENT_TRANSCRIPT_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Full audits catch deleted history without putting a tree walk on every request. */
const FULL_SCAN_INTERVAL_MS = 15 * 60 * 1000;

/** Matches the client query TTL while deduplicating requests across clients. */

function includeRepeatedInput(input: UsageSummaryInput): boolean {
  return (
    input.includeRepeatedInput === true &&
    input.quotaHistoryOnly !== true &&
    input.quotaIntervals === undefined
  );
}
const isWholeQuotaWindow = (input: UsageSummaryInput) =>
  input.resolution !== "hour" &&
  (input.groupBy === undefined || input.groupBy === "model") &&
  input.sessionIds === undefined &&
  input.runIds === undefined &&
  input.turnIds === undefined;

function repeatedInputPrice(
  cost: number | null,
  _status: "providerReported" | "estimated" | "unpriced",
): number | null {
  // Mixed rollups retain the priced subtotal while `priceStatus: "unpriced"`
  // makes the incomplete coverage explicit. An entirely unpriced rollup still
  // has a null cost, so unknown tokens are never represented as free.
  return cost;
}

function mapRepeatedInputBreakdown(
  breakdown: RepeatedInputAggregateResult["totals"][number],
): UsageRepeatedInputBreakdown {
  return {
    sourceKind: breakdown.sourceKind,
    model: breakdown.model,
    project: breakdown.project,
    environment: breakdown.environment,
    sinceDay: breakdown.day as UsageDay,
    untilDay: breakdown.day as UsageDay,
    occurrences: breakdown.occurrences,
    sessions: breakdown.sessions,
    turns: breakdown.turns,
    directTokens: breakdown.directTokens,
    fullSessionInputTokens: breakdown.fullSessionInputTokens,
    estimatedApiCostUsd: repeatedInputPrice(breakdown.estimatedApiCostUsd, breakdown.priceStatus),
    priceStatus: breakdown.priceStatus,
  };
}

function mapRepeatedInputSummary(
  aggregate: RepeatedInputAggregateResult,
  additionalGaps: readonly UsageRepeatedInputCoverageGap[] = [],
): UsageRepeatedInputSummary {
  const mapModelCosts = (
    modelCosts: readonly RepeatedInputAggregateResult["items"][number]["modelCosts"][number][],
  ): UsageRepeatedInputModelCost[] =>
    modelCosts.map((modelCost): UsageRepeatedInputModelCost => ({
      // Unknown model identity is retained under a stable display key. Its
      // nullable price status remains unpriced and is never treated as free.
      model: modelCost.model ?? "unknown",
      directTokens: modelCost.directTokens,
      estimatedApiCostUsd: repeatedInputPrice(modelCost.estimatedApiCostUsd, modelCost.priceStatus),
      priceStatus: modelCost.priceStatus,
      occurrences: modelCost.occurrences,
    }));
  const items: UsageRepeatedInputItem[] = aggregate.items.map((item) => ({
    displayName: item.displayName,
    sourceKind: item.sourceKind,
    contentHash: item.contentHash,
    fileRevisionHash: item.fileRevisionHash,
    firstObservedAt: DateTime.formatIso(DateTime.makeUnsafe(item.firstObservedAtMs)),
    lastObservedAt: DateTime.formatIso(DateTime.makeUnsafe(item.lastObservedAtMs)),
    occurrences: item.occurrences,
    affectedSessions: item.affectedSessions,
    affectedTurns: item.affectedTurns,
    confidence: item.confidence,
    confidenceCounts: item.confidenceCounts,
    directTokens: item.directTokens,
    fullSessionInputTokens: item.fullSessionInputTokens,
    modelCosts: mapModelCosts(item.modelCosts),
    breakdowns: item.breakdowns.map(mapRepeatedInputBreakdown),
  }));
  const catalog: UsageRepeatedInputCatalogItem[] = aggregate.catalog.map((item) => ({
    displayName: item.displayName,
    sourceKind: item.sourceKind,
    contentHash: item.contentHash,
    fileRevisionHash: item.fileRevisionHash,
    byteLength: item.byteLength,
    tokenCount: item.tokenCount,
    observed: item.observed,
    firstObservedAt:
      item.firstObservedAtMs === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(item.firstObservedAtMs)),
    lastObservedAt:
      item.lastObservedAtMs === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(item.lastObservedAtMs)),
    occurrences: item.occurrences,
    affectedSessions: item.affectedSessions,
    affectedTurns: item.affectedTurns,
    confidence: item.confidence,
    confidenceCounts: item.confidenceCounts,
    directTokens: item.directTokens,
    fullSessionInputTokens: item.fullSessionInputTokens,
    modelCosts: mapModelCosts(item.modelCosts),
    breakdowns: item.breakdowns.map(mapRepeatedInputBreakdown),
    estimatedApiCostUsd: repeatedInputPrice(item.estimatedApiCostUsd, item.priceStatus),
    priceStatus: item.priceStatus,
  }));

  const gaps = new Map<string, UsageRepeatedInputCoverageGap>();
  for (const gap of [...aggregate.coverageGaps, ...additionalGaps]) {
    const key = `${gap.reason}\u0000${gap.message}`;
    const previous = gaps.get(key);
    gaps.set(
      key,
      previous === undefined ? gap : { ...previous, count: previous.count + gap.count },
    );
  }

  return {
    items,
    catalog,
    totals: aggregate.totals.map(mapRepeatedInputBreakdown),
    coverageGaps: [...gaps.values()],
    estimatedApiCostUsd: repeatedInputPrice(aggregate.estimatedApiCostUsd, aggregate.priceStatus),
    priceStatus: aggregate.priceStatus,
  };
}

function repeatedInputParserStateForCached(
  cached: CachedFile,
  project: string | null,
  environment: string | null,
): RepeatedInputParserState {
  const state = initialRepeatedInputParserState({ project, environment });
  const codexState = cached.codexState;
  if (codexState !== undefined) {
    state.sessionId = codexState.sessionId;
    state.model = codexState.model;
    state.turnId = codexState.turnId;
    state.suppressingForkCopies = codexState.suppressingForkCopies;
    state.forkCopyAnchorMs = codexState.forkCopyAnchorMs;
  }
  state.activeSources = cached.repeatedInputActiveSources ?? [];
  let latest = cached.records[0];
  for (const record of cached.records) {
    if (latest === undefined || record.timestampMs >= latest.timestampMs) latest = record;
  }
  if (latest !== undefined) {
    state.lastInputTokens = latest.totals;
    state.lastTimestampMs = latest.timestampMs;
  }
  state.ordinal = Math.max(cached.records.length, cached.repeatedInputObservations?.length ?? 0);
  return state;
}

function confidenceRank(value: RepeatedInputObservation["confidence"]): number {
  return value === "confirmedPayload" ? 3 : value === "likelyRead" ? 2 : 1;
}

function dedupeRepeatedInputObservations(
  observations: readonly RepeatedInputObservation[],
): readonly RepeatedInputObservation[] {
  const byKey = new Map<string, RepeatedInputObservation>();
  for (const observation of observations) {
    const previous = byKey.get(observation.dedupeKey);
    if (
      previous === undefined ||
      confidenceRank(observation.confidence) > confidenceRank(previous.confidence)
    ) {
      byKey.set(observation.dedupeKey, observation);
    }
  }
  return [...byKey.values()];
}

function addRepeatedInputTokens(
  left: RepeatedInputTokenAttribution,
  right: RepeatedInputTokenAttribution,
): RepeatedInputTokenAttribution {
  return {
    exact: left.exact + right.exact,
    estimated: left.estimated + right.estimated,
    cached: left.cached + right.cached,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    unknown: left.unknown + right.unknown,
  };
}

function attachRepeatedInputUsage(
  observations: readonly RepeatedInputObservation[],
  records: readonly UsageRecord[],
): readonly RepeatedInputObservation[] {
  const empty: RepeatedInputTokenAttribution = {
    exact: 0,
    estimated: 0,
    cached: 0,
    cacheWrite: 0,
    unknown: 0,
  };
  const inputBySession = new Map<string, RepeatedInputTokenAttribution>();
  const modelByTurn = new Map<string, string>();
  for (const record of records) {
    const input = {
      exact: record.totals.uncachedInputTokens,
      estimated: 0,
      cached: record.totals.cachedInputTokens,
      cacheWrite: record.totals.cacheCreationTokens,
      unknown: 0,
    } satisfies RepeatedInputTokenAttribution;
    inputBySession.set(
      record.sessionId,
      addRepeatedInputTokens(inputBySession.get(record.sessionId) ?? empty, input),
    );
    if (record.turnId !== undefined) {
      modelByTurn.set(`${record.sessionId}\u0000${record.turnId}`, record.model);
    }
  }
  return observations.map((observation) => ({
    ...observation,
    fullSessionInputTokens: inputBySession.get(observation.sessionId) ?? empty,
    model:
      observation.model ??
      (observation.turnId === null
        ? null
        : (modelByTurn.get(`${observation.sessionId}\u0000${observation.turnId}`) ?? null)),
  }));
}

/** On-disk shape of the rate snapshot. */
const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const UsageImportsFile = Schema.Struct({
  version: Schema.Literal(1),
  /** Labels this machine's own provider homes when the report splits usage by account. */
  defaultAccount: Schema.optional(Schema.String),
  defaultMachine: Schema.optional(Schema.String),
  otisReceiptDirectory: Schema.optional(Schema.String),
  sources: Schema.Array(
    Schema.Struct({
      /** A codex path is a Codex home; its sessions and archived_sessions are read. */
      provider: Schema.Literals(["chatgpt", "aistudio", "codex", "claude", "gemini"]),
      path: Schema.String,
      account: Schema.optional(Schema.String),
      machine: Schema.optional(Schema.String),
    }),
  ),
});

const decodeRatesCache = Schema.decodeUnknownEffect(Schema.fromJsonString(RatesCacheFile));
const encodeRatesCache = Schema.encodeEffect(
  Schema.fromJsonString(RatesCacheFile as unknown as Schema.Codec<typeof RatesCacheFile.Type>),
);
const decodeUsageImports = Schema.decodeUnknownEffect(
  Schema.fromJsonString(UsageImportsFile as unknown as Schema.Codec<typeof UsageImportsFile.Type>),
);
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const defaultClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);

/** The scan cache is narrowed by hand in `usageScanCache`, so JSON is enough here. */
const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);
const encodeRateDocument = Schema.encodeSync(ScanCacheJson);

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly weeklyPlanReadings: Stream.Stream<WeeklyPlanReadings>;
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly readReport: <Input extends UsageReportInput>(
      input: Input,
    ) => Effect.Effect<Extract<UsageReport, { readonly mode: Input["mode"] }>, UsageReadError>;
    /** Refetches the rate table ahead of its TTL. */
    readonly refreshRates: Effect.Effect<UsagePricing>;
  }
>()("t3/usage/UsageService") {}

const EMPTY_PRICING: UsagePricing = {
  status: "unavailable",
  source: LITELLM_RATES_URL,
  revision: null,
  fetchedAt: null,
  knownModels: 0,
};

const USAGE_SOURCE_ENV_KEYS = new Set([
  "ANTIGRAVITY_DATA_DIR",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CURSOR_API_KEY",
  "GROK_HOME",
  "HOME",
  "MUSE_HOME",
  "OPENCODE_DATA_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "USERPROFILE",
  "XDG_DATA_HOME",
]);

function usageAccessRevision(settings: ServerSettingsValue, platform: NodeJS.Platform): string {
  return JSON.stringify([
    settings.usageHistoryRetentionDays,
    Object.entries(settings.providerInstances).map(([id, instance]) => {
      const environment = new Map<string, string | null>();
      for (const variable of instance.environment ?? []) {
        const name = platform === "win32" ? variable.name.toUpperCase() : variable.name;
        if (!USAGE_SOURCE_ENV_KEYS.has(name)) continue;
        // An unresolved reference unsets an inherited value. Keep that distinct from absence.
        environment.set(
          name,
          typeof variable.value === "string" ? hashCacheDiscriminator(variable.value) : null,
        );
      }
      return [
        id,
        instance.driver,
        resolveProviderInstanceEnabled(instance),
        instance.usageAccess,
        hashCacheDiscriminator(JSON.stringify(instance.config ?? null)),
        [...environment.entries()].sort(([left], [right]) => left.localeCompare(right)),
      ];
    }),
  ]);
}

const emptyUsageSummary = (input: {
  readonly clientContractVersion?: number | undefined;
  readonly timeZone: string;
  readonly sinceDay: UsageDay;
  readonly untilDay: UsageDay;
}): UsageSummary => ({
  contractVersion: Math.min(
    input.clientContractVersion ?? USAGE_CONTRACT_VERSION,
    USAGE_CONTRACT_VERSION,
  ),
  readAt: "1970-01-01T00:00:00.000Z",
  timeZone: input.timeZone,
  sinceDay: input.sinceDay,
  untilDay: input.untilDay,
  buckets: [],
  sources: [],
  pricing: EMPTY_PRICING,
  scanDurationMs: 0,
});

/** Empty summary, for suites that only need the RPC surface to resolve. */
export const layerTest = Layer.succeed(
  UsageService,
  UsageService.of({
    weeklyPlanReadings: Stream.empty,
    readSummary: Effect.fn("UsageService.readSummary")((input) =>
      Effect.succeed(emptyUsageSummary(input)),
    ),
    readReport: Effect.fn("UsageService.readReport")(
      <Input extends UsageReportInput>(input: Input) =>
        Effect.succeed(
          (input.mode === "prompts"
            ? new PromptUsageAccumulator(input).report("1970-01-01T00:00:00.000Z")
            : projectUsageReport(
                emptyUsageSummary(input),
                input,
                makeUsageReportCalculation(EMPTY_PRICING, {}),
              )) as Extract<UsageReport, { readonly mode: Input["mode"] }>,
        ),
    ),
    refreshRates: Effect.succeed(EMPTY_PRICING),
  }),
);

export const make = Effect.gen(function* () {
  const crypto = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostScope = hostEnvironment[DESKTOP_HOST_SCOPE_ENV]?.trim();
  // A mount or a directory's on-disk name does not change under a running server.
  // A miss is not cached: the directory may not exist yet.
  const physicalSourceIds = new Map<string, Promise<string | undefined>>();
  const physicalSourceId = (dir: string) =>
    Effect.promise(() => {
      const cached = physicalSourceIds.get(dir);
      if (cached !== undefined) return cached;
      const id = readPhysicalSourceId(dir, hostScope, hostPlatform);
      physicalSourceIds.set(dir, id);
      void id.then((resolved) => {
        if (resolved === undefined && physicalSourceIds.get(dir) === id) {
          physicalSourceIds.delete(dir);
        }
      });
      return id;
    });

  setPromptIndexCutover(yield* promptCutoverEnabled(hostEnvironment, fileSystem));
  const hostname = yield* HostProcess.Hostname;
  const localAccount = usageAccountForEnvironment(hostEnvironment);
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["T3CODE_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));

  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const usageHistory = yield* Effect.serviceOption(CodexUsageHistory.CodexUsageHistory);
  const serviceScope = yield* Scope.make("sequential");
  const scanSemaphore = yield* Semaphore.make(1);
  let nextHistoryId = 0;
  let historySnapshot:
    | {
        readonly id: number;
        readonly sources: readonly UsageSource[];
        readonly dirs: readonly UsageDir[];
        readonly allowLegacyQuotaCosts: boolean;
        readonly readAt: string;
        readonly pricing: UsagePricing;
        readonly accessRequests: UsageSummary["accessRequests"];
        readonly accessRevision: string;
        readonly priceOverrides: ServerSettingsValue["usagePriceOverrides"];
        readonly modelAliases: ServerSettingsValue["usageModelAliases"];
        readonly rates: RateTable;
      }
    | undefined;

  const recentScanAt = new Map<string, number>();
  const backgroundAttempts = new Map<string, number>();
  const archiveFingerprints = new Map<string, { identity: string; fingerprint: string }>();
  let repeatedInputCatalog: RepeatedInputCatalog | null = null;
  let repeatedInputCatalogRoots = "";
  let repeatedInputCatalogAtMs = 0;
  let repeatedInputDiscoveryGaps: readonly UsageRepeatedInputCoverageGap[] = [];
  // Tokenizer discovery is intentionally local and optional. If the local
  // tokenizer is unavailable, the projection keeps the payload fingerprint and
  // reports a coverage gap instead of substituting a byte-based token count.
  const repeatedInputTokenizer = createPythonTiktokenTokenizer({ timeoutMs: 2_000 });
  const summaryCache = new UsageSummaryCache(SUMMARY_CACHE_TTL_MS, MAX_SUMMARY_CACHE_ENTRIES);
  const inFlightSummaries = new Map<
    string,
    {
      inputs: UsageSummaryInput[];
      started: boolean;
      progress: UsageReadProgress;
      result: Deferred.Deferred<Exit.Exit<UsageSummary, UsageReadError>, never>;
    }
  >();
  // Each transcript's records priced once, reused until the transcript, its
  // prices or its shared de-duplication keys change. Reads happen under the
  // scan semaphore, so these are never touched concurrently.
  const transcriptIndexes = new Map<
    string,
    {
      readonly size: number;
      readonly mtimeMs: number;
      readonly provider: UsageProviderKind;
      readonly index: TranscriptUsageIndex;
    }
  >();
  let transcriptIndexRevision = "";
  const staleTranscriptIndexes = new Set<string>();
  const dedupeKeys = new DedupeKeyRegistry();
  // Old quota files have no account column. After an in-process home switch
  // their prior balances and resets must never become the new home's readings.
  let codexSource: string | undefined;
  let codexSourceSince: number | undefined;
  const readSettings = settingsService.getSettings.pipe(
    Effect.tap((settings) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const selected = Object.entries(settings.providerInstances).find(
            ([, instance]) =>
              instance.driver === "codex" &&
              resolveProviderInstanceEnabled(instance) &&
              instance.usageAccess === "allowed",
          );
          const revision = selected
            ? hashCacheDiscriminator(
                encodeBatchKey([
                  selected[0],
                  selected[1].config,
                  selected[1].environment?.filter((entry) =>
                    ["CODEX_HOME", "HOME", "USERPROFILE"].includes(entry.name.toUpperCase()),
                  ),
                ]),
              )
            : "";
          if (codexSource !== undefined && codexSource !== revision) codexSourceSince = now;
          codexSource = revision;
        }),
      ),
    ),
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );
  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  /** The pre-SQLite cache. Imported once, then kept beside the store as a backup. */
  const legacyScanCachePath = path.join(config.stateDir, "usage-scan-cache.json");
  const claudeQuotaHistoryPath = path.join(config.stateDir, CLAUDE_QUOTA_HISTORY_FILE);
  const antigravityQuotaHistoryPath = path.join(config.stateDir, ANTIGRAVITY_QUOTA_HISTORY_FILE);
  const codexPath = path.join(config.stateDir, CODEX_CREDIT_HISTORY_FILE);
  const legacyPath = quotaHistoryPath(path, hostEnvironment, hostPlatform, homeDirectory);
  const codexFile = (file: string | null) =>
    cachedQuotaFile(
      fileSystem,
      path,
      file,
      Effect.suspend(() => readQuotaHistory(file)),
      true,
    );
  const readLegacy = codexFile(legacyPath);
  const readCurrent = codexFile(codexPath);
  type History = NonNullable<UsageSummary["quotaHistory"]>;
  let mergedHistory:
    | { legacy: History; current: History; since: number | undefined; history: History }
    | undefined;
  function mergeHistory(legacy: History, current: History): History {
    const since = codexSourceSince;
    if (
      mergedHistory &&
      mergedHistory.legacy === legacy &&
      mergedHistory.current === current &&
      mergedHistory.since === since
    )
      return mergedHistory.history;
    let history = legacy;
    if (since !== undefined) {
      // Only the local sampler observes the configured home. An external
      // Codex Limits import may still be sampling the previous account.
      history = {
        ...current,
        samples: current.samples.filter((sample) => Date.parse(sample.observedAt) >= since),
      };
    } else if (current.status === "ready") {
      if (legacy.samples.length === 0) history = { ...legacy, ...current };
      else {
        const samples = new Map(legacy.samples.map((sample) => [sample.observedAt, sample]));
        for (const sample of current.samples) samples.set(sample.observedAt, sample);
        history = {
          ...legacy,
          status: "ready",
          message: null,
          samples: [...samples.values()].sort((a, b) => a.observedAt.localeCompare(b.observedAt)),
        };
      }
    }
    mergedHistory = { legacy, current, since, history };
    return history;
  }
  const providerFile = <A>(
    file: string,
    project: (document: ReturnType<typeof decodeClaudeQuotaHistory>) => A,
  ) =>
    cachedQuotaFile(
      fileSystem,
      path,
      file,
      Effect.suspend(() => fileSystem.readFileString(file)).pipe(
        Effect.flatMap((text) => decodeScanCacheFile(text)),
        Effect.map(decodeClaudeQuotaHistory),
        Effect.orElseSucceed(() => emptyClaudeQuotaHistory),
        Effect.map(project),
      ),
    );
  const readClaude = providerFile(claudeQuotaHistoryPath, (history) =>
    claudeQuotaHistories(history),
  );
  const readAntigravity = providerFile(antigravityQuotaHistoryPath, (history) =>
    claudeQuotaHistories(history, "antigravity"),
  );
  const readAntigravityQuota = (latestOnly: boolean) =>
    readAntigravity.pipe(
      Effect.map((histories) =>
        latestOnly
          ? histories.map((history) => ({ ...history, samples: history.samples.slice(-1) }))
          : histories.filter((history) => !history.windowId.startsWith("antigravity/model:")),
      ),
    );
  // Parsed transcript records live in SQLite; only a small per-file index is
  // resident. See usageScanStore for why the whole-document cache was retired.
  const scanStore = new UsageScanClient(path.join(config.stateDir, "usage-scan-cache.sqlite"));
  const { readProviderUsage, accessRequests } = yield* makeProviderUsageReader.pipe(
    Effect.provideService(AntigravityDatabaseReader, scanStore.readAntigravityDatabase),
  );
  const usageImportsPath = path.join(config.stateDir, "usage-imports.json");
  const readImports = fileSystem.readFileString(usageImportsPath).pipe(
    Effect.flatMap(decodeUsageImports),
    Effect.orElseSucceed(() => null),
  );
  const decodeReceipt = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        provider: Schema.String,
        account: Schema.optional(Schema.String),
        threadId: Schema.NullOr(Schema.String),
        status: Schema.optional(Schema.String),
      }),
    ),
  );
  const receiptCache = new Map<
    string,
    { readonly threadId: string; readonly account: string } | null
  >();
  const receiptLock = yield* Semaphore.make(1);
  const readWorkerAccounts = Effect.fn("UsageService.readWorkerAccounts")(function* (
    directory: string,
  ) {
    const names = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    const accounts = new Map<string, string>();
    const receipts = yield* Effect.forEach(
      names.filter((name) => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.json$/i.test(name)),
      Effect.fnUntraced(function* (name) {
        const file = path.join(directory, name);
        const cached = receiptCache.get(file);
        if (cached !== undefined) return cached;
        const result = yield* fileSystem.readFileString(file).pipe(
          Effect.map((text) => Option.getOrUndefined(decodeReceipt(text))),
          Effect.orElseSucceed(() => undefined),
        );
        if (!result?.threadId || !result.account || result.provider !== "codex-cli") {
          if (
            result &&
            (result.provider !== "codex-cli" ||
              ["completed", "failed", "cancelled"].includes(result.status ?? ""))
          ) {
            receiptCache.set(file, null);
          }
          return undefined;
        }
        const identity = { threadId: result.threadId, account: result.account };
        receiptCache.set(file, identity);
        return identity;
      }),
      { concurrency: 12 },
    );
    for (const receipt of receipts) {
      if (!receipt) continue;
      const prior = accounts.get(receipt.threadId);
      accounts.set(
        receipt.threadId,
        prior === undefined || prior === receipt.account ? receipt.account : "unknown",
      );
    }
    return accounts;
  }, receiptLock.withPermit);
  const quotaCostLedgerPath = path.join(
    config.stateDir,
    localAccount === "jared"
      ? "usage-quota-cost-ledger-by-account.json"
      : `usage-quota-cost-ledger-${encodeURIComponent(localAccount)}.json`,
  );
  let quotaCostLedger: readonly QuotaCostLedgerRow[] =
    yield* readQuotaCostLedger(quotaCostLedgerPath);
  const legacyQuotaCosts =
    localAccount === "jared" && !hostEnvironment.T3CODE_USAGE_ACCOUNT?.trim()
      ? yield* readQuotaCostLedger(path.join(config.stateDir, "usage-quota-cost-ledger.json"))
      : [];
  let quotaCostLedgerDirty = false;
  const closedQuotaCost = (
    fingerprint: UsageSource["fingerprint"],
    interval: { readonly sinceTime: string; readonly untilTime: string },
    now: number,
    allowLegacy: boolean,
  ) => {
    const rows = allowLegacy ? [...quotaCostLedger, ...legacyQuotaCosts] : quotaCostLedger;
    const identity = quotaCostLedgerKey(fingerprint, "");
    const sameSource = (row: QuotaCostLedgerRow) =>
      quotaCostLedgerKey(row.fingerprint, "") === identity;
    return rows.find(
      (row) =>
        sameSource(row) &&
        row.sinceTime === interval.sinceTime &&
        row.untilTime === interval.untilTime &&
        (Date.parse(row.resetsAt) <= now ||
          rows.some(
            (next) =>
              sameSource(next) &&
              !/^(api-pace:|compare:|month:|codex-resets:)/.test(next.intervalId) &&
              Date.parse(next.sinceTime) >= Date.parse(row.untilTime),
          )),
    );
  };
  let rates: RateTable = new Map();
  let ratesRevision: string | null = null;
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsageSummary["pricing"]["status"] = "unavailable";
  const ratesLock = yield* Semaphore.make(1);
  let cachedRatesLoaded = false;

  /**
   * Loads the LiteLLM rate table, preferring a fresh copy and falling back to
   * the on-disk snapshot. With neither, every model reports as unpriced rather
   * than the page failing.
   */
  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    revision: ratesRevision,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  const loadCachedRates = Effect.gen(function* () {
    const fromDisk = yield* fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeRatesCache(raw)),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (fromDisk === null) return;
    const parsed = parseRateTable(fromDisk.document);
    if (parsed.size === 0) return;
    rates = parsed;
    const revisionDocument = encodeRateDocument(fromDisk.document);
    ratesRevision = Buffer.from(
      yield* crypto.digest(Digest.sha256, Buffer.from(revisionDocument)).pipe(Effect.orDie),
    ).toString("hex");
    ratesFetchedAtMs = fromDisk.fetchedAtMs;
    ratesStatus = "cached";
  });
  const loadCachedRatesOnce = ratesLock.withPermits(1)(
    Effect.gen(function* () {
      if (cachedRatesLoaded) return;
      yield* loadCachedRates;
      cachedRatesLoaded = true;
    }),
  );

  // A background price refresh holds the lock while it waits for the network.
  const ensureCachedRates = Effect.suspend(() =>
    cachedRatesLoaded ? Effect.void : loadCachedRatesOnce,
  );

  const providerRateModels = new Map(
    BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
      usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
    ),
  );
  const checkedUnlistedModels = new Set<string>();
  const ensureRates = (force = false) =>
    ensureCachedRates.pipe(
      Effect.andThen(
        ratesLock.withPermits(1)(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
            if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;

            if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS)
              return;
            const fetchRates = (url: string, accept = "application/json") =>
              httpClient.get(url, { headers: { accept } }).pipe(
                Effect.flatMap(HttpClientResponse.filterStatusOk),
                Effect.flatMap((response) => response.json),
                Effect.map((document) => {
                  const parsed = parseRateTable(document);
                  return parsed.size > 0 ? { document, parsed } : null;
                }),
                Effect.timeout(10_000),
                Effect.catchCause(() => Effect.succeed(null)),
              );
            let fetched = yield* fetchRates(LITELLM_RATES_URL);
            if (fetched === null)
              fetched = yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json");
            if (fetched === null) {
              ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
              // The refresh failed; whatever we are serving is now past its TTL and
              // must not keep claiming to be fresh.
              if (rates.size > 0) ratesStatus = "cached";
              return;
            }

            rates = fetched.parsed;
            ratesLastFailedAtMs = null;
            const revisionDocument = encodeRateDocument(fetched.document);
            ratesRevision = Buffer.from(
              yield* crypto.digest(Digest.sha256, Buffer.from(revisionDocument)).pipe(Effect.orDie),
            ).toString("hex");
            ratesFetchedAtMs = now;
            ratesStatus = "fresh";

            yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
              Effect.flatMap((serialized) =>
                writeFileStringAtomically({ filePath: ratesCachePath, contents: serialized }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                ),
              ),
              Effect.ignoreCause,
            );
          }),
        ),
      ),
    );

  const refreshRates = ensureRates(true).pipe(
    Effect.map(pricing),
    Effect.withSpan("UsageService.refreshRates"),
  );

  /**
   * Claude's config dir is the home itself when overridden, but a default
   * install nests transcripts under `~/.claude/projects`. Probe both.
   */
  const resolveClaudeTranscriptDir = Effect.fn("UsageService.resolveClaudeTranscriptDir")(
    function* (homePath: string) {
      const nested = path.join(homePath, ".claude", "projects");
      const nestedExists = yield* fileSystem
        .exists(nested)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      if (nestedExists) return nested;
      const fallback = path.join(homePath, "projects");
      const fallbackExists = yield* fileSystem
        .exists(fallback)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      return fallbackExists ? fallback : nested;
    },
  );

  /** Resolves the transcript directory for each provider. */
  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    imports: typeof UsageImportsFile.Type | null,
  ) {
    const permitted = Object.entries(settings.providerInstances).filter(
      ([, instance]) =>
        resolveProviderInstanceEnabled(instance) && instance.usageAccess === "allowed",
    );
    const claudeConfigs = permitted.flatMap(([, instance]) =>
      instance.driver === "claudeAgent" ? [instance] : [],
    );
    const claudeDirs = yield* Effect.forEach(
      claudeConfigs,
      Effect.fnUntraced(function* (raw) {
        const config = yield* decodeClaudeSettings(raw.config ?? {}).pipe(
          Effect.orElseSucceed(() => defaultClaudeSettings),
        );
        const environment = yield* mergeProviderInstanceEnvironment(
          raw.environment,
          hostEnvironment,
        );
        return yield* resolveClaudeHomePath(config, environment).pipe(
          Effect.flatMap(resolveClaudeTranscriptDir),
        );
      }),
    );
    const codexHomes = new Set<string>();
    const addCodexHome = Effect.fn("UsageService.addCodexHome")(function* (
      instanceId: string,
      codexConfig: CodexSettings,
    ) {
      const layout = yield* resolveCodexHomeLayout(codexConfig);
      // Usage must retain the legacy source while also seeing new T3-owned
      // transcripts. The private home is derived exactly as in CodexDriver.
      codexHomes.add(layout.sharedHomePath);
      if (codexConfig.shadowHomePath.trim().length === 0) {
        codexHomes.add(codexIsolatedHomePath(path, config.baseDir, instanceId));
      }
    });
    for (const [instanceId, instance] of permitted) {
      if (String(instance.driver) !== "codex") continue;
      const codexConfig = yield* decodeCodexSettings(instance.config ?? {}).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (codexConfig !== null) {
        const environment = yield* mergeProviderInstanceEnvironment(
          instance.environment,
          hostEnvironment,
        );
        yield* addCodexHome(
          instanceId,
          codexConfig.homePath.trim().length === 0 && environment.CODEX_HOME
            ? { ...codexConfig, homePath: environment.CODEX_HOME }
            : codexConfig,
        );
      }
    }
    const geminiHome = path.join(homeDirectory, ".gemini");

    const claudeDesktopLocalAgentDir = resolveClaudeDesktopLocalAgentDir(hostEnvironment.APPDATA);
    const defaultAccount = imports?.defaultAccount?.trim() || localAccount;
    const defaultMachine = imports?.defaultMachine?.trim() || hostname;
    const imported = (imports?.sources ?? [])
      .filter((source) => source.path.trim().length > 0)
      .flatMap((source) => {
        const account = source.account?.trim() || imports?.defaultAccount?.trim() || "unknown";
        const dir = path.resolve(source.path);
        const machine = source.machine?.trim() || imports?.defaultMachine?.trim() || "unknown";
        return (
          source.provider === "codex" &&
          !["sessions", "archived_sessions"].includes(path.basename(dir))
            ? [path.join(dir, "sessions"), path.join(dir, "archived_sessions")]
            : [dir]
        ).map((dir) => ({
          provider: source.provider,
          dir,
          machine,
          account,
          imported: true,
        }));
      });
    const directories: UsageDir[] = [
      ...(claudeDesktopLocalAgentDir === null ||
      !permitted.some(([id, instance]) => id === "claudeAgent" && instance.driver === "claudeAgent")
        ? []
        : [{ provider: "claude" as const, dir: claudeDesktopLocalAgentDir }]),
      ...[...new Set(claudeDirs)].map((dir) => ({ provider: "claude" as const, dir })),
      ...[...codexHomes].flatMap((codexHome) => [
        { provider: "codex" as const, dir: path.join(codexHome, "sessions") },
        { provider: "codex" as const, dir: path.join(codexHome, "archived_sessions") },
      ]),
      ...(permitted.some(
        ([id, instance]) => id === "antigravity" && instance.driver === "antigravity",
      )
        ? [
            { provider: "gemini" as const, dir: path.join(geminiHome, "tmp") },
            { provider: "gemini" as const, dir: path.join(geminiHome, "antigravity", "brain") },
          ]
        : []),
    ].map((source) => ({ ...source, account: defaultAccount, machine: defaultMachine }));
    directories.push(...imported);
    const resolved = yield* Effect.forEach(directories, (source) =>
      fileSystem.realPath(source.dir).pipe(
        Effect.orElseSucceed(() => source.dir),
        Effect.map((dir) => ({ ...source, dir })),
      ),
    );
    // An import that names one of this machine's own homes relabels it rather than adding a copy.
    const importedSources = new Map(
      resolved
        .slice(resolved.length - imported.length)
        .map((source) => [source.provider + "\0" + source.dir, source] as const),
    );
    const seen = new Set<string>();
    const dirs = resolved.flatMap((source): UsageDir[] => {
      const key = source.provider + "\0" + source.dir;
      if (seen.has(key)) return [];
      seen.add(key);
      return [importedSources.get(key) ?? source];
    });
    const receiptDirectory =
      imports?.otisReceiptDirectory ??
      (hostEnvironment.LOCALAPPDATA
        ? path.join(
            hostEnvironment.LOCALAPPDATA,
            "Otis",
            "agent-execution-host",
            "data",
            "native-cli-receipts",
          )
        : undefined);
    const workerAccounts =
      receiptDirectory && dirs.some(({ provider, imported }) => provider === "codex" && !imported)
        ? yield* readWorkerAccounts(receiptDirectory)
        : new Map<string, string>();
    return {
      dirs,
      ownership: { dirs, workerAccounts, localAccount, defaultAccount, defaultMachine },
    };
  });

  type UsageReadContext = {
    readonly settings: ServerSettingsValue;
    readonly dirs: readonly UsageDir[];
    readonly ownership: UsageOwnership;
  };

  type UsageReadProgress = {
    readonly sources: UsageSource[];
    readonly pendingSources: UsageSource[];
    readonly quotaCosts: UsageQuotaCost[];
    quotaHistory: UsageSummary["quotaHistory"];
    providerQuotaHistories: UsageSummary["providerQuotaHistories"];
    aggregator: UsageAggregator | undefined;
  };

  const resolveReadContext = Effect.fn("UsageService.resolveReadContext")(function* () {
    const settings = yield* readSettings;
    const imports = yield* readImports;
    const context = yield* resolveTranscriptDirs(settings, imports).pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
    );
    return { settings, ...context } satisfies UsageReadContext;
  });

  // Yield to Node's I/O queue between synchronous SQLite writes.
  const yieldBeforeCacheImport = Effect.promise(
    () => new Promise<void>((resolve) => setImmediate(resolve)),
  );
  const importCustomScanCache = Effect.gen(function* () {
    if (!scanStore.persistent) {
      yield* Effect.logWarning("Usage scan cache database is unavailable; using a process cache.", {
        cause: String(scanStore.openError),
      });
    }
    if ((yield* scanStore.readFlag(LEGACY_SCAN_CACHE_IMPORT_FLAG)) !== undefined) return;
    const document = yield* fileSystem.readFileString(legacyScanCachePath).pipe(
      Effect.flatMap((raw) => decodeScanCacheFile(raw)),
      Effect.orElseSucceed(() => null),
    );
    const providerDocument =
      typeof document === "object" &&
      document !== null &&
      "files" in document &&
      typeof document.files === "object" &&
      document.files !== null &&
      Object.values(document.files).some(
        (entry) => typeof entry === "object" && entry !== null && "t" in entry,
      );
    if (document !== null && !providerDocument) {
      let batch: [string, CachedFile][] = [];
      let rows = 0;
      for (const [filePath, entry] of decodeScanCacheEntries(document)) {
        // An interrupted import resumes; entries already stored are current.
        if (scanStore.meta(filePath) !== undefined) continue;
        batch.push([filePath, entry]);
        rows += 1 + entry.records.length + (entry.repeatedInputObservations?.length ?? 0);
        if (rows >= LEGACY_SCAN_CACHE_IMPORT_BATCH_ROWS) {
          yield* scanStore.setMany(batch);
          batch = [];
          rows = 0;
          yield* yieldBeforeCacheImport;
        }
      }
      yield* scanStore.setMany(batch);
      for (const coverage of decodeScanCoverage(document)) {
        if (scanStore.coverage(coverage.provider, coverage.rootPath) === undefined) {
          yield* scanStore.setCoverage(coverage);
        }
      }
    }
    if (!scanStore.persistent) return document;
    yield* scanStore.writeFlag(
      LEGACY_SCAN_CACHE_IMPORT_FLAG,
      DateTime.formatIso(yield* DateTime.now),
    );
    if (document !== null && !providerDocument) {
      yield* fileSystem
        .rename(legacyScanCachePath, `${legacyScanCachePath}.imported`)
        .pipe(Effect.ignore);
    }
    return document;
  }).pipe(Effect.withSpan("UsageService.importCustomScanCache"));
  const importLegacyScanCache = Effect.fn("UsageService.importLegacyScanCache")(function* () {
    const customDocument = yield* importCustomScanCache;
    const flag = "providerJsonImportedAt";
    if ((yield* scanStore.readFlag(flag)) !== undefined) return;
    const formats = new Map(
      BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
        driver.usage?.kind === "transcripts"
          ? [[driver.usage.provider, driver.usage.format] as const]
          : [],
      ),
    );
    for (const name of [
      ProviderScanCache.SCAN_CACHE_FILE_NAME,
      ...ProviderScanCache.LEGACY_SCAN_CACHE_FILE_NAMES,
    ]) {
      // Both cache formats used this filename. Reuse the document read before
      // the custom importer renamed it to keep migration consistent.
      const document =
        name === "usage-scan-cache.json" && customDocument !== undefined
          ? customDocument
          : yield* fileSystem.readFileString(path.join(config.stateDir, name)).pipe(
              Effect.flatMap(decodeScanCacheFile),
              Effect.orElseSucceed(() => null),
            );
      for (const [filePath, entry] of ProviderScanCache.decodeScanCache(document, formats)) {
        if (
          (entry.provider !== "codex" && entry.provider !== "claude") ||
          scanStore.meta(filePath) !== undefined
        )
          continue;
        const records = dedupeWithinFile(
          [...entry.records, ...entry.tailRecords].map((record) => ({
            ...record,
            ...(record.sessionId.length === 0 ? {} : { nativeSessionId: record.sessionId }),
            ...(record.unresolvedServiceTierTurnId === undefined
              ? {}
              : { turnId: record.unresolvedServiceTierTurnId }),
            ...(record.provider === "codex" && record.sessionId.length > 0
              ? {
                  dedupeKey: `codex:${record.sessionId}:${record.timestampMs}:${JSON.stringify(record.totals)}`,
                }
              : {}),
          })),
        );
        // Keep deleted-file history. Existing files cold-read into the bounded scanner's cursor.
        yield* scanStore.set(filePath, {
          provider: entry.provider,
          size: Math.max(0, entry.size),
          mtimeMs: entry.mtimeMs,
          records,
          malformedRecords: entry.malformedRecords.length,
          ...(entry.size > 0 ? { scanCursor: 0 } : {}),
        });
        yield* yieldBeforeCacheImport;
      }
    }
    if (scanStore.persistent)
      yield* scanStore.writeFlag(flag, DateTime.formatIso(yield* DateTime.now));
  });
  // Detached from the request that starts it: a reader that reaches its
  // deadline must not interrupt, and later restart, a half-finished import.
  let legacyScanCacheImport: Fiber.Fiber<void> | undefined;
  const ensureLegacyScanCacheImported = Effect.gen(function* () {
    yield* scanStore.initialize;
    legacyScanCacheImport ??= yield* Effect.forkIn(
      yieldBeforeCacheImport.pipe(Effect.andThen(importLegacyScanCache())),
      serviceScope,
      {
        startImmediately: true,
      },
    );
    const result = yield* Fiber.await(legacyScanCacheImport);
    if (Exit.isFailure(result)) {
      legacyScanCacheImport = undefined;
      return yield* Effect.failCause(result.cause);
    }
  });

  const ensureRepeatedInputCatalog = Effect.fn("UsageService.ensureRepeatedInputCatalog")(
    function* (roots: readonly string[], force: boolean) {
      const now = yield* Clock.currentTimeMillis;
      const key = [...new Set(roots)].sort().join("\u0000");
      if (
        repeatedInputCatalog !== null &&
        repeatedInputCatalogRoots === key &&
        !force &&
        now - repeatedInputCatalogAtMs < SUMMARY_CACHE_TTL_MS
      ) {
        return repeatedInputCatalog;
      }
      const discovery = yield* Effect.promise(() =>
        discoverCodexRepeatedInputSources({
          roots: key.length === 0 ? undefined : key.split("\u0000"),
          tokenizer: repeatedInputTokenizer,
        }),
      );
      repeatedInputCatalog = discovery.catalog;
      repeatedInputCatalogRoots = key;
      repeatedInputCatalogAtMs = now;
      repeatedInputDiscoveryGaps = discovery.gaps.map((gap) => ({
        reason: gap.reason,
        count: 1,
        // Keep the local path private. The source fingerprint and file revision
        // hash are enough provenance for the client without exposing roots.
        message:
          gap.reason === "oversized"
            ? "A reusable input source exceeded the size limit."
            : gap.reason === "missingTokenizer"
              ? "A matching tokenizer was unavailable for a reusable input source."
              : "A reusable input source could not be read.",
      }));
      return repeatedInputCatalog;
    },
  );

  const persistQueue = yield* Queue.dropping<void>(1);
  const persistQuotaCostLedgerOnce = Effect.fn("UsageService.persistQuotaCostLedger")(function* () {
    if (!quotaCostLedgerDirty) return true;
    const rows = quotaCostLedger;
    const persisted = yield* writeQuotaCostLedger(quotaCostLedgerPath, rows).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause(() => Effect.succeed(false)),
    );
    if (persisted && rows === quotaCostLedger) quotaCostLedgerDirty = false;
    return persisted;
  });
  const runPersistWorker = Effect.gen(function* () {
    while (true) {
      yield* Queue.take(persistQueue);
      yield* persistQuotaCostLedgerOnce();
    }
  });
  // Keep exactly one consumer alive for the service lifetime. Queue wakes are
  // deliberately lossy: the ledger is written whole, so one wake publishes
  // every change made before it runs. Scan-cache rows are written as they
  // change and need no worker.
  const persistWorker = yield* Effect.forkIn(runPersistWorker, serviceScope, {
    startImmediately: true,
  });
  yield* Effect.addFinalizer(() =>
    Effect.uninterruptible(
      Scope.close(serviceScope, Exit.void).pipe(
        Effect.andThen(Fiber.await(persistWorker)),
        Effect.andThen(persistQuotaCostLedgerOnce()),
        Effect.ignore,
        Effect.ensuring(scanStore.close),
      ),
    ),
  );

  const resolveHistoricalTiers = Effect.fn("UsageService.resolveHistoricalTiers")(function* (
    records: readonly UsageRecord[],
  ) {
    if (Option.isNone(usageHistory)) return records;
    const requests = new Map<CodexUsageHistory.CodexUsageHistoryRequest, UsageRecord>();
    for (const record of records) {
      if (record.unresolvedServiceTierTurnId === undefined || record.serviceTier !== undefined)
        continue;
      requests.set(
        {
          sessionId: record.sessionId,
          nativeTurnId: record.unresolvedServiceTierTurnId,
          model: record.model,
        },
        record,
      );
    }
    if (requests.size === 0) return records;
    const resolved = yield* usageHistory.value.resolve([...requests.keys()]).pipe(
      Effect.catchTags({
        CodexUsageHistoryReadError: () =>
          Effect.succeed(
            new Map<
              CodexUsageHistory.CodexUsageHistoryRequest,
              "standard" | "fast" | "ultrafast"
            >(),
          ),
      }),
    );
    const corrections = new Map<UsageRecord, UsageRecord>();
    for (const [request, speed] of resolved) {
      const record = requests.get(request);
      if (record === undefined) continue;
      const { unresolvedServiceTierTurnId: _pending, ...settled } = record;
      corrections.set(record, {
        ...settled,
        speed,
        serviceTier: speed === "fast" ? "priority" : speed === "standard" ? "default" : speed,
        serviceTierSource: "t3Request",
      });
    }
    return corrections.size === 0
      ? records
      : records.map((record) => corrections.get(record) ?? record);
  });

  /** Parses one transcript, reusing the cached result when it is unchanged. */
  const readFileRecords = Effect.fn("UsageService.readFileRecords")(function* (
    file: TranscriptFile,
    provider: UsageProviderKind,
    requestedStartByte: number,
    knownArchiveFingerprint: string | null,
    guardAppend = false,
  ): Effect.fn.Return<{ readonly records: readonly UsageRecord[]; readonly complete: boolean }> {
    const { path: filePath, size, mtimeMs, fileId } = file;
    const archive = filePath.endsWith(".jsonl.zst");
    const archiveFingerprint =
      archive && knownArchiveFingerprint === null
        ? yield* Effect.promise(() => scanStore.readTranscriptPrefixFingerprint(filePath, size))
        : knownArchiveFingerprint;
    const meta = scanStore.meta(filePath);
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      meta &&
      meta.size === size &&
      meta.mtimeMs === mtimeMs &&
      meta.provider === provider &&
      (meta.fileId === undefined || meta.fileId === fileId) &&
      meta.scanCursor === undefined &&
      meta.scanSkippedLines === undefined &&
      meta.scanDiscardingLine !== true &&
      (provider !== "codex" || meta.codexParserCurrent === true) &&
      (!filePath.endsWith(".jsonl.zst") ||
        (archiveFingerprint !== null && meta.prefixFingerprint === archiveFingerprint))
    ) {
      const warm = yield* scanStore.load(filePath);
      if (
        warm !== undefined &&
        (provider !== "codex" || warm.codexState?.providerState !== undefined)
      ) {
        const records = yield* resolveHistoricalTiers(warm.records);
        if (records !== warm.records)
          yield* scanStore.set(filePath, { ...warm, records }, { replaceRecords: true });
        return { records, complete: true };
      }
    }

    // A resumable entry whose row can no longer be read is parsed again
    // from the start rather than appended to nothing.
    const cached = requestedStartByte > 0 ? yield* scanStore.load(filePath) : undefined;
    const appendable =
      cached !== undefined &&
      (provider !== "codex" ||
        (meta?.codexParserCurrent === true && cached.codexState?.providerState !== undefined)) &&
      (archive ||
        !guardAppend ||
        (cached.cursorGuard !== undefined &&
          cached.cursorGuard ===
            (yield* Effect.promise(() =>
              readTranscriptCursorGuard(filePath, requestedStartByte),
            ))));
    const startByte = appendable ? requestedStartByte : 0;
    const parsed = yield* Effect.promise(() =>
      scanStore.readTranscriptRecords(filePath, provider, {
        startByte,
        ...(fileId === undefined ? {} : { fileId }),
        ...(!archive
          ? {
              endByte:
                guardAppend &&
                startByte === 0 &&
                meta !== undefined &&
                meta.scanCursor === undefined &&
                meta.recordCount > 0
                  ? size - 1
                  : Math.min(size - 1, startByte + MAX_TRANSCRIPT_READ_BYTES_PER_FILE - 1),
            }
          : {}),
        sourceSize: size,
        ...(appendable && cached.scanDiscardingLine === true ? { discardPartialLine: true } : {}),
        ...(appendable && provider === "codex" && cached.codexState !== undefined
          ? { codexState: cached.codexState }
          : {}),
      }),
    );
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (parsed === null)
      return { records: (yield* scanStore.load(filePath))?.records ?? [], complete: false };
    if (
      filePath.endsWith(".jsonl.zst") &&
      (archiveFingerprint === null ||
        archiveFingerprint !==
          (yield* Effect.promise(() => scanStore.readTranscriptPrefixFingerprint(filePath, size))))
    )
      return { records: (yield* scanStore.load(filePath))?.records ?? [], complete: false };
    // Stored already de-duplicated within the file, which is 99% of all
    // duplicates. The aggregator still runs the cross-file dedupe pass.
    const parsedRecords = dedupeWithinFile([
      ...(appendable ? cached.records : []),
      ...parsed.records,
    ]);
    const records = yield* resolveHistoricalTiers(parsedRecords);
    const unchangedPrefix =
      appendable && cached.records.every((record, index) => record === records[index]);
    const logicalSize = parsed.decodedSize ?? size;
    const nextByte = Math.min(logicalSize, Math.max(startByte, parsed.nextByte));
    const scanSkippedLines =
      (appendable ? (cached.scanSkippedLines ?? 0) : 0) + parsed.discardedLines;
    const reachedEnd = nextByte >= logicalSize && !parsed.discardingLine;
    const complete = reachedEnd && scanSkippedLines === 0;
    const cursorGuard =
      archive || (provider !== "codex" && provider !== "claude")
        ? null
        : yield* Effect.promise(() => readTranscriptCursorGuard(filePath, nextByte));

    // Written immediately: a later source can exhaust the response budget,
    // and the next request, including after a restart, must resume from this
    // complete-line cursor instead of parsing the chunk again. A file that
    // only grew appends its new records rather than rewriting its history.
    yield* scanStore.set(
      filePath,
      {
        size,
        mtimeMs,
        ...(fileId === undefined ? {} : { fileId }),
        provider,
        records,
        ...(archiveFingerprint === null ? {} : { prefixFingerprint: archiveFingerprint }),
        ...(cursorGuard === null ? {} : { cursorGuard }),
        ...(reachedEnd ? {} : { scanCursor: nextByte }),
        ...(scanSkippedLines === 0 ? {} : { scanSkippedLines }),
        ...(parsed.discardingLine ? { scanDiscardingLine: true } : {}),
        ...(parsed.codexState === undefined ? {} : { codexState: parsed.codexState }),
      },
      { replaceRecords: !unchangedPrefix, append: guardAppend && unchangedPrefix },
    );
    return { records, complete };
  });

  const readSummaryUnlocked = Effect.fn("UsageService.readSummaryUnlocked")(function* (
    input: UsageSummaryInput,
    context: UsageReadContext | undefined,
    progress?: UsageReadProgress,
    batched = false,
  ) {
    // A transcript read late in a pass can reveal that an earlier one, already
    // summed, shares a de-duplication key with it (the same Codex event in two
    // homes). The pass restarts with every key now registered; a read that
    // keeps colliding falls back to per-record aggregation.
    for (let attempt = 1; ; attempt++) {
      const result = yield* readSummaryAttempt(
        input,
        context,
        progress,
        attempt < MAX_INDEXED_READ_ATTEMPTS ? "indexed" : "records",
        batched,
      );
      if (result !== RESTART_READ) return result;
      if (progress !== undefined) {
        progress.sources.length = 0;
        progress.quotaCosts.length = 0;
      }
    }
  });

  const readSummaryAttempt = Effect.fnUntraced(function* (
    input: UsageSummaryInput,
    context: UsageReadContext | undefined,
    progress: UsageReadProgress | undefined,
    mode: "indexed" | "records" | "background",
    batched: boolean,
    settleMs = 0,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    const quotaIntervals = input.quotaIntervals ?? [];
    const quotaProvider = input.quotaProvider ?? "codex";
    if (!batched && !validQuotaIntervals(quotaIntervals, input.sinceDay, input.untilDay)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail:
          "Quota intervals must be ordered, disjoint, and inside the scanned window with two days of padding.",
      });
    }
    const quotaHistory =
      input.includeQuotaHistory || input.quotaHistoryOnly || input.quotaIntervals !== undefined
        ? (progress?.quotaHistory ??
          (yield* Effect.gen(function* () {
            const legacy = yield* readLegacy;
            const current = yield* readCurrent;
            return mergeHistory(legacy, current);
          }).pipe(
            Effect.provideService(Digest.Digest, crypto),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          )))
        : undefined;
    // Claude windows come from the sampler's saved readings, beside Codex's.
    const providerQuotaHistories =
      input.includeQuotaHistory || input.quotaHistoryOnly || input.quotaIntervals !== undefined
        ? (progress?.providerQuotaHistories ?? [
            ...(yield* readClaude),
            ...(yield* readAntigravityQuota(false)),
          ])
        : undefined;
    if (progress !== undefined) {
      progress.quotaHistory = quotaHistory;
      progress.providerQuotaHistories = providerQuotaHistories;
    }
    if (input.quotaHistoryOnly) {
      const finishedAtMs = yield* Clock.currentTimeMillis;
      return {
        contractVersion: Math.min(
          input.clientContractVersion ?? USAGE_CONTRACT_VERSION,
          USAGE_CONTRACT_VERSION,
        ),
        readAt: DateTime.formatIso(DateTime.makeUnsafe(finishedAtMs)),
        timeZone: input.timeZone,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        buckets: [],
        sources: [],
        pricing: {
          status: "unavailable",
          source: "Not requested",
          revision: null,
          fetchedAt: null,
          knownModels: 0,
        },
        scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
        quotaHistory,
        ...(providerQuotaHistories === undefined ? {} : { providerQuotaHistories }),
        quotaCostSnapshots:
          input.quotaIntervals === undefined
            ? quotaCostLedger
            : quotaCostLedger.filter((row) =>
                input.quotaIntervals!.some((interval) => interval.id === row.intervalId),
              ),
      } satisfies UsageSummary;
    }
    const quotaCosts = progress?.quotaCosts ?? [];
    // A usage read has a hard response budget. Use the rates already available
    // at its start and let the regular refresh populate the next read; never let
    // the pricing endpoint consume this scan's budget or change its prices
    // partway through aggregation.
    const scanRateRevision = ratesRevision;
    const scanRates = new Map(rates);
    const scanPricing = pricing();
    yield* Effect.forkDetach(ensureRates().pipe(Effect.withSpan("UsageService.ensureRates")));
    yield* ensureLegacyScanCacheImported;
    const tierJournal = yield* fileSystem
      .readFileString(path.join(config.stateDir, CODEX_TIER_JOURNAL))
      .pipe(Effect.catchCause(() => Effect.succeed("")));
    const tiers = parseCodexTierJournal(tierJournal);
    const fastWindowText = yield* fileSystem
      .readFileString(path.join(config.stateDir, CODEX_FAST_WINDOWS))
      .pipe(Effect.catchCause(() => Effect.succeed("[]")));
    const fastWindows = yield* Effect.try({
      try: () => parseCodexFastWindows(fastWindowText),
      catch: (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: `Invalid local Codex Fast Mode windows: ${String(cause)}`,
        }),
    });

    // The home resolvers ask for `Path` themselves; satisfy them from the
    // instance we already hold so `readSummary` stays context-free.
    if (context === undefined) {
      return yield* Effect.die("A transcript usage read requires its resolved source context.");
    }
    const { settings } = context;
    const { defaultMachine } = context.ownership;
    const retentionCutoffMs =
      settings.usageHistoryRetentionDays === "unlimited"
        ? 0
        : Math.max(0, startedAtMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);
    let dirs = context.dirs;
    const claudeDir = dirs.find((source) => source.provider === "claude" && !source.imported)?.dir;
    if (claudeDir !== undefined) {
      const claudeHome =
        path.basename(path.dirname(claudeDir)) === ".claude"
          ? path.dirname(path.dirname(claudeDir))
          : path.dirname(claudeDir);
      const claudeCandidates = [
        path.join(claudeHome, ".claude", "projects"),
        path.join(claudeHome, "projects"),
      ];
      const existingClaudeRoot = yield* Effect.filter(claudeCandidates, (candidate) =>
        fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false)),
      );
      if (existingClaudeRoot.length === 0) {
        const retainedRoot = scanStore
          .coverageValues()
          .find(
            (entry) => entry.provider === "claude" && claudeCandidates.includes(entry.rootPath),
          )?.rootPath;
        if (retainedRoot !== undefined) {
          dirs = dirs.map((source) =>
            source.provider === "claude" && source.dir === claudeDir
              ? { ...source, dir: retainedRoot }
              : source,
          );
        }
      }
    }
    const repeatedInputEnabled = includeRepeatedInput(input);
    const repeatedInputObservations: RepeatedInputObservation[] = [];
    const repeatedInputGaps: UsageRepeatedInputCoverageGap[] = [];
    let repeatedInputCatalogForScan: RepeatedInputCatalog | null = null;
    const repeatedInputProviderSelected =
      input.providers === undefined || input.providers.includes("codex");
    if (
      repeatedInputEnabled &&
      repeatedInputProviderSelected &&
      dirs.some(({ provider }) => provider === "codex")
    ) {
      const inputRoots = dirs
        .filter(({ provider }) => provider === "codex")
        .flatMap(({ dir }) => {
          const home = path.dirname(dir);
          return [path.join(home, "skills"), path.join(home, "plugins")];
        });
      repeatedInputCatalogForScan = yield* ensureRepeatedInputCatalog(
        inputRoots,
        input.refresh === true,
      );
      repeatedInputGaps.push(...repeatedInputDiscoveryGaps);
    }
    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }
    const background = mode === "background";
    const historyInputs: HistoryFile[] = [];
    const includeIndexedFile = (
      filePath: string,
      source: UsageSource["fingerprint"],
    ): CachedFileMeta | undefined => {
      const meta = scanStore.meta(filePath);
      if (meta !== undefined) historyInputs.push({ path: filePath, source });
      return meta;
    };
    const windowStartMs = background
      ? retentionCutoffMs
      : (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;
    // The index records each file's latest mtime, record, and observation, so
    // a window is filtered without decoding any history it does not need.
    const cacheEntryTouchesWindow = (meta: CachedFileMeta) => meta.latestMs >= windowStartMs;

    const inWindow = usageTimestampFilter({ ...input, ...hourlyWindow });
    const countMalformed = (entry: CachedFile | undefined) =>
      entry?.codexState?.providerState?.malformedRecordTimestamps?.filter(inWindow).length ??
      entry?.codexState?.providerState?.malformedRecords ??
      entry?.malformedRecords ??
      0;
    const ownership = makeUsageOwnership({ ...context.ownership, dirs });
    const belongsToQuotaAccount = (record: UsageOwnershipRecord, dir: string) =>
      quotaIntervals.length > 0 &&
      ownership({ ...record, sourcePath: dir }).account === localAccount;
    const aggregator = new UsageAggregator({
      ownership,
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates: scanRates,
      modelAliases: resolveModelAliases(settings.usageModelAliases),
      rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
      priceOverrides: createOverrideRateTable(settings.usagePriceOverrides),
      ...(input.providers === undefined ? {} : { providers: input.providers }),
      ...(input.runIds === undefined ? {} : { runIds: input.runIds }),
      ...(input.sessionIds === undefined ? {} : { sessionIds: input.sessionIds }),
      ...(input.turnIds === undefined ? {} : { turnIds: input.turnIds }),
      ...(input.groupBy === undefined ? {} : { groupBy: input.groupBy }),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    });
    if (progress !== undefined) progress.aggregator = aggregator;

    // Prices are fixed for the length of a read. An index priced under other
    // rates, overrides, tier corrections or Fast windows is rebuilt.
    const indexRevision = transcriptIndexRevisionOf(
      scanRateRevision,
      scanRates.size,
      [settings.usagePriceOverrides, settings.usageModelAliases],
      tierJournal,
      fastWindowText,
    );
    if (indexRevision !== transcriptIndexRevision) {
      transcriptIndexes.clear();
      staleTranscriptIndexes.clear();
      dedupeKeys.clear();
      transcriptIndexRevision = indexRevision;
    }
    const summedThisRead = new Set<string>();
    const indexRecords = (
      filePath: string,
      size: number,
      mtimeMs: number,
      provider: UsageProviderKind,
      records: readonly UsageRecord[],
      complete: boolean,
    ): TranscriptUsageIndex => {
      const sourcePath = dirs
        .filter(
          (source) =>
            source.provider === provider &&
            (filePath.startsWith(source.dir + path.sep) || filePath === source.dir),
        )
        .sort((a, b) => b.dir.length - a.dir.length)[0]?.dir;
      const index = buildTranscriptUsageIndex(
        records,
        (record) =>
          aggregator.price({
            ...applyCodexServiceTier(record, tiers, fastWindows),
            ...(sourcePath === undefined ? {} : { sourcePath }),
          }),
        (keyHash) => dedupeKeys.isShared(keyHash, filePath),
      );
      for (const stale of dedupeKeys.register(filePath, index.keyHashes)) {
        if (stale !== filePath) staleTranscriptIndexes.add(stale);
      }
      staleTranscriptIndexes.delete(filePath);
      if (complete && !records.some((record) => record.unresolvedServiceTierTurnId !== undefined))
        transcriptIndexes.set(filePath, { size, mtimeMs, provider, index });
      else transcriptIndexes.delete(filePath);
      return index;
    };

    const sources = progress?.sources ?? [];
    const selectedProviders = input.providers === undefined ? null : new Set(input.providers);
    const selectedSessionIds = input.sessionIds === undefined ? null : new Set(input.sessionIds);
    const selectedTurnIds = input.turnIds === undefined ? null : new Set(input.turnIds);
    const activeDirs = dirs.filter(
      ({ provider }) =>
        (batched ||
          input.quotaIntervals === undefined ||
          provider === (input.quotaProvider ?? "codex")) &&
        (selectedProviders === null || selectedProviders.has(provider)),
    );
    const plannedSources = yield* Effect.forEach(
      activeDirs,
      Effect.fnUntraced(function* ({
        provider,
        dir,
        account = context.ownership.defaultAccount,
        machine = defaultMachine,
      }) {
        const volumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
        const exists = yield* fileSystem
          .exists(dir)
          .pipe(Effect.catchCause(() => Effect.succeed(false)));
        if (!exists) return { provider, dir, account, machine, volumeId, exists: false as const };

        const coverageKey = `${provider}\u0000${dir}`;
        const coverage = scanStore.coverage(provider, dir);
        const lastRecentScanAt = recentScanAt.get(coverageKey) ?? 0;
        const plan = planTranscriptScan({
          coverage,
          windowStartMs,
          nowMs: startedAtMs,
          lastRecentScanAtMs: lastRecentScanAt,
          // Every summary read checks the current transcript inventory. The
          // per-file cache still avoids rereading unchanged transcript bytes.
          incrementalScanTtlMs: 0,
          recentTranscriptWindowMs: RECENT_TRANSCRIPT_WINDOW_MS,
          fullScanIntervalMs: FULL_SCAN_INTERVAL_MS,
        });
        const listing = !plan.shouldRefresh
          ? { files: [], complete: true }
          : yield* Effect.promise(() =>
              scanStore.listTranscriptFilesBounded(
                dir,
                plan.scanStartMs,
                provider,
                background ? Number.POSITIVE_INFINITY : MAX_TRANSCRIPT_INVENTORY_DURATION_MS,
              ),
            );
        return {
          provider,
          dir,
          account,
          machine,
          volumeId,
          exists: true as const,
          coverageKey,
          discoveredFiles: listing.files,
          listingComplete: listing.complete,
          ...plan,
        };
      }),
      { concurrency: 8 },
    ).pipe(Effect.withSpan("UsageService.planTranscriptSources"));

    for (const source of plannedSources) {
      const { provider, dir, machine, volumeId } = source;
      const physicalId = yield* physicalSourceId(dir);
      const identity = physicalId === undefined ? {} : { physicalSourceId: physicalId };
      const fingerprint = {
        hostId,
        machine,
        provider,
        resolvedHomePath: dir,
        volumeId,
        ...identity,
      };
      if (!source.exists) {
        const coverage = scanStore.coverage(provider, dir);
        const retainedFiles: Array<readonly [string, CachedFile]> = [];
        for (const [filePath, meta] of scanStore.index()) {
          if (meta.provider !== provider || !cacheEntryTouchesWindow(meta)) continue;
          const relative = path.relative(dir, filePath);
          if (
            relative === ".." ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative)
          ) {
            continue;
          }
          if (background) {
            includeIndexedFile(filePath, {
              ...fingerprint,
              volumeId: coverage?.volumeId ?? volumeId,
            });
            continue;
          }
          const entry = yield* scanStore.load(filePath);
          if (entry !== undefined) retainedFiles.push([filePath, entry]);
        }
        const sessionIds = new Set<string>();
        let scannedFiles = 0;
        const retainedVolumeId = coverage?.volumeId ?? volumeId;
        if (background) {
          scannedFiles = historyInputs.filter(
            (file) => file.source.resolvedHomePath === dir && file.source.provider === provider,
          ).length;
        }
        const quota = new QuotaCostAccumulator(
          provider === quotaProvider && source.account === localAccount ? quotaIntervals : [],
          scanRates,
          createOverrideRateTable(settings.usagePriceOverrides),
          quotaProvider,
          resolveModelAliases(settings.usageModelAliases),
        );
        for (const [, entry] of retainedFiles) {
          if (entry.records.length > 0) scannedFiles += 1;
          if (repeatedInputEnabled && entry.repeatedInputObservations !== undefined) {
            repeatedInputObservations.push(...entry.repeatedInputObservations);
            repeatedInputGaps.push(...(entry.repeatedInputGaps ?? []));
          }
          for (const rawRecord of entry.records) {
            const record = applyCodexServiceTier(rawRecord, tiers, fastWindows);
            if (aggregator.add({ ...record, sourcePath: dir })) {
              if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
              if (belongsToQuotaAccount(record, dir)) quota.add(record);
            }
          }
        }
        for (const { start: _start, end: _end, ...cost } of quota.rows) {
          quotaCosts.push({
            ...cost,
            complete: false,
            fingerprint: {
              hostId,
              provider,
              resolvedHomePath: dir,
              volumeId: retainedVolumeId,
              machine,
              ...identity,
            },
          });
        }
        sources.push({
          fingerprint: {
            hostId,
            provider,
            resolvedHomePath: dir,
            volumeId: retainedVolumeId,
            machine,
            ...identity,
          },
          status: scannedFiles > 0 ? "partial" : "missing",
          scannedFiles,
          skippedFiles: 0,
          malformedRecords: retainedFiles.reduce(
            (sum, [, entry]) => sum + countMalformed(entry),
            0,
          ),
          distinctSessions: sessionIds.size,
          message:
            scannedFiles > 0
              ? "Usage is partial because the transcript directory is unavailable; retained cached transcripts are included."
              : provider === "chatgpt" || provider === "aistudio"
                ? "Configured chat archive directory was not found on this environment."
                : "No transcript directory on this environment.",
        });
        continue;
      }

      const {
        coverageKey,
        discoveredFiles,
        hasCurrentCoverage,
        listingComplete,
        shouldRefresh,
        scanStartMs,
      } = source;
      const filesByPath = new Map<string, TranscriptFile>();

      for (const [filePath, entry] of scanStore.index()) {
        if (entry.provider !== provider || !cacheEntryTouchesWindow(entry)) continue;
        const relative = path.relative(dir, filePath);
        if (
          relative === ".." ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          continue;
        }
        filesByPath.set(filePath, {
          path: filePath,
          size: entry.size,
          mtimeMs: entry.mtimeMs,
          ...(entry.fileId === undefined ? {} : { fileId: entry.fileId }),
        });
      }
      for (const file of discoveredFiles) filesByPath.set(file.path, file);
      const files = [...filesByPath.values()];
      const presentPaths = new Set(discoveredFiles.map((file) => file.path));
      let archiveAuditBytes = 0;
      let archiveAuditDeferred = false;
      const plannedFiles = yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (file) {
          const cached = scanStore.meta(file.path);
          const archive = file.path.endsWith(".jsonl.zst");
          let archiveFingerprint: string | null = null;
          if (
            archive &&
            cached?.prefixFingerprint !== undefined &&
            cached.size === file.size &&
            cached.mtimeMs === file.mtimeMs
          ) {
            const identity =
              file.ctimeMs === undefined
                ? undefined
                : `${file.ctimeMs}:${file.mtimeMs}:${file.size}`;
            const remembered = archiveFingerprints.get(file.path);
            if (!presentPaths.has(file.path)) archiveFingerprint = cached.prefixFingerprint;
            else if (identity !== undefined && remembered?.identity === identity)
              archiveFingerprint = remembered.fingerprint;
            else {
              // Keep serving the last verified row while the background audit works
              // through unchanged archives. Foreground audits verify them immediately.
              if (
                background &&
                identity !== undefined &&
                remembered === undefined &&
                (cached.fileId === undefined || cached.fileId === file.fileId) &&
                cached.scanCursor === undefined &&
                scanStore.meta(file.path.slice(0, -4)) === undefined &&
                archiveAuditBytes >= MAX_COLD_SCAN_BYTES_PER_SOURCE
              ) {
                archiveFingerprint = cached.prefixFingerprint;
                archiveAuditDeferred = true;
              } else {
                archiveAuditBytes += file.size;
                archiveFingerprint = yield* Effect.promise(() =>
                  scanStore.readTranscriptPrefixFingerprint(file.path, file.size),
                );
                if (identity !== undefined && archiveFingerprint !== null)
                  archiveFingerprints.set(file.path, { identity, fingerprint: archiveFingerprint });
              }
            }
          }
          const archiveMatches =
            !archive ||
            (archiveFingerprint !== null && cached?.prefixFingerprint === archiveFingerprint);
          const unavailable =
            listingComplete &&
            shouldRefresh &&
            !presentPaths.has(file.path) &&
            cached !== undefined &&
            (cached.scanCursor !== undefined ||
              cached.scanSkippedLines !== undefined ||
              (provider === "codex" && !cached.codexParserCurrent)) &&
            !(yield* fileSystem.exists(file.path).pipe(Effect.orElseSucceed(() => true)));
          const warm =
            cached !== undefined &&
            cached.size === file.size &&
            cached.mtimeMs === file.mtimeMs &&
            cached.provider === provider &&
            (cached.fileId === undefined || cached.fileId === file.fileId) &&
            cached.scanCursor === undefined &&
            cached.scanSkippedLines === undefined &&
            cached.scanDiscardingLine !== true &&
            archiveMatches &&
            (provider !== "codex" || cached.codexParserCurrent === true);
          const resumePartial =
            cached !== undefined &&
            (provider !== "codex" || cached.codexParserCurrent === true) &&
            cached.provider === provider &&
            archiveMatches &&
            cached.scanCursor !== undefined &&
            ((cached.size === file.size && cached.mtimeMs === file.mtimeMs) ||
              (background && !archive && file.size > cached.size));
          const resumeByte = resumePartial ? cached!.scanCursor! : cached?.size;
          const appendable =
            !warm &&
            cached !== undefined &&
            cached.fileId === file.fileId &&
            resumeByte !== undefined &&
            resumeByte > 0 &&
            (resumePartial ||
              (!archive && cached.scanCursor === undefined && file.size > cached.size)) &&
            (resumePartial || cached.provider === provider) &&
            (provider === "claude" ||
              (provider === "codex" &&
                cached.hasCodexState &&
                cached.codexParserCurrent === true)) &&
            ((archive && resumePartial) ||
              cached.scanDiscardingLine === true ||
              (yield* Effect.promise(() => transcriptCursorIsLineBoundary(file.path, resumeByte))));
          const startByte = warm ? file.size : appendable ? resumeByte : 0;
          const parserMatches = cached?.repeatedInputVersion === REPEATED_INPUT_CACHE_VERSION;
          const repeatedInputWarm =
            repeatedInputEnabled &&
            provider === "codex" &&
            warm &&
            parserMatches &&
            cached?.hasRepeatedInput === true;
          const repeatedInputAppendable =
            repeatedInputEnabled &&
            provider === "codex" &&
            !archive &&
            !warm &&
            parserMatches &&
            cached !== undefined &&
            cached.provider === provider &&
            cached.hasRepeatedInput &&
            cached.fileId === file.fileId &&
            file.size > cached.size &&
            cached.prefixFingerprint !== undefined &&
            (yield* Effect.promise(() =>
              transcriptAppendIsSafe(file.path, {
                offset: cached.size,
                prefixFingerprint: cached.prefixFingerprint!,
              }),
            ));
          const repeatedInputStartByte =
            !repeatedInputEnabled || provider !== "codex"
              ? file.size
              : repeatedInputWarm
                ? file.size
                : repeatedInputAppendable
                  ? cached!.size
                  : 0;
          return {
            ...file,
            unavailable,
            startByte,
            repeatedInputStartByte,
            repeatedInputWarm,
            repeatedInputAppendable,
            archiveFingerprint,
            warm,
          };
        }),
        { concurrency: 16 },
      ).pipe(Effect.withSpan("UsageService.planTranscriptFiles"));
      const selection = selectTranscriptFilesForScan(
        plannedFiles,
        // Ordinary reads consume one chunk, regardless of the remaining file size.
        (file) =>
          file.unavailable
            ? 0
            : Math.max(
                file.path.endsWith(".jsonl.zst")
                  ? file.warm
                    ? 0
                    : file.size
                  : Math.min(file.size - file.startByte, MAX_TRANSCRIPT_READ_BYTES_PER_FILE),
                file.size - file.repeatedInputStartByte,
              ),
        MAX_COLD_SCAN_BYTES_PER_SOURCE,
        background ? (file) => backgroundAttempts.get(file.path) ?? 0 : undefined,
      );
      if (background) {
        for (const file of selection.files) {
          if (!file.warm) backgroundAttempts.set(file.path, startedAtMs);
          else backgroundAttempts.delete(file.path);
        }
      }
      if (repeatedInputEnabled && provider === "codex" && selection.deferredFiles > 0) {
        // The ordinary Usage scan may intentionally defer cold files to keep a
        // long-range request responsive. Repeated-input attribution must make
        // that boundary visible instead of presenting a complete-looking
        // aggregate from the subset that happened to fit the budget.
        repeatedInputGaps.push({
          reason: "unattributed",
          count: selection.deferredFiles,
          message:
            "Some Codex transcript files were deferred before repeated-input attribution could inspect them.",
        });
      }

      const selectedPaths = new Set(selection.files.map((file) => file.path));
      const settled = (file: TranscriptFile) =>
        settleMs === 0 || startedAtMs - file.mtimeMs >= settleMs;
      let scannedFiles = 0;
      let skippedFiles = selection.deferredFiles;
      let incompleteFiles = 0;
      let unavailableFiles = 0;
      // Distinct per directory. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      const quota = new QuotaCostAccumulator(
        provider === quotaProvider && source.account === localAccount ? quotaIntervals : [],
        scanRates,
        createOverrideRateTable(settings.usagePriceOverrides),
        quotaProvider,
        resolveModelAliases(settings.usageModelAliases),
      );
      const indexed: {
        readonly file: (typeof selection.files)[number];
        index: TranscriptUsageIndex;
      }[] = [];
      // Records read by this pass, so an index another transcript made stale is
      // rebuilt without decoding the transcript again.
      const readRecords = new Map<string, { records: readonly UsageRecord[]; complete: boolean }>();

      const suppressedArchives = new Set<string>();
      const supersededOriginals = new Set<string>();
      const duplicateArchives = new Set<string>();
      for (const file of selection.files) {
        if (!file.path.endsWith(".jsonl.zst") || file.unavailable || (background && !settled(file)))
          continue;
        const original = file.path.slice(0, -4);
        if (presentPaths.has(original)) {
          duplicateArchives.add(file.path);
          continue;
        }
        if (background && file.warm && scanStore.meta(original) === undefined) continue;
        if (!file.warm) transcriptIndexes.delete(file.path);
        const read = yield* readFileRecords(
          file,
          provider,
          file.startByte,
          file.archiveFingerprint,
        );
        readRecords.set(file.path, read);
        if (
          !listingComplete ||
          presentPaths.has(original) ||
          scanStore.meta(original) === undefined
        )
          continue;
        const exists = yield* fileSystem.exists(original).pipe(Effect.orElseSucceed(() => true));
        if (exists) continue;
        if (!read.complete) suppressedArchives.add(file.path);
        else {
          supersededOriginals.add(original);
          yield* scanStore.delete(original);
          transcriptIndexes.delete(original);
          staleTranscriptIndexes.delete(original);
          dedupeKeys.remove(original);
        }
      }

      for (const file of background ? plannedFiles : selection.files) {
        if (
          supersededOriginals.has(file.path) ||
          duplicateArchives.has(file.path) ||
          (background &&
            file.path.endsWith(".jsonl.zst") &&
            presentPaths.has(file.path.slice(0, -4)))
        )
          continue;
        if (suppressedArchives.has(file.path)) {
          incompleteFiles += 1;
          continue;
        }
        if (!presentPaths.has(file.path) && scanStore.meta(file.path) === undefined) continue;
        if (background) {
          if (file.unavailable) {
            unavailableFiles += 1;
          } else if (!file.warm && !settled(file)) {
            incompleteFiles += 1;
          } else if (!file.warm && !readRecords.has(file.path) && selectedPaths.has(file.path)) {
            transcriptIndexes.delete(file.path);
            const read = yield* readFileRecords(
              file,
              provider,
              file.startByte,
              file.archiveFingerprint,
              true,
            );
            if (!read.complete && scanStore.meta(file.path)?.scanCursor === undefined)
              incompleteFiles += 1;
          }
          const indexedFile = includeIndexedFile(file.path, fingerprint);
          if (indexedFile !== undefined) {
            if (indexedFile.recordCount > 0) scannedFiles += 1;
            if (indexedFile.scanCursor !== undefined) incompleteFiles += 1;
          }
          yield* Effect.yieldNow;
          continue;
        }
        if (file.unavailable) {
          const cached = yield* scanStore.load(file.path);
          if (cached !== undefined) {
            unavailableFiles += 1;
            if (!repeatedInputEnabled && mode === "indexed") {
              readRecords.set(file.path, { records: cached.records, complete: false });
              indexed.push({
                file,
                index: indexRecords(
                  file.path,
                  file.size,
                  file.mtimeMs,
                  provider,
                  cached.records,
                  false,
                ),
              });
            } else {
              for (const rawRecord of cached.records) {
                const record = applyCodexServiceTier(rawRecord, tiers, fastWindows);
                if (aggregator.add({ ...record, sourcePath: dir })) {
                  if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
                  if (belongsToQuotaAccount(record, dir)) quota.add(record);
                }
              }
            }
            continue;
          }
        }
        // An unchanged transcript whose newest usage predates the window has
        // nothing to contribute; its index row says so without decoding it.
        const stored = scanStore.meta(file.path);
        if (
          !repeatedInputEnabled &&
          stored !== undefined &&
          (stored.fileId === undefined || stored.fileId === file.fileId) &&
          stored.size === file.size &&
          stored.mtimeMs === file.mtimeMs &&
          stored.provider === provider &&
          stored.scanCursor === undefined &&
          stored.scanSkippedLines === undefined &&
          stored.scanDiscardingLine !== true &&
          (!file.path.endsWith(".jsonl.zst") || file.warm) &&
          stored.latestMs < windowStartMs
        ) {
          if (stored.recordCount > 0) scannedFiles += 1;
          else skippedFiles += 1;
          continue;
        }
        if (!repeatedInputEnabled && mode === "indexed") {
          const held = transcriptIndexes.get(file.path);
          if (
            file.warm &&
            held !== undefined &&
            held.size === file.size &&
            held.mtimeMs === file.mtimeMs &&
            held.provider === provider &&
            !staleTranscriptIndexes.has(file.path)
          ) {
            indexed.push({ file, index: held.index });
            continue;
          }
          const fileRead =
            readRecords.get(file.path) ??
            (yield* readFileRecords(file, provider, file.startByte, file.archiveFingerprint));
          if (!fileRead.complete) incompleteFiles += 1;
          readRecords.set(file.path, fileRead);
          indexed.push({
            file,
            index: indexRecords(
              file.path,
              file.size,
              file.mtimeMs,
              provider,
              fileRead.records,
              fileRead.complete,
            ),
          });
          continue;
        }
        // Repeated-input attribution reads the prior entry's observations and
        // parser state; ordinary scans never decode it here.
        const cachedBefore = repeatedInputEnabled ? yield* scanStore.load(file.path) : undefined;
        const fileRead =
          readRecords.get(file.path) ??
          (yield* readFileRecords(file, provider, file.startByte, file.archiveFingerprint));
        const { records } = fileRead;
        if (!fileRead.complete) incompleteFiles += 1;
        if (repeatedInputEnabled && provider === "codex") {
          const repeatedWarm = file.repeatedInputWarm;
          const appendable = file.repeatedInputAppendable;
          let nextObservations = repeatedWarm ? cachedBefore?.repeatedInputObservations : undefined;
          let nextGaps = repeatedWarm ? cachedBefore?.repeatedInputGaps : undefined;
          let nextActiveSources = repeatedWarm
            ? cachedBefore?.repeatedInputActiveSources
            : undefined;
          if (!repeatedWarm) {
            const repeatedStartByte = file.repeatedInputStartByte;
            const parserState = appendable
              ? repeatedInputParserStateForCached(cachedBefore!, null, hostId)
              : undefined;
            const parsed = yield* Effect.promise(() =>
              readRepeatedInputRecords(file.path, {
                startByte: repeatedStartByte,
                ...(file.path.endsWith(".jsonl.zst") ? {} : { endByte: file.size - 1 }),
                catalog: repeatedInputCatalogForScan ?? undefined,
                maxPayloadBytes: 4 * 1024 * 1024,
                project: null,
                environment: hostId,
                ...(parserState === undefined ? {} : { parserState }),
              }),
            );
            nextObservations =
              parsed === null
                ? []
                : appendable
                  ? dedupeRepeatedInputObservations([
                      ...(cachedBefore?.repeatedInputObservations ?? []),
                      ...parsed.observations,
                    ])
                  : dedupeRepeatedInputObservations(parsed.observations);
            nextGaps = parsed?.gaps ?? [
              {
                reason: "unavailable" as const,
                count: 1,
                message: "The Codex transcript could not be read for repeated-input attribution.",
              },
            ];
            nextActiveSources = parsed?.parserState.activeSources ?? [];
          }
          nextObservations = attachRepeatedInputUsage(nextObservations ?? [], records);
          repeatedInputObservations.push(...(nextObservations ?? []));
          repeatedInputGaps.push(...(nextGaps ?? []));
          const entry = repeatedWarm ? undefined : yield* scanStore.load(file.path);
          if (entry !== undefined) {
            const prefixFingerprint = yield* Effect.promise(() =>
              scanStore.readTranscriptPrefixFingerprint(file.path, file.size),
            );
            yield* scanStore.set(file.path, {
              ...entry,
              ...(prefixFingerprint === null ? {} : { prefixFingerprint }),
              repeatedInputObservations: nextObservations ?? [],
              repeatedInputGaps: nextGaps ?? [],
              repeatedInputActiveSources: nextActiveSources ?? [],
              repeatedInputVersion: REPEATED_INPUT_CACHE_VERSION,
            });
          }
        } else if (repeatedInputEnabled && cachedBefore?.repeatedInputObservations !== undefined) {
          // Only Codex transcript payloads are currently attributable. Do not
          // accidentally expose observations from a provider that shares a path.
          repeatedInputObservations.push(...cachedBefore.repeatedInputObservations);
          repeatedInputGaps.push(...(cachedBefore.repeatedInputGaps ?? []));
        }
        if (records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        for (const rawRecord of records) {
          const record = applyCodexServiceTier(rawRecord, tiers, fastWindows);
          // Only sessions that contributed in-window count: the mtime slack
          // admits boundary files whose records fall outside the range.
          if (aggregator.add({ ...record, sourcePath: dir })) {
            if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
            if (belongsToQuotaAccount(record, dir)) quota.add(record);
          }
        }
      }

      // A transcript read above may share a key with one indexed earlier. Its
      // index folded that record into sums, so rebuild it before summing.
      for (const entry of indexed) {
        if (!staleTranscriptIndexes.has(entry.file.path)) continue;
        const read = readRecords.get(entry.file.path) ?? {
          records: (yield* scanStore.load(entry.file.path))?.records ?? [],
          complete: true,
        };
        entry.index = indexRecords(
          entry.file.path,
          entry.file.size,
          entry.file.mtimeMs,
          provider,
          read.records,
          read.complete,
        );
      }
      for (const stale of staleTranscriptIndexes) {
        if (summedThisRead.has(stale)) return RESTART_READ;
      }
      const { sinceTimeMs: windowSinceMs, untilTimeMs: windowUntilMs } = aggregator.window();
      for (const { file, index } of indexed) {
        summedThisRead.add(file.path);
        if (index.recordCount === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        for (const group of index.groups) {
          if (!aggregator.addGroup(group)) continue;
          if (group.sessionId.length > 0) sessionIds.add(group.sessionId);
          if (belongsToQuotaAccount(group, dir))
            quota.addGroup(group, windowSinceMs, windowUntilMs);
        }
        // Keys another transcript also holds resolve in file order, first copy wins.
        for (const priced of index.shared) {
          if (!aggregator.addPriced(priced)) continue;
          if (priced.record.sessionId.length > 0) sessionIds.add(priced.record.sessionId);
          if (belongsToQuotaAccount(priced.record, dir)) quota.addPriced(priced);
        }
      }

      let malformedRecords = 0;
      if (provider === "codex") {
        for (const file of selection.files) {
          if (scanStore.meta(file.path)?.malformedRecords) {
            malformedRecords += countMalformed(yield* scanStore.load(file.path));
          }
        }
      }
      const scanCompleted =
        !archiveAuditDeferred &&
        listingComplete &&
        unavailableFiles === 0 &&
        selection.deferredFiles === 0 &&
        selection.files.every((file) => {
          if (supersededOriginals.has(file.path) || duplicateArchives.has(file.path)) return true;
          const cached = scanStore.meta(file.path);
          return (
            cached !== undefined &&
            cached.size === file.size &&
            cached.mtimeMs === file.mtimeMs &&
            cached.provider === provider &&
            (cached.fileId === undefined || cached.fileId === file.fileId) &&
            cached.scanCursor === undefined &&
            cached.scanSkippedLines === undefined &&
            cached.scanDiscardingLine === undefined &&
            (provider !== "codex" || cached.codexParserCurrent === true)
          );
        });
      if (shouldRefresh && scanCompleted) {
        recentScanAt.set(coverageKey, startedAtMs);
        const existingCoverage = scanStore.coverage(provider, dir);
        // A successful narrow audit cannot move the start of wider coverage forward.
        if (
          !hasCurrentCoverage &&
          (existingCoverage === undefined || scanStartMs <= existingCoverage.sinceMs)
        ) {
          yield* scanStore.setCoverage({
            provider,
            rootPath: dir,
            sinceMs: scanStartMs,
            scannedAtMs: startedAtMs,
            volumeId,
          });
        } else if (existingCoverage !== undefined && existingCoverage.volumeId !== volumeId) {
          yield* scanStore.setCoverage({ ...existingCoverage, volumeId });
        }
      }

      for (const { start: _start, end: _end, ...cost } of quota.rows) {
        quotaCosts.push({
          ...cost,
          complete: scanCompleted,
          fingerprint: { hostId, provider, resolvedHomePath: dir, volumeId, machine, ...identity },
        });
      }
      sources.push({
        fingerprint,
        status:
          !scanCompleted || malformedRecords > 0
            ? "partial"
            : (provider === "chatgpt" || provider === "aistudio") && scannedFiles === 0
              ? "missing"
              : "ok",
        scannedFiles,
        skippedFiles,
        malformedRecords,
        distinctSessions: sessionIds.size,
        message:
          malformedRecords > 0
            ? `${malformedRecords} malformed or inconsistent usage records were skipped.`
            : archiveAuditDeferred
              ? "Stored usage is included while previously indexed archives are verified."
              : !listingComplete
                ? "Usage is partial because the transcript inventory exceeded its response budget."
                : incompleteFiles > 0
                  ? `Usage is partial while ${incompleteFiles} transcript ${incompleteFiles === 1 ? "is" : "files are"} indexed in complete-line chunks.`
                  : selection.deferredFiles > 0
                    ? `Usage is partial while the transcript cache warms; ${selection.deferredFiles} older or oversized transcript files were deferred.`
                    : unavailableFiles > 0
                      ? `Usage is partial because ${unavailableFiles} cached transcripts need rescanning but no longer have source files. Retained usage is included; missing usage cannot be recovered.`
                      : provider === "aistudio"
                        ? "AI Studio exports use exact chunk counts and source message dates when present. Older exports without createTime remain on their downloaded-file date; per-turn input context is reconstructed and copied branch prefixes are counted once."
                        : provider === "chatgpt"
                          ? scannedFiles === 0
                            ? "ChatGPT import is ready; no conversations.json export has been downloaded yet."
                            : "ChatGPT exports contain message dates but no token ledger; token counts and API-equivalent cost are estimated from chat text."
                          : null,
      });
    }

    yield* settingsService
      .withSettingsSnapshot((current) =>
        Effect.gen(function* () {
          if (
            current.usageHistoryRetentionDays === settings.usageHistoryRetentionDays &&
            retentionCutoffMs > 0
          ) {
            yield* scanStore.prune(retentionCutoffMs);
          }
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: "Cannot check usage retention.",
              cause,
            }),
        ),
      );
    for (const filePath of transcriptIndexes.keys()) {
      if (scanStore.meta(filePath) !== undefined) continue;
      transcriptIndexes.delete(filePath);
      staleTranscriptIndexes.delete(filePath);
      dedupeKeys.remove(filePath);
    }
    const recordedAt = DateTime.formatIso(DateTime.makeUnsafe(startedAtMs));
    for (const cost of quotaCosts) {
      const interval = quotaIntervals.find((candidate) => candidate.id === cost.intervalId);
      const first = quotaHistory?.samples.find(
        (sample) => sample.observedAt === interval?.sinceTime,
      );
      const last = quotaHistory?.samples.find(
        (sample) => sample.observedAt === interval?.untilTime,
      );
      if (!interval || !isWholeQuotaWindow(input) || /^(api-pace:|compare:)/.test(interval.id))
        continue;
      const next = upsertQuotaCostLedger(
        quotaCostLedger,
        cost,
        cost.fingerprint,
        {
          ...interval,
          firstRemainingPercent: first?.remainingPercent ?? 100,
          lastRemainingPercent: last?.remainingPercent ?? 100,
          resetsAt: first?.resetsAt ?? interval.untilTime,
          ...(!first || !last ? { estimatedFromTranscripts: true } : {}),
        },
        recordedAt,
      );
      if (next !== quotaCostLedger) {
        quotaCostLedger = next;
        quotaCostLedgerDirty = true;
      }
    }
    // Ledger persistence is derived work. Wake the permanent consumer without
    // making the response wait for the write.
    if (quotaCostLedgerDirty) yield* Queue.offer(persistQueue, undefined);

    const legacyVersion = input.clientContractVersion ?? USAGE_CONTRACT_VERSION;
    const additionalProviders =
      input.quotaIntervals !== undefined && !batched
        ? []
        : (input.providers ??
          (legacyVersion < 8
            ? (["grok", ...(legacyVersion >= 6 ? ["opencode"] : [])] as UsageProviderKind[])
            : undefined));
    const repeatedDayAt = makeDayFormatter(input.timeZone);
    const providerScans = yield* readProviderUsage({
      settings,
      windowStartMs,
      ...(background
        ? {}
        : {
            inWindow: (timestamp: number) => {
              const day = repeatedDayAt(timestamp);
              return day >= input.sinceDay && day <= input.untilDay;
            },
          }),
      retentionCutoffMs,
      awaitRefresh: input.awaitRefresh === true,
      ...(additionalProviders === undefined ? {} : { providers: additionalProviders }),
    });
    for (const scan of providerScans) {
      if (
        !batched &&
        input.quotaIntervals !== undefined &&
        scan.provider !== (input.quotaProvider ?? "codex")
      )
        continue;
      const sourceId = scan.refreshing ? undefined : yield* physicalSourceId(scan.dir);
      const fingerprint = {
        hostId: scan.hostId ?? hostId,
        machine: scan.hostId ?? defaultMachine,
        provider: scan.provider,
        resolvedHomePath: scan.dir,
        volumeId: scan.volumeId ?? (yield* Effect.promise(() => readDirectoryVolumeId(scan.dir))),
        ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
      };
      const sessions = new Set<string>();
      for (const file of scan.files ?? []) {
        if (background) {
          historyInputs.push({
            path: file.path,
            source: fingerprint,
            records: file.records,
          });
          continue;
        }
        for (const record of file.records) {
          if (
            aggregator.add({ ...record, nativeSessionId: record.sessionId, sourcePath: scan.dir })
          )
            sessions.add(record.sessionId);
        }
      }
      sources.push({
        fingerprint,
        status:
          scan.status === "failed" || scan.status === "partial"
            ? scan.status
            : scan.files === null
              ? "missing"
              : "ok",
        scannedFiles: scan.files?.length ?? 0,
        skippedFiles: 0,
        malformedRecords: scan.malformedRecords,
        distinctSessions: sessions.size,
        message: scan.message ?? null,
        ...(scan.refreshing === undefined ? {} : { refreshing: scan.refreshing }),
      });
    }
    const requests = yield* accessRequests(settings);
    if (background) {
      const id = ++nextHistoryId;
      yield* scanStore.updateHistory(
        id,
        historyInputs,
        indexRevision,
        {
          sinceDay: input.sinceDay,
          untilDay: input.untilDay,
          timeZone: input.timeZone,
          rates: scanRates,
          priceOverrides: settings.usagePriceOverrides,
          modelAliases: settings.usageModelAliases,
          tiers,
          fastWindows,
          ownership: { ...context.ownership, dirs },
        },
        input.providers,
      );
      historySnapshot = {
        id,
        sources:
          input.providers === undefined
            ? sources
            : [
                ...(historySnapshot?.sources ?? []).filter(
                  (source) => !input.providers!.includes(source.fingerprint.provider),
                ),
                ...sources,
              ],
        dirs,
        allowLegacyQuotaCosts: [...context.ownership.workerAccounts.values()].every(
          (account) => account === localAccount,
        ),
        readAt: DateTime.formatIso(yield* DateTime.now),
        pricing: scanPricing,
        accessRequests: requests,
        accessRevision: usageAccessRevision(settings, hostPlatform),
        priceOverrides: settings.usagePriceOverrides,
        modelAliases: settings.usageModelAliases,
        rates: scanRates,
      };
    }
    const aggregated = aggregator.finish();
    const unlisted = [
      ...new Set(
        aggregated.buckets
          .filter(
            (bucket) =>
              bucket.unpricedRecords > 0 &&
              !checkedUnlistedModels.has(bucket.model) &&
              isUnlistedModel(scanRates, bucket.model),
          )
          .map((bucket) => bucket.model),
      ),
    ];
    if (unlisted.length > 0 && scanRateRevision !== null) {
      yield* Effect.forkDetach(
        Effect.gen(function* () {
          yield* ensureRates(true);
          if (
            ratesFetchedAtMs !== null &&
            (yield* Clock.currentTimeMillis) - ratesFetchedAtMs < RATES_REFRESH_FLOOR_MS
          ) {
            for (const model of unlisted) checkedUnlistedModels.add(model);
          }
        }),
      );
    }
    const readAt = yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;
    const repeatedInput = repeatedInputEnabled
      ? mapRepeatedInputSummary(
          aggregateRepeatedInputObservations(
            repeatedInputObservations.filter((observation) => {
              if (selectedSessionIds !== null && !selectedSessionIds.has(observation.sessionId)) {
                return false;
              }
              if (
                selectedTurnIds !== null &&
                (observation.turnId === null || !selectedTurnIds.has(observation.turnId))
              ) {
                return false;
              }
              if (
                hourlyWindow !== null &&
                (observation.observedAtMs < hourlyWindow.sinceTimeMs ||
                  observation.observedAtMs >= hourlyWindow.untilTimeMs)
              ) {
                return false;
              }
              const day = repeatedDayAt(observation.observedAtMs);
              return day >= input.sinceDay && day <= input.untilDay;
            }),
            {
              rates: scanRates,
              priceOverrides: createOverrideRateTable(settings.usagePriceOverrides),
              dayAt: repeatedDayAt,
              coverageGaps: repeatedInputGaps,
              catalog: repeatedInputCatalogForScan?.sources ?? [],
            },
          ),
        )
      : undefined;
    const clientContractVersion = input.clientContractVersion ?? USAGE_CONTRACT_VERSION;
    const supportsOpenCode = clientContractVersion >= 6;
    const supportsImports = clientContractVersion >= 7;
    const supportsProvider = (provider: UsageProviderKind) =>
      (provider !== "opencode" || supportsOpenCode) &&
      ((provider !== "chatgpt" && provider !== "aistudio") || supportsImports) &&
      (!["cursor", "antigravity", "pi"].includes(provider) || clientContractVersion >= 8);

    return {
      contractVersion: supportsImports
        ? Math.min(clientContractVersion, USAGE_CONTRACT_VERSION)
        : supportsOpenCode
          ? 6
          : 5,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets.filter((bucket) => supportsProvider(bucket.provider)),
      sources: sources.filter((source) => supportsProvider(source.fingerprint.provider)),
      pricing: scanPricing,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(repeatedInput === undefined ? {} : { repeatedInput }),
      ...(quotaHistory === undefined ? {} : { quotaHistory }),
      ...(providerQuotaHistories === undefined ? {} : { providerQuotaHistories }),
      ...(input.quotaIntervals === undefined ? {} : { quotaCosts }),
      ...(input.quotaIntervals === undefined
        ? { quotaCostSnapshots: isWholeQuotaWindow(input) ? quotaCostLedger : [] }
        : {
            quotaCostSnapshots: quotaCostLedger.filter((row) =>
              input.quotaIntervals!.some((interval) => interval.id === row.intervalId),
            ),
          }),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      accessRequests: requests,
    } satisfies UsageSummary;
  });

  // A cache miss is decided from mutable per-file state. Serializing summary
  // scans makes that decision single-flight: a second window waits for the
  // first scan to persist its newly warm files instead of parsing them again.
  const repeatedAwareSummaryCacheKey = (
    input: UsageSummaryInput,
    priceOverrides: Readonly<Record<string, unknown>> | undefined,
    modelAliases: Readonly<Record<string, string>>,
  ): string => {
    const base = usageSummaryCacheKey(input, priceOverrides);
    return JSON.stringify([
      base,
      modelAliases,
      ratesRevision,
      includeRepeatedInput(input),
      input.modelFilter ?? null,
    ]);
  };

  const partialSummaryAtDeadline = Effect.fn("UsageService.partialSummaryAtDeadline")(function* (
    input: UsageSummaryInput,
    startedAtMs: number,
    dirs: readonly UsageDir[],
    progress: UsageReadProgress,
  ) {
    const finishedAtMs = yield* Clock.currentTimeMillis;
    const selectedProviders = input.providers === undefined ? null : new Set(input.providers);
    const completedSources = progress.sources;
    const completedPaths = new Set(
      completedSources.map(
        (source) => `${source.fingerprint.provider}\u0000${source.fingerprint.resolvedHomePath}`,
      ),
    );
    const unfinishedSources = dirs
      .filter(
        ({ provider }) =>
          (input.quotaIntervals === undefined || provider === (input.quotaProvider ?? "codex")) &&
          (selectedProviders === null || selectedProviders.has(provider)),
      )
      .filter(({ provider, dir }) => !completedPaths.has(`${provider}\u0000${dir}`))
      .map(
        ({ provider, dir }) =>
          (progress.pendingSources.find(
            (source) =>
              source.fingerprint.provider === provider &&
              source.fingerprint.resolvedHomePath === dir,
          ) ?? {
            fingerprint: {
              hostId,
              provider,
              resolvedHomePath: dir,
              volumeId: "",
            },
            status: "partial" as const,
            scannedFiles: 0,
            skippedFiles: 0,
            malformedRecords: 0,
            distinctSessions: 0,
            message:
              "Usage is partial because its response budget expired before this source finished.",
          }) satisfies UsageSource,
      )
      .map((source) =>
        source.status === "missing" ? source : { ...source, refreshing: true as const },
      );
    const clientContractVersion = input.clientContractVersion ?? USAGE_CONTRACT_VERSION;
    const supportsOpenCode = clientContractVersion >= 6;
    const supportsImports = clientContractVersion >= 7;
    const supportsProvider = (provider: UsageProviderKind) =>
      (provider !== "opencode" || supportsOpenCode) &&
      ((provider !== "chatgpt" && provider !== "aistudio") || supportsImports) &&
      (!["cursor", "antigravity", "pi"].includes(provider) || clientContractVersion >= 8);
    const buckets = progress.aggregator?.finish().buckets ?? [];
    return {
      contractVersion: supportsImports
        ? Math.min(clientContractVersion, USAGE_CONTRACT_VERSION)
        : supportsOpenCode
          ? 6
          : 5,
      readAt: DateTime.formatIso(DateTime.makeUnsafe(finishedAtMs)),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: buckets.filter((bucket) => supportsProvider(bucket.provider)),
      sources: [...completedSources, ...unfinishedSources].filter((source) =>
        supportsProvider(source.fingerprint.provider),
      ),
      pricing: pricing(),
      ...(progress.quotaHistory === undefined ? {} : { quotaHistory: progress.quotaHistory }),
      ...(progress.providerQuotaHistories === undefined
        ? {}
        : { providerQuotaHistories: progress.providerQuotaHistories }),
      ...(input.quotaIntervals === undefined
        ? { quotaCostSnapshots: isWholeQuotaWindow(input) ? quotaCostLedger : [] }
        : {
            quotaCosts: progress.quotaCosts,
            quotaCostSnapshots: quotaCostLedger.filter((row) =>
              input.quotaIntervals!.some((interval) => interval.id === row.intervalId),
            ),
          }),
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
    } satisfies UsageSummary;
  });

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    requested: UsageSummaryInput,
  ) {
    const { modelFilter: requestedFilter, ifRevision: _ifRevision, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const startedAtMs = yield* Clock.currentTimeMillis;
    let resolvedDirs: readonly UsageDir[] = [];
    let progress: UsageReadProgress = {
      sources: [],
      pendingSources: [],
      quotaCosts: [],
      quotaHistory: undefined,
      providerQuotaHistories: undefined,
      aggregator: undefined,
    };
    let savedCosts: UsageQuotaCost[] = [];
    const withSavedCosts = (summary: UsageSummary): UsageSummary => ({
      ...summary,
      quotaCosts:
        input.quotaIntervals === undefined
          ? undefined
          : [
              ...savedCosts,
              ...(summary.quotaCosts ?? []).filter(
                (cost) =>
                  !savedCosts.some(
                    (saved) =>
                      saved.intervalId === cost.intervalId &&
                      quotaCostLedgerKey(saved.fingerprint, "") ===
                        quotaCostLedgerKey(cost.fingerprint, ""),
                  ),
              ),
            ],
      quotaCostSnapshots: !isWholeQuotaWindow(input)
        ? []
        : [
            ...(summary.quotaCostSnapshots ?? []),
            ...savedCosts.flatMap((cost) => {
              const row = quotaCostLedger.find(
                (row) =>
                  quotaCostLedgerKey(row.fingerprint, "") ===
                    quotaCostLedgerKey(cost.fingerprint, "") &&
                  row.sinceTime ===
                    input.quotaIntervals?.find((interval) => interval.id === cost.intervalId)
                      ?.sinceTime &&
                  row.untilTime ===
                    input.quotaIntervals?.find((interval) => interval.id === cost.intervalId)
                      ?.untilTime,
              );
              return row ? [{ ...row, intervalId: cost.intervalId }] : [];
            }),
          ],
    });
    const runRead = Effect.gen(function* () {
      const read = Effect.gen(function* () {
        if (input.sinceDay > input.untilDay) {
          return yield* new UsageReadError({
            reason: "invalidWindow",
            detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
          });
        }
        if (input.quotaHistoryOnly) {
          if (input.refresh) yield* readSettings;
          return yield* readSummaryUnlocked(input, undefined, progress);
        }
        yield* ensureCachedRates;
        const context = yield* resolveReadContext();
        const allowLegacyQuotaCosts = [...context.ownership.workerAccounts.values()].every(
          (account) => account === localAccount,
        );
        resolvedDirs = context.dirs;
        const key = encodeBatchKey([
          usageAccessRevision(context.settings, hostPlatform),
          context.dirs,
          [...context.ownership.workerAccounts],
          repeatedAwareSummaryCacheKey(
            input,
            context.settings.usagePriceOverrides,
            context.settings.usageModelAliases,
          ),
        ]);
        // Establish source identities before waiting for a scan so saved interval
        // calculations remain usable when this request reaches its deadline.
        const sources = yield* Effect.forEach(
          context.dirs.filter(
            ({ provider, account }) =>
              (input.quotaIntervals === undefined ||
                (provider === (input.quotaProvider ?? "codex") &&
                  (account ?? context.ownership.defaultAccount) === localAccount)) &&
              (input.providers === undefined || input.providers.includes(provider)),
          ),
          Effect.fnUntraced(function* ({ provider, dir, machine }) {
            const volumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
            const exists = yield* fileSystem.exists(dir).pipe(Effect.orElseSucceed(() => false));
            return {
              fingerprint: {
                hostId,
                provider,
                resolvedHomePath: dir,
                volumeId,
                ...(machine === undefined ? {} : { machine }),
              },
              status: exists ? ("partial" as const) : ("missing" as const),
              scannedFiles: 0,
              skippedFiles: 0,
              malformedRecords: 0,
              distinctSessions: 0,
              message: exists
                ? "Usage is partial because its response budget expired before this source finished."
                : "No transcript directory on this environment.",
            };
          }),
          { concurrency: 8 },
        );
        progress.pendingSources.push(...sources);
        if (!validQuotaIntervals(input.quotaIntervals ?? [], input.sinceDay, input.untilDay)) {
          return yield* new UsageReadError({
            reason: "invalidWindow",
            detail:
              "Quota intervals must be ordered, disjoint, and inside the scanned window with two days of padding.",
          });
        }
        const intervals = input.quotaIntervals ?? [];
        const saved = (isWholeQuotaWindow(input) ? sources : [])
          .filter((source) => source.status !== "missing")
          .flatMap((source) =>
            intervals.flatMap((interval) => {
              const row = closedQuotaCost(
                source.fingerprint,
                interval,
                startedAtMs,
                allowLegacyQuotaCosts,
              );
              return row ? [{ ...row, intervalId: interval.id, complete: true }] : [];
            }),
          );
        savedCosts = saved;
        if (
          intervals.length > 0 &&
          saved.length > 0 &&
          saved.length ===
            sources.filter((source) => source.status !== "missing").length * intervals.length
        ) {
          const history = yield* readSummaryUnlocked(
            { ...input, quotaHistoryOnly: true },
            undefined,
          );
          return {
            ...history,
            sources: sources.map((source) => ({
              ...source,
              status: source.status === "missing" ? ("missing" as const) : ("ok" as const),
              message: null,
            })),
            quotaCosts: saved,
            quotaCostSnapshots: saved,
            pricing: pricing(),
          };
        }

        if (!input.refresh) {
          const cached = summaryCache.get(key, yield* Clock.currentTimeMillis);
          if (cached !== undefined) return cached;
        }
        const selectedInput =
          intervals.length === 0
            ? input
            : {
                ...input,
                quotaIntervals: intervals.filter(
                  (interval) =>
                    saved.filter((row) => row.intervalId === interval.id).length !==
                    sources.filter((source) => source.status !== "missing").length,
                ),
              };
        // Readers with different response deadlines share the same underlying scan.
        const scanInput = { ...selectedInput, provisional: false };
        const batchKey = encodeBatchKey([
          usageReadBatchKey(scanInput),
          usageAccessRevision(context.settings, hostPlatform),
          context.settings.usagePriceOverrides,
          context.settings.usageModelAliases,
          ratesRevision,
          context.dirs,
          [...context.ownership.workerAccounts],
        ]);
        let shared = inFlightSummaries.get(batchKey);
        if (shared?.started) {
          const active = mergeUsageReads(shared.inputs);
          const covered =
            active.sinceDay <= scanInput.sinceDay &&
            active.untilDay >= scanInput.untilDay &&
            (!scanInput.includeQuotaHistory ||
              active.includeQuotaHistory === true ||
              active.quotaIntervals !== undefined) &&
            (scanInput.providers !== undefined ||
              scanInput.quotaIntervals !== undefined ||
              active.providers === undefined) &&
            (active.providers === undefined ||
              (scanInput.providers ?? [scanInput.quotaProvider ?? "codex"]).every((provider) =>
                active.providers!.includes(provider),
              )) &&
            (scanInput.quotaIntervals ?? []).every((interval) =>
              active.quotaIntervals?.some(
                (candidate) => JSON.stringify(candidate) === JSON.stringify(interval),
              ),
            );
          if (!covered) shared = undefined;
        }
        if (
          shared &&
          (input.quotaIntervals ?? []).some((interval) =>
            shared!.inputs.some((other) =>
              other.quotaIntervals?.some(
                (candidate) =>
                  candidate.id === interval.id &&
                  JSON.stringify(candidate) !== JSON.stringify(interval),
              ),
            ),
          )
        )
          shared = undefined;
        if (shared === undefined) {
          const batch = {
            inputs: [scanInput],
            started: false,
            progress,
            result: Deferred.makeUnsafe<Exit.Exit<UsageSummary, UsageReadError>>(),
          };
          inFlightSummaries.set(batchKey, batch);
          shared = batch;
          // Capture queued windows after acquiring the lock. They use one
          // inventory, parse and priced index pass, including overlapping quotas.
          yield* Effect.forkIn(
            Effect.yieldNow.pipe(
              Effect.andThen(
                scanSemaphore.withPermits(1)(
                  Effect.gen(function* () {
                    const queued = mergeUsageReads(batch.inputs);
                    if (queued.includeQuotaHistory || queued.quotaIntervals !== undefined) {
                      yield* readSummaryUnlocked(
                        { ...queued, quotaHistoryOnly: true },
                        undefined,
                        batch.progress,
                        true,
                      );
                    }
                    yield* ensureLegacyScanCacheImported;
                    batch.started = true;
                    return yield* readSummaryUnlocked(
                      mergeUsageReads(batch.inputs),
                      context,
                      batch.progress,
                      true,
                    ).pipe(Effect.ensuring(scanStore.release));
                  }),
                ),
              ),
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  if (inFlightSummaries.get(batchKey) === batch) inFlightSummaries.delete(batchKey);
                }).pipe(Effect.andThen(Deferred.succeed(batch.result, exit))),
              ),
            ),
            serviceScope,
            { startImmediately: true },
          );
        } else {
          if (!shared.started) shared.inputs.push(scanInput);
          progress = shared.progress;
        }
        const exit = yield* Deferred.await(shared.result);
        if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
        const summary = withSavedCosts(projectUsageRead(exit.value, input));
        if (
          summary.sources.length > 0 &&
          summary.sources.every((source) => source.status === "missing")
        ) {
          summaryCache.set(key, yield* Clock.currentTimeMillis, summary);
        }
        return summary;
      });
      if (input.awaitRefresh) return yield* read;
      const result = yield* read.pipe(Effect.timeoutOption(MAX_USAGE_READ_DURATION_MS));
      if (Option.isSome(result)) return result.value;
      if (resolvedDirs.length === 0) {
        return yield* new UsageReadError({
          reason: "scanFailed",
          detail: "Usage response budget expired before source coverage could be established.",
        });
      }
      return withSavedCosts(
        projectUsageRead(
          yield* partialSummaryAtDeadline(input, startedAtMs, resolvedDirs, progress),
          input,
        ),
      );
    });
    return withUsageSummaryRevision(requested, yield* runRead);
  });

  const scanSummaryWithQuota = Effect.fn("UsageService.scanSummaryWithQuota")(function* ({
    includeAntigravityQuota,
    ...input
  }: UsageSummaryInput) {
    const summary: UsageSummary = yield* readSummary(input);
    return includeAntigravityQuota
      ? { ...summary, antigravityQuota: yield* readAntigravityQuota(true) }
      : summary;
  });

  // A periodic scan can already be filling the very index a reader needs.
  // Join that writer on a blocking read and leave it alone on a cached read.
  let activeHistoryRevision: string | undefined;
  const refreshHistory = Effect.fn("UsageService.refreshHistory")(function* (
    providers?: readonly UsageProviderKind[],
    settleMs = 0,
  ) {
    yield* ensureCachedRates;
    const context = yield* resolveReadContext();
    const today = DateTime.formatIsoDate(yield* DateTime.now);
    yield* scanSemaphore.withPermits(1)(
      Effect.suspend(() => {
        activeHistoryRevision = usageAccessRevision(context.settings, hostPlatform);
        return readSummaryAttempt(
          {
            sinceDay: UsageDay.make(today),
            untilDay: UsageDay.make(today),
            timeZone: "UTC",
            awaitRefresh: true,
            ...(providers === undefined ? {} : { providers }),
          },
          context,
          undefined,
          "background",
          false,
          settleMs,
        ).pipe(Effect.ensuring(scanStore.release));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            activeHistoryRevision = undefined;
          }),
        ),
      ),
    );
  });

  const rebuilds = new Map<string, Fiber.Fiber<void, UsageReadError>>();
  const rebuildIndex = Effect.fn("UsageService.rebuildIndex")(function* (revision: string) {
    const pending = rebuilds.get(revision);
    if (pending) return pending;
    const worker = yield* Effect.forkIn(
      refreshHistory().pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rebuilds.delete(revision);
          }),
        ),
      ),
      serviceScope,
    );
    rebuilds.set(revision, worker);
    return worker;
  });

  const readHistoryIndex = Effect.fn("UsageService.readHistoryIndex")(function* (
    input: UsageSummaryInput,
    settings?: ServerSettingsValue,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }
    if (!validQuotaIntervals(input.quotaIntervals ?? [], input.sinceDay, input.untilDay)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail:
          "Quota intervals must be ordered, disjoint, and inside the scanned window with two days of padding.",
      });
    }
    const currentSettings = settings ?? (yield* readSettings);
    const revision = usageAccessRevision(currentSettings, hostPlatform);
    const currentIndex = () =>
      historySnapshot?.accessRevision === revision ? historySnapshot : undefined;
    let snapshot = currentIndex();
    const changedSource = !snapshot && historySnapshot !== undefined;
    if (!snapshot && (!input.quotaHistoryOnly || changedSource)) {
      if (activeHistoryRevision === revision) {
        if (input.awaitRefresh) yield* scanSemaphore.withPermits(1)(Effect.void);
      } else {
        const worker = yield* rebuildIndex(revision);
        if (input.awaitRefresh) yield* Fiber.join(worker);
      }
      if (input.awaitRefresh) snapshot = currentIndex();
    }
    const now = yield* Clock.currentTimeMillis;
    const empty: UsageSummary = {
      ...emptyUsageSummary(input),
      readAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      pricing: snapshot?.pricing ?? pricing(),
    };
    const quota =
      input.includeQuotaHistory || input.quotaHistoryOnly || input.quotaIntervals !== undefined
        ? yield* readSummaryAttempt(
            { ...input, quotaHistoryOnly: true },
            undefined,
            undefined,
            "background",
            false,
          )
        : undefined;
    if (quota === RESTART_READ) return empty;
    if (input.quotaHistoryOnly && (!changedSource || snapshot)) return { ...empty, ...quota };

    const sinceTimeMs = input.sinceTime === undefined ? NaN : Date.parse(input.sinceTime);
    const untilTimeMs = input.untilTime === undefined ? NaN : Date.parse(input.untilTime);
    if (
      input.resolution === "hour" &&
      !(untilTimeMs > sinceTimeMs && untilTimeMs - sinceTimeMs <= MAX_HOURLY_WINDOW_MS)
    ) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: "Hourly usage window must be greater than zero and at most 24 hours",
      });
    }

    if (snapshot === undefined) {
      const providers = new Set(
        Object.values(currentSettings.providerInstances)
          .filter(
            (instance) =>
              resolveProviderInstanceEnabled(instance) && instance.usageAccess === "allowed",
          )
          .map((instance) =>
            instance.driver === "claudeAgent" ? "claude" : String(instance.driver),
          ),
      );
      const sources: UsageSource[] = [...providers]
        .filter(Schema.is(UsageProviderKind))
        .filter((provider) => !input.providers || input.providers.includes(provider))
        .map((provider) => ({
          fingerprint: { hostId, provider, resolvedHomePath: "", volumeId: "" },
          status: "partial",
          refreshing: true,
          scannedFiles: 0,
          skippedFiles: 0,
          malformedRecords: 0,
          distinctSessions: 0,
          message: "Rebuilding usage history.",
        }));
      return {
        ...empty,
        ...quota,
        rebuilding: true as const,
        sources,
        accessRequests: yield* accessRequests(currentSettings),
      };
    }
    const contractVersion = input.clientContractVersion ?? USAGE_CONTRACT_VERSION;
    const wants = (provider: UsageProviderKind) =>
      (input.providers === undefined || input.providers.includes(provider)) &&
      (contractVersion >= 8 || !["cursor", "antigravity", "pi"].includes(provider)) &&
      (contractVersion >= 7 || (provider !== "chatgpt" && provider !== "aistudio")) &&
      (contractVersion >= 6 || provider !== "opencode");
    const keyOf = (source: UsageSource["fingerprint"]) =>
      source.provider + "\u0000" + source.resolvedHomePath;
    const intervalProvider = input.quotaProvider ?? "codex";
    const result = yield* scanStore.queryHistory(
      snapshot.id,
      input,
      snapshot.sources.map((source) => source.fingerprint.provider).filter(wants),
    );
    if (!result) return { ...empty, ...quota, rebuilding: true as const };
    const { bySource } = result;
    const quotaCosts: UsageQuotaCost[] = [];
    const sources = snapshot.sources.flatMap((source): UsageSource[] => {
      const provider = source.fingerprint.provider;
      if (!wants(provider)) return [];
      const usage = bySource.get(keyOf(source.fingerprint));
      const scannedFiles = usage?.files ?? 0;
      if (
        provider === intervalProvider &&
        input.quotaIntervals !== undefined &&
        (snapshot.dirs.find(
          ({ provider, dir }) =>
            provider === source.fingerprint.provider && dir === source.fingerprint.resolvedHomePath,
        )?.account ?? localAccount) === localAccount
      ) {
        const saved = new Set<string>();
        if (isWholeQuotaWindow(input) && source.status !== "missing") {
          for (const interval of input.quotaIntervals) {
            const row = closedQuotaCost(
              source.fingerprint,
              interval,
              now,
              snapshot.allowLegacyQuotaCosts,
            );
            if (row === undefined) continue;
            saved.add(interval.id);
            quotaCosts.push({
              ...row,
              intervalId: interval.id,
              complete: true,
              fingerprint: source.fingerprint,
            });
          }
        }
        for (const { start: _start, end: _end, ...cost } of usage?.quota ?? []) {
          if (saved.has(cost.intervalId)) continue;
          quotaCosts.push({
            ...cost,
            complete: source.status === "ok",
            fingerprint: source.fingerprint,
          });
        }
      }
      return [
        {
          ...source,
          scannedFiles,
          distinctSessions: usage?.sessions ?? 0,
          status:
            source.status === "ok" &&
            scannedFiles === 0 &&
            (provider === "chatgpt" || provider === "aistudio")
              ? "missing"
              : source.status,
        },
      ];
    });
    const machines = new Map(
      sources.map(({ fingerprint }) => [keyOf(fingerprint), fingerprint.machine]),
    );
    const { buckets } = result;
    return {
      ...empty,
      ...quota,
      readAt: snapshot.readAt,
      pricing: snapshot.pricing,
      buckets: buckets.map((bucket) => {
        const machine = machines.get(`${bucket.provider}\0${bucket.sourcePath ?? ""}`);
        return machine === undefined ? bucket : { ...bucket, machine };
      }),
      sources,
      ...(snapshot.accessRequests === undefined ? {} : { accessRequests: snapshot.accessRequests }),
      scanDurationMs: Math.max(0, (yield* Clock.currentTimeMillis) - now),
      quotaCostSnapshots:
        quota?.quotaCostSnapshots ?? (isWholeQuotaWindow(input) ? quotaCostLedger : []),
      ...(input.quotaIntervals === undefined ? {} : { quotaCosts }),
    } satisfies UsageSummary;
  });

  const readReport = Effect.fn("UsageService.readReport")(function* (input: UsageReportInput) {
    if (input.mode === "prompts") {
      yield* Effect.try({
        try: () => validatePromptUsageInput(input),
        catch: () =>
          new UsageReadError({
            reason: "invalidWindow",
            detail: "Invalid prompt usage window or unsupported filter.",
          }),
      });
      const otis =
        input.promptSource === "t3"
          ? null
          : yield* Effect.promise(() => readOtisPromptReport(input).catch(() => null)).pipe(
              Effect.catchCause(() => Effect.succeed(null)),
            );
      const cutover = yield* promptCutoverEnabled(hostEnvironment, fileSystem);
      setPromptIndexCutover(cutover);
      if (input.promptSource !== "t3" && cutover && usableOtisReport(otis))
        return selectPromptReport(input, otis);
      yield* requestLocalPromptIndex;
      const localReport = Effect.gen(function* () {
        const accumulator = new PromptUsageAccumulator(input);
        const projection = yield* Effect.serviceOption(UsageProjection.UsageProjection);
        if (Option.isSome(projection) && projection.value.readPromptWordIndex !== undefined) {
          return yield* projection.value
            .readPromptWordIndex(input, DateTime.formatIso(yield* DateTime.now))
            .pipe(
              Effect.timeout(Duration.millis(3000)),
              Effect.catchCause(() => {
                accumulator.reasons.add("projection-read-failed");
                return Effect.map(DateTime.now, (at) =>
                  accumulator.report(DateTime.formatIso(at), true),
                );
              }),
            );
        }
        const query = Option.isSome(projection)
          ? projection.value.listPromptUsageMessages
          : undefined;
        if (Option.isNone(projection) || query === undefined) {
          accumulator.reasons.add("projection-unavailable");
          return accumulator.report(DateTime.formatIso(yield* DateTime.now), true);
        }
        const startedAt = yield* Clock.currentTimeMillis;
        const readSequence = () =>
          projection.value.getSnapshotSequence().pipe(
            Effect.map((state) => state.snapshotSequence),
            Effect.catchCause(() => Effect.succeed(null)),
          );
        const initialSequence = yield* readSequence();
        const { sinceTime, untilTime } = promptUsageTimeBounds(input);
        let beforeCreatedAt = untilTime;
        let beforeMessageId = "";
        while (true) {
          const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;
          if (elapsedMs >= 3000) {
            accumulator.reasons.add("read-deadline");
            break;
          }
          const rows = yield* query({
            sinceTime,
            untilTime,
            beforeCreatedAt,
            beforeMessageId,
          }).pipe(
            Effect.timeout(Duration.millis(3000 - elapsedMs)),
            Effect.catchCause(() => {
              accumulator.reasons.add("projection-read-failed");
              return Effect.succeed([]);
            }),
          );
          for (const row of rows) {
            if (
              accumulator.examinedMessages >= 5000 ||
              accumulator.textCharacters + row.text.length > 4 * 1024 * 1024
            ) {
              accumulator.reasons.add("read-limit");
              break;
            }
            accumulator.add(row);
          }
          if (rows.length < 32 || accumulator.reasons.has("read-limit")) break;
          const last = rows[rows.length - 1]!;
          beforeCreatedAt = last.createdAt;
          beforeMessageId = last.messageId;
        }
        const finalSequence = yield* readSequence();
        if (initialSequence === null || finalSequence === null) {
          accumulator.reasons.add("projection-sequence-unavailable");
        } else if (initialSequence !== finalSequence) {
          accumulator.reasons.add("projection-changed");
        }
        return accumulator.report(
          DateTime.formatIso(yield* DateTime.now),
          accumulator.examinedMessages === 0 && accumulator.reasons.has("projection-read-failed"),
        );
      });
      const local = yield* localReport;
      return input.promptSource === "t3" ||
        !hostEnvironment.T3_OTIS_USAGE_ORIGIN ||
        hostEnvironment.T3_OTIS_USAGE_MODE === "off"
        ? local
        : selectPromptReport(input, otis, local);
    }
    if (input.keyword !== undefined || input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    const settings = yield* readSettings;
    if (input.mode === "pricing") {
      const now = yield* DateTime.now;
      const summary: UsageSummary = {
        ...emptyUsageSummary(input),
        readAt: DateTime.formatIso(now),
        pricing: pricing(),
      };
      return projectUsageReport(
        summary,
        input,
        makeUsageReportCalculation(summary.pricing, settings.usagePriceOverrides),
      );
    }

    const summaryInput: UsageSummaryInput = {
      clientContractVersion: USAGE_CONTRACT_VERSION,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      timeZone: input.timeZone,
      ...(input.refresh === undefined ? {} : { refresh: input.refresh }),
      ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
      ...(input.sinceTime === undefined ? {} : { sinceTime: input.sinceTime }),
      ...(input.untilTime === undefined ? {} : { untilTime: input.untilTime }),
      ...(input.providers === undefined ? {} : { providers: input.providers }),
      ...(input.mode === "runs"
        ? {
            groupBy: "run" as const,
            ...(input.runIds === undefined ? {} : { runIds: input.runIds }),
          }
        : {}),
      ...(input.mode !== "quota"
        ? {}
        : input.quotaIntervals === undefined ||
            (input.accounts !== undefined && !input.accounts.includes(localAccount))
          ? { quotaHistoryOnly: true, includeAntigravityQuota: true }
          : {
              includeQuotaHistory: true,
              includeAntigravityQuota: true,
              quotaIntervals: input.quotaIntervals,
            }),
    };
    if (input.refresh && !summaryInput.quotaHistoryOnly) yield* refreshHistory();
    const indexed = yield* readHistoryIndex(summaryInput, settings);
    const summary = summaryInput.includeAntigravityQuota
      ? { ...indexed, antigravityQuota: yield* readAntigravityQuota(true) }
      : indexed;
    const report = projectUsageReport(
      summary,
      input,
      makeUsageReportCalculation(
        summary.pricing,
        historySnapshot?.priceOverrides ?? settings.usagePriceOverrides,
      ),
      localAccount,
      hostname,
    );
    if (
      report.coverage.status === "missing" &&
      historySnapshot?.accessRevision !== usageAccessRevision(settings, hostPlatform)
    ) {
      return {
        ...report,
        coverage: {
          ...report.coverage,
          status: "partial" as const,
          providers: (report.coverage.providers ?? []).map((provider) => ({
            ...provider,
            status: "partial" as const,
          })),
        },
      };
    }
    if (report.mode !== "runs" || (report.runs.length === 0 && report.dailyRuns.length === 0))
      return report;

    const projection = yield* Effect.serviceOption(UsageProjection.UsageProjection);
    if (
      Option.isNone(projection) ||
      projection.value.findThreadMappingsByProviderSessionIds === undefined
    ) {
      return report;
    }

    const runIds = [...new Set([...report.runs, ...report.dailyRuns].map((run) => run.runId))];
    const lookupIds = runIds.slice(0, 512);
    const lookupSet = new Set(lookupIds);
    const mappings = yield* projection.value.findThreadMappingsByProviderSessionIds(lookupIds).pipe(
      Effect.map((rows) => ({ rows, failed: false as const })),
      Effect.catchCause(() => Effect.succeed({ rows: [], failed: true as const })),
    );
    const reportRunKeys = new Set(
      [...report.runs, ...report.dailyRuns].map((run) => `${run.provider}\u0000${run.runId}`),
    );
    const threadsByRun = new Map<string, Set<string>>();
    const ambiguousKeys = new Set<string>();
    for (const mapping of mappings.rows) {
      const provider = mapping.providerName === "claudeAgent" ? "claude" : mapping.providerName;
      const key = `${provider}\u0000${mapping.providerSessionId}`;
      if (!reportRunKeys.has(key) || mapping.threadId.length > 512) continue;
      const threadIds = threadsByRun.get(key) ?? new Set<string>();
      threadIds.add(mapping.threadId);
      threadsByRun.set(key, threadIds);
      if (mapping.threadCount > 1) ambiguousKeys.add(key);
    }
    const mapRun = <T extends { readonly provider: string; readonly runId: string }>(run: T) => {
      const key = `${run.provider}\u0000${run.runId}`;
      const threadIds = threadsByRun.get(key);
      const unavailable = mappings.failed || !lookupSet.has(run.runId);
      const ambiguous = ambiguousKeys.has(key) || (threadIds?.size ?? 0) > 1;
      return {
        ...run,
        threadId: !unavailable && !ambiguous && threadIds?.size === 1 ? [...threadIds][0]! : null,
        threadMapping: unavailable
          ? ("unavailable" as const)
          : threadIds === undefined
            ? ("missing" as const)
            : ambiguous
              ? ("ambiguous" as const)
              : ("matched" as const),
      };
    };
    return {
      ...report,
      runs: report.runs.map(mapRun),
      dailyRuns: report.dailyRuns.map(mapRun),
      threadMappingStatus:
        mappings.failed || runIds.length > lookupIds.length ? "partial" : "complete",
    };
  });

  const readSummaryWithQuota = Effect.fn("UsageService.readSummaryWithQuota")(function* ({
    includeAntigravityQuota,
    ...input
  }: UsageSummaryInput) {
    if (
      input.refresh ||
      (input.awaitRefresh && input.maxStaleMs === undefined) ||
      includeRepeatedInput(input)
    )
      return yield* scanSummaryWithQuota({ ...input, includeAntigravityQuota });
    const indexed = yield* readHistoryIndex(input);
    const summary = indexed.rebuilding ? indexed : withUsageSummaryRevision(input, indexed);
    return includeAntigravityQuota
      ? { ...summary, antigravityQuota: yield* readAntigravityQuota(true) }
      : summary;
  });

  const weeklyPlans = yield* SubscriptionRef.make<WeeklyPlanReadings>([]);
  const publishWeeklyPlans = scanStore.weeklyPlanReadings.pipe(
    Effect.flatMap((readings) => SubscriptionRef.set(weeklyPlans, readings)),
    Effect.ignoreCause({ log: true }),
  );
  const watching = yield* Deferred.make<void>();
  const markReady = () => Deferred.doneUnsafe(watching, Exit.void);
  yield* fileSystem.watch(config.stateDir, { onReady: markReady }).pipe(
    Stream.filter((event) =>
      /^usage-(claude|codex|antigravity)-quota-history\.json$/.test(path.basename(event.path)),
    ),
    Stream.debounce("30 millis"),
    Stream.runForEach(() => publishWeeklyPlans),
    Effect.ensuring(Effect.sync(markReady)),
    Effect.ignoreCause({ log: true }),
    // Windows drops a directory watcher whose buffer overflows. Start it again and re-read,
    // since a save may have landed while nothing was watching.
    Effect.andThen(Effect.sleep("30 seconds")),
    Effect.andThen(publishWeeklyPlans),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* Deferred.await(watching);
  yield* publishWeeklyPlans;
  yield* scanStore.warm.pipe(Effect.ignoreCause({ log: true }));
  return {
    weeklyPlanReadings: SubscriptionRef.changes(weeklyPlans),
    refreshHistory,
    scanSummary: scanSummaryWithQuota,
    readSummary: readSummaryWithQuota,
    readReport: readReport as UsageService["Service"]["readReport"],
    refreshRates,
  } as const;
});

const encodeRevisionPayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function withUsageSummaryRevision(input: UsageSummaryInput, summary: UsageSummary): UsageSummary {
  const revision = NodeCrypto.createHash("sha256")
    .update(
      encodeRevisionPayload([
        USAGE_CONTRACT_VERSION,
        input.timeZone,
        input.sinceDay,
        input.untilDay,
        input.resolution ?? "day",
        input.sinceTime ?? null,
        input.untilTime ?? null,
        canonicalModelFilter(input.modelFilter) ?? null,
        summary.buckets,
      ]),
    )
    .digest("base64url");
  return input.ifRevision === revision
    ? { ...summary, revision, buckets: [], notModified: true }
    : { ...summary, revision };
}

export const layer = Layer.effect(
  UsageService,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const startup = yield* Effect.forkScoped(make.pipe(Effect.provideService(Scope.Scope, scope)));
    const ready = Fiber.join(startup);
    yield* forkParked(
      ready.pipe(
        Effect.flatMap(({ refreshHistory }) =>
          Effect.forever(
            refreshHistory(undefined, 2000).pipe(
              Effect.catchCause(() => Effect.logWarning("Usage history refresh failed")),
              Effect.andThen(Effect.sleep(Duration.millis(SUMMARY_CACHE_TTL_MS))),
            ),
          ),
        ),
      ),
    );
    return UsageService.of({
      weeklyPlanReadings: Stream.unwrap(Effect.map(ready, (service) => service.weeklyPlanReadings)),
      readSummary: Effect.fn("UsageService.readSummary")((input: UsageSummaryInput) =>
        Effect.flatMap(ready, (service) => service.readSummary(input)),
      ),
      readReport: Effect.fn("UsageService.readReport")(
        <Input extends UsageReportInput>(input: Input) =>
          Effect.flatMap(ready, (service) => service.readReport(input)),
      ),
      refreshRates: Effect.flatMap(ready, (service) => service.refreshRates),
    });
  }),
);
