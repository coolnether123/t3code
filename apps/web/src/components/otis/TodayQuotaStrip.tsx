import { activeScheduledCodexReset } from "@t3tools/client-runtime/publicResetHistory";
import type { EnvironmentId } from "@t3tools/contracts";
import { planQuotaTime, planRunOutTime } from "@t3tools/shared/usagePlanOutlook";
import { QUOTA_STALE_MS, quotaDuration } from "@t3tools/shared/usageQuotaForecast";
import { useGT } from "gt-react";
import { useState } from "react";
import { cn } from "../../lib/utils";
import { UsageBar } from "../chat/ThreadDetailsUsage";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { usePlanReadings } from "../usage/PlanOutlook";
import { useScheduledPublicReset } from "../usage/useScheduledPublicReset";
import { formatLimitCountdown } from "../usage/WeeklyLimits";

const shortTime = new Intl.DateTimeFormat(undefined, {
  timeZone: "America/Chicago",
  weekday: "short",
  hour: "numeric",
});

const shortDay = new Intl.DateTimeFormat(undefined, {
  timeZone: "America/Chicago",
  weekday: "short",
});

export function TodayQuotaStrip({
  environmentId,
  onOpenUsage,
  className,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly onOpenUsage?: (() => void) | undefined;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const { now, plans } = usePlanReadings(environmentId ?? undefined, null, true);
  const scheduledReset = useScheduledPublicReset();
  const [hoveredPlanId, setHoveredPlanId] = useState<string | null>(null);
  if (environmentId === null) return null;
  const trackedPlans = plans.filter((entry) => entry.tracked);
  if (trackedPlans.length === 0) return null;

  return (
    <div
      role="group"
      aria-label={gt`Weekly quota`}
      className={cn("flex items-center gap-1.5 overflow-x-auto", className)}
    >
      {trackedPlans.map(({ plan, live, saved, outlook }) => {
        const latest = "observed" in outlook ? outlook : undefined;
        // Older Antigravity histories sometimes labeled a model balance as account-wide.
        const modelOnly =
          plan.id === "gemini" && live && !live.unavailable && live.windows.length > 0 && !latest;
        const reading =
          !modelOnly && saved && (!latest || saved.observed >= latest.observed) ? saved : latest;
        const old = reading !== undefined && now - reading.observed > QUOTA_STALE_MS;
        const expired = reading !== undefined && reading.reset <= now;
        const remaining =
          reading !== undefined
            ? Number(reading.remaining.toFixed(plan.id === "gemini" ? 1 : 0))
            : null;
        const thibaultReset =
          plan.id === "codex"
            ? activeScheduledCodexReset(scheduledReset, reading?.reset, now)
            : null;
        const thibaultTime = thibaultReset
          ? shortTime.format(thibaultReset.ms).replace(",", "")
          : undefined;
        const forecast =
          reading !== undefined &&
          saved?.reset === reading.reset &&
          saved.remaining === reading.remaining
            ? saved
            : undefined;
        const runsOut =
          !expired &&
          !old &&
          forecast?.runsOutAt &&
          (!thibaultReset || forecast.runsOutAt < thibaultReset.ms)
            ? forecast.runsOutAt
            : undefined;
        const time =
          reading !== undefined
            ? (expired ? shortDay : shortTime).format(reading.reset).replace(",", "")
            : undefined;
        const detail =
          reading === undefined
            ? thibaultTime
              ? gt`Thibault reset ${{ time: thibaultTime }}`
              : gt`no reading yet`
            : expired
              ? gt`reset ${{ time }} · waiting for a reading`
              : old
                ? gt`read ${{ age: quotaDuration(now - reading.observed) }} ago`
                : remaining === 0
                  ? thibaultTime
                    ? gt`back ${{ time: thibaultTime }} (Thibault)`
                    : gt`back ${{ time }}`
                  : runsOut
                    ? gt`runs out ${{ time: shortTime.format(runsOut).replace(",", "") }}`
                    : thibaultTime
                      ? gt`Thibault reset ${{ time: thibaultTime }}`
                      : gt`resets ${{ time }}`;
        const thibaultAnnouncement = thibaultReset?.reset.text.trim() ?? "";
        const thibaultNote = thibaultReset
          ? thibaultAnnouncement
            ? gt`Thibault scheduled reset ${{ time: planQuotaTime(thibaultReset.ms, now) }}: “${{ announcement: thibaultAnnouncement }}”.`
            : gt`Thibault scheduled reset ${{ time: planQuotaTime(thibaultReset.ms, now) }}.`
          : "";
        const label =
          reading !== undefined && !expired && remaining !== null
            ? thibaultReset
              ? gt`${{ plan: plan.short }}: ${{ remaining }}% of the week left, natural weekly reset ${{ time: planQuotaTime(reading.reset, now) }}.`
              : gt`${{ plan: plan.short }}: ${{ remaining }}% of the week left, resets ${{ time: planQuotaTime(reading.reset, now) }}.`
            : [
                plan.short,
                expired && reading !== undefined
                  ? gt`reset ${{ time: planQuotaTime(reading.reset, now) }} · waiting for a reading`
                  : detail,
              ].join(". ");
        const prediction = runsOut
          ? gt`Predicted to run out about ${{ time: planRunOutTime(runsOut, now) }}.`
          : !old && !expired && !thibaultReset && forecast?.unused !== undefined
            ? gt`Prediction: about ${{ unused: Math.floor(forecast.unused) }}% unused at reset.`
            : "";
        const description = [label, thibaultNote, old && !expired ? detail : "", prediction]
          .filter(Boolean)
          .join(" ");
        const showPercent = reading !== undefined && !expired && remaining !== null;
        const used = showPercent ? Math.max(0, Math.min(100, 100 - remaining)) : null;
        const showWarningDot = Boolean(runsOut) || old || expired;
        const tone = runsOut
          ? "warning"
          : showPercent && remaining <= 10
            ? "error"
            : showPercent && remaining <= 20
              ? "warning"
              : null;

        return (
          <Tooltip key={plan.id}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-today-quota-plan={plan.id}
                  aria-label={description}
                  onClick={onOpenUsage}
                  className={cn(
                    "inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card px-2.5 py-1 text-xs transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                    (old || expired || !reading) && "text-muted-foreground",
                  )}
                />
              }
            >
              <span className="font-medium text-foreground">{plan.short}</span>
              {used !== null ? (
                <UsageBar
                  fill={used}
                  tone={tone}
                  className="block h-1.5 w-10 shrink-0"
                  muted={old}
                />
              ) : null}
              <span
                className={cn(
                  "whitespace-nowrap tabular-nums",
                  runsOut ? "font-medium text-warning-foreground" : "text-muted-foreground",
                )}
              >
                {showPercent ? `${remaining}%` : "--"}
              </span>
              {thibaultTime && thibaultReset && !expired && !old ? (
                <span
                  data-limit-time=""
                  className="whitespace-nowrap text-2xs text-primary/90 tabular-nums"
                  onMouseEnter={() => setHoveredPlanId(plan.id)}
                  onMouseLeave={() =>
                    setHoveredPlanId((current) => (current === plan.id ? null : current))
                  }
                >
                  ·{" "}
                  {hoveredPlanId === plan.id && thibaultReset.ms > now
                    ? formatLimitCountdown(thibaultReset.ms - now, gt)
                    : remaining === 0
                      ? gt`back ${{ time: thibaultTime }} (Thibault)`
                      : gt`Thibault reset ${{ time: thibaultTime }}`}
                </span>
              ) : null}
              {showWarningDot ? (
                <span
                  aria-hidden
                  data-quota-warning=""
                  className="size-1.5 shrink-0 rounded-full bg-warning"
                />
              ) : null}
            </TooltipTrigger>
            <TooltipPopup>{description}</TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}
