// oxlint-disable effecttsgo/global-date -- pure aggregation that formats record timestamps with Date and Intl; it never reads the current time
// Intl.DateTimeFormat requires Date to resolve an IANA wall-clock day; this module never reads the clock.
import type {
  UsageBucket,
  UsageCategoryCost,
  UsageDay,
  UsageModelFilter,
  UsageModelSelector,
  UsageResolution,
  UsageProviderKind,
  UsageTokenTotals,
} from "@t3tools/contracts";

import { mergeUsageCopies } from "./usageCopies.ts";
import { addTotals, EMPTY_TOTALS, type UsageRecord } from "./usageTranscripts.ts";
import { lookupRate, priceUsageRecord, type RateTable } from "./usagePricing.ts";
import {
  lowerBound,
  readGroupRange,
  type GroupRange,
  type IndexedGroup,
  type PricedRecord,
} from "./usageRecordIndex.ts";

/** The record fields that pick a bucket; shared by raw records and indexed groups. */
export type BucketDimensions = Pick<
  UsageRecord,
  | "provider"
  | "sourcePath"
  | "model"
  | "sessionId"
  | "nativeSessionId"
  | "turnId"
  | "serviceTier"
  | "serviceTierSource"
>;

export interface UsageDir {
  readonly provider: UsageProviderKind;
  readonly dir: string;
  readonly account?: string;
  readonly machine?: string;
  readonly imported?: boolean;
}

export interface UsageOwnership {
  readonly dirs: readonly UsageDir[];
  readonly workerAccounts: ReadonlyMap<string, string>;
  readonly localAccount: string;
  readonly defaultAccount: string;
  readonly defaultMachine: string;
}

export type UsageOwnershipRecord = Pick<
  BucketDimensions,
  "provider" | "sourcePath" | "nativeSessionId"
>;

export function usageAccountForEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
) {
  return environment.T3CODE_USAGE_ACCOUNT?.trim() || "jared";
}

export function makeUsageOwnership(input: UsageOwnership) {
  const sources = new Map(
    input.dirs.map((source) => [source.provider + "\0" + source.dir, source]),
  );
  return (record: UsageOwnershipRecord) => {
    const source = sources.get(record.provider + "\0" + (record.sourcePath ?? ""));
    const worker =
      record.provider === "codex" && !source?.imported && record.nativeSessionId
        ? input.workerAccounts.get(record.nativeSessionId)
        : undefined;
    return {
      account: worker ?? source?.account ?? input.defaultAccount,
      machine: source?.machine ?? input.defaultMachine,
    };
  };
}

const MAX_DATE_MS = 8_640_000_000_000_000;

function validTimestamp(timestampMs: number): boolean {
  return Number.isFinite(timestampMs) && Math.abs(timestampMs) <= MAX_DATE_MS;
}

function safeRunIdOf(record: BucketDimensions): string {
  return record.nativeSessionId !== undefined &&
    record.nativeSessionId.length > 0 &&
    record.nativeSessionId.length <= 512 &&
    record.nativeSessionId.trim() === record.nativeSessionId
    ? record.nativeSessionId
    : "";
}

/** First instant in `(afterMs, beforeMs]` whose local day is no longer `day`. */
function firstInstantAfterDay(
  toDay: (timestampMs: number) => string,
  day: string,
  afterMs: number,
  beforeMs: number,
): number {
  let low = afterMs + 1;
  let high = beforeMs;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (toDay(middle) === day) low = middle + 1;
    else high = middle;
  }
  return low;
}

const QUARTER_HOUR_MS = 15 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Formats an instant as a `YYYY-MM-DD` day in `timeZone`.
 *
 * `en-CA` yields ISO-ordered parts, which is why it is used here rather than
 * assembling the day from `Date` getters (those are host-local only).
 */
