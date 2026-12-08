import { FleetTitle, useFleetTitle } from "./FleetTitle";
import { useGT } from "gt-react";
import { randomUUID } from "~/lib/utils";
import type { OtisNode } from "@t3tools/contracts";
import { ChevronDown, ChevronRight, Check, Clock3, Play, X, Square } from "lucide-react";
import type { fleetRowLabels } from "@t3tools/client-runtime/otis/tree";
import { useRelativeTimeState } from "~/hooks/useRelativeTimeState";
import { useOtisRowMenu } from "./useOtisRowMenu";
import { runFleetAction } from "./fleetData";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { memo, useId, useRef, useState, type ReactNode } from "react";

import {
  OtisParentDetails,
  OtisParentMeta,
  OtisParentStatus,
  OtisParentTurnDot,
  useParentCostLabel,
} from "./OtisParentMeta";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

interface Props extends ReturnType<typeof fleetRowLabels> {
  node: OtisNode;
  depth: number;
  narrow: boolean;
  bulkDismiss: boolean;
  expanded: boolean;
  childCount: number;
  question?: string | undefined;
  onExpand: (id: string) => void;
  onOpen: (node: OtisNode) => void;
}

function StateMark({ node, label }: { node: OtisNode; label: string }) {
  const gt = useGT();
  const Icon =
    node.state === "failed"
      ? X
      : node.state === "done"
        ? Check
        : node.state === "stopped"
          ? Square
          : null;
  if (!node.waiting && Icon)
    return (
      <Icon
        aria-label={label}
        className={node.state === "failed" ? "size-3 text-destructive" : "size-3"}
      />
    );
  const color = node.waiting
    ? "bg-warning"
    : node.state === "running"
      ? "bg-success"
      : node.state === "idle"
        ? "bg-muted-foreground/70"
        : "border border-muted-foreground";
  return (
    <span
      role="img"
      aria-label={node.waiting ? gt`Needs you` : label || gt`Idle`}
      className={`mx-0.5 size-2 shrink-0 rounded-full ${color}`}
    />
  );
}

function useOtisRowDetail(node: OtisNode, labels: ReturnType<typeof fleetRowLabels>) {
  const gt = useGT();
  const lane = node.kind === "lane";
  const counts = [
    { Icon: Play, count: node.sub.running, label: gt`${{ count: node.sub.running }} running` },
    { Icon: Clock3, count: node.sub.queued, label: gt`${{ count: node.sub.queued }} queued` },
    {
      Icon: X,
      count: node.sub.failedUnseen,
      label: gt`${{ count: node.sub.failedUnseen }} failed`,
    },
  ].filter(({ count }) => lane && (count ?? 0) > 0);
  const doneCount = node.sub.done ?? 0;
  const done =
    lane && doneCount > 0
      ? { Icon: Check, count: doneCount, label: gt`${{ count: doneCount }} done` }
      : null;
  const age = useRelativeTimeState(lane ? null : (node.endedAt ?? node.startedAt));
  const elapsed = age.status === "relative" ? (node.endedAt ? age.label : age.value) : null;
  const state = [
    labels.model.trim().toLowerCase() === "unobserved" ? null : labels.model,
    counts.length || done ? null : node.waiting ? gt`Needs you` : labels.state || gt`Idle`,
    elapsed,
  ]
    .filter(Boolean)
    .join(" · ");
  const full = [state, ...counts.map(({ label }) => label), done?.label]
    .filter(Boolean)
    .join(" · ");
  return { counts, done, state, full };
}

function CountChip({ Icon, count, label }: ReturnType<typeof useOtisRowDetail>["counts"][number]) {
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums" aria-label={label}>
      <Icon aria-hidden="true" className="size-2.5" />
      <span aria-hidden="true">{count}</span>
    </span>
  );
}

function RowMeta({
  node,
  labels,
  detail,
}: {
  node: OtisNode;
  labels: ReturnType<typeof fleetRowLabels>;
  detail: ReturnType<typeof useOtisRowDetail>;
}) {
  const gt = useGT();
  const parentCost = useParentCostLabel(node);
  const cost =
    node.costSource !== "api-equivalent-t3" || node.costUsd == null
      ? node.kind === "lane"
        ? parentCost // oxlint-disable-next-line t3code/no-em-dash-copy -- Specified missing-value glyph in the cost column.
        : "—"
      : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(node.costUsd);
  const tokens = node.tokens && labels.tokens;
  const metrics = [cost, tokens].filter(Boolean).join(" · ");
  const full = [
    node.kind === "lane" ? parentCost : cost,
    tokens && (node.kind === "lane" ? gt`${{ tokens }} today` : tokens),
  ]
    .filter(Boolean)
    .join(" · ");
  const hasCounts = detail.counts.length > 0 || detail.done !== null;
  const state = detail.state ? (
    <span className={hasCounts ? "min-w-[3ch] flex-1 truncate" : "min-w-0 flex-1 truncate"}>
      {detail.state}
    </span>
  ) : null;
  return (
    <SharedTooltipTrigger
      render={
        <span
          className={
            hasCounts
              ? "flex h-4 min-w-0 flex-wrap content-start items-center gap-x-1 overflow-clip whitespace-nowrap text-xs leading-4 text-muted-foreground"
              : "flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
          }
        />
      }
      label={[detail.full, full].filter(Boolean).join("\n")}
      className="whitespace-pre-line"
    >
      {detail.counts.map((chip) => (
        <CountChip key={chip.label} {...chip} />
      ))}
      {hasCounts ? null : state}
      <span
        className="ml-auto shrink-0 whitespace-nowrap tabular-nums"
        aria-label={gt`API-equivalent cost and tokens: ${{ metrics: full }}`}
      >
        {metrics}
      </span>
      {detail.done && <CountChip {...detail.done} />}
      {hasCounts ? state : null}
    </SharedTooltipTrigger>
  );
}

