import { useGT } from "gt-react";
import { useRef, useState, useEffect, useEffectEvent } from "react";
import { ThreadId, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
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
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function Today({
  environmentId,
  onOpen,
}: {
  environmentId: EnvironmentId | null;
  onOpen: (ref: ScopedThreadRef) => unknown;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const gt = useGT();
  const [mode, setMode] = useState<TodayMode>("Personal");
  const [byDate, setByDate] = useState(true);
  const [sorting, setSorting] = useState(false);
  const [rows, setRows] = useState<readonly TodayCard[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useAtomCommand(serverEnvironment.today, { reportFailure: false });
  async function load(next: TodayMode, action?: TodayAction, row?: TodayCard, group?: TodayCard[]) {
    if (!environmentId || busy) return;
    if (next !== mode) {
      setRows([]);
      setMode(next);
    }
    setError("");
    setBusy(true);
    try {
      const response = await request({
        environmentId,
        input: todayInput(next, action, row, group),
      });
      setBusy(false);
      if (response._tag !== "Success") {
        setError(gt("Refresh Today to try again."));
        return;
      }
      if (response.value.error) {
        setError(response.value.error);
        return;
      }
      setRows(decodeToday(response.value.rows));
      if (response.value.thread) {
        dialog.current?.close();
        await onOpen(scopeThreadRef(environmentId, ThreadId.make(response.value.thread)));
      }
    } catch {
      setError(gt("Today is unavailable. Try refreshing."));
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
  const groups = new Map<string, TodayCard[]>();
  for (const row of visible) {
    const key = sorting ? row.state : byDate ? (row.band ?? row.section) : row.section;
    const items = groups.get(key) ?? [];
    items.push(row);
    groups.set(key, items);
  }
  const button = "rounded-xl border px-3 py-2 text-sm hover:bg-muted disabled:opacity-50";
  return (
    <>
      <button
        type="button"
        className="mb-1 w-full rounded-2xl bg-primary px-4 py-3 text-left font-semibold text-primary-foreground"
        disabled={!environmentId}
        onClick={() => {
          dialog.current?.showModal();
          void load(mode);
        }}
      >
        {gt("Today")}
      </button>
      <dialog
        ref={dialog}
        className="m-auto h-[92dvh] w-[min(46rem,96vw)] overflow-y-auto rounded-3xl bg-background p-4 text-foreground backdrop:bg-black/50"
      >
        <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 bg-background pb-3">
          <h1 className="mr-auto text-xl font-bold">{gt("Today")}</h1>
          <button className={button} disabled={busy} onClick={() => void load(mode)}>
            {gt("Refresh")}
          </button>
          <button className={button} onClick={() => dialog.current?.close()}>
            {gt("Close")}
          </button>
          <div className="flex w-full flex-wrap gap-1">
            {(["Personal", "Work"] as const).map((m) => (
              <button
                className={button + " aria-pressed:bg-muted"}
                aria-pressed={mode === m}
                disabled={busy}
                key={m}
                onClick={() => void load(m)}
              >
                {m}
              </button>
            ))}
            <button
              className={button + " aria-pressed:bg-muted"}
              aria-pressed={sorting}
              onClick={() => setSorting(!sorting)}
            >
              {sorting ? gt("Back to Today") : gt("Sorting check")}
            </button>
          </div>
        </div>
        {!sorting && (
          <button className={button} onClick={() => setByDate(!byDate)}>
            {byDate ? gt("Group by section") : gt("Group by urgency")}
          </button>
        )}
        {error && <p role="alert">{error}</p>}
        {busy && <p role="status">{gt("Checking…")}</p>}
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
                    {gt("Work group")} ({active.length})
                  </button>
                )}
              </div>
              {items.map((r) => {
                const act = (a: TodayAction, label: string) => (
                  <button className={button} disabled={busy} onClick={() => void load(mode, a, r)}>
                    {label}
                  </button>
                );
                return (
                  <article key={r.id} className="mb-3 rounded-2xl border p-4 wrap-anywhere">
                    <div className="text-sm text-muted-foreground">
                      {r.section} · {r.band} · <span>{r.title}</span> {r.latest && " · " + r.latest}
                    </div>
                    <h3 className="my-2 font-semibold">{r.proof || r.next}</h3>
                    {r.move && <p>{ticketLine(r)}</p>}
                    <p>{r.changed}</p>
                    <details className="my-2">
                      <summary>{gt("What to check")}</summary>
                      <p>{r.think}</p>
                      <ul className="list-disc pl-5">
                        <li>{gt("What changed since my last reply?")}</li>
                        <li>{gt("Which date matters here?")}</li>
                        <li>{gt("What happens if I wait?")}</li>
                      </ul>
                      <p>{r.fix}</p>
                      <p>{r.unchecked}</p>
                    </details>
                    {r.draft && (
                      <blockquote>
                        {r.draft} · {r.approved ? gt("Approved locally") : gt("Draft only")}
                      </blockquote>
                    )}
                    <div className="mt-3 flex flex-wrap gap-2">
                      {sorting ? (
                        act("reopen", "Reopen")
                      ) : (
                        <>
                          {act("step", "I did my part")}
                          {act("done", "Done")}
                        </>
                      )}
                      {r.undo && act("undo", "Undo")}
                      {!sorting && r.draft && !r.approved && act("approve", "Approve draft only")}
                      {act("chat", "Start chat")}
                      {act("talk", "Talk it through")}
                    </div>
                  </article>
                );
              })}
            </section>
          );
        })}
        <footer>{gt("Texts need pairing on the PC. Mail coverage is partial.")}</footer>
      </dialog>
    </>
  );
}