export function makeUsageDayFormatter(timeZone: string): (timestampMs: number) => string | null {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    // An unknown zone should degrade to UTC rather than fail the whole scan.
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  }
  // Cache quarter-hour slots to avoid per-record Intl calls; fixed-offset midnight can split slots and needs exact formatting.
  // UTC midnight always aligns with whole epoch days.
  const slotMs = timeZone === "UTC" ? 24 * HOUR_MS : QUARTER_HOUR_MS;
  const days = new Map<number, string | null>();
  let wallClock: Intl.DateTimeFormat | undefined;
  const offsetAt = (timestampMs: number) => {
    wallClock ??= new Intl.DateTimeFormat("en-CA", {
      timeZone: format.resolvedOptions().timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    const parts: Record<string, number> = {};
    for (const part of wallClock.formatToParts(new Date(timestampMs))) {
      parts[part.type] = Number(part.value);
    }
    const { year = NaN, month = NaN, day = NaN, hour = NaN, minute = NaN, second = NaN } = parts;
    // Callers pass whole seconds, which the wall clock reproduces exactly.
    const offsetMs = Date.UTC(year, month - 1, day, hour, minute, second) - timestampMs;
    return { year, month, day, offsetMs };
  };
  // Fills every slot of the local day containing the slot when the UTC offset is the same at the
  // day's first second, the slot and its last second. Any offset change (DST, a rollback that
  // re-enters the previous date) falls back to the exact slot check for that day.
  let unverifiedDay = { start: 0, end: 0 };
  const fillLocalDay = (slot: number): string | undefined => {
    const slotStart = slot * slotMs;
    if (unverifiedDay.start <= slotStart && slotStart < unverifiedDay.end) return undefined;
    const { year, month, day, offsetMs } = offsetAt(slotStart);
    const start = Date.UTC(year, month - 1, day) - offsetMs;
    const end = Date.UTC(year, month - 1, day + 1) - offsetMs;
    if (!(start >= -MAX_DATE_MS && end <= MAX_DATE_MS && slotStart + slotMs <= end))
      return undefined;
    if (offsetAt(start).offsetMs !== offsetMs || offsetAt(end - 1000).offsetMs !== offsetMs) {
      unverifiedDay = { start, end };
      return undefined;
    }
    const label = format.format(new Date(start));
    for (let s = Math.ceil(start / slotMs); (s + 1) * slotMs <= end; s++) days.set(s, label);
    return label;
  };
  return (timestampMs) => {
    if (!Number.isFinite(timestampMs) || Math.abs(timestampMs) > MAX_DATE_MS) {
      return null;
    }
    const slot = Math.floor(timestampMs / slotMs);
    let day = days.get(slot);
    if (day === undefined && slotMs === QUARTER_HOUR_MS) {
      day = fillLocalDay(slot);
    }
    if (day === undefined) {
      const first = format.format(new Date(Math.max(-MAX_DATE_MS, slot * slotMs)));
      const last = format.format(new Date(Math.min(MAX_DATE_MS, (slot + 1) * slotMs - 1)));
      day = first === last ? first : null;
      days.set(slot, day);
    }
    return day ?? format.format(new Date(timestampMs));
  };
}

export function makeDayFormatter(timeZone: string): (timestampMs: number) => string {
  const toDay = makeUsageDayFormatter(timeZone);
  return (timestampMs) => toDay(timestampMs) ?? "";
}

interface DailyWindowIndex {
  readonly sinceTimeMs: number;
  readonly untilTimeMs: number;
  readonly dayAt: (timestampMs: number) => string | null;
  /** The day holding `timestampMs` and the instant the next one starts. */
  readonly dayRangeAt: (
    timestampMs: number,
  ) => { readonly day: string; readonly endMs: number } | null;
}

function nextIsoDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
}

/** Builds exact local-day boundaries once instead of formatting every record. */
function makeDailyWindowIndex(
  toDay: (timestampMs: number) => string,
  sinceDay: string,
  untilDay: string,
): DailyWindowIndex {
  const firstInstantOfDay = (day: string): number => {
    const center = Date.parse(`${day}T00:00:00Z`);
    let low = center - 26 * HOUR_MS;
    let high = center + 26 * HOUR_MS;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (toDay(middle) < day) low = middle + 1;
      else high = middle;
    }
    return low;
  };

  const days: string[] = [];
  const starts: number[] = [];
  for (let day = sinceDay; day <= untilDay; day = nextIsoDay(day)) {
    days.push(day);
    starts.push(firstInstantOfDay(day));
  }
  const untilTimeMs = firstInstantOfDay(nextIsoDay(untilDay));

  const dayIndexAt = (timestampMs: number): number => {
    if (timestampMs < (starts[0] ?? untilTimeMs) || timestampMs >= untilTimeMs) return -1;
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((starts[middle] ?? untilTimeMs) <= timestampMs) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  };
  return {
    sinceTimeMs: starts[0] ?? untilTimeMs,
    untilTimeMs,
    dayAt: (timestampMs) => days[dayIndexAt(timestampMs)] ?? null,
    dayRangeAt: (timestampMs) => {
      const index = dayIndexAt(timestampMs);
      const day = days[index];
      return day === undefined ? null : { day, endMs: starts[index + 1] ?? untilTimeMs };
    },
  };
}

