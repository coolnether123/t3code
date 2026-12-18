import { useGT } from "gt-react";
import { useRef, useState, useEffect, useEffectEvent } from "react";
import {
  ThreadId,
  type BodyRequest,
  type BodySnapshot,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Body } from "./Body";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  decodeToday,
  inSorting,
  todayInput,
  ticketLine,
  type TodayCard,
  type TodayAction,
  type TodayMode,
} from "@t3tools/client-runtime/state/today";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

interface TodayProps {
  environmentId: EnvironmentId | null;
  onOpen: (ref: ScopedThreadRef) => unknown;
}

export function Today(props: TodayProps) {
  const request = useAtomCommand(serverEnvironment.today, { reportFailure: false });
  return (
    <TodayDialog
      {...props}
      read={async (environmentId, input) => {
        const result = await request({ environmentId, input });
        return result._tag === "Success" ? result.value : undefined;
      }}
    />
  );
}

export function TodayDialog({
  environmentId,
  onOpen,
  read,
}: TodayProps & {
  read: (
    environmentId: EnvironmentId,
    input: ReturnType<typeof todayInput> & { body?: BodyRequest },
  ) => Promise<
    | {
        rows: string;
        body?: BodySnapshot | undefined;
        thread?: string | undefined;
        error?: string | undefined;
      }
    | undefined
  >;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const gt = useGT();
  const [mode, setMode] = useState<TodayMode>("Personal");
  const [byDate, setByDate] = useState(true);
  const [more, setMore] = useState(false);
  const locale = useFormattingLocale();
  const [opened, setOpened] = useState(false);
  const [lastAnswer, setLastAnswer] = useState<string>();
  const [sorting, setSorting] = useState(false);
  const [rows, setRows] = useState<readonly TodayCard[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [body, setBody] = useState<{ from: EnvironmentId; snapshot: BodySnapshot }>();
  const [logging, setLogging] = useState(false);
  const [unlogged, setUnlogged] = useState(false);
  async function log(request: BodyRequest) {
    if (!environmentId || logging) return;
    setLogging(true);
    const snapshot = await read(environmentId, { mode: "Personal", body: request }).then(
      (response) => response?.body,
      () => undefined,
    );
    if (snapshot) setBody({ from: environmentId, snapshot });
    setUnlogged(!snapshot);
    setLogging(false);
  }
  async function load(next: TodayMode, action?: TodayAction, row?: TodayCard, group?: TodayCard[]) {
    if (!environmentId || busy) return;
    if (next !== mode) {
      setRows([]);
      setMode(next);
      setMore(false);
      setLastAnswer(undefined);
    }
    setError("");
    setBusy(true);
    try {
      const response = await read(environmentId, todayInput(next, action, row, group));
      setBusy(false);
      if (!response) {
        setError(gt`Refresh Today to try again.`);
        return;
      }
      if (response.error) {
        setError(response.error);
        return;
      }
      setRows(decodeToday(response.rows));
      if (action) setLastAnswer(action === "done" || action === "step" ? row?.id : undefined);
      if (response.thread) {
        dialog.current?.close();
        await onOpen(scopeThreadRef(environmentId, ThreadId.make(response.thread)));
      }
    } catch {
      setError(gt`Today is unavailable. Try refreshing.`);
      setBusy(false);
    }
  }
  const refresh = useEffectEvent(() => {
    if (dialog.current?.open && !document.hidden && !busy && !error) void load(mode);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the refresh timer while mounted so changes on the other device appear here.
  useEffect(() => {
    const timer = setInterval(refresh, 15000);
    return () => clearInterval(timer);
  }, []);
  const visible = rows.filter((r) => inSorting(r) === sorting);
  // Confirmed actions and replies come before dates inferred from mail.
  const priority = (r: TodayCard) => {
    if (r.state === "reopened" || r.state === "followup" || r.section === "Updates") return 0;
    if (r.move === "You" || (r.band === "Today" && r.section !== "Mail")) return 1;
    return 2;
  };
  const first = sorting
    ? []
    : visible
        .toSorted((a, b) => priority(a) - priority(b))
        .filter((r) => priority(r) < 2)
        .slice(0, 3);
  if (!sorting && !first.length && visible[0]) first.push(visible[0]);
  const rest = visible.filter((r) => !first.includes(r));
  const answered = rows.find((r) => r.id === lastAnswer && r.undo);
  const groups = new Map<string, TodayCard[]>();
  if (sorting || more)
    for (const row of rest) {
      const key = sorting ? row.state : byDate ? (row.band ?? row.section) : row.section;
      const items = groups.get(key) ?? [];
      items.push(row);
      groups.set(key, items);
    }
  const button =
    "min-h-11 rounded-xl border px-3 py-2 text-base transition-[scale] duration-150 hover:bg-muted active:scale-95 disabled:opacity-50";
  // Mail and tickets report plain ISO dates; show them the way a person reads a date.
  const dated = (text: string) =>
    /^\d{4}-\d\d-\d\d$/.test(text)
      ? new Intl.DateTimeFormat(locale, {
          weekday: "short",
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }).format(Date.parse(text))
      : text;
  const renderCard = (r: TodayCard) => {
    const act = (a: TodayAction, label: string, primary = false) => (
      <button
        className={
          button +
          (primary ? " bg-primary font-semibold text-primary-foreground hover:bg-primary/90" : "")
        }
        disabled={busy}
        onClick={() => void load(mode, a, r)}
      >
        {label}
      </button>
    );
    const step =
      r.move === "You"
        ? gt`Check the latest request from Support and decide if it needs a reply.`
        : (r.next
            .split(/(?<=[.!?])\s+/)
            .find((line) =>
              /^(call|check|confirm|review|ask|send|reply|verify|open|compare|decide)\b/i.test(
                line,
              ),
            ) ?? r.next);
    return (
      <article
        key={r.id}
        className="mb-3 rounded-2xl border bg-card p-4 wrap-anywhere motion-safe:animate-step-in"
      >
        <p className="mb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {r.band ?? r.section}
        </p>
        <h3 className="text-xl leading-tight font-semibold">{r.title}</h3>
        <p className="mt-2 text-lg leading-snug">{sorting && r.proof ? r.proof : step}</p>
        {r.latest && <p className="mt-1 text-base text-muted-foreground">{dated(r.latest)}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          {sorting ? (
            act("reopen", "Reopen")
          ) : (
            <>
              {act("done", "Done", true)}
              {act("step", "I did my part")}
            </>
          )}
          {r.undo && act("undo", "Undo")}
        </div>
        <details className="mt-2">
          <summary className="cursor-pointer py-2 font-medium">{gt`Details and chat`}</summary>
          {step !== r.next && <p>{r.next}</p>}
          <p>
            {r.section} · {r.changed}
          </p>
          {r.move && <p>{ticketLine(r)}</p>}
          <p>{r.think}</p>
          {r.fix !== r.next && <p>{r.fix}</p>}
          <p>{r.unchecked}</p>
          {r.draft && (
            <blockquote>
              {r.draft} · {r.approved ? gt`Approved locally` : gt`Draft only`}
            </blockquote>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {!sorting && r.draft && !r.approved && act("approve", "Approve draft only")}
            {act("chat", "Start chat")}
            {act("talk", "Talk it through")}
          </div>
        </details>
      </article>
    );
  };
  return (
    <>
      <button
        type="button"
        className="mb-1 w-full rounded-2xl bg-primary px-4 py-3 text-left font-semibold text-primary-foreground"
        disabled={!environmentId}
        onClick={() => {
          setSorting(false);
          setMore(false);
          setOpened(true);
          dialog.current?.showModal();
          dialog.current?.scrollTo(0, 0);
          void load(mode);
          void log({ kind: "read" });
        }}
      >
        {gt`Today`}
      </button>
      <dialog
        ref={dialog}
        onClose={() => setOpened(false)}
        className="m-auto h-[92dvh] w-[min(46rem,96vw)] max-w-none overflow-y-auto rounded-3xl bg-background p-4 text-foreground backdrop:bg-black/50"
      >
        <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 bg-background pb-3">
          <h1 className="mr-auto text-xl font-bold">{gt`Today`}</h1>
          <button className={button} disabled={busy} onClick={() => void load(mode)}>
            {gt`Refresh`}
          </button>
          <button className={button} onClick={() => dialog.current?.close()}>
            {gt`Close`}
          </button>
        </div>
        <nav className="mb-3 flex flex-wrap items-center gap-1">
          <div className="flex rounded-xl bg-muted/60 p-1">
            {(["Personal", "Work"] as const).map((m) => (
              <button
                className="min-h-10 rounded-lg px-4 font-medium text-muted-foreground transition-colors aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
                aria-pressed={mode === m}
                disabled={busy}
                key={m}
                onClick={() => void load(m)}
              >
                {m}
              </button>
            ))}
          </div>
          <button
            className="ml-auto min-h-11 px-1 underline underline-offset-4"
            aria-pressed={sorting}
            onClick={() => setSorting(!sorting)}
          >
            {sorting ? gt`Back to Today` : gt`Sorting check`}
          </button>
        </nav>
        {error && <p role="alert">{error}</p>}
        {busy && !rows.length && <p role="status">{gt`Checking your saved items…`}</p>}
        {!busy && !error && !rows.length && (
          <p role="status">{gt`No saved items came through. Refresh to check the PC again.`}</p>
        )}
        {!!rows.length && !visible.length && (
          <p>
            {sorting
              ? gt`Nothing to review.`
              : gt`Nothing open here. Waiting and finished items are in Sorting check.`}
          </p>
        )}
        {!sorting && answered && (
          <div role="status" className="mb-3 flex items-center justify-between">
            {answered.state === "waiting" ? gt`Moved to waiting.` : gt`Marked done.`}
            <button
              className={button}
              disabled={busy}
              onClick={() => void load(mode, "undo", answered)}
            >{gt`Undo`}</button>
          </div>
        )}
        {first.map(renderCard)}
        {opened && environmentId && mode === "Personal" && !sorting && (
          <Body
            snapshot={body?.from === environmentId ? body.snapshot : undefined}
            busy={logging}
            failed={unlogged}
            send={log}
          />
        )}
        <p className="my-3 text-base text-muted-foreground">{gt`Mail is partial. Texts need pairing on the PC.`}</p>
        {!sorting && !!rest.length && (
          <div className="mb-3 flex flex-wrap gap-2">
            <button className={button} aria-expanded={more} onClick={() => setMore(!more)}>
              {more ? gt`Show fewer` : gt`More open items`} ({rest.length})
            </button>
            {more && (
              <button className={button} onClick={() => setByDate(!byDate)}>
                {byDate ? gt`Group by section` : gt`Group by urgency`}
              </button>
            )}
          </div>
        )}
        {Array.from(groups, ([name, items]) => {
          const active = items.filter((r) => !inSorting(r) || r.state === "check");
          return (
            <section key={name} className="mb-6">
              <div className="my-2 flex items-center justify-between">
                <h2 className="font-semibold capitalize">
                  {name} · {items.length}
                </h2>
                {active.length > 0 && (
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() => void load(mode, "group", undefined, active)}
                  >
                    {gt`Work group`} ({active.length})
                  </button>
                )}
              </div>
              {items.map(renderCard)}
            </section>
          );
        })}
      </dialog>
    </>
  );
}
