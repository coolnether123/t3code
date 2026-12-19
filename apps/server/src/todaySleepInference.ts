import type { BodyObservation } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface ActivityEvent {
  readonly at: number;
  readonly packageName: string;
}

export interface PlaceFix {
  readonly at: number;
  readonly place?: string | null | undefined;
  readonly charging?: boolean | null | undefined;
}

export interface ChargeSpan {
  readonly from: number;
  readonly to: number;
}

export interface ScreenRevision {
  readonly at: number;
  readonly onMinutes: number;
}

export interface WorkShift {
  readonly start: number;
  readonly end: number;
}

export interface SleepInferenceInput {
  readonly activity: readonly ActivityEvent[];
  readonly places: readonly PlaceFix[];
  readonly batteryCharges: readonly ChargeSpan[];
  readonly screenRevisions?: ReadonlyMap<string, readonly ScreenRevision[]> | undefined;
  readonly homePlaceId?: string | undefined;
  readonly workShifts?: readonly WorkShift[] | undefined;
  readonly daysToInfer: readonly string[];
  readonly today?: string | undefined;
  readonly nowMs: number;
}

export interface InferredSleepNight {
  readonly day: string;
  readonly bed: number;
  readonly wake: number;
  readonly windowMinutes: number;
  readonly sleepMinutes: number;
  readonly checks: number;
  readonly awakeMinutes: number;
  readonly confidence: number;
  readonly score: number;
  readonly basis: string;
}

export const DEFAULT_HOME_PLACE_ID = "place-564b2be5";

export const SLEEP_NOISE_PACKAGES: ReadonlySet<string> = new Set([
  "com.android.systemui",
  "android",
  "com.google.android.gms",
  "com.google.android.permissioncontroller",
  "com.android.intentresolver",
  "com.android.documentsui",
  "com.android.photopicker",
  "com.android.vending",
  "com.android.settings.intelligence",
  "com.android.tetheringentitlement",
]);

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const BURST_GAP_MS = 20 * MINUTE_MS;
const CHARGE_MERGE_GAP_MS = 15 * MINUTE_MS;
const MIN_SCORE = 0.45;

const chicagoPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export interface LocalParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

