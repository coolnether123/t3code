import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { BodyRequest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { bodyStore, validCheckIn } from "./todayBody.ts";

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
