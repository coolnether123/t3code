import type { ContextMenuItem } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { quotaDuration } from "@t3tools/shared/usageQuotaForecast";
import { useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";

import { namedClipboardTarget, writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { readLocalApi } from "~/localApi";
import { cn } from "~/lib/utils";
import { toastManager } from "../ui/toast";
import {
  hasReadings,
  LIMIT_PROVIDER_NAMES,
  limitWindowSummary,
  type LimitProvider,
  type LimitWindow,
} from "./usageLimitWindows";

const dateTime = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });

/**
 * One card per subscription limit. Selecting a card charts that limit below;
 * right-click copies its numbers or narrows the page to its provider.
 */
export function UsageLimitCards({
  windows,
  selectedKey,
  onSelect,
  onShowOnly,
}: {
  readonly windows: readonly LimitWindow[];
  readonly selectedKey: string | undefined;
  readonly onSelect: (key: string) => void;
  readonly onShowOnly: (provider: LimitProvider) => void;
}) {
  const gt = useGT();
  const [now, setNow] = useState(Date.now);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep displayed limit times in step with the clock.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  if (windows.length === 0) return null;

  const openMenu = async (event: ReactMouseEvent, limit: LimitWindow) => {
    event.preventDefault();
    const api = readLocalApi();
    if (!api) return;
    const row = limit.canonical;
    const summary = row === undefined ? limitWindowSummary(limit, now) : null;
    const name = `${LIMIT_PROVIDER_NAMES[limit.provider]} ${limit.label.toLowerCase()}`;
    const copyText =
      row?.percentLeft != null
        ? `${name}: ${row.percentLeft}% left, resets ${row.resetCentral ?? "at an unknown time"}`
        : summary && !summary.stale
          ? `${name}: ${summary.remainingPercent}% left, resets in ${quotaDuration(summary.resetInMs)} (${new Date(summary.resetsAt).toLocaleString()})`
          : null;
    type Action = "copy" | "chart" | "only";
    const items: ContextMenuItem<Action>[] = [
      { id: "chart", label: gt("Chart this limit"), disabled: !hasReadings(limit) },
      {
        id: "copy",
        label: gt("Copy remaining and reset"),
        icon: "copy",
        disabled: copyText === null,
      },
      {
        id: "only",
        label: gt("Show {provider} only", { provider: LIMIT_PROVIDER_NAMES[limit.provider] }),
        separatorBefore: true,
      },
    ];
    let action: Action | null = null;
    try {
      action = await api.contextMenu.show(items, { x: event.clientX, y: event.clientY });
    } catch {
      return;
    }
    if (action === "chart") onSelect(limit.key);
    else if (action === "only") onShowOnly(limit.provider);
    else if (action === "copy" && copyText !== null) {
      await writeTextToClipboard(copyText, namedClipboardTarget("limit")).then(
        () => toastManager.add({ type: "success", title: gt("Copied limit") }),
        () => toastManager.add({ type: "error", title: gt("Could not copy the limit") }),
      );
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={gt("Subscription limits")}
      className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(11rem,1fr))]"
    >
      {windows.map((limit) => {
        const row = limit.canonical;
        const summary = row === undefined ? limitWindowSummary(limit, now) : null;
        const selected = limit.key === selectedKey;
        const behind = (summary?.paceDelta ?? 0) > 0;
        return (
          <button
            key={limit.key}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onSelect(limit.key)}
            onContextMenu={(event) => void openMenu(event, limit)}
            className={cn(
              "flex min-h-24 flex-col items-start gap-1 rounded-lg border bg-card/20 p-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring",
              selected ? "border-foreground/40 bg-muted/30" : "border-border/60",
            )}
          >
            <span className="flex w-full items-baseline justify-between gap-2 text-2xs text-muted-foreground">
              <span>{LIMIT_PROVIDER_NAMES[limit.provider]}</span>
              <span className="truncate">{limit.label}</span>
            </span>
            {row ? (
              <>
                <span className="text-base tabular-nums">
                  {row.percentLeft === null
                    ? row.message
                    : gt("{percent}% left", { percent: row.percentLeft })}
                </span>
                {row.resetCentral && (
                  <span className="text-2xs text-muted-foreground">
                    {gt("Resets {time}", { time: row.resetCentral })}
                  </span>
                )}
                {row.pace?.pointsFromPace != null && (
                  <span className="text-2xs tabular-nums">
                    {gt("{points} pts {verdict}", {
                      points: Math.abs(row.pace.pointsFromPace).toFixed(1),
                      verdict: row.pace.verdict,
                    })}
                  </span>
                )}
              </>
            ) : summary && !summary.stale ? (
              <>
                <span className="text-2xl font-medium tabular-nums tracking-tight">
                  {summary.remainingPercent}%
                  <span className="ms-1 text-xs font-normal text-muted-foreground">
                    <T>left</T>
                  </span>
                </span>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {gt("Resets in {duration}", { duration: quotaDuration(summary.resetInMs) })}
                </span>
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 text-3xs tabular-nums",
                    behind
                      ? "bg-error/10 text-error-foreground"
                      : "bg-success/10 text-success-foreground",
                  )}
                >
                  <T>
                    <Var>{Math.abs(summary.paceDelta).toFixed(1)}</Var> pts{" "}
                    <Var>{behind ? "behind" : "ahead"}</Var>
                  </T>
                </span>
              </>
            ) : (
              <>
                <span className="text-base text-muted-foreground">
                  <T>Not recorded</T>
                </span>
                <span className="line-clamp-2 text-2xs text-muted-foreground">
                  {summary?.stale
                    ? gt("Stale since {time}", { time: dateTime(summary.observedAt) })
                    : (limit.message ?? gt("Waiting for the first reading."))}
                </span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}
