import {
  formatTodayCategory,
  inTodaySorting,
  OrchestratorMcpFailure,
  TodayCard as TodayCardSchema,
  type BodyRequest,
  type TodayCard,
  type TodayCategoryCount,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Today from "../../../today.ts";
import { currentBodyDay, summarizeBodySnapshot, validCheckIn } from "../../../todayBody.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TodayToolkit } from "./tools.ts";

const decodeCards = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(TodayCardSchema)),
);

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const toFailure = (error: Today.TodayError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const decodeUpdatedCards = (rows: string) =>
  decodeCards(rows).pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Failed to decode updated Today items", { cause }),
    ),
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Failed to decode updated Today items.",
        }),
    ),
  );

const countCategories = (rows: readonly TodayCard[]): TodayCategoryCount[] => {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.section, (counts.get(row.section) ?? 0) + 1);
  }
  return Array.from(counts, ([key, count]) => ({
    key,
    label: formatTodayCategory(key),
    count,
  })).toSorted((a, b) => b.count - a.count || a.label.localeCompare(b.label));
};

const matchesCategory = (section: string, filter: string): boolean => {
  const needle = filter.trim().toLowerCase();
  return section.toLowerCase() === needle || formatTodayCategory(section).toLowerCase() === needle;
};

const matchesQuery = (row: TodayCard, query: string): boolean => {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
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
  return haystack.includes(needle);
};

const linkedTodayRefusal = { refused: "change this environment's Today items" } as const;
const linkedBodyRefusal = { refused: "change this environment's Body health log" } as const;

