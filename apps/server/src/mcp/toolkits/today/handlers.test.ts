import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type BodySnapshot,
  type TodayCard,
  type TodayMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpServer } from "effect/ai";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as Today from "../../../today.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as TodayHandlers from "./handlers.ts";
import { TodayToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("today-mcp-env");

const makeCard = (overrides: Partial<TodayCard> & { id: string }): TodayCard => ({
  version: 1,
  section: "home",
  band: "Today",
  title: "Default title",
  state: "open",
  next: "Review this item",
  changed: "Updated today",
  fix: "Review this item",
  think: "Needs review",
  unchecked: "None",
  latest: "2026-12-19",
  proof: null,
  undo: false,
  ...overrides,
});

const makeHarness = (options?: {
  readonly personal?: TodayCard[];
  readonly work?: TodayCard[];
  readonly body?: BodySnapshot | undefined;
  readonly clientAccess?: "read-only" | "auto" | "full-access";
  readonly linked?: boolean;
}) => {
  const byMode: Record<TodayMode, TodayCard[]> = {
    Personal: options?.personal ?? [
      makeCard({
        id: "p1",
        section: "bills",
        band: "Today",
        title: "Pay electric bill",
        version: 3,
      }),
      makeCard({
        id: "p2",
        section: "account-security",
        band: "This week",
        title: "Security alert from bank",
        state: "waiting",
        proof: "Waiting on confirmation",
      }),
      makeCard({
        id: "p3",
        section: "health-appointments",
        band: "Soon",
        title: "Confirm PT appointment",
      }),
    ],
    Work: options?.work ?? [
      makeCard({
        id: "w1",
        section: "Support",
        band: "Today",
        title: "Ticket #4218",
        move: "You",
        days: 2,
      }),
      makeCard({
        id: "w2",
        section: "work-correspondence",
        band: "This week",
        title: "HR benefits update",
        state: "done",
        undo: true,
      }),
    ],
  };

  let bodySnapshot: BodySnapshot | undefined =
    options && "body" in options
      ? options.body
      : {
          today: "2026-12-19",
          observations: [
            { day: "2026-12-17", field: "steps", value: 4000, at: 1 },
            { day: "2026-12-18", field: "steps", value: 6000, at: 2 },
            { day: "2026-12-19", field: "steps", value: 5000, at: 3 },
          ],
          caffeine: {
            nowMg: 0,
            atBedMg: 0,
            sleepLimitMg: 50,
            lastDoseAt: "2026-12-10T18:40:00Z",
            todayDoses: 0,
            dosesByDay: { "2026-12-10": 1 },
            lastDoseTimeByDay: { "2026-12-10": "2026-12-10T18:40:00Z" },
            caffeineFreeDays: 9,
          },
        };

  const rpcCalls: Array<Omit<Today.TodayReadInput, "refresh">> = [];

  const runner: Today.TodayRunner = {
    runRpc: (payload) =>
      Effect.sync(() => {
        rpcCalls.push(payload);
        const list = byMode[payload.mode];
        if (payload.action === "done" && payload.id) {
          byMode[payload.mode] = list.map((row) =>
            row.id === payload.id
              ? { ...row, state: "done", undo: true, version: row.version + 1 }
              : row,
          );
        } else if (payload.action === "reopen" && payload.id) {
          byMode[payload.mode] = list.map((row) =>
            row.id === payload.id
              ? { ...row, state: "reopened", undo: false, version: row.version + 1 }
              : row,
          );
        }
        return { rows: JSON.stringify(byMode[payload.mode]) };
      }),
    runBody: (request) =>
      Effect.sync(() => {
        if (!bodySnapshot) return undefined;
        if (request.kind === "save") {
          const rest = bodySnapshot.observations.filter(
            (entry) => !(entry.day === request.day && entry.field === request.field),
          );
          bodySnapshot = {
            ...bodySnapshot,
            observations:
              request.value === null
                ? rest
                : [
                    ...rest,
                    {
                      day: request.day,
                      field: request.field,
                      value: request.value,
                      at: 1_766_102_400_000,
                    },
                  ],
          };
        }
        return bodySnapshot;
      }),
  };

  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-today-mcp-",
    name: "today-mcp",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "windows", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });

  const layerDependencies = Layer.mergeAll(
    layerBase,
    Today.layerWithRunner(runner),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "client:today-test",
      thread: undefined,
      client: {
        sessionId: "today-test",
        label: "Test Client",
        access: options?.clientAccess ?? "full-access",
        ...(options?.linked ? { linked: true } : {}),
      },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );

  return Effect.gen(function* () {
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(TodayHandlers.layer).pipe(
        Layer.provideMerge(layerDependencies),
      ),
    );
    const toolkit = yield* TodayToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof TodayToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((items) => items.at(-1)?.result),
        Effect.provideContext(built),
      );
    return { call, rpcCalls };
  });
};

it.effect("t3_today_read filters by category label/slug, query, band, and includeSorting", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call } = yield* makeHarness();

      const openPersonal = yield* call("t3_today_read", { mode: "Personal" });
      expect(openPersonal).toMatchObject({
        mode: "Personal",
        totalCount: 3,
        openCount: 2,
        sortingCount: 1,
        matchedCount: 2,
        returnedCount: 2,
      });

      const byLabel = yield* call("t3_today_read", {
        mode: "Personal",
        category: "Appointments",
      });
      expect(byLabel).toMatchObject({
        matchedCount: 1,
        items: [expect.objectContaining({ id: "p3", section: "health-appointments" })],
      });

      const withSorting = yield* call("t3_today_read", {
        mode: "Personal",
        section: "account-security",
        includeSorting: true,
      });
      expect(withSorting).toMatchObject({
        matchedCount: 1,
        items: [expect.objectContaining({ id: "p2", state: "waiting" })],
      });

      const workQuery = yield* call("t3_today_read", {
        mode: "Work",
        query: "4218",
      });
      expect(workQuery).toMatchObject({
        openCount: 1,
        sortingCount: 1,
        items: [expect.objectContaining({ id: "w1", move: "You" })],
      });
    }),
  ),
);

