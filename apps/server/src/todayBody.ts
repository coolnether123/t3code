import type {
  BodyCaffeineSnapshot,
  BodyObservation,
  BodyRequest,
  BodySnapshot,
  BodySource,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  DEFAULT_HOME_PLACE_ID,
  inferSleepObservations,
  shiftIsoDay,
  type ActivityEvent,
  type ChargeSpan,
  type PlaceFix,
  type ScreenRevision,
  type WorkShift,
} from "./todaySleepInference.ts";

export const BodyPaths = Schema.Struct({
  database: Schema.String,
  steps: Schema.String,
  routine: Schema.String,
  legacySteps: Schema.optional(Schema.String),
  digestDaysDir: Schema.optional(Schema.String),
});
type Observation = BodyObservation;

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

const RoutineFileSchema = Schema.fromJsonString(
  Schema.Struct({
    heartbeat: Schema.optional(
      Schema.Struct({
        healthConnect: Schema.optional(
          Schema.Struct({
            queriedAt: Schema.Int,
            steps: Schema.optional(metric),
            sleep: Schema.optional(metric),
          }),
        ),
      }),
    ),
    activity: Schema.optional(
      Schema.Array(
        Schema.Struct({
          at: Schema.String,
          package: Schema.optional(Schema.NullOr(Schema.String)),
          active: Schema.optional(Schema.NullOr(Schema.Boolean)),
        }),
      ),
    ),
    places: Schema.optional(
      Schema.Array(
        Schema.Struct({
          at: Schema.String,
          place: Schema.optional(Schema.NullOr(Schema.String)),
          charging: Schema.optional(Schema.NullOr(Schema.Boolean)),
        }),
      ),
    ),
    battery: Schema.optional(
      Schema.Array(
        Schema.Struct({
          at: Schema.String,
          plug: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
    status: Schema.optional(
      Schema.Array(
        Schema.Struct({
          at: Schema.String,
          charging: Schema.optional(Schema.NullOr(Schema.Boolean)),
        }),
      ),
    ),
    lastCaffeine: Schema.optional(Schema.NullOr(Schema.String)),
    caffeineHistory: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          schemaVersion: Schema.optional(Schema.NullOr(Schema.Number)),
          capturedAt: Schema.optional(Schema.NullOr(Schema.String)),
          revision: Schema.optional(Schema.NullOr(Schema.String)),
          sleepTarget: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                bedtime: Schema.optional(Schema.NullOr(Schema.String)),
                timeZone: Schema.optional(Schema.NullOr(Schema.String)),
                sleepLimitMg: Schema.optional(Schema.NullOr(Schema.Number)),
              }),
            ),
          ),
          level: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                nowMg: Schema.optional(Schema.NullOr(Schema.Number)),
                atBedMg: Schema.optional(Schema.NullOr(Schema.Number)),
              }),
            ),
          ),
          lastDoseAt: Schema.optional(Schema.NullOr(Schema.String)),
          doses: Schema.optional(
            Schema.NullOr(
              Schema.Array(
                Schema.Struct({
                  id: Schema.optional(Schema.NullOr(Schema.String)),
                  at: Schema.String,
                }),
              ),
            ),
          ),
        }),
      ),
    ),
  }),
);

type RoutineFile = typeof RoutineFileSchema.Type;

function validIsoString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed && Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

function toRoundedMg(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : undefined;
}