export const layer = McpToolAccess.toLayer(TodayToolkit, {
  t3_today_read: McpToolAccess.reads(
    ({ mode, category, section, state, band, query, includeSorting, limit, refresh }) =>
      Effect.gen(function* () {
        const today = yield* Today.TodayService;
        const { rows, fetchedAt } = yield* today
          .readCards(mode, { refresh })
          .pipe(Effect.mapError(toFailure));

        const openRows = rows.filter((row) => !inTodaySorting(row));
        const sortingCount = rows.length - openRows.length;
        const showSorting = includeSorting === true || state !== undefined;
        const scopedRows = showSorting ? rows : openRows;

        const categoryFilter = category ?? section;
        const stateFilter = state?.trim().toLowerCase();
        const bandFilter = band?.trim().toLowerCase();

        const matched = scopedRows.filter((row) => {
          if (categoryFilter && !matchesCategory(row.section, categoryFilter)) return false;
          if (stateFilter && row.state.toLowerCase() !== stateFilter) return false;
          if (bandFilter && (row.band ?? "").toLowerCase() !== bandFilter) return false;
          if (query && !matchesQuery(row, query)) return false;
          return true;
        });

        const clampedLimit = Math.max(1, Math.min(200, limit ?? 50));
        const items = matched.slice(0, clampedLimit);

        return {
          mode,
          fetchedAt,
          totalCount: rows.length,
          openCount: openRows.length,
          sortingCount,
          matchedCount: matched.length,
          returnedCount: items.length,
          categories: countCategories(scopedRows),
          items,
        };
      }),
  ),

  t3_today_act: McpToolAccess.writes(
    ({ mode, action, id, version, ids }) =>
      Effect.gen(function* () {
        const today = yield* Today.TodayService;

        if (action === "group") {
          if (!ids || ids.length === 0) {
            return yield* invalidRequest("ids must contain at least one Today item id for group.");
          }
          let { rows } = yield* today.readCards(mode).pipe(Effect.mapError(toFailure));
          let byId = new Map(rows.map((row) => [row.id, row]));
          if (ids.some((itemId) => !byId.has(itemId))) {
            ({ rows } = yield* today
              .readCards(mode, { refresh: true })
              .pipe(Effect.mapError(toFailure)));
            byId = new Map(rows.map((row) => [row.id, row]));
          }
          const missing = ids.filter((itemId) => !byId.has(itemId));
          if (missing.length > 0) {
            return yield* invalidRequest(
              `Today item(s) not found in ${mode}: ${missing.join(", ")}.`,
            );
          }
          const items = ids.map((itemId) => {
            const card = byId.get(itemId)!;
            return { id: card.id, version: card.version };
          });
          const result = yield* today
            .read({ mode, action: "group", items })
            .pipe(Effect.mapError(toFailure));
          const updatedRows = yield* decodeUpdatedCards(result.rows);
          const openCount = updatedRows.filter((row) => !inTodaySorting(row)).length;
          return {
            mode,
            action,
            fetchedAt: result.fetchedAt,
            openCount,
            sortingCount: updatedRows.length - openCount,
          };
        }

        if (!id || !id.trim()) {
          return yield* invalidRequest(`id is required for action '${action}'.`);
        }

        let resolvedVersion = version;
        if (resolvedVersion === undefined) {
          let { rows } = yield* today.readCards(mode).pipe(Effect.mapError(toFailure));
          let match = rows.find((row) => row.id === id);
          if (!match) {
            ({ rows } = yield* today
              .readCards(mode, { refresh: true })
              .pipe(Effect.mapError(toFailure)));
            match = rows.find((row) => row.id === id);
          }
          if (!match) {
            return yield* invalidRequest(`Today item '${id}' was not found in ${mode}.`);
          }
          resolvedVersion = match.version;
        }

        const result = yield* today
          .read({ mode, action, id, version: resolvedVersion })
          .pipe(Effect.mapError(toFailure));
        const updatedRows = yield* decodeUpdatedCards(result.rows);
        const openCount = updatedRows.filter((row) => !inTodaySorting(row)).length;
        const item = updatedRows.find((row) => row.id === id);
        return {
          mode,
          action,
          fetchedAt: result.fetchedAt,
          openCount,
          sortingCount: updatedRows.length - openCount,
          ...(item ? { item } : {}),
        };
      }),
    { linkedCallers: linkedTodayRefusal },
  ),

  t3_today_body_read: McpToolAccess.reads(({ days, refresh }) =>
    Effect.gen(function* () {
      const today = yield* Today.TodayService;
      const { body, fetchedAt } = yield* today
        .readBody({ kind: "read" }, { refresh })
        .pipe(Effect.mapError(toFailure));

      if (!body) {
        return {
          available: false,
          fetchedAt,
          totalTrackedDays: 0,
          averages: {},
          streaks: { steps: 0, window: 0, protein: 0, mobility: 0 },
          recentDays: [],
        };
      }

      const summary = summarizeBodySnapshot(body, days ?? 14);
      return {
        available: true,
        fetchedAt,
        ...summary,
      };
    }),
  ),

  t3_today_body_log: McpToolAccess.writes(
    ({ kind, field, value, day }) =>
      Effect.gen(function* () {
        if (kind === "save" && value === undefined) {
          return yield* invalidRequest("value is required when kind is 'save'.");
        }
        const today = yield* Today.TodayService;
        const current = yield* today.readBody({ kind: "read" }).pipe(Effect.mapError(toFailure));
        const todayDay = current.body?.today ?? currentBodyDay(yield* Clock.currentTimeMillis);
        const targetDay = day ?? todayDay;

        const request: BodyRequest = {
          kind: "save",
          day: targetDay,
          field,
          value: kind === "clear" ? null : value!,
        };
        if (!validCheckIn(request, todayDay)) {
          return yield* invalidRequest(
            `Invalid Body check-in for field '${field}' on '${targetDay}' (today is '${todayDay}').`,
          );
        }

        const { body, fetchedAt } = yield* today.readBody(request).pipe(Effect.mapError(toFailure));
        if (!body) {
          return yield* invalidRequest("Body log is unavailable on this environment.");
        }
        const summary = summarizeBodySnapshot(body, 1);
        return {
          saved: true,
          day: targetDay,
          field,
          value: request.value,
          fetchedAt,
          ...(summary.todayEntry ? { todayEntry: summary.todayEntry } : {}),
        };
      }),
    { linkedCallers: linkedBodyRefusal },
  ),
});
