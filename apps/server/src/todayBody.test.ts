import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { BodyRequest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { bodyStore, summarizeBodySnapshot, validCheckIn } from "./todayBody.ts";

const isRequest = Schema.is(BodyRequest);
it("rejects strength, fabricated sensor values and invalid check-ins", () => {
  for (const field of ["strength", "steps", "sleep"]) {
    assert.isFalse(isRequest({ kind: "save", day: "today", field, value: 1 }));
  }
  const entry = { kind: "save", field: "back", day: "today", value: 6 } as const;
  assert.isFalse(validCheckIn(entry, "today"));
  assert.isFalse(validCheckIn({ ...entry, value: 1 }, "tomorrow"));
  assert.isFalse(validCheckIn({ ...entry, field: "walk", value: -1 }, "today"));
});

it.effect(
  "keeps local check-ins across opens, gives newer phone totals precedence and supports undo",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const paths = {
        database: path.join(dir, "test.sqlite3"),
        steps: path.join(dir, "steps.json"),
        routine: path.join(dir, "routine.json"),
      };
      yield* fs.writeFileString(paths.database, "");
      yield* TestClock.setTime(1735754400000);
      const day = "2025-01-01";
      yield* fs.writeFileString(
        paths.steps,
        '{"2025-01-01":{"count":15,"at":"2025-01-01T12:12:00Z"}}',
      );
      yield* fs.writeFileString(
        paths.routine,
        '{"heartbeat":{"healthConnect":{"queriedAt":1735754300000,"steps":{"status":"available","total":26},"sleep":{"status":"available","total":21600000}}}}',
      );
      const save = { kind: "save", field: "protein", day, value: 0 } as const;
      yield* bodyStore(paths, save);
      yield* fs.remove(paths.routine);
      const again = yield* bodyStore(paths, { kind: "read" });
      assert.deepStrictEqual(
        again?.observations.map((r) => [r.field, r.value]),
        [
          ["protein", 0],
          ["sleep", 360],
          ["steps", 26],
        ],
      );
      const cleared = yield* bodyStore(paths, { ...save, value: null });
      assert.equal(cleared?.observations.length, 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "backfills legacy steps, infers passive sleep, never overwrites manual entries, and supports confirm/adjust",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const paths = {
        database: path.join(dir, "test.sqlite3"),
        steps: path.join(dir, "health-connect-steps.json"),
        legacySteps: path.join(dir, "steps.json"),
        routine: path.join(dir, "routine.json"),
      };
      yield* fs.writeFileString(paths.database, "");
      const now = Date.parse("2026-12-18T18:00:00-06:00");
      yield* TestClock.setTime(now);

      yield* fs.writeFileString(
        paths.steps,
        JSON.stringify({
          "2026-12-17": { count: 8000, at: "2026-12-17T23:55:00Z" },
        }),
      );
      yield* fs.writeFileString(
        paths.legacySteps,
        JSON.stringify({
          "2026-12-16": { count: 7174, at: "2026-12-16T23:55:00Z" },
          // Should NOT overwrite primary health-connect-steps.json for 2026-12-17.
          "2026-12-17": { count: 1234, at: "2026-12-18T00:05:00Z" },
        }),
      );
      yield* fs.writeFileString(
        paths.routine,
        JSON.stringify({
          activity: [
            { at: "2026-12-17T03:35:00-06:00", package: "com.anthropic.claude" },
            { at: "2026-12-17T10:46:00-06:00", package: "com.google.android.apps.nexuslauncher" },
            { at: "2026-12-18T03:00:00-06:00", package: "com.anthropic.claude" },
            { at: "2026-12-18T10:00:00-06:00", package: "com.google.android.apps.nexuslauncher" },
          ],
          places: [
            { at: "2026-12-17T06:00:00-06:00", place: "place-564b2be5" },
            { at: "2026-12-18T06:00:00-06:00", place: "place-564b2be5" },
          ],
          battery: [
            { at: "2026-12-17T03:33:00-06:00", plug: "ac", screen: true },
            { at: "2026-12-17T05:00:00-06:00", plug: "ac", screen: true },
            { at: "2026-12-17T10:49:00-06:00", plug: "none", screen: false },
            { at: "2026-12-18T02:58:00-06:00", plug: "ac" },
            { at: "2026-12-18T10:05:00-06:00", plug: "none" },
          ],
        }),
      );

      const first = yield* bodyStore(paths, { kind: "read" });
      assert.isDefined(first);
      // Legacy steps backfilled 2026-12-16, while primary steps won 2026-12-17.
      assert.equal(
        first!.observations.find((o) => o.day === "2026-12-16" && o.field === "steps")?.value,
        7174,
      );
      assert.equal(
        first!.observations.find((o) => o.day === "2026-12-17" && o.field === "steps")?.value,
        8000,
      );
      // Passive sleep inferred for 2026-12-17 and 2026-12-18 despite battery.screen=true noise.
      const inferredWake17 = first!.observations.find(
        (o) => o.day === "2026-12-17" && o.field === "wake",
      );
      assert.equal(inferredWake17?.source, "inferred");
      assert.equal(inferredWake17?.value, Date.parse("2026-12-17T10:46:00-06:00"));

      // Confirm promotes 2026-12-17 inferred rows to manual.
      const confirmed = yield* bodyStore(paths, { kind: "confirmSleep", day: "2026-12-17" });
      const confirmedWake17 = confirmed!.observations.find(
        (o) => o.day === "2026-12-17" && o.field === "wake",
      );
      assert.equal(confirmedWake17?.source, "manual");
      assert.isUndefined(confirmedWake17?.confidence);

      // Adjust sets explicit manual times on 2026-12-18 and removes stale inferred sleep.
      const customBed = Date.parse("2026-12-18T02:30:00-06:00");
      const customWake = Date.parse("2026-12-18T09:45:00-06:00");
      const adjusted = yield* bodyStore(paths, {
        kind: "adjustSleep",
        day: "2026-12-18",
        bed: customBed,
        wake: customWake,
      });
      assert.equal(
        adjusted!.observations.find((o) => o.day === "2026-12-18" && o.field === "bed")?.value,
        customBed,
      );
      assert.equal(
        adjusted!.observations.find((o) => o.day === "2026-12-18" && o.field === "wake")?.source,
        "manual",
      );

      // Re-reading later with newer passive activity MUST NOT overwrite manual 2026-12-18 bed/wake!
      yield* TestClock.setTime(now + 3_600_000);
      const reread = yield* bodyStore(paths, { kind: "read" });
      assert.equal(
        reread!.observations.find((o) => o.day === "2026-12-18" && o.field === "bed")?.value,
        customBed,
      );
      assert.equal(
        reread!.observations.find((o) => o.day === "2026-12-18" && o.field === "wake")?.value,
        customWake,
      );
      assert.equal(
        reread!.observations.find((o) => o.day === "2026-12-18" && o.field === "wake")?.source,
        "manual",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "parses caffeineHistory from routine.json with America/Chicago day bucketing, streak, and summary",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const paths = {
        database: path.join(dir, "test.sqlite3"),
        steps: path.join(dir, "health-connect-steps.json"),
        routine: path.join(dir, "routine.json"),
      };
      yield* fs.writeFileString(paths.database, "");
      yield* TestClock.setTime(Date.parse("2026-12-19T15:20:00-06:00"));

      yield* fs.writeFileString(
        paths.routine,
        JSON.stringify({
          lastCaffeine: "2026-12-10T18:40:00+00:00",
          caffeineHistory: {
            schemaVersion: 1,
            capturedAt: "2026-12-19T21:16:23.090972Z",
            sleepTarget: {
              bedtime: "2026-12-20T09:00:00Z",
              timeZone: "America/Chicago",
              sleepLimitMg: 50,
            },
            level: {
              nowMg: 0,
              atBedMg: 0,
            },
            lastDoseAt: "2026-12-10T18:40:00Z",
            doses: [
              // 2026-12-09T02:30:00Z is 2026-12-08 8:30 PM CST -> buckets into 2026-12-08.
              { id: "d2", at: "2026-12-09T02:30:00Z" },
              { id: "d1", at: "2026-12-08T19:28:00Z" },
              { id: "d3", at: "2026-12-10T18:40:00Z" },
            ],
          },
        }),
      );

      const snap = yield* bodyStore(paths, { kind: "read" });
      assert.isDefined(snap?.caffeine);
      assert.deepStrictEqual(snap!.caffeine, {
        capturedAt: "2026-12-19T21:16:23.090972Z",
        nowMg: 0,
        atBedMg: 0,
        sleepLimitMg: 50,
        lastDoseAt: "2026-12-10T18:40:00Z",
        todayDoses: 0,
        dosesByDay: {
          "2026-12-08": 2,
          "2026-12-10": 1,
        },
        lastDoseTimeByDay: {
          "2026-12-08": "2026-12-09T02:30:00Z",
          "2026-12-10": "2026-12-10T18:40:00Z",
        },
        caffeineFreeDays: 9,
      });

      const summary = summarizeBodySnapshot(snap!, 14);
      assert.deepStrictEqual(summary.caffeine, snap!.caffeine);

      // Active caffeine day with decimal levels and missing optional sleepTarget.
      yield* fs.writeFileString(
        paths.routine,
        JSON.stringify({
          caffeineHistory: {
            level: { nowMg: 124.6, atBedMg: 38.2 },
            doses: [
              { id: "t1", at: "2026-12-19T16:15:00Z" },
              { id: "t2", at: "2026-12-19T19:45:00Z" },
            ],
          },
        }),
      );

      const active = yield* bodyStore(paths, { kind: "read" });
      assert.deepStrictEqual(active?.caffeine, {
        nowMg: 125,
        atBedMg: 38,
        lastDoseAt: "2026-12-19T19:45:00Z",
        todayDoses: 2,
        dosesByDay: {
          "2026-12-19": 2,
        },
        lastDoseTimeByDay: {
          "2026-12-19": "2026-12-19T19:45:00Z",
        },
      });
      assert.isUndefined(active?.caffeine?.caffeineFreeDays);

      // Fallback to top-level lastCaffeine when caffeineHistory is absent.
      yield* fs.writeFileString(
        paths.routine,
        JSON.stringify({
          lastCaffeine: "2026-12-17T18:00:00Z",
        }),
      );
      const fallback = yield* bodyStore(paths, { kind: "read" });
      assert.deepStrictEqual(fallback?.caffeine, {
        lastDoseAt: "2026-12-17T18:00:00Z",
        todayDoses: 0,
        dosesByDay: {},
        lastDoseTimeByDay: {},
        caffeineFreeDays: 2,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
