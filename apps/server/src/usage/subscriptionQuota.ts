import * as DateTime from "effect/DateTime";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ServerProvider,
  type UsageLimitSourceSnapshots,
  type UsageReportQuota,
  type UsageQuotaSubscription,
  type UsageSubscriptionWindow,
} from "@t3tools/contracts";
import { collectUsageLimitsForDriver } from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

import { usageAccountForEnvironment } from "./usageAggregation.ts";

const HOUR = 3_600_000;
const FRESH_MS = 15 * 60_000;
const central = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  weekday: "long",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
const durationHours = { session: 5, weekly: 168, monthly: 720, other: undefined };

type Sample = { observedAt: string; remainingPercent: number; resetsAt?: string };
type WindowIdentity = Pick<
  UsageSubscriptionWindow,
  "provider" | "subscriptionId" | "account" | "machine" | "windowId" | "label" | "kind"
>;

function projectWindow(
  identity: WindowIdentity,
  samples: readonly Sample[],
  now: number,
  duration = durationHours[identity.kind],
  checkedAt?: string,
): UsageSubscriptionWindow {
  let latest: Sample | undefined;
  for (const sample of samples) {
    const observed = Date.parse(sample.observedAt);
    if (
      Number.isFinite(observed) &&
      observed <= now &&
      sample.remainingPercent >= 0 &&
      sample.remainingPercent <= 100 &&
      (!latest || observed >= Date.parse(latest.observedAt))
    ) {
      latest = sample;
    }
  }
  const readAt = latest?.observedAt ?? null;
  const resetAt = latest?.resetsAt ?? null;
  const resetMs = resetAt === null ? NaN : Date.parse(resetAt);
  const resetCentral = Number.isFinite(resetMs) ? central.format(resetMs) : null;
  const readMs = readAt === null ? NaN : Date.parse(readAt);
  const checkedMs = Date.parse(checkedAt ?? "");
  const omitted = checkedMs > readMs && checkedMs <= now;
  const stale = latest !== undefined && (omitted || now - readMs > FRESH_MS || resetMs <= now);
  let firstInCycle: Sample | undefined;
  let previousCycle: Sample | undefined;
  if (latest !== undefined && Number.isFinite(resetMs)) {
    for (const sample of samples) {
      const at = Date.parse(sample.observedAt);
      const sampleReset = Date.parse(sample.resetsAt ?? "");
      if (at > readMs || !Number.isFinite(at)) continue;
      if (sampleReset === resetMs && (!firstInCycle || at < Date.parse(firstInCycle.observedAt))) {
        firstInCycle = sample;
      } else if (
        sampleReset <= resetMs - 5 * 60_000 &&
        (!previousCycle || at > Date.parse(previousCycle.observedAt))
      ) {
        previousCycle = sample;
      }
    }
  }
  const refillAt =
    firstInCycle !== undefined &&
    previousCycle !== undefined &&
    firstInCycle.remainingPercent > previousCycle.remainingPercent
      ? firstInCycle.observedAt
      : null;
  const refillClearsResetAt =
    refillAt === null || previousCycle?.resetsAt === undefined
      ? null
      : DateTime.formatIso(
          DateTime.makeUnsafe(Math.max(Date.parse(refillAt), Date.parse(previousCycle.resetsAt))),
        );
  const row = { ...identity, readAt, resetAt, resetCentral, refillAt, refillClearsResetAt };
  if (stale)
    return {
      ...row,
      status: "stale",
      percentLeft: null,
      pace: null,
      message: `stale since ${central.format(Math.min(readMs + FRESH_MS, omitted ? checkedMs : Infinity, Number.isFinite(resetMs) ? resetMs : Infinity))}`,
    };
  if (!latest)
    return { ...row, status: "unavailable", percentLeft: null, pace: null, message: "unavailable" };

  const hoursToReset = (resetMs - now) / HOUR;
  const percentLeft = latest.remainingPercent;
  if (!(hoursToReset > 0))
    return { ...row, status: "current", percentLeft, pace: null, message: null };
  const old = samples.reduce<Sample | undefined>((earliest, sample) => {
    const at = Date.parse(sample.observedAt);
    return sample.resetsAt !== undefined &&
      Date.parse(sample.resetsAt) === resetMs &&
      at >= readMs - 24 * HOUR &&
      at <= readMs - 5 * 60_000 &&
      (!earliest || at < Date.parse(earliest.observedAt))
      ? sample
      : earliest;
  }, undefined);
  const percentLeftPerHour = percentLeft / hoursToReset;
  const targetLeft = duration === undefined ? null : Math.min(100, (100 * hoursToReset) / duration);
  const distance = targetLeft === null ? null : percentLeft - targetLeft;
  const observedBurn =
    old === undefined
      ? null
      : Math.max(
          0,
          (old.remainingPercent - percentLeft) / ((readMs - Date.parse(old.observedAt)) / HOUR),
        );
  return {
    ...row,
    status: "current",
    percentLeft,
    message: null,
    pace: {
      hoursToReset,
      percentLeftPerHour,
      observedBurnPercentPerHour: observedBurn,
      runsOutBeforeReset: observedBurn === null ? null : observedBurn > percentLeftPerHour,
      verdict:
        distance === null
          ? "unknown"
          : distance > 1
            ? "ahead"
            : distance < -1
              ? "behind"
              : "on pace",
      pointsFromPace: distance,
    },
  };
}

