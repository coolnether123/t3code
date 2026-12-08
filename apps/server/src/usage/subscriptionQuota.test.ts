import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import type { UsageReportQuota } from "@t3tools/contracts";

import { decodeClaudeQuotaHistory, claudeQuotaHistories } from "./claudeQuotaHistory.ts";
import { subscriptionQuotaWindows } from "./subscriptionQuota.ts";

const now = Date.parse("2026-12-07T20:00:00Z");
const observedAt = now - 5 * 60_000;
const reset = Date.parse("2026-12-10T08:00:00Z");
const history = claudeQuotaHistories(
  decodeClaudeQuotaHistory({
    version: 1,
    windows: {
      seven_day: { label: "Weekly", kind: "weekly", samples: [[observedAt, 88, reset]] },
    },
  }),
)[0]!;

function quota(
  histories: UsageReportQuota["providerQuotaHistories"],
  accounts?: readonly string[],
) {
  return {
    ...(accounts === undefined ? {} : { accounts }),
    providerQuotaHistories: histories,
    quotaHistory: { status: "missing", source: "", samples: [], message: null },
  } satisfies Pick<UsageReportQuota, "accounts" | "providerQuotaHistories" | "quotaHistory">;
}

describe("subscription quota", () => {
  it("uses saved Claude percent left with a Central reset and defaults to Jared", () => {
    const rows = subscriptionQuotaWindows(
      quota([
        { ...history, account: "jared", machine: "pc" },
        { ...history, account: "christine", machine: "elora" },
      ]),
      [],
      "jared",
      "pc",
      now,
    );
    expect(rows.map(({ provider }) => provider)).toEqual(["codex", "claude", "gemini"]);
    expect(rows.every(({ account }) => account === "jared")).toBe(true);
    expect(rows.find(({ provider }) => provider === "claude")).toMatchObject({
      percentLeft: 88,
      resetAt: "2026-12-10T08:00:00.000Z",
      resetCentral: expect.stringContaining("Thursday"),
      readAt: "2026-12-07T19:55:00.000Z",
      status: "current",
      pace: { hoursToReset: 60, percentLeftPerHour: 88 / 60, verdict: "ahead" },
    });
  });

  it("expires the old balance at reset and compares burn only inside the new cycle", () => {
    const report = quota([{ ...history, account: "jared" }]);
    const old = subscriptionQuotaWindows(report, [], "jared", "pc", reset).find(
      ({ provider }) => provider === "claude",
    );
    expect(old).toMatchObject({
      status: "stale",
      percentLeft: null,
      message: expect.stringContaining("stale since"),
    });
    const next = {
      observedAt: DateTime.formatIso(DateTime.makeUnsafe(reset + 60_000)),
      remainingPercent: 99,
      resetsAt: DateTime.formatIso(DateTime.makeUnsafe(reset + 7 * 24 * 3_600_000)),
    };
    const newReport = quota([
      { ...history, account: "jared", samples: [...history.samples, next] },
    ]);
    const row = subscriptionQuotaWindows(newReport, [], "jared", "pc", reset + 60_000).find(
      ({ provider }) => provider === "claude",
    );
    expect(row).toMatchObject({
      status: "current",
      percentLeft: 99,
      pace: { observedBurnPercentPerHour: null, runsOutBeforeReset: null },
    });
  });
});
