import { useGT } from "gt-react";
import { useState } from "react";
import type { BodyRequest, BodySnapshot } from "@t3tools/contracts";
import {
  average,
  bodyDays,
  bodyWeeks,
  clockSpread,
  clockTime,
  streak,
  values,
  type BodyDay,
  type Metric,
} from "@t3tools/client-runtime/state/today";

type Field = Extract<BodyRequest, { kind: "save" }>["field"];
const control =
  "min-h-11 min-w-11 rounded-xl border px-3 py-2 text-base font-medium hover:bg-muted aria-pressed:bg-primary aria-pressed:text-primary-foreground disabled:opacity-60";

function Trend({ days, field, label }: { days: BodyDay[]; field: Metric; label: string }) {
  const gt = useGT();
  const { current, last } = bodyWeeks(days);
  const recent = days.slice(-28);
  const numbers = values(recent, field);
  const peak = Math.max(field === "back" ? 5 : 1, ...numbers);
  const count = streak(days, field);
  const format = (period: BodyDay[]) => {
    const n = values(period, field).length;
    if (!n) return "–";
    const mean = average(period, field);
    return gt`${mean} avg · ${n} days logged`;
  };
  return (
    <div className="my-3 text-base">
      <p className="font-semibold">{label}</p>
      <p>
        {gt`This week`} · {format(current)}
      </p>
      <p>
        {gt`Last week`} · {format(last)}
      </p>
      <p>
        {gt`Logging streak`} · {count}
      </p>
      <div
        role="img"
        aria-label={gt`Last 28 days, oldest first. A gap means no entry.`}
        className="my-2 flex h-14 items-end gap-1 border-b"
      >
        {recent.map((d) => (
          <span
            key={d.day}
            className="flex-1 rounded-t-sm bg-primary"
            style={{
              height: d[field] === undefined ? 0 : Math.max(4, (d[field] / peak) * 100) + "%",
            }}
          />
        ))}
      </div>
      <p className="text-muted-foreground">{gt`28 days · gaps mean no entry`}</p>
      {numbers.length > 0 && (
        <details>
          <summary className="cursor-pointer py-3">{gt`Daily values`}</summary>
          {recent
            .toReversed()
            .filter((d) => d[field] !== undefined)
            .map((d) => (
              <div className="flex justify-between tabular-nums" key={d.day}>
                <span>{d.day}</span>
                <span>{d[field]}</span>
              </div>
            ))}
        </details>
      )}
    </div>
  );
}

function Sunday({ days }: { days: BodyDay[] }) {
  const gt = useGT();
  const { sunday, week, previous } = bodyWeeks(days);
  const steps = average(week, "steps");
  const before = average(previous, "steps");
  const records = values(week, "steps").length;
  const prior = values(previous, "steps").length;
  const windows = values(week, "window").length;
  const checks = values(week, "protein").length;
  return (
    <details className="mb-3 rounded-xl bg-muted p-3 text-base">
      <summary className="cursor-pointer py-2 font-semibold">
        {gt`Sunday summary`} · {sunday}
      </summary>
      <p>
        {gt`Week ending`} {week.at(-1)?.day}
      </p>
      <p>
        {steps === undefined
          ? gt`No step reports this week.`
          : gt`Daily steps averaged ${steps} over ${records} days.`}{" "}
        {before !== undefined && gt`The week before averaged ${before} over ${prior} days.`}
      </p>
      <p>{gt`${windows} sleep windows and ${checks} protein check-ins.`}</p>
      <p className="mt-2">
        {windows === 0
          ? gt`Next time, tap Bedtime when you turn in.`
          : gt`Next time, record whether you had protein today.`}
      </p>
    </details>
  );
}