function extractCaffeineSnapshot(
  routine: RoutineFile | undefined,
  today: string,
): BodyCaffeineSnapshot | undefined {
  if (!routine) return undefined;
  const history = routine.caffeineHistory ?? undefined;
  const fallbackLastCaffeine = validIsoString(routine.lastCaffeine);
  if (!history && !fallbackLastCaffeine) return undefined;

  const dosesByDay: Record<string, number> = {};
  const lastDoseTimeByDay: Record<string, string> = {};
  const lastDoseMsByDay = new Map<string, number>();
  let latestDoseAt: string | undefined;
  let latestDoseMs = -Infinity;

  for (const dose of history?.doses ?? []) {
    const atMs = Date.parse(dose.at);
    if (!Number.isFinite(atMs)) continue;
    const day = localDay.format(atMs);
    dosesByDay[day] = (dosesByDay[day] ?? 0) + 1;
    const prevDayMs = lastDoseMsByDay.get(day);
    if (prevDayMs === undefined || atMs > prevDayMs) {
      lastDoseMsByDay.set(day, atMs);
      lastDoseTimeByDay[day] = dose.at;
    }
    if (atMs > latestDoseMs) {
      latestDoseMs = atMs;
      latestDoseAt = dose.at;
    }
  }

  const lastDoseAt =
    validIsoString(history?.lastDoseAt) ?? fallbackLastCaffeine ?? latestDoseAt ?? null;
  const todayDoses = dosesByDay[today] ?? 0;

  let caffeineFreeDays: number | undefined;
  if (todayDoses === 0 && lastDoseAt !== null) {
    const lastDoseMs = Date.parse(lastDoseAt);
    if (Number.isFinite(lastDoseMs)) {
      const lastDoseDay = localDay.format(lastDoseMs);
      const diffDays = Math.round(
        (Date.parse(`${today}T12:00:00Z`) - Date.parse(`${lastDoseDay}T12:00:00Z`)) / DAY_MS,
      );
      if (diffDays >= 0) {
        caffeineFreeDays = diffDays;
      }
    }
  }

  const capturedAt = validIsoString(history?.capturedAt);
  const nowMg = toRoundedMg(history?.level?.nowMg);
  const atBedMg = toRoundedMg(history?.level?.atBedMg);
  const sleepLimitMg = toRoundedMg(history?.sleepTarget?.sleepLimitMg);

  return {
    ...(capturedAt !== undefined ? { capturedAt } : {}),
    ...(nowMg !== undefined ? { nowMg } : {}),
    ...(atBedMg !== undefined ? { atBedMg } : {}),
    ...(sleepLimitMg !== undefined ? { sleepLimitMg } : {}),
    lastDoseAt,
    todayDoses,
    dosesByDay,
    lastDoseTimeByDay,
    ...(caffeineFreeDays !== undefined ? { caffeineFreeDays } : {}),
  };
}

const DigestRevisionSchema = Schema.fromJsonString(
  Schema.Struct({
    builtAt: Schema.optional(Schema.NullOr(Schema.String)),
    value: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          screen: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                onMinutes: Schema.optional(Schema.NullOr(Schema.Number)),
              }),
            ),
          ),
          battery: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                charges: Schema.optional(
                  Schema.NullOr(
                    Schema.Array(
                      Schema.Struct({
                        from: Schema.String,
                        to: Schema.String,
                      }),
                    ),
                  ),
                ),
              }),
            ),
          ),
        }),
      ),
    ),
  }),
);

interface CachedDigestDay {
  readonly maxRev: number;
  readonly charges: readonly ChargeSpan[];
  readonly screenRevisions: readonly ScreenRevision[];
}

const digestDayCache = new Map<string, CachedDigestDay>();
const INFER_TRAILING_DAYS = 30;
const DAY_MS = 86_400_000;

function extractBatteryPlugSpans(
  rows: readonly { readonly at: string; readonly plug?: string | null | undefined }[],
): ChargeSpan[] {
  const sorted = rows
    .map((r) => ({ at: Date.parse(r.at), plug: r.plug }))
    .filter((r) => Number.isFinite(r.at) && r.plug !== undefined && r.plug !== null)
    .toSorted((a, b) => a.at - b.at);
  const spans: ChargeSpan[] = [];
  let openStart: number | null = null;
  let lastPlugAt: number | null = null;
  for (const row of sorted) {
    const plugged = row.plug === "ac" || row.plug === "usb" || row.plug === "wireless";
    if (plugged) {
      if (openStart === null) openStart = row.at;
      lastPlugAt = row.at;
    } else if (openStart !== null) {
      spans.push({ from: openStart, to: Math.max(row.at, lastPlugAt ?? row.at) });
      openStart = null;
      lastPlugAt = null;
    }
  }
  if (openStart !== null && lastPlugAt !== null && lastPlugAt > openStart) {
    spans.push({ from: openStart, to: lastPlugAt });
  }
  return spans;
}

