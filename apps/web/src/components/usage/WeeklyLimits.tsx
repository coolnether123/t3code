import { activeScheduledCodexReset } from "@t3tools/client-runtime/publicResetHistory";
import type { EnvironmentId } from "@t3tools/contracts";
import { planQuotaTime, planRunOutTime } from "@t3tools/shared/usagePlanOutlook";
import { QUOTA_STALE_MS, quotaDuration } from "@t3tools/shared/usageQuotaForecast";
import { useGT } from "gt-react";
import { useState } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { usePlanReadings } from "./PlanOutlook";
import { useScheduledPublicReset } from "./useScheduledPublicReset";

export function formatLimitCountdown(ms: number, gt: ReturnType<typeof useGT>): string {
  if (ms < 3_600_000) {
    const minutes = Math.max(1, Math.round(ms / 60_000));
    return gt`in ${{ minutes }} min`;
  }
  const rawHours = ms / 3_600_000;
  const hours = rawHours < 10 ? Math.round(rawHours * 10) / 10 : Math.round(rawHours);
  return hours === 1 ? gt`in 1 hour` : gt`in ${{ hours }} hours`;
}

const shortTime = new Intl.DateTimeFormat(undefined, {
  timeZone: "America/Chicago",
  weekday: "short",
  hour: "numeric",
});

const shortDay = new Intl.DateTimeFormat(undefined, {
  timeZone: "America/Chicago",
  weekday: "short",
});

export function WeeklyLimits({
  environmentId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { now, plans } = usePlanReadings(environmentId, null, true);
  const scheduledReset = useScheduledPublicReset();
  const [hoveredPlanId, setHoveredPlanId] = useState<string | null>(null);
  const trackedPlans = plans.filter((entry) => entry.tracked);
  if (trackedPlans.length === 0) return null;
  return (
    <section
      className="@container/plan-strip mb-1 border-b border-border pb-1"
      aria-label={gt`Weekly limits`}
    >
      <h2 className="px-2.5 text-2xs text-muted-foreground">{gt`Weekly limits`}</h2>
      {trackedPlans.map(({ plan, live, saved, outlook }) => {
        const latest = "observed" in outlook ? outlook : undefined;
        // Older Antigravity histories sometimes labeled a model balance as account-wide.
        const modelOnly =
          plan.id === "gemini" && live && !live.unavailable && live.windows.length > 0 && !latest;
        const reading =
          !modelOnly && saved && (!latest || saved.observed >= latest.observed) ? saved : latest;
        const old = reading && now - reading.observed > QUOTA_STALE_MS;
        const expired = reading && reading.reset <= now;
        const remaining =
          reading && Number(reading.remaining.toFixed(plan.id === "gemini" ? 1 : 0));
        const thibaultReset =
          plan.id === "codex"
            ? activeScheduledCodexReset(scheduledReset, reading?.reset, now)
            : null;
        const thibaultTime = thibaultReset
          ? shortTime.format(thibaultReset.ms).replace(",", "")
          : undefined;
        const forecast =
          reading && saved?.reset === reading.reset && saved.remaining === reading.remaining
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
          reading && (expired ? shortDay : shortTime).format(reading.reset).replace(",", "");
        const detail = !reading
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
        const targetTimeMs = !reading
          ? thibaultReset?.ms
          : expired || old
            ? undefined
            : remaining === 0
              ? (thibaultReset?.ms ?? reading.reset)
              : (runsOut ?? thibaultReset?.ms ?? reading.reset);
        const hoverDetail =
          targetTimeMs !== undefined && targetTimeMs > now
            ? formatLimitCountdown(targetTimeMs - now, gt)
            : undefined;
        const showingCountdown = hoveredPlanId === plan.id && hoverDetail !== undefined;
        const thibaultAnnouncement = thibaultReset?.reset.text.trim() ?? "";
        const thibaultNote = thibaultReset
          ? thibaultAnnouncement
            ? gt`Thibault scheduled reset ${{ time: planQuotaTime(thibaultReset.ms, now) }}: “${{ announcement: thibaultAnnouncement }}”.`
            : gt`Thibault scheduled reset ${{ time: planQuotaTime(thibaultReset.ms, now) }}.`
          : "";
        const label =
          reading && !expired
            ? thibaultReset
              ? gt`${{ plan: plan.short }}: ${{ remaining }}% of the week left, natural weekly reset ${{ time: planQuotaTime(reading.reset, now) }}.`
              : gt`${{ plan: plan.short }}: ${{ remaining }}% of the week left, resets ${{ time: planQuotaTime(reading.reset, now) }}.`
            : [
                plan.short,
                expired && reading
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
        return (
          <Tooltip key={plan.id}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className={old || expired || !reading ? "text-muted-foreground" : undefined}
                />
              }
              data-fleet-link=""
              aria-label={description}
              onClick={onOpen}
            >
              <span className="w-10 shrink-0 text-xs">{plan.short}</span>
              <span className="whitespace-nowrap text-2xs tabular-nums @min-[300px]/plan-strip:text-xs">
                {reading && !expired && <>{gt`${{ percent: remaining }}% left`} · </>}
                <span
                  data-limit-time=""
                  className={runsOut ? "text-warning-foreground" : undefined}
                  onMouseEnter={
                    hoverDetail !== undefined ? () => setHoveredPlanId(plan.id) : undefined
                  }
                  onMouseLeave={
                    hoverDetail !== undefined
                      ? () => setHoveredPlanId((current) => (current === plan.id ? null : current))
                      : undefined
                  }
                >
                  {showingCountdown ? hoverDetail : detail}
                </span>
              </span>
              {runsOut && <span className="size-1.5 shrink-0 rounded-full bg-warning" />}
            </TooltipTrigger>
            <TooltipPopup>{description}</TooltipPopup>
          </Tooltip>
        );
      })}
    </section>
  );
}
