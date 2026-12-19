import type { UsageQuotaInterval, UsageTokenTotals } from "@t3tools/contracts";
import type { QuotaEnvironment } from "@t3tools/shared/usageQuota";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";

const ENDPOINT = "https://codex-resets.com/api/v1/resets?limit=100&order=desc";
const STATUS_ENDPOINT = "https://codex-resets.com/api/v1/status";
const SCHEDULED_RESET_POLL_MS = 10 * 60_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_INTERVALS = 64;

export interface PublicResetAnnouncement {
  readonly id: string;
  readonly resetType: "regular" | "banked";
  readonly announcedAt: string;
  readonly text: string;
  readonly sourceType: "x_post" | "observed";
  readonly sourceUrl: string | null;
}

export interface ScheduledPublicReset {
  readonly id: string;
  readonly resetType: "regular";
  readonly announcedAt: string;
  readonly scheduledFor: string;
  readonly text: string;
  readonly sourceType: "x_post" | "observed";
  readonly sourceUrl: string | null;
}

export interface ScheduledPublicResetSnapshot {
  readonly scheduledReset: ScheduledPublicReset | null;
  readonly checkedAt: number | null;
  readonly status: "idle" | "loading" | "ready" | "unavailable";
}

export interface PublicResetHistory {
  readonly announcements: readonly PublicResetAnnouncement[];
  readonly checkedAt: number | null;
  readonly status: "loading" | "ready" | "unavailable";
}

export interface PublicResetPeriod {
  readonly interval: UsageQuotaInterval;
  readonly startedBy: PublicResetAnnouncement;
  readonly endedBy: PublicResetAnnouncement;
}

export interface PublicResetModelEstimate {
  readonly model: string;
  readonly totals: UsageTokenTotals;
  readonly costUsd: number;
  readonly records: number;
  readonly unpricedRecords: number;
}

export interface PublicResetCostEstimate extends PublicResetPeriod {
  readonly costUsd: number | null;
  readonly records: number;
  readonly unpricedRecords: number;
  readonly models: readonly PublicResetModelEstimate[];
  readonly reason: string | null;
}

const decodeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);
class PublicResetHistoryUnavailable extends Schema.TaggedError<PublicResetHistoryUnavailable>()(
  "PublicResetHistoryUnavailable",
  {},
) {}

const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const instant = (value: unknown): value is string =>
  typeof value === "string" && value.endsWith("Z") && Number.isFinite(Date.parse(value));

function decodeSource(value: unknown) {
  const source = object(value);
  if (!source) return null;
  if (
    source.type === "x_post" &&
    source.author === "thsottiaux" &&
    typeof source.url === "string" &&
    /^https:\/\/x\.com\/thsottiaux\/status\/\d+$/.test(source.url)
  ) {
    return { sourceType: "x_post" as const, sourceUrl: source.url };
  }
  if (source.type !== "observed") return null;
  if (source.url === undefined) return { sourceType: "observed" as const, sourceUrl: null };
  if (
    typeof source.url !== "string" ||
    !/^https:\/\/x\.com\/thsottiaux\/status\/\d+$/.test(source.url)
  ) {
    return null;
  }
  return { sourceType: "observed" as const, sourceUrl: source.url };
}

/** Decode the documented v1 response without trusting its text or outbound links. */
export function decodePublicResetHistory(
  value: unknown,
  now: number,
): readonly PublicResetAnnouncement[] | null {
  const root = object(value);
  const meta = object(root?.meta);
  if (meta?.api_version !== "v1" || !instant(meta.generated_at) || !Array.isArray(root?.data))
    return null;
  const announcements = new Map<string, PublicResetAnnouncement>();
  for (const candidate of root.data) {
    const item = object(candidate);
    const source = decodeSource(item?.source);
    if (
      !item ||
      typeof item.id !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(item.id) ||
      (item.reset_type !== "regular" && item.reset_type !== "banked") ||
      !instant(item.announced_at) ||
      Date.parse(item.announced_at) > now + 5 * 60_000 ||
      typeof item.text !== "string" ||
      item.text.length > 20_000 ||
      !source
    ) {
      return null;
    }
    const announcement: PublicResetAnnouncement = {
      id: item.id,
      resetType: item.reset_type,
      announcedAt: item.announced_at,
      text: item.text,
      ...source,
    };
    const previous = announcements.get(announcement.id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(announcement)) return null;
    announcements.set(announcement.id, announcement);
  }
  return [...announcements.values()].sort((a, b) =>
    a.announcedAt === b.announcedAt
      ? a.id.localeCompare(b.id)
      : a.announcedAt.localeCompare(b.announcedAt),
  );
}

