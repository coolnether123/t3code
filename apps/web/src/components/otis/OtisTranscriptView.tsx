import { Link } from "@tanstack/react-router";
import { EnvironmentId as EnvId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useGT } from "gt-react";
import type { EnvironmentId, OtisNode, OtisTailInput, OtisTailPage } from "@t3tools/contracts";
import { createOtisTreeAtoms } from "@t3tools/client-runtime/state/otis-tree";
import * as Effect from "effect/Effect";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { connectionAtomRuntime } from "~/connection/runtime";
import { isElectron } from "~/env";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { usePrimaryEnvironmentId } from "~/state/environments";
import ChatMarkdown from "../ChatMarkdown";
import { ComposerPrimaryActions } from "../chat/ComposerPrimaryActions";
import { ComposerSurface } from "../chat/ComposerSurface";
import { MESSAGE_HEADING_LEVEL } from "../chat/TimelineRowParts";
import { WorkLogButton, WorkLogList, WorkLogRow } from "../chat/WorkLog";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import * as Schema from "effect/Schema";
import { writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { randomUUID } from "~/lib/utils";
import { readWorkerNodes, runFleetAction, useFleet } from "./sidebar/fleetData";

const { tail } = createOtisTreeAtoms(connectionAtomRuntime);

function readPage(environmentId: EnvironmentId, input: OtisTailInput, signal?: AbortSignal) {
  return Effect.runPromise(
    tail.run(appAtomRegistry, { environmentId, input }),
    signal ? { signal } : undefined,
  );
}

export function OtisTranscriptView({ nodeId }: { nodeId: string }) {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const { nodes, sidebar } = useFleet();
  const { setOpen, setOpenMobile, isMobile } = useSidebar();
  const node = nodes.get(nodeId);
  const [lastNode, setLastNode] = useState(node);
  const [historicalNode, setHistoricalNode] = useState<OtisNode>();
  if (node && node !== lastNode) setLastNode(node);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Open the exact record when a finished worker or deep link is outside the live tree.
  useEffect(() => {
    if (node || !environmentId) return;
    const controller = new AbortController();
    void readWorkerNodes(environmentId, { nodeId }, controller.signal).then(
      (nodes) => {
        if (!controller.signal.aborted) setHistoricalNode(nodes.find((node) => node.id === nodeId));
      },
      () => {},
    );
    return () => controller.abort();
  }, [environmentId, nodeId, node]);
  const shownNode =
    node ?? [historicalNode, lastNode].find((candidate) => candidate?.id === nodeId);
  const chat = shownNode?.chat;
  const canReply =
    (node?.kind === "run" || node?.kind === "lane") &&
    node.chat?.host === "otis" &&
    node.can.includes("message");
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <h1 className="min-w-0 truncate text-sm font-medium">
          {shownNode?.title ?? gt`Chat transcript`}
        </h1>
        {chat?.host === "t3" && (
          <Link
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(
              scopeThreadRef(EnvId.make(chat.environmentId), ThreadId.make(chat.threadId)),
            )}
          >
            {gt`Open chat`}
          </Link>
        )}
        {!canReply && (
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">{gt`Read only`}</span>
        )}
      </WorkspacePageHeader>
      {environmentId && (
        <Transcript
          key={JSON.stringify([environmentId, nodeId, shownNode?.chat?.threadId ?? null])}
          environmentId={environmentId}
          nodeId={nodeId}
          chooseChat={
            chat?.host === "t3"
              ? undefined
              : () => {
                  writeLocalStorageValue("otis.fleet.otherChats", true, false, Schema.Boolean);
                  if (isMobile) setOpenMobile(true);
                  else setOpen(true);
                }
          }
          tailSeq={shownNode?.tailSeq ?? 0}
          settled={sidebar === "otis" && node === undefined && shownNode?.settled === true}
        />
      )}
      {environmentId && canReply && (
        <TranscriptReply key={nodeId} environmentId={environmentId} nodeId={nodeId} />
      )}
    </SidebarInset>
  );
}

