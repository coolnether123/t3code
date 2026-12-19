import { EnvironmentId, type BodySnapshot, type TodayCard } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  applyOptimisticBodyRequest,
  applyOptimisticTodayAction,
  countTodayCategories,
  createTodayCacheStore,
  decodeToday,
  filterTodayCards,
  formatTodayCategory,
  inSorting,
  ticketLine,
  todayCardDetails,
  todayInput,
} from "./today.ts";

const makeRow = (overrides: Partial<TodayCard> = {}): TodayCard => ({
  id: "one",
  version: 1,
  title: "Example",
  section: "work",
  band: "Today",
  state: "open",
  next: "Reply to vendor",
  changed: "Update",
  fix: "Reply to vendor",
  think: "Check",
  unchecked: "None",
  proof: null,
  undo: false,
  latest: "2026-12-19",
  move: "Support",
  days: 3,
  ...overrides,
});

it("keeps the selected mode and sends only the row identity", () => {
  const [row] = decodeToday(JSON.stringify([makeRow()]));
  if (!row) throw new Error("No card");
  expect(ticketLine(row)).toContain("3 business days");
  expect(todayInput("Work", "chat", row)).toEqual({
    mode: "Work",
    id: "one",
    version: 1,
    action: "chat",
  });
  expect(todayInput("Personal", undefined, undefined, undefined, { refresh: true })).toEqual({
    mode: "Personal",
    refresh: true,
  });
  expect(inSorting(row)).toBe(false);
  for (const state of ["done", "auto", "check", "waiting", "pending"])
    expect(inSorting({ ...row, state })).toBe(true);
});

it("formats real Personal and Work category slugs and unknown slugs", () => {
  expect(formatTodayCategory("account-security")).toBe("Account Security");
  expect(formatTodayCategory("work-correspondence")).toBe("Work Mail");
  expect(formatTodayCategory("health-appointments")).toBe("Appointments");
  expect(formatTodayCategory("card-statements")).toBe("Statements");
  expect(formatTodayCategory("government-school")).toBe("Gov & School");
  expect(formatTodayCategory("Support")).toBe("Support");
  expect(formatTodayCategory("custom-bucket_name")).toBe("Custom Bucket Name");
});

it("counts categories, filters cards, and deduplicates detail lines", () => {
  const rows: TodayCard[] = [
    makeRow({ id: "a", section: "bills", title: "Electric bill", state: "open" }),
    makeRow({ id: "b", section: "bills", title: "Water bill", state: "open" }),
    makeRow({ id: "c", section: "account-security", title: "Login alert", state: "open" }),
    makeRow({ id: "d", section: "card-statements", title: "Visa statement", state: "auto" }),
  ];

  const open = filterTodayCards(rows, { sorting: false });
  expect(countTodayCategories(open)).toEqual([
    { key: "bills", label: "Bills", count: 2 },
    { key: "account-security", label: "Account Security", count: 1 },
  ]);

  expect(filterTodayCards(rows, { sorting: false, category: "bills", query: "water" })).toEqual([
    rows[1],
  ]);
  expect(filterTodayCards(rows, { sorting: true, query: "statements" })).toEqual([rows[3]]);

  const details = todayCardDetails(
    makeRow({
      next: "Review this bill",
      why: "Autopay failed yesterday",
      fix: "Review this bill",
      think: "Verify due date",
      unchecked: "None",
    }),
    "Review this bill",
  );
  expect(details).toEqual({
    notes: ["Verify due date"],
    unchecked: null,
  });

  const [withWhyAndOptions] = decodeToday(
    JSON.stringify([
      makeRow({
        id: "e",
        title: "Lease renewal",
        why: "Rate increases after Friday",
        options: [
          {
            label: "Sign 12-month term",
            detail: "Locks current rate",
            recommended: true,
            action: "approve",
          },
          { label: "Ask about 6-month term", action: "talk" },
        ],
      }),
    ]),
  );
  expect(withWhyAndOptions?.why).toBe("Rate increases after Friday");
  expect(withWhyAndOptions?.options).toHaveLength(2);
  expect(
    filterTodayCards(withWhyAndOptions ? [withWhyAndOptions] : [], {
      sorting: false,
      query: "locks current rate",
    }),
  ).toHaveLength(1);
});

it("applies optimistic Today and Body mutations cleanly", () => {
  const row = makeRow({ id: "x", state: "open", undo: false, draft: "Hi", approved: false });
  expect(applyOptimisticTodayAction([row], "done", row)[0]).toMatchObject({
    state: "done",
    undo: true,
  });
  expect(applyOptimisticTodayAction([row], "step", row)[0]).toMatchObject({
    state: "waiting",
    undo: true,
  });
  expect(applyOptimisticTodayAction([row], "approve", row)[0]).toMatchObject({ approved: true });
  const reopened = applyOptimisticTodayAction(
    [{ ...row, state: "done", undo: true }],
    "reopen",
    row,
  );
  expect(reopened[0]).toMatchObject({ state: "reopened", undo: false });
  const undone = applyOptimisticTodayAction([{ ...row, state: "done", undo: true }], "undo", row);
  expect(undone[0]).toMatchObject({ state: "open", undo: false });

  const body: BodySnapshot = {
    today: "2026-12-19",
    observations: [{ day: "2026-12-19", field: "steps", value: 4000, at: 1 }],
  };
  const saved = applyOptimisticBodyRequest(
    body,
    { kind: "save", day: "2026-12-19", field: "protein", value: 1 },
    500,
  );
  expect(saved?.observations).toContainEqual({
    day: "2026-12-19",
    field: "protein",
    value: 1,
    at: 500,
    source: "manual",
  });
  const cleared = applyOptimisticBodyRequest(
    saved,
    { kind: "save", day: "2026-12-19", field: "protein", value: null },
    600,
  );
  expect(cleared?.observations).toHaveLength(1);
});

it("stores Today snapshots per environment with staleness tracking and non-destructive errors", () => {
  const store = createTodayCacheStore();
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  expect(store.isModeStale(envA, "Personal", 1_000)).toBe(true);
  store.setModeData(envA, "Personal", [makeRow({ id: "a1" })], { loadedAt: 1_000, fetchedAt: 900 });
  expect(store.isModeStale(envA, "Personal", 30_000, 60_000)).toBe(false);
  expect(store.isModeStale(envA, "Personal", 62_000, 60_000)).toBe(true);
  expect(store.getSnapshot(envB).Personal.rows).toHaveLength(0);

  // Error keeps existing cached rows visible.
  store.setModeError(envA, "Personal", "offline");
  expect(store.getSnapshot(envA).Personal.rows).toHaveLength(1);
  expect(store.getSnapshot(envA).Personal.error).toBe("offline");

  store.reset(envA);
  expect(store.getSnapshot(envA).Personal.rows).toHaveLength(0);
  expect(notifications).toBeGreaterThanOrEqual(3);
  unsub();
});
