import type { EnvironmentId } from "@t3tools/contracts";
import { makeWindow } from "@t3tools/shared/usageFormat";
import { planQuotaTime, planRunOutTime, type PlanOutlook } from "@t3tools/shared/usagePlanOutlook";
import { useGT } from "gt-react";
import { useState } from "react";
import { useUsage } from "~/state/usage";
import { usePlanReadings, weeklyReadingStatus } from "../../usage/PlanOutlook";

function PlanPhrase({ outlook, now }: { readonly outlook: PlanOutlook; readonly now: number }) {
  const gt = useGT();
  switch (outlook.status) {
    case "leftover":
      return (
        <>
          {gt("~{unused}% unused", { unused: Math.floor(outlook.unused) })}
          <span className="hidden @min-[300px]/plan-strip:inline">
            {" "}
            · {gt("resets {time}", { time: planQuotaTime(outlook.reset, now) })}
          </span>
        </>
      );
    case "runsOut":
      return gt("out ~{time}", { time: planRunOutTime(outlook.runsOutAt, now) });
    case "exhausted":
      return gt("out until {time}", { time: planQuotaTime(outlook.reset, now) });
    case "stale":
      return weeklyReadingStatus(outlook, now, gt);
    case "noPace":
      return gt("resets {time}", { time: planQuotaTime(outlook.reset, now) });
    case "missing":
      return weeklyReadingStatus(outlook, now, gt);
    case "loading":
      return gt("Reading limits…");
  }
}

export function OtisPlanStrip({
  environmentId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const [input] = useState(() => ({ ...makeWindow(1), quotaHistoryOnly: true }));
  const history = useUsage(input, new Set([environmentId]));
  const summary =
    history.environments.find((environment) => environment.environmentId === environmentId)
      ?.summary ?? null;
  const { now, plans } = usePlanReadings(environmentId, summary, true, () =>
    history.refresh({ ...input, refresh: false }),
  );
  return (
    <section
      className="@container/plan-strip mb-1 border-b border-border pb-1"
      aria-label={gt("Plans")}
    >
      <h2 className="px-2.5 text-2xs text-muted-foreground">{gt("Plans")}</h2>
      {plans.map(({ plan, outlook }) => {
        const remaining =
          outlook.status !== "stale" && "remaining" in outlook
            ? Number(outlook.remaining.toFixed(plan.id === "gemini" ? 1 : 0))
            : null;
        const status = weeklyReadingStatus(outlook, now, gt);
        const label =
          remaining !== null && "reset" in outlook
            ? gt("{plan}: {remaining}% of the week left, resets {time}.", {
                plan: plan.short,
                remaining,
                time: planQuotaTime(outlook.reset, now),
              })
            : [plan.short, status].filter(Boolean).join(". ");
        const prediction =
          outlook.status === "leftover"
            ? gt("Prediction: about {unused}% unused at reset.", {
                unused: Math.floor(outlook.unused),
              })
            : outlook.status === "runsOut"
              ? gt("Predicted to run out about {time}.", {
                  time: planRunOutTime(outlook.runsOutAt, now),
                })
              : "";
        return (
          <button
            key={plan.id}
            type="button"
            data-fleet-link=""
            aria-label={`${label} ${prediction}`.trim()}
            onClick={onOpen}
          >
            <span className="w-12 shrink-0 text-xs">{plan.short}</span>
            {remaining !== null && (
              <span className="shrink-0 text-xs tabular-nums">{remaining}% ·</span>
            )}
            <span
              className={
                outlook.status === "leftover"
                  ? "truncate text-xs text-foreground"
                  : "truncate text-xs text-muted-foreground"
              }
            >
              <PlanPhrase outlook={outlook} now={now} />
            </span>
            {outlook.status === "runsOut" && (
              <span className="ml-auto size-1.5 shrink-0 rounded-full bg-warning" />
            )}
            {outlook.status === "exhausted" && (
              <span className="ml-auto size-1.5 shrink-0 rounded-full bg-destructive" />
            )}
          </button>
        );
      })}
    </section>
  );
}
