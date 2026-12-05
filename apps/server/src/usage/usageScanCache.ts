// Cache per file so timezone changes do not invalidate parsed usage.
// Deduplicate within each file here; the aggregator handles cross-file copies.
import { CODEX_SCAN_PARSER_REVISION } from "./usageTranscripts.ts";
import type {
  UsageProviderKind,
  UsageRepeatedInputConfidence,
  UsageRepeatedInputCoverageGap,
  UsageRepeatedInputSourceKind,
} from "@t3tools/contracts";

import { mergeUsageCopies } from "./usageCopies.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as CodexUsage from "../provider/Drivers/codexUsage.ts";
import { CLAUDE_SYNTHETIC_MODEL } from "../provider/Drivers/claudeUsage.ts";
import type { CodexScanState, UsageRecord } from "./usageTranscripts.ts";
import {
  REPEATED_INPUT_CACHE_VERSION,
  type RepeatedInputActiveSource,
  type RepeatedInputObservation,
} from "./usageRepeatedInput.ts";

// Older parses omit request-ledger, advisor and progressing-copy usage.
export const USAGE_SCAN_CACHE_VERSION = 10 as const;
const decodeCodexScanState = Schema.decodeUnknownOption(CodexUsage.CodexScanState);

export interface CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly fileId?: string;
  readonly provider: UsageProviderKind;
  readonly records: readonly UsageRecord[];
  readonly malformedRecords?: number;
  readonly codexState?: CodexScanState;
  /** Complete JSONL prefix already folded into `records`; absent only when complete. */
  readonly scanCursor?: number;
  /** Oversized JSONL records deliberately omitted under the bounded-memory policy. */
  readonly scanSkippedLines?: number;
  /** `scanCursor` is inside an oversized record and must only search for its newline. */
  readonly scanDiscardingLine?: boolean;
  readonly cursorGuard?: string;
  /** SHA-256 of the first `size` bytes, used for archives and repeated-input scans. */
  readonly prefixFingerprint?: string;
  /** Sanitized repeated-input observations. Never contains source text. */
  readonly repeatedInputObservations?: readonly RepeatedInputObservation[];
  readonly repeatedInputGaps?: readonly UsageRepeatedInputCoverageGap[];
  /** Active skill revisions needed to attribute later carried token_count records. */
  readonly repeatedInputActiveSources?: readonly RepeatedInputActiveSource[];
  /** Parser semantics used to produce the repeated-input observations. */
  readonly repeatedInputVersion?: number;
}

export type ScanCache = Map<string, CachedFile>;

export interface ScanCoverage {
  readonly provider: UsageProviderKind;
  readonly rootPath: string;
  readonly sinceMs: number;
  readonly scannedAtMs: number;
  readonly volumeId?: string;
}

export interface TranscriptScanPlanOptions {
  readonly coverage: ScanCoverage | undefined;
  readonly windowStartMs: number;
  readonly nowMs: number;
  readonly lastRecentScanAtMs: number;
  readonly incrementalScanTtlMs: number;
  readonly recentTranscriptWindowMs: number;
  readonly fullScanIntervalMs: number;
}

export interface TranscriptScanPlan {
  readonly hasCurrentCoverage: boolean;
  readonly shouldRefresh: boolean;
  readonly scanStartMs: number;
}

/** Chooses a recent refresh or a complete audit for one provider root. */
export function planTranscriptScan(options: TranscriptScanPlanOptions): TranscriptScanPlan {
  const coverageIncludesWindow =
    options.coverage !== undefined && options.coverage.sinceMs <= options.windowStartMs;
  const hasCurrentCoverage =
    options.coverage !== undefined &&
    coverageIncludesWindow &&
    options.nowMs - options.coverage.scannedAtMs < options.fullScanIntervalMs;
  const shouldRefresh =
    !hasCurrentCoverage ||
    options.nowMs - options.lastRecentScanAtMs >= options.incrementalScanTtlMs;
  const scanStartMs = hasCurrentCoverage
    ? Math.max(options.windowStartMs, options.nowMs - options.recentTranscriptWindowMs)
    : options.windowStartMs;

  return { hasCurrentCoverage, shouldRefresh, scanStartMs };
}