interface MutableBucket {
  totals: UsageTokenTotals;
  costUsd: number;
  cacheSavingsUsd: number;
  categoryCostUsd: { -readonly [K in keyof UsageCategoryCost]: UsageCategoryCost[K] };
  fastCostUsd: number;
  ultrafastCostUsd: number;
  speedPremiumUsd: number;
  records: number;
  unpricedRecords: number;
  unpricedTokens: number;
  providerReportedRecords: number;
  sessions: Set<string>;
  firstActivityAtMs: number;
  lastActivityAtMs: number;
}

export interface AggregateOptions {
  readonly timeZone: string;
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly rates: RateTable;
  readonly priceOverrides?: RateTable;
  readonly modelFilter?: UsageModelFilter;
  readonly resolution?: UsageResolution;
  readonly sinceTimeMs?: number;
  readonly untilTimeMs?: number;
  readonly providers?: readonly UsageRecord["provider"][];
  readonly sessionIds?: readonly string[];
  readonly runIds?: readonly string[];
  readonly turnIds?: readonly string[];
  readonly modelAliases?: ReadonlyMap<string, string>;
  readonly rateModel?: (provider: UsageProviderKind, model: string) => string | undefined;
  readonly ownership?: (record: BucketDimensions) => {
    readonly account: string;
    readonly machine: string;
  };
  readonly groupBy?: "model" | "session" | "turn" | "run";
}

export function usageTimestampFilter(
  options: Pick<
    AggregateOptions,
    "timeZone" | "sinceDay" | "untilDay" | "sinceTimeMs" | "untilTimeMs"
  >,
) {
  const toDay = makeDayFormatter(options.timeZone);
  return (timestampMs: number) => {
    if (!validTimestamp(timestampMs)) return false;
    if (options.sinceTimeMs !== undefined && options.untilTimeMs !== undefined) {
      return timestampMs >= options.sinceTimeMs && timestampMs < options.untilTimeMs;
    }
    const day = toDay(timestampMs);
    return day !== null && day >= options.sinceDay && day <= options.untilDay;
  };
}

export function resolveModelAliases(
  aliases: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  const resolved = new Map<string, string>();
  for (const model of Object.keys(aliases)) {
    const seen = new Set([model]);
    let target = aliases[model]!;
    while (Object.hasOwn(aliases, target) && !seen.has(target)) {
      seen.add(target);
      target = aliases[target]!;
    }
    if (!Object.hasOwn(aliases, target)) resolved.set(model, target);
  }
  return resolved;
}

/** Matches original IDs, so an alias cannot pull excluded usage into a kept model. */
function keepsUsageRecord(
  filter: UsageModelFilter | undefined,
  record: Pick<UsageRecord, "provider" | "model">,
): boolean {
  if (filter === undefined) return true;
  const model = record.model.trim();
  const matches = (selector: UsageModelSelector) =>
    selector.model === model &&
    (selector.provider === undefined || selector.provider === record.provider);
  return (filter.include?.some(matches) ?? true) && !(filter.exclude?.some(matches) ?? false);
}

const selectorKey = (selector: UsageModelSelector) =>
  JSON.stringify([selector.provider ?? null, selector.model]);

const canonicalSelectors = (selectors: readonly UsageModelSelector[]) =>
  [...new Map(selectors.map((selector) => [selectorKey(selector), selector]))]
    // Code-unit order, so servers in different locales echo the same form.
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, selector]) => selector);

/** Equal filters get one form, so they share scans and clients can compare echoed filters. */
export function canonicalModelFilter(
  filter: UsageModelFilter | undefined,
): UsageModelFilter | undefined {
  if (filter === undefined) return undefined;
  const exclude = filter.exclude?.length ? canonicalSelectors(filter.exclude) : undefined;
  if (filter.include === undefined && exclude === undefined) return undefined;
  return {
    ...(filter.include === undefined ? {} : { include: canonicalSelectors(filter.include) }),
    ...(exclude === undefined ? {} : { exclude }),
  };
}

