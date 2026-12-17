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
