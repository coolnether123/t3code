import {
  BodyCaffeineSnapshotSchema,
  OrchestratorMcpFailure,
  TodayActAction,
  TodayCard,
  TodayCategoryCount,
  TodayMode,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Today from "../../../today.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const BodyCheckInField = Schema.Literals(["bed", "wake", "walk", "protein", "mobility", "back"]);

const BodyDaySummary = Schema.Struct({
  day: Schema.String,
  steps: Schema.optional(Schema.Number),
  sleep: Schema.optional(Schema.Number),
  bed: Schema.optional(Schema.Number),
  wake: Schema.optional(Schema.Number),
  walk: Schema.optional(Schema.Number),
  protein: Schema.optional(Schema.Number),
  mobility: Schema.optional(Schema.Number),
  back: Schema.optional(Schema.Number),
  window: Schema.optional(Schema.Number),
});

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Today.TodayService,
  ],
};

const TodayReadTool = Tool.make("t3_today_read", {
  ...shared,
  description:
    "Read Personal or Work Today triage items, category counts, and totals. Filter by category/section, state, urgency band, or text query, include Review/Sorting items, or force a fresh reload.",
  parameters: Schema.Struct({
    mode: TodayMode.annotate({ description: "Space to read: Personal or Work." }),
    category: Schema.optionalKey(
      Schema.String.annotate({
        description: "Filter by category slug or label (e.g. bills, Support, account-security).",
      }),
    ),
    section: Schema.optionalKey(Schema.String.annotate({ description: "Alias for category." })),
    state: Schema.optionalKey(
      Schema.String.annotate({
        description: "Filter by state (e.g. open, reopened, followup, waiting, done, auto, check).",
      }),
    ),
    band: Schema.optionalKey(
      Schema.String.annotate({ description: "Filter by urgency band (e.g. Today, This week)." }),
    ),
    query: Schema.optionalKey(
      Schema.String.annotate({
        description: "Case-insensitive search across title, category, next step, and notes.",
      }),
    ),
    includeSorting: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          "Include Review/Sorting items (waiting, pending, auto, done, check). Defaults to false.",
      }),
    ),
    limit: Schema.optionalKey(
      Schema.Int.annotate({ description: "Max items to return (default 50, max 200)." }),
    ),
    refresh: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Force a synchronous reload from the Today store." }),
    ),
  }),
  success: Schema.Struct({
    mode: TodayMode,
    fetchedAt: Schema.Number,
    totalCount: Schema.Int,
    openCount: Schema.Int,
    sortingCount: Schema.Int,
    matchedCount: Schema.Int,
    returnedCount: Schema.Int,
    categories: Schema.Array(TodayCategoryCount),
    items: Schema.Array(TodayCard),
  }),
})
  .annotate(Tool.Title, "Read Today items")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TodayActTool = Tool.make("t3_today_act", {
  ...shared,
  description:
    "Act on Personal or Work Today triage items: done, step (I did my part), reopen, undo, approve draft, or group items. Omit version to resolve the current item version automatically.",
  parameters: Schema.Struct({
    mode: TodayMode,
    action: TodayActAction,
    id: Schema.optionalKey(
      Schema.String.annotate({ description: "Item id (required for all actions except group)." }),
    ),
    version: Schema.optionalKey(
      Schema.Int.annotate({
        description: "Optional item version; looked up automatically if omitted.",
      }),
    ),
    ids: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({ description: "Item ids when action is group." }),
    ),
  }),
  success: Schema.Struct({
    mode: TodayMode,
    action: TodayActAction,
    fetchedAt: Schema.Number,
    openCount: Schema.Int,
    sortingCount: Schema.Int,
    item: Schema.optional(TodayCard),
  }),
})
  .annotate(Tool.Title, "Act on Today items")
  .annotate(Tool.Destructive, false);

const TodayBodyReadTool = Tool.make("t3_today_body_read", {
  ...shared,
  description:
    "Read the Personal Today Body health log: today's check-ins (steps, sleep, bed, wake, walk, protein, mobility, back), recent days, 7d/28d averages, streaks, and live caffeine status.",
  parameters: Schema.Struct({
    days: Schema.optionalKey(
      Schema.Int.annotate({ description: "Recent days to return (default 14, max 90)." }),
    ),
    refresh: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Force a fresh read from the Body store." }),
    ),
  }),
  success: Schema.Struct({
    available: Schema.Boolean,
    fetchedAt: Schema.Number,
    today: Schema.optional(Schema.String),
    todayEntry: Schema.optional(BodyDaySummary),
    caffeine: Schema.optional(BodyCaffeineSnapshotSchema),
    usualSteps: Schema.optional(Schema.Int),
    totalTrackedDays: Schema.Int,
    averages: Schema.Struct({
      steps7d: Schema.optional(Schema.Number),
      steps28d: Schema.optional(Schema.Number),
      sleepMinutes7d: Schema.optional(Schema.Number),
      windowMinutes7d: Schema.optional(Schema.Number),
      walkMinutes7d: Schema.optional(Schema.Number),
      back7d: Schema.optional(Schema.Number),
    }),
    streaks: Schema.Struct({
      steps: Schema.Int,
      window: Schema.Int,
      protein: Schema.Int,
      mobility: Schema.Int,
    }),
    recentDays: Schema.Array(BodyDaySummary),
  }),
})
  .annotate(Tool.Title, "Read Today Body log")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TodayBodyLogTool = Tool.make("t3_today_body_log", {
  ...shared,
  description:
    "Save or clear a Personal Today Body health check-in field (bed, wake, walk, protein, mobility, back) for today.",
  parameters: Schema.Struct({
    kind: Schema.Literals(["save", "clear"]),
    field: BodyCheckInField,
    value: Schema.optionalKey(
      Schema.Int.annotate({
        description:
          "Integer value when kind is save: back 1-5, walk 0-1440, protein 0|1, bed/wake/mobility 1.",
      }),
    ),
    day: Schema.optionalKey(
      Schema.String.annotate({ description: "Optional YYYY-MM-DD date; defaults to today." }),
    ),
  }),
  success: Schema.Struct({
    saved: Schema.Boolean,
    day: Schema.String,
    field: BodyCheckInField,
    value: Schema.NullOr(Schema.Int),
    fetchedAt: Schema.Number,
    todayEntry: Schema.optional(BodyDaySummary),
  }),
})
  .annotate(Tool.Title, "Log Today Body check-in")
  .annotate(Tool.Destructive, false);

export const TodayToolkit = Toolkit.make(
  TodayReadTool,
  TodayActTool,
  TodayBodyReadTool,
  TodayBodyLogTool,
);
