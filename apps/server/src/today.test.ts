import { expect, it } from "@effect/vitest";
import type { BodySnapshot } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Today from "./today.ts";

const makeCardJson = (id: string, title: string, state = "open", version = 1) =>
  JSON.stringify([
    {
      id,
      version,
      section: "home",
      band: "Today",
      title,
      state,
      next: "Review",
      changed: "New",
      fix: "Review",
      think: "Check",
      unchecked: "None",
      latest: null,
      proof: null,
      undo: state === "done",
    },
  ]);

it.effect("serves warm cache immediately and coalesces concurrent reads", () =>
  Effect.gen(function* () {
    let calls = 0;
    const gate = yield* Deferred.make<void>();
    const runner: Today.TodayRunner = {
      runRpc: (payload) =>
        Effect.gen(function* () {
          calls += 1;
          yield* Deferred.await(gate);
          return { rows: makeCardJson("item-1", `${payload.mode} item`) };
        }),
      runBody: () => Effect.undefined,
    };

    yield* Effect.gen(function* () {
      const service = yield* Today.TodayService;
      const f1 = yield* Effect.forkChild(service.read({ mode: "Personal" }));
      const f2 = yield* Effect.forkChild(service.read({ mode: "Personal" }));
      yield* Effect.yieldNow;
      expect(calls).toBe(1);

      yield* Deferred.succeed(gate, undefined);
      const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
      expect(r1.rows).toBe(r2.rows);
      expect(calls).toBe(1);

      const r3 = yield* service.read({ mode: "Personal" });
      expect(r3.rows).toBe(r1.rows);
      expect(calls).toBe(1);
    }).pipe(Effect.provide(Today.layerWithRunner(runner, { staleMs: 60_000 })));
  }),
);

it.effect("performs stale-while-revalidate and supports forced synchronous refresh", () =>
  Effect.gen(function* () {
    let version = 1;
    let calls = 0;
    const secondRefreshStarted = yield* Deferred.make<void>();
    const secondRefreshRelease = yield* Deferred.make<void>();
    const secondRefreshDone = yield* Deferred.make<void>();

    const runner: Today.TodayRunner = {
      runRpc: () =>
        Effect.gen(function* () {
          calls += 1;
          if (calls === 2) {
            yield* Deferred.succeed(secondRefreshStarted, undefined);
            yield* Deferred.await(secondRefreshRelease);
          }
          const rows = makeCardJson("item-1", `Snapshot v${version}`, "open", version);
          version += 1;
          if (calls === 2) {
            yield* Deferred.succeed(secondRefreshDone, undefined);
          }
          return { rows };
        }),
      runBody: () => Effect.undefined,
    };

    yield* Effect.gen(function* () {
      const service = yield* Today.TodayService;
      const first = yield* service.read({ mode: "Work" });
      expect(first.rows).toContain("Snapshot v1");
      expect(calls).toBe(1);

      yield* TestClock.adjust("61 seconds");
      const staleHit = yield* service.read({ mode: "Work" });
      expect(staleHit.rows).toContain("Snapshot v1");
      yield* Deferred.await(secondRefreshStarted);
      yield* Deferred.succeed(secondRefreshRelease, undefined);
      yield* Deferred.await(secondRefreshDone);
      yield* Effect.yieldNow;

      const afterBg = yield* service.read({ mode: "Work" });
      expect(afterBg.rows).toContain("Snapshot v2");
      expect(calls).toBe(2);

      const forced = yield* service.read({ mode: "Work", refresh: true });
      expect(forced.rows).toContain("Snapshot v3");
      expect(calls).toBe(3);
    }).pipe(Effect.provide(Today.layerWithRunner(runner, { staleMs: 60_000 })));
  }),
);

it.effect(
  "mutations update cache immediately and block stale in-flight reads from clobbering",
  () =>
    Effect.gen(function* () {
      const receivedPayloads: Array<Omit<Today.TodayReadInput, "refresh">> = [];
      const slowReadStarted = yield* Deferred.make<void>();
      const slowReadGate = yield* Deferred.make<void>();
      let readCount = 0;

      const runner: Today.TodayRunner = {
        runRpc: (payload) =>
          Effect.gen(function* () {
            receivedPayloads.push(payload);
            if (payload.action === "done") {
              return { rows: makeCardJson("item-1", "Done item", "done", 2) };
            }
            readCount += 1;
            if (readCount === 2) {
              yield* Deferred.succeed(slowReadStarted, undefined);
              yield* Deferred.await(slowReadGate);
              return { rows: makeCardJson("item-1", "Stale read", "open", 1) };
            }
            return { rows: makeCardJson("item-1", "Initial", "open", 1) };
          }),
        runBody: () => Effect.undefined,
      };

      yield* Effect.gen(function* () {
        const service = yield* Today.TodayService;
        yield* service.read({ mode: "Personal" });
        yield* TestClock.adjust("61 seconds");
        yield* service.read({ mode: "Personal" });
        yield* Deferred.await(slowReadStarted);

        const mutated = yield* service.read({
          mode: "Personal",
          action: "done",
          id: "item-1",
          version: 1,
          refresh: true,
        });
        expect(mutated.rows).toContain("Done item");
        expect(receivedPayloads.at(-1)).toEqual({
          mode: "Personal",
          action: "done",
          id: "item-1",
          version: 1,
        });

        yield* Deferred.succeed(slowReadGate, undefined);
        yield* Effect.yieldNow;

        const cached = yield* service.read({ mode: "Personal" });
        expect(cached.rows).toContain("Done item");
      }).pipe(Effect.provide(Today.layerWithRunner(runner, { staleMs: 60_000 })));
    }),
);

it.effect("caches Body snapshots, updates immediately on save, and warms all spaces", () =>
  Effect.gen(function* () {
    let bodyCalls = 0;
    const rpcModes: string[] = [];
    let snapshot: BodySnapshot = {
      today: "2026-12-19",
      observations: [{ day: "2026-12-19", field: "steps", value: 4200, at: 100 }],
    };

    const runner: Today.TodayRunner = {
      runRpc: (payload) =>
        Effect.sync(() => {
          rpcModes.push(payload.mode);
          return { rows: makeCardJson(payload.mode, `${payload.mode} warm`) };
        }),
      runBody: (request) =>
        Effect.sync(() => {
          bodyCalls += 1;
          if (request.kind === "save") {
            const rest = snapshot.observations.filter(
              (entry) => !(entry.day === request.day && entry.field === request.field),
            );
            snapshot = {
              ...snapshot,
              observations:
                request.value === null
                  ? rest
                  : [
                      ...rest,
                      { day: request.day, field: request.field, value: request.value, at: 200 },
                    ],
            };
          }
          return snapshot;
        }),
    };

    yield* Effect.gen(function* () {
      const service = yield* Today.TodayService;
      yield* service.warm;
      expect(rpcModes.sort()).toEqual(["Personal", "Work"]);
      expect(bodyCalls).toBe(1);

      const body1 = yield* service.readBody({ kind: "read" });
      expect(body1.body?.observations).toHaveLength(1);
      expect(bodyCalls).toBe(1);

      const saved = yield* service.readBody({
        kind: "save",
        day: "2026-12-19",
        field: "protein",
        value: 1,
      });
      expect(saved.body?.observations).toHaveLength(2);
      expect(bodyCalls).toBe(2);

      const body2 = yield* service.readBody({ kind: "read" });
      expect(body2.body?.observations).toHaveLength(2);
      expect(bodyCalls).toBe(2);
    }).pipe(Effect.provide(Today.layerWithRunner(runner, { staleMs: 60_000 })));
  }),
);