/** Decode the documented v1 status response for an active regular scheduled reset. */
export function decodeScheduledPublicReset(
  value: unknown,
  now: number,
): ScheduledPublicReset | null {
  const root = object(value);
  const meta = object(root?.meta);
  const data = object(root?.data);
  if (meta?.api_version !== "v1" || !instant(meta.generated_at) || !data) return null;
  const scheduled = object(data.scheduled_reset);
  if (!scheduled) return null;
  const source = decodeSource(scheduled.source);
  if (
    scheduled.status !== "scheduled" ||
    scheduled.reset_type !== "regular" ||
    typeof scheduled.id !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(scheduled.id) ||
    !instant(scheduled.announced_at) ||
    Date.parse(scheduled.announced_at) > now + 5 * 60_000 ||
    !instant(scheduled.scheduled_for) ||
    typeof scheduled.text !== "string" ||
    scheduled.text.length > 20_000 ||
    !source
  ) {
    return null;
  }
  return {
    id: scheduled.id,
    resetType: "regular",
    announcedAt: scheduled.announced_at,
    scheduledFor: scheduled.scheduled_for,
    text: scheduled.text,
    ...source,
  };
}

/**
 * Returns the active Thibault scheduled reset when it is still in the future and earlier than
 * Codex's natural weekly reset (or when no Codex reading exists yet).
 */
export function activeScheduledCodexReset(
  scheduledReset: ScheduledPublicReset | null,
  naturalResetMs: number | undefined,
  now: number,
): { readonly reset: ScheduledPublicReset; readonly ms: number } | null {
  if (!scheduledReset) return null;
  const ms = Date.parse(scheduledReset.scheduledFor);
  if (!Number.isFinite(ms) || ms <= now) return null;
  if (naturalResetMs !== undefined && ms >= naturalResetMs) return null;
  return { reset: scheduledReset, ms };
}

/** Regular announcements bound estimated periods. Banked grants need user redemption first. */
export function publicResetPeriods(
  announcements: readonly PublicResetAnnouncement[],
): readonly PublicResetPeriod[] {
  const regular = announcements
    .filter((announcement) => announcement.resetType === "regular")
    .filter(
      (announcement, index, all) =>
        all.findIndex((candidate) => candidate.announcedAt === announcement.announcedAt) === index,
    )
    .sort((a, b) => a.announcedAt.localeCompare(b.announcedAt))
    .slice(-(MAX_INTERVALS + 1));
  return regular.slice(0, -1).map((startedBy, index) => {
    const endedBy = regular[index + 1]!;
    return {
      interval: {
        id: `codex-resets:${startedBy.id}`,
        sinceTime: startedBy.announcedAt,
        untilTime: endedBy.announcedAt,
      },
      startedBy,
      endedBy,
    };
  });
}

export const publicResetIntervals = (announcements: readonly PublicResetAnnouncement[]) =>
  publicResetPeriods(announcements).map((period) => period.interval);

const emptyTotals = (): UsageTokenTotals => ({
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
});

const fingerprintKey = (fingerprint: {
  readonly hostId: string;
  readonly provider: string;
  readonly resolvedHomePath: string;
  readonly volumeId: string;
}) =>
  JSON.stringify([
    fingerprint.hostId,
    fingerprint.provider,
    fingerprint.resolvedHomePath,
    fingerprint.volumeId,
  ]);

