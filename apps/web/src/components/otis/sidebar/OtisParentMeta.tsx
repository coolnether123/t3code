import type { OtisNode } from "@t3tools/contracts";
import { fleetParentCost, type fleetRowLabels } from "@t3tools/client-runtime/otis/tree";
import { useGT, useLocale } from "gt-react";
import { Info } from "lucide-react";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../../ui/popover";

function hasParentModel(node: OtisNode) {
  return (
    node.model.trim().toLowerCase() !== "unobserved" &&
    (node.modelEvidence !== null || node.model !== "No model assigned")
  );
}

export function OtisParentTurnDot({ node }: { node: OtisNode }) {
  const gt = useGT();
  return node.state === "running" ? (
    <span
      role="img"
      aria-label={gt`Parent turn running`}
      className="size-2 shrink-0 rounded-full bg-success"
    />
  ) : null;
}

export function useParentCostLabel(node: OtisNode) {
  const gt = useGT();
  const locale = useLocale();
  const cost = fleetParentCost(node);
  return cost.kind === "api-equivalent-t3"
    ? gt`${{
        cost: `â‰ˆ${new Intl.NumberFormat(locale, {
          style: "currency",
          currency: "USD",
          ...(cost.usd >= 1000 ? { notation: "compact", maximumFractionDigits: 1 } : {}),
        }).format(cost.usd)}`,
      }} today`
    : cost.kind === "unpriced"
      ? gt`Unpriced`
      : cost.kind === "no-usage"
        ? gt`No usage today`
        : cost.kind === "unknown"
          ? gt`Unknown`
          : gt`Period unknown`;
}

export function OtisParentMeta({ node, model }: { node: OtisNode; model: string }) {
  const gt = useGT();
  const running = node.sub.running;
  const activity =
    running > 0 ? gt`${{ count: running }} running` : node.state === "running" ? gt`Working` : null;
  const costLabel = useParentCostLabel(node);
  return (
    <span
      data-otis-parent-meta=""
      className="-me-1 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs text-sidebar-foreground/80 tabular-nums"
    >
      <span data-otis-parent-metric="" className="max-w-full truncate">
        {hasParentModel(node) ? model : gt`No model`}
      </span>
      <span data-otis-parent-metric="" className="max-w-full wrap-anywhere">
        {costLabel}
      </span>
      {activity !== null && (
        <span data-otis-parent-metric="" aria-label={activity} className="max-w-full wrap-anywhere">
          {activity}
        </span>
      )}
    </span>
  );
}

export function OtisParentStatus({
  node,
  showFailures = true,
}: {
  node: OtisNode;
  showFailures?: boolean;
}) {
  const gt = useGT();
  const needsYou = node.waiting + node.sub.waiting;
  return (
    <>
      {needsYou > 0 && (
        <span className="whitespace-nowrap rounded-full bg-warning-surface px-1 text-xs font-semibold text-warning-foreground tabular-nums">
          {gt`${{ count: needsYou }} needs you`}
        </span>
      )}
      {showFailures && node.sub.failedUnseen > 0 && (
        <span className="whitespace-nowrap rounded-full bg-error-surface px-1 text-xs font-semibold text-error-foreground tabular-nums">
          <span aria-hidden="true">{gt`${{ count: node.sub.failedUnseen }} failed`}</span>
          <span className="sr-only">
            {gt`${{ count: node.sub.failedUnseen }} failures to dismiss`}
          </span>
        </span>
      )}
    </>
  );
}

export function OtisParentDetails({
  title,
  node,
  labels,
  question,
  descriptionId,
}: {
  title: string;
  node: OtisNode;
  labels: ReturnType<typeof fleetRowLabels>;
  question?: string | undefined;
  descriptionId?: string | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const cost = fleetParentCost(node);
  const currency =
    "usd" in cost
      ? new Intl.NumberFormat(locale, {
          style: "currency",
          currency: "USD",
          maximumFractionDigits: 20,
        }).format(cost.usd)
      : "";
  const costLabels = {
    "api-equivalent-t3": () => gt`API-equivalent estimate today: ${{ cost: currency }}`,
    provider: () => gt`Provider-reported cost: ${{ cost: currency }} (period unknown)`,
    priced: () => gt`Estimated cost: ${{ cost: currency }} (period unknown)`,
    unpriced: () => gt`Unpriced usage today`,
    "no-usage": () => gt`No usage today`,
    unknown: () => gt`Cost unknown`,
  };
  const facts = {
    question,
    modelAndState: `${hasParentModel(node) ? node.model : gt`No model assigned`} Â· ${labels.state || gt`Idle`}`,
    cost: costLabels[cost.kind](),
    estimateNote:
      cost.kind === "api-equivalent-t3" || cost.kind === "priced"
        ? gt`The estimate may exclude unpriced usage.`
        : null,
    running: gt`Running workers: ${{ count: node.sub.running }}`,
    unseen:
      node.sub.failedUnseen > 0
        ? gt`${{ count: node.sub.failedUnseen }} failures to dismiss`
        : null,
    tokens: node.tokens
      ? gt`${{
          tokens: new Intl.NumberFormat(locale).format(node.tokens.total),
        }} tokens today`
      : null,
    queued: node.sub.queued ? gt`${{ count: node.sub.queued }} queued` : null,
    done: node.sub.done === undefined ? null : gt`${{ count: node.sub.done }} done`,
    failed: node.sub.failed
      ? gt`${{ count: node.sub.failed }} failed since the parent started`
      : null,
  };
  return (
    <>
      {descriptionId && (
        <div hidden id={descriptionId}>
          {Object.values(facts).filter(Boolean).join(" Â· ")}
        </div>
      )}
      <Popover>
        <PopoverTrigger
          openOnHover
          data-fleet-action=""
          aria-label={gt`Details for ${{ title }}`}
          className="grid size-6 shrink-0 place-items-center any-pointer-coarse:size-11"
        >
          <Info aria-hidden="true" className="size-3.5 text-muted-foreground" />
        </PopoverTrigger>
        <PopoverPopup side="right" align="start" width="sm" padding="compact" touchBackdrop>
          <PopoverTitle>
            <span className="wrap-anywhere">{title}</span>
          </PopoverTitle>
          <div className="mt-1 space-y-1 text-xs wrap-anywhere text-muted-foreground">
            {Object.entries(facts).map(([key, line]) => line && <div key={key}>{line}</div>)}
          </div>
        </PopoverPopup>
      </Popover>
    </>
  );
}