/**
 * Row layout for the serialised form. Positional and interned rather than
 * object-per-record: on a 30-day window that is the difference between a file
 * measured in tens of megabytes and one under six.
 */
type SerializedRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
  serviceTier?: string | null,
  turnId?: string | null,
  nativeSessionIndex?: number | null,
  speed?: "standard" | "fast" | "ultrafast" | null,
  rateModelIndex?: number | null,
  unresolvedServiceTierTurnId?: string | null,
  serviceTierSource?: UsageRecord["serviceTierSource"] | null,
  cacheCreation1hTokens?: number | null,
];

type SerializedRepeatedInput = readonly [
  UsageRepeatedInputSourceKind,
  string,
  string,
  string | null,
  UsageRepeatedInputConfidence,
  number,
  string,
  string | null,
  string | null,
  string | null,
  string | null,
  readonly [number, number, number, number, number],
  readonly [number, number, number, number, number],
  number | null,
  string,
];

type SerializedRepeatedInputGap = readonly [
  UsageRepeatedInputCoverageGap["reason"],
  number,
  string,
];

type SerializedRepeatedInputActiveSource = readonly [
  UsageRepeatedInputSourceKind,
  string,
  string,
  string | null,
  number | null,
  number | null,
  number,
  string | null,
];

interface SerializedFile {
  readonly s: number;
  readonly m: number;
  readonly fi?: string;
  readonly b?: string;
  readonly p: UsageProviderKind;
  readonly r: readonly SerializedRecord[];
  readonly mr?: number;
  readonly q?: number;
  readonly x?: readonly [number, boolean];
  readonly h?: string;
  readonly i?: readonly SerializedRepeatedInput[];
  readonly g?: readonly SerializedRepeatedInputGap[];
  readonly a?: readonly SerializedRepeatedInputActiveSource[];
  readonly j?: number;
  readonly c?: readonly [
    string,
    string,
    string | null,
    boolean,
    boolean,
    number,
    (string | null)?,
    (string | null)?,
    unknown?,
    number?,
  ];
}

interface SerializedCache {
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly files: Readonly<Record<string, SerializedFile>>;
  readonly coverage?: readonly [UsageProviderKind, string, number, number, string?][];
}