function TranscriptReply({
  environmentId,
  nodeId,
}: {
  environmentId: EnvironmentId;
  nodeId: string;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const [result, setResult] = useState("");
  const [sending, setSending] = useState(false);
  const attempt = useRef<{ text: string; id: string } | null>(null);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    if (attempt.current?.text !== text) attempt.current = { text, id: randomUUID() };
    setSending(true);
    setResult("");
    const requestId = attempt.current.id;
    const unconfirmed = () => {
      setResult(gt`Otis could not confirm delivery. You can retry this message.`);
    };
    await (async () =>
      runFleetAction(environmentId, { type: "message", nodeId, text, requestId }))()
      .then((receipt) => {
        if (!("accepted" in receipt) || !receipt.accepted) {
          unconfirmed();
          return;
        }
        attempt.current = null;
        setDraft("");
        setResult(
          receipt.delivery === "queued"
            ? gt`Message queued for the parent.`
            : gt`Message accepted.`,
        );
      })
      .catch(unconfirmed)
      .finally(() => setSending(false));
  }

  return (
    <form
      className="chat-composer-lane flex shrink-0 flex-col gap-1 pt-1.5 pb-4 sm:pt-2 sm:pb-5"
      onSubmit={(event) => void send(event)}
    >
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <div className="px-4 pt-3.5 pb-2 sm:pt-4">
            <textarea
              aria-label={gt`Message`}
              placeholder={gt`Message`}
              className="block max-h-[30dvh] w-full resize-none bg-transparent text-base outline-none sm:text-sm"
              disabled={sending}
              maxLength={8192}
              rows={2}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </div>
          <div className="flex items-center justify-end px-2 pb-2">
            <ComposerPrimaryActions
              compact={false}
              canOperateThread
              pendingAction={null}
              isRunning={false}
              canInterrupt={false}
              isSendBusy={sending}
              sendDisabledReason={null}
              isEnvironmentUnavailable={false}
              isPreparingWorktree={false}
              hasSendableContent={Boolean(draft.trim())}
              onPreviousPendingQuestion={() => {}}
              onInterrupt={() => {}}
            />
          </div>
        </ComposerSurface.Host>
        {result && (
          <p role="status" className="px-4 pt-1 text-xs text-muted-foreground">
            {result}
          </p>
        )}
      </ComposerSurface.Shell>
    </form>
  );
}

const transcriptUserMarkdown = { userMessage: true, leadingWhitespace: true };

function taskNotificationSummary(text: string): string | undefined {
  const block = /^<task-notification>\s*([\s\S]*?)\s*<\/task-notification>$/.exec(text.trim());
  return block?.[1]
    ?.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]
    ?.replace(/\s+/g, " ")
    .trim();
}

type TranscriptItem = OtisTailPage["items"][number];

function groupToolCalls(items: readonly TranscriptItem[]) {
  const result: (TranscriptItem | TranscriptItem[])[] = [];
  for (const item of items) {
    const previous = result.at(-1);
    if (!item.tool) result.push(item);
    else if (Array.isArray(previous)) previous.push(item);
    else result.push([item]);
  }
  return result;
}

function TranscriptToolCalls({ items }: { items: readonly TranscriptItem[] }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const first = items[0]?.tool;
  if (items.length === 1 && first) {
    return <WorkLogRow label={gt`Called ${{ name: first.name }}`} />;
  }
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <WorkLogList>
      <WorkLogButton
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        icon={<Chevron aria-hidden className="size-3.5" />}
        label={gt`${{ count: items.length }} tool calls`}
      />
      {expanded &&
        items.map((item) =>
          item.tool ? (
            <WorkLogRow key={item.seq} label={gt`Called ${{ name: item.tool.name }}`} />
          ) : null,
        )}
    </WorkLogList>
  );
}

