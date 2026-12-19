import * as Schema from "effect/Schema";

export const BodySource = Schema.Literals(["manual", "sensor", "inferred"]);
export type BodySource = typeof BodySource.Type;

export const BodyCaffeineSnapshotSchema = Schema.Struct({
  capturedAt: Schema.optional(Schema.String),
  nowMg: Schema.optional(Schema.Int),
  atBedMg: Schema.optional(Schema.Int),
  sleepLimitMg: Schema.optional(Schema.Int),
  lastDoseAt: Schema.NullOr(Schema.String),
  todayDoses: Schema.Int,
  dosesByDay: Schema.Record(Schema.String, Schema.Int),
  lastDoseTimeByDay: Schema.Record(Schema.String, Schema.String),
  caffeineFreeDays: Schema.optional(Schema.Int),
});
export type BodyCaffeineSnapshot = typeof BodyCaffeineSnapshotSchema.Type;

export const TodayMode = Schema.Literals(["Personal", "Work"]);
export type TodayMode = typeof TodayMode.Type;

export const TodayAction = Schema.Literals([
  "done",
  "step",
  "reopen",
  "undo",
  "chat",
  "talk",
  "group",
  "approve",
]);
export type TodayAction = typeof TodayAction.Type;

export const TodayActAction = Schema.Literals([
  "done",
  "step",
  "reopen",
  "undo",
  "approve",
  "group",
]);
export type TodayActAction = typeof TodayActAction.Type;

export const TodayCardOption = Schema.Struct({
  label: Schema.String,
  detail: Schema.optional(Schema.String),
  recommended: Schema.optional(Schema.Boolean),
  action: Schema.optional(TodayAction),
});
export type TodayCardOption = typeof TodayCardOption.Type;

export const TodayCard = Schema.Struct({
  id: Schema.String,
  version: Schema.Int,
  section: Schema.String,
  band: Schema.optional(Schema.String),
  title: Schema.String,
  state: Schema.String,
  next: Schema.String,
  why: Schema.optional(Schema.NullOr(Schema.String)),
  options: Schema.optional(Schema.Array(TodayCardOption)),
  changed: Schema.String,
  fix: Schema.String,
  think: Schema.String,
  unchecked: Schema.String,
  latest: Schema.NullOr(Schema.String),
  proof: Schema.NullOr(Schema.String),
  undo: Schema.Boolean,
  move: Schema.optional(Schema.String),
  days: Schema.optional(Schema.Number),
  inbound: Schema.optional(Schema.NullOr(Schema.String)),
  outbound: Schema.optional(Schema.NullOr(Schema.String)),
  draft: Schema.optional(Schema.String),
  approved: Schema.optional(Schema.Boolean),
});
export type TodayCard = typeof TodayCard.Type;

export const TodayCategoryCount = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  count: Schema.Int,
});
export type TodayCategoryCount = typeof TodayCategoryCount.Type;

export const TODAY_SORTING_STATES: ReadonlySet<string> = new Set([
  "waiting",
  "pending",
  "auto",
  "done",
  "check",
]);

export function inTodaySorting(row: Pick<TodayCard, "state">): boolean {
  return TODAY_SORTING_STATES.has(row.state);
}

export const TODAY_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  home: "Home",
  money: "Money",
  bills: "Bills",
  taxes: "Taxes",
  leave: "Leave",
  projects: "Projects",
  Updates: "Updates",
  Mail: "Mail",
  "account-security": "Account Security",
  "account-activity": "Account Activity",
  "card-statements": "Statements",
  "health-portal": "Health Portal",
  "health-appointments": "Appointments",
  deliveries: "Deliveries",
  "credit-monitoring": "Credit",
  "government-school": "Gov & School",
  Support: "Support",
  work: "Work",
  "work-correspondence": "Work Mail",
  "employer-mail": "Employer Mail",
  "work-messages": "Work Messages",
};

export function formatTodayCategory(section: string): string {
  const known = TODAY_CATEGORY_LABELS[section];
  if (known) return known;
  const trimmed = section.trim();
  if (!trimmed) return "Other";
  return trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");
}