/** Serialises the cache, interning the repeated model and session strings. */
export function encodeScanCache(
  cache: ScanCache,
  coverage: readonly ScanCoverage[] = [],
): SerializedCache {
  const models: string[] = [];
  const sessions: string[] = [];
  const modelIndex = new Map<string, number>();
  const sessionIndex = new Map<string, number>();

  const intern = (table: string[], index: Map<string, number>, value: string): number => {
    const existing = index.get(value);
    if (existing !== undefined) return existing;
    const next = table.length;
    table.push(value);
    index.set(value, next);
    return next;
  };

  const files: Record<string, SerializedFile> = {};
  for (const [path, entry] of cache) {
    const repeatedInputObservations = entry.repeatedInputObservations;
    const repeatedInputGaps = entry.repeatedInputGaps;
    const repeatedInputActiveSources = entry.repeatedInputActiveSources;
    files[path] = {
      s: entry.size,
      m: entry.mtimeMs,
      ...(entry.fileId === undefined ? {} : { fi: entry.fileId }),
      ...(entry.cursorGuard === undefined ? {} : { b: entry.cursorGuard }),
      p: entry.provider,
      ...(entry.malformedRecords === undefined ? {} : { mr: entry.malformedRecords }),
      ...(entry.prefixFingerprint === undefined ? {} : { h: entry.prefixFingerprint }),
      ...(repeatedInputObservations === undefined
        ? {}
        : {
            i: repeatedInputObservations.map(
              (observation) =>
                [
                  observation.sourceKind,
                  observation.displayName,
                  observation.contentHash,
                  observation.fileRevisionHash,
                  observation.confidence,
                  observation.observedAtMs,
                  observation.sessionId,
                  observation.turnId,
                  observation.model,
                  observation.project,
                  observation.environment,
                  [
                    observation.directTokens.exact,
                    observation.directTokens.estimated,
                    observation.directTokens.cached,
                    observation.directTokens.cacheWrite,
                    observation.directTokens.unknown,
                  ],
                  [
                    observation.fullSessionInputTokens.exact,
                    observation.fullSessionInputTokens.estimated,
                    observation.fullSessionInputTokens.cached,
                    observation.fullSessionInputTokens.cacheWrite,
                    observation.fullSessionInputTokens.unknown,
                  ],
                  observation.providerReportedCostUsd,
                  observation.dedupeKey,
                ] as const,
            ),
          }),
      ...(repeatedInputGaps === undefined
        ? {}
        : {
            g: repeatedInputGaps.map((gap) => [gap.reason, gap.count, gap.message] as const),
          }),
      ...(repeatedInputActiveSources === undefined
        ? {}
        : {
            a: repeatedInputActiveSources.map(
              (source) =>
                [
                  source.descriptor.sourceKind,
                  source.descriptor.displayName,
                  source.descriptor.contentHash,
                  source.descriptor.fileRevisionHash,
                  source.descriptor.byteLength,
                  source.descriptor.tokenCount,
                  source.loadedAtMs,
                  source.loadedTurnId,
                ] as const,
            ),
          }),
      ...(entry.repeatedInputVersion === undefined ? {} : { j: entry.repeatedInputVersion }),
      ...(entry.codexState === undefined
        ? {}
        : {
            c: [
              entry.codexState.model,
              entry.codexState.sessionId,
              entry.codexState.lastUsageSignature,
              entry.codexState.sawSessionMeta,
              entry.codexState.suppressingForkCopies,
              entry.codexState.forkCopyAnchorMs,
              entry.codexState.serviceTier ?? null,
              entry.codexState.turnId ?? null,
              entry.codexState.providerState ?? null,
              entry.codexState.parserRevision ?? 0,
            ] as const,
          }),
      ...(entry.scanCursor === undefined ? {} : { q: entry.scanCursor }),
      ...(entry.scanSkippedLines === undefined && entry.scanDiscardingLine === undefined
        ? {}
        : { x: [entry.scanSkippedLines ?? 0, entry.scanDiscardingLine ?? false] as const }),
      r: entry.records.map((record) => [
        record.timestampMs,
        intern(models, modelIndex, record.model),
        intern(sessions, sessionIndex, record.sessionId),
        record.totals.uncachedInputTokens,
        record.totals.cachedInputTokens,
        record.totals.cacheCreationTokens,
        record.totals.outputTokens,
        record.totals.reasoningTokens,
        record.dedupeKey,
        record.reportedCostUsd,
        record.serviceTier ?? null,
        record.turnId ?? null,
        record.nativeSessionId === undefined
          ? null
          : intern(sessions, sessionIndex, record.nativeSessionId),
        record.speed ?? null,
        record.rateModel === undefined ? null : intern(models, modelIndex, record.rateModel),
        record.unresolvedServiceTierTurnId ?? null,
        record.serviceTierSource ?? null,
        record.cacheCreation1hTokens ?? null,
      ]),
    };
  }

  return {
    version: USAGE_SCAN_CACHE_VERSION,
    models,
    sessions,
    files,
    coverage: coverage.map((entry) =>
      entry.volumeId === undefined
        ? ([entry.provider, entry.rootPath, entry.sinceMs, entry.scannedAtMs] as const)
        : ([
            entry.provider,
            entry.rootPath,
            entry.sinceMs,
            entry.scannedAtMs,
            entry.volumeId,
          ] as const),
    ),
  };
}

function isRecordArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isRepeatedInputSourceKind(value: unknown): value is UsageRepeatedInputSourceKind {
  return (
    value === "skill" ||
    value === "instruction" ||
    value === "developerBlock" ||
    value === "toolOperation"
  );
}

function isRepeatedInputConfidence(value: unknown): value is UsageRepeatedInputConfidence {
  return value === "reference" || value === "likelyRead" || value === "confirmedPayload";
}

