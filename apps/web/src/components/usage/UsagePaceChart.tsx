import { useGT } from "gt-react";
import {
  quotaActivityPoints,
  quotaPercentCrossings,
  type ChartActivity,
} from "./usageChartActivity";
import { UsageActivityPanel } from "./UsageActivityPanel";
import { compareUsageBurn } from "./usageBurnComparison";
import type { ContextMenuItem, UsageQuotaSample } from "@t3tools/contracts";
import {
  currentResetAnnouncement,
  type ResetNews,
} from "@t3tools/client-runtime/resetAnnouncements";
import { QUOTA_WEEK_MS, quotaDuration, quotaForecast } from "@t3tools/shared/usageQuotaForecast";
import { quotaHistoryPoints, quotaPeriods } from "@t3tools/shared/usageQuota";
import {
  apiCostPace,
  type ApiPaceInput,
  type ManualResetSummary,
  type PriorApiPaceInput,
} from "./usageApiPace";
import { UsageRunwayPlanner } from "./UsageRunwayPlanner";
import { formatUsd } from "@t3tools/shared/usageFormat";
import {
  useEffect,
  useId,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";

import { namedClipboardTarget, writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { readLocalApi } from "~/localApi";
import { toastManager } from "../ui/toast";

const date = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
const time = (value: string) =>
  new Date(value).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
const NO_ACTIVITY: readonly ChartActivity[] = [];

export function UsagePaceChart({
  samples,
  news,
  resetCheck,
  apiPace = null,
  priorApiPace = null,
  manualResets = null,
  selectedCycle: controlledCycle,
  onCycleChange,
  activity = NO_ACTIVITY,
  onRangeChange,
  windowMs = QUOTA_WEEK_MS,
  title = gt`Weekly quota`,
  providerName = "Codex",
  stats,
}: {
  readonly activity?: readonly ChartActivity[];
  /** Length of the limit window: a week for weekly limits, five hours for a Claude session. */
  readonly windowMs?: number;
  readonly title?: string;
  readonly providerName?: string;
  /** Extra rows for the summary column, such as API-equivalent value. */
  readonly stats?: ReactNode;
  readonly onRangeChange?: (range: readonly [number, number] | null) => void;
  readonly selectedCycle?: string | null;
  readonly onCycleChange?: (cycleId: string | null) => void;
  readonly samples: readonly UsageQuotaSample[];
  readonly news?: ResetNews;
  readonly resetCheck?: ReactNode;
  readonly apiPace?: ApiPaceInput | null;
  readonly priorApiPace?: PriorApiPaceInput | null;
  readonly manualResets?: ManualResetSummary | null;
}) {
  const gt = useGT();
  const [clock, setClock] = useState(Date.now);
  const now = Math.max(clock, Date.parse(samples.at(-1)?.observedAt ?? "") || 0);
  const [view, setView] = useState<"forecast" | "observed">("forecast");
  const [showApiPace, setShowApiPace] = useState(true);
  const [inspected, setInspected] = useState<number | null>(null);
  const [pointerX, setPointerX] = useState<number | null>(null);
  const [localCycle, setLocalCycle] = useState<string | null>(null);
  const selectedCycle = controlledCycle === undefined ? localCycle : controlledCycle;
  const [zoom, setZoom] = useState<{
    cycle: string;
    view: string;
    range: readonly [number, number];
  } | null>(null);
  const [drag, setDrag] = useState<readonly [number, number] | null>(null);
  const id = useId();
  const cycles = (() => quotaPeriods(samples))();
  const selectedCycleIndex = cycles.findIndex((cycle) => cycle.id === selectedCycle);
  const cycleIndex = selectedCycleIndex < 0 ? cycles.length - 1 : selectedCycleIndex;
  const cycle = cycles[cycleIndex];
  const historical = cycleIndex < cycles.length - 1;
  const cycleSamples = (() =>
    cycle
      ? samples.filter(
          (sample) =>
            sample.observedAt >= cycle.first.observedAt &&
            (cycle.next === null || sample.observedAt < cycle.next.observedAt),
        )
      : [])();
  const chartSamples = (() => quotaHistoryPoints(cycleSamples))();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Update the chart forecast as the clock advances.
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const announced = historical ? null : currentResetAnnouncement(news, samples.at(-1), now);
  const forecast = (() =>
    quotaForecast(
      historical ? cycleSamples : samples,
      historical && cycle ? Date.parse(cycle.last.observedAt) : now,
      3,
      announced?.targetAt,
      windowMs,
    ))();
  const activityPoints = (() => quotaActivityPoints(cycleSamples, activity))();
  const burnComparison = (() => compareUsageBurn(cycleSamples, activity))();
  const crossings = (() => quotaPercentCrossings(activityPoints))();
  if (!forecast) return null;
  // Show the whole saved cycle, including earlier monitoring runs. Measurements
  // and cost calibration still use the forecast's active monitoring run.
  const chartStart = Date.parse(chartSamples[0]!.observedAt);
  const chartEnd = Date.parse(forecast.planningResetAt);
  const chartX = (at: number) =>
    Math.max(0, Math.min(1, (at - chartStart) / Math.max(chartEnd - chartStart, 1)));
  const remapX = (x: number) =>
    chartX(
      Date.parse(forecast.first.observedAt) +
        x * (chartEnd - Date.parse(forecast.first.observedAt)),
    );
  const f = {
    ...forecast,
    first: chartSamples[0]!,
    points: activityPoints.map((point) => ({ ...point, x: chartX(Date.parse(point.observedAt)) })),
    observationX: remapX(forecast.observationX),
    projectionEndX: remapX(forecast.projectionEndX),
  };
  const curveBalance = f.points.at(-1)!.remainingPercent;
  const measuredCostPace = historical ? null : apiCostPace(forecast, apiPace, now, priorApiPace);
  const costPace = measuredCostPace
    ? { ...measuredCostPace, projectionEndX: remapX(measuredCostPace.projectionEndX) }
    : null;
  const observed = historical || view === "observed";
  const ending = historical
    ? cycle!.next!.observedAt
    : observed
      ? f.latest.observedAt
      : f.planningResetAt;
  const fullEnd = Math.max(chartStart + 1, Date.parse(ending));
  const activeZoom = zoom?.cycle === cycle!.id && zoom.view === view ? zoom.range : null;
  const viewStart = activeZoom
    ? Math.max(chartStart, Math.min(activeZoom[0], fullEnd - 1))
    : chartStart;
  const viewEnd = activeZoom ? Math.min(fullEnd, Math.max(activeZoom[1], viewStart + 1)) : fullEnd;
  const viewX = (at: number) => (at - viewStart) / (viewEnd - viewStart);
  const pointX = (p: { observedAt: string }) => viewX(Date.parse(p.observedAt));
  const forecastX = (x: number) => viewX(chartStart + x * (chartEnd - chartStart));
  const setRange = (range: readonly [number, number] | null) => {
    setZoom(range ? { cycle: cycle!.id, view, range } : null);
    setInspected(null);
    setPointerX(null);
    onRangeChange?.(range);
  };
  const zoomTo = (duration: number, requestedCenter?: number) => {
    const center =
      requestedCenter ??
      (pointerX === null
        ? Math.min((viewStart + viewEnd) / 2, Date.parse(f.latest.observedAt))
        : chartStart + pointerX * (chartEnd - chartStart));
    const span = Math.min(fullEnd - chartStart, Math.max(60_000, duration));
    const start = Math.max(chartStart, Math.min(fullEnd - span, center - span / 2));
    setRange(span >= fullEnd - chartStart ? null : [start, start + span]);
  };
  const visiblePoints = f.points.filter((point, index) => {
    const at = Date.parse(point.observedAt);
    return (
      (at >= viewStart && at <= viewEnd) ||
      (at < viewStart &&
        Date.parse(f.points[index + 1]?.observedAt ?? point.observedAt) >= viewStart) ||
      (at > viewEnd && Date.parse(f.points[index - 1]?.observedAt ?? point.observedAt) <= viewEnd)
    );
  });
  const yMin =
    activeZoom && visiblePoints.length
      ? Math.max(0, Math.floor(Math.min(...visiblePoints.map((p) => p.remainingPercent)) - 3))
      : 0;
  const yMax =
    activeZoom && visiblePoints.length
      ? Math.min(100, Math.ceil(Math.max(...visiblePoints.map((p) => p.remainingPercent)) + 3))
      : 100;
  const y = (percent: number) => 196 - ((percent - yMin) / Math.max(yMax - yMin, 1)) * 192;
  const tickStep = activeZoom ? (yMax - yMin <= 16 ? 1 : yMax - yMin <= 35 ? 5 : 10) : 25;
  const firstTick = Math.floor(yMax / tickStep) * tickStep;
  const yTicks = Array.from(
    { length: Math.floor((firstTick - yMin) / tickStep) + 1 },
    (_, i) => firstTick - i * tickStep,
  );
  const path = f.points
    .map((p) => `${p.breakBefore ? "M" : "L"}${pointX(p) * 960},${y(p.remainingPercent)}`)
    .join(" ");
  const inspectedPoint =
    inspected === null
      ? (visiblePoints.at(-1) ?? f.points.at(-1)!)
      : f.points[Math.min(inspected, f.points.length - 1)]!;
  const inspectedReading = chartSamples.reduce((best, reading) =>
    Math.abs(Date.parse(reading.observedAt) - Date.parse(inspectedPoint.observedAt)) <
    Math.abs(Date.parse(best.observedAt) - Date.parse(inspectedPoint.observedAt))
      ? reading
      : best,
  );
  const futureFraction =
    pointerX !== null && !observed && pointerX > f.observationX ? pointerX : null;
  const futureAt =
    futureFraction === null
      ? null
      : new Date(
          Date.parse(f.first.observedAt) +
            futureFraction * (Date.parse(f.planningResetAt) - Date.parse(f.first.observedAt)),
        ).toISOString();
  const clampPercent = (value: number) => Math.max(0, Math.min(100, value));
  const targetAtFuture =
    futureFraction === null
      ? null
      : clampPercent(
          curveBalance +
            (f.reserve - curveBalance) *
              ((futureFraction - f.observationX) / Math.max(1 - f.observationX, 1e-9)),
        );
  const blendedAtFuture =
    futureFraction === null
      ? null
      : clampPercent(
          curveBalance +
            (f.projectionEndPercent - curveBalance) *
              ((futureFraction - f.observationX) /
                Math.max(f.projectionEndX - f.observationX, 1e-9)),
        );
  const apiAtFuture =
    futureFraction === null || !showApiPace || !costPace
      ? null
      : clampPercent(
          curveBalance +
            (costPace.projectionEndPercent - curveBalance) *
              ((futureFraction - f.observationX) /
                Math.max(costPace.projectionEndX - f.observationX, 1e-9)),
        );
  const hourly = f.resetInMs < 86_400_000;
  const plotEnd = fullEnd;
  const tickCount = 4;
  const ticks = Array.from({ length: tickCount + 1 }, (_, index) => ({
    x: index / tickCount,
    at: new Date(viewStart + ((viewEnd - viewStart) * index) / tickCount),
  }));
  const windowStart = Date.parse(f.latest.resetsAt) - windowMs;
  const paceAt = (at: number) =>
    historical
      ? clampPercent(
          f.first.remainingPercent * (1 - (at - chartStart) / Math.max(plotEnd - chartStart, 1)),
        )
      : clampPercent(100 - ((at - windowStart) / windowMs) * 100);
  const paceStartY = y(paceAt(viewStart));
  const paceEndY = y(paceAt(viewEnd));
  const paceDelta = historical
    ? paceAt(Date.parse(f.latest.observedAt)) - f.latest.remainingPercent
    : f.paceDelta;
  const behind = paceDelta > 0;
  const areaPath = f.points
    .flatMap((point, index) => {
      const previous = f.points[index - 1];
      if (!previous || point.breakBefore) return [];
      return [
        `M${pointX(previous) * 960},${y(previous.remainingPercent)} L${pointX(point) * 960},${y(point.remainingPercent)} L${pointX(point) * 960},${y(paceAt(Date.parse(point.observedAt)))} L${pointX(previous) * 960},${y(paceAt(Date.parse(previous.observedAt)))} Z`,
      ];
    })
    .join(" ");
  const selectCycle = (index: number) => {
    const cycleId = index === cycles.length - 1 ? null : cycles[index]!.id;
    setRange(null);
    setLocalCycle(cycleId);
    onCycleChange?.(cycleId);
    setInspected(null);
    setPointerX(null);
  };
  const nearestPointIndex = (at: number) =>
    f.points.reduce(
      (best, point, index) =>
        Math.abs(Date.parse(point.observedAt) - at) <
        Math.abs(Date.parse(f.points[best]!.observedAt) - at)
          ? index
          : best,
      0,
    );
  const copy = (text: string, what: string) =>
    writeTextToClipboard(text, namedClipboardTarget(what)).then(
      () => toastManager.add({ type: "success", title: gt`Copied ${{ what }}` }),
      () => toastManager.add({ type: "error", title: gt`Could not copy the ${{ what }}` }),
    );
  /** Right-click works where the pointer is: zoom around it and copy the reading under it. */
  const openChartMenu = async (event: ReactMouseEvent<SVGSVGElement>) => {
    event.preventDefault();
    const api = readLocalApi();
    if (!api) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const at = viewStart + fraction * (viewEnd - viewStart);
    const index = nearestPointIndex(at);
    const point = f.points[index]!;
    setInspected(index);
    type Action =
      | "copy-reading"
      | "copy-summary"
      | "zoom-1h"
      | "zoom-6h"
      | "zoom-24h"
      | "zoom-out"
      | "full"
      | "toggle-view"
      | "previous-cycle"
      | "next-cycle"
      | "current-cycle";
    const items: ContextMenuItem<Action>[] = [
      {
        id: "copy-reading",
        label: gt`Copy reading at ${{ value: time(point.observedAt) }}`,
        icon: "copy",
      },
      { id: "copy-summary", label: gt`Copy cycle summary`, icon: "copy" },
      { id: "zoom-1h", label: gt`Zoom to 1 hour here`, separatorBefore: true },
      { id: "zoom-6h", label: gt`Zoom to 6 hours here` },
      { id: "zoom-24h", label: gt`Zoom to 24 hours here` },
      { id: "zoom-out", label: gt`Zoom out`, disabled: !activeZoom },
      { id: "full", label: gt`Show full cycle`, disabled: !activeZoom },
      ...(historical
        ? []
        : [
            {
              id: "toggle-view" as const,
              label: observed ? gt`Show projection to reset` : gt`Show recorded readings only`,
              separatorBefore: true,
            },
          ]),
      {
        id: "previous-cycle",
        label: gt`Previous cycle`,
        disabled: cycleIndex <= 0,
        separatorBefore: true,
      },
      { id: "next-cycle", label: gt`Next cycle`, disabled: !historical },
      { id: "current-cycle", label: gt`Back to current cycle`, disabled: !historical },
    ];
    let action: Action | null = null;
    try {
      action = await api.contextMenu.show(items, { x: event.clientX, y: event.clientY });
    } catch {
      return;
    }
    switch (action) {
      case "copy-reading":
        await copy(
          `${providerName} ${title}: ${point.estimated ? point.remainingPercent.toFixed(2) : point.remainingPercent}% remaining at ${date(point.observedAt)}`,
          "reading",
        );
        break;
      case "copy-summary":
        await copy(
          historical
            ? `${providerName} ${title}, cycle ${cycleIndex + 1} of ${cycles.length}: ${f.latest.remainingPercent}% left when it reset at ${date(cycle!.next!.observedAt)}`
            : `${providerName} ${title}: ${f.latest.remainingPercent}% remaining, ${Math.abs(paceDelta).toFixed(1)} points ${behind ? "behind" : "ahead of"} pace, resets in ${quotaDuration(f.resetInMs)} (${date(f.planningResetAt)})`,
          "summary",
        );
        break;
      case "zoom-1h":
        zoomTo(3_600_000, at);
        break;
      case "zoom-6h":
        zoomTo(21_600_000, at);
        break;
      case "zoom-24h":
        zoomTo(86_400_000, at);
        break;
      case "zoom-out":
        zoomTo((viewEnd - viewStart) * 2, at);
        break;
      case "full":
        setRange(null);
        break;
      case "toggle-view":
        setRange(null);
        setView(observed ? "forecast" : "observed");
        break;
      case "previous-cycle":
        selectCycle(cycleIndex - 1);
        break;
      case "next-cycle":
        selectCycle(cycleIndex + 1);
        break;
      case "current-cycle":
        selectCycle(cycles.length - 1);
        break;
      default:
        break;
    }
  };
  return (
    <section
      aria-label={`${historical ? "Past" : "Current"} ${providerName} ${title.toLowerCase()}`}
      className="min-w-0 rounded-lg border border-border/60 bg-card/20 p-2 sm:p-4"
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-1 sm:mb-2 sm:pb-2">
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {historical
            ? gt`Cycle ${{ value: cycleIndex + 1 }} of ${{ length: cycles.length }}`
            : gt`Current cycle`}
          <span className="ml-2">
            {new Date(f.first.observedAt).toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
            })}
            {historical
              ? ` – ${new Date(f.latest.observedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`
              : ""}
          </span>
        </p>
        <div className="flex items-center gap-1" role="group" aria-label={gt`Reset cycle history`}>
          <button
            type="button"
            aria-label={gt`Previous reset cycle`}
            disabled={cycleIndex <= 0}
            onClick={() => selectCycle(cycleIndex - 1)}
            className="inline-flex size-9 items-center justify-center rounded hover:bg-muted disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ChevronLeftIcon className="size-4" />
          </button>
          <button
            type="button"
            aria-label={gt`Next reset cycle`}
            disabled={!historical}
            onClick={() => selectCycle(cycleIndex + 1)}
            className="inline-flex size-9 items-center justify-center rounded hover:bg-muted disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ChevronRightIcon className="size-4" />
          </button>
          <button
            type="button"
            disabled={!historical}
            onClick={() => selectCycle(cycles.length - 1)}
            className="min-h-9 rounded px-2 text-xs hover:bg-muted disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-ring"
          >{gt`Current`}</button>
        </div>
      </div>
      <div className="grid min-w-0 gap-3 lg:grid-cols-[9rem_minmax(0,1fr)]">
        <div>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 lg:block">
            <h2 className="hidden text-xs font-medium lg:block">{title}</h2>
            <p className="text-2xl lg:mt-2 lg:text-3xl font-medium tracking-tight tabular-nums">
              {f.latest.remainingPercent}%
            </p>
            <p className="text-xs text-muted-foreground">
              remaining{historical || f.stale ? gt` at last reading` : ""}
            </p>
            <p
              className={`lg:mt-2 inline-flex rounded px-2 py-1 text-2xs tabular-nums ${behind ? "bg-error/10 text-error-foreground" : "bg-success/10 text-success-foreground"}`}
            >
              {Math.abs(paceDelta).toFixed(1)} points {behind ? "behind" : "ahead"}
            </p>
          </div>
          <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-3xs lg:grid-cols-1 lg:text-xs">
            <div className="flex items-start justify-between gap-2">
              <dt className="text-muted-foreground">
                {historical ? gt`Reset observed` : gt`Reset in`}
              </dt>
              <dd className="text-right tabular-nums">
                {historical ? date(cycle!.next!.observedAt) : quotaDuration(f.resetInMs)}
                {!historical ? (
                  <span className="mt-1 hidden text-3xs text-muted-foreground lg:block">
                    {date(f.planningResetAt)}
                  </span>
                ) : null}
              </dd>
            </div>
            <div className="hidden justify-between gap-2 lg:flex">
              <dt className="text-muted-foreground">{gt`Used`}</dt>
              <dd className="text-right tabular-nums">
                {f.usedPercent}%
                <span className="mt-1 block text-3xs text-muted-foreground">{gt`used this cycle`}</span>
              </dd>
            </div>
            {!historical ? (
              <>
                <div className="hidden justify-between gap-2 lg:flex">
                  <dt className="text-muted-foreground">{gt`Daily budget`}</dt>
                  <dd className="tabular-nums">{f.recommendedPercentPerDay.toFixed(1)}%</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">{gt`API / hour`}</dt>
                  <dd className="tabular-nums">
                    {costPace ? formatUsd(costPace.usdPerHour) : gt`Learning`}
                  </dd>
                </div>
              </>
            ) : (
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">{gt`Readings`}</dt>
                <dd className="tabular-nums">{chartSamples.length}</dd>
              </div>
            )}
            {!historical && manualResets ? (
              <div className="hidden justify-between gap-2 lg:flex">
                <dt className="text-muted-foreground">{gt`Banked resets`}</dt>
                <dd className="tabular-nums">
                  {manualResets.verified ? manualResets.availableCount : gt`Unknown`}
                </dd>
              </div>
            ) : null}
            {stats}
          </dl>
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              className="hidden flex-wrap gap-x-4 gap-y-2 text-2xs text-muted-foreground sm:flex"
              aria-label={gt`Chart legend`}
            >
              <span className="inline-flex items-center gap-1.5">
                <span className={`w-3 border-t-2 ${behind ? "border-error" : "border-success"}`} />
                {activityPoints.some((point) => point.estimated)
                  ? gt`API-weighted estimate`
                  : gt`Recorded`}
              </span>
              {!observed ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 border-t-2 border-dashed border-warning" />
                  {gt`Forecast`}
                </span>
              ) : null}
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 border-t border-dashed border-muted-foreground" />
                {gt`Pace`}
              </span>
              {!observed && showApiPace && costPace ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 border-t border-dashed border-info" />
                  API
                </span>
              ) : null}
            </div>
            {!historical ? (
              <div
                className="flex rounded-md bg-muted/60 p-0.5"
                role="group"
                aria-label={gt`Chart view`}
              >
                {(
                  [
                    ["observed", "Recorded"],
                    ["forecast", "To reset"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={view === value}
                    onClick={() => {
                      setRange(null);
                      setView(value);
                      setPointerX(null);
                    }}
                    className={`min-h-9 rounded px-2.5 text-xs focus-visible:outline-2 focus-visible:outline-ring ${view === value ? "bg-background text-foreground shadow-sm" : "text-muted-foreground"}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : (
              <span className="text-2xs text-muted-foreground">{gt`Saved cycle`}</span>
            )}
          </div>
          <div
            className="mt-3 flex flex-wrap items-center gap-1"
            role="group"
            aria-label={gt`Graph zoom`}
          >
            {(
              [
                ["Full cycle", null],
                ["24h", 86_400_000],
                ["6h", 21_600_000],
                ["1h", 3_600_000],
              ] as const
            ).map(([label, duration]) => (
              <button
                key={label}
                type="button"
                onClick={() =>
                  duration === null
                    ? setRange(null)
                    : zoomTo(
                        duration,
                        Math.min(viewEnd, Date.parse(f.latest.observedAt)) - duration / 2,
                      )
                }
                aria-pressed={
                  duration === null ? !activeZoom : Math.abs(viewEnd - viewStart - duration) < 1
                }
                className="min-h-9 rounded px-2 text-xs text-muted-foreground hover:bg-muted aria-pressed:bg-muted aria-pressed:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              >
                {label}
              </button>
            ))}
            <div className="flex items-center">
              <button
                type="button"
                aria-label={gt`Zoom in`}
                onClick={() => zoomTo((viewEnd - viewStart) / 2)}
                className="min-h-9 min-w-9 rounded text-sm hover:bg-muted"
              >
                +
              </button>
              <button
                type="button"
                aria-label={gt`Zoom out`}
                disabled={!activeZoom}
                onClick={() => zoomTo((viewEnd - viewStart) * 2)}
                className="min-h-9 min-w-9 rounded text-sm hover:bg-muted disabled:opacity-30"
              >
                −
              </button>
              <button
                type="button"
                aria-label={gt`Pan earlier`}
                disabled={!activeZoom || viewStart <= chartStart}
                onClick={() =>
                  zoomTo(viewEnd - viewStart, (viewStart + viewEnd) / 2 - (viewEnd - viewStart) / 2)
                }
                className="inline-flex size-9 items-center justify-center rounded hover:bg-muted disabled:opacity-30"
              >
                <ChevronLeftIcon className="size-4" />
              </button>
              <button
                type="button"
                aria-label={gt`Pan later`}
                disabled={!activeZoom || viewEnd >= fullEnd}
                onClick={() =>
                  zoomTo(viewEnd - viewStart, (viewStart + viewEnd) / 2 + (viewEnd - viewStart) / 2)
                }
                className="inline-flex size-9 items-center justify-center rounded hover:bg-muted disabled:opacity-30"
              >
                <ChevronRightIcon className="size-4" />
              </button>
            </div>
            <span className="hidden text-3xs text-muted-foreground sm:inline">{gt`Drag to zoom · double-click to reset · right-click for more`}</span>
          </div>
          {activeZoom ? (
            <p className="mt-1 text-3xs text-muted-foreground" aria-label={gt`Visible chart range`}>
              {date(new Date(viewStart).toISOString())} to {date(new Date(viewEnd).toISOString())}
            </p>
          ) : null}
          <p
            role="status"
            className={`mt-2 text-right text-3xs ${f.stale ? "text-warning-foreground" : "text-muted-foreground"}`}
          >
            {historical ? gt`Last reading` : f.stale ? gt`Reading is stale` : gt`Updated`} ·{" "}
            {date(f.latest.observedAt)}
          </p>
          <div className="mt-2 flex gap-2">
            <div
              aria-hidden
              className="relative h-28 sm:h-[clamp(7rem,18dvh,9rem)] w-9 shrink-0 text-3xs text-muted-foreground tabular-nums"
            >
              {yTicks.map((p) => (
                <span
                  key={p}
                  className="absolute right-0 -translate-y-1/2"
                  style={{ top: `${y(p) / 2}%` }}
                >
                  {Number(p.toFixed(1))}%
                </span>
              ))}
            </div>
            <div className="relative h-28 sm:h-[clamp(7rem,18dvh,9rem)] min-w-0 flex-1 overflow-hidden">
              <svg
                viewBox="0 0 960 200"
                preserveAspectRatio="none"
                className="h-full w-full touch-pan-y select-none -outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
                role="img"
                tabIndex={0}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  const rect = event.currentTarget.getBoundingClientRect();
                  const fraction = Math.max(
                    0,
                    Math.min(1, (event.clientX - rect.left) / rect.width),
                  );
                  event.currentTarget.setPointerCapture(event.pointerId);
                  const at = viewStart + fraction * (viewEnd - viewStart);
                  setPointerX(chartX(at));
                  setInspected(
                    f.points.reduce(
                      (best, point, index) =>
                        Math.abs(Date.parse(point.observedAt) - at) <
                        Math.abs(Date.parse(f.points[best]!.observedAt) - at)
                          ? index
                          : best,
                      0,
                    ),
                  );
                  setDrag([fraction, fraction]);
                }}
                onPointerMove={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  const fraction = Math.max(
                    0,
                    Math.min(1, (event.clientX - rect.left) / rect.width),
                  );
                  const at = viewStart + fraction * (viewEnd - viewStart);
                  setPointerX(chartX(at));
                  if (drag) setDrag([drag[0], fraction]);
                  setInspected(
                    f.points.reduce(
                      (best, point, index) =>
                        Math.abs(Date.parse(point.observedAt) - at) <
                        Math.abs(Date.parse(f.points[best]!.observedAt) - at)
                          ? index
                          : best,
                      0,
                    ),
                  );
                }}
                onPointerUp={() => {
                  if (drag && Math.abs(drag[1] - drag[0]) > 0.015) {
                    const start = viewStart + Math.min(...drag) * (viewEnd - viewStart);
                    const end = viewStart + Math.max(...drag) * (viewEnd - viewStart);
                    zoomTo(end - start, (start + end) / 2);
                  }
                  setDrag(null);
                }}
                onPointerCancel={() => setDrag(null)}
                onDoubleClick={() => setRange(null)}
                onContextMenu={(event) => void openChartMenu(event)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setRange(null);
                    return;
                  }
                  if (event.key === "+" || event.key === "=") {
                    event.preventDefault();
                    zoomTo((viewEnd - viewStart) / 2);
                    return;
                  }
                  if (event.key === "-") {
                    event.preventDefault();
                    zoomTo((viewEnd - viewStart) * 2);
                    return;
                  }
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                  event.preventDefault();
                  setPointerX(null);
                  const delta = event.key === "ArrowLeft" ? -1 : 1;
                  const visibleIndices = f.points.flatMap((point, index) =>
                    pointX(point) >= 0 && pointX(point) <= 1 ? [index] : [],
                  );
                  const firstVisible = visibleIndices[0] ?? 0;
                  const lastVisible = visibleIndices.at(-1) ?? f.points.length - 1;
                  setInspected((current) =>
                    Math.max(firstVisible, Math.min(lastVisible, (current ?? lastVisible) + delta)),
                  );
                }}
                aria-label={
                  observed
                    ? gt`Recorded ${{ providerName }} ${{ value: title.toLowerCase() }} remaining`
                    : gt`${{ providerName }} ${{ value: title.toLowerCase() }} remaining and pace to next reset`
                }
              >
                <desc>
                  {gt`Solid: fractional estimates between whole-percent changes when costs are available, green ahead of pace and red behind it. Dotted horizontal guides mark whole percentages; markers show estimated crossings. Gray dashed diagonal:`}
                  {historical
                    ? gt` even pace to the observed reset.`
                    : gt` even pace across the limit window. Orange: blended projection.`}
                  {showApiPace && costPace && !observed ? gt` Cyan: API cost projection.` : ""}
                  {gt` Missing costs use straight lines across tracking gaps; reset changes remain separate.`}
                </desc>
                {yTicks.map((percent) => (
                  <line
                    key={percent}
                    aria-label={gt`${{ percent }}% guide`}
                    x1={0}
                    x2={960}
                    y1={y(percent)}
                    y2={y(percent)}
                    stroke="currentColor"
                    className="text-border/50"
                    strokeDasharray={activeZoom ? "2 5" : undefined}
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
                <defs>
                  <clipPath id={`${id}-ahead`}>
                    <path d={`M0,0 H960 V${paceEndY} L0,${paceStartY} Z`} />
                  </clipPath>
                  <clipPath id={`${id}-behind`}>
                    <path d={`M0,${paceStartY} L960,${paceEndY} V200 H0 Z`} />
                  </clipPath>
                </defs>
                {["ahead", "behind"].map((side) => (
                  <path
                    key={`fill-${side}`}
                    aria-label={side === "ahead" ? gt`Ahead of pace area` : gt`Behind pace area`}
                    d={areaPath}
                    clipPath={`url(#${id}-${side})`}
                    fill="currentColor"
                    className={side === "ahead" ? "text-success/15" : "text-error/15"}
                  />
                ))}
                {ticks.map((tick) => (
                  <line
                    key={tick.x}
                    x1={tick.x * 960}
                    x2={tick.x * 960}
                    y1={4}
                    y2={196}
                    stroke="currentColor"
                    className="text-border/50"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
                <line
                  aria-label={historical ? gt`Pace to observed reset` : gt`Even pace`}
                  x1={0}
                  y1={paceStartY}
                  x2={960}
                  y2={paceEndY}
                  stroke="currentColor"
                  className="text-muted-foreground/70"
                  strokeDasharray="3 5"
                  vectorEffect="non-scaling-stroke"
                />
                {historical ? (
                  <line
                    aria-label={gt`Observed reset boundary`}
                    x1={viewX(fullEnd) * 960}
                    x2={viewX(fullEnd) * 960}
                    y1={4}
                    y2={196}
                    stroke="currentColor"
                    className="text-muted-foreground/60"
                    strokeDasharray="2 4"
                    vectorEffect="non-scaling-stroke"
                  />
                ) : null}
                {!observed ? (
                  <>
                    {showApiPace && costPace ? (
                      <path
                        aria-label={gt`API cost projection`}
                        d={`M${forecastX(f.observationX) * 960},${y(curveBalance)} L${forecastX(costPace.projectionEndX) * 960},${y(costPace.projectionEndPercent)} L${forecastX(1) * 960},${y(costPace.projectionEndPercent)}`}
                        fill="none"
                        stroke="var(--color-usage-observed)"
                        strokeWidth={2}
                        strokeDasharray="3 3"
                        vectorEffect="non-scaling-stroke"
                      />
                    ) : null}
                    <line
                      x1={forecastX(f.observationX) * 960}
                      y1={y(curveBalance)}
                      x2={forecastX(f.projectionEndX) * 960}
                      y2={y(f.projectionEndPercent)}
                      stroke="var(--color-usage-forecast)"
                      strokeWidth={2}
                      strokeDasharray="7 4"
                      vectorEffect="non-scaling-stroke"
                    />
                  </>
                ) : null}
                {["ahead", "behind"].map((side) => (
                  <path
                    key={side}
                    aria-label={gt`Recorded usage ${{ side }} of pace`}
                    d={path}
                    fill="none"
                    stroke="currentColor"
                    className={
                      side === "ahead" ? "text-success-foreground" : "text-error-foreground"
                    }
                    clipPath={`url(#${id}-${side})`}
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
                <line
                  x1={pointX(inspectedPoint) * 960}
                  x2={pointX(inspectedPoint) * 960}
                  y1={4}
                  y2={196}
                  stroke="currentColor"
                  className="text-muted-foreground/30"
                  strokeDasharray="2 4"
                  vectorEffect="non-scaling-stroke"
                />
                {drag ? (
                  <rect
                    x={Math.min(...drag) * 960}
                    width={Math.abs(drag[1] - drag[0]) * 960}
                    y={0}
                    height={200}
                    className="fill-primary/10 stroke-primary/50"
                    vectorEffect="non-scaling-stroke"
                  />
                ) : null}
              </svg>
              {activeZoom
                ? crossings
                    .filter((crossing) => crossing.at >= viewStart && crossing.at <= viewEnd)
                    .map((crossing) => (
                      <span
                        key={crossing.at + ":" + crossing.percent}
                        aria-label={
                          "Estimated " +
                          crossing.percent +
                          "% crossing at " +
                          date(new Date(crossing.at).toISOString())
                        }
                        className="pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/60 ring-2 ring-background/70"
                        style={{
                          left: viewX(crossing.at) * 100 + "%",
                          top: y(crossing.percent) / 2 + "%",
                        }}
                      />
                    ))
                : null}

              <span
                aria-hidden
                className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground"
                style={{
                  left: `${pointX(inspectedPoint) * 100}%`,
                  top: `${y(inspectedPoint.remainingPercent) / 2}%`,
                }}
              />
            </div>
          </div>
          <div
            className="relative ml-11 mt-2 h-5 text-3xs text-muted-foreground tabular-nums"
            aria-hidden="true"
          >
            {ticks.map((tick, index) => (
              <span
                key={tick.x}
                className={`absolute whitespace-nowrap ${index % 2 === 1 ? "hidden sm:block" : ""}`}
                style={{
                  left: `${tick.x * 100}%`,
                  transform:
                    index === 0
                      ? "none"
                      : index === tickCount
                        ? "translateX(-100%)"
                        : "translateX(-50%)",
                }}
              >
                {viewEnd - viewStart < 86_400_000
                  ? time(tick.at.toISOString())
                  : viewEnd - viewStart < 3 * 86_400_000
                    ? tick.at.toLocaleString(undefined, { weekday: "short", hour: "numeric" })
                    : tick.at.toLocaleDateString(undefined, { weekday: "short", day: "numeric" })}
              </span>
            ))}
          </div>
          <span
            role="status"
            className="pointer-events-none mt-1 block min-h-4 text-2xs text-muted-foreground tabular-nums"
          >
            {futureAt
              ? gt`Projection ${{ value: date(futureAt) }} · target ${{ value2: targetAtFuture!.toFixed(0) }}% · blended ${{ value3: blendedAtFuture!.toFixed(0) }}%${{ value4: apiAtFuture === null ? "" : ` · API ${apiAtFuture.toFixed(0)}%` }}`
              : gt`${{ value: inspectedPoint.provisional ? "Provisional API estimate" : inspectedPoint.estimated ? "Estimated from API activity" : "Recorded" }} ${{ value2: date(inspectedPoint.observedAt) }} · ${{ value3: inspectedPoint.estimated ? inspectedPoint.remainingPercent.toFixed(2) : inspectedPoint.remainingPercent }}% remaining`}
          </span>
          <UsageActivityPanel
            activity={activity}
            points={activityPoints}
            start={viewStart}
            end={Math.min(viewEnd, Date.parse(f.latest.observedAt))}
            onZoom={(start, end) => zoomTo(Math.max(60_000, end - start), (start + end) / 2)}
            onResetZoom={() => setRange(null)}
          />
        </div>
      </div>
      {!activeZoom && burnComparison.checks ? (
        <section
          className="mt-3 border-t border-border/60 pt-3 text-xs"
          aria-label={gt`Burn comparison`}
        >
          <h3 className="font-medium">{gt`Which burn did the readings follow?`}</h3>
          <p className="mt-1 text-muted-foreground">
            {gt`Across ${{ checks: burnComparison.checks }} non-overlapping six-hour checks: API closer`}{" "}
            {gt`${{ apiWins: burnComparison.apiWins }}, forecast closer ${{ forecastWins: burnComparison.forecastWins }}, too close to call ${{ ties: burnComparison.ties }}.`}
          </p>
          <p className="mt-1 tabular-nums">
            {gt`Average miss: API `}
            {burnComparison.apiMeanError!.toFixed(1)}
            {gt` points · forecast`} {burnComparison.forecastMeanError!.toFixed(1)} points
          </p>
          <p className="mt-1 text-3xs text-muted-foreground">{gt`Each check uses the forecast and API spending known at its start, then compares both with the next recorded reading. Differences under half a quota point are ties; gaps and resets are skipped. API dollars are a proxy for quota use, not a bill.`}</p>
        </section>
      ) : null}
      {!historical && f.stale ? (
        <p
          role="alert"
          className="mt-3 text-xs text-warning-foreground"
        >{gt`No fresh reading. Forecasts use the last saved balance.`}</p>
      ) : null}
      {!historical && f.historicalPace ? (
        <p role="status" className="mt-3 text-xs text-muted-foreground">
          {gt`Provisional pace uses the completed cycle from `}
          {date(f.historicalPace.since)} through {date(f.historicalPace.until)}
          {gt` while this cycle warms.`}
        </p>
      ) : null}
      <div className="flex flex-wrap items-start gap-x-6">
        <details className="mt-2 min-w-0 border-t border-border/60 pt-0 open:basis-full">
          <summary className="min-h-8 cursor-pointer content-center text-xs text-muted-foreground hover:text-foreground">
            {historical ? gt`Inspect saved readings` : gt`Forecast details & readings`}
          </summary>
          <p className="mt-2 text-xs text-muted-foreground">{gt`API costs distribute each confirmed percentage drop across the time since the previous drop. Dotted guides show whole percentages and small markers show estimated crossings. The unfinished percent uses the previous drop's cost provisionally, capped within one point of the last reading. Missing costs use straight connections; resets remain separate.`}</p>
          <details className="mt-2 text-xs text-muted-foreground">
            <summary className="min-h-9 cursor-pointer content-center">{gt`Inspect recorded readings`}</summary>
            <div className="flex flex-wrap items-center gap-3 pb-3">
              <input
                type="range"
                aria-label={gt`Inspect recorded usage`}
                className="min-w-32 flex-1 accent-current"
                min={0}
                max={Math.max(0, chartSamples.length - 1)}
                value={chartSamples.indexOf(inspectedReading)}
                onChange={(event) =>
                  setInspected(
                    f.points.findIndex(
                      (point) =>
                        point.observedAt === chartSamples[Number(event.target.value)]!.observedAt,
                    ),
                  )
                }
              />
              <output className="font-mono tabular-nums">
                {date(inspectedReading.observedAt)}
                {gt` · ${{ remainingPercent: inspectedReading.remainingPercent }}% remaining`}
              </output>
            </div>
          </details>
          {!historical ? (
            <>
              {!observed ? (
                <div className="mt-2">
                  <label className="flex min-h-11 w-fit cursor-pointer items-center gap-3 text-sm">
                    <input
                      type="checkbox"
                      aria-label={gt`Show API cost pace`}
                      className="size-4 accent-usage-observed"
                      checked={showApiPace}
                      onChange={(event) => setShowApiPace(event.target.checked)}
                    />
                    <span style={{ color: "#52b8bf" }}>{gt`┄ API cost pace`}</span>
                  </label>
                  {showApiPace ? (
                    <p role="status" className="text-xs leading-relaxed text-muted-foreground">
                      {costPace
                        ? `${costPace.provisional ? "Provisional: " : ""}${formatUsd(costPace.usdPerHour)}/hour ${costPace.provisional ? `over its ${costPace.hours.toFixed(1)}-hour source interval` : `over the last ${costPace.hours.toFixed(1)} hours`}, including idle time. ${formatUsd(costPace.remainingValueUsd)} estimated at the last reading.${costPace.provisional ? ` Source cycle: ${date(costPace.sourceSince)} to ${date(costPace.sourceUntil)}.` : ""} ${costPace.exhaustionInMs === null ? "No spending in this interval; no exhaustion time projected." : costPace.exhaustsBeforeReset ? `Empty in ${quotaDuration(costPace.exhaustionInMs)} if this spending rate continues.` : `About ${formatUsd(costPace.remainingAtResetUsd)} left at reset.`}`
                        : f.historicalPace
                          ? gt`Current API burn is warming. The chart's orange pace uses the completed cycle from ${{ value: date(f.historicalPace.since) }} through ${{ value2: date(f.historicalPace.until) }} as a provisional baseline.`
                          : f.stale
                            ? gt`API cost pace needs a fresh account reading.`
                            : gt`API cost pace needs at least an hour of monitored history and complete, priced costs for the same interval and remaining balance.`}
                    </p>
                  ) : null}
                </div>
              ) : null}
              {showApiPace && !observed && costPace ? (
                <dl className="mt-4 grid grid-cols-2 gap-4 rounded-lg border border-border p-4">
                  <div>
                    <dt className="text-xs text-muted-foreground">{gt`API spending rate`}</dt>
                    <dd className="mt-1 font-mono text-lg">
                      {formatUsd(costPace.usdPerHour)} / hour
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{gt`API value runs out`}</dt>
                    <dd className="mt-1 text-sm">
                      {costPace.exhaustionAt
                        ? date(costPace.exhaustionAt)
                        : gt`No spending recorded`}
                    </dd>
                  </div>
                </dl>
              ) : null}
              <dl className="mt-5 grid grid-cols-2 lg:grid-cols-4 gap-x-5 gap-y-5 border-t border-border pt-5 [&>div]:min-w-0">
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {f.stale ? gt`Last run-out estimate` : gt`Blended quota pace`}
                  </dt>
                  <dd className="mt-1 text-lg font-medium tabular-nums">
                    {f.exhaustsBeforeReset
                      ? f.exhaustionInMs === null
                        ? gt`No burn recorded`
                        : gt`${{ value: quotaDuration(f.exhaustionInMs) }} to empty`
                      : gt`${{ value: f.remainingAtReset.toFixed(0) }}% left at reset`}
                  </dd>
                  <dd className="mt-1 text-xs text-muted-foreground">
                    {f.exhaustsBeforeReset ? gt`Runs out before reset` : gt`Reset comes first`}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{gt`Pace to reset`}</dt>
                  <dd className="mt-1 text-lg font-medium tabular-nums">
                    {(hourly
                      ? f.recommendedPercentPerDay / 24
                      : f.recommendedPercentPerDay
                    ).toFixed(1)}
                    % / {hourly ? "hour" : "day"}
                  </dd>
                  <dd className="mt-1 text-xs text-muted-foreground">{gt`To leave ${{ reserve: f.reserve }}% unused`}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{gt`Blended burn`}</dt>
                  <dd className="mt-1 tabular-nums">
                    {(f.expectedPercentPerDay / 24).toFixed(2)}
                    {gt`% / hour`}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{gt`Quota runs out`}</dt>
                  <dd className="mt-1 text-sm">
                    {f.exhaustionAt ? date(f.exhaustionAt) : gt`No burn recorded`}
                  </dd>
                </div>
              </dl>
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                {gt`The monitor captured a ${{ monitoredUsedPercent: f.monitoredUsedPercent }}-point drop since`}{" "}
                {date(forecast.first.observedAt)}.
                {f.usedBeforeMonitoring > 0
                  ? gt` You had already used ${{ usedBeforeMonitoring: f.usedBeforeMonitoring }}% when it started.`
                  : gt` It started at 100%.`}
              </p>
              <p className="mt-4 text-xs leading-relaxed text-muted-foreground">{gt`Orange blends monitored usage with the window average. Blue spends the estimated remaining API value at the average dollar rate from the last six hours, or since monitoring began if newer. Its height uses the same remaining-percentage scale. It includes idle time and stops at zero. Model changes can affect the allowance differently, so this remains an estimate.`}</p>
              <div className="mt-6 border-y border-border py-4">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <h2 className="text-sm font-medium">
                    {f.usesAnnouncement ? gt`Announced reset` : gt`Next reset`}
                  </h2>
                  <span className="text-lg font-medium tabular-nums">
                    {quotaDuration(f.resetInMs)} left
                  </span>
                </div>
                <p className="mt-1 text-sm">{date(f.planningResetAt)}</p>
                {announced ? (
                  <div className="mt-2 text-xs leading-relaxed text-muted-foreground">
                    {f.usesAnnouncement
                      ? gt`Planning uses the earlier announced time. `
                      : gt`Announced time passed. Waiting for an account reading to confirm a reset. `}
                    <a
                      className="underline underline-offset-4"
                      href={announced.sourceUrl}
                      target="_blank"
                      rel="noreferrer"
                    >{gt`Tibo's post`}</a>
                    {" via "}
                    <a
                      className="underline underline-offset-4"
                      href="https://resetbeacon.com/"
                      target="_blank"
                      rel="noreferrer"
                    >{gt`Reset Beacon`}</a>
                    .
                    <details className="mt-1">
                      <summary className="min-h-11 cursor-pointer content-center">{gt`Source and weekly timer`}</summary>
                      <p className="pb-2">{gt`${{ quote: announced.quote }} The feed interprets Pacific local time. Announcement timing is not account confirmation.`}</p>
                      <p>
                        {gt`Account weekly timer: `}
                        {date(f.latest.resetsAt)}.
                      </p>
                    </details>
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {news?.status === "loading"
                      ? gt`Checking reset announcements…`
                      : news?.status === "unavailable"
                        ? gt`Reset news unavailable. Using your account's weekly timer.`
                        : gt`No earlier reset announcement available.`}
                  </p>
                )}
              </div>
            </>
          ) : (
            <p className="mt-3 text-xs text-muted-foreground">
              {gt`The reset was observed between `}
              {date(cycle!.last.observedAt)} and {date(cycle!.next!.observedAt)}
              {gt`. The exact reset time was not recorded.`}
            </p>
          )}
        </details>
        {!observed ? (
          <details className="mt-2 min-w-0 border-t border-border/60 open:basis-full">
            <summary className="min-h-8 cursor-pointer content-center text-xs text-muted-foreground hover:text-foreground">{gt`Runway plan`}</summary>
            <UsageRunwayPlanner
              pace={costPace}
              scheduledResetAt={f.latest.resetsAt}
              manualResets={manualResets}
              now={now}
            />
          </details>
        ) : null}
        {resetCheck}
      </div>
    </section>
  );
}
