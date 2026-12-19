import type { BodyRequest, BodySnapshot } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export const BodyPaths = Schema.Struct({
  database: Schema.String,
  steps: Schema.String,
  routine: Schema.String,
});
type Observation = BodySnapshot["observations"][number];
const localDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function currentBodyDay(nowMs: number): string {
  return localDay.format(nowMs);
}
const metric = Schema.Struct({ status: Schema.String, total: Schema.NullOr(Schema.Int) });
const daily = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Struct({ at: Schema.String, count: Schema.Int })),
);
const routine = Schema.fromJsonString(
  Schema.Struct({
    heartbeat: Schema.Struct({
      healthConnect: Schema.Struct({
        queriedAt: Schema.Int,
        steps: Schema.optional(metric),
        sleep: Schema.optional(metric),
      }),
    }),
  }),
);

// The phone sync owns both files. A missing source must never erase history or
// prevent a manual check-in. Keep only daily totals, never the raw heartbeat.
const collect = Effect.fn("Body.collect")(function* (paths: typeof BodyPaths.Type, now: number) {
  const fs = yield* FileSystem.FileSystem;
  const observations: Observation[] = [];
  const history = yield* fs.readFileString(paths.steps).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(daily)),
    Effect.orElseSucceed(() => undefined),
  );
  for (const [day, entry] of Object.entries(history ?? {})) {
    const at = Date.parse(entry.at);
    if (/^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(at) && at <= now && entry.count >= 0)
      observations.push({ day, at, field: "steps", value: entry.count });
  }
  const current = yield* fs.readFileString(paths.routine).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(routine)),
    Effect.orElseSucceed(() => undefined),
  );
  const health = current?.heartbeat.healthConnect;
  if (health && health.queriedAt > 0 && health.queriedAt <= now) {
    const at = health.queriedAt;
    const day = localDay.format(at);
    const { steps, sleep } = health;
    if (steps?.status === "available" && steps.total !== null && steps.total >= 0)
      observations.push({ day, at, field: "steps", value: steps.total });
    // Health Connect reports a rolling duration in milliseconds, never bed and wake times.
    if (
      sleep?.status === "available" &&
      sleep.total !== null &&
      sleep.total >= 0 &&
      sleep.total <= 86400000
    )
      observations.push({ day, at, field: "sleep", value: Math.round(sleep.total / 60000) });
  }
  return observations;
});

export function validCheckIn(request: BodyRequest, today: string) {
  if (request.kind === "read") return true;
  const { day, field, value } = request;
  if (day !== today) return false;
  if (value === null) return true;
  switch (field) {
    case "walk":
      return value >= 0 && value <= 1440;
    case "back":
      return value >= 1 && value <= 5;
    case "protein":
      return value === 0 || value === 1;
    default:
      return value === 1;
  }
}