export function subscriptionQuotaProjection(
  report: Pick<
    UsageReportQuota,
    "accounts" | "providerQuotaHistories" | "quotaHistory" | "antigravityQuota"
  >,
  providers: readonly ServerProvider[],
  localAccount: string,
  machine: string,
  now: number,
  sources: UsageLimitSourceSnapshots = [],
) {
  const accounts = report.accounts ?? [usageAccountForEnvironment({})];
  const quotaSubscriptions: UsageQuotaSubscription[] = [];
  const primarySubscriptions = new Map<string, string>();
  const histories = new Map<
    string,
    { identity: WindowIdentity; samples: Sample[]; duration?: number; checkedAt?: string }
  >();
  const add = (
    identity: WindowIdentity,
    samples: readonly Sample[],
    duration?: number,
    checkedAt?: string,
  ) => {
    if (!accounts.includes(identity.account)) return;
    const key = JSON.stringify([
      identity.account,
      identity.machine,
      identity.provider,
      identity.windowId,
      identity.subscriptionId,
    ]);
    const existing = histories.get(key);
    if (existing) {
      existing.samples.push(...samples);
      if (existing.duration === undefined && duration !== undefined) existing.duration = duration;
      if (
        checkedAt !== undefined &&
        (existing.checkedAt === undefined || checkedAt > existing.checkedAt)
      ) {
        existing.checkedAt = checkedAt;
      }
      return;
    }
    histories.set(key, {
      identity,
      samples: [...samples],
      ...(duration === undefined ? {} : { duration }),
      ...(checkedAt === undefined ? {} : { checkedAt }),
    });
  };
  const codexId = "weekly";
  const codexSamples = Map.groupBy(report.quotaHistory.samples, (sample) =>
    JSON.stringify([sample.account ?? localAccount, sample.machine ?? machine]),
  );
  for (const samples of codexSamples.values()) {
    const first = samples[0];
    if (first === undefined) continue;
    add(
      {
        provider: "codex",
        account: first.account ?? localAccount,
        machine: first.machine ?? machine,
        windowId: codexId,
        label: "Weekly",
        kind: "weekly",
      },
      samples,
    );
  }
  for (const account of accounts) {
    if ([...histories.values()].some(({ identity }) => identity.account === account)) continue;
    add(
      {
        provider: "codex",
        account,
        machine: account === localAccount ? machine : "unknown",
        windowId: codexId,
        label: "Weekly",
        kind: "weekly",
      },
      [],
    );
  }
  for (const history of [
    ...(report.providerQuotaHistories ?? []),
    ...(report.antigravityQuota ?? []),
  ]) {
    const provider =
      history.provider === "antigravity" && /gemini/i.test(history.windowId)
        ? "gemini"
        : history.provider;
    add(
      {
        provider,
        account: history.account ?? localAccount,
        machine: history.machine ?? machine,
        windowId: history.windowId,
        label: history.label,
        kind: history.kind,
      },
      history.samples,
      history.windowDurationMins === undefined ? undefined : history.windowDurationMins / 60,
      history.message === null ? history.checkedAt : undefined,
    );
  }
  const drivers = new Set([
    ...providers.map(({ driver }) => driver),
    ...sources.flatMap(({ accounts }) => accounts.map(({ driver }) => driver)),
  ]);
  if (accounts.includes(localAccount)) {
    for (const driver of drivers) {
      const report = collectUsageLimitsForDriver(driver, providers, sources, now);
      if (report === null) continue;
      const defaultId = defaultInstanceIdForDriver(driver);
      const primary =
        report.accounts.find(
          ({ instanceIds, limits }) =>
            instanceIds?.includes(defaultId) && !limits.unavailable && limits.windows.length > 0,
        ) ??
        report.accounts.find(({ limits }) => !limits.unavailable && limits.windows.length > 0) ??
        report.accounts[0];
      for (const account of report.accounts) {
        const { limits, resetCreditInput } = account;
        const id = JSON.stringify([driver, account.id]);
        const readMs = Date.parse(limits.checkedAt);
        const fresh = readMs <= now && now - readMs <= FRESH_MS && !limits.unavailable;
        const message =
          readMs < now - FRESH_MS
            ? `stale since ${central.format(readMs + FRESH_MS)}`
            : limitsNotice(limits);
        const subscription: UsageQuotaSubscription = {
          id,
          driver,
          label: account.displayName?.trim() || (account.instanceId ? driver : account.label),
          account: localAccount,
          machine,
          instanceIds: account.instanceIds ?? [],
          readAt: limits.checkedAt,
          ...(message === null ? {} : { message }),
          ...(limits.externalUsage ? { manageUrl: limits.externalUsage.url } : {}),
          ...(fresh && resetCreditInput && limits.resetCredits
            ? { resetCredit: { input: resetCreditInput, credits: limits.resetCredits } }
            : {}),
        };
        quotaSubscriptions.push(subscription);
        if (account === primary) {
          primarySubscriptions.set(driver, id);
          if (driver === "antigravity" && !drivers.has(ProviderDriverKind.make("gemini"))) {
            primarySubscriptions.set("gemini", id);
          }
        }
        for (const window of limits.windows) {
          const provider =
            driver === "antigravity" && /gemini/i.test(window.id) ? "gemini" : driver;
          const windowId =
            provider === "codex" &&
            window.kind === "weekly" &&
            (window.id === "primary" || window.id === "secondary")
              ? codexId
              : window.id;
          add(
            {
              provider,
              ...(account === primary && primarySubscriptions.get(provider) === id
                ? {}
                : { subscriptionId: id }),
              account: localAccount,
              machine,
              windowId,
              label: window.label,
              kind: window.kind,
            },
            limits.unavailable
              ? []
              : [
                  {
                    observedAt: window.reportedAt ?? limits.checkedAt,
                    remainingPercent: 100 - window.usedPercent,
                    ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
                  },
                ],
            window.windowDurationMins === undefined ? undefined : window.windowDurationMins / 60,
            limits.checkedAt,
          );
        }
      }
    }
  }
  if (accounts.includes(localAccount)) {
    for (const source of sources) {
      if (source.kind !== "http") continue;
      for (const account of source.quotaAccounts ?? []) {
        const driver =
          providers.find(({ instanceId }) => instanceId === account.providerInstanceId)?.driver ??
          "http";
        const id = JSON.stringify(["http", source.id, account.id]);
        quotaSubscriptions.push({
          id,
          driver,
          label: `${source.label} · ${account.label}`,
          source: "http",
          account: localAccount,
          machine,
          instanceIds: account.providerInstanceId ? [account.providerInstanceId] : [],
          readAt: source.checkedAt,
          ...(source.error === undefined ? {} : { message: source.error }),
        });
        for (const window of account.windows) {
          add(
            {
              provider: driver,
              subscriptionId: id,
              account: localAccount,
              machine,
              windowId: window.id,
              label: window.label,
              kind: window.kind,
            },
            source.error
              ? []
              : [
                  {
                    observedAt: window.reportedAt ?? source.checkedAt,
                    remainingPercent: 100 - window.usedPercent,
                    ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
                  },
                ],
            undefined,
            source.checkedAt,
          );
        }
      }
    }
  }
  for (const account of accounts) {
    for (const provider of ["claude", "codex", "gemini"] as const) {
      if (
        ![...histories.values()].some(
          ({ identity }) =>
            identity.provider === provider &&
            identity.account === account &&
            identity.kind === "weekly",
        )
      ) {
        add(
          {
            account,
            machine: account === localAccount ? machine : "unknown",
            provider,
            windowId: "weekly",
            label: "Weekly",
            kind: "weekly",
          },
          [],
        );
      }
    }
  }
  const quotaWindows = [...histories.values()].map(({ identity, samples, duration, checkedAt }) => {
    const subscriptionId =
      identity.subscriptionId ??
      (identity.account === localAccount && identity.machine === machine
        ? primarySubscriptions.get(identity.provider)
        : undefined);
    return projectWindow(
      subscriptionId === undefined ? identity : { ...identity, subscriptionId },
      samples,
      now,
      duration,
      checkedAt,
    );
  });
  return { quotaWindows, quotaSubscriptions };
}
