import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type EnvironmentMachineKind,
  isDelegatedAppThread,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  BellRingIcon,
  CheckIcon,
  CircleAlertIcon,
  MessageCircleQuestionIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { cn } from "../../lib/utils";
import { useQuietThreadShells } from "../../state/entities";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { QuickAnswerBody, sidebarWaiting, type SidebarWaiting } from "../sidebar/QuickAnswerBody";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

const INITIAL_VISIBLE_COUNT = 6;

interface NeedsYouItem {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  readonly status: ThreadListStatus;
  readonly waiting: SidebarWaiting | null;
  readonly priority: 0 | 1 | 2;
  readonly requestId: string | null;
}

function resolvePriority(
  status: ThreadListStatus,
  waiting: SidebarWaiting | null,
): 0 | 1 | 2 | null {
  if (status === "approval") return 0;
  if (
    status === "input" ||
    status === "action" ||
    status === "request" ||
    waiting?.kind === "message"
  ) {
    return 1;
  }
  if (status === "failed" || status === "limited") return 2;
  return null;
}

export function selectTodayNeedsYouItems(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly nowMs: number;
}): ReadonlyArray<NeedsYouItem> {
  const candidates: NeedsYouItem[] = [];
  for (const thread of input.threads) {
    if (thread.archivedAt !== null || thread.source.deletedAt !== null) continue;
    if (
      thread.settledOverride === "settled" ||
      (thread.settledAt !== null && thread.settledOverride !== "active")
    ) {
      continue;
    }
    if (thread.snoozedUntil !== null) {
      const snoozedUntilMs = Date.parse(thread.snoozedUntil);
      if (!Number.isNaN(snoozedUntilMs) && snoozedUntilMs > input.nowMs) continue;
    }
    if (
      isDelegatedAppThread(thread.source) ||
      isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        input.delegatedUnderParent,
      )
    ) {
      continue;
    }
    const status = resolveThreadListStatus(thread);
    const waiting = sidebarWaiting(thread);
    const priority = resolvePriority(status, waiting);
    if (priority === null) continue;
    if (priority === 2 && thread.source.createdBy !== "user" && thread.pinnedAt === null) {
      continue;
    }
    const requestId =
      thread.source.pendingRuntimeRequest?.id ??
      (waiting?.kind === "request" ? (waiting.id ?? null) : null);
    candidates.push({
      key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
      status,
      waiting,
      priority,
      requestId,
    });
  }

  candidates.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority;
    return Date.parse(right.thread.updatedAt) - Date.parse(left.thread.updatedAt);
  });

  const seenRequests = new Set<string>();
  const deduped: NeedsYouItem[] = [];
  for (const item of candidates) {
    if (item.requestId !== null) {
      if (seenRequests.has(item.requestId)) continue;
      seenRequests.add(item.requestId);
    }
    deduped.push(item);
  }
  return deduped;
}

function statusPillMeta(
  status: ThreadListStatus,
  waiting: SidebarWaiting | null,
  gt: ReturnType<typeof useGT>,
): {
  readonly label: string;
  readonly variant: "warning" | "error" | "info" | "secondary";
} {
  if (status === "approval") {
    return { label: gt`Approval`, variant: "warning" };
  }
  if (status === "input") {
    return { label: gt`Needs input`, variant: "warning" };
  }
  if (status === "action") {
    return { label: gt`Needs you`, variant: "info" };
  }
  if (status === "request") {
    return { label: gt`Guest request`, variant: "info" };
  }
  if (status === "limited") {
    return { label: gt`Limited`, variant: "warning" };
  }
  if (status === "failed") {
    return { label: gt`Failed`, variant: "error" };
  }
  if (waiting?.kind === "message") {
    return { label: gt`Question`, variant: "info" };
  }
  return { label: gt`Needs attention`, variant: "secondary" };
}