function decodeRepeatedInputTokens(
  value: unknown,
): RepeatedInputObservation["directTokens"] | null {
  if (!isRecordArray(value) || value.length !== 5) return null;
  if (!value.every((entry) => typeof entry === "number" && Number.isFinite(entry) && entry >= 0)) {
    return null;
  }
  const [exact, estimated, cached, cacheWrite, unknown] = value as readonly number[];
  if (
    exact === undefined ||
    estimated === undefined ||
    cached === undefined ||
    cacheWrite === undefined ||
    unknown === undefined
  ) {
    return null;
  }
  return {
    exact,
    estimated,
    cached,
    cacheWrite,
    unknown,
  };
}

function decodeRepeatedInputGaps(
  value: readonly SerializedRepeatedInputGap[] | undefined,
): readonly UsageRepeatedInputCoverageGap[] | null {
  if (value === undefined) return [];
  if (!isRecordArray(value)) return null;
  const gaps: UsageRepeatedInputCoverageGap[] = [];
  for (const row of value) {
    if (!isRecordArray(row) || row.length !== 3) return null;
    const [reason, count, message] = row;
    if (
      reason !== "oversized" &&
      reason !== "malformed" &&
      reason !== "unavailable" &&
      reason !== "missingModel" &&
      reason !== "missingTokenizer" &&
      reason !== "unattributed"
    ) {
      return null;
    }
    if (
      typeof count !== "number" ||
      !Number.isFinite(count) ||
      count < 0 ||
      typeof message !== "string"
    ) {
      return null;
    }
    gaps.push({ reason, count: Math.trunc(count), message });
  }
  return gaps;
}

function decodeRepeatedInputActiveSources(
  value: readonly SerializedRepeatedInputActiveSource[] | undefined,
): readonly RepeatedInputActiveSource[] | null {
  if (value === undefined) return [];
  if (!isRecordArray(value)) return null;
  const sources: RepeatedInputActiveSource[] = [];
  for (const row of value) {
    if (!isRecordArray(row) || row.length !== 8) return null;
    const [
      sourceKind,
      displayName,
      contentHash,
      fileRevisionHash,
      byteLength,
      tokenCount,
      loadedAtMs,
      loadedTurnId,
    ] = row;
    if (
      !isRepeatedInputSourceKind(sourceKind) ||
      typeof displayName !== "string" ||
      typeof contentHash !== "string" ||
      (fileRevisionHash !== null && typeof fileRevisionHash !== "string") ||
      (byteLength !== null &&
        (typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength < 0)) ||
      (tokenCount !== null &&
        (typeof tokenCount !== "number" || !Number.isSafeInteger(tokenCount) || tokenCount < 0)) ||
      typeof loadedAtMs !== "number" ||
      !Number.isFinite(loadedAtMs) ||
      (loadedTurnId !== null && typeof loadedTurnId !== "string")
    ) {
      return null;
    }
    sources.push({
      descriptor: {
        sourceKind,
        displayName,
        contentHash,
        fileRevisionHash,
        byteLength,
        tokenCount,
      },
      loadedAtMs,
      loadedTurnId,
    });
  }
  return sources;
}

/**
 * Rebuilds the cache from a parsed document.
 *
 * Anything malformed yields an empty cache rather than an error: a corrupt
 * cache should cost one cold scan, never a broken page.
 */
export function decodeScanCache(document: unknown): ScanCache {
  return new Map(decodeScanCacheEntries(document));
}

/**
 * Decodes entries one at a time so a large legacy document can be imported
 * without holding a second complete copy of every record.
 */
export function* decodeScanCacheEntries(
  document: unknown,
  filePath?: string,
): Generator<[string, CachedFile]> {
  if (typeof document !== "object" || document === null) return;

  const root = document as Partial<SerializedCache>;
  // Older rows have no separate native-session field. Reparse rather than
  // treating a synthetic sessionId as an exact run ID.
  if (root.version !== USAGE_SCAN_CACHE_VERSION) return;
  if (!isRecordArray(root.models) || !isRecordArray(root.sessions)) return;
  if (typeof root.files !== "object" || root.files === null) return;

  // The intern tables must be all strings: a numeric entry would pass the
  // undefined guard below, land in a record's model, and crash the aggregate
  // at normalizeModelName. A corrupt table rejects the whole cache.
  if (!root.models.every((value) => typeof value === "string")) return;
  if (!root.sessions.every((value) => typeof value === "string")) return;
  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];
  const version = root.version;

  for (const [path, raw] of Object.entries(root.files)) {
    const entry = decodeSerializedFile(raw, version, models, sessions, filePath ?? path);
    if (entry !== undefined) yield [path, entry];
  }
}