export interface AggregateResult {
  readonly buckets: readonly UsageBucket[];
  /** Records dropped because an earlier record carried the same dedupe key. */
  readonly duplicatesDropped: number;
  /** Records whose day fell outside the requested window. */
  readonly outOfWindow: number;
}

/**
 * Grok reports each turn once, complete, so real copies are equal. A larger one is a deleted
 * transcript's pre-v17 maximum over turns that shared a prompt id, whichever source it came from.
 */
function smallestGrokCopy(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.min(held.reportedCostUsd, copy.reportedCostUsd);
  const modelCalls =
    held.modelCalls !== undefined && copy.modelCalls !== undefined
      ? Math.min(held.modelCalls, copy.modelCalls)
      : (held.modelCalls ?? copy.modelCalls);
  return {
    ...held,
    ...(modelCalls !== undefined && modelCalls > 1 ? { modelCalls } : {}),
    totals: {
      uncachedInputTokens: Math.min(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.min(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.min(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.min(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.min(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd,
  };
}

/**
 * Accumulates records across files. Claude Code copies records when a session is
 * resumed or forked, so deduplication spans the whole scan.
 */
export class UsageAggregator {
  readonly #buckets = new Map<string, MutableBucket>();
  readonly #seen = new Map<string, PricedRecord>();
  readonly #toDay: (timestampMs: number) => string;
  readonly #hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null;
  readonly #dailyWindow: DailyWindowIndex | null;
  readonly #options: AggregateOptions;
  readonly #providers: ReadonlySet<UsageRecord["provider"]> | null;
  readonly #sessionIds: ReadonlySet<string> | null;
  readonly #runIds: ReadonlySet<string> | null;
  readonly #turnIds: ReadonlySet<string> | null;
  #duplicatesDropped = 0;
  #outOfWindow = 0;

  constructor(options: AggregateOptions) {
    this.#options = options;
    this.#providers = options.providers === undefined ? null : new Set(options.providers);
    this.#sessionIds = options.sessionIds === undefined ? null : new Set(options.sessionIds);
    this.#runIds = options.runIds === undefined ? null : new Set(options.runIds);
    this.#turnIds = options.turnIds === undefined ? null : new Set(options.turnIds);
    this.#toDay = makeDayFormatter(options.timeZone);
    if (options.resolution === "hour") {
      if (options.sinceTimeMs === undefined || options.untilTimeMs === undefined) {
        throw new Error("Hourly usage aggregation requires exact time bounds");
      }
      this.#hourlyWindow = {
        sinceTimeMs: options.sinceTimeMs,
        untilTimeMs: options.untilTimeMs,
      };
      this.#dailyWindow = null;
    } else {
      this.#hourlyWindow = null;
      this.#dailyWindow = makeDailyWindowIndex(this.#toDay, options.sinceDay, options.untilDay);
    }
  }

  /** Prices a record with this aggregation's rates, as `add` does. */
  price(input: UsageRecord): PricedRecord {
    const record = mapUsageModel(
      input,
      this.#options.modelAliases,
      this.#options.rates,
      this.#options.rateModel,
    );
    const priced = priceUsageRecord(this.#options.rates, record, this.#options.priceOverrides);
    return {
      record,
      originalModel: input.model,
      costUsd: priced.costUsd,
      costSource: priced.costSource,
      categoryCostUsd: priced.categoryCostUsd,
      fastCostUsd:
        record.speed === "fast" ||
        record.serviceTier === "priority" ||
        record.serviceTier === "fast"
          ? priced.costUsd
          : 0,
      ultrafastCostUsd: record.speed === "ultrafast" ? priced.costUsd : 0,
      speedPremiumUsd: priced.speedPremiumUsd,
      cacheSavingsUsd: priced.cacheSavingsUsd,
    };
  }

  /** The instants a record must fall in to count. */
  window(): { readonly sinceTimeMs: number; readonly untilTimeMs: number } {
    return this.#hourlyWindow ?? this.#dailyWindow!;
  }

  /**
   * Folds one record in. Returns whether it actually contributed, so callers
   * can derive per-window facts (distinct sessions, for one) from the records
   * that landed rather than everything the mtime prefilter happened to admit.
   */
  add(input: UsageRecord, sourcePath?: string): boolean {
    if (!keepsUsageRecord(this.#options.modelFilter, input)) return false;
    const record = sourcePath === undefined ? input : { ...input, sourcePath };
    return this.addPriced(this.price(record));
  }

  /** `add` for a record priced when its transcript was indexed. */
  addPriced(priced: PricedRecord): boolean {
    const { record } = priced;
    if (
      !keepsUsageRecord(this.#options.modelFilter, {
        provider: record.provider,
        model: priced.originalModel ?? record.model,
      })
    )
      return false;
    if (!this.#accepts(record)) return false;

    if (
      !validTimestamp(record.timestampMs) ||
      (this.#hourlyWindow !== null &&
        (record.timestampMs < this.#hourlyWindow.sinceTimeMs ||
          record.timestampMs >= this.#hourlyWindow.untilTimeMs))
    ) {
      this.#outOfWindow += 1;
      return false;
    }
    const day =
      this.#dailyWindow === null
        ? this.#toDay(record.timestampMs)
        : this.#dailyWindow.dayAt(record.timestampMs);
    if (day === null) {
      this.#outOfWindow += 1;
      return false;
    }

    // A duplicate outside the requested window must not poison an in-window
    // copy from another transcript. The scan admits boundary files by mtime,
    // so this ordering is observable for resumed and forked sessions.
    if (record.dedupeKey !== null) {
      const held = this.#seen.get(record.dedupeKey);
      if (held !== undefined) {
        this.#duplicatesDropped += 1;
        const merged =
          record.provider === "grok"
            ? smallestGrokCopy(held.record, record)
            : mergeUsageCopies(held.record, record);
        if (merged !== held.record) {
          const updated = this.price({ ...merged, model: held.originalModel ?? merged.model });
          const originalDay = this.#toDay(held.record.timestampMs);
          this.#contribute(held, originalDay, -1);
          this.#contribute(updated, originalDay, 1);
          this.#seen.set(record.dedupeKey, updated);
        }
        return false;
      }
      this.#seen.set(record.dedupeKey, priced);
    }
    this.#contribute(priced, day, 1);
    return true;
  }

  /**
   * Folds in every record of an indexed group that falls in the window, one
   * range per day or hour. Returns whether any record contributed. Indexed
   * groups hold no key another transcript shares, so they skip the dedupe pass.
   */
  addGroup(group: IndexedGroup): boolean {
    if (
      !keepsUsageRecord(this.#options.modelFilter, {
        provider: group.provider,
        model: group.originalModel ?? group.model,
      })
    )
      return false;
    if (!this.#accepts(group)) return false;
    const { sinceTimeMs, untilTimeMs } = this.window();
    const start = lowerBound(group.timestamps, sinceTimeMs);
    const end = lowerBound(group.timestamps, untilTimeMs);
    this.#outOfWindow += group.timestamps.length - (end - start);
    let position = start;
    while (position < end) {
      const timestampMs = group.timestamps[position]!;
      let day: string;
      let hourStart = "";
      let bucketEndMs: number;
      if (this.#hourlyWindow !== null) {
        const hour = Math.floor((timestampMs - this.#hourlyWindow.sinceTimeMs) / HOUR_MS);
        bucketEndMs = this.#hourlyWindow.sinceTimeMs + (hour + 1) * HOUR_MS;
        day = this.#toDay(timestampMs);
        hourStart = this.#hourStart(timestampMs);
        // An hour anchored off the zone's midnight can span two local days;
        // records keep the day they happened on, as `add` assigns them.
        if (this.#toDay(bucketEndMs - 1) !== day) {
          bucketEndMs = firstInstantAfterDay(this.#toDay, day, timestampMs, bucketEndMs);
        }
      } else {
        const located = this.#dailyWindow!.dayRangeAt(timestampMs)!;
        day = located.day;
        bucketEndMs = located.endMs;
      }
      const next = Math.min(end, lowerBound(group.timestamps, bucketEndMs));
      this.#accumulate(
        this.#bucketFor(group, day, hourStart),
        readGroupRange(group, position, next),
      );
      position = next;
    }
    return end > start;
  }

  #contribute(priced: PricedRecord, day: string, sign: 1 | -1): void {
    const { record } = priced;
    this.#accumulate(this.#bucketFor(record, day, this.#hourStart(record.timestampMs)), {
      totals: {
        uncachedInputTokens: record.totals.uncachedInputTokens * sign,
        cachedInputTokens: record.totals.cachedInputTokens * sign,
        cacheCreationTokens: record.totals.cacheCreationTokens * sign,
        outputTokens: record.totals.outputTokens * sign,
        reasoningTokens: record.totals.reasoningTokens * sign,
      },
      costUsd: priced.costUsd * sign,
      cacheSavingsUsd: priced.cacheSavingsUsd * sign,
      categoryCostUsd:
        priced.categoryCostUsd == null
          ? null
          : {
              input: priced.categoryCostUsd.input * sign,
              cacheRead: priced.categoryCostUsd.cacheRead * sign,
              cacheWrite: priced.categoryCostUsd.cacheWrite * sign,
              output: priced.categoryCostUsd.output * sign,
            },
      fastCostUsd: (priced.fastCostUsd ?? 0) * sign,
      ultrafastCostUsd: (priced.ultrafastCostUsd ?? 0) * sign,
      speedPremiumUsd: (priced.speedPremiumUsd ?? 0) * sign,
      records: sign,
      unpricedRecords: priced.costSource === "unpriced" ? sign : 0,
      unpricedTokens:
        priced.costSource === "unpriced"
          ? (record.totals.uncachedInputTokens +
              record.totals.cachedInputTokens +
              record.totals.cacheCreationTokens +
              record.totals.outputTokens) *
            sign
          : 0,
      providerReportedRecords: priced.costSource === "providerReported" ? sign : 0,
      firstMs: record.timestampMs,
      lastMs: record.timestampMs,
    });
  }

  #accepts(record: BucketDimensions): boolean {
    const safeRunId = safeRunIdOf(record);
    return !(
      (this.#providers !== null && !this.#providers.has(record.provider)) ||
      (this.#sessionIds !== null && !this.#sessionIds.has(record.sessionId)) ||
      (this.#runIds !== null && !this.#runIds.has(safeRunId)) ||
      (this.#turnIds !== null && (record.turnId === undefined || !this.#turnIds.has(record.turnId)))
    );
  }

  #hourStart(timestampMs: number): string {
    return this.#hourlyWindow === null
      ? ""
      : new Date(
          this.#hourlyWindow.sinceTimeMs +
            Math.floor((timestampMs - this.#hourlyWindow.sinceTimeMs) / HOUR_MS) * HOUR_MS,
        ).toISOString();
  }

  #bucketFor(record: BucketDimensions, day: string, hourStart: string): MutableBucket {
    const safeRunId = safeRunIdOf(record);
    const safeSessionId =
      record.sessionId.length > 0 && record.sessionId.length <= 512 ? record.sessionId : "";
    const sessionId =
      this.#options.groupBy === "session" || this.#options.groupBy === "turn" ? safeSessionId : "";
    const turnId = this.#options.groupBy === "turn" ? (record.turnId ?? "") : "";
    const runId = this.#options.groupBy === "run" ? safeRunId : "";
    const { account, machine } = this.#options.ownership?.(record) ?? {};
    const key = JSON.stringify([
      day,
      hourStart,
      record.provider,
      record.model,
      record.serviceTier ?? "unknown",
      record.serviceTierSource ?? "unknown",
      sessionId,
      turnId,
      runId,
      record.sourcePath ?? "",
      account ?? "",
      machine ?? "",
    ]);
    let bucket = this.#buckets.get(key);
    if (bucket === undefined) {
      bucket = {
        totals: EMPTY_TOTALS,
        costUsd: 0,
        categoryCostUsd: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        fastCostUsd: 0,
        ultrafastCostUsd: 0,
        speedPremiumUsd: 0,
        cacheSavingsUsd: 0,
        records: 0,
        unpricedRecords: 0,
        unpricedTokens: 0,
        providerReportedRecords: 0,
        sessions: new Set<string>(),
        firstActivityAtMs: Number.POSITIVE_INFINITY,
        lastActivityAtMs: Number.NEGATIVE_INFINITY,
      };
      this.#buckets.set(key, bucket);
    }
    const distinctSessionId = this.#options.groupBy === "run" ? safeRunId : safeSessionId;
    if (distinctSessionId !== "") bucket.sessions.add(distinctSessionId);
    return bucket;
  }

  #accumulate(bucket: MutableBucket, range: GroupRange): void {
    bucket.totals = addTotals(bucket.totals, range.totals);
    bucket.costUsd += range.costUsd;
    for (const category of ["input", "cacheRead", "cacheWrite", "output"] as const)
      bucket.categoryCostUsd[category] += range.categoryCostUsd?.[category] ?? 0;
    bucket.fastCostUsd += range.fastCostUsd ?? 0;
    bucket.ultrafastCostUsd += range.ultrafastCostUsd ?? 0;
    bucket.speedPremiumUsd += range.speedPremiumUsd ?? 0;
    bucket.cacheSavingsUsd += range.cacheSavingsUsd;
    bucket.records += range.records;
    bucket.firstActivityAtMs = Math.min(bucket.firstActivityAtMs, range.firstMs);
    bucket.lastActivityAtMs = Math.max(bucket.lastActivityAtMs, range.lastMs);
    bucket.unpricedRecords += range.unpricedRecords;
    bucket.unpricedTokens += range.unpricedTokens;
    bucket.providerReportedRecords += range.providerReportedRecords;
  }

  finish(): AggregateResult {
    const buckets: UsageBucket[] = [];
    for (const [key, bucket] of this.#buckets) {
      const [
        day = "",
        hourStart = "",
        provider = "",
        model = "",
        serviceTier = "unknown",
        serviceTierSource = "unknown",
        sessionId = "",
        turnId = "",
        runId = "",
        sourcePath = "",
        account = "",
        machine = "",
      ] = JSON.parse(key) as string[];
      buckets.push({
        day: day as UsageDay,
        ...(hourStart === "" ? {} : { hourStart }),
        provider: provider as UsageBucket["provider"],
        model,
        ...(sessionId === "" ? {} : { sessionId }),
        ...(runId === "" ? {} : { runId }),
        ...(this.#options.groupBy === "run"
          ? {
              firstActivityAt: new Date(bucket.firstActivityAtMs).toISOString(),
              lastActivityAt: new Date(bucket.lastActivityAtMs).toISOString(),
            }
          : {}),
        ...(turnId === "" ? {} : { turnId }),
        ...(provider === "codex"
          ? {
              serviceTier,
              serviceTierSource: serviceTierSource as UsageBucket["serviceTierSource"],
            }
          : {}),
        ...(sourcePath === "" ? {} : { sourcePath }),
        ...(account === "" ? {} : { account }),
        ...(machine === "" ? {} : { machine }),
        categoryCostUsd: bucket.categoryCostUsd,
        fastCostUsd: bucket.fastCostUsd,
        ultrafastCostUsd: bucket.ultrafastCostUsd,
        speedPremiumUsd: bucket.speedPremiumUsd,
        totals: bucket.totals,
        costUsd: bucket.costUsd,
        cacheSavingsUsd: bucket.cacheSavingsUsd,
        costSource: resolveCostSource(bucket),
        records: bucket.records,
        unpricedRecords: bucket.unpricedRecords,
        unpricedTokens: bucket.unpricedTokens,
        sessions: bucket.sessions.size,
      });
    }
    // Stable ordering keeps payloads diffable and snapshot tests meaningful.
    buckets.sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        (a.hourStart ?? "").localeCompare(b.hourStart ?? "") ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    );

    return {
      buckets,
      duplicatesDropped: this.#duplicatesDropped,
      outOfWindow: this.#outOfWindow,
    };
  }
}

/**
 * A bucket mixes records from one model, but their cost provenance can differ
 * when only some records carried a reported cost. The weakest provenance in the
 * bucket wins so the UI never overstates confidence.
 */
function resolveCostSource(bucket: MutableBucket): UsageBucket["costSource"] {
  if (bucket.unpricedRecords === bucket.records) return "unpriced";
  if (bucket.providerReportedRecords === bucket.records) return "providerReported";
  return "modelPriced";
}

export function mapUsageModel(
  record: UsageRecord,
  aliases?: ReadonlyMap<string, string>,
  rates?: RateTable,
  providerRateModel?: AggregateOptions["rateModel"],
): UsageRecord {
  const model = aliases?.get(record.model);
  if (model === undefined) return record;
  const { rateModel: _rateModel, ...rest } = record;
  const rateModel =
    rates && lookupRate(rates, model) === null
      ? providerRateModel?.(record.provider, model)
      : undefined;
  return rateModel === undefined ? { ...rest, model } : { ...rest, model, rateModel };
}
