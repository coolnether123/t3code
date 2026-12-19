import { activeScheduledCodexReset } from "@t3tools/client-runtime/publicResetHistory";
import { useScheduledPublicReset } from "./useScheduledPublicReset";
import { ResetCredits } from "./UsageLimits";
import type { UsageProviderKind } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ServerProviderUsageLimits, UsageSummary } from "@t3tools/contracts";
import { UsageDay } from "@t3tools/contracts";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { isModelCostUnknown } from "@t3tools/shared/usageMerge";
import {
  moveWorkCallout,
  PLANS,
  planForProvider,
  planOutlook,
  planQuotaTime,
  planRunOutTime,
  weeklyPlanOutlook,
  planUsageDays,
  type PlanOutlook as Outlook,
} from "@t3tools/shared/usagePlanOutlook";
import { QUOTA_STALE_MS, quotaDuration } from "@t3tools/shared/usageQuotaForecast";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { environmentPresentations } from "~/state/presentation";
import { useUsage } from "~/state/usage";
import { UsageBar } from "../chat/ThreadDetailsUsage";
import { limitWindows } from "./usageLimitWindows";

type Plan = (typeof PLANS)[number];

export function usePlanReadings(
  environmentId: EnvironmentId | undefined,
  summary: UsageSummary | null,
  onScreen: boolean,
  targetReset?: number,
) {
  const { visible } = useSyncExternalStore(
    subscribeDocumentActivity,
    getDocumentActivity,
    getDocumentActivity,
  );
  const [now, setNow] = useState(Date.now);
  const active = visible && onScreen && environmentId !== undefined;
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const presentation = environmentId ? presentations.get(environmentId) : undefined;
  const providers = presentation?.serverConfig?.providers;
  const hasProviders = Array.isArray(providers) && providers.length > 0;
  const plans = PLANS.map((plan) => {
    const tracked =
      !hasProviders ||
      providers.some(
        (provider) => provider.enabled && planForProvider(provider.driver)?.id === plan.id,
      );
    const live = providers?.find(
      (provider) => provider.enabled && planForProvider(provider.driver)?.id === plan.id,
    )?.usageLimits;
    const saved = presentation?.serverConfig?.weeklyPlanReadings?.find(
      (reading) => reading.plan === plan.id,
    );
    return {
      plan,
      tracked,
      live,
      saved,
      outlook: weeklyPlanOutlook(
        summary,
        plan,
        live,
        now,
        plan.id === "codex" ? targetReset : undefined,
      ),
    };
  });
  const nextReset = Math.min(
    ...plans.flatMap(({ outlook, saved }) =>
      [saved?.reset, "reset" in outlook ? outlook.reset : undefined].filter(
        (time): time is number => time !== undefined && time > now,
      ),
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Update the age of the last observation while visible.
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    tick();
    const clock = window.setInterval(tick, 60_000);
    return () => window.clearInterval(clock);
  }, [active]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Expire the displayed balance at its provider's reset time.
  useEffect(() => {
    if (!active || !Number.isFinite(nextReset)) return;
    const timer = window.setTimeout(
      () => {
        setNow(Date.now());
      },
      Math.max(0, nextReset - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [active, nextReset]);
  return { active, now, plans };
}

function weeklyReadingStatus(outlook: Outlook, now: number, gt: ReturnType<typeof useGT>) {
  if (outlook.status === "missing") return gt`Weekly limit not reported`;
  if (outlook.status === "stale") {
    const age = quotaDuration(now - outlook.observed);
    if (outlook.reason === "unconfirmed")
      return gt`Weekly limit not reported · last saved ${{ age }} ago`;
    return outlook.reset <= now
      ? gt`Weekly reset passed · last read ${{ age }} ago`
      : gt`Weekly reading is stale · last read ${{ age }} ago`;
  }
  return null;
}

function Possibility({
  plan,
  outlook,
  now,
  hasCredits,
}: {
  readonly plan: Plan;
  readonly outlook: Outlook;
  readonly now: number;
  readonly hasCredits: boolean;
}) {
  const gt = useGT();
  const time = (value: number) => planQuotaTime(value, now);
  switch (outlook.status) {
    case "loading":
      return <p>{gt`Reading limits…`}</p>;
    case "missing":
      return (
        <>
          <p>{gt`No readings for the ${{ plan: plan.short }} weekly limit yet.`}</p>
          <p className="text-xs text-muted-foreground">
            {plan.id === "claude"
              ? gt`T3 reads Claude limits through the Claude CLI. If the CLI is signed out, run claude auth login in a terminal.`
              : plan.id === "codex"
                ? gt`Codex readings come from the Codex Limits tracker running on this computer.`
                : gt`Antigravity has not reported an account-wide weekly limit.`}
          </p>
        </>
      );
    case "stale":
      return <p className="text-muted-foreground">{weeklyReadingStatus(outlook, now, gt)}</p>;
    case "noPace":
      return <p>{gt`Not enough use since ${{ time: time(outlook.firstObserved) }} to predict.`}</p>;
    case "exhausted":
      return (
        <>
          <p className="text-error-foreground">{gt`Out until ${{ time: time(outlook.reset) }}.`}</p>
          {hasCredits && <p>{gt`A banked reset would restart the week now.`}</p>}
        </>
      );
    case "runsOut":
    case "leftover":
      return (
        <>
          <p>{gt`Buys about ${{ hours: Math.round(outlook.hoursLeft) }} hours of work.`}</p>
          {outlook.status === "runsOut" ? (
            <>
              <p className="text-warning-foreground">
                {gt`Runs out about ${{ time: planRunOutTime(outlook.runsOutAt, now) }}, ${{ gap: quotaDuration(outlook.gap) }} before reset.`}
              </p>
              <p>
                {gt`To last: about ${{ rate: Math.round(outlook.paceToLast) }}% a day, about ${{ percent: Math.round(outlook.multiple * 100) }}% of today’s pace.`}
              </p>
            </>
          ) : (
            <>
              <p>{gt`About ${{ unused: Math.floor(outlook.unused) }}% will be unused at reset.`}</p>
              <p>
                {outlook.multiple >= 1.2
                  ? gt`Room for about ${{ multiple: outlook.multiple.toFixed(1) }}× today’s work.`
                  : gt`On track to use it all.`}
              </p>
            </>
          )}
          <p className="mt-2 text-xs text-muted-foreground">
            {outlook.sinceReset === null
              ? gt`Prediction at the last 24 hours’ pace (${{ pace: Math.round(outlook.perDay) }}% a day).`
              : gt`Prediction at the pace since the reset ${{ time: time(outlook.sinceReset) }} (${{ pace: Math.round(outlook.perDay) }}% a day).`}
          </p>
        </>
      );
  }
}

function UsageSinceYesterday({
  environmentId,
  now,
  plans,
}: {
  environmentId: EnvironmentId;
  now: number;
  plans: readonly Plan[];
}) {
  const gt = useGT();
  const { sinceDay, untilDay, timeZone } = planUsageDays(now);
  const input = {
    sinceDay: UsageDay.make(sinceDay),
    untilDay: UsageDay.make(untilDay),
    timeZone,
    resolution: "day" as const,
  };
  const usage = useUsage(input, new Set([environmentId]));
  const models = usage.merged.models.filter(
    (model) =>
      plans.some((plan) => planForProvider(model.provider)?.id === plan.id) &&
      !isModelCostUnknown(model),
  );
  const total = models.reduce((sum, model) => sum + model.costUsd, 0);
  const currency = new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });
  return (
    <div className="mt-3 space-y-1 border-t pt-2 text-xs">
      <h4 className="font-medium">{gt`Used since yesterday`}</h4>
      {models.length > 0 && (
        <p>
          {models
            .map(
              (model) =>
                `${model.model} ${currency.format(model.costUsd) + (total > 0 ? " (" + Math.round((100 * model.costUsd) / total) + "%)" : "")}`,
            )
            .join(" · ")}
        </p>
      )}
      {models.length === 0 && (
        <p className="text-muted-foreground">
          {usage.isPending ? gt`Reading usage…` : gt`No priced usage available.`}
        </p>
      )}
    </div>
  );
}

function PlanCard({
  plan,
  outlook,
  summary,
  live,
  now,
  environmentId,
  onRedeemed,
  scheduled,
}: {
  readonly onRedeemed?: (() => void) | undefined;
  readonly scheduled: boolean;
  readonly plan: Plan;
  readonly outlook: Outlook;
  readonly summary: UsageSummary | null;
  readonly live: ServerProviderUsageLimits | undefined;
  readonly now: number;
  readonly environmentId: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const redeem =
    plan.id === "codex"
      ? summary?.quotaSubscriptions?.find((s) => s.driver === "codex" && s.resetCredit)?.resetCredit
      : undefined;
  const credits = plan.id === "codex" ? live?.resetCredits : undefined;
  const hasCredits = !!credits?.availableCount;
  const otherWindows = limitWindows(summary, m).flatMap((window) => {
    if (window.key === plan.weekly || planForProvider(window.provider)?.id !== plan.id) return [];
    const latest = window.samples.at(-1);
    return latest && now - Date.parse(latest.observedAt) <= 2 * window.windowMs
      ? [
          {
            id: window.key,
            label: window.label,
            reading: planOutlook(window.samples, now, plan.id),
          },
        ]
      : [];
  });
  const codexSession =
    plan.id === "codex"
      ? live?.windows.find(
          (window) =>
            (window.id === "primary" || window.kind === "session") &&
            now - Date.parse(window.reportedAt ?? live.checkedAt) <= QUOTA_STALE_MS &&
            (!window.resetsAt || Date.parse(window.resetsAt) > now),
        )
      : undefined;
  const remaining = outlook.status !== "stale" && "remaining" in outlook ? outlook.remaining : null;
  const used = remaining === null ? null : 100 - remaining;
  const predicted =
    outlook.status === "leftover"
      ? outlook.remaining - outlook.unused
      : outlook.status === "runsOut"
        ? outlook.remaining
        : 0;
  return (
    <article className="min-w-0 space-y-1 rounded-lg border border-border bg-card px-3 py-2 text-sm">
      <h3 className="font-medium">
        {plan.short}
        <span className="font-normal text-muted-foreground"> · {plan.plan}</span>
        {scheduled && <span className="ms-2 text-xs text-info-foreground">{gt`Thibault`}</span>}
      </h3>
      {remaining !== null && "reset" in outlook && (
        <>
          <p className="inline">
            <span className="text-xl font-semibold tabular-nums">
              {gt`${{ percent: plan.id === "gemini" ? Number(remaining.toFixed(1)) : Math.round(remaining) }}% left`}
            </span>{" "}
            <span className="text-xs text-muted-foreground">{gt`of the week`}</span>
          </p>
          <p className="ms-2 inline text-xs text-muted-foreground">
            {outlook.reset > now
              ? gt`Resets ${{ time: planQuotaTime(outlook.reset, now) }} · in ${{ countdown: quotaDuration(outlook.reset - now) }}`
              : gt`Reset was due ${{ time: planQuotaTime(outlook.reset, now) }}`}
          </p>
        </>
      )}
      {used !== null && (
        <UsageBar
          fill={used}
          predicted={predicted}
          tick={used}
          className="block h-1.5"
          tone={outlook.status === "runsOut" ? "warning" : null}
        />
      )}
      {remaining === null && (
        <Possibility plan={plan} outlook={outlook} now={now} hasCredits={hasCredits} />
      )}
      {codexSession && (
        <p className="text-xs tabular-nums">
          {gt`${{ label: codexSession.label }}: ${{ remaining: Math.round(remainingPercent(codexSession)) }}% left`}
          {codexSession.resetsAt &&
            " · " +
              gt`Resets in ${{ duration: quotaDuration(Date.parse(codexSession.resetsAt) - now) }}`}
        </p>
      )}
      {redeem && environmentId && onRedeemed && (
        <ResetCredits environmentId={environmentId} {...redeem} now={now} onRedeemed={onRedeemed} />
      )}
      <details className="text-xs">
        <summary className="cursor-pointer py-1 text-muted-foreground">{gt`Details`}</summary>
        {remaining !== null && (
          <Possibility plan={plan} outlook={outlook} now={now} hasCredits={hasCredits} />
        )}
        {otherWindows.length > 0 && (
          <div className="mt-3 space-y-1 border-t pt-2 text-xs">
            <h4 className="font-medium">{gt`Other limits`}</h4>
            {otherWindows.map(
              ({ id, label, reading }) =>
                reading.status !== "stale" &&
                "remaining" in reading && (
                  <p key={id} className="tabular-nums">
                    {gt`${{ label }}: ${{ remaining: Math.round(reading.remaining) }}% left`} ·{" "}
                    {reading.status === "leftover"
                      ? gt`about ${{ unused: Math.floor(reading.unused) }}% unused`
                      : gt`resets ${{ time: planQuotaTime(reading.reset, now) }}`}
                  </p>
                ),
            )}
          </div>
        )}
        {credits && hasCredits && (
          <div className="mt-3 space-y-1 border-t pt-2 text-xs">
            <h4 className="font-medium">{gt`Banked resets`}</h4>
            <p className="tabular-nums">
              {credits.availableCount}
              {credits.nextExpiresAt &&
                ` · ${gt`first expires ${{ time: planQuotaTime(Date.parse(credits.nextExpiresAt), now) }}`}`}
            </p>
          </div>
        )}
      </details>
    </article>
  );
}

export function PlanOutlook({
  hiddenProviders,
  controls,
  onRedeemed,
  summary,
  environmentId,
}: {
  readonly summary: UsageSummary | null;
  readonly environmentId: EnvironmentId | undefined;
  readonly hiddenProviders?: ReadonlySet<UsageProviderKind>;
  readonly controls?: ReactNode;
  readonly onRedeemed?: () => void;
}) {
  const scheduledReset = useScheduledPublicReset();
  const [showCosts, setShowCosts] = useState(false);
  const gt = useGT();
  const panel = useRef<HTMLElement>(null);
  const [onScreen, setOnScreen] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to intersection events to keep expensive queries offscreen.
  useEffect(() => {
    if (!panel.current) return;
    const observer = new IntersectionObserver(([entry]) =>
      setOnScreen(entry?.isIntersecting ?? false),
    );
    observer.observe(panel.current);
    return () => observer.disconnect();
  }, []);
  const { active, now, plans } = usePlanReadings(
    environmentId,
    summary,
    onScreen,
    scheduledReset ? Date.parse(scheduledReset.scheduledFor) : undefined,
  );
  const scheduled = activeScheduledCodexReset(scheduledReset, undefined, now);
  const visiblePlans = plans.filter(
    ({ tracked, plan }) =>
      tracked &&
      (plan.id === "gemini"
        ? !(hiddenProviders?.has("gemini") && hiddenProviders.has("antigravity"))
        : !hiddenProviders?.has(plan.id)),
  );
  if (visiblePlans.length === 0) return controls ?? null;
  const callout = moveWorkCallout(visiblePlans);
  return (
    <section
      id="plans"
      ref={panel}
      className="@container/plans scroll-mt-3 space-y-1.5"
      aria-labelledby="plans-title"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="plans-title" className="text-sm font-medium">
          {gt`Plans`}
        </h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="min-h-9 text-xs text-muted-foreground hover:underline"
            aria-expanded={showCosts}
            onClick={() => setShowCosts(!showCosts)}
          >{gt`Used since yesterday`}</button>
          {controls}
        </div>
      </header>
      {showCosts && active && environmentId && (
        <UsageSinceYesterday
          environmentId={environmentId}
          now={now}
          plans={visiblePlans.map((p) => p.plan)}
        />
      )}
      {callout && (
        <p className="rounded-lg border border-border px-3 py-2 text-sm">
          {gt`${{ plan: callout.short.plan.short }} runs out about ${{ time: planRunOutTime(callout.short.outlook.runsOutAt, now) }}, ${{ gap: quotaDuration(callout.short.outlook.gap) }} before its reset.`}{" "}
          {callout.spare
            ? gt`${{ to: callout.spare.plan.short }} will leave about ${{ unused: Math.floor(callout.spare.outlook.unused) }}% unused when it resets ${{ time: planQuotaTime(callout.spare.outlook.reset, now) }}. Move ${{ from: callout.short.plan.short }} work to ${{ to: callout.spare.plan.short }} until then.`
            : gt`No plan has spare room this week.`}
        </p>
      )}
      <div className="grid gap-3 @min-[620px]/plans:[grid-template-columns:repeat(auto-fit,minmax(18rem,1fr))]">
        {visiblePlans.map(({ plan, outlook, live }) => (
          <PlanCard
            key={plan.id}
            plan={plan}
            outlook={outlook}
            summary={summary}
            live={live}
            now={now}
            environmentId={environmentId}
            onRedeemed={onRedeemed}
            scheduled={
              plan.id === "codex" &&
              !!scheduled &&
              "reset" in outlook &&
              outlook.reset === scheduled.ms
            }
          />
        ))}
      </div>
    </section>
  );
}