function extractStatusChargingSpans(
  rows: readonly { readonly at: string; readonly charging?: boolean | null | undefined }[],
): ChargeSpan[] {
  const sorted = rows
    .map((r) => ({ at: Date.parse(r.at), charging: r.charging }))
    .filter((r) => Number.isFinite(r.at) && typeof r.charging === "boolean")
    .toSorted((a, b) => a.at - b.at);
  const spans: ChargeSpan[] = [];
  let openStart: number | null = null;
  let lastChargingAt: number | null = null;
  for (const row of sorted) {
    if (row.charging) {
      if (openStart === null) {
        openStart = row.at;
      } else if (lastChargingAt !== null && row.at - lastChargingAt > 30 * 60_000) {
        if (lastChargingAt > openStart) spans.push({ from: openStart, to: lastChargingAt });
        openStart = row.at;
      }
      lastChargingAt = row.at;
    } else if (openStart !== null) {
      spans.push({ from: openStart, to: Math.max(row.at, lastChargingAt ?? row.at) });
      openStart = null;
      lastChargingAt = null;
    }
  }
  if (openStart !== null && lastChargingAt !== null && lastChargingAt > openStart) {
    spans.push({ from: openStart, to: lastChargingAt });
  }
  return spans;
}

const loadDigestDay = Effect.fn("Body.loadDigestDay")(function* (
  digestDaysDir: string,
  day: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dayDir = path.join(digestDaysDir, day);
  if (!(yield* fs.exists(dayDir))) return undefined;

  const entries = yield* fs
    .readDirectory(dayDir)
    .pipe(Effect.orElseSucceed(() => [] as readonly string[]));
  const revNumbers = entries
    .map((name) => {
      const match = /^(\d+)\.json$/.exec(name);
      return match ? Number(match[1]) : NaN;
    })
    .filter((n) => Number.isFinite(n))
    .toSorted((a, b) => a - b);

  const maxRev = revNumbers.at(-1);
  if (maxRev === undefined) return undefined;

  const cacheKey = `${digestDaysDir}::${day}`;
  const cached = digestDayCache.get(cacheKey);
  if (cached && cached.maxRev === maxRev) {
    return cached;
  }

  const readRev = (rev: number) =>
    fs.readFileString(path.join(dayDir, `${rev}.json`)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(DigestRevisionSchema)),
      Effect.orElseSucceed(() => undefined),
    );

  const latest = yield* readRev(maxRev);
  const charges: ChargeSpan[] = [];
  for (const charge of latest?.value?.battery?.charges ?? []) {
    const from = Date.parse(charge.from);
    const to = Date.parse(charge.to);
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) {
      charges.push({ from, to });
    }
  }

  const screenRevisions: ScreenRevision[] = [];
  if (revNumbers.length >= 50) {
    for (const rev of revNumbers) {
      const parsed = rev === maxRev ? latest : yield* readRev(rev);
      const at = parsed?.builtAt ? Date.parse(parsed.builtAt) : NaN;
      const onMinutes = parsed?.value?.screen?.onMinutes;
      if (Number.isFinite(at) && typeof onMinutes === "number" && Number.isFinite(onMinutes)) {
        screenRevisions.push({ at, onMinutes });
      }
    }
  }

  const result: CachedDigestDay = {
    maxRev,
    charges,
    screenRevisions: screenRevisions.toSorted((a, b) => a.at - b.at),
  };
  digestDayCache.set(cacheKey, result);
  return result;
});