function decodeSerializedFile(
  raw: unknown,
  version: number,
  models: readonly string[],
  sessions: readonly string[],
  path: string,
): CachedFile | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  // Upstream positional rows use the same numeric version with a different layout.
  if ("t" in raw) return undefined;
  const entry = raw as Partial<SerializedFile>;
  if (typeof entry.s !== "number" || typeof entry.m !== "number") return undefined;
  if (
    entry.p !== "claude" &&
    entry.p !== "codex" &&
    entry.p !== "gemini" &&
    entry.p !== "opencode" &&
    entry.p !== "chatgpt" &&
    entry.p !== "aistudio"
  ) {
    return undefined;
  }
  if (!isRecordArray(entry.r)) return undefined;

  const provider: UsageProviderKind = entry.p;
  // v6 introduced the stable Codex keys required by the current global
  // de-duplication pass. Preserve those records during the v7 migration.
  // They have no repeated-input cursor, so UsageService performs one full
  // repeated-input read before enabling append-only attribution.
  if (version < 6 && provider === "codex") return undefined;
  const records: UsageRecord[] = [];
  // Reject entire corrupt entries; partial survivors would appear warm and hide usage until the file changes.
  let corrupt = false;
  for (const row of entry.r) {
    if (!isRecordArray(row) || row.length < 10) {
      corrupt = true;
      break;
    }
    const [
      timestampMs,
      modelIndex,
      sessionIndex,
      uncached,
      cached,
      cacheCreation,
      output,
      reasoning,
      dedupeKey,
      reportedCostUsd,
      serviceTier,
      turnId,
    ] = row as SerializedRecord;
    const nativeSessionIndex: unknown = row[12];

    const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
    const nativeSessionId =
      typeof nativeSessionIndex === "number" ? sessions[nativeSessionIndex] : undefined;
    if (
      typeof timestampMs !== "number" ||
      !Number.isFinite(timestampMs) ||
      model === undefined ||
      !Number.isFinite(uncached) ||
      !Number.isFinite(cached) ||
      !Number.isFinite(cacheCreation) ||
      !Number.isFinite(output) ||
      !Number.isFinite(reasoning) ||
      (nativeSessionIndex !== undefined &&
        nativeSessionIndex !== null &&
        (typeof nativeSessionIndex !== "number" || nativeSessionId === undefined))
    ) {
      corrupt = true;
      break;
    }

    // Unchanged and deleted transcripts may only exist in the cache, so the
    // parser cannot remove their previously saved local placeholders.
    if (provider === "claude" && model === CLAUDE_SYNTHETIC_MODEL) continue;

    records.push({
      provider,
      timestampMs,
      model,
      sessionId: (typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined) ?? "",
      totals: {
        uncachedInputTokens: uncached,
        cachedInputTokens: cached,
        cacheCreationTokens: cacheCreation,
        outputTokens: output,
        reasoningTokens: reasoning,
      },
      reportedCostUsd: typeof reportedCostUsd === "number" ? reportedCostUsd : null,
      ...(typeof serviceTier === "string"
        ? {
            serviceTier,
            serviceTierSource:
              row[16] === "t3Request" || row[16] === "userReported"
                ? row[16]
                : ("transcript" as const),
          }
        : {}),
      ...(typeof turnId === "string" ? { turnId } : {}),
      ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
      ...(row[13] === "fast" || row[13] === "ultrafast" || row[13] === "standard"
        ? { speed: row[13] }
        : {}),
      ...(typeof row[14] === "number" && typeof models[row[14]] === "string"
        ? { rateModel: models[row[14]] }
        : {}),
      ...(typeof row[15] === "string" ? { unresolvedServiceTierTurnId: row[15] } : {}),
      ...(typeof row[17] === "number" && Number.isFinite(row[17]) && row[17] >= 0
        ? { cacheCreation1hTokens: row[17] }
        : {}),
      dedupeKey: typeof dedupeKey === "string" ? dedupeKey : null,
    });
  }

  if (corrupt) return undefined;
  const scanCursor =
    typeof entry.q === "number" &&
    Number.isSafeInteger(entry.q) &&
    entry.q >= 0 &&
    (path.endsWith(".jsonl.zst") ? entry.q <= 64 * 1024 * 1024 : entry.q < entry.s)
      ? entry.q
      : undefined;
  if (version >= 8 && entry.q !== undefined && scanCursor === undefined) return undefined;
  const scanIssue = entry.x;
  const scanSkippedLines =
    isRecordArray(scanIssue) &&
    scanIssue.length === 2 &&
    typeof scanIssue[0] === "number" &&
    Number.isSafeInteger(scanIssue[0]) &&
    scanIssue[0] > 0
      ? scanIssue[0]
      : undefined;
  const scanDiscardingLine =
    isRecordArray(scanIssue) && scanIssue.length === 2 && scanIssue[1] === true;
  if (
    version >= 8 &&
    scanIssue !== undefined &&
    scanSkippedLines === undefined &&
    !scanDiscardingLine
  ) {
    return undefined;
  }
  if (scanDiscardingLine && scanCursor === undefined) return undefined;
  const prefixFingerprint = typeof entry.h === "string" ? entry.h : undefined;
  const repeatedInputVersion =
    typeof entry.j === "number" && Number.isSafeInteger(entry.j) && entry.j >= 0
      ? entry.j
      : undefined;
  const repeatedInputObservations: RepeatedInputObservation[] = [];
  let repeatedInputCorrupt = false;
  if (entry.i !== undefined) {
    if (!isRecordArray(entry.i)) repeatedInputCorrupt = true;
    else {
      for (const row of entry.i) {
        if (!isRecordArray(row) || row.length !== 15) {
          repeatedInputCorrupt = true;
          break;
        }
        const [
          sourceKind,
          displayName,
          contentHash,
          fileRevisionHash,
          confidence,
          observedAtMs,
          sessionId,
          turnId,
          model,
          project,
          environment,
          direct,
          fullSession,
          providerReportedCostUsd,
          dedupeKey,
        ] = row as SerializedRepeatedInput;
        const directTokens = decodeRepeatedInputTokens(direct);
        const fullSessionInputTokens = decodeRepeatedInputTokens(fullSession);
        if (
          !isRepeatedInputSourceKind(sourceKind) ||
          typeof displayName !== "string" ||
          typeof contentHash !== "string" ||
          (fileRevisionHash !== null && typeof fileRevisionHash !== "string") ||
          !isRepeatedInputConfidence(confidence) ||
          typeof observedAtMs !== "number" ||
          !Number.isFinite(observedAtMs) ||
          typeof sessionId !== "string" ||
          (turnId !== null && typeof turnId !== "string") ||
          (model !== null && typeof model !== "string") ||
          (project !== null && typeof project !== "string") ||
          (environment !== null && typeof environment !== "string") ||
          directTokens === null ||
          fullSessionInputTokens === null ||
          (providerReportedCostUsd !== null &&
            (typeof providerReportedCostUsd !== "number" ||
              !Number.isFinite(providerReportedCostUsd))) ||
          typeof dedupeKey !== "string"
        ) {
          repeatedInputCorrupt = true;
          break;
        }
        repeatedInputObservations.push({
          sourceKind,
          displayName,
          contentHash,
          fileRevisionHash,
          confidence,
          observedAtMs,
          sessionId,
          turnId,
          model,
          project,
          environment,
          directTokens,
          fullSessionInputTokens,
          providerReportedCostUsd,
          dedupeKey,
        });
      }
    }
  }
  if (repeatedInputCorrupt) return undefined;
  const repeatedInputGaps = decodeRepeatedInputGaps(entry.g);
  if (entry.g !== undefined && repeatedInputGaps === null) return undefined;
  const repeatedInputActiveSources = decodeRepeatedInputActiveSources(entry.a);
  // An invalid active-source cursor must force a repeated-input cold read,
  // but it must not discard the ordinary usage rows in an otherwise valid
  // cache entry.
  const activeSourcesValid = repeatedInputActiveSources !== null;
  const repeatedInputVersionForEntry =
    activeSourcesValid &&
    (repeatedInputVersion !== REPEATED_INPUT_CACHE_VERSION || entry.a !== undefined)
      ? repeatedInputVersion
      : undefined;
  let codexState: CodexScanState | undefined;
  if (version >= 4 && entry.c !== undefined) {
    const [
      model,
      sessionId,
      lastUsageSignature,
      sawSessionMeta,
      suppressingForkCopies,
      anchor,
      serviceTier,
      turnId,
      providerStateValue,
      parserRevision,
    ] = entry.c;
    if (
      typeof model !== "string" ||
      typeof sessionId !== "string" ||
      (lastUsageSignature !== null && typeof lastUsageSignature !== "string") ||
      typeof sawSessionMeta !== "boolean" ||
      typeof suppressingForkCopies !== "boolean" ||
      typeof anchor !== "number" ||
      !Number.isFinite(anchor)
    ) {
      return undefined;
    }
    const providerState = decodeCodexScanState(providerStateValue);
    codexState = {
      ...(parserRevision === CODEX_SCAN_PARSER_REVISION ? { parserRevision } : {}),
      ...(Option.isSome(providerState) ? { providerState: providerState.value } : {}),
      model,
      sessionId,
      lastUsageSignature,
      sawSessionMeta,
      suppressingForkCopies,
      forkCopyAnchorMs: anchor,
      ...(typeof serviceTier === "string" ? { serviceTier } : {}),
      ...(typeof turnId === "string" ? { turnId } : {}),
    };
  }
  return {
    size: entry.s,
    mtimeMs: entry.m,
    ...(typeof entry.fi === "string" ? { fileId: entry.fi } : {}),
    ...(typeof entry.b === "string" ? { cursorGuard: entry.b } : {}),
    provider,
    records,
    ...(typeof entry.mr === "number" && Number.isSafeInteger(entry.mr) && entry.mr >= 0
      ? { malformedRecords: entry.mr }
      : {}),
    ...(codexState === undefined ? {} : { codexState }),
    ...(scanCursor === undefined ? {} : { scanCursor }),
    ...(scanSkippedLines === undefined ? {} : { scanSkippedLines }),
    ...(scanDiscardingLine ? { scanDiscardingLine: true } : {}),
    ...(prefixFingerprint === undefined ? {} : { prefixFingerprint }),
    ...(entry.i === undefined ? {} : { repeatedInputObservations }),
    ...(repeatedInputGaps === null || entry.g === undefined ? {} : { repeatedInputGaps }),
    ...(activeSourcesValid && entry.a !== undefined && repeatedInputActiveSources !== undefined
      ? { repeatedInputActiveSources }
      : {}),
    ...(repeatedInputVersionForEntry === undefined
      ? {}
      : { repeatedInputVersion: repeatedInputVersionForEntry }),
  };
}

