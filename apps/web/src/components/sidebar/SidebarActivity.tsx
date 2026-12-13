import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, CircleHelpIcon, HistoryIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useUiStateStore } from "~/uiStateStore";
import {
  SidebarAnswerPopover,
  sidebarWaiting,
  useSidebarAnswerAnchor,
} from "./SidebarAnswerPopover";

const RECENT_CHAT_LIMIT = 8;

function threadKey(thread: EnvironmentThreadShell) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function projectKey(thread: EnvironmentThreadShell) {
  return thread.environmentId + ":" + thread.projectId;
}

function WaitingRow({
  thread,
  waiting,
  selected,
  onOpenChat,
}: {
  thread: EnvironmentThreadShell;
  waiting: NonNullable<ReturnType<typeof sidebarWaiting>>;
  selected: boolean;
  onOpenChat: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const answer = useSidebarAnswerAnchor(true);
  return (
    <li className="min-w-0">
      <button
        type="button"
        aria-current={selected ? "page" : undefined}
        aria-haspopup="dialog"
        aria-expanded={answer.anchor !== null}
        className={cn(
          "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-start outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected && "bg-sidebar-row-active",
        )}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") answer.open(event.currentTarget);
        }}
        onPointerLeave={answer.scheduleClose}
        onFocus={(event) => answer.open(event.currentTarget)}
        onBlur={answer.scheduleClose}
        onKeyDown={answer.onRowKeyDown}
        onClick={() => onOpenChat(scopeThreadRef(thread.environmentId, thread.id))}
      >
        <CircleHelpIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
        <span className="min-w-0">
          <span className="block truncate text-xs font-medium">{thread.title}</span>
          <span className="line-clamp-2 text-xs wrap-anywhere text-muted-foreground">
            {waiting.text ?? gt`Open the chat to review the request.`}
          </span>
        </span>
      </button>
      {answer.anchor ? (
        <SidebarAnswerPopover
          key={waiting.id}
          anchor={answer}
          thread={thread}
          waiting={waiting}
          onOpenChat={onOpenChat}
        />
      ) : null}
    </li>
  );
}

export function SidebarWaiting({
  threads,
  projectNames,
  projects,
  selectedThreadKey,
  onOpenChat,
}: {
  threads: readonly EnvironmentThreadShell[];
  projectNames: ReadonlyMap<string, string>;
  projects: ReadonlyMap<string, { title: string }>;
  selectedThreadKey: string | null;
  onOpenChat: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const waitingProjects = new Map<
    string,
    Array<{
      thread: EnvironmentThreadShell;
      waiting: NonNullable<ReturnType<typeof sidebarWaiting>>;
    }>
  >();
  for (const thread of threads) {
    if (thread.deletedAt || thread.archivedAt) continue;
    const key = projectKey(thread);
    const waiting = sidebarWaiting(thread);
    if (waiting && !thread.snoozedUntil) {
      const group = waitingProjects.get(key);
      if (group) group.push({ thread, waiting });
      else waitingProjects.set(key, [{ thread, waiting }]);
    }
  }
  const waitingLabel = gt`Waiting on you`;
  if (waitingProjects.size === 0) return null;

  return (
    <section aria-label={waitingLabel} className="mb-2">
      <h2 className="px-2 py-1 text-xs font-medium text-sidebar-foreground">{waitingLabel}</h2>
      {Array.from(waitingProjects, ([key, group]) => (
        <div key={key} className="mt-1">
          <h3 className="truncate px-2 text-xs text-muted-foreground">
            {projectNames.get(key) ?? projects.get(key)?.title ?? gt`Project`}
          </h3>
          <ul className="mt-0.5">
            {group.map(({ thread, waiting }) => (
              <WaitingRow
                key={threadKey(thread)}
                thread={thread}
                waiting={waiting}
                selected={threadKey(thread) === selectedThreadKey}
                onOpenChat={onOpenChat}
              />
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

export function SidebarRecent({
  threads,
  selectedThreadKey,
  onOpenChat,
}: {
  threads: readonly EnvironmentThreadShell[];
  selectedThreadKey: string | null;
  onOpenChat: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const visits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const recent: Array<{ thread: EnvironmentThreadShell; at: number }> = [];
  for (const thread of threads) {
    if (thread.deletedAt || thread.archivedAt) continue;
    const visitedAt = visits[threadKey(thread)];
    const at = visitedAt ? Date.parse(visitedAt) : 0;
    if (at > 0) recent.push({ thread, at });
  }
  recent.sort((left, right) => right.at - left.at);
  const recentLabel = gt`Recent chats`;
  if (recent.length === 0) return null;

  return (
    <details open className="group/recent mb-2" aria-label={recentLabel}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-sidebar-foreground hover:bg-sidebar-row-hover">
        <ChevronDownIcon aria-hidden className="size-3 -rotate-90 group-open/recent:rotate-0" />
        <HistoryIcon aria-hidden className="size-3.5 text-muted-foreground" />
        {recentLabel}
      </summary>
      <ul className="mt-0.5">
        {recent.slice(0, RECENT_CHAT_LIMIT).map(({ thread }) => {
          const key = threadKey(thread);
          return (
            <li key={key}>
              <button
                type="button"
                aria-current={key === selectedThreadKey ? "page" : undefined}
                className={cn(
                  "block w-full truncate rounded-md px-2 py-1.5 text-start text-xs outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  key === selectedThreadKey && "bg-sidebar-row-active",
                )}
                onClick={() => onOpenChat(scopeThreadRef(thread.environmentId, thread.id))}
              >
                {thread.title}
              </button>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