export function OtisRowMeta({
  node,
  labels,
}: {
  node: OtisNode;
  labels: ReturnType<typeof fleetRowLabels>;
}) {
  const detail = useOtisRowDetail(node, labels);
  return node.kind === "lane" ? (
    <OtisParentMeta node={node} model={labels.model} />
  ) : (
    <RowMeta node={node} labels={labels} detail={detail} />
  );
}

export const OtisTreeRow = memo(function OtisTreeRow({
  node,
  depth,
  narrow,
  bulkDismiss,
  expanded,
  childCount,
  question,
  onExpand,
  onOpen,
  ...labels
}: Props) {
  const gt = useGT();
  const lane = node.kind === "lane";
  const detailsId = useId();
  const branch = !node.settled && (node.sub.nodes > 0 || childCount > 0);
  const environmentId = usePrimaryEnvironmentId();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<{ type: "seen" | "retry"; id: string } | null>(null);
  const fleetTitle = useFleetTitle(node);
  const title = lane ? fleetTitle || labels.title : question || fleetTitle || labels.title;
  const failedAt = node.state === "failed" ? (node.endedAt ?? node.observedAt) : null;
  const failureAge = useRelativeTimeState(failedAt);
  const retryWindowMs = 24 * 60 * 60 * 1000;
  const canRetry =
    node.kind === "run" &&
    labels.model !== "Neon" &&
    failureAge.status === "relative" &&
    failureAge.elapsedMs < retryWindowMs;
  async function runAction(type: "retry" | "seen") {
    if (!environmentId || sending) return;
    if (
      type === "retry" &&
      (!canRetry || failedAt === null || Date.now() - Date.parse(failedAt) >= retryWindowMs)
    )
      return;
    setSending(true);
    setError("");
    if (attempt.current?.type !== type) attempt.current = { type, id: randomUUID() };
    const requestId = attempt.current.id;
    await (async () => runFleetAction(environmentId, { type, nodeId: node.id, requestId }))()
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : gt`Otis could not confirm the action.`);
      })
      .finally(() => setSending(false));
  }
  const menu = useOtisRowMenu({ node, environmentId, onOpen, canRetry, onWorkerAction: runAction });
  const action = node.chat ? () => onOpen(node) : branch ? () => onExpand(node.id) : undefined;
  const detail = useOtisRowDetail(node, labels);
  const dismissible = !bulkDismiss && node.state === "failed" && !node.seenAt;
  const name = (
    <span
      className={
        lane ? "flex min-w-0 items-center gap-1 pe-6" : "flex min-w-0 items-center gap-1.5"
      }
    >
      {lane ? <OtisParentTurnDot node={node} /> : <StateMark node={node} label={labels.state} />}
      <FleetTitle title={title} detail={detail.full} />
      {lane && <OtisParentStatus node={node} showFailures={false} />}
      {branch && !expanded && !lane && childCount > 0 && (
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{childCount}</span>
      )}
    </span>
  );
  const meta = <RowMeta node={node} labels={labels} detail={detail} />;
  const open = (content: ReactNode) =>
    action ? (
      <button
        data-fleet-action=""
        className="min-w-0 flex-1 text-left"
        aria-haspopup="menu"
        aria-describedby={lane ? detailsId : undefined}
        onClick={action}
      >
        {content}
      </button>
    ) : (
      <div
        tabIndex={0}
        className="min-w-0 flex-1 focus-visible:outline-2 focus-visible:outline-ring"
      >
        {content}
      </div>
    );
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <>
      <div
        {...menu}
        data-fleet-row=""
        className={`relative flex min-w-0 items-center gap-1 rounded-md px-2 min-h-11 select-none [-webkit-touch-callout:none] ${lane ? "py-1" : ""}`}
        style={{ paddingInlineStart: 8 + (narrow ? 0 : Math.min(depth, 4) * 12) }}
      >
        {branch ? (
          <button
            data-fleet-action=""
            className="grid w-6 shrink-0 place-items-center self-stretch"
            aria-label={
              expanded ? gt`Collapse ${{ title: node.title }}` : gt`Expand ${{ title: node.title }}`
            }
            aria-expanded={expanded}
            onClick={() => onExpand(node.id)}
          >
            <Chevron size={14} />
          </button>
        ) : (
          !lane && <span className="w-6 shrink-0" aria-hidden="true" />
        )}
        {dismissible ? (
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-baseline gap-2">
              {open(name)}
              <div className="flex shrink-0 gap-2 text-xs">
                {canRetry && (
                  <button
                    data-fleet-action=""
                    className="min-h-0!"
                    disabled={sending}
                    onClick={() => void runAction("retry")}
                  >
                    {gt`Retry`}
                  </button>
                )}
                <button
                  data-fleet-action=""
                  className="min-h-0!"
                  disabled={sending}
                  onClick={() => void runAction("seen")}
                >
                  {gt`Dismiss`}
                </button>
              </div>
            </div>
            {meta}
          </div>
        ) : (
          open(
            <>
              {name}
              {meta}
            </>,
          )
        )}
        {lane && (
          <div className="absolute end-2 top-0.5">
            <OtisParentDetails
              node={node}
              labels={labels}
              title={title}
              question={question}
              descriptionId={action ? detailsId : undefined}
            />
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="px-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </>
  );
});