// The phone sync owns both files. A missing source must never erase history or
// prevent a manual check-in. Keep only daily totals, never raw heartbeats.
const collect = Effect.fn("Body.collect")(function* (
  paths: typeof BodyPaths.Type,
  now: number,
  today: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const observations: Observation[] = [];
  const primaryStepDays = new Set<string>();

  const history = yield* fs.readFileString(paths.steps).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(daily)),
    Effect.orElseSucceed(() => undefined),
  );
  for (const [day, entry] of Object.entries(history ?? {})) {
    const at = Date.parse(entry.at);
    if (/^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(at) && at <= now && entry.count >= 0) {
      primaryStepDays.add(day);
      observations.push({ day, at, field: "steps", value: entry.count, source: "sensor" });
    }
  }

  // Backfill missing step days from legacy steps.json (lower precedence than health-connect-steps.json).
  const inferredLegacySteps = path.join(path.dirname(paths.steps), "steps.json");
  const legacyStepsPath =
    paths.legacySteps ?? (inferredLegacySteps !== paths.steps ? inferredLegacySteps : undefined);
  if (legacyStepsPath && (yield* fs.exists(legacyStepsPath))) {
    const legacy = yield* fs.readFileString(legacyStepsPath).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(daily)),
      Effect.orElseSucceed(() => undefined),
    );
    for (const [day, entry] of Object.entries(legacy ?? {})) {
      if (primaryStepDays.has(day)) continue;
      const at = Date.parse(entry.at);
      if (/^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(at) && at <= now && entry.count >= 0) {
        observations.push({ day, at, field: "steps", value: entry.count, source: "sensor" });
      }
    }
  }

  const current = yield* fs.readFileString(paths.routine).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(RoutineFileSchema)),
    Effect.orElseSucceed(() => undefined),
  );
  const health = current?.heartbeat?.healthConnect;
  if (health && health.queriedAt > 0 && health.queriedAt <= now) {
    const at = health.queriedAt;
    const day = localDay.format(at);
    const { steps, sleep } = health;
    if (steps?.status === "available" && steps.total !== null && steps.total >= 0) {
      observations.push({ day, at, field: "steps", value: steps.total, source: "sensor" });
    }
    // Health Connect reports a rolling duration in milliseconds, never bed and wake times.
    if (
      sleep?.status === "available" &&
      sleep.total !== null &&
      sleep.total >= 0 &&
      sleep.total <= DAY_MS
    ) {
      observations.push({
        day,
        at,
        field: "sleep",
        value: Math.round(sleep.total / 60000),
        source: "sensor",
      });
    }
  }

  // Passive v2 multi-signal sleep inference (never overwrites manual or sensor rows).
  const activity: ActivityEvent[] = [];
  for (const event of current?.activity ?? []) {
    const at = Date.parse(event.at);
    if (Number.isFinite(at) && at <= now && event.package) {
      activity.push({ at, packageName: event.package });
    }
  }

  if (activity.length >= 2) {
    const places: PlaceFix[] = [];
    for (const fix of current?.places ?? []) {
      const at = Date.parse(fix.at);
      if (Number.isFinite(at) && at <= now) {
        places.push({ at, place: fix.place, charging: fix.charging });
      }
    }

    const batteryCharges: ChargeSpan[] = [
      ...extractBatteryPlugSpans(current?.battery ?? []),
      ...extractStatusChargingSpans(current?.status ?? []),
    ];

    const daysToInfer: string[] = [];
    for (let offset = INFER_TRAILING_DAYS - 1; offset >= 0; offset--) {
      daysToInfer.push(shiftIsoDay(today, -offset));
    }

    const digestDaysDir = paths.digestDaysDir ?? path.join(path.dirname(paths.steps), "days");
    const screenRevisions = new Map<string, readonly ScreenRevision[]>();
    if (yield* fs.exists(digestDaysDir)) {
      const digestDaysToLoad = new Set<string>(daysToInfer);
      digestDaysToLoad.add(shiftIsoDay(daysToInfer[0]!, -1));
      for (const day of digestDaysToLoad) {
        const digest = yield* loadDigestDay(digestDaysDir, day);
        if (!digest) continue;
        batteryCharges.push(...digest.charges);
        if (digest.screenRevisions.length > 0) {
          screenRevisions.set(day, digest.screenRevisions);
        }
      }
    }

    const workShifts: WorkShift[] = [];
    const inferred = inferSleepObservations({
      activity,
      places,
      batteryCharges,
      screenRevisions,
      homePlaceId: DEFAULT_HOME_PLACE_ID,
      workShifts,
      daysToInfer,
      today,
      nowMs: now,
    });
    observations.push(...inferred);
  }

  const caffeine = extractCaffeineSnapshot(current, today);

  return { observations, caffeine };
});

export function validCheckIn(request: BodyRequest, today: string) {
  if (request.kind === "read") return true;
  if (request.kind === "confirmSleep") {
    return /^\d{4}-\d\d-\d\d$/.test(request.day) && request.day <= today;
  }
  if (request.kind === "adjustSleep") {
    return (
      /^\d{4}-\d\d-\d\d$/.test(request.day) &&
      request.day <= today &&
      Number.isFinite(request.bed) &&
      Number.isFinite(request.wake) &&
      request.bed > 0 &&
      request.wake > request.bed &&
      request.wake - request.bed <= DAY_MS
    );
  }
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

interface SqlObservationRow {
  readonly day: string;
  readonly field: Observation["field"];
  readonly value: number;
  readonly at: number;
  readonly source: BodySource | null;
  readonly confidence: number | null;
  readonly basis: string | null;
}

const ensureBodySchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS body_observations (
    day TEXT NOT NULL,
    field TEXT NOT NULL,
    value INTEGER NOT NULL,
    at INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual',
    confidence REAL,
    basis TEXT,
    PRIMARY KEY(day,field)
  )`;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(body_observations)`;
  const names = new Set(columns.map((c) => c.name));
  if (!names.has("source")) {
    yield* sql`ALTER TABLE body_observations ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'`;
    yield* sql`UPDATE body_observations SET source='sensor' WHERE field IN ('steps','sleep')`;
  }
  if (!names.has("confidence")) {
    yield* sql`ALTER TABLE body_observations ADD COLUMN confidence REAL`;
  }
  if (!names.has("basis")) {
    yield* sql`ALTER TABLE body_observations ADD COLUMN basis TEXT`;
  }
});

