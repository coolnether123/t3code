import { useGT } from "gt-react";
import type { SpokenCommand, SpokenLine, SpokenRoom } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { PauseIcon, PlayIcon, RepeatIcon, SkipForwardIcon } from "lucide-react";
import type { WaitingOnYouEntry } from "../sidebar/waitingOnYou.logic";
import { Button } from "../ui/button";

type WithoutRequest<T> = T extends unknown ? Omit<T, "request_id"> : never;
type Action = WithoutRequest<SpokenCommand>;
const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" });
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function destination(line: SpokenLine, threads: ReadonlyMap<string, EnvironmentThreadShell>) {
  const url = line.chat_url && URL.canParse(line.chat_url) ? new URL(line.chat_url) : null;

  const thread =
    url?.protocol === "t3code:" && url.host === "threads" ? threads.get(url.pathname) : undefined;
  const message = url?.searchParams.get("message") || line.message_id;
  const href = [line.chat_web_url, line.chat_url].find(
    (value) => value && /^(https?:\/\/|t3code:\/\/threads\/)/i.test(value),
  );
  return { thread, message, href };
}

export function SpokenPage(props: {
  room: SpokenRoom;
  waiting: readonly WaitingOnYouEntry[];
  threads: readonly EnvironmentThreadShell[];
  disabled: boolean;
  send: (action: Action) => void;
  earlier?: (() => void) | undefined;
  insetTitle?: boolean;
  error?: string | undefined;
}) {
  const gt = useGT();
  const [filter, setFilter] = useState("Today");
  const { room, send, disabled } = props;
  const resume = room.paused || room.hold || !room.speaking;
  const seen = new Set<EnvironmentThreadShell>();
  const threads = new Map(
    props.threads.map((t) => [
      `/${encodeURIComponent(t.environmentId)}/${encodeURIComponent(t.id)}`,
      t,
    ]),
  );
  const rows = room.messages
    .toSorted((a, b) => b.arrived - a.arrived)
    .flatMap((line) => {
      const { thread, message, href } = destination(line, threads);
      const waiting = props.waiting.find(
        (entry) =>
          entry.thread.id === thread?.id && entry.thread.environmentId === thread.environmentId,
      );
      if (waiting) seen.add(waiting.thread);
      if (
        (filter === "Waiting" && !waiting) ||
        (filter === "Today" &&
          (day.format(line.arrived * 1000) !== day.format(room.server_at * 1000) ||
            (line.state === "superseded" && line.covered_by)))
      )
        return [];
      const playing = !resume && room.lease?.id === line.id && !room.lease.pending_start;
      const state = playing
        ? "Playing now"
        : line.state === "pending"
          ? "Not played yet"
          : line.state === "skipped"
            ? "Skipped"
            : null;
      // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Deck's client field is the bookkeeping client name.
      const { speech_label, client: clientLabel } = line;
      const content = (
        <>
          <time className="text-xs text-muted-foreground sm:w-16 sm:shrink-0">
            {clock.format(line.arrived * 1000)}
          </time>
          <span className="min-w-0">
            <strong className="block font-semibold">{speech_label || clientLabel}</strong>
            <span className="block wrap-anywhere">{line.text}</span>
            {(state || waiting) && (
              <small className="mt-1 block text-xs text-muted-foreground">
                <span className={playing ? "text-success" : undefined}>{state}</span>
                {state && waiting && " · "}
                {waiting && (
                  <span
                    className={
                      waiting.kind === "approval"
                        ? "text-warning-foreground"
                        : "text-info-foreground"
                    }
                  >
                    {waiting.kind === "approval" ? gt`Wants your OK` : gt`Asks you`}
                  </span>
                )}
              </small>
            )}
          </span>
        </>
      );
      const layout = "flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:gap-3";
      return [
        <article
          key={line.id}
          className={`flex items-start gap-3 rounded-lg border-t px-2 py-3 ${playing ? "bg-muted" : ""}`}
        >
          <button
            type="button"
            disabled={disabled}
            onClick={() => send({ action: "play", id: line.id })}
            aria-label={gt`Play ${{ value: line.speech_label || "message" }}`}
            className={`grid size-11 shrink-0 place-items-center rounded-full border hover:bg-muted sm:size-9 ${playing ? "border-success text-success" : ""}`}
          >
            <PlayIcon className="size-3.5 fill-current" />
          </button>
          {thread ? (
            <Link
              className={layout}
              to="/$environmentId/$threadId"
              params={{ environmentId: thread.environmentId, threadId: thread.id }}
              search={message ? { message } : {}}
            >
              {content}
            </Link>
          ) : href ? (
            <a className={layout} href={href}>
              {content}
            </a>
          ) : (
            <div className={layout}>{content}</div>
          )}
        </article>,
      ];
    });
  const missing =
    filter === "Waiting" ? props.waiting.filter((entry) => !seen.has(entry.thread)) : [];
  return (
    <section className="flex h-dvh min-w-0 flex-1 flex-col bg-background text-base text-foreground">
      <header className="flex items-center gap-2 px-3 pt-4 sm:px-6">
        <h1
          className={`mr-auto text-xl font-semibold ${props.insetTitle ? "pl-(--workspace-titlebar-control-size)" : ""}`}
        >{gt`Spoken`}</h1>
        <Button
          variant="outline"
          size="sm-pill"
          disabled={disabled}
          aria-pressed={room.speaking}
          onClick={() => send({ action: "speaking", value: !room.speaking })}
        >
          {room.speaking ? gt`Speaking on` : gt`Speaking off`}
          <span
            aria-hidden="true"
            className={`flex h-3 w-5 items-center rounded-full bg-muted-foreground/30 px-0.5 ${room.speaking ? "justify-end text-success" : "text-muted-foreground"}`}
          >
            <span className="size-2 rounded-full bg-current" />
          </span>
        </Button>
        <Button
          variant="outline"
          size="sm-pill"
          disabled={disabled}
          aria-pressed={room.hold}
          onClick={() => send({ action: "hold", value: !room.hold })}
        >
          {room.hold ? gt`Release hold` : gt`Hold`}
          <span
            aria-hidden="true"
            className={`flex h-3 w-5 items-center rounded-full bg-muted-foreground/30 px-0.5 ${room.hold ? "justify-end text-success" : "text-muted-foreground"}`}
          >
            <span className="size-2 rounded-full bg-current" />
          </span>
        </Button>
      </header>
      <nav className="mx-3 mt-2 flex items-center gap-4 border-b text-sm sm:mx-6">
        {["Today", "Waiting", "All saved"].map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={filter === name}
            onClick={() => setFilter(name)}
            className="min-h-11 border-b-2 border-transparent text-muted-foreground aria-pressed:border-current aria-pressed:text-foreground"
          >
            {name}
            {name === "Waiting" && ` ${props.waiting.length}`}
          </button>
        ))}
        <button
          type="button"
          className="ml-auto min-h-11"
          disabled={disabled}
          onClick={() => send({ action: "today" })}
        >{gt`Replay today`}</button>
      </nav>
      <div className="min-h-0 flex-1 overflow-auto px-3 py-2 sm:px-6">
        {rows}
        {missing.map(({ thread, sectionName, kind }) => (
          <Link
            key={thread.environmentId + thread.id}
            className="block border-t p-3"
            to="/$environmentId/$threadId"
            params={{ environmentId: thread.environmentId, threadId: thread.id }}
          >
            <strong className="block">{sectionName}</strong>
            {kind === "approval"
              ? gt`Wants your OK`
              : thread.source.pendingRuntimeRequest?.text
                ? gt`Asks`
                : gt`Asks you a question`}{" "}
            {thread.source.pendingRuntimeRequest?.text}
          </Link>
        ))}
        {!rows.length && !missing.length && (
          <p className="p-3 text-muted-foreground">
            {filter === "Waiting" ? gt`Nothing waiting` : gt`No spoken lines`}
          </p>
        )}
        {props.earlier && (
          <Button variant="ghost" onClick={props.earlier}>{gt`Show earlier messages`}</Button>
        )}
      </div>
      {props.error && (
        <p className="px-4 text-sm" role="alert">
          {props.error}
        </p>
      )}
      <footer
        className="flex items-center gap-1 border-t bg-sidebar px-2 pt-2 sm:px-5"
        style={{ paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))" }}
      >
        <Button
          variant="ghost"
          disabled={disabled}
          aria-label={gt`Repeat this message`}
          onClick={() => send({ action: "repeat" })}
        >
          <RepeatIcon />
          {gt`Repeat`}
        </Button>
        <Button
          variant="ghost"
          disabled={disabled}
          onClick={() => send({ action: resume ? "resume" : "pause" })}
        >
          {resume ? <PlayIcon /> : <PauseIcon />}
          {resume ? gt`Resume` : gt`Pause`}
        </Button>
        <Button
          variant="ghost"
          disabled={disabled}
          aria-label={gt`Skip this message`}
          onClick={() => send({ action: "skip" })}
        >
          <SkipForwardIcon />
          {gt`Skip`}
        </Button>
        <span className="ml-auto text-xs text-muted-foreground">
          {room.sink === "phone" ? gt`On your phone` : gt`At your desk`}
        </span>
      </footer>
    </section>
  );
}