export const bodyStore = Effect.fn("Body.store")(function* (
  paths: typeof BodyPaths.Type,
  request: BodyRequest,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!Object.values(paths).every((p) => path.isAbsolute(p)) || !(yield* fs.exists(paths.database)))
    return;
  const now = yield* Clock.currentTimeMillis;
  const today = localDay.format(now);
  if (!validCheckIn(request, today)) return;
  const updates = yield* collect(paths, now);
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE IF NOT EXISTS body_observations (
    day TEXT NOT NULL, field TEXT NOT NULL, value INTEGER NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(day,field))`;
    if (request.kind === "save") {
      const { day, field, value } = request;
      if (value === null)
        yield* sql`DELETE FROM body_observations WHERE day=${day} AND field=${field}`;
      else {
        const saved = field === "bed" || field === "wake" ? now : value;
        yield* sql`INSERT INTO body_observations VALUES(${day},${field},${saved},${now})
    ON CONFLICT(day,field) DO UPDATE SET value=excluded.value,at=excluded.at
    WHERE excluded.at>body_observations.at AND excluded.field NOT IN ('bed','wake')`;
      }
    }
    if (updates[0])
      yield* sql`INSERT INTO body_observations ${sql.insert([updates[0], ...updates.slice(1)])}
    ON CONFLICT(day,field) DO UPDATE SET value=excluded.value,at=excluded.at
    WHERE excluded.at>body_observations.at`;
    const observations =
      yield* sql<Observation>`SELECT day,field,value,at FROM body_observations ORDER BY day,field`;
    return { today, observations };
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: paths.database })));
});

export interface BodyDayEntry {
  readonly day: string;
  readonly steps?: number | undefined;
  readonly sleep?: number | undefined;
  readonly bed?: number | undefined;
  readonly wake?: number | undefined;
  readonly walk?: number | undefined;
  readonly protein?: number | undefined;
  readonly mobility?: number | undefined;
  readonly back?: number | undefined;
  readonly window?: number | undefined;
}

type BodyMetricKey = Exclude<keyof BodyDayEntry, "day">;
const DAY_MS = 86_400_000;

export function buildBodyDays(snapshot: BodySnapshot): BodyDayEntry[] {
  const end = Date.parse(snapshot.today);
  const byDay = new Map<string, Record<string, number>>();
  for (const entry of snapshot.observations) {
    const existing = byDay.get(entry.day) ?? {};
    existing[entry.field] = entry.value;
    byDay.set(entry.day, existing);
  }
  const first = Math.min(
    end - 27 * DAY_MS,
    ...Array.from(byDay.keys(), (day) => Date.parse(day)).filter(Number.isFinite),
  );
  const days: BodyDayEntry[] = [];
  let bed: number | undefined;
  for (let time = first; time <= end; time += DAY_MS) {
    const day = DateTime.formatIso(DateTime.makeUnsafe(time)).slice(0, 10);
    const fields = byDay.get(day) ?? {};
    const row: Record<string, string | number> = { day, ...fields };
    const rowBed = typeof fields.bed === "number" ? fields.bed : undefined;
    const rowWake = typeof fields.wake === "number" ? fields.wake : undefined;
    if (rowBed !== undefined && rowBed < (rowWake ?? Infinity)) bed = rowBed;
    if (rowWake !== undefined && bed !== undefined && rowWake > bed && rowWake - bed <= DAY_MS) {
      row.window = Math.round((rowWake - bed) / 60_000);
      bed = undefined;
    }
    if (rowBed !== undefined && rowBed > (rowWake ?? Infinity)) bed = rowBed;
    days.push(row as unknown as BodyDayEntry);
  }
  return days;
}

const metricValues = (days: readonly BodyDayEntry[], field: BodyMetricKey): number[] =>
  days.flatMap((day) => (day[field] === undefined ? [] : [day[field]]));

const metricAverage = (days: readonly BodyDayEntry[], field: BodyMetricKey): number | undefined => {
  const ns = metricValues(days, field);
  if (ns.length === 0) return undefined;
  return Math.round((ns.reduce((sum, value) => sum + value, 0) / ns.length) * 10) / 10;
};

const metricStreak = (days: readonly BodyDayEntry[], field: BodyMetricKey): number => {
  let count = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i]?.[field] === undefined) {
      if (i === days.length - 1) continue;
      break;
    }
    count++;
  }
  return count;
};

export function summarizeBodySnapshot(snapshot: BodySnapshot, recentLimit = 14) {
  const allDays = buildBodyDays(snapshot);
  const clampedLimit = Math.max(1, Math.min(90, recentLimit));
  const recentDays = allDays.slice(-clampedLimit);
  const last7 = allDays.slice(-7);
  const last28 = allDays.slice(-28);
  const prior28 = allDays.slice(-29, -1);
  const usualStepsRaw = metricAverage(prior28, "steps");

  const todayEntry = allDays.at(-1);
  return {
    today: snapshot.today,
    ...(todayEntry ? { todayEntry } : {}),
    recentDays,
    ...(usualStepsRaw !== undefined ? { usualSteps: Math.round(usualStepsRaw) } : {}),
    averages: {
      steps7d: metricAverage(last7, "steps"),
      steps28d: metricAverage(last28, "steps"),
      sleepMinutes7d: metricAverage(last7, "sleep"),
      windowMinutes7d: metricAverage(last7, "window"),
      walkMinutes7d: metricAverage(last7, "walk"),
      back7d: metricAverage(last7, "back"),
    },
    streaks: {
      steps: metricStreak(allDays, "steps"),
      window: metricStreak(allDays, "window"),
      protein: metricStreak(allDays, "protein"),
      mobility: metricStreak(allDays, "mobility"),
    },
    totalTrackedDays: allDays.filter(
      (day) =>
        day.steps !== undefined ||
        day.sleep !== undefined ||
        day.bed !== undefined ||
        day.wake !== undefined ||
        day.walk !== undefined ||
        day.protein !== undefined ||
        day.mobility !== undefined ||
        day.back !== undefined,
    ).length,
  };
}
