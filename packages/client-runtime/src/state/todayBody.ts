import * as DateTime from "effect/DateTime";
import type { BodySnapshot } from "@t3tools/contracts";

type Entry = BodySnapshot["observations"][number];
export type BodyDay = { day: string; window?: number; start?: number } & Partial<
  Record<Entry["field"], number>
>;
const dayMs = 86400000;

// Do calendar arithmetic on date labels. Elapsed sleep windows, unlike day
// boundaries, use the recorded instants so a change of clocks is counted once.
export function bodyDays(snapshot: BodySnapshot) {
  const end = Date.parse(snapshot.today);
  const rows = new Map<string, BodyDay>();
  for (const entry of snapshot.observations) {
    const day: BodyDay = rows.get(entry.day) ?? { day: entry.day };
    day[entry.field] = entry.value;
    rows.set(entry.day, day);
  }
  const first = Math.min(
    end - 27 * dayMs,
    ...Array.from(rows.keys(), (d) => Date.parse(d)).filter(Number.isFinite),
  );
  const days: BodyDay[] = [];
  let bed: number | undefined;
  for (let time = first; time <= end; time += dayMs) {
    const date = DateTime.formatIso(DateTime.makeUnsafe(time)).slice(0, 10);
    const row: BodyDay = rows.get(date) ?? { day: date };
    if (row.bed !== undefined && row.bed < (row.wake ?? Infinity)) bed = row.bed;
    if (row.wake !== undefined && bed !== undefined && row.wake > bed && row.wake - bed <= dayMs) {
      row.start = bed;
      row.window = Math.round((row.wake - bed) / 60000);
      bed = undefined;
    }
    if (row.bed !== undefined && row.bed > (row.wake ?? Infinity)) bed = row.bed;
    days.push(row);
  }
  return days;
}

export type Metric = Exclude<keyof BodyDay, "day">;
export const values = (days: readonly BodyDay[], field: Metric) =>
  days.flatMap((d) => d[field] ?? []);
export function average(days: readonly BodyDay[], field: Metric) {
  const ns = values(days, field);
  return ns.length ? Math.round((ns.reduce((a, b) => a + b, 0) / ns.length) * 10) / 10 : undefined;
}

export function streak(days: readonly BodyDay[], field: Metric) {
  let count = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i]?.[field] === undefined) {
      if (i === days.length - 1) continue;
      break;
    }
    count++;
  }
  return count;
}

// The day's target is the person's own recent normal, never an outside number.
// Today is still filling in, so it stays out of its own target.
export function usual(days: readonly BodyDay[], field: Metric) {
  const mean = average(days.slice(-29, -1), field);
  return mean === undefined ? undefined : Math.round(mean);
}
export const change = (now?: number, before?: number) =>
  now === undefined || !before ? undefined : Math.round(((now - before) / before) * 100);
// Days since the first entry, counting that day, so progress toward a milestone is visible.
export function tracked(days: readonly BodyDay[], fields: readonly Metric[]) {
  const first = days.findIndex((d) => fields.some((f) => d[f] !== undefined));
  return first < 0 ? 0 : days.length - first;
}

export function bodyWeeks(days: readonly BodyDay[]) {
  const today = days.at(-1)!;
  const weekday = DateTime.toDateUtc(DateTime.makeUnsafe(today.day)).getUTCDay();
  const monday = days.length - ((weekday + 6) % 7) - 1;
  // The Sunday note uses two complete Sunday–Saturday windows. It remains the
  // same throughout the week, independent of when the phone opens the panel.
  const sunday = days.length - 1 - weekday;
  return {
    current: days.slice(monday),
    last: days.slice(monday - 7, monday),
    sunday: days[sunday]!.day,
    week: days.slice(sunday - 7, sunday),
    previous: days.slice(sunday - 14, sunday - 7),
  };
}

const localTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Chicago",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export const clockTime = (at: number) => localTime.format(at);
export function clockMinutes(at: number) {
  const parts = clockTime(at).split(":");
  return Number(parts[0]) * 60 + Number(parts[1]);
}
export function clockSpread(days: readonly BodyDay[], field: "start" | "wake") {
  const times = values(days, field)
    .map(clockMinutes)
    .sort((a, b) => a - b);
  if (times.length < 2) return;
  // Shortest arc includes windows crossing midnight.
  const gaps = times.map((t, i) => (times[i + 1] ?? times[0]! + 1440) - t);
  return 1440 - Math.max(...gaps);
}
