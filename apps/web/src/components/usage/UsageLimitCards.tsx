import type { ContextMenuItem } from "@t3tools/contracts";
import { activeScheduledCodexReset } from "@t3tools/client-runtime/publicResetHistory";
import { useScheduledPublicReset } from "./useScheduledPublicReset";
import { useGT } from "gt-react";
import { quotaDuration } from "@t3tools/shared/usageQuotaForecast";
import { useNowMinute } from "../../hooks/useNowMinute";
import { type MouseEvent as ReactMouseEvent } from "react";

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
  const scheduled = useScheduledPublicReset();
  const now = Date.parse(useNowMinute() + ":00Z");
  const target = (limit: LimitWindow) =>
    limit.provider === "codex"
      ? activeScheduledCodexReset(
          scheduled,
          Date.parse(limit.canonical?.resetAt ?? limit.samples.at(-1)?.resetsAt ?? ""),
          now,
        )
      : null;
  if (windows.length === 0) return null;

  const openMenu = async (event: ReactMouseEvent, limit: LimitWindow) => {
    event.preventDefault();
    const api = readLocalApi();
    if (!api) return;
    const row = limit.canonical;
    const summary = row === undefined ? limitWindowSummary(limit, now) : null;
    const name = `${LIMIT_PROVIDER_NAMES[limit.provider]} ${limit.label.toLowerCase()}`;
    const planned = target(limit);
    const copyText =
      planned && (row?.percentLeft ?? summary?.remainingPercent) != null
        ? gt`${{ name }} · Thibault · ${{ time: dateTime(planned.reset.scheduledFor) }}`
        : row?.percentLeft != null
          ? `${name}: ${row.percentLeft}% left, resets ${row.resetCentral ?? "at an unknown time"}`
          : summary && !summary.stale
            ? `${name}: ${summary.remainingPercent}% left, resets in ${quotaDuration(summary.resetInMs)} (${new Date(summary.resetsAt).toLocaleString()})`
            : null;
    type Action = "copy" | "chart" | "only";
    const items: ContextMenuItem<Action>[] = [
      { id: "chart", label: gt`Chart this limit`, disabled: !hasReadings(limit) },
      {
        id: "copy",
        label: gt`Copy remaining and reset`,
        icon: "copy",
        disabled: copyText === null,
      },
      {
        id: "only",
        label: gt`Show ${{ provider: LIMIT_PROVIDER_NAMES[limit.provider] }} only`,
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
        () => toastManager.add({ type: "success", title: gt`Copied limit` }),
        () => toastManager.add({ type: "error", title: gt`Could not copy the limit` }),
      );
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={gt`Subscription limits`}
      className="flex min-w-0 flex-wrap gap-1"
    >
      {windows.map((limit) => {
        const row = limit.canonical;
        const summary = row === undefined ? limitWindowSummary(limit, now) : null;
        const selected = limit.key === selectedKey;
        const planned = target(limit);
        const remaining = row
          ? row.percentLeft
          : summary && !summary.stale
            ? summary.remainingPercent
            : null;
        return (
          <button
            key={limit.key}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onSelect(limit.key)}
            onContextMenu={(event) => void openMenu(event, limit)}
            className={cn(
              "inline-flex min-h-10 flex-wrap items-center gap-1.5 rounded-md border px-2 text-xs text-left focus-visible:outline-2 focus-visible:outline-ring",
              selected
                ? "border-foreground/30 bg-muted font-medium"
                : "border-transparent text-muted-foreground hover:bg-muted/50",
            )}
            aria-description={
              planned
                ? gt`Thibault · ${{ time: dateTime(planned.reset.scheduledFor) }}`
                : (row?.resetCentral ?? limit.message ?? undefined)
            }
          >
            <span>
              {LIMIT_PROVIDER_NAMES[limit.provider]} {limit.label}
            </span>
            <span className="tabular-nums">
              {remaining != null ? gt`${{ percent: remaining }}% left` : gt`Not recorded`}
            </span>
            {planned && (
              <span>{gt`Resets in ${{ duration: quotaDuration(planned.ms - now) }}`}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