/** One file's entry in the same positional format the whole-cache document uses. */
export function encodeCachedFile(entry: CachedFile): string {
  return JSON.stringify(encodeScanCache(new Map([["", entry]])));
}

/** Reverses `encodeCachedFile`; malformed text reads as a missing entry. */
export function decodeCachedFile(text: string, filePath?: string): CachedFile | undefined {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return undefined;
  }
  for (const [, entry] of decodeScanCacheEntries(document, filePath)) return entry;
  return undefined;
}

/**
 * What a scan plan needs to know about a cached transcript without decoding
 * its records: whether the entry is warm, resumable, or inside a window.
 */
export interface CachedFileMeta {
  readonly size: number;
  readonly mtimeMs: number;
  readonly fileId?: string;
  readonly provider: UsageProviderKind;
  readonly scanCursor?: number;
  readonly scanSkippedLines?: number;
  readonly scanDiscardingLine?: boolean;
  readonly prefixFingerprint?: string;
  readonly repeatedInputVersion?: number;
  readonly hasCodexState: boolean;
  readonly codexParserCurrent?: boolean;
  readonly malformedRecords?: number;
  readonly hasRepeatedInput: boolean;
  readonly recordCount: number;
  /** Latest of the file mtime, its record times, and its observation times. */
  readonly latestMs: number;
}

