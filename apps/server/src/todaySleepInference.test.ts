import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_HOME_PLACE_ID,
  chicagoLocalToEpochMs,
  inferSleepForDay,
  inferSleepObservations,
  mergeChargeSpans,
} from "./todaySleepInference.ts";

const t = (day: string, hour: number, minute: number, second = 0) =>
  chicagoLocalToEpochMs(day, hour, minute) + second * 1000;

describe("todaySleepInference", () => {
  it("infers overnight sleep with charger overlap and bridged mid-night check (2026-12-17 fixture)", () => {
    const day = "2026-12-17";
    const bed = t(day, 3, 35);
    const wake = t(day, 10, 46, 30);
    const night = inferSleepForDay(day, {
      activity: [
        { at: t(day, 3, 20), packageName: "com.anthropic.claude" },
        { at: t(day, 3, 30), packageName: "com.google.android.deskclock" },
        { at: bed, packageName: "com.anthropic.claude" },
        // Brief 1-minute check at 06:34
        { at: t(day, 6, 34), packageName: "com.google.android.apps.nexuslauncher" },
        { at: t(day, 6, 35), packageName: "com.google.android.deskclock" },
        // Morning pickup at 10:46:30
        { at: wake, packageName: "com.google.android.apps.nexuslauncher" },
        { at: t(day, 10, 48), packageName: "com.anthropic.claude" },
      ],
      places: [
        { at: t(day, 3, 30), place: DEFAULT_HOME_PLACE_ID },
        { at: t(day, 7, 0), place: DEFAULT_HOME_PLACE_ID },
        { at: t(day, 10, 45), place: DEFAULT_HOME_PLACE_ID },
      ],
      // Cable blip 06:34-06:38 should merge seamlessly into one span.
      charges: mergeChargeSpans([
        { from: t(day, 3, 33), to: t(day, 6, 34) },
        { from: t(day, 6, 38), to: t(day, 10, 49) },
      ]),
      homePlaceId: DEFAULT_HOME_PLACE_ID,
      isToday: false,
      nowMs: t(day, 18, 0),
    });

    expect(night).toBeDefined();
    expect(night!.bed).toBe(bed);
    expect(night!.wake).toBe(wake);
    expect(night!.checks).toBe(1);
    expect(night!.windowMinutes).toBe(432);
    expect(night!.sleepMinutes).toBeGreaterThanOrEqual(415);
    expect(night!.sleepMinutes).toBeLessThanOrEqual(425);
    expect(night!.confidence).toBeGreaterThanOrEqual(0.85);
    expect(night!.basis).toContain("phone+charger+home");
  });

  it("rejects away-from-home gaps (2026-12-11 fixture)", () => {
    const day = "2026-12-11";
    const night = inferSleepForDay(day, {
      activity: [
        { at: t(day, 11, 40), packageName: "com.anthropic.claude" },
        { at: t(day, 11, 44), packageName: "com.google.android.apps.maps" },
        { at: t(day, 15, 2), packageName: "com.anthropic.claude" },
      ],
      places: [
        { at: t(day, 12, 0), place: "hospital-away" },
        { at: t(day, 14, 0), place: "hospital-away" },
      ],
      charges: [],
      homePlaceId: DEFAULT_HOME_PLACE_ID,
      isToday: false,
      nowMs: t(day, 20, 0),
    });

    expect(night).toBeUndefined();
  });

  it("ignores background noise packages without splitting sleep windows", () => {
    const day = "2026-11-15";
    const bed = t(day, 3, 3);
    const wake = t(day, 8, 20);
    const night = inferSleepForDay(day, {
      activity: [
        { at: bed, packageName: "com.anthropic.claude" },
        { at: t(day, 4, 15), packageName: "com.android.systemui" },
        { at: t(day, 5, 30), packageName: "com.google.android.gms" },
        { at: t(day, 6, 45), packageName: "android" },
        { at: wake, packageName: "com.google.android.apps.nexuslauncher" },
      ],
      places: [{ at: t(day, 5, 0), place: DEFAULT_HOME_PLACE_ID }],
      charges: [{ from: t(day, 3, 0), to: t(day, 8, 25) }],
      homePlaceId: DEFAULT_HOME_PLACE_ID,
      isToday: false,
      nowMs: t(day, 18, 0),
    });

    expect(night).toBeDefined();
    expect(night!.bed).toBe(bed);
    expect(night!.wake).toBe(wake);
    expect(night!.checks).toBe(0);
  });

  it("handles leading micro-check on charger and DST spring-forward night accurately", () => {
    // 2025-03-09 is US DST spring-forward (02:00 -> 03:00 CT).
    const prevDay = "2025-03-08";
    const day = "2025-03-09";
    const bed = t(prevDay, 23, 30);
    const wake = t(day, 7, 30); // 7 real hours across DST jump
    const observations = inferSleepObservations({
      activity: [
        { at: bed, packageName: "com.anthropic.claude" },
        // Leading 30s micro-check 35m after bedtime while on charger.
        { at: bed + 35 * 60_000, packageName: "com.google.android.deskclock" },
        { at: wake, packageName: "com.google.android.apps.nexuslauncher" },
      ],
      places: [{ at: t(day, 4, 0), place: DEFAULT_HOME_PLACE_ID }],
      batteryCharges: [{ from: bed - 5 * 60_000, to: wake + 5 * 60_000 }],
      daysToInfer: [day],
      nowMs: t(day, 18, 0),
    });

    const bedObs = observations.find((o) => o.field === "bed");
    const wakeObs = observations.find((o) => o.field === "wake");
    const sleepObs = observations.find((o) => o.field === "sleep");
    expect(bedObs?.value).toBe(bed);
    expect(wakeObs?.value).toBe(wake);
    expect(bedObs?.source).toBe("inferred");
    expect(wakeObs!.value - bedObs!.value).toBe(7 * 3_600_000);
    expect(sleepObs?.value).toBe(409); // 420m - 10m onsetLag - 1m bridged check
  });
});