export const bodyStore = Effect.fn("Body.store")(function* (
  paths: typeof BodyPaths.Type,
  request: BodyRequest,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const allPaths = [
    paths.database,
    paths.steps,
    paths.routine,
    ...(paths.legacySteps ? [paths.legacySteps] : []),
    ...(paths.digestDaysDir ? [paths.digestDaysDir] : []),
  ];
  if (!allPaths.every((p) => path.isAbsolute(p)) || !(yield* fs.exists(paths.database))) return;
  const now = yield* Clock.currentTimeMillis;
  const today = localDay.format(now);
  if (!validCheckIn(request, today)) return;
  const { observations: updates, caffeine } = yield* collect(paths, now, today);
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBodySchema;

    if (request.kind === "save") {
      const { day, field, value } = request;
      if (value === null) {
        yield* sql`DELETE FROM body_observations WHERE day=${day} AND field=${field}`;
      } else {
        const saved = field === "bed" || field === "wake" ? now : value;
        yield* sql`INSERT INTO body_observations (day, field, value, at, source, confidence, basis)
          VALUES (${day}, ${field}, ${saved}, ${now}, 'manual', NULL, NULL)
          ON CONFLICT(day, field) DO UPDATE SET
            value = excluded.value,
            at = excluded.at,
            source = 'manual',
            confidence = NULL,
            basis = NULL
          WHERE body_observations.source != 'manual'
             OR (excluded.at > body_observations.at AND excluded.field NOT IN ('bed', 'wake'))`;
      }
    } else if (request.kind === "confirmSleep") {
      const { day } = request;
      yield* sql`UPDATE body_observations
        SET source = 'manual', confidence = NULL, basis = NULL
        WHERE day = ${day} AND field IN ('bed', 'wake', 'sleep') AND source = 'inferred'`;
      const dayBed = yield* sql<{ readonly day: string }>`
        SELECT day FROM body_observations WHERE day = ${day} AND field = 'bed'`;
      if (dayBed.length === 0) {
        const prevDay = shiftIsoDay(day, -1);
        yield* sql`UPDATE body_observations
          SET source = 'manual', confidence = NULL, basis = NULL
          WHERE day = ${prevDay} AND field = 'bed' AND source = 'inferred'`;
      }
    } else if (request.kind === "adjustSleep") {
      const { day, bed, wake } = request;
      yield* sql`INSERT INTO body_observations (day, field, value, at, source, confidence, basis)
        VALUES (${day}, 'bed', ${bed}, ${now}, 'manual', NULL, NULL),
               (${day}, 'wake', ${wake}, ${now}, 'manual', NULL, NULL)
        ON CONFLICT(day, field) DO UPDATE SET
          value = excluded.value,
          at = excluded.at,
          source = 'manual',
          confidence = NULL,
          basis = NULL`;
      yield* sql`DELETE FROM body_observations
        WHERE day = ${day} AND field = 'sleep' AND source = 'inferred'`;
    }

    for (const update of updates) {
      const source: BodySource = update.source ?? "sensor";
      const confidence = update.confidence ?? null;
      const basis = update.basis ?? null;
      // Strict precedence: manual (3) > sensor (2) > inferred (1).
      // Manual rows are never overwritten by sensor or inferred updates.
      yield* sql`INSERT INTO body_observations (day, field, value, at, source, confidence, basis)
        VALUES (${update.day}, ${update.field}, ${update.value}, ${update.at}, ${source}, ${confidence}, ${basis})
        ON CONFLICT(day, field) DO UPDATE SET
          value = excluded.value,
          at = excluded.at,
          source = excluded.source,
          confidence = excluded.confidence,
          basis = excluded.basis
        WHERE (
          CASE excluded.source WHEN 'manual' THEN 3 WHEN 'sensor' THEN 2 ELSE 1 END
        ) > (
          CASE body_observations.source WHEN 'manual' THEN 3 WHEN 'sensor' THEN 2 ELSE 1 END
        )
        OR (
          excluded.source = body_observations.source
          AND body_observations.source != 'manual'
          AND (excluded.source = 'inferred' OR excluded.at > body_observations.at)
        )`;
    }

    const rows = yield* sql<SqlObservationRow>`
      SELECT day, field, value, at, source, confidence, basis
      FROM body_observations
      ORDER BY day, field`;
    const observations: Observation[] = rows.map((row) => ({
      day: row.day,
      field: row.field,
      value: row.value,
      at: row.at,
      ...(row.source ? { source: row.source } : {}),
      ...(row.confidence !== null ? { confidence: row.confidence } : {}),
      ...(row.basis !== null ? { basis: row.basis } : {}),
    }));
    return { today, observations, ...(caffeine ? { caffeine } : {}) };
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
  readonly sleepSource?: BodySource | undefined;
  readonly sleepConfidence?: number | undefined;
  readonly sleepBasis?: string | undefined;
}

type BodyMetricKey =
  | "steps"
  | "sleep"
  | "bed"
  | "wake"
  | "walk"
  | "protein"
  | "mobility"
  | "back"
  | "window";

export function buildBodyDays(snapshot: BodySnapshot): BodyDayEntry[] {
  const end = Date.parse(snapshot.today);
  const byDay = new Map<string, Record<string, number>>();
  const sourcesByDay = new Map<string, Partial<Record<Observation["field"], BodySource>>>();
  const sleepMetaByDay = new Map<
    string,
    { readonly confidence?: number | undefined; readonly basis?: string | undefined }
  >();
  for (const entry of snapshot.observations) {
    const existing = byDay.get(entry.day) ?? {};
    existing[entry.field] = entry.value;
    byDay.set(entry.day, existing);
    const sources = sourcesByDay.get(entry.day) ?? {};
    sources[entry.field] = entry.source ?? "manual";
    sourcesByDay.set(entry.day, sources);
    if (
      (entry.field === "wake" || entry.field === "bed" || entry.field === "sleep") &&
      (entry.confidence !== undefined || entry.basis !== undefined)
    ) {
      sleepMetaByDay.set(entry.day, {
        ...(entry.confidence !== undefined ? { confidence: entry.confidence } : {}),
        ...(entry.basis !== undefined ? { basis: entry.basis } : {}),
      });
    }
  }
  const first = Math.min(
    end - 27 * DAY_MS,
    ...Array.from(byDay.keys(), (day) => Date.parse(day)).filter(Number.isFinite),
  );
  const days: BodyDayEntry[] = [];
  let bed: number | undefined;
  let bedSource: BodySource | undefined;
  for (let time = first; time <= end; time += DAY_MS) {
    const day = DateTime.formatIso(DateTime.makeUnsafe(time)).slice(0, 10);
    const fields = byDay.get(day) ?? {};
    const sources = sourcesByDay.get(day);
    const meta = sleepMetaByDay.get(day);
    const row: Record<string, unknown> = { day, ...fields };
    const rowBed = typeof fields.bed === "number" ? fields.bed : undefined;
    const rowWake = typeof fields.wake === "number" ? fields.wake : undefined;
    const rowBedSource = sources?.bed;
    const rowWakeSource = sources?.wake;
    if (
      rowBed !== undefined &&
      rowBed < (rowWake ?? Infinity) &&
      !(bed !== undefined && bedSource === "manual" && rowBedSource === "inferred")
    ) {
      bed = rowBed;
      bedSource = rowBedSource;
    }
    if (rowWake !== undefined && bed !== undefined && rowWake > bed && rowWake - bed <= DAY_MS) {
      row.window = Math.round((rowWake - bed) / 60_000);
      const effectiveSource =
        rowWakeSource === "inferred" || bedSource === "inferred"
          ? "inferred"
          : (rowWakeSource ?? bedSource);
      if (effectiveSource) row.sleepSource = effectiveSource;
      if (meta?.confidence !== undefined) row.sleepConfidence = meta.confidence;
      if (meta?.basis !== undefined) row.sleepBasis = meta.basis;
      bed = undefined;
      bedSource = undefined;
    } else if (sources?.sleep) {
      row.sleepSource = sources.sleep;
      if (meta?.confidence !== undefined) row.sleepConfidence = meta.confidence;
      if (meta?.basis !== undefined) row.sleepBasis = meta.basis;
    }
    if (rowBed !== undefined && rowBed > (rowWake ?? Infinity)) {
      bed = rowBed;
      bedSource = rowBedSource;
    }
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
    ...(snapshot.caffeine ? { caffeine: snapshot.caffeine } : {}),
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
