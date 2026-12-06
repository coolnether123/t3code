// @effect-diagnostics globalDate:off -- Fixture timestamps are fixed.
import type { ServerProviderUsageLimits, UsageQuotaSample, UsageSummary } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  moveWorkCallout,
  parentShares,
  PLANS,
  planOutlook,
  planRunOutTime,
  planUsageDays,
  weeklyPlanOutlook,
} from "./usagePlanOutlook.ts";

const now = Date.parse("2026-11-25T09:35:00Z");
const day = 86_400_000;
const iso = (value: number) => new Date(value).toISOString();
const samples = (initial: number, remaining: number, reset: string): UsageQuotaSample[] => [
  { observedAt: iso(now - day), remainingPercent: initial, resetsAt: reset },
  { observedAt: iso(now), remainingPercent: remaining, resetsAt: reset },
];
const claude = samples(31, 24, "2026-11-26T08:00:00.000Z");
const codex = samples(84, 58, "2026-11-30T20:01:00.000Z");
const gemini = samples(45.5, 37.6, "2026-11-30T20:17:00.000Z");

it("forecasts the plans independently and finds Claude's spare room", () => {
  const normal = planOutlook(claude, now, "claude");
  const warning = planOutlook(codex, now, "codex");
  const smoothing = planOutlook(gemini, now, "gemini");
  if (
    normal.status !== "leftover" ||
    warning.status !== "runsOut" ||
    smoothing.status !== "runsOut"
  ) {
    throw new Error("Expected three forecasts");
  }
  expect(Math.round(normal.hoursLeft)).toBe(82);
  expect(Math.floor(normal.unused)).toBe(17);
  expect(Math.round(warning.hoursLeft)).toBe(54);
  expect(planRunOutTime(warning.runsOutAt, now)).toBe("Fri 9 AM");
  expect(Math.round(warning.multiple * 100)).toBe(41);
  expect(Math.round(smoothing.hoursLeft)).toBe(114);
  expect(planRunOutTime(smoothing.runsOutAt, now)).toBe("Sun 9:30 PM");
  expect(
    moveWorkCallout([
      { plan: PLANS[0], outlook: normal },
      { plan: PLANS[1], outlook: warning },
      { plan: PLANS[2], outlook: smoothing },
    ]),
  ).toMatchObject({ short: { plan: { id: "codex" } }, spare: { plan: { id: "claude" } } });
});

it.each([
  [undefined, now, "loading"],
  [[], now, "missing"],
  [claude, now + 16 * 60_000, "stale"],
  [samples(5, 0, "2026-11-26T08:00:00.000Z"), now, "exhausted"],
  [samples(25, 25, "2026-11-26T08:00:00.000Z"), now, "noPace"],
] as const)("reflects quota availability and freshness (%#)", (readings, clock, status) => {
  expect(planOutlook(readings, clock, "claude").status).toBe(status);
});

it("omits a lane with any partial day and preserves the unallocated share", () => {
  const row = (lane: string, costUsd: number | null, complete = true) => ({
    lane,
    period: "2026-11-25",
    provider: "claude-code",
    usage: { costUsd, complete, records: 1 },
  });
  expect(
    parentShares(
      [row("a", 20), row("b", 70), row("b", null, false)],
      PLANS[0],
      100,
      new Map([
        ["a", "RimWorld"],
        ["b", "Sheltered"],
      ]),
    ),
  ).toEqual({ parents: [{ lane: "a", name: "RimWorld", share: 0.2 }], other: 0.8, partial: true });
  expect(planUsageDays(Date.parse("2026-11-25T03:00:00Z"))).toMatchObject({
    sinceDay: "2026-11-23",
    untilDay: "2026-11-24",
  });
});

it("displays the latest Gemini reading even when short-term smoothing changes its forecast", () => {
  const reset = iso(now + day);
  const history = [
    { observedAt: iso(now - day), remainingPercent: 85, resetsAt: reset },
    { observedAt: iso(now - 5 * 60_000), remainingPercent: 50, resetsAt: reset },
    { observedAt: iso(now), remainingPercent: 20, resetsAt: reset },
  ];
  expect(planOutlook(history, now, "gemini")).toMatchObject({ remaining: 20, perDay: 50 });
});

const weeklySummary = {
  providerQuotaHistories: [
    {
      provider: "antigravity",
      windowId: "antigravity/gemini-weekly",
      kind: "weekly",
      label: "Weekly",
      status: "ready",
      message: null,
      samples: gemini,
    },
  ],
} satisfies Pick<UsageSummary, "providerQuotaHistories">;

it("keeps a recent legacy Gemini weekly out of Plans when a probe only reports Neon", () => {
  const live = {
    checkedAt: iso(now),
    windows: [
      {
        id: "model:neon:weekly",
        kind: "weekly",
        label: "Neon",
        usedPercent: 0,
        resetsAt: iso(now + day),
      },
    ],
  } satisfies ServerProviderUsageLimits;
  expect(weeklyPlanOutlook(weeklySummary, PLANS[2], live, now)).toMatchObject({
    status: "stale",
    reason: "unconfirmed",
    observed: now,
  });
});

it.each(PLANS)(
  "uses the $short weekly observation and expires it independently of other probes",
  (plan) => {
    const window = {
      id: plan.liveWeekly,
      kind: "weekly" as const,
      label: "Weekly",
      usedPercent: 8,
      resetsAt: iso(now + day),
    };
    const live = { checkedAt: iso(now), windows: [window] };
    expect(weeklyPlanOutlook(null, plan, live, now)).toMatchObject({
      status: "noPace",
      remaining: 92,
    });
    expect(
      weeklyPlanOutlook(
        null,
        plan,
        { ...live, windows: [{ ...window, reportedAt: iso(now - 3600_000) }] },
        now,
      ),
    ).toMatchObject({ status: "stale", reason: "age" });
    expect(
      weeklyPlanOutlook(null, plan, { ...live, windows: [{ ...window, resetsAt: iso(now) }] }, now),
    ).toMatchObject({ status: "stale", reason: "reset" });
  },
);
