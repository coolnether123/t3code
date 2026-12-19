import { useGT } from "gt-react";
import {
  ActivityIcon,
  ArrowRightIcon,
  BeefIcon,
  CalendarDaysIcon,
  CheckIcon,
  ChevronDownIcon,
  CoffeeIcon,
  DumbbellIcon,
  FlameIcon,
  FootprintsIcon,
  LockIcon,
  MoonIcon,
  PersonStandingIcon,
  TrendingDownIcon,
  TrendingUpIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type PointerEvent, type ReactNode } from "react";
import type { BodyCaffeineSnapshot, BodyRequest, BodySnapshot } from "@t3tools/contracts";
import {
  average,
  bodyDays,
  bodyWeeks,
  change,
  clockMinutes,
  clockSpread,
  clockTime,
  clockTime12h,
  formatChicagoDateTime12h,
  streak,
  tracked,
  usual,
  values,
  type BodyDay,
  type Metric,
} from "@t3tools/client-runtime/state/today";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";

type Field = Extract<BodyRequest, { kind: "save" }>["field"];
type Mark = { bottom: number; height: number };
const card = "min-w-0 rounded-2xl border bg-card p-4 text-base leading-relaxed";
// Phones read one ordered list; wider screens split it into two independent columns.
const column = "contents sm:grid sm:min-w-0 sm:content-start sm:gap-3";
const chip =
  "flex min-h-12 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl border px-2 text-base font-medium tabular-nums transition-[scale,background-color,border-color] duration-150 hover:bg-muted active:scale-95 aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground disabled:opacity-60";
const presets = [0, 5, 10, 15, 20, 30];
const milestones = [28, 90, 365];
const weekdays = [1, 2, 3, 4, 5, 6, 7];
const slots = Array.from({ length: 28 }, (_, slot) => slot);

function useFormat() {
  const gt = useGT();
  const locale = useFormattingLocale();
  const date = (iso: string, weekday = true) =>
    new Intl.DateTimeFormat(locale, {
      ...(weekday ? { weekday: "short" as const } : {}),
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(Date.parse(iso));
  return {
    date,
    count: (value: number) => Math.round(value).toLocaleString(locale),
    span: (minutes: number) =>
      minutes < 60
        ? gt`${{ minutes }} min`
        : gt`${{ hours: Math.floor(minutes / 60) }}h ${{ minutes: minutes % 60 }}m`,
    // 2024-01-01 was a Monday.
    letters: weekdays.map((date) => ({
      date,
      letter: new Intl.DateTimeFormat(locale, { weekday: "narrow", timeZone: "UTC" }).format(
        Date.UTC(2024, 0, date),
      ),
    })),
  };
}

function Ring({ r, value, className }: { r: number; value: number; className: string }) {
  return (
    <>
      <circle cx="60" cy="60" r={r} fill="none" strokeWidth="8" className="stroke-foreground/10" />
      {value > 0 && (
        <circle
          cx="60"
          cy="60"
          r={r}
          fill="none"
          strokeWidth="8"
          strokeLinecap="round"
          pathLength={100}
          strokeDasharray="100"
          strokeDashoffset={100 - Math.min(100, value)}
          className={cn(
            "transition-[stroke-dashoffset] duration-500 motion-safe:animate-ring-draw",
            className,
          )}
        />
      )}
    </>
  );
}

function Delta({ value }: { value: number | undefined }) {
  if (value === undefined) return null;
  const Icon = value < 0 ? TrendingDownIcon : TrendingUpIcon;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-sm font-medium tabular-nums",
        value < 0 ? "bg-foreground/10 text-muted-foreground" : "bg-success/15 text-foreground",
      )}
    >
      <Icon aria-hidden className="size-4" />
      {Math.abs(value)}%
    </span>
  );
}

function Stat({
  label,
  value,
  children,
}: {
  label: string;
  value: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="min-w-0 rounded-xl bg-foreground/[0.05] px-3 py-2">
      <p className="truncate text-xs text-muted-foreground">{label}</p>
      <p className="text-xl font-semibold tabular-nums">{value}</p>
      {children}
    </div>
  );
}