export function cachedFileMeta(entry: CachedFile): CachedFileMeta {
  let latestMs = entry.mtimeMs;
  for (const record of entry.records) latestMs = Math.max(latestMs, record.timestampMs);
  for (const observation of entry.repeatedInputObservations ?? []) {
    latestMs = Math.max(latestMs, observation.observedAtMs);
  }
  return {
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    ...(entry.fileId === undefined ? {} : { fileId: entry.fileId }),
    provider: entry.provider,
    ...(entry.scanCursor === undefined ? {} : { scanCursor: entry.scanCursor }),
    ...(entry.scanSkippedLines === undefined ? {} : { scanSkippedLines: entry.scanSkippedLines }),
    ...(entry.scanDiscardingLine === true ? { scanDiscardingLine: true } : {}),
    ...(entry.prefixFingerprint === undefined
      ? {}
      : { prefixFingerprint: entry.prefixFingerprint }),
    ...(entry.repeatedInputVersion === undefined
      ? {}
      : { repeatedInputVersion: entry.repeatedInputVersion }),
    hasCodexState: entry.codexState !== undefined,
    codexParserCurrent:
      entry.codexState?.providerState !== undefined &&
      entry.codexState.parserRevision === CODEX_SCAN_PARSER_REVISION,
    malformedRecords:
      entry.codexState?.providerState?.malformedRecords ?? entry.malformedRecords ?? 0,
    hasRepeatedInput: entry.repeatedInputObservations !== undefined,
    recordCount: entry.records.length,
    latestMs,
  };
}

