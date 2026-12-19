import {
  ThreadId,
  type BodyRequest,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  countTodayCategories,
  createTodayCacheStore,
  filterTodayCards,
  formatTodayCategory,
  inSorting,
  ticketLine,
  todayCardDetails,
  todayCardPriority,
  todayPrimaryStep,
  type TodayAction,
  type TodayCard,
  type TodayMode,
} from "@t3tools/client-runtime/state/today";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  BriefcaseIcon,
  CheckIcon,
  CircleAlertIcon,
  Clock3Icon,
  HeartPulseIcon,
  InboxIcon,
  LayersIcon,
  ListFilterIcon,
  MessageSquareIcon,
  RotateCcwIcon,
  SearchIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { isElectron } from "~/env";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  createTodayClientController,
  useTodaySnapshot,
  webTodayController,
  type TodayReadFn,
} from "../../state/today";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { RefreshIcon } from "../ui/refresh-icon";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Body, BodySummaryStrip, bodyCheckInProgress } from "./Body";
import { TodayNeedsYou } from "./TodayNeedsYou";
import { TodayQuotaStrip } from "./TodayQuotaStrip";

export type TodaySpace = TodayMode | "Body";
const PAGE_SIZE = 40;
const AUTO_REFRESH_MS = 30_000;

export function TodayPage() {
  const environmentId = usePrimaryEnvironmentId();
  const navigate = useNavigate();

  return (
    <TodayWorkspace
      environmentId={environmentId}
      onOpen={(ref) =>
        navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(ref),
        })
      }
      onOpenUsage={() => navigate({ to: "/usage" })}
    />
  );
}

export interface TodayWorkspaceProps {
  readonly environmentId: EnvironmentId | null;
  readonly onOpen: (ref: ScopedThreadRef) => unknown;
  readonly onOpenUsage?: (() => unknown) | undefined;
  readonly read?: TodayReadFn | undefined;
  readonly initialSpace?: TodaySpace | undefined;
}

