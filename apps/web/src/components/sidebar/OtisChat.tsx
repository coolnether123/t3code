import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

const EMPTY_OTIS_THREAD_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("otis-chat-thread:empty"),
);

interface OtisStatusPresentation {
  readonly label: string;
  readonly dotClassName: string;
  readonly textClassName: string;
  readonly pillClassName?: string;
  readonly pulse?: boolean;
}

export function resolveOtisStatusPresentation(
  status: ThreadListStatus,
  gt: ReturnType<typeof useGT>,
): OtisStatusPresentation {
  switch (status) {
    case "working":
    case "preparing":
      return {
        label: gt({ context: "Otis sidebar live status" })`Working`,
        dotClassName: "bg-info",
        textClassName: "text-info-foreground font-medium",
        pillClassName: "bg-info/12",
        pulse: true,
      };
    case "approval":
      return {
        label: gt({ context: "Otis sidebar live status" })`Approval`,
        dotClassName: "bg-warning",
        textClassName: "text-warning-foreground font-medium",
        pillClassName: "bg-warning/15",
      };
    case "input":
      return {
        label: gt({ context: "Otis sidebar live status" })`Needs input`,
        dotClassName: "bg-warning",
        textClassName: "text-warning-foreground font-medium",
        pillClassName: "bg-warning/15",
      };
    case "action":
      return {
        label: gt({ context: "Otis sidebar live status" })`Needs you`,
        dotClassName: "bg-primary",
        textClassName: "text-primary font-medium",
        pillClassName: "bg-primary/12",
      };
    case "request":
      return {
        label: gt({ context: "Otis sidebar live status" })`Request`,
        dotClassName: "bg-guest",
        textClassName: "text-guest-foreground font-medium",
        pillClassName: "bg-guest/15",
      };
    case "waiting":
      return {
        label: gt({ context: "Otis sidebar live status" })`Waiting`,
        dotClassName: "bg-muted-foreground/70",
        textClassName: "text-muted-foreground",
      };
    case "failed":
      return {
        label: gt({ context: "Otis sidebar live status" })`Error`,
        dotClassName: "bg-destructive",
        textClassName: "text-destructive font-medium",
        pillClassName: "bg-destructive/12",
      };
    case "limited":
      return {
        label: gt({ context: "Otis sidebar live status" })`Limited`,
        dotClassName: "bg-warning",
        textClassName: "text-warning-foreground font-medium",
        pillClassName: "bg-warning/15",
      };
    case "connecting":
      return {
        label: gt({ context: "Otis sidebar live status" })`Connecting`,
        dotClassName: "bg-muted-foreground/60",
        textClassName: "text-muted-foreground",
      };
    case "reconnecting":
      return {
        label: gt({ context: "Otis sidebar live status" })`Reconnecting`,
        dotClassName: "bg-muted-foreground/60",
        textClassName: "text-muted-foreground",
      };
    case "offline":
      return {
        label: gt({ context: "Otis sidebar live status" })`Offline`,
        dotClassName: "bg-muted-foreground/60",
        textClassName: "text-muted-foreground",
      };
    case "ready":
      return {
        label: gt({ context: "Otis sidebar live status" })`Idle`,
        dotClassName: "bg-muted-foreground/40",
        textClassName: "text-muted-foreground/75",
      };
  }
}

export function OtisChat({
  environmentId,
  isActive = false,
  thread,
  onOpen,
  onResolvedThreadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly isActive?: boolean;
  readonly thread?: EnvironmentThreadShell | null;
  readonly onOpen: (threadId: ThreadId) => void;
  readonly onResolvedThreadId?: (threadId: ThreadId | null) => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(serverEnvironment.openOtis.permissionAtom(environmentId));
  const open = useAtomCommand(serverEnvironment.openOtis);
  const [resolvedThreadId, setResolvedThreadId] = useState<ThreadId | null>(null);
  const [missing, setMissing] = useState(false);
  const [pending, setPending] = useState(false);

  const effectiveResolvedThreadId = allowed ? resolvedThreadId : null;
  const liveShell = useAtomValue(
    thread === undefined && effectiveResolvedThreadId !== null
      ? environmentThreadShells.threadShellAtom(
          scopeThreadRef(environmentId, effectiveResolvedThreadId),
        )
      : EMPTY_OTIS_THREAD_ATOM,
  );
  const otisThread = thread !== undefined ? thread : liveShell;
  const status = otisThread !== null ? resolveThreadListRowStatus(otisThread) : null;
  const statusPresentation = status !== null ? resolveOtisStatusPresentation(status, gt) : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server-pinned Otis #1 thread ID for this environment so the sidebar can hide it
  useEffect(() => {
    if (!allowed) {
      onResolvedThreadId?.(null);
      return;
    }
    let cancelled = false;
    void open({ environmentId, input: { create: false } }).then((result) => {
      if (!cancelled && result._tag === "Success") {
        setResolvedThreadId(result.value);
        onResolvedThreadId?.(result.value);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [allowed, environmentId, onResolvedThreadId, open]);

  async function select(create: boolean) {
    setPending(true);
    try {
      const result = await open({ environmentId, input: { create } });
      if (result._tag === "Success") {
        setResolvedThreadId(result.value);
        onResolvedThreadId?.(result.value);
        setMissing(result.value === null);
        if (result.value !== null) onOpen(result.value);
      }
    } finally {
      setPending(false);
    }
  }
  if (!allowed) return null;
  return (
    <div className="px-1 pb-1">
      <button
        type="button"
        disabled={pending}
        aria-current={isActive ? "page" : undefined}
        className={cn(
          "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium hover:bg-accent",
          isActive && "bg-accent text-accent-foreground",
        )}
        onClick={() => void select(false)}
      >
        <span className="truncate">{gt`Otis #1`}</span>
        {status !== null && statusPresentation !== null && (
          <span
            data-otis-status={status}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-full px-1.5 py-0.5 text-2xs leading-none",
              statusPresentation.pillClassName,
              statusPresentation.textClassName,
            )}
          >
            <span
              aria-hidden
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                statusPresentation.dotClassName,
                statusPresentation.pulse && "motion-safe:animate-pulse",
              )}
            />
            <span>{statusPresentation.label}</span>
          </span>
        )}
      </button>
      {missing && (
        <div className="space-y-2 p-2 text-xs">
          <p>{gt`Create an Otis #1 chat in A:\\Dev with full access?`}</p>
          <Button
            size="sm"
            disabled={pending}
            onClick={() => void select(true)}
          >{gt`Create chat`}</Button>
          <Button size="sm" variant="ghost" onClick={() => setMissing(false)}>{gt`Cancel`}</Button>
        </div>
      )}
    </div>
  );
}
