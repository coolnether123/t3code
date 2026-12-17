import * as Schema from "effect/Schema";
export * from "./todayBody.ts";

export type TodayMode = "Personal" | "Work";
export type TodayAction =
  | "done"
  | "step"
  | "undo"
  | "reopen"
  | "approve"
  | "chat"
  | "talk"
  | "group";
const card = Schema.Struct({
  id: Schema.String,
  version: Schema.Int,
  section: Schema.String,
  band: Schema.optional(Schema.String),
  title: Schema.String,
  state: Schema.String,
  next: Schema.String,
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
export type TodayCard = typeof card.Type;
export const decodeToday = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(card)));
export function inSorting(row: TodayCard) {
  return ["waiting", "pending", "auto", "done", "check"].includes(row.state);
}
export function todayInput(
  mode: TodayMode,
  action?: TodayAction,
  row?: TodayCard,
  group?: readonly TodayCard[],
) {
  return {
    mode,
    ...(action ? { action } : {}),
    ...(row ? { id: row.id, version: row.version } : {}),
    ...(group ? { items: group.map(({ id, version }) => ({ id, version })) } : {}),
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
