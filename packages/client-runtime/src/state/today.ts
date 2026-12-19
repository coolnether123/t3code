import {
  formatTodayCategory,
  inTodaySorting,
  TODAY_CATEGORY_LABELS,
  TodayCard as TodayCardSchema,
  type BodyRequest,
  type BodySnapshot,
  type EnvironmentId,
  type TodayAction,
  type TodayCard,
  type TodayCardOption,
  type TodayCategoryCount,
  type TodayMode,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
export * from "./todayBody.ts";
export {
  formatTodayCategory,
  TODAY_CATEGORY_LABELS,
  type TodayAction,
  type TodayCard,
  type TodayCardOption,
  type TodayCategoryCount,
  type TodayMode,
};

export const decodeToday = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(TodayCardSchema)),
);

export const inSorting = inTodaySorting;

export function todayInput(
  mode: TodayMode,
  action?: TodayAction,
  row?: TodayCard,
  group?: readonly TodayCard[],
  options?: { readonly refresh?: boolean | undefined },
) {
  return {
    mode,
    ...(action ? { action } : {}),
    ...(row ? { id: row.id, version: row.version } : {}),
    ...(group ? { items: group.map(({ id, version }) => ({ id, version })) } : {}),
    ...(options?.refresh ? { refresh: true } : {}),
  };
}

export function ticketLine(row: TodayCard) {
  if (!row.move) return "";
  const stamp = (s?: string | null) => s?.split("T")[0] ?? "none recorded";
  return (
    row.move +
    " · " +
    String(row.days) +
    " business days · In " +
    stamp(row.inbound) +
    " · Out " +
    stamp(row.outbound)
  );
}

// Confirmed actions and replies come before dates inferred from mail.
export function todayCardPriority(row: TodayCard): 0 | 1 | 2 {
  if (row.state === "reopened" || row.state === "followup" || row.section === "Updates") return 0;
  if (row.move === "You" || (row.band === "Today" && row.section !== "Mail")) return 1;
  return 2;
}

export function todayPrimaryStep(row: TodayCard): string {
  const sentences = row.next.split(/(?<=[.!?])\s+/);
  const actionLine = sentences.find((line) =>
    /^(call|check|confirm|review|ask|send|reply|verify|open|compare|decide)\b/i.test(line),
  );
  return actionLine ?? row.next;
}

/** Returns non-empty detail lines without repeating the displayed summary or duplicate fields. */
export function todayCardDetails(
  row: TodayCard,
  displayedSummary: string,
): {
  readonly notes: readonly string[];
  readonly unchecked: string | null;
} {
  const seen = new Set<string>();
  const add = (value: string | undefined | null, out: string[]) => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    const normalized = trimmed.toLowerCase();
    if (seen.has(normalized)) return;
    seen.add(normalized);
    out.push(trimmed);
  };
  const displayed = displayedSummary.trim().toLowerCase();
  if (displayed) seen.add(displayed);
  const displayedWhy = row.why?.trim().toLowerCase();
  if (displayedWhy) seen.add(displayedWhy);

  const notes: string[] = [];
  add(row.next, notes);
  add(row.think, notes);
  add(row.fix, notes);

  const uncheckedRaw = row.unchecked.trim();
  const unchecked =
    uncheckedRaw && !/^none\.?$/i.test(uncheckedRaw) && !seen.has(uncheckedRaw.toLowerCase())
      ? uncheckedRaw
      : null;

  return { notes, unchecked };
}