export function Body({
  read,
}: {
  read: (request: BodyRequest) => Promise<BodySnapshot | undefined>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<BodySnapshot>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [minutes, setMinutes] = useState("");
  async function load(request: BodyRequest) {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await read(request);
      if (result) setSnapshot(result);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  const days = snapshot ? bodyDays(snapshot) : [];
  const now = days.at(-1);
  const save = (field: Field, value: number | null) =>
    now && void load({ kind: "save", day: now.day, field, value });
  const button = (field: Field, value: number, label: string) => {
    const isTime = field === "bed" || field === "wake";
    const selected = isTime ? now?.[field] !== undefined : now?.[field] === value;
    const time = now?.[field];
    return (
      <button
        key={field + value}
        className={control}
        disabled={busy || failed}
        aria-pressed={selected}
        onClick={() => save(field, selected ? null : value)}
      >
        {label}
        {selected && isTime && time !== undefined ? " · " + clockTime(time) : ""}
      </button>
    );
  };
  const info = (gains: readonly string[], fields: readonly [Metric, string][]) => (
    <details className="mt-2">
      <summary className="cursor-pointer py-3 font-medium text-primary">{gt`Progress and what you can learn`}</summary>
      {fields.map(([field, label]) => (
        <Trend key={field} days={days} field={field} label={label} />
      ))}
      <p>
        <b>{gt`4 weeks`}</b> · {gains[0]}
      </p>
      <p>
        <b>{gt`3 months`}</b> · {gains[1]}
      </p>
      <p>
        <b>{gt`1 year`}</b> · {gains[2]}
      </p>
    </details>
  );
  const card = "mb-3 rounded-2xl border p-4 text-base leading-relaxed";
  const heading = "mb-1 text-lg font-semibold";
  const row = "mt-3 flex flex-wrap gap-2";
  const latest = days.findLast((d) => d.window !== undefined);
  const { current, last } = now ? bodyWeeks(days) : { current: [], last: [] };
  const spread = (week: BodyDay[]) =>
    [clockSpread(week, "start") ?? "–", clockSpread(week, "wake") ?? "–"].join(" / ");
  return (
    <section aria-label={gt`Body`} className="mb-3 sm:hidden">
      <button
        type="button"
        className={control + " w-full text-left"}
        aria-expanded={open}
        disabled={busy}
        onClick={() => {
          setOpen(!open);
          if (!open) void load({ kind: "read" });
        }}
      >
        {open ? gt`Close Body` : gt`Body · daily check-in`}
      </button>
      {open && (
        <div className="mt-4">
          {busy && <p role="status">{gt`Checking your log…`}</p>}
          {failed && (
            <p role="alert">
              {gt`Couldn’t confirm your log.`}{" "}
              <button
                className={control}
                disabled={busy}
                onClick={() => void load({ kind: "read" })}
              >{gt`Refresh log`}</button>
            </p>
          )}
          {now && (
            <>
              <h2 className={heading}>
                {gt`Body`} · {now.day}
              </h2>
              <p className="mb-3">{gt`Log what happened. Tap a selected answer again to clear it.`}</p>
              <Sunday days={days} />
              <div className={card}>
                <h3 className={heading}>{gt`Sleep window`}</h3>
                <p>{gt`See how much your bedtime and wake time vary.`}</p>
                <p className="mt-2 font-medium">
                  {now.sleep === undefined
                    ? gt`No sleep total from your phone today.`
                    : gt`Phone · ${now.sleep} min in the last 24 hours`}
                </p>
                {latest?.window !== undefined &&
                  latest.start !== undefined &&
                  latest.wake !== undefined && (
                    <p>
                      {gt`Last logged window`} · {latest.day} · {clockTime(latest.start)} –{" "}
                      {clockTime(latest.wake)} · {latest.window} min
                    </p>
                  )}
                <div className={row}>
                  {button("bed", 1, gt`Bedtime`)}
                  {button("wake", 1, gt`Woke up`)}
                </div>
                <p className="mt-2 text-muted-foreground">{gt`These buttons record the time now. Time in bed can include time awake.`}</p>
                <p>{gt`Bed / wake range in minutes`}</p>
                <p>
                  {gt`This week`} · {spread(current)}
                </p>
                <p>
                  {gt`Last week`} · {spread(last)}
                </p>
                {info(
                  [
                    gt`See your usual hours.`,
                    gt`Compare your monthly ranges.`,
                    gt`See how your timing changes with the seasons.`,
                  ],
                  [
                    ["window", gt`Logged window · minutes`],
                    ["sleep", gt`Phone sleep · minutes in the previous 24 hours`],
                  ],
                )}
              </div>
              <div className={card}>
                <h3 className={heading}>{gt`Daily walk`}</h3>
                <p>{gt`Compare your walking time with steps recorded by your phone.`}</p>
                <p className="mt-2 text-xl font-semibold">
                  {now.steps === undefined ? gt`No step count yet.` : gt`${now.steps} steps today`}
                </p>
                <p>
                  {gt`Walking minutes today`} · {now.walk ?? "–"}
                </p>
                <div className={row}>{[0, 5, 10, 15].map((n) => button("walk", n, String(n)))}</div>
                <form
                  className={row}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (minutes !== "") {
                      save("walk", Number(minutes));
                      setMinutes("");
                    }
                  }}
                >
                  <input
                    className="min-h-11 w-28 rounded-xl border px-3"
                    aria-label={gt`Other minutes`}
                    type="number"
                    inputMode="numeric"
                    min="0"
                    max="1440"
                    required
                    placeholder={gt`Other`}
                    value={minutes}
                    onChange={(e) => setMinutes(e.target.value)}
                  />
                  <button
                    className={control}
                    disabled={busy || failed || !minutes}
                  >{gt`Save`}</button>
                  {now.walk !== undefined && (
                    <button
                      type="button"
                      className={control}
                      disabled={busy || failed}
                      onClick={() => save("walk", null)}
                    >{gt`Clear`}</button>
                  )}
                </form>
                {info(
                  [
                    gt`Find your usual step count.`,
                    gt`Compare busier and quieter weeks.`,
                    gt`See seasonal changes in your walks.`,
                  ],
                  [
                    ["steps", gt`Steps`],
                    ["walk", gt`Minutes walked`],
                  ],
                )}
              </div>
              <div className={card}>
                <h3 className={heading}>{gt`Protein`}</h3>
                <p>{gt`Track how often your meals include protein.`}</p>
                <p>{gt`Did you have any today?`}</p>
                <div className={row}>
                  {button("protein", 1, gt`Yes`)}
                  {button("protein", 0, gt`No`)}
                </div>
                {info(
                  [
                    gt`Count the days you said yes.`,
                    gt`Compare how often you logged each month.`,
                    gt`See which months were consistent.`,
                  ],
                  [["protein", gt`Yes = 1 · No = 0`]],
                )}
              </div>
              <div className={card}>
                <h3 className={heading}>{gt`5-minute mobility`}</h3>
                <p>{gt`Compare your own back ratings with the days you logged mobility.`}</p>
                <div className={row}>{button("mobility", 1, gt`Done today`)}</div>
                <p className="mt-3">{gt`How does your back feel? 1 is worst, 5 is best.`}</p>
                <div className="mt-2 flex justify-between">
                  {[1, 2, 3, 4, 5].map((n) => button("back", n, String(n)))}
                </div>
                {info(
                  [
                    gt`Find your usual rating.`,
                    gt`Compare weeks with different routines.`,
                    gt`Look back at your ratings over the year.`,
                  ],
                  [
                    ["mobility", gt`Mobility logged`],
                    ["back", gt`Back rating`],
                  ],
                )}
              </div>
              <div className={card}>
                <h3 className={heading}>{gt`Strength · locked`}</h3>
                <p>{gt`This log stays locked until your care team clears strength work and the surgery team confirms it.`}</p>
                {info(
                  [
                    gt`After clearance, see your first month of entries.`,
                    gt`Compare weeks you logged.`,
                    gt`Review your routine over the year.`,
                  ],
                  [],
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