/** Reads provider-root coverage for the current cache format. */
export function decodeScanCoverage(document: unknown): readonly ScanCoverage[] {
  if (typeof document !== "object" || document === null) return [];
  const root = document as Partial<SerializedCache>;
  if (root.version !== USAGE_SCAN_CACHE_VERSION || !Array.isArray(root.coverage)) return [];

  const coverage: ScanCoverage[] = [];
  for (const row of root.coverage) {
    if (!Array.isArray(row) || (row.length !== 4 && row.length !== 5)) continue;
    const [provider, rootPath, sinceMs, scannedAtMs, volumeId] = row;
    if (
      (provider !== "claude" &&
        provider !== "codex" &&
        provider !== "gemini" &&
        provider !== "opencode" &&
        provider !== "chatgpt" &&
        provider !== "aistudio") ||
      typeof rootPath !== "string" ||
      typeof sinceMs !== "number" ||
      !Number.isFinite(sinceMs) ||
      typeof scannedAtMs !== "number" ||
      !Number.isFinite(scannedAtMs) ||
      (volumeId !== undefined && typeof volumeId !== "string")
    ) {
      continue;
    }
    coverage.push({
      provider,
      rootPath,
      sinceMs,
      scannedAtMs,
      ...(volumeId === undefined ? {} : { volumeId }),
    });
  }
  return coverage;
}

/** Drops cached entries only after their usage retention period has expired. */
export function pruneScanCache(cache: ScanCache, retentionCutoffMs: number): number {
  let removed = 0;
  for (const [path, entry] of cache) {
    let latestRetainedAtMs = entry.mtimeMs;
    for (const record of entry.records) {
      latestRetainedAtMs = Math.max(latestRetainedAtMs, record.timestampMs);
    }
    for (const observation of entry.repeatedInputObservations ?? []) {
      latestRetainedAtMs = Math.max(latestRetainedAtMs, observation.observedAtMs);
    }
    if (latestRetainedAtMs < retentionCutoffMs) {
      cache.delete(path);
      removed += 1;
    }
  }
  return removed;
}

/** Within-file de-duplication, applied before an entry is cached. */
export function dedupeWithinFile(records: readonly UsageRecord[]): readonly UsageRecord[] {
  const positions = new Map<string, number>();
  const kept: UsageRecord[] = [];
  for (const record of records) {
    if (record.dedupeKey !== null) {
      const position = positions.get(record.dedupeKey);
      if (position !== undefined) {
        kept[position] = mergeUsageCopies(kept[position]!, record);
        continue;
      }
      positions.set(record.dedupeKey, kept.length);
    }
    kept.push(record);
  }
  return kept;
}