function Transcript({
  environmentId,
  nodeId,
  tailSeq,
  chooseChat,
  settled,
}: {
  environmentId: EnvironmentId;
  nodeId: string;
  chooseChat: (() => void) | undefined;
  tailSeq: number;
  settled: boolean;
}) {
  const gt = useGT();
  const [items, setItems] = useState<OtisTailPage["items"] | null>(null);
  const [prev, setPrev] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const newest = useRef<number | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const position = useRef<{ fromBottom: number } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tree watermarks drive incremental reads; leaving the route cancels applying late results.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function follow() {
      try {
        if (retry > 0 && !signal.aborted) setError(null);
        if (newest.current === null) {
          const page = await readPage(environmentId, { nodeId }, signal);
          if (signal.aborted) return;
          newest.current = page.items.at(-1)?.seq ?? 0;
          position.current = { fromBottom: 0 };
          setItems(page.items);
          setPrev(page.prev);
        }
        // A settled node leaves the live tree. Read any final output ahead of its last watermark.
        let more = settled || tailSeq > newest.current;
        while (more) {
          const after = newest.current;
          const page = await readPage(environmentId, { nodeId, after }, signal);
          if (signal.aborted) return;
          const last = page.items.at(-1)?.seq;
          if (last === undefined || last <= after) break;
          newest.current = last;
          const el = scroll.current;
          if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 48) {
            position.current = { fromBottom: 0 };
          }
          setItems((current) => [...(current ?? []), ...page.items]);
          more = !page.end && (settled || tailSeq > newest.current);
        }
        if (!signal.aborted) setError(null);
      } catch (cause) {
        if (!signal.aborted)
          setError(cause instanceof Error ? cause.message : gt`Otis did not return a transcript.`);
      }
    }
    void follow();
    return () => controller.abort();
  }, [environmentId, nodeId, tailSeq, settled, retry, gt]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Preserve the DOM scroll anchor when a page changes the transcript height.
  useLayoutEffect(() => {
    const el = scroll.current;
    if (items !== null && el && position.current) {
      el.scrollTop = el.scrollHeight - el.clientHeight - position.current.fromBottom;
      position.current = null;
    }
  }, [items]);

  async function older() {
    if (prev === null || loadingOlder) return;
    setLoadingOlder(true);
    await (async () => readPage(environmentId, { nodeId, before: prev }))()
      .then((page) => {
        const el = scroll.current;
        if (el) position.current = { fromBottom: el.scrollHeight - el.clientHeight - el.scrollTop };
        setItems((current) => [...page.items, ...(current ?? [])]);
        setPrev(page.prev);
        setError(null);
      })
      .catch((cause: unknown) => {
        setError(
          cause instanceof Error ? cause.message : gt`Otis did not return the earlier messages.`,
        );
      })
      .finally(() => setLoadingOlder(false));
  }

  return (
    <div
      ref={scroll}
      className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto"
      onScroll={(event) => {
        if (event.currentTarget.scrollTop === 0 && !error) void older();
      }}
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-5 sm:px-6">
        {prev !== null && (
          <div className="self-center">
            <Button
              variant="outline"
              size="sm"
              disabled={loadingOlder}
              onClick={() => void older()}
            >
              {gt`Load earlier messages`}
            </Button>
          </div>
        )}
        {items === null && !error && <p role="status">{gt`Loading transcript…`}</p>}
        {items?.length === 0 && !error && <p role="status">{gt`No messages yet.`}</p>}
        {items &&
          groupToolCalls(items).map((item) => {
            if (Array.isArray(item)) return <TranscriptToolCalls key={item[0]!.seq} items={item} />;
            const summary = item.role === "user" ? taskNotificationSummary(item.text) : undefined;
            if (summary) {
              return (
                <SharedTooltipTrigger
                  key={item.seq}
                  render={<p className="truncate text-xs text-muted-foreground" />}
                  label={summary}
                >
                  {summary}
                </SharedTooltipTrigger>
              );
            }
            return (
              <article key={item.seq} className="rounded-lg border px-4 py-3">
                <h2 className="mb-1 text-xs font-medium text-muted-foreground">
                  {item.from === "parent"
                    ? gt`Parent`
                    : item.role === "user"
                      ? gt`You`
                      : item.role === "assistant"
                        ? gt`Assistant`
                        : gt`System`}
                </h2>
                {item.role === "user" || item.role === "assistant" ? (
                  <ChatMarkdown
                    text={item.cut ? item.text + "…" : item.text}
                    cwd={undefined}
                    {...(item.role === "user" && { className: "user-message-markdown" })}
                    lineBreaks={item.role === "user"}
                    parseRawHtml={false}
                    extensions={item.role === "user" ? transcriptUserMarkdown : undefined}
                    headingLevelOffset={MESSAGE_HEADING_LEVEL}
                  />
                ) : (
                  <p className="text-sm wrap-anywhere whitespace-pre-wrap">
                    {item.text}
                    {item.cut && "…"}
                  </p>
                )}
              </article>
            );
          })}
        {error && (
          <div className="flex items-center gap-2">
            <p role="status">
              {gt`Could not load the transcript.`} {error}
            </p>
            <Button variant="outline" size="sm" onClick={() => setRetry((value) => value + 1)}>
              {gt`Retry`}
            </Button>
            {chooseChat && (
              <Button variant="outline" size="sm" onClick={chooseChat}>
                {gt`Open chat`}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