/** Aggregate exact transcript rows while keeping partial and unpriced periods visibly unknown. */
export function publicResetCostEstimates(
  announcements: readonly PublicResetAnnouncement[],
  environments: readonly QuotaEnvironment[],
): readonly PublicResetCostEstimate[] {
  return publicResetPeriods(announcements).map((period) => {
    const seen = new Set<string>();
    const models = new Map<string, PublicResetModelEstimate>();
    let costUsd = 0;
    let records = 0;
    let unpricedRecords = 0;
    let complete = environments.length > 0;
    for (const environment of [...environments].sort((a, b) =>
      a.environmentId.localeCompare(b.environmentId),
    )) {
      const summary = environment.summary;
      if (!summary || environment.error) {
        complete = false;
        continue;
      }
      const sources = summary.sources.filter(
        (source) => source.fingerprint.provider === "codex" && source.status !== "missing",
      );
      for (const snapshot of summary.quotaCostSnapshots ?? []) {
        if (
          snapshot.fingerprint.provider !== "codex" ||
          sources.some(
            (source) => fingerprintKey(source.fingerprint) === fingerprintKey(snapshot.fingerprint),
          )
        )
          continue;
        sources.push({
          fingerprint: snapshot.fingerprint,
          status: "ok",
          scannedFiles: 0,
          skippedFiles: 0,
          malformedRecords: 0,
          distinctSessions: 0,
          message: null,
        });
      }
      for (const source of sources) {
        const key = fingerprintKey(source.fingerprint);
        if (seen.has(key)) continue;
        const saved = summary.quotaCostSnapshots?.find(
          (candidate) =>
            candidate.sinceTime === period.interval.sinceTime &&
            candidate.untilTime === period.interval.untilTime &&
            fingerprintKey(candidate.fingerprint) === key,
        );
        const row = saved
          ? { ...saved, complete: true, unpricedRecords: 0 }
          : summary.quotaCosts?.find(
              (candidate) =>
                candidate.intervalId === period.interval.id &&
                fingerprintKey(candidate.fingerprint) === key,
            );
        if (!row) {
          complete = false;
          continue;
        }
        seen.add(key);
        if (!row.complete || (!saved && source.status !== "ok")) complete = false;
        costUsd += row.costUsd;
        records += row.records;
        unpricedRecords += row.unpricedRecords;
        for (const model of row.models ?? []) {
          const previous = models.get(model.model);
          const totals = previous?.totals ?? emptyTotals();
          models.set(model.model, {
            model: model.model,
            costUsd: (previous?.costUsd ?? 0) + model.costUsd,
            records: (previous?.records ?? 0) + model.records,
            unpricedRecords: (previous?.unpricedRecords ?? 0) + model.unpricedRecords,
            totals: {
              uncachedInputTokens: totals.uncachedInputTokens + model.totals.uncachedInputTokens,
              cachedInputTokens: totals.cachedInputTokens + model.totals.cachedInputTokens,
              cacheCreationTokens: totals.cacheCreationTokens + model.totals.cacheCreationTokens,
              outputTokens: totals.outputTokens + model.totals.outputTokens,
              reasoningTokens: totals.reasoningTokens + model.totals.reasoningTokens,
            },
          });
        }
      }
    }
    let reason: string | null = null;
    if (environments.length === 0) reason = "No computers are selected.";
    else if (
      !complete ||
      (environments.some(
        (entry) =>
          entry.isPending ||
          entry.error !== null ||
          entry.summary === null ||
          entry.summary?.sources.some(
            (source) => source.fingerprint.provider === "codex" && source.status === "partial",
          ),
      ) &&
        seen.size === 0)
    )
      reason = "Still counting";
    else if (seen.size === 0) reason = "No Codex transcript source is available for this period.";
    else if (unpricedRecords > 0)
      reason = "Some matching records have no model price, so the period total is withheld.";
    else if (records === 0)
      reason = "No matching transcript usage was found. Missing history is not zero usage.";
    return {
      ...period,
      costUsd: reason === null ? costUsd : null,
      records,
      unpricedRecords,
      models: [...models.values()].sort((a, b) => b.costUsd - a.costUsd),
      reason,
    };
  });
}