export function TodayWorkspace({
  environmentId,
  onOpen,
  onOpenUsage,
  read,
  initialSpace = "Personal",
}: TodayWorkspaceProps) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [customController] = useState(() =>
    read ? createTodayClientController(createTodayCacheStore(), read) : null,
  );
  const controller = customController ?? webTodayController;
  const snapshot = useTodaySnapshot(environmentId, controller.store);

  const [space, setSpace] = useState<TodaySpace>(initialSpace);
  const [sorting, setSorting] = useState(false);
  const [groupBy, setGroupBy] = useState<"urgency" | "category">("urgency");
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);
  const [lastAnswer, setLastAnswer] = useState<{
    readonly mode: TodayMode;
    readonly id: string;
    readonly action: "done" | "step";
  } | null>(null);
  const [pendingCardId, setPendingCardId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const detailsRefs = useRef(new Map<string, HTMLDetailsElement>());

  const activeMode: TodayMode = space === "Work" ? "Work" : "Personal";
  const modeState = snapshot[activeMode];
  const personalOpenCount = snapshot.Personal.rows.filter((row) => !inSorting(row)).length;
  const workOpenCount = snapshot.Work.rows.filter((row) => !inSorting(row)).length;
  const bodyCheckIns = bodyCheckInProgress(snapshot.body);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads cached/fresh Today and Body data on mount or environment change without blocking cached render
  useEffect(() => {
    if (!environmentId) return;
    controller.prefetch(environmentId);
  }, [controller, environmentId]);

  const backgroundRefresh = useEffectEvent(() => {
    if (!environmentId || document.hidden) return;
    setNowMs(Date.now());
    if (space === "Body") {
      void controller.loadBody(environmentId);
    } else {
      void controller.loadMode(environmentId, space);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps Today updated in the background while the page is visible
  useEffect(() => {
    const timer = setInterval(backgroundRefresh, AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  const switchSpace = (next: TodaySpace) => {
    setSpace(next);
    setSelectedCategory(null);
    setQuery("");
    setVisibleLimit(PAGE_SIZE);
    if (next === "Body") {
      setSorting(false);
      if (environmentId) void controller.loadBody(environmentId);
    } else if (environmentId) {
      void controller.loadMode(environmentId, next);
    }
  };

  const toggleSorting = (nextSorting: boolean) => {
    setSorting(nextSorting);
    setSelectedCategory(null);
    setVisibleLimit(PAGE_SIZE);
  };

  const handleManualRefresh = () => {
    if (!environmentId) return;
    if (space === "Body") {
      void controller.loadBody(environmentId, { force: true });
    } else {
      void controller.loadMode(environmentId, space, { force: true });
      if (space === "Personal") void controller.loadBody(environmentId, { force: true });
    }
  };

  const handleAction = async (
    mode: TodayMode,
    action: TodayAction,
    row?: TodayCard,
    group?: readonly TodayCard[],
  ) => {
    if (!environmentId) return;
    if (row) setPendingCardId(row.id);
    const result = await controller.act(environmentId, mode, action, row, group);
    setPendingCardId(null);
    if (!result.ok) return;
    if ((action === "done" || action === "step") && row) {
      setLastAnswer({ mode, id: row.id, action });
    } else if (action === "undo" || action === "reopen") {
      setLastAnswer(null);
    }
    if (result.thread) {
      await onOpen(scopeThreadRef(environmentId, ThreadId.make(result.thread)));
    }
  };

  const handleBodySend = (request: BodyRequest) => {
    if (!environmentId) return;
    if (request.kind === "read") {
      void controller.loadBody(environmentId, { force: true });
      return;
    }
    void controller.logBody(environmentId, request);
  };

  const formatDate = (text: string) =>
    /^\d{4}-\d\d-\d\d$/.test(text)
      ? new Intl.DateTimeFormat(locale, {
          weekday: "short",
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }).format(Date.parse(text))
      : text;

  const isRefreshing = space === "Body" ? snapshot.bodyRefreshing : modeState.refreshing;
  const lastUpdatedAt =
    space === "Body"
      ? (snapshot.bodyFetchedAt ?? snapshot.bodyLoadedAt)
      : (modeState.fetchedAt ?? modeState.loadedAt);

  const updatedLabel = (() => {
    if (isRefreshing) return gt`Refreshing…`;
    if (lastUpdatedAt === null) return "";
    const diffSeconds = Math.max(0, Math.round((nowMs - lastUpdatedAt) / 1000));
    if (diffSeconds < 45) return gt`Updated just now`;
    const minutes = Math.round(diffSeconds / 60);
    if (minutes < 60) return gt`Updated ${{ minutes }}m ago`;
    const hours = Math.round(minutes / 60);
    return gt`Updated ${{ hours }}h ago`;
  })();

  const allRows = modeState.rows;
  const openRows = allRows.filter((row) => !inSorting(row));
  const sortingRows = allRows.filter((row) => inSorting(row));
  const scopeRows = sorting ? sortingRows : openRows;
  const categories = countTodayCategories(scopeRows);

  const activeCategory =
    selectedCategory !== null && categories.some((category) => category.key === selectedCategory)
      ? selectedCategory
      : null;

  const filteredRows = filterTodayCards(allRows, {
    sorting,
    category: activeCategory,
    query,
  });

  const hasFilter = activeCategory !== null || query.trim().length > 0;
  const showStructuredOpen = !sorting && !hasFilter;

  const spotlightRows = showStructuredOpen
    ? openRows
        .toSorted((a, b) => todayCardPriority(a) - todayCardPriority(b))
        .filter((row) => todayCardPriority(row) < 2)
    : [];
  const spotlightIds = new Set(spotlightRows.map((row) => row.id));
  const remainingOpenRows = showStructuredOpen
    ? openRows.filter((row) => !spotlightIds.has(row.id))
    : [];

  const groupedOpenSections = (() => {
    if (!showStructuredOpen) return [];
    const groups = new Map<string, TodayCard[]>();
    for (const row of remainingOpenRows) {
      const key = groupBy === "urgency" ? (row.band ?? row.section) : row.section;
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }
    return Array.from(groups, ([key, items]) => ({
      key,
      label: groupBy === "category" ? formatTodayCategory(key) : key,
      items,
    }));
  })();

  const answeredCard =
    lastAnswer && lastAnswer.mode === activeMode
      ? allRows.find((row) => row.id === lastAnswer.id && row.undo)
      : undefined;

  const renderCard = (row: TodayCard) => {
    const busy = pendingCardId === row.id;
    const stepText = todayPrimaryStep(row);
    const summaryText = sorting && row.proof ? row.proof : stepText;
    const whyText = row.why?.trim() ?? "";
    const showSummary =
      summaryText.trim().length > 0 && summaryText.trim().toLowerCase() !== whyText.toLowerCase();
    const options = row.options?.filter((option) => option.label.trim().length > 0) ?? [];
    const details = todayCardDetails(row, summaryText);
    const categoryLabel = formatTodayCategory(row.section);
    const supportDays = row.days !== undefined ? Math.round(row.days) : undefined;

    return (
      <article
        key={row.id}
        className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 shadow-2xs transition-colors hover:border-border/80 wrap-anywhere"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary" size="sm">
            {categoryLabel}
          </Badge>
          {row.band && row.band !== row.section && (
            <Badge variant={row.band === "Today" ? "warning" : "outline"} size="sm">
              {row.band}
            </Badge>
          )}
          {row.state === "reopened" && (
            <Badge variant="error" size="sm">
              {gt`Reopened`}
            </Badge>
          )}
          {row.state === "followup" && (
            <Badge variant="warning" size="sm">
              {gt`Follow-up`}
            </Badge>
          )}
          {sorting && (
            <Badge variant="outline" size="sm">
              {row.state}
            </Badge>
          )}
          {row.move === "You" && (
            <Badge variant="warning" size="sm">
              {supportDays !== undefined
                ? gt`Your turn · ${{ days: supportDays }}d`
                : gt`Your turn`}
            </Badge>
          )}
          {row.move === "Support" && (
            <Badge variant="info" size="sm">
              {supportDays !== undefined
                ? gt`Waiting on Support · ${{ days: supportDays }}d`
                : gt`Waiting on Support`}
            </Badge>
          )}
          {row.move === "Settled" && (
            <Badge variant="success" size="sm">
              {gt`Settled`}
            </Badge>
          )}
          {row.latest && (
            <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
              <Clock3Icon aria-hidden className="size-3" />
              {formatDate(row.latest)}
            </span>
          )}
        </div>

        <div className="space-y-1.5">
          <h3 className="text-base leading-snug font-semibold text-foreground">{row.title}</h3>
          {whyText && (
            <p className="text-sm leading-relaxed text-foreground/85" data-today-why>
              {whyText}
            </p>
          )}
          {showSummary && (
            <p className="text-sm leading-relaxed text-muted-foreground">{summaryText}</p>
          )}
        </div>

        {options.length > 0 && (
          <div className="flex flex-col gap-1.5" data-today-options>
            {options.map((option) => (
              <button
                key={`${option.label}-${option.action ?? ""}-${option.detail ?? ""}`}
                type="button"
                disabled={busy}
                onClick={() => {
                  if (option.action) {
                    void handleAction(activeMode, option.action, row);
                  } else {
                    const detailsEl = detailsRefs.current.get(row.id);
                    if (detailsEl) detailsEl.open = true;
                  }
                }}
                className={cn(
                  "flex w-full items-start justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors disabled:opacity-50",
                  option.recommended
                    ? "border-primary/35 bg-primary/[0.06] text-foreground hover:border-primary/50 hover:bg-primary/[0.1]"
                    : "border-border/70 bg-muted/25 text-foreground/90 hover:border-border hover:bg-muted/50",
                )}
              >
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block font-medium text-foreground">{option.label}</span>
                  {option.detail && (
                    <span className="block leading-snug text-muted-foreground">
                      {option.detail}
                    </span>
                  )}
                </span>
                {option.recommended && (
                  <Badge variant="secondary" size="sm" className="shrink-0">
                    {gt`Recommended`}
                  </Badge>
                )}
              </button>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {sorting ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void handleAction(activeMode, "reopen", row)}
            >
              <RotateCcwIcon aria-hidden />
              {gt`Reopen`}
            </Button>
          ) : (
            <>
              <Button
                variant="default"
                size="sm"
                disabled={busy}
                onClick={() => void handleAction(activeMode, "done", row)}
              >
                <CheckIcon aria-hidden />
                {gt`Done`}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void handleAction(activeMode, "step", row)}
              >
                {gt`I did my part`}
              </Button>
            </>
          )}
          {!sorting && row.draft && !row.approved && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void handleAction(activeMode, "approve", row)}
            >
              {gt`Approve draft`}
            </Button>
          )}
          {row.undo && (
            <Button
              variant="ghost-muted"
              size="sm"
              disabled={busy}
              onClick={() => void handleAction(activeMode, "undo", row)}
            >
              {gt`Undo`}
            </Button>
          )}
        </div>

        <details
          ref={(el) => {
            if (el) detailsRefs.current.set(row.id, el);
            else detailsRefs.current.delete(row.id);
          }}
          className="group border-t border-border/60 pt-2 text-sm"
        >
          <summary className="cursor-pointer list-none text-xs font-medium text-muted-foreground hover:text-foreground">
            {gt`Details and chat`}
          </summary>
          <div className="mt-2.5 space-y-2 text-sm text-muted-foreground">
            {details.notes.map((line) => (
              <p key={line} className="leading-relaxed text-foreground/90">
                {line}
              </p>
            ))}
            {row.changed && (
              <p className="text-xs text-muted-foreground">
                {categoryLabel} · {row.changed}
              </p>
            )}
            {row.move && <p className="text-xs text-muted-foreground">{ticketLine(row)}</p>}
            {details.unchecked && (
              <p className="text-xs text-muted-foreground">{details.unchecked}</p>
            )}
            {row.draft && (
              <blockquote className="rounded-lg border-l-2 border-primary/50 bg-muted/40 px-3 py-2 text-xs text-foreground">
                <p>{row.draft}</p>
                <p className="mt-1 font-medium text-muted-foreground">
                  {row.approved ? gt`Approved locally` : gt`Draft only`}
                </p>
              </blockquote>
            )}
            <div className="flex flex-wrap gap-2 pt-1">
              {!sorting && row.draft && !row.approved && (
                <Button
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => void handleAction(activeMode, "approve", row)}
                >
                  {gt`Approve draft only`}
                </Button>
              )}
              <Button
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => void handleAction(activeMode, "chat", row)}
              >
                <MessageSquareIcon aria-hidden />
                {gt`Start chat`}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => void handleAction(activeMode, "talk", row)}
              >
                {gt`Talk it through`}
              </Button>
            </div>
          </div>
        </details>
      </article>
    );
  };

  const renderPaginatedGrid = (items: readonly TodayCard[]) => {
    const shown = items.slice(0, visibleLimit);
    const remaining = items.length - shown.length;
    return (
      <>
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">{shown.map(renderCard)}</div>
        {remaining > 0 && (
          <div className="mt-4 flex justify-center">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setVisibleLimit((current) => current + PAGE_SIZE)}
            >
              {gt`Show more (${{ count: remaining }} remaining)`}
            </Button>
          </div>
        )}
      </>
    );
  };

  const modeErrorText =
    modeState.error === "unavailable" ? gt`Today is unavailable. Try refreshing.` : modeState.error;

  const isColdLoading =
    space !== "Body" && modeState.loadedAt === null && modeState.refreshing && !allRows.length;

  return (
    <SidebarInset
      {...workspaceAreaProps("today", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader
          electron={isElectron}
          className="border-b border-border/60 bg-background"
        >
          <WorkspaceBreadcrumb ariaLabel={gt`Today breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate font-semibold">{gt`Today`}</h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="min-w-0 flex-1" />
          <div
            className="hidden items-center [-webkit-app-region:no-drag] md:flex"
            data-workspace-titlebar-controls
          >
            <TodayQuotaStrip
              environmentId={environmentId}
              onOpenUsage={onOpenUsage ? () => void onOpenUsage() : undefined}
            />
          </div>
          <div
            className="flex items-center gap-2 [-webkit-app-region:no-drag]"
            data-workspace-titlebar-controls
          >
            {updatedLabel && (
              <span className="hidden text-xs text-muted-foreground tabular-nums sm:inline">
                {updatedLabel}
              </span>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={isRefreshing || !environmentId}
              onClick={handleManualRefresh}
            >
              <RefreshIcon refreshing={isRefreshing} />
              {gt`Refresh`}
            </Button>
          </div>
        </WorkspacePageHeader>

        <TodayQuotaStrip
          environmentId={environmentId}
          onOpenUsage={onOpenUsage ? () => void onOpenUsage() : undefined}
          className="border-b border-border/60 bg-background px-4 py-1.5 md:hidden"
        />

        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-7xl flex-col gap-5 px-4 py-5 sm:px-6 lg:px-8">
            {space !== "Body" && (
              <TodayNeedsYou primaryEnvironmentId={environmentId} onOpen={onOpen} />
            )}
            <div className="flex flex-wrap items-center gap-3">
              <div
                role="group"
                aria-label={gt`Today spaces`}
                className="inline-flex rounded-xl border bg-muted/40 p-1"
              >
                <button
                  type="button"
                  aria-pressed={space === "Personal"}
                  onClick={() => switchSpace("Personal")}
                  className={cn(
                    "inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors",
                    space === "Personal"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <UserIcon aria-hidden className="size-3.5" />
                  <span>{gt`Personal`}</span>
                  {snapshot.Personal.loadedAt !== null && (
                    <>
                      {" "}
                      <span className="rounded-full bg-muted px-1.5 py-0.5 text-2xs tabular-nums">
                        {personalOpenCount}
                      </span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  aria-pressed={space === "Work"}
                  onClick={() => switchSpace("Work")}
                  className={cn(
                    "inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors",
                    space === "Work"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <BriefcaseIcon aria-hidden className="size-3.5" />
                  <span>{gt`Work`}</span>
                  {snapshot.Work.loadedAt !== null && (
                    <>
                      {" "}
                      <span className="rounded-full bg-muted px-1.5 py-0.5 text-2xs tabular-nums">
                        {workOpenCount}
                      </span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  aria-pressed={space === "Body"}
                  onClick={() => switchSpace("Body")}
                  className={cn(
                    "inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors",
                    space === "Body"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <HeartPulseIcon aria-hidden className="size-3.5" />
                  <span>{gt`Body`}</span>
                  {bodyCheckIns !== null && (
                    <>
                      {" "}
                      <span className="rounded-full bg-muted px-1.5 py-0.5 text-2xs tabular-nums">
                        {bodyCheckIns}/4
                      </span>
                    </>
                  )}
                </button>
              </div>

              {space !== "Body" && (
                <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
                  <div className="relative min-w-44 flex-1 sm:max-w-xs sm:flex-initial">
                    <Input
                      type="search"
                      size="sm"
                      aria-label={gt`Search items`}
                      placeholder={gt`Search items…`}
                      value={query}
                      onChange={(event) => {
                        setQuery(event.target.value);
                        setVisibleLimit(PAGE_SIZE);
                      }}
                    />
                    {query && (
                      <button
                        type="button"
                        aria-label={gt`Clear search`}
                        onClick={() => {
                          setQuery("");
                          setVisibleLimit(PAGE_SIZE);
                        }}
                        className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                      >
                        <XIcon aria-hidden className="size-3.5" />
                      </button>
                    )}
                  </div>

                  {showStructuredOpen && remainingOpenRows.length > 0 && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setGroupBy((current) => (current === "urgency" ? "category" : "urgency"))
                      }
                    >
                      <LayersIcon aria-hidden />
                      {groupBy === "urgency" ? gt`Group by category` : gt`Group by urgency`}
                    </Button>
                  )}

                  <Button
                    variant={sorting ? "secondary" : "outline"}
                    size="sm"
                    aria-pressed={sorting}
                    onClick={() => toggleSorting(!sorting)}
                  >
                    <InboxIcon aria-hidden />
                    <span>{sorting ? gt`Back to Today` : gt`Review / Sorting`}</span>
                    {modeState.loadedAt !== null && (
                      <span className="rounded-full bg-foreground/10 px-1.5 py-0.5 text-2xs tabular-nums">
                        {sorting ? openRows.length : sortingRows.length}
                      </span>
                    )}
                  </Button>
                </div>
              )}
            </div>

            {space !== "Body" && categories.length > 0 && (
              <div
                role="group"
                aria-label={gt`Categories`}
                className="flex flex-wrap items-center gap-1.5"
              >
                <button
                  type="button"
                  aria-pressed={activeCategory === null}
                  onClick={() => {
                    setSelectedCategory(null);
                    setVisibleLimit(PAGE_SIZE);
                  }}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                    activeCategory === null
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  <ListFilterIcon aria-hidden className="size-3" />
                  <span>{gt`All`}</span>
                  <span className="tabular-nums opacity-80">{scopeRows.length}</span>
                </button>
                {categories.map((category) => {
                  const selected = activeCategory === category.key;
                  return (
                    <button
                      key={category.key}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        setSelectedCategory(selected ? null : category.key);
                        setVisibleLimit(PAGE_SIZE);
                      }}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                        selected
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                      )}
                    >
                      <span>{category.label}</span>
                      <span className="tabular-nums opacity-80">{category.count}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {space === "Body" ? (
              <div className="mx-auto w-full max-w-5xl">
                <Body
                  snapshot={snapshot.body ?? undefined}
                  busy={snapshot.bodyRefreshing}
                  failed={snapshot.bodyError !== null}
                  send={handleBodySend}
                  alwaysExpanded
                />
              </div>
            ) : (
              <>
                {modeErrorText && (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning-surface px-4 py-2.5 text-sm"
                  >
                    <span>{modeErrorText}</span>
                    <Button variant="outline" size="xs" onClick={handleManualRefresh}>
                      {gt`Retry`}
                    </Button>
                  </div>
                )}

                {!sorting && answeredCard && (
                  <div
                    role="status"
                    className="flex items-center justify-between gap-3 rounded-xl border bg-muted/50 px-4 py-2.5 text-sm"
                  >
                    <span>
                      {answeredCard.state === "waiting" ? gt`Moved to waiting.` : gt`Marked done.`}
                    </span>
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={pendingCardId === answeredCard.id}
                      onClick={() => void handleAction(activeMode, "undo", answeredCard)}
                    >
                      {gt`Undo`}
                    </Button>
                  </div>
                )}

                {space === "Personal" && showStructuredOpen && snapshot.body && (
                  <BodySummaryStrip snapshot={snapshot.body} onOpen={() => switchSpace("Body")} />
                )}

                {!environmentId ? (
                  <p role="status" className="py-12 text-center text-sm text-muted-foreground">
                    {gt`Connect to an environment to view Today.`}
                  </p>
                ) : isColdLoading ? (
                  <p role="status" className="py-12 text-center text-sm text-muted-foreground">
                    {gt`Checking your saved items…`}
                  </p>
                ) : !allRows.length && !modeErrorText ? (
                  <p role="status" className="py-12 text-center text-sm text-muted-foreground">
                    {gt`No saved items came through. Refresh to check the PC again.`}
                  </p>
                ) : !filteredRows.length ? (
                  <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed py-12 text-center">
                    <SearchIcon aria-hidden className="size-5 text-muted-foreground" />
                    <p className="text-sm text-muted-foreground">
                      {hasFilter
                        ? gt`No items match your current filter.`
                        : sorting
                          ? gt`Nothing to review.`
                          : gt`Nothing open here. Waiting and finished items are in Review / Sorting.`}
                    </p>
                    {hasFilter && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setSelectedCategory(null);
                          setQuery("");
                        }}
                      >
                        {gt`Clear filters`}
                      </Button>
                    )}
                  </div>
                ) : showStructuredOpen ? (
                  <div className="space-y-6">
                    {spotlightRows.length > 0 && (
                      <section aria-label={gt`Needs attention`} className="space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <h2 className="inline-flex items-center gap-1.5 text-sm font-semibold tracking-tight text-foreground">
                            <CircleAlertIcon aria-hidden className="size-4 text-primary" />
                            <span>{gt`Needs attention`}</span>
                            <span className="text-xs font-normal text-muted-foreground tabular-nums">
                              · {spotlightRows.length}
                            </span>
                          </h2>
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={pendingCardId !== null}
                            onClick={() =>
                              void handleAction(activeMode, "group", undefined, spotlightRows)
                            }
                          >
                            {gt`Work group`} ({spotlightRows.length})
                          </Button>
                        </div>
                        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                          {spotlightRows.map(renderCard)}
                        </div>
                      </section>
                    )}

                    {groupedOpenSections.map((section) => {
                      const shownInSection = section.items.slice(0, visibleLimit);
                      const hiddenInSection = section.items.length - shownInSection.length;
                      return (
                        <section key={section.key} className="space-y-3">
                          <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-1.5">
                            <h2 className="text-sm font-semibold text-foreground">
                              {section.label}{" "}
                              <span className="font-normal text-muted-foreground tabular-nums">
                                · {section.items.length}
                              </span>
                            </h2>
                            <Button
                              variant="outline"
                              size="xs"
                              disabled={pendingCardId !== null}
                              onClick={() =>
                                void handleAction(activeMode, "group", undefined, section.items)
                              }
                            >
                              {gt`Work group`} ({section.items.length})
                            </Button>
                          </div>
                          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                            {shownInSection.map(renderCard)}
                          </div>
                          {hiddenInSection > 0 && (
                            <div className="flex justify-center pt-1">
                              <Button
                                variant="ghost-muted"
                                size="xs"
                                onClick={() => setVisibleLimit((current) => current + PAGE_SIZE)}
                              >
                                {gt`Show more (${{ count: hiddenInSection }} remaining)`}
                              </Button>
                            </div>
                          )}
                        </section>
                      );
                    })}
                  </div>
                ) : (
                  <section className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {gt`Showing ${{ shown: Math.min(filteredRows.length, visibleLimit) }} of ${{ total: filteredRows.length }} items`}
                      </p>
                      {(() => {
                        const actionable = filteredRows.filter(
                          (row) => !inSorting(row) || row.state === "check",
                        );
                        if (actionable.length === 0) return null;
                        return (
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={pendingCardId !== null}
                            onClick={() =>
                              void handleAction(activeMode, "group", undefined, actionable)
                            }
                          >
                            {gt`Work group`} ({actionable.length})
                          </Button>
                        );
                      })()}
                    </div>
                    {renderPaginatedGrid(filteredRows)}
                  </section>
                )}

                <p className="pt-2 text-xs text-muted-foreground">
                  {gt`Mail is partial. Texts need pairing on the PC.`}
                </p>
              </>
            )}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