export function chicagoLocalParts(epochMs: number): LocalParts {
  const parts = chicagoPartsFormatter.formatToParts(epochMs);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

export function chicagoLocalToEpochMs(dayIso: string, hour: number, minute = 0): number {
  const [yStr, mStr, dStr] = dayIso.split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const targetUtcAsLocal = Date.UTC(year, month - 1, day, hour, minute, 0);
  // Start with CST (UTC-6) guess, then converge to exact epoch ms across DST transitions.
  let guess = targetUtcAsLocal + 6 * HOUR_MS;
  for (let i = 0; i < 3; i++) {
    const actual = chicagoLocalParts(guess);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
    );
    const diff = targetUtcAsLocal - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function shiftIsoDay(dayIso: string, deltaDays: number): string {
  const ms = Date.parse(`${dayIso}T12:00:00Z`) + deltaDays * DAY_MS;
  return DateTime.formatIso(DateTime.makeUnsafe(ms)).slice(0, 10);
}

export function mergeChargeSpans(spans: readonly ChargeSpan[]): ChargeSpan[] {
  const valid = spans
    .filter((s) => Number.isFinite(s.from) && Number.isFinite(s.to) && s.to > s.from)
    .toSorted((a, b) => a.from - b.from || a.to - b.to);
  const merged: ChargeSpan[] = [];
  for (const span of valid) {
    const prev = merged.at(-1);
    if (prev && span.from <= prev.to + CHARGE_MERGE_GAP_MS) {
      merged[merged.length - 1] = { from: prev.from, to: Math.max(prev.to, span.to) };
    } else {
      merged.push({ from: span.from, to: span.to });
    }
  }
  return merged;
}

interface ActiveBurst {
  readonly t0: number;
  readonly t1: number;
  readonly durM: number;
  readonly cnt: number;
  readonly hasDeskclock: boolean;
  readonly alarmWake: boolean;
}

function buildBursts(events: readonly ActivityEvent[]): ActiveBurst[] {
  if (events.length === 0) return [];
  const bursts: ActiveBurst[] = [];
  let t0 = events[0]!.at;
  let t1 = events[0]!.at;
  let cnt = 0;
  let hasDeskclock = false;
  let alarmWake = false;

  const flush = () => {
    bursts.push({
      t0,
      t1,
      durM: (t1 - t0) / MINUTE_MS,
      cnt,
      hasDeskclock,
      alarmWake,
    });
  };

  for (const event of events) {
    if (cnt > 0 && event.at - t1 >= BURST_GAP_MS) {
      flush();
      t0 = event.at;
      t1 = event.at;
      cnt = 0;
      hasDeskclock = false;
      alarmWake = false;
    }
    t1 = event.at;
    cnt += 1;
    if (event.packageName.includes("deskclock")) {
      hasDeskclock = true;
      if (chicagoLocalParts(event.at).second === 0) {
        alarmWake = true;
      }
    }
  }
  flush();
  return bursts;
}

function chargeCoversPoint(charges: readonly ChargeSpan[], at: number): boolean {
  for (const span of charges) {
    if (span.from > at) break;
    if (at >= span.from && at <= span.to) return true;
  }
  return false;
}

function chargeOverlapFraction(charges: readonly ChargeSpan[], start: number, end: number): number {
  const total = end - start;
  if (total <= 0) return 0;
  let covered = 0;
  for (const span of charges) {
    if (span.to <= start) continue;
    if (span.from >= end) break;
    const lo = Math.max(start, span.from);
    const hi = Math.min(end, span.to);
    if (hi > lo) covered += hi - lo;
  }
  return Math.min(1, covered / total);
}

function isBridgeable(
  bursts: readonly ActiveBurst[],
  idx: number,
  charges: readonly ChargeSpan[],
  isFirstBridged: boolean,
): boolean {
  if (idx <= 0 || idx >= bursts.length - 1) return false;
  const burst = bursts[idx]!;
  const prev = bursts[idx - 1]!;
  const next = bursts[idx + 1]!;
  const leftGapM = (burst.t0 - prev.t1) / MINUTE_MS;
  const rightGapM = (next.t0 - burst.t1) / MINUTE_MS;
  const combinedM = leftGapM + rightGapM;
  const onCharger = chargeCoversPoint(charges, burst.t0);

  // v2.1 leading micro-check refinement: brief 0-1m glance 30-45m after bedtime while on charger.
  if (
    isFirstBridged &&
    onCharger &&
    burst.durM <= 1.0 &&
    burst.cnt <= 3 &&
    leftGapM >= 30 &&
    rightGapM >= 45 &&
    combinedM >= 150
  ) {
    return true;
  }

  // Micro-check (clock glance, cable bump, notification).
  const microMinGap = onCharger ? 45 : 60;
  if (
    burst.durM <= 3.0 &&
    burst.cnt <= 12 &&
    leftGapM >= microMinGap &&
    rightGapM >= microMinGap &&
    combinedM >= 150
  ) {
    return true;
  }

  // Short awake check (bathroom trip, quick message).
  const shortMinGap = onCharger ? 60 : 90;
  if (
    burst.durM > 3.0 &&
    burst.durM <= 16.0 &&
    burst.cnt <= 40 &&
    leftGapM >= shortMinGap &&
    rightGapM >= shortMinGap &&
    combinedM >= 210
  ) {
    return true;
  }

  return false;
}

function computeHomeFraction(
  places: readonly PlaceFix[],
  start: number,
  end: number,
  homePlaceId: string,
): number | null {
  let inside = 0;
  let insideHome = 0;
  for (const fix of places) {
    if (fix.at < start) continue;
    if (fix.at > end) break;
    inside += 1;
    if (fix.place === homePlaceId) insideHome += 1;
  }
  if (inside > 0) return insideHome / inside;

  const padStart = start - 3 * HOUR_MS;
  const padEnd = end + 3 * HOUR_MS;
  let nearby = 0;
  let nearbyHome = 0;
  for (const fix of places) {
    if (fix.at < padStart) continue;
    if (fix.at > padEnd) break;
    nearby += 1;
    if (fix.place === homePlaceId) nearbyHome += 1;
  }
  return nearby > 0 ? nearbyHome / nearby : null;
}

function computeDurationScore(hours: number): number {
  if (hours >= 5.5 && hours <= 9.5) return 1.0;
  if (hours >= 3.0 && hours < 5.5) return 0.4 + (0.6 * (hours - 3.0)) / 2.5;
  if (hours > 9.5 && hours <= 11.5) return 1.0 - (0.75 * (hours - 9.5)) / 2.0;
  return 0.25;
}

function computeCircadianPrior(start: number, end: number): number {
  const midMs = Math.round((start + end) / 2);
  const parts = chicagoLocalParts(midMs);
  const midHours = parts.hour + parts.minute / 60;
  let dist = Math.abs(midHours - 7.0);
  if (dist > 12) dist = 24 - dist;
  if (dist <= 2.0) return 1.0;
  return Math.max(0, 1.0 - (dist - 2.0) / 6.0);
}

function computeScreenSilence(
  revisions: readonly ScreenRevision[],
  start: number,
  end: number,
  bridged: readonly ActiveBurst[],
): { readonly silence: number; readonly hasHighFreq: boolean } {
  if (revisions.length < 50) return { silence: 1.0, hasHighFreq: false };
  const windowStart = start + 12 * MINUTE_MS;
  const windowEnd = end - 5 * MINUTE_MS;
  if (windowEnd <= windowStart) return { silence: 1.0, hasHighFreq: true };

  let silence = 1.0;
  let prevOnMinutes: number | null = null;
  for (const rev of revisions) {
    if (rev.at > windowEnd) break;
    const prev = prevOnMinutes;
    prevOnMinutes = rev.onMinutes;
    if (rev.at < windowStart || prev === null) continue;
    const grew = rev.onMinutes - prev >= 1;
    if (!grew) continue;
    const inBridged = bridged.some(
      (b) => rev.at >= b.t0 - 5 * MINUTE_MS && rev.at <= b.t1 + 5 * MINUTE_MS,
    );
    if (!inBridged) {
      silence = Math.max(0, silence - 0.25);
    }
  }
  return { silence, hasHighFreq: true };
}

function overlapsAnyWorkShift(
  shifts: readonly WorkShift[] | undefined,
  start: number,
  end: number,
): boolean {
  if (!shifts || shifts.length === 0) return false;
  for (const shift of shifts) {
    const overlap = Math.min(end, shift.end) - Math.max(start, shift.start);
    if (overlap >= 60 * MINUTE_MS) return true;
  }
  return false;
}

export function inferSleepForDay(
  day: string,
  input: {
    readonly activity: readonly ActivityEvent[];
    readonly places: readonly PlaceFix[];
    readonly charges: readonly ChargeSpan[];
    readonly screenRevisions?: readonly ScreenRevision[] | undefined;
    readonly homePlaceId: string;
    readonly workShifts?: readonly WorkShift[] | undefined;
    readonly isToday: boolean;
    readonly nowMs: number;
  },
): InferredSleepNight | undefined {
  const prevDay = shiftIsoDay(day, -1);
  const winStart = chicagoLocalToEpochMs(prevDay, 20, 0);
  const winEnd = Math.min(chicagoLocalToEpochMs(day, 16, 0), input.nowMs);
  if (winEnd <= winStart) return undefined;

  const filtered = input.activity
    .filter(
      (e) =>
        e.at >= winStart &&
        e.at <= winEnd &&
        e.packageName.length > 0 &&
        !SLEEP_NOISE_PACKAGES.has(e.packageName),
    )
    .toSorted((a, b) => a.at - b.at);

  const bursts = buildBursts(filtered);
  if (bursts.length < 2) return undefined;

  let best: InferredSleepNight | undefined;

  for (let i = 0; i < bursts.length - 1; i++) {
    const startT = bursts[i]!.t1;
    const bridged: ActiveBurst[] = [];
    let awakeM = 0;

    for (let j = i + 1; j < bursts.length && j <= i + 4; j++) {
      if (j > i + 1) {
        const midIdx = j - 1;
        if (!isBridgeable(bursts, midIdx, input.charges, bridged.length === 0)) {
          break;
        }
        const midBurst = bursts[midIdx]!;
        bridged.push(midBurst);
        awakeM += Math.max(1, midBurst.durM);
        if (awakeM > 30) break;
      }

      const endT = bursts[j]!.t0;
      const spanM = (endT - startT) / MINUTE_MS;
      if (spanM < 180 || spanM > 840) continue;

      const hf = computeHomeFraction(input.places, startT, endT, input.homePlaceId);
      const co = chargeOverlapFraction(input.charges, startT, endT);
      const plugNearBed = input.charges.some(
        (s) => s.from >= startT - 30 * MINUTE_MS && s.from <= startT + 20 * MINUTE_MS,
      );
      const unplugNearWake = input.charges.some(
        (s) => s.to >= endT - 20 * MINUTE_MS && s.to <= endT + 40 * MINUTE_MS,
      );
      const deskclock = bursts[i]!.hasDeskclock;
      const alarmWake = bursts[j]!.alarmWake;
      const { silence: scrS, hasHighFreq } = computeScreenSilence(
        input.screenRevisions ?? [],
        startT,
        endT,
        bridged,
      );
      const circ = computeCircadianPrior(startT, endT);
      const spanH = spanM / 60;
      const durS = computeDurationScore(spanH);

      const chargeS = Math.max(co, plugNearBed && unplugNearWake ? 0.7 : plugNearBed ? 0.4 : 0.0);
      const homeS = hf ?? 0.5;
      const boundaryBonus = (plugNearBed ? 0.08 : 0) + (unplugNearWake ? 0.03 : 0);
      const checkPen =
        bridged.reduce(
          (sum, b) =>
            sum +
            (b.durM <= 1.0 && b.cnt <= 3 && chargeCoversPoint(input.charges, b.t0) ? 0.015 : 0.04),
          0,
        ) +
        (awakeM / 60) * 0.12;
      let score =
        0.34 * durS +
        0.24 * chargeS +
        0.2 * homeS +
        0.17 * circ +
        (deskclock || alarmWake ? 0.05 : 0) +
        boundaryBonus -
        checkPen;
      if (hf !== null && hf < 0.4) score *= 0.4;
      if (overlapsAnyWorkShift(input.workShifts, startT, endT)) score *= 0.3;

      if (score < MIN_SCORE) continue;

      // Avoid prematurely labeling an evening nap as today's night before morning.
      if (input.isToday) {
        const nowLocal = chicagoLocalParts(input.nowMs);
        const nowMinutes = nowLocal.hour * 60 + nowLocal.minute;
        const wakeLocal = chicagoLocalParts(endT);
        const wakeDay = `${wakeLocal.year}-${String(wakeLocal.month).padStart(2, "0")}-${String(wakeLocal.day).padStart(2, "0")}`;
        const wakeMinutes = wakeLocal.hour * 60 + wakeLocal.minute;
        const looksLikeMorningWake = wakeDay === day && wakeMinutes >= 5 * 60 && spanM >= 210;
        if (nowMinutes < 11 * 60 && !(looksLikeMorningWake && score >= 0.65)) {
          continue;
        }
      }

      const onsetLag = plugNearBed || deskclock ? 10 : 15;
      const sleepMinutes = Math.max(0, Math.round(spanM - onsetLag - awakeM));

      let conf = 0;
      conf += spanH >= 4 && spanH <= 12 ? 0.25 : 0.1;
      if (hf !== null && hf >= 0.8) conf += 0.2;
      else if (hf !== null && hf >= 0.5) conf += 0.1;
      else if (hf === null) conf += 0.05;
      if (co >= 0.6 || (plugNearBed && unplugNearWake)) conf += 0.25;
      else if (co >= 0.3) conf += 0.15;
      else if (plugNearBed) conf += 0.1;
      if (deskclock || alarmWake) conf += 0.05;
      conf += hasHighFreq ? scrS * 0.15 : 0.05;
      conf += bridged.length === 0 ? 0.1 : bridged.length <= 2 ? 0.06 : 0.02;
      const confidence = Math.min(1, Math.max(0, Math.round(conf * 100) / 100));

      const signals: string[] = ["phone"];
      if (co >= 0.3 || plugNearBed || unplugNearWake) signals.push("charger");
      if (hf !== null && hf >= 0.5) signals.push("home");
      if (alarmWake) signals.push("alarm");
      const checkLabel =
        bridged.length === 1
          ? ` · 1 check (${Math.round(awakeM)}m)`
          : bridged.length > 1
            ? ` · ${bridged.length} checks (${Math.round(awakeM)}m)`
            : "";
      const basis = `${signals.join("+")}${checkLabel}`;

      const candidate: InferredSleepNight = {
        day,
        bed: startT,
        wake: endT,
        windowMinutes: Math.round(spanM),
        sleepMinutes,
        checks: bridged.length,
        awakeMinutes: Math.round(awakeM),
        confidence,
        score: Math.round(score * 1000) / 1000,
        basis,
      };

      if (!best || candidate.score > best.score) {
        best = candidate;
      }
    }
  }

  return best;
}

export function inferSleepObservations(input: SleepInferenceInput): BodyObservation[] {
  const homePlaceId = input.homePlaceId ?? DEFAULT_HOME_PLACE_ID;
  const sortedActivity = input.activity
    .filter((e) => Number.isFinite(e.at) && e.at <= input.nowMs)
    .toSorted((a, b) => a.at - b.at);
  const sortedPlaces = input.places
    .filter((p) => Number.isFinite(p.at) && p.at <= input.nowMs)
    .toSorted((a, b) => a.at - b.at);
  const mergedCharges = mergeChargeSpans(input.batteryCharges);

  const observations: BodyObservation[] = [];
  for (const day of input.daysToInfer) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day)) continue;
    const prevDay = shiftIsoDay(day, -1);
    const dayRevisions = [
      ...(input.screenRevisions?.get(prevDay) ?? []),
      ...(input.screenRevisions?.get(day) ?? []),
    ].toSorted((a, b) => a.at - b.at);

    const night = inferSleepForDay(day, {
      activity: sortedActivity,
      places: sortedPlaces,
      charges: mergedCharges,
      screenRevisions: dayRevisions,
      homePlaceId,
      workShifts: input.workShifts,
      isToday: input.today === day,
      nowMs: input.nowMs,
    });
    if (!night) continue;

    const at = night.wake;
    const meta = {
      source: "inferred" as const,
      confidence: night.confidence,
      basis: night.basis,
    };
    observations.push(
      { day, field: "bed", value: night.bed, at, ...meta },
      { day, field: "wake", value: night.wake, at, ...meta },
      { day, field: "sleep", value: night.sleepMinutes, at, ...meta },
    );
  }
  return observations;
}