/** No account, transcript, credential, referrer, or trace data accompanies this public read. */
export function watchPublicResetHistory(onHistory: (history: PublicResetHistory) => void) {
  const read = Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get(ENDPOINT);
    if (response.status < 200 || response.status >= 300)
      return yield* new PublicResetHistoryUnavailable();
    const body = yield* response.text;
    if (body.length > MAX_RESPONSE_BYTES) return yield* new PublicResetHistoryUnavailable();
    const document = yield* decodeJson(body);
    const now = yield* Clock.currentTimeMillis;
    const announcements = decodePublicResetHistory(document, now);
    if (!announcements) return yield* new PublicResetHistoryUnavailable();
    return {
      announcements,
      checkedAt: now,
      status: "ready",
    } satisfies PublicResetHistory;
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.catch(() =>
      Effect.map(
        Clock.currentTimeMillis,
        (now) =>
          ({
            announcements: [],
            checkedAt: now,
            status: "unavailable",
          }) satisfies PublicResetHistory,
      ),
    ),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(FetchHttpClient.RequestInit, {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-cache",
      headers: { Accept: "application/json" },
    }),
  );
  let stopped = false;
  let pending: Promise<boolean> | null = null;
  let requestFiber: Fiber.Fiber<PublicResetHistory> | null = null;
  const refresh = (): Promise<boolean> => {
    if (stopped) return Promise.resolve(false);
    if (pending) return pending;
    requestFiber = Effect.runFork(read);
    pending = Effect.runPromise(Fiber.join(requestFiber))
      .then(
        (history) => {
          if (!stopped) onHistory(history);
          return !stopped && history.status === "ready";
        },
        () => {
          if (!stopped)
            onHistory({
              announcements: [],
              checkedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
              status: "unavailable",
            });
          return false;
        },
      )
      .finally(() => {
        pending = null;
        requestFiber = null;
      });
    return pending;
  };
  const poll = Effect.runFork(
    Effect.promise(refresh).pipe(Effect.repeat(Schedule.spaced("4 hours"))),
  );
  return {
    refresh,
    stop: () => {
      stopped = true;
      Effect.runFork(Fiber.interrupt(poll));
      if (requestFiber) Effect.runFork(Fiber.interrupt(requestFiber));
    },
  };
}

const INITIAL_SCHEDULED_SNAPSHOT: ScheduledPublicResetSnapshot = {
  scheduledReset: null,
  checkedAt: null,
  status: "idle",
};

let scheduledSnapshot: ScheduledPublicResetSnapshot = INITIAL_SCHEDULED_SNAPSHOT;
const scheduledListeners = new Set<() => void>();
let scheduledPending: Promise<ScheduledPublicReset | null> | null = null;
let scheduledRequestFiber: Fiber.Fiber<ScheduledPublicResetSnapshot> | null = null;
let scheduledPollFiber: Fiber.Fiber<number> | null = null;
let scheduledVisibilityHandler: (() => void) | null = null;

function isPageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function emitScheduledSnapshot(next: ScheduledPublicResetSnapshot) {
  if (
    scheduledSnapshot.status === next.status &&
    scheduledSnapshot.checkedAt === next.checkedAt &&
    JSON.stringify(scheduledSnapshot.scheduledReset) === JSON.stringify(next.scheduledReset)
  ) {
    return;
  }
  scheduledSnapshot = next;
  for (const listener of scheduledListeners) listener();
}

export function getScheduledPublicResetSnapshot(): ScheduledPublicResetSnapshot {
  return scheduledSnapshot;
}

/**
 * Fetches `codex-resets.com/api/v1/status` once, joining concurrent callers and gracefully
 * falling back on network, timeout, or schema errors.
 */
