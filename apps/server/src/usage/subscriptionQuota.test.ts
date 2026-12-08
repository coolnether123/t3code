import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type UsageReportQuota,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";

import { decodeClaudeQuotaHistory, claudeQuotaHistories } from "./claudeQuotaHistory.ts";
import { subscriptionQuotaProjection } from "./subscriptionQuota.ts";

const now = Date.parse("2026-12-07T20:00:00Z");
const observedAt = now - 5 * 60_000;
const reset = Date.parse("2026-12-10T08:00:00Z");
const checkedAt = "2026-12-07T19:55:00.000Z";
const resetsAt = "2026-12-10T08:00:00.000Z";

function cursor(id: string, email: string, usedPercent: number): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("cursor"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent, resetsAt }],
    },
  };
}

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
    const { quotaWindows: rows } = subscriptionQuotaProjection(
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

  it("projects other providers per login and takes reset actions from the matching hub", () => {
    const work = cursor("cursor", "work@example.com", 12);
    const duplicate = { ...work, instanceId: ProviderInstanceId.make("cursor-work") };
    const personal = cursor("cursor-personal", "personal@example.com", 47);
    const sourceId = UsageLimitSourceId.make("hub");
    const sources: UsageLimitSourceSnapshots = [
      {
        id: sourceId,
        kind: "cliproxy",
        label: "Hub",
        checkedAt,
        accounts: [
          {
            id: "work",
            driver: work.driver,
            email: "work@example.com",
            usageLimits: {
              checkedAt,
              windows: work.usageLimits?.windows ?? [],
              resetCredits: { availableCount: 1, nextCreditId: "weekly-credit" },
            },
          },
        ],
      },
    ];
    const providers = [work, duplicate, personal];
    const result = subscriptionQuotaProjection(quota([]), providers, "jared", "pc", now, sources);
    const subscriptions = result.quotaSubscriptions;
    expect(subscriptions).toHaveLength(2);
    const selected = subscriptions.find(({ instanceIds }) => instanceIds.includes(work.instanceId));
    expect(selected).toMatchObject({
      readAt: checkedAt,
      account: "jared",
      machine: "pc",
      instanceIds: [work.instanceId, duplicate.instanceId],
      resetCredit: {
        input: { sourceId, accountId: "work", creditId: "weekly-credit" },
        credits: { availableCount: 1 },
      },
    });
    const rows = result.quotaWindows.filter(({ provider }) => provider === "cursor");
    expect(rows).toMatchObject([
      {
        subscriptionId: selected?.id,
        percentLeft: 88,
        resetAt: resetsAt,
        pace: { verdict: "ahead" },
      },
      { percentLeft: 53, resetAt: resetsAt, pace: { verdict: "ahead" } },
    ]);
    expect(rows[0]).not.toHaveProperty("usedPercent");
    expect(rows[0]?.subscriptionId).not.toBe(rows[1]?.subscriptionId);

    const expired = subscriptionQuotaProjection(
      quota([]),
      providers,
      "jared",
      "pc",
      now + 16 * 60_000,
      sources,
    );
    expect(expired.quotaWindows.filter(({ provider }) => provider === "cursor")).toMatchObject([
      {
        status: "stale",
        percentLeft: null,
        pace: null,
        message: expect.stringContaining("stale since"),
      },
      {
        status: "stale",
        percentLeft: null,
        pace: null,
        message: expect.stringContaining("stale since"),
      },
    ]);
    expect(expired.quotaSubscriptions.every(({ resetCredit }) => resetCredit === undefined)).toBe(
      true,
    );
    const excluded = subscriptionQuotaProjection(
      quota([]),
      providers,
      "christine",
      "pc",
      now,
      sources,
    );
    expect(excluded.quotaSubscriptions).toEqual([]);
    expect(excluded.quotaWindows.map(({ account }) => account)).toEqual([
      "jared",
      "jared",
      "jared",
    ]);
  });

  it("uses the HTTP source read for the saved window timestamp", () => {
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("http-quota"),
        kind: "http",
        label: "Quota source",
        checkedAt,
        accounts: [],
        quotaAccounts: [
          {
            id: "shared",
            label: "Shared",
            windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 27, resetsAt }],
          },
        ],
      },
    ];

    const { quotaWindows } = subscriptionQuotaProjection(
      quota([]),
      [],
      "jared",
      "pc",
      now,
      sources,
    );
    expect(quotaWindows.find(({ provider }) => provider === "http")).toMatchObject({
      account: "jared",
      machine: "pc",
      readAt: checkedAt,
      percentLeft: 73,
      resetAt: resetsAt,
      status: "current",
    });
  });

  it("expires the old balance at reset and compares burn only inside the new cycle", () => {
    const report = quota([{ ...history, account: "jared" }]);
    const old = subscriptionQuotaProjection(report, [], "jared", "pc", reset).quotaWindows.find(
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
    const row = subscriptionQuotaProjection(
      newReport,
      [],
      "jared",
      "pc",
      reset + 60_000,
    ).quotaWindows.find(({ provider }) => provider === "claude");
    expect(row).toMatchObject({
      status: "current",
      percentLeft: 99,
      pace: { observedBurnPercentPerHour: null, runsOutBeforeReset: null },
    });
  });
});