function chicagoLocalToEpochMs(dayIso: string, hhmm: string): number {
  const [yStr, mStr, dStr] = dayIso.split("-");
  const [hStr, minStr] = hhmm.split(":");
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const hour = Number(hStr);
  const minute = Number(minStr);
  const targetUtcAsLocal = Date.UTC(year, month - 1, day, hour, minute, 0);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  let guess = targetUtcAsLocal + 6 * 3_600_000;
  for (let i = 0; i < 3; i++) {
    const parts = fmt.formatToParts(guess);
    let py = 0;
    let pm = 0;
    let pd = 0;
    let ph = 0;
    let pmin = 0;
    let ps = 0;
    for (const part of parts) {
      if (part.type === "year") py = Number(part.value);
      else if (part.type === "month") pm = Number(part.value);
      else if (part.type === "day") pd = Number(part.value);
      else if (part.type === "hour") ph = Number(part.value) % 24;
      else if (part.type === "minute") pmin = Number(part.value);
      else if (part.type === "second") ps = Number(part.value);
    }
    const diff = targetUtcAsLocal - Date.UTC(py, pm - 1, pd, ph, pmin, ps);
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function hasManualSleepCheckIn(day: BodyDay): boolean {
  return (
    (day.bed !== undefined && day.sources?.bed !== "inferred") ||
    (day.wake !== undefined && day.sources?.wake !== "inferred")
  );
}

/** One column per day. Drag, hover or use the arrow keys to read any day's exact value. */
function Chart({
  days,
  week,
  label,
  mark,
  describe,
  guides = [],
  floating = false,
  inferred,
}: {
  days: readonly BodyDay[];
  /** Days in the current week; they are drawn at full strength. */
  week: number;
  label: string;
  mark: (day: BodyDay) => Mark | undefined;
  describe: (day: BodyDay) => string | undefined;
  guides?: readonly { at: number; label: string }[];
  floating?: boolean;
  inferred?: ((day: BodyDay) => boolean) | undefined;
}) {
  const gt = useGT();
  const format = useFormat();
  const [picked, setPicked] = useState<number>();
  const last = days.length - 1;
  const index = Math.min(picked ?? last, last);
  const chosen = days[index]!;
  const pick = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const at = Math.floor(((event.clientX - box.left) / box.width) * days.length);
    setPicked(Math.max(0, Math.min(last, at)));
  };
  const when = index === last ? gt`Today` : format.date(chosen.day);
  const reading = describe(chosen) ?? gt`no entry`;
  return (
    <figure className="mt-4">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm">
        <span className="font-medium">{label}</span>
        <span className="text-muted-foreground tabular-nums">
          {when} · <b className="text-foreground">{reading}</b>
        </span>
      </figcaption>
      <div
        role="img"
        aria-label={gt`${{ label }}, last 28 days. ${{ when }}: ${{ reading }}`}
        tabIndex={0}
        className="relative mt-2 flex h-24 touch-pan-y items-stretch rounded-lg outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onPointerDown={pick}
        onPointerMove={pick}
        onPointerLeave={(event) => event.pointerType === "mouse" && setPicked(undefined)}
        onKeyDown={(event) => {
          const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
          if (step) setPicked(Math.max(0, Math.min(last, index + step)));
        }}
      >
        {days.map((day, i) => {
          const m = mark(day);
          const isEstimated = inferred?.(day) ?? false;
          return (
            <span
              key={day.day}
              className={cn(
                "relative flex-1 rounded-sm",
                i > 0 && new Date(day.day).getUTCDay() === 1 && "ml-1.5",
                i === index && "bg-foreground/10",
              )}
            >
              {m ? (
                <span
                  data-inferred={isEstimated ? "true" : undefined}
                  className={cn(
                    "absolute inset-x-px origin-bottom motion-safe:animate-bar-rise",
                    floating ? "rounded-sm" : "rounded-t-sm",
                    isEstimated
                      ? i > last - week
                        ? "border border-dashed border-primary bg-primary/50"
                        : "border border-dashed border-primary/70 bg-primary/25"
                      : i > last - week
                        ? "bg-primary"
                        : "bg-primary/45",
                  )}
                  style={{
                    bottom: m.bottom + "%",
                    height: `max(3px, ${m.height}%)`,
                    animationDelay: i * 12 + "ms",
                  }}
                />
              ) : (
                <span className="absolute inset-x-0 bottom-0 mx-auto size-1 rounded-full bg-muted-foreground/40" />
              )}
            </span>
          );
        })}
        {guides.map((guide) => (
          <span
            key={guide.label}
            className="pointer-events-none absolute inset-x-0 border-t border-dashed border-muted-foreground/50"
            style={{ bottom: guide.at + "%" }}
          >
            <span className="absolute right-0 bottom-px rounded bg-card/85 px-1 text-2xs text-muted-foreground">
              {guide.label}
            </span>
          </span>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-2xs text-muted-foreground">
        <span>{format.date(days[0]!.day, false)}</span>
        <span>{gt`Today`}</span>
      </div>
    </figure>
  );
}

/** Four Monday-to-Sunday weeks of a yes/no habit, newest week last, today ringed. */
function Calendar({
  days,
  field,
  label,
  legend,
}: {
  days: readonly BodyDay[];
  field: Metric;
  label: string;
  legend: string;
}) {
  const format = useFormat();
  const monday = days.length - bodyWeeks(days).current.length;
  return (
    <figure className="mt-4">
      <div role="img" aria-label={label} className="grid grid-cols-7 justify-items-center gap-1.5">
        {format.letters.map(({ date, letter }) => (
          <span key={date} className="text-2xs text-muted-foreground">
            {letter}
          </span>
        ))}
        {slots.map((slot) => {
          const day = days[monday - 21 + slot];
          const value = day?.[field];
          return (
            <span
              key={slot}
              className={cn(
                "grid size-8 place-items-center rounded-full",
                !day && "invisible",
                value === 1 && "bg-primary text-primary-foreground",
                value === 0 && "border-2 border-muted-foreground/70",
                day && value === undefined && "bg-foreground/[0.07]",
                day === days.at(-1) && "ring-2 ring-ring ring-offset-2 ring-offset-card",
              )}
            >
              {value === 1 && <CheckIcon aria-hidden className="size-4" />}
            </span>
          );
        })}
      </div>
      <figcaption className="mt-2 text-xs text-muted-foreground">{legend}</figcaption>
    </figure>
  );
}

/** How far the log has come toward 4 weeks, 3 months and 1 year, and what each one shows. */
function Journey({ day, start, gains }: { day: number; start: string; gains: readonly string[] }) {
  const gt = useGT();
  const labels = [gt`4 weeks`, gt`3 months`, gt`1 year`];
  const reached = milestones.findLastIndex((stop) => day >= stop);
  const from = milestones[reached] ?? 0;
  const to = milestones[reached + 1];
  const progress = to === undefined ? 100 : ((reached + 1 + (day - from) / (to - from)) / 3) * 100;
  return (
    <details className="group mt-4 border-t pt-3">
      <summary className="cursor-pointer list-none">
        <span className="flex items-center justify-between gap-2 text-sm font-medium">
          {day > 0 ? gt`Day ${{ day }}` : start}
          <span className="flex items-center gap-1 text-muted-foreground">
            {gt`What it builds`}
            <ChevronDownIcon
              aria-hidden
              className="size-4 transition-transform group-open:rotate-180"
            />
          </span>
        </span>
        <span className="relative mt-3 mr-1.5 block h-1.5 rounded-full bg-foreground/10">
          <span
            className="absolute inset-y-0 left-0 rounded-full bg-primary"
            style={{ width: progress + "%" }}
          />
          {milestones.map((stop, i) => (
            <span
              key={stop}
              className={cn(
                "absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card",
                day >= stop ? "bg-primary" : "bg-muted-foreground",
              )}
              style={{ left: ((i + 1) / 3) * 100 + "%" }}
            />
          ))}
        </span>
        <span className="mt-2 grid grid-cols-3 text-right text-2xs text-muted-foreground">
          {labels.map((text) => (
            <span key={text}>{text}</span>
          ))}
        </span>
      </summary>
      <ol className="mt-3 space-y-1">
        {gains.map((gain, i) => (
          <li key={gain}>
            <b>{labels[i]}</b> · {gain}
          </li>
        ))}
      </ol>
    </details>
  );
}

function Habit({
  icon: Icon,
  title,
  why,
  days = 0,
  badge,
  locked = false,
  className,
  children,
}: {
  className: string;
  icon: LucideIcon;
  title: string;
  why: string;
  /** Current logging streak in days. */
  days?: number;
  badge?: ReactNode;
  locked?: boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  return (
    <article className={cn(card, className, locked && "border-dashed bg-transparent")}>
      <header className="flex items-center gap-3">
        <span
          className={cn(
            "grid size-10 shrink-0 place-items-center rounded-xl",
            locked ? "bg-foreground/10 text-muted-foreground" : "bg-primary/15 text-primary",
          )}
        >
          <Icon aria-hidden className="size-5" />
        </span>
        <h3 className="min-w-0 flex-1 text-lg leading-tight font-semibold">{title}</h3>
        {locked && (
          <span className="inline-flex items-center gap-1 rounded-full bg-foreground/10 px-2 py-0.5 text-sm font-medium">
            <LockIcon aria-hidden className="size-3.5" />
            {gt`Locked`}
          </span>
        )}
        {badge}
        {days > 1 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-foreground/10 px-2 py-0.5 text-sm font-medium">
            <FlameIcon aria-hidden className="size-4 text-warning" />
            {gt`${{ days }} days`}
          </span>
        )}
      </header>
      <p className="mt-2 text-muted-foreground">{why}</p>
      {children}
    </article>
  );
}

function CaffeineSummaryPill({ caffeine }: { readonly caffeine: BodyCaffeineSnapshot }) {
  const gt = useGT();
  const nowMg = caffeine.nowMg ?? 0;
  const atBedMg = caffeine.atBedMg;
  const todayDoses = caffeine.todayDoses;
  const freeDays = caffeine.caffeineFreeDays ?? 0;
  const isCaffeineFree = todayDoses === 0 && nowMg === 0;

  const label = isCaffeineFree
    ? freeDays > 0
      ? gt`0 mg caffeine · ${{ days: freeDays }}d free`
      : gt`0 mg caffeine`
    : todayDoses > 0
      ? atBedMg !== undefined
        ? gt`${{ nowMg }} mg now (${{ doses: todayDoses }} today) · ${{ atBedMg }} mg at bed`
        : gt`${{ nowMg }} mg now (${{ doses: todayDoses }} today)`
      : atBedMg !== undefined
        ? gt`${{ nowMg }} mg now · ${{ atBedMg }} mg at bed`
        : gt`${{ nowMg }} mg caffeine now`;

  return (
    <span data-body-caffeine-pill className="inline-flex items-center gap-1.5 tabular-nums">
      <span
        className={cn(
          "size-2 shrink-0 rounded-full",
          isCaffeineFree ? "bg-muted-foreground/60" : "bg-warning",
        )}
      />
      {label}
    </span>
  );
}

function CaffeineCard({
  caffeine,
  recent,
  week,
  className,
}: {
  readonly caffeine: BodyCaffeineSnapshot;
  readonly recent: readonly BodyDay[];
  readonly week: number;
  readonly className: string;
}) {
  const gt = useGT();
  const nowMg = caffeine.nowMg;
  const atBedMg = caffeine.atBedMg;
  const sleepLimitMg = caffeine.sleepLimitMg;
  const todayDoses = caffeine.todayDoses;
  const freeDays = caffeine.caffeineFreeDays ?? 0;
  const isCaffeineFree = todayDoses === 0 && (nowMg ?? 0) === 0;
  const lastDoseLabel = caffeine.lastDoseAt
    ? formatChicagoDateTime12h(caffeine.lastDoseAt)
    : undefined;
  const overSleepLimit =
    atBedMg !== undefined && sleepLimitMg !== undefined && atBedMg > sleepLimitMg;
  const maxDoses = Math.max(2, ...recent.map((day) => day.caffeineDoses ?? 0));
  const activeDays28 = recent.filter((day) => (day.caffeineDoses ?? 0) > 0).length;

  return (
    <Habit
      className={className}
      icon={CoffeeIcon}
      title={gt`Caffeine`}
      why={gt`Synced from your phone. Track active levels against your bedtime limit alongside your sleep window.`}
      badge={
        isCaffeineFree && freeDays > 0 ? (
          <span
            data-caffeine-free-badge
            className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2.5 py-0.5 text-sm font-medium text-foreground tabular-nums"
          >
            {gt`${{ days: freeDays }}d caffeine-free`}
          </span>
        ) : undefined
      }
    >
      <p className="mt-3 text-3xl font-semibold tabular-nums">
        {nowMg !== undefined
          ? nowMg === 0
            ? gt`0 mg`
            : gt`${{ mg: nowMg }} mg now`
          : todayDoses === 1
            ? gt`1 dose today`
            : gt`${{ count: todayDoses }} doses today`}
      </p>
      <p className="text-sm text-muted-foreground tabular-nums">
        {lastDoseLabel
          ? gt`Last dose ${{ when: lastDoseLabel }}`
          : gt`No caffeine doses logged yet`}
      </p>

      <div className="mt-3 grid grid-cols-3 gap-2">
        <Stat label={gt`Now`} value={nowMg !== undefined ? gt`${{ mg: nowMg }} mg` : "–"} />
        <Stat
          label={gt`At bedtime`}
          value={atBedMg !== undefined ? gt`${{ mg: atBedMg }} mg` : "–"}
        >
          {sleepLimitMg !== undefined && (
            <p
              className={cn(
                "truncate text-xs tabular-nums",
                overSleepLimit ? "font-medium text-warning" : "text-muted-foreground",
              )}
            >
              {gt`Target ≤ ${{ limit: sleepLimitMg }} mg`}
            </p>
          )}
        </Stat>
        <Stat
          label={gt`Today`}
          value={todayDoses === 1 ? gt`1 dose` : gt`${{ count: todayDoses }} doses`}
        >
          <p className="truncate text-xs text-muted-foreground tabular-nums">
            {gt`${{ active: activeDays28 }} of 28d logged`}
          </p>
        </Stat>
      </div>

      <Chart
        days={recent}
        week={week}
        label={gt`Daily doses`}
        mark={(day) => {
          const doses = day.caffeineDoses ?? 0;
          return doses > 0 ? { bottom: 0, height: (doses / maxDoses) * 100 } : undefined;
        }}
        describe={(day) => {
          const doses = day.caffeineDoses ?? 0;
          if (doses === 0) return gt`0 doses (caffeine-free)`;
          const lastTime = day.lastCaffeineDoseAt
            ? clockTime12h(day.lastCaffeineDoseAt)
            : undefined;
          if (lastTime) {
            return doses === 1
              ? gt`1 dose · ${{ time: lastTime }}`
              : gt`${{ count: doses }} doses · last ${{ time: lastTime }}`;
          }
          return doses === 1 ? gt`1 dose` : gt`${{ count: doses }} doses`;
        }}
      />
    </Habit>
  );
}

function Review({ days, className }: { days: readonly BodyDay[]; className: string }) {
  const gt = useGT();
  const format = useFormat();
  const { week, previous } = bodyWeeks(days);
  const first = week[0];
  const last = week.at(-1);
  if (!first || !last) return null;
  const steps = average(week, "steps");
  const windows = values(week, "window").length;
  const checks = values(week, "protein").length;
  return (
    <details className={cn(card, className, "group")}>
      <summary className="flex cursor-pointer list-none items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/15 text-primary">
          <CalendarDaysIcon aria-hidden className="size-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-lg leading-tight font-semibold">{gt`Last week`}</span>
          <span className="block text-sm text-muted-foreground">
            {format.date(first.day, false)} – {format.date(last.day, false)}
          </span>
        </span>
        <Delta value={change(steps, average(previous, "steps"))} />
        <ChevronDownIcon
          aria-hidden
          className="size-5 text-muted-foreground transition-transform group-open:rotate-180"
        />
      </summary>
      <div className="mt-3 grid grid-cols-3 gap-2">
        <Stat label={gt`Steps a day`} value={steps === undefined ? "–" : format.count(steps)} />
        <Stat label={gt`Sleep windows`} value={windows} />
        <Stat label={gt`Protein logs`} value={checks} />
      </div>
      <p className="mt-3">
        <b>{gt`Next step`}</b> ·{" "}
        {windows === 0
          ? gt`Tap Bedtime when you turn in tonight.`
          : checks < 7
            ? gt`Answer the protein question every day this week.`
            : gt`Keep your check-ins going.`}
      </p>
    </details>
  );
}

export function bodyCheckInProgress(snapshot: BodySnapshot | null | undefined): number | null {
  if (!snapshot) return null;
  const now = bodyDays(snapshot).at(-1);
  if (!now) return null;
  return [hasManualSleepCheckIn(now) ? 1 : undefined, now.protein, now.mobility, now.walk].filter(
    (value) => value !== undefined,
  ).length;
}

export function BodySummaryStrip({
  snapshot,
  onOpen,
}: {
  readonly snapshot: BodySnapshot | null | undefined;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const format = useFormat();
  if (!snapshot) return null;
  const days = bodyDays(snapshot);
  const now = days.at(-1);
  if (!now) return null;
  const steps = now.steps ?? 0;
  const goal = usual(days, "steps");
  const share = goal ? Math.round((steps / goal) * 100) : undefined;
  const done = [
    hasManualSleepCheckIn(now) ? 1 : undefined,
    now.protein,
    now.mobility,
    now.walk,
  ].filter((value) => value !== undefined).length;
  const run = streak(days, "steps");

  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full flex-wrap items-center gap-4 rounded-xl border bg-card px-4 py-3 text-left transition-colors hover:bg-accent/40"
    >
      <span className="relative grid size-12 shrink-0 place-items-center">
        <svg viewBox="0 0 120 120" aria-hidden className="absolute inset-0 -rotate-90">
          <Ring r={52} value={share ?? 0} className="stroke-primary" />
          <Ring r={40} value={done * 25} className="stroke-success" />
        </svg>
        <span className="text-2xs font-semibold tabular-nums">{done}/4</span>
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-sm font-semibold">{gt`Body`}</span>
          <span className="text-xs text-muted-foreground">{format.date(now.day)}</span>
          {run > 1 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-foreground/10 px-2 py-0.5 text-xs font-medium">
              <FlameIcon aria-hidden className="size-3.5 text-warning" />
              {gt`${{ run }}-day streak`}
            </span>
          )}
        </span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <span className="size-2 shrink-0 rounded-full bg-primary" />
            {now.steps === undefined
              ? gt`Waiting for today’s steps`
              : share === undefined
                ? gt`${{ steps: format.count(steps) }} steps`
                : gt`${{ steps: format.count(steps) }} steps · ${{ share }}% of your usual`}
          </span>
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <span className="size-2 shrink-0 rounded-full bg-success" />
            {gt`${{ done }} of 4 check-ins`}
          </span>
          {snapshot.caffeine && <CaffeineSummaryPill caffeine={snapshot.caffeine} />}
        </span>
      </span>
      <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
        {gt`Open Body`}
        <ArrowRightIcon aria-hidden className="size-3.5" />
      </span>
    </button>
  );
}

export function Body({
  snapshot,
  busy,
  failed,
  send,
  alwaysExpanded = false,
}: {
  snapshot: BodySnapshot | undefined;
  busy: boolean;
  failed: boolean;
  send: (request: BodyRequest) => unknown;
  alwaysExpanded?: boolean;
}) {
  const gt = useGT();
  const format = useFormat();
  const [open, setOpen] = useState(alwaysExpanded);
  const expanded = alwaysExpanded || open;
  const [minutes, setMinutes] = useState("");
  const [adjustingSleepDay, setAdjustingSleepDay] = useState<string | null>(null);
  const [adjustBed, setAdjustBed] = useState("03:00");
  const [adjustWake, setAdjustWake] = useState("10:00");
  const days = snapshot ? bodyDays(snapshot) : [];
  const now = days.at(-1);
  const retry = failed && (
    <p
      role="alert"
      className="flex items-center justify-between gap-3 rounded-2xl border bg-warning-surface p-3 text-base"
    >
      {gt`Couldn’t confirm your log.`}
      <button
        type="button"
        className={cn(chip, "flex-none px-4")}
        disabled={busy}
        onClick={() => send({ kind: "read" })}
      >{gt`Refresh log`}</button>
    </p>
  );
  if (!now)
    return (
      <section aria-label={gt`Body`} className="mb-3 grid gap-3">
        {retry || (
          <p role="status" className={cn(card, "flex items-center gap-4 text-muted-foreground")}>
            <svg viewBox="0 0 120 120" aria-hidden className="size-16 shrink-0">
              <Ring r={52} value={0} className="" />
              <Ring r={40} value={0} className="" />
            </svg>
            {gt`Checking your log…`}
          </p>
        )}
      </section>
    );

  const recent = days.slice(-28);
  const { current, last } = bodyWeeks(days);
  const save = (field: Field, value: number | null) =>
    send({ kind: "save", day: now.day, field, value });
  const toggle = (field: Field, value: number, label: string, check = true) => {
    const time = now[field];
    const isTime = field === "bed" || field === "wake";
    const selected = isTime
      ? time !== undefined && now.sources?.[field] !== "inferred"
      : time === value;
    return (
      <button
        key={field + value}
        type="button"
        className={chip}
        disabled={failed}
        aria-pressed={selected}
        onClick={() => save(field, selected ? null : value)}
      >
        {selected && check && (
          <CheckIcon aria-hidden className="size-4 motion-safe:animate-step-in" />
        )}
        {label}
        {selected && isTime && time !== undefined ? " · " + clockTime(time) : ""}
      </button>
    );
  };
  const row = (Icon: LucideIcon, label: string, hint: string | undefined, children: ReactNode) => (
    <div className="mt-4">
      <p className="mb-2 flex items-center gap-2 text-sm font-medium">
        <Icon aria-hidden className="size-4 text-muted-foreground" />
        {label}
        {hint && <span className="ml-auto font-normal text-muted-foreground">{hint}</span>}
      </p>
      <div className="flex gap-2">{children}</div>
    </div>
  );
  const bars = (
    field: Metric,
    label: string,
    text: (value: number) => string,
    top = 1,
    guides: readonly { at: number; label: string }[] = [],
    inferred?: (day: BodyDay) => boolean,
  ) => {
    const peak = Math.max(top, ...values(recent, field));
    return (
      <Chart
        days={recent}
        week={current.length}
        label={label}
        guides={guides.map((guide) => ({ ...guide, at: (guide.at / peak) * 100 }))}
        inferred={inferred}
        mark={(day) => {
          const value = day[field];
          return value === undefined ? undefined : { bottom: 0, height: (value / peak) * 100 };
        }}
        describe={(day) => {
          const value = day[field];
          return value === undefined ? undefined : text(value);
        }}
      />
    );
  };
  const yes = (period: readonly BodyDay[], field: Metric) =>
    values(period, field).filter((value) => value === 1).length;
  const answered = (period: readonly BodyDay[]) => {
    const logged = values(period, "protein").length;
    return logged ? gt`${{ yes: yes(period, "protein") }} of ${{ logged }}` : "–";
  };
  const mean = (period: readonly BodyDay[], field: Metric) => {
    const value = average(period, field);
    return value === undefined ? "–" : format.count(value);
  };
  const spread = (period: readonly BodyDay[], field: "start" | "wake") => {
    const value = clockSpread(period, field);
    return value === undefined ? "–" : format.span(value);
  };

  const steps = now.steps ?? 0;
  const goal = usual(days, "steps");
  const share = goal ? Math.round((steps / goal) * 100) : undefined;
  const done = [
    hasManualSleepCheckIn(now) ? 1 : undefined,
    now.protein,
    now.mobility,
    now.walk,
  ].filter((value) => value !== undefined).length;
  const run = streak(days, "steps");
  const latest = days.findLast((day) => day.window !== undefined);
  const turnedIn = days.findLast((day) => day.bed !== undefined)?.bed;
  const awaitingWake = turnedIn !== undefined && turnedIn > (latest?.wake ?? 0);
  const custom = now.walk !== undefined && !presets.includes(now.walk);

  const summaryBody = (
    <>
      <span className="relative grid size-32 shrink-0 place-items-center">
        <svg viewBox="0 0 120 120" aria-hidden className="absolute inset-0 -rotate-90">
          <Ring r={52} value={share ?? 0} className="stroke-primary" />
          <Ring r={40} value={done * 25} className="stroke-success" />
        </svg>
        <span className="text-center leading-none">
          <span className="block text-xl font-bold tabular-nums">{format.count(steps)}</span>
          <span className="text-2xs text-muted-foreground">{gt`steps`}</span>
        </span>
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className="text-xl font-semibold">{gt`Body`}</span>
          {!alwaysExpanded && (
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-5 text-muted-foreground transition-transform",
                expanded && "rotate-180",
              )}
            />
          )}
        </span>
        <span className="block text-sm text-muted-foreground">{format.date(now.day)}</span>
        <span className="mt-2 flex items-center gap-2">
          <span className="size-2.5 shrink-0 rounded-full bg-primary" />
          {now.steps === undefined
            ? gt`Waiting for today’s steps`
            : share === undefined
              ? gt`Learning your usual day`
              : gt`${{ share }}% of your usual`}
        </span>
        <span className="flex items-center gap-2">
          <span className="size-2.5 shrink-0 rounded-full bg-success" />
          {gt`${{ done }} of 4 check-ins`}
        </span>
        {run > 1 && (
          <span className="mt-2 inline-flex items-center gap-1 rounded-full bg-foreground/10 px-2 py-0.5 text-sm font-medium">
            <FlameIcon aria-hidden className="size-4 text-warning" />
            {gt`${{ run }}-day streak`}
          </span>
        )}
      </span>
    </>
  );

  return (
    <section aria-label={gt`Body`} className="mb-3 grid gap-4">
      {alwaysExpanded ? (
        <div className={cn(card, "flex flex-wrap items-center gap-5")}>{summaryBody}</div>
      ) : (
        <button
          type="button"
          className={cn(
            card,
            "flex w-full items-center gap-4 text-left transition-[scale] duration-150 active:scale-[0.99]",
          )}
          aria-expanded={expanded}
          onClick={() => setOpen(!open)}
        >
          {summaryBody}
        </button>
      )}
      {retry}
      {expanded && (
        <div className="grid items-start gap-4 motion-safe:animate-step-in sm:grid-cols-2">
          <div className={column}>
            <div className={cn(card, "order-1")} aria-busy={busy}>
              <header className="flex items-baseline justify-between gap-2">
                <h3 className="text-lg font-semibold">{gt`Check in`}</h3>
                <span className="text-sm text-muted-foreground">{gt`Tap again to clear`}</span>
              </header>
              {row(
                MoonIcon,
                gt`Sleep`,
                gt`Records the time now`,
                <>
                  {toggle("bed", 1, gt`Bedtime`)}
                  {toggle("wake", 1, gt`Woke up`)}
                </>,
              )}
              {row(
                BeefIcon,
                gt`Protein today`,
                undefined,
                <>
                  {toggle("protein", 1, gt`Yes`)}
                  {toggle("protein", 0, gt`No`)}
                </>,
              )}
              {row(
                PersonStandingIcon,
                gt`5-minute mobility`,
                undefined,
                toggle("mobility", 1, gt`Done today`),
              )}
              {row(
                ActivityIcon,
                gt`How your back feels`,
                gt`1 worst · 5 best`,
                [1, 2, 3, 4, 5].map((n) => toggle("back", n, String(n), false)),
              )}
              {row(
                FootprintsIcon,
                gt`Minutes walked`,
                undefined,
                presets.map((n) => toggle("walk", n, String(n), false)),
              )}
              <form
                className="mt-2 flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (minutes !== "") {
                    save("walk", Number(minutes));
                    setMinutes("");
                  }
                }}
              >
                {custom && toggle("walk", now.walk ?? 0, format.span(now.walk ?? 0))}
                <input
                  className="min-h-12 w-0 flex-1 rounded-xl border bg-transparent px-3"
                  aria-label={gt`Other minutes`}
                  type="number"
                  inputMode="numeric"
                  min="0"
                  max="1440"
                  required
                  placeholder={gt`Other`}
                  value={minutes}
                  onChange={(event) => setMinutes(event.target.value)}
                />
                <button
                  className={cn(chip, "flex-none px-4")}
                  disabled={failed || !minutes}
                >{gt`Save`}</button>
              </form>
            </div>

            <Habit
              className="order-4"
              icon={MoonIcon}
              title={gt`Sleep window`}
              why={gt`Steady hours are the aim here, not perfect sleep. See how regular your bedtime and wake time are.`}
              days={streak(days, "window")}
            >
              {latest?.start !== undefined &&
              latest.wake !== undefined &&
              latest.window !== undefined ? (
                <>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <p className="text-3xl font-semibold tabular-nums">
                      {clockTime(latest.start)} – {clockTime(latest.wake)}
                    </p>
                    {latest.sleepSource === "inferred" && (
                      <span
                        data-sleep-estimated
                        className="inline-flex items-center gap-1 rounded-full bg-foreground/[0.07] px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
                      >
                        {gt`Estimated`}
                        {latest.sleepConfidence !== undefined && (
                          <span className="opacity-75">
                            ·{" "}
                            {latest.sleepConfidence >= 0.75
                              ? gt`High`
                              : latest.sleepConfidence >= 0.5
                                ? gt`Med`
                                : gt`Low`}
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {format.date(latest.day)} · {gt`${{ span: format.span(latest.window) }} in bed`}
                    {latest.sleep !== undefined &&
                      ` · ${gt`~${{ span: format.span(latest.sleep) }} asleep`}`}
                    {latest.sleepSource === "inferred" && latest.sleepBasis
                      ? ` · ${latest.sleepBasis}`
                      : ""}
                  </p>
                  {latest.sleepSource === "inferred" && (
                    <div className="mt-2.5 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={failed || busy}
                          onClick={() => {
                            setAdjustingSleepDay(null);
                            send({ kind: "confirmSleep", day: latest.day });
                          }}
                          className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/10 px-3 text-xs font-medium text-foreground transition-colors hover:bg-primary/20 disabled:opacity-60"
                        >
                          <CheckIcon aria-hidden className="size-3.5" />
                          {gt`Confirm`}
                        </button>
                        <button
                          type="button"
                          disabled={failed || busy}
                          onClick={() => {
                            if (adjustingSleepDay === latest.day) {
                              setAdjustingSleepDay(null);
                            } else {
                              setAdjustBed(clockTime(latest.start!));
                              setAdjustWake(clockTime(latest.wake!));
                              setAdjustingSleepDay(latest.day);
                            }
                          }}
                          className="inline-flex min-h-9 items-center rounded-lg border px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-60"
                        >
                          {gt`Adjust`}
                        </button>
                      </div>
                      {adjustingSleepDay === latest.day && (
                        <form
                          className="flex flex-wrap items-end gap-2 rounded-xl border bg-muted/30 p-3"
                          onSubmit={(event) => {
                            event.preventDefault();
                            const wakeMs = chicagoLocalToEpochMs(latest.day, adjustWake);
                            let bedMs = chicagoLocalToEpochMs(latest.day, adjustBed);
                            if (bedMs >= wakeMs) {
                              const prevDay = new Date(
                                Date.parse(`${latest.day}T12:00:00Z`) - 86_400_000,
                              )
                                .toISOString()
                                .slice(0, 10);
                              bedMs = chicagoLocalToEpochMs(prevDay, adjustBed);
                            }
                            if (wakeMs > bedMs && wakeMs - bedMs <= 86_400_000) {
                              send({
                                kind: "adjustSleep",
                                day: latest.day,
                                bed: bedMs,
                                wake: wakeMs,
                              });
                              setAdjustingSleepDay(null);
                            }
                          }}
                        >
                          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                            <span>{gt`Bedtime`}</span>
                            <input
                              type="time"
                              required
                              value={adjustBed}
                              onChange={(event) => setAdjustBed(event.target.value)}
                              className="min-h-9 rounded-lg border bg-background px-2 text-sm text-foreground tabular-nums"
                            />
                          </label>
                          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                            <span>{gt`Wake time`}</span>
                            <input
                              type="time"
                              required
                              value={adjustWake}
                              onChange={(event) => setAdjustWake(event.target.value)}
                              className="min-h-9 rounded-lg border bg-background px-2 text-sm text-foreground tabular-nums"
                            />
                          </label>
                          <button
                            type="submit"
                            disabled={failed || busy}
                            className="inline-flex min-h-9 items-center rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                          >
                            {gt`Save`}
                          </button>
                        </form>
                      )}
                    </div>
                  )}
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <Stat label={gt`Bedtime range`} value={spread(current, "start")}>
                      <p className="truncate text-xs text-muted-foreground">
                        {gt`Last week ${{ range: spread(last, "start") }}`}
                      </p>
                    </Stat>
                    <Stat label={gt`Wake range`} value={spread(current, "wake")}>
                      <p className="truncate text-xs text-muted-foreground">
                        {gt`Last week ${{ range: spread(last, "wake") }}`}
                      </p>
                    </Stat>
                  </div>
                  <Chart
                    days={recent}
                    week={current.length}
                    label={gt`Time in bed`}
                    floating
                    inferred={(day) => day.sleepSource === "inferred"}
                    guides={[
                      { at: (14 / 18) * 100, label: "00:00" },
                      { at: (8 / 18) * 100, label: "06:00" },
                      { at: (2 / 18) * 100, label: "12:00" },
                    ]}
                    mark={(day) => {
                      if (day.start === undefined || day.window === undefined) return undefined;
                      // The plot runs from 20:00 at the top to 14:00 the next day at the bottom (18h).
                      const top = Math.min(((clockMinutes(day.start) + 240) % 1440) / 10.8, 97);
                      const height = Math.min(day.window / 10.8, 100 - top);
                      return { bottom: 100 - top - height, height };
                    }}
                    describe={(day) =>
                      day.start === undefined || day.wake === undefined || day.window === undefined
                        ? undefined
                        : `${clockTime(day.start)} – ${clockTime(day.wake)} · ${format.span(day.window)}${day.sleepSource === "inferred" ? ` (${gt`Est.`})` : ""}`
                    }
                  />
                </>
              ) : (
                <p className="mt-3 rounded-xl border border-dashed p-3">
                  {awaitingWake
                    ? gt`Bedtime logged at ${{ time: clockTime(turnedIn) }}. Tap Woke up when you’re up and your first night appears here.`
                    : gt`Tap Bedtime tonight and Woke up in the morning. Your first night appears here as a bar.`}
                </p>
              )}
              {now.sleep !== undefined && (
                <p className="mt-3 font-medium">
                  {now.sources?.sleep === "inferred"
                    ? gt`Estimated sleep · ${{ span: format.span(now.sleep) }}`
                    : gt`Phone · ${{ span: format.span(now.sleep) }} in the last 24 hours`}
                </p>
              )}
              {values(recent, "sleep").length > 0 &&
                bars(
                  "sleep",
                  recent.some((day) => day.sleep !== undefined && day.sources?.sleep === "inferred")
                    ? gt`Estimated sleep`
                    : gt`Phone sleep`,
                  format.span,
                  1,
                  [],
                  (day) => day.sources?.sleep === "inferred",
                )}
              <p className="mt-3 text-sm text-muted-foreground">{gt`Time in bed can include time awake.`}</p>
              <Journey
                day={tracked(days, ["bed", "wake"])}
                start={gt`Starts with your first entry`}
                gains={[
                  gt`See your usual hours.`,
                  gt`Compare your monthly ranges.`,
                  gt`See how your timing changes with the seasons.`,
                ]}
              />
            </Habit>

            <Habit
              className="order-6"
              icon={BeefIcon}
              title={gt`Protein`}
              why={gt`One tap a day shows how often your meals include protein.`}
              days={streak(days, "protein")}
            >
              <div className="mt-3 grid grid-cols-2 gap-2">
                <Stat label={gt`Yes this week`} value={answered(current)} />
                <Stat label={gt`Yes last week`} value={answered(last)} />
              </div>
              <Calendar
                days={days}
                field="protein"
                label={gt`Protein, last 4 weeks`}
                legend={gt`Filled: yes · Outlined: no · Gray: no entry · Ring: today`}
              />
              <Journey
                day={tracked(days, ["protein"])}
                start={gt`Starts with your first entry`}
                gains={[
                  gt`Count the days you said yes.`,
                  gt`Compare how often you logged each month.`,
                  gt`See which months were consistent.`,
                ]}
              />
            </Habit>
          </div>
          <div className={column}>
            <Review className="order-2" days={days} />

            <Habit
              className="order-3"
              icon={FootprintsIcon}
              title={gt`Daily walk`}
              why={gt`A daily walk is the easiest habit to keep, and your phone counts it for you.`}
              days={run}
            >
              <div className="mt-3 grid grid-cols-3 gap-2">
                <Stat label={gt`This week`} value={mean(current, "steps")}>
                  <Delta value={change(average(current, "steps"), average(last, "steps"))} />
                </Stat>
                <Stat label={gt`Last week`} value={mean(last, "steps")} />
                <Stat
                  label={gt`Best day`}
                  value={format.count(Math.max(0, ...values(recent, "steps")))}
                />
              </div>
              {bars(
                "steps",
                gt`Steps`,
                format.count,
                goal,
                goal ? [{ at: goal, label: gt`usual ${{ steps: format.count(goal) }}` }] : [],
              )}
              {values(recent, "walk").length > 0 && bars("walk", gt`Minutes walked`, format.span)}
              <Journey
                day={tracked(days, ["steps", "walk"])}
                start={gt`Starts with your first entry`}
                gains={[
                  gt`Find your usual step count.`,
                  gt`Compare busier and quieter weeks.`,
                  gt`See seasonal changes in your walks.`,
                ]}
              />
            </Habit>

            {snapshot?.caffeine && (
              <CaffeineCard
                className="order-5"
                caffeine={snapshot.caffeine}
                recent={recent}
                week={current.length}
              />
            )}

            <Habit
              className="order-7"
              icon={PersonStandingIcon}
              title={gt`5-minute mobility`}
              why={gt`Log your five minutes and rate your back, so you can see the two side by side.`}
              days={streak(days, "mobility")}
            >
              <div className="mt-3 grid grid-cols-3 gap-2">
                <Stat label={gt`This week`} value={yes(current, "mobility")} />
                <Stat label={gt`Last week`} value={yes(last, "mobility")} />
                <Stat label={gt`Back avg`} value={average(current, "back") ?? "–"} />
              </div>
              <Calendar
                days={days}
                field="mobility"
                label={gt`Mobility, last 4 weeks`}
                legend={gt`Filled: done · Gray: no entry · Ring: today`}
              />
              {values(recent, "back").length > 0 &&
                bars("back", gt`Back rating`, (n) => gt`${{ n }} of 5`, 5)}
              <Journey
                day={tracked(days, ["mobility", "back"])}
                start={gt`Starts with your first entry`}
                gains={[
                  gt`Find your usual rating.`,
                  gt`Compare weeks with different routines.`,
                  gt`Look back at your ratings over the year.`,
                ]}
              />
            </Habit>

            <Habit
              className="order-8"
              icon={DumbbellIcon}
              title={gt`Strength`}
              why={gt`This log stays locked until your care team clears strength work and the surgery team confirms it.`}
              locked
            >
              <Journey
                day={0}
                start={gt`Starts after clearance`}
                gains={[
                  gt`After clearance, see your first month of entries.`,
                  gt`Compare weeks you logged.`,
                  gt`Review your routine over the year.`,
                ]}
              />
            </Habit>
          </div>
        </div>
      )}
    </section>
  );
}