it.effect("t3_today_act resolves omitted version, groups items, and updates cached counts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call, rpcCalls } = yield* makeHarness();

      const done = yield* call("t3_today_act", {
        mode: "Personal",
        action: "done",
        id: "p1",
      });
      expect(done).toMatchObject({
        mode: "Personal",
        action: "done",
        openCount: 1,
        sortingCount: 2,
        item: expect.objectContaining({ id: "p1", state: "done", version: 4 }),
      });
      expect(rpcCalls.at(-1)).toEqual({
        mode: "Personal",
        action: "done",
        id: "p1",
        version: 3,
      });

      const grouped = yield* call("t3_today_act", {
        mode: "Personal",
        action: "group",
        ids: ["p1", "p3"],
      });
      expect(grouped).toMatchObject({ mode: "Personal", action: "group" });
      expect(rpcCalls.at(-1)).toEqual({
        mode: "Personal",
        action: "group",
        items: [
          { id: "p1", version: 4 },
          { id: "p3", version: 1 },
        ],
      });

      const missing = yield* call("t3_today_act", {
        mode: "Personal",
        action: "done",
        id: "does-not-exist",
      });
      expect(missing).toMatchObject({ code: "invalid_request" });
    }),
  ),
);

it.effect("t3_today_body_read and t3_today_body_log read summaries and save/clear check-ins", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call } = yield* makeHarness();

      const read = yield* call("t3_today_body_read", { days: 7 });
      expect(read).toMatchObject({
        available: true,
        today: "2026-12-19",
        usualSteps: 5000,
        todayEntry: expect.objectContaining({ day: "2026-12-19", steps: 5000 }),
        caffeine: expect.objectContaining({
          nowMg: 0,
          atBedMg: 0,
          sleepLimitMg: 50,
          todayDoses: 0,
          caffeineFreeDays: 9,
        }),
        streaks: expect.objectContaining({ steps: 3 }),
      });

      const saved = yield* call("t3_today_body_log", {
        kind: "save",
        field: "protein",
        value: 1,
      });
      expect(saved).toMatchObject({
        saved: true,
        day: "2026-12-19",
        field: "protein",
        value: 1,
        todayEntry: expect.objectContaining({ protein: 1 }),
      });

      const cleared = yield* call("t3_today_body_log", {
        kind: "clear",
        field: "protein",
      });
      expect(cleared).toMatchObject({
        saved: true,
        field: "protein",
        value: null,
      });

      const invalid = yield* call("t3_today_body_log", {
        kind: "save",
        field: "back",
        value: 9,
      });
      expect(invalid).toMatchObject({ code: "invalid_request" });
    }),
  ),
);

it.effect("refuses writes from read-only or linked callers while allowing reads", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const readOnly = yield* makeHarness({ clientAccess: "read-only" });
      expect(yield* readOnly.call("t3_today_read", { mode: "Personal" })).toMatchObject({
        mode: "Personal",
      });
      expect(
        yield* readOnly.call("t3_today_act", { mode: "Personal", action: "done", id: "p1" }),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* readOnly.call("t3_today_body_log", { kind: "save", field: "protein", value: 1 }),
      ).toMatchObject({ code: "capability_denied" });

      const linked = yield* makeHarness({ clientAccess: "auto", linked: true });
      expect(
        yield* linked.call("t3_today_act", { mode: "Personal", action: "done", id: "p1" }),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* linked.call("t3_today_body_log", { kind: "save", field: "protein", value: 1 }),
      ).toMatchObject({ code: "capability_denied" });
    }),
  ),
);

it.effect("tool_search discovers Today and Body tools for relevant queries", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-today-search-",
        name: "today-search",
      });
      const built = yield* Layer.build(
        McpHttpServer.layerTodayToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(Today.layerEmpty),
          Layer.provide(layerBase),
          Layer.provide(
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId,
              requestNamespace: "session-1",
              thread: {
                threadId: ThreadId.make("t-1"),
                providerSessionId: "session-1",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
              client: undefined,
              issuedAt: 0,
              capabilities: new Set(["orchestration" as const]),
            }),
          ),
        ),
      );
      const server = yield* McpServer.McpServer.pipe(Effect.provideContext(built));
      const exposure = McpToolExposure.make(
        () =>
          server.tools.map(({ tool }) => ({
            name: tool.name,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
          })),
        () => Effect.void,
      );

      for (const [query, expected] of [
        ["today", ["t3_today_read", "t3_today_act", "t3_today_body_read", "t3_today_body_log"]],
        ["triage", ["t3_today_read", "t3_today_act"]],
        ["body", ["t3_today_body_read", "t3_today_body_log"]],
        ["personal", ["t3_today_read", "t3_today_act", "t3_today_body_read", "t3_today_body_log"]],
        ["work", ["t3_today_read", "t3_today_act"]],
      ] as const) {
        const found = yield* exposure.search("session-1", query);
        const names = found.map((item) => item.name);
        for (const toolName of expected) {
          expect(names, `query "${query}" should include ${toolName}`).toContain(toolName);
        }
      }
    }),
  ),
);