export function refreshScheduledPublicReset(): Promise<ScheduledPublicReset | null> {
  if (scheduledPending) return scheduledPending;
  const read = Effect.suspend(() =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(STATUS_ENDPOINT);
      if (response.status < 200 || response.status >= 300) {
        return yield* new PublicResetHistoryUnavailable();
      }
      const body = yield* response.text;
      if (body.length > MAX_RESPONSE_BYTES) {
        return yield* new PublicResetHistoryUnavailable();
      }
      const document = yield* decodeJson(body);
      const now = yield* Clock.currentTimeMillis;
      const scheduledReset = decodeScheduledPublicReset(document, now);
      return {
        scheduledReset,
        checkedAt: now,
        status: "ready",
      } satisfies ScheduledPublicResetSnapshot;
    }).pipe(
      Effect.timeout("10 seconds"),
      Effect.catch(() =>
        Effect.map(Clock.currentTimeMillis, (now): ScheduledPublicResetSnapshot => ({
          scheduledReset: scheduledSnapshot.scheduledReset,
          checkedAt: now,
          status: "unavailable",
        })),
      ),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(FetchHttpClient.RequestInit, {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-cache",
        headers: { Accept: "application/json" },
      }),
    ),
  );
  if (scheduledSnapshot.status === "idle") {
    emitScheduledSnapshot({ ...scheduledSnapshot, status: "loading" });
  }
  scheduledRequestFiber = Effect.runFork(read);
  scheduledPending = Effect.runPromise(Fiber.join(scheduledRequestFiber))
    .then(
      (next) => {
        emitScheduledSnapshot(next);
        return next.scheduledReset;
      },
      () => {
        emitScheduledSnapshot({
          scheduledReset: scheduledSnapshot.scheduledReset,
          checkedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
          status: "unavailable",
        });
        return scheduledSnapshot.scheduledReset;
      },
    )
    .finally(() => {
      scheduledPending = null;
      scheduledRequestFiber = null;
    });
  return scheduledPending;
}

function maybeRefreshScheduledReset() {
  if (!isPageVisible()) return;
  const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
  if (
    scheduledSnapshot.checkedAt === null ||
    now - scheduledSnapshot.checkedAt >= SCHEDULED_RESET_POLL_MS
  ) {
    void refreshScheduledPublicReset();
  }
}

/**
 * Shared subscription for scheduled Codex resets. Polls every 10 minutes while visible and shares
 * one request across all mounted subscribers (e.g. `WeeklyLimits` and `TodayQuotaStrip`).
 */
export function subscribeScheduledPublicReset(listener: () => void): () => void {
  scheduledListeners.add(listener);
  if (scheduledListeners.size === 1) {
    scheduledPollFiber = Effect.runFork(
      Effect.sync(maybeRefreshScheduledReset).pipe(Effect.repeat(Schedule.spaced("10 minutes"))),
    );
    if (typeof document !== "undefined") {
      scheduledVisibilityHandler = () => {
        if (document.visibilityState === "visible") maybeRefreshScheduledReset();
      };
      document.addEventListener("visibilitychange", scheduledVisibilityHandler);
    }
  }
  return () => {
    scheduledListeners.delete(listener);
    if (scheduledListeners.size === 0) {
      if (scheduledPollFiber !== null) {
        Effect.runFork(Fiber.interrupt(scheduledPollFiber));
        scheduledPollFiber = null;
      }
      if (scheduledVisibilityHandler !== null && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", scheduledVisibilityHandler);
        scheduledVisibilityHandler = null;
      }
    }
  };
}

/** Resets the module-level scheduled reset cache and timers; intended for tests only. */
export function resetScheduledPublicResetStoreForTests() {
  if (scheduledPollFiber !== null) {
    Effect.runFork(Fiber.interrupt(scheduledPollFiber));
    scheduledPollFiber = null;
  }
  if (scheduledVisibilityHandler !== null && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", scheduledVisibilityHandler);
    scheduledVisibilityHandler = null;
  }
  if (scheduledRequestFiber !== null) {
    Effect.runFork(Fiber.interrupt(scheduledRequestFiber));
    scheduledRequestFiber = null;
  }
  scheduledPending = null;
  scheduledSnapshot = INITIAL_SCHEDULED_SNAPSHOT;
  scheduledListeners.clear();
}