function NeedsYouCard({
  item,
  hostLabel,
  machineKind,
  onOpen,
}: {
  readonly item: NeedsYouItem;
  readonly hostLabel: string;
  readonly machineKind: EnvironmentMachineKind | undefined;
  readonly onOpen: (ref: ScopedThreadRef) => unknown;
}) {
  const gt = useGT();
  const { thread, status, waiting } = item;
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const settleThread = useOrchestrationCommand(threadEnvironment.settle);
  const [settling, setSettling] = useState(false);
  const pill = statusPillMeta(status, waiting, gt);
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const fallbackDetail =
    waiting === null ? (thread.runtime?.lastError ?? thread.source.lastError ?? null) : null;

  const handleSettle = async () => {
    if (settling) return;
    setSettling(true);
    try {
      await settleThread({
        environmentId: thread.environmentId,
        input: { threadId: thread.id },
      });
    } finally {
      setSettling(false);
    }
  };

  return (
    <article
      data-needs-you-card={item.key}
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 shadow-2xs wrap-anywhere",
        status === "approval"
          ? "border-warning/50"
          : status === "failed"
            ? "border-destructive/40"
            : "border-border",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" size="sm">
              {machineKind ? (
                <EnvironmentMachineIcon aria-hidden kind={machineKind} className="size-3" />
              ) : null}
              <span>{hostLabel}</span>
            </Badge>
            <Badge variant={pill.variant} size="sm">
              {status === "approval" ? (
                <ShieldAlertIcon aria-hidden className="size-3" />
              ) : status === "failed" || status === "limited" ? (
                <CircleAlertIcon aria-hidden className="size-3" />
              ) : (
                <MessageCircleQuestionIcon aria-hidden className="size-3" />
              )}
              <span>{pill.label}</span>
            </Badge>
            {!canOperate && waiting !== null ? (
              <Badge variant="secondary" size="sm">
                {gt`Read-only`}
              </Badge>
            ) : null}
          </div>
          <h3 className="text-sm leading-snug font-semibold text-foreground">{thread.title}</h3>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {canOperate ? (
            <Button
              variant="ghost"
              size="sm"
              className="min-h-11 shrink-0 sm:min-h-9"
              disabled={settling}
              onClick={() => void handleSettle()}
            >
              <CheckIcon aria-hidden className="size-3.5" />
              <span>{gt`Settle`}</span>
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            className="min-h-11 shrink-0 sm:min-h-9"
            onClick={() => void onOpen(ref)}
          >
            <span>{gt`Open chat`}</span>
            <ArrowUpRightIcon aria-hidden className="size-3.5" />
          </Button>
        </div>
      </div>

      {waiting !== null ? (
        <QuickAnswerBody
          thread={thread}
          waiting={waiting}
          touchFriendly
          showOpenChatFallback={false}
          onOpenChat={onOpen}
        />
      ) : fallbackDetail ? (
        <p className="line-clamp-3 text-sm text-muted-foreground">{fallbackDetail}</p>
      ) : null}
    </article>
  );
}

export function TodayNeedsYou({
  primaryEnvironmentId: explicitPrimaryEnvironmentId,
  onOpen,
}: {
  readonly primaryEnvironmentId?: EnvironmentId | null;
  readonly onOpen: (ref: ScopedThreadRef) => unknown;
}) {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useAtomValue(environmentThreadShells.delegatedUnderParentAtom);
  const identities = useEnvironmentIdentities();
  const machineById = useEnvironmentMachines();
  const hookPrimaryId = usePrimaryEnvironmentId();
  const primaryEnvironmentId = explicitPrimaryEnvironmentId ?? hookPrimaryId;
  const [expanded, setExpanded] = useState(false);

  const nowMinute = useNowMinute();
  const labelById = new Map(identities.map((entry) => [entry.environmentId, entry.label]));
  const items = selectTodayNeedsYouItems({
    threads,
    delegatedUnderParent,
    nowMs: Date.parse(`${nowMinute}:00.000Z`),
  });

  if (items.length === 0) return null;

  const visibleItems = expanded ? items : items.slice(0, INITIAL_VISIBLE_COUNT);
  const hiddenCount = items.length - visibleItems.length;

  const resolveHostLabel = (environmentId: EnvironmentId) => {
    const label = labelById.get(environmentId)?.trim();
    if (environmentId === primaryEnvironmentId) {
      if (!label || label === "This computer" || label === "Primary" || label === "Local") {
        return gt`PC`;
      }
      return label;
    }
    return label || String(environmentId);
  };

  return (
    <section
      aria-label={gt`Needs you`}
      className="space-y-3 rounded-2xl border border-warning/35 bg-warning/5 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="inline-flex items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
          <BellRingIcon aria-hidden className="size-4 text-warning-foreground" />
          <span>{gt`Needs you`}</span>
          <span
            data-needs-you-count={items.length}
            className="rounded-full bg-warning/20 px-2 py-0.5 text-2xs font-semibold text-warning-foreground tabular-nums"
          >
            {items.length}
          </span>
        </h2>
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {visibleItems.map((item) => (
          <NeedsYouCard
            key={item.key}
            item={item}
            hostLabel={resolveHostLabel(item.thread.environmentId)}
            machineKind={machineById.get(item.thread.environmentId)}
            onOpen={onOpen}
          />
        ))}
      </div>
      {hiddenCount > 0 ? (
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-9"
            onClick={() => setExpanded(true)}
          >
            {gt`Show all (${{ count: items.length }})`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