export function countTodayCategories(rows: readonly TodayCard[]): TodayCategoryCount[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.section, (counts.get(row.section) ?? 0) + 1);
  }
  return Array.from(counts, ([key, count]) => ({
    key,
    label: formatTodayCategory(key),
    count,
  })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export function filterTodayCards(
  rows: readonly TodayCard[],
  options: {
    readonly sorting: boolean;
    readonly category?: string | null | undefined;
    readonly query?: string | undefined;
  },
): TodayCard[] {
  const category = options.category ?? null;
  const query = options.query?.trim().toLowerCase() ?? "";
  return rows.filter((row) => {
    if (inSorting(row) !== options.sorting) return false;
    if (category !== null && row.section !== category) return false;
    if (!query) return true;
    const haystack = [
      row.title,
      row.section,
      formatTodayCategory(row.section),
      row.band ?? "",
      row.state,
      row.next,
      row.why ?? "",
      ...(row.options?.flatMap((option) => [option.label, option.detail ?? ""]) ?? []),
      row.changed,
      row.proof ?? "",
      row.latest ?? "",
      row.move ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });
}

export function applyOptimisticTodayAction(
  rows: readonly TodayCard[],
  action: TodayAction,
  target: Pick<TodayCard, "id">,
): readonly TodayCard[] {
  if (action === "chat" || action === "talk" || action === "group") return rows;
  return rows.map((row) => {
    if (row.id !== target.id) return row;
    switch (action) {
      case "done":
        return { ...row, state: "done", undo: true };
      case "step":
        return { ...row, state: "waiting", undo: true };
      case "reopen":
        return { ...row, state: "reopened", undo: false };
      case "undo":
        return { ...row, state: "open", undo: false };
      case "approve":
        return { ...row, approved: true };
    }
  });
}

export function applyOptimisticBodyRequest(
  snapshot: BodySnapshot | null,
  request: BodyRequest,
  nowMs: number,
): BodySnapshot | null {
  if (!snapshot || request.kind === "read") return snapshot;
  if (request.kind === "confirmSleep") {
    const prevDay = DateTime.formatIso(
      DateTime.makeUnsafe(Date.parse(`${request.day}T12:00:00Z`) - 86_400_000),
    ).slice(0, 10);
    const hasDayBed = snapshot.observations.some(
      (entry) => entry.day === request.day && entry.field === "bed",
    );
    return {
      ...snapshot,
      observations: snapshot.observations.map((entry) => {
        const isDaySleep =
          entry.day === request.day &&
          (entry.field === "bed" || entry.field === "wake" || entry.field === "sleep") &&
          entry.source === "inferred";
        const isPrevBed =
          !hasDayBed &&
          entry.day === prevDay &&
          entry.field === "bed" &&
          entry.source === "inferred";
        if (!isDaySleep && !isPrevBed) return entry;
        return {
          day: entry.day,
          field: entry.field,
          value: entry.value,
          at: entry.at,
          source: "manual",
        };
      }),
    };
  }
  if (request.kind === "adjustSleep") {
    const remaining = snapshot.observations.filter(
      (entry) =>
        !(
          entry.day === request.day &&
          (entry.field === "bed" ||
            entry.field === "wake" ||
            (entry.field === "sleep" && entry.source === "inferred"))
        ),
    );
    return {
      ...snapshot,
      observations: [
        ...remaining,
        {
          day: request.day,
          field: "bed" as const,
          value: request.bed,
          at: nowMs,
          source: "manual" as const,
        },
        {
          day: request.day,
          field: "wake" as const,
          value: request.wake,
          at: nowMs,
          source: "manual" as const,
        },
      ].sort((a, b) => a.day.localeCompare(b.day) || a.field.localeCompare(b.field)),
    };
  }
  const remaining = snapshot.observations.filter(
    (entry) => !(entry.day === request.day && entry.field === request.field),
  );
  if (request.value === null) {
    return { ...snapshot, observations: remaining };
  }
  const value = request.field === "bed" || request.field === "wake" ? nowMs : request.value;
  return {
    ...snapshot,
    observations: [
      ...remaining,
      { day: request.day, field: request.field, value, at: nowMs, source: "manual" as const },
    ].sort((a, b) => a.day.localeCompare(b.day) || a.field.localeCompare(b.field)),
  };
}

export const TODAY_CLIENT_STALE_MS = 60_000;

export interface TodayModeCache {
  readonly rows: readonly TodayCard[];
  readonly loadedAt: number | null;
  readonly fetchedAt: number | null;
  readonly refreshing: boolean;
  readonly error: string | null;
}

export interface TodayEnvironmentCache {
  readonly Personal: TodayModeCache;
  readonly Work: TodayModeCache;
  readonly body: BodySnapshot | null;
  readonly bodyLoadedAt: number | null;
  readonly bodyFetchedAt: number | null;
  readonly bodyRefreshing: boolean;
  readonly bodyError: string | null;
}

const EMPTY_MODE_CACHE: TodayModeCache = {
  rows: [],
  loadedAt: null,
  fetchedAt: null,
  refreshing: false,
  error: null,
};

export const EMPTY_TODAY_ENVIRONMENT_CACHE: TodayEnvironmentCache = {
  Personal: EMPTY_MODE_CACHE,
  Work: EMPTY_MODE_CACHE,
  body: null,
  bodyLoadedAt: null,
  bodyFetchedAt: null,
  bodyRefreshing: false,
  bodyError: null,
};

export interface TodayCacheStore {
  readonly getSnapshot: (environmentId: EnvironmentId | null) => TodayEnvironmentCache;
  readonly subscribe: (listener: () => void) => () => void;
  readonly isModeStale: (
    environmentId: EnvironmentId,
    mode: TodayMode,
    now: number,
    staleMs?: number,
  ) => boolean;
  readonly isBodyStale: (environmentId: EnvironmentId, now: number, staleMs?: number) => boolean;
  readonly setModeRefreshing: (
    environmentId: EnvironmentId,
    mode: TodayMode,
    refreshing: boolean,
  ) => void;
  readonly setModeData: (
    environmentId: EnvironmentId,
    mode: TodayMode,
    rows: readonly TodayCard[],
    timestamps: { readonly loadedAt: number; readonly fetchedAt?: number | undefined },
  ) => void;
  readonly setModeError: (
    environmentId: EnvironmentId,
    mode: TodayMode,
    error: string | null,
  ) => void;
  readonly setBodyRefreshing: (environmentId: EnvironmentId, refreshing: boolean) => void;
  readonly setBodyData: (
    environmentId: EnvironmentId,
    snapshot: BodySnapshot | null,
    timestamps: { readonly loadedAt: number; readonly fetchedAt?: number | undefined },
  ) => void;
  readonly setBodyError: (environmentId: EnvironmentId, error: string | null) => void;
  readonly reset: (environmentId?: EnvironmentId) => void;
}

export function createTodayCacheStore(): TodayCacheStore {
  const byEnvironment = new Map<EnvironmentId, TodayEnvironmentCache>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const getOrEmpty = (environmentId: EnvironmentId | null): TodayEnvironmentCache =>
    environmentId === null
      ? EMPTY_TODAY_ENVIRONMENT_CACHE
      : (byEnvironment.get(environmentId) ?? EMPTY_TODAY_ENVIRONMENT_CACHE);

  const update = (
    environmentId: EnvironmentId,
    updater: (current: TodayEnvironmentCache) => TodayEnvironmentCache,
  ) => {
    const current = getOrEmpty(environmentId);
    const next = updater(current);
    if (next === current) return;
    byEnvironment.set(environmentId, next);
    emit();
  };

  return {
    getSnapshot: getOrEmpty,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isModeStale: (environmentId, mode, now, staleMs = TODAY_CLIENT_STALE_MS) => {
      const entry = getOrEmpty(environmentId)[mode];
      return entry.loadedAt === null || now - entry.loadedAt >= staleMs;
    },
    isBodyStale: (environmentId, now, staleMs = TODAY_CLIENT_STALE_MS) => {
      const entry = getOrEmpty(environmentId);
      return entry.bodyLoadedAt === null || now - entry.bodyLoadedAt >= staleMs;
    },
    setModeRefreshing: (environmentId, mode, refreshing) =>
      update(environmentId, (current) =>
        current[mode].refreshing === refreshing
          ? current
          : {
              ...current,
              [mode]: { ...current[mode], refreshing },
            },
      ),
    setModeData: (environmentId, mode, rows, { loadedAt, fetchedAt }) =>
      update(environmentId, (current) => ({
        ...current,
        [mode]: {
          rows,
          loadedAt,
          fetchedAt: fetchedAt ?? loadedAt,
          refreshing: false,
          error: null,
        },
      })),
    setModeError: (environmentId, mode, error) =>
      update(environmentId, (current) => ({
        ...current,
        [mode]: {
          ...current[mode],
          refreshing: false,
          error,
        },
      })),
    setBodyRefreshing: (environmentId, bodyRefreshing) =>
      update(environmentId, (current) =>
        current.bodyRefreshing === bodyRefreshing ? current : { ...current, bodyRefreshing },
      ),
    setBodyData: (environmentId, body, { loadedAt, fetchedAt }) =>
      update(environmentId, (current) => ({
        ...current,
        body,
        bodyLoadedAt: loadedAt,
        bodyFetchedAt: fetchedAt ?? loadedAt,
        bodyRefreshing: false,
        bodyError: null,
      })),
    setBodyError: (environmentId, bodyError) =>
      update(environmentId, (current) => ({
        ...current,
        bodyRefreshing: false,
        bodyError,
      })),
    reset: (environmentId) => {
      if (environmentId === undefined) {
        if (byEnvironment.size === 0) return;
        byEnvironment.clear();
      } else if (!byEnvironment.delete(environmentId)) {
        return;
      }
      emit();
    },
  };
}
