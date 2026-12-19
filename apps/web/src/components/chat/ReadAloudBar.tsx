import { readAloudTimeline } from "@t3tools/client-runtime/read-aloud";
import { READ_ALOUD_SPEEDS, type ReadAloudReadyBehavior } from "@t3tools/contracts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BellIcon,
  MessageSquareIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  RotateCwIcon,
  SkipBackIcon,
  SkipForwardIcon,
  SquareIcon,
  ZapIcon,
} from "lucide-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { getReadAloudOrigin, readAloudController } from "../../speech/readAloud";
import {
  readAloudAway,
  returnToReadAloud,
  subscribeReadAloudAway,
} from "../../speech/readAloudHighlight";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerBanner } from "./ComposerBanner";
import { VoiceWaveform } from "./VoiceInputPill";

function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/** Tucked above the composer while a reply is read: processing status, scrubber, transport, speed. */
export function ReadAloudBar({
  routeThreadKey,
  docked = false,
  onBackToChat,
}: {
  readonly routeThreadKey?: string | undefined;
  readonly docked?: boolean | undefined;
  readonly onBackToChat?: (() => void) | undefined;
} = {}) {
  const view = useOwnerWindow();
  const gt = useGT();
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const away = useSyncExternalStore(subscribeReadAloudAway, readAloudAway);
  const settings = useClientSettings((value) => value.readAloud);
  const active = state.status !== "idle";
  const origin = getReadAloudOrigin(state.id);
  const matchesRoute =
    routeThreadKey === undefined
      ? true
      : origin?.routeThreadKey === routeThreadKey ||
        Boolean(state.id?.startsWith(`${routeThreadKey}:`));
  const shown = active && matchesRoute;
  const [level, setLevel] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follows the playing audio's loudness, which only the player reports.
  useEffect(() => (shown ? readAloudController.subscribeLevel(setLevel) : undefined), [shown]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds a document listener that pauses reading when a page video or audio starts.
  useEffect(() => {
    if (!shown) return;
    // Media events do not bubble, so only a capture listener hears every page video start.
    // The read-aloud audio is never in the document, so it does not pause itself.
    const pauseForMedia = () => readAloudController.pause();
    view.document.addEventListener("play", pauseForMedia, true);
    return () => view.document.removeEventListener("play", pauseForMedia, true);
  }, [shown, view]);
  if (!shown) return null;
  const back =
    docked && onBackToChat ? (
      <div className="flex min-w-0 items-center justify-between gap-2 px-2 py-1">
        <span className="truncate font-medium">{origin?.threadTitle}</span>
        <Badge
          variant="info"
          size="control"
          render={<button type="button" onClick={onBackToChat} />}
        >
          <MessageSquareIcon className="size-3" />
          {gt`Back to chat`}
        </Badge>
      </div>
    ) : null;
  if (state.status === "error")
    return (
      <ComposerBanner.Attachment>
        <ComposerBanner.Root
          variant="error"
          className="pointer-coarse:[&_button]:min-h-10 pointer-coarse:[&_button]:min-w-10"
          detached={docked}
          role="toolbar"
          aria-label={gt`Read aloud`}
        >
          {back}
          <ComposerBanner.Row>
            <ComposerBanner.Content>
              <span role="alert" className="line-clamp-2">
                {state.error || gt`Could not read aloud`}
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions>
              <Button
                size="xs-pill"
                variant="secondary"
                onClick={() => void readAloudController.retry()}
              >{gt`Retry`}</Button>
              <Button
                size="xs-pill"
                variant="ghost"
                onClick={readAloudController.stop}
              >{gt`Dismiss`}</Button>
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
        </ComposerBanner.Root>
      </ComposerBanner.Attachment>
    );

  const isLoading = state.status === "loading";
  const isReady = state.status === "ready";
  const isPaused = state.status === "paused";
  const isPlaying = state.status === "playing";
  const isSystem = state.provider === "system";
  const canSeek = !isSystem;
  const readyBehavior: ReadAloudReadyBehavior =
    state.readyBehavior ?? settings.readyBehavior ?? "play";
  const isOtis = state.provider === "otis";
  const hasChunks = typeof state.totalChunks === "number" && state.totalChunks > 0;
  const completedChunks = state.completedChunks ?? 0;

  const toggleReadyBehavior = () => {
    const next: ReadAloudReadyBehavior = readyBehavior === "play" ? "notify" : "play";
    void updateClientSettings({ readAloud: { ...settings, readyBehavior: next } });
    readAloudController.setReadyBehavior(next);
  };

  const primaryLabel = isReady
    ? gt`Play ready audio`
    : isPaused
      ? gt`Resume reading`
      : gt`Pause reading`;

  const statusText = isLoading
    ? hasChunks
      ? isOtis
        ? gt`Otis is generating · ${{ completed: completedChunks }}/${{ total: state.totalChunks! }}`
        : gt`Generating · ${{ completed: completedChunks }}/${{ total: state.totalChunks! }}`
      : isOtis
        ? gt`Otis is generating`
        : gt`Preparing to read`
    : isReady
      ? gt`Ready to play`
      : isPaused
        ? gt`Paused`
        : hasChunks && completedChunks < state.totalChunks!
          ? gt`Reading aloud · ${{ completed: completedChunks }}/${{ total: state.totalChunks! }}`
          : gt`Reading aloud`;

  return (
    <ComposerBanner.Attachment className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
      <ComposerBanner.Root
        role="toolbar"
        aria-label={gt`Read aloud`}
        detached={docked}
        className="pointer-coarse:[&_button]:min-h-10 pointer-coarse:[&_button]:min-w-10"
        tabIndex={0}
        onKeyDown={(event) => {
          if (
            event.defaultPrevented ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            (event.target instanceof Element &&
              event.target.closest(
                'input,textarea,select,button,[contenteditable],[role="button"],[role="menu"],[role="menuitem"],[role="slider"],[role="textbox"],[role="combobox"]',
              ))
          )
            return;
          if (event.key === " ") {
            event.preventDefault();
            if (event.repeat) return;
            if (isPaused || isReady) void readAloudController.resume();
            else readAloudController.pause();
          } else if (canSeek && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
            event.preventDefault();
            readAloudController.skipBy(event.key === "ArrowLeft" ? -5 : 5);
          }
        }}
      >
        {back}
        <ComposerBanner.Row layout="wrap-actions">
          <ComposerBanner.Content className="gap-1">
            <BarButton
              label={gt`Previous section`}
              onClick={() => void readAloudController.skipSection(-1)}
            >
              <SkipBackIcon className="size-3.5" />
            </BarButton>
            {canSeek ? (
              <BarButton label={gt`Back 5 seconds`} onClick={() => readAloudController.skipBy(-5)}>
                <RotateCcwIcon className="size-3.5" />
              </BarButton>
            ) : null}
            <BarButton
              label={primaryLabel}
              variant={isReady ? "secondary" : "ghost"}
              onClick={() =>
                isPaused || isReady
                  ? void readAloudController.resume()
                  : readAloudController.pause()
              }
            >
              {isPaused || isReady ? (
                <PlayIcon className={cn("size-3.5 fill-current", isReady && "text-success")} />
              ) : (
                <PauseIcon className="size-3.5 fill-current" />
              )}
            </BarButton>
            {canSeek ? (
              <BarButton
                label={gt`Forward 5 seconds`}
                onClick={() => readAloudController.skipBy(5)}
              >
                <RotateCwIcon className="size-3.5" />
              </BarButton>
            ) : null}
            <BarButton
              label={gt`Next section`}
              onClick={() => void readAloudController.skipSection(1)}
            >
              <SkipForwardIcon className="size-3.5" />
            </BarButton>
            <span className="ml-1 flex min-w-0 items-center gap-1.5">
              {isLoading ? (
                <span
                  aria-hidden
                  className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary"
                />
              ) : isReady ? (
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
              ) : null}
              {/* Trimmed to its capitals, so centering lines the letters up with the icon, not the line box. */}
              <span className="min-w-0 truncate py-1 font-medium tabular-nums [text-box:trim-both_cap_alphabetic]">
                {statusText}
              </span>
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="flex-nowrap">
            {!docked && away ? (
              <Badge
                variant="info"
                size="control"
                render={<button type="button" onClick={returnToReadAloud} />}
              >
                {away === "above" ? <ArrowUpIcon /> : <ArrowDownIcon />}
                {gt`Jump to current`}
              </Badge>
            ) : null}
            {!isSystem ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="xs-pill"
                      variant={readyBehavior === "notify" ? "secondary" : "ghost"}
                      aria-pressed={readyBehavior === "notify"}
                      aria-label={
                        readyBehavior === "notify" ? gt`Notify when ready` : gt`Play when ready`
                      }
                      onClick={toggleReadyBehavior}
                    >
                      {readyBehavior === "notify" ? (
                        <BellIcon className="size-3" />
                      ) : (
                        <ZapIcon className="size-3" />
                      )}
                      <span className="hidden @min-[620px]:inline">
                        {readyBehavior === "notify" ? gt`Notify when ready` : gt`Play when ready`}
                      </span>
                    </Button>
                  }
                />
                <TooltipPopup>
                  {readyBehavior === "notify"
                    ? gt`Notify when ready. Click to switch to Play when ready.`
                    : gt`Play when ready. Click to switch to Notify when ready.`}
                </TooltipPopup>
              </Tooltip>
            ) : null}
            <div className="hidden w-12 items-center @min-[540px]:flex">
              <VoiceWaveform level={isPlaying ? level : 0} />
            </div>
            {/* As wide as the widest speed, so picking one never moves the waveform. */}
            <div className="flex w-16 justify-end">
              <Select
                value={String(settings.speed)}
                onValueChange={(value) => {
                  const speed = Number(value);
                  void updateClientSettings({ readAloud: { ...settings, speed } });
                  void readAloudController.setSpeed(speed);
                }}
              >
                <SelectTrigger size="compact" variant="ghost" aria-label={gt`Read-aloud speed`}>
                  <SelectValue>{speedFormat.format(settings.speed)}×</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {READ_ALOUD_SPEEDS.map((speed) => (
                    <SelectItem key={speed} value={String(speed)}>
                      {speedFormat.format(speed)}×
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <BarButton label={gt`Stop reading`} onClick={() => readAloudController.stop()}>
              <SquareIcon className="size-3 fill-current" />
            </BarButton>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        {canSeek ? (
          <ReadAloudScrubber
            isLoading={isLoading}
            fraction={hasChunks ? Math.min(1, completedChunks / state.totalChunks!) : 0}
          />
        ) : null}
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

/** Isolated high-frequency progress scrubber so timeline ticks never re-render the parent bar or chat. */
function ReadAloudScrubber({
  isLoading,
  fraction,
}: {
  readonly isLoading: boolean;
  readonly fraction: number;
}) {
  const gt = useGT();
  const progress = useSyncExternalStore(
    readAloudController.subscribeProgress,
    readAloudController.getProgress,
  );
  const trackRef = useRef<HTMLDivElement>(null);
  const [draggingSeconds, setDraggingSeconds] = useState<number | null>(null);

  const { estimate, available: maxSeekable, totalSeconds } = readAloudTimeline(progress, fraction);
  const displayCurrent = draggingSeconds ?? progress.currentSeconds;
  const playedPct = totalSeconds > 0 ? Math.min(100, (displayCurrent / totalSeconds) * 100) : 0;
  const bufferedPct =
    totalSeconds > 0 ? Math.min(100, (progress.bufferedSeconds / totalSeconds) * 100) : 0;

  const secondsFromClientX = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || maxSeekable <= 0) return 0;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.min(maxSeekable, ratio * totalSeconds);
  };

  return (
    <div className="flex items-center gap-2 px-2 pb-1 pt-0.5">
      <span className="w-9 shrink-0 text-right text-2xs text-muted-foreground tabular-nums">
        {formatTime(displayCurrent)}
      </span>
      <div
        ref={trackRef}
        role="slider"
        tabIndex={maxSeekable > 0 ? 0 : -1}
        aria-label={gt`Seek audio`}
        aria-valuemin={0}
        aria-valuemax={Math.round(maxSeekable)}
        aria-valuenow={Math.round(displayCurrent)}
        aria-valuetext={`${formatTime(displayCurrent)} / ${formatTime(maxSeekable)}`}
        className={cn(
          "group/scrubber relative flex h-4 pointer-coarse:h-10 flex-1 touch-none items-center select-none",
          maxSeekable > 0 ? "cursor-pointer" : "cursor-default opacity-60",
        )}
        onPointerDown={(event) => {
          if (maxSeekable <= 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          setDraggingSeconds(secondsFromClientX(event.clientX));
        }}
        onPointerMove={(event) => {
          if (draggingSeconds === null) return;
          setDraggingSeconds(secondsFromClientX(event.clientX));
        }}
        onPointerUp={(event) => {
          if (draggingSeconds === null) return;
          const target = secondsFromClientX(event.clientX);
          setDraggingSeconds(null);
          readAloudController.seekSeconds(target);
        }}
        onPointerCancel={() => setDraggingSeconds(null)}
        onKeyDown={(event) => {
          if (maxSeekable <= 0) return;
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            readAloudController.skipBy(-5);
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            readAloudController.skipBy(5);
          } else if (event.key === "Home") {
            event.preventDefault();
            readAloudController.seekSeconds(0);
          } else if (event.key === "End") {
            event.preventDefault();
            readAloudController.seekSeconds(maxSeekable);
          }
        }}
      >
        <div className="relative h-1 w-full overflow-hidden rounded-full bg-foreground/12 transition-[height] group-hover/scrubber:h-1.5">
          {fraction > 0 && fraction < 1 ? (
            <div
              aria-hidden
              className="absolute inset-y-0 left-0 bg-primary/15"
              style={{ width: `${fraction * 100}%` }}
            />
          ) : null}
          {bufferedPct > 0 ? (
            <div
              className={cn(
                "absolute inset-y-0 left-0 rounded-full bg-foreground/25 transition-[width] duration-150",
                isLoading && "animate-pulse",
              )}
              style={{ width: `${bufferedPct}%` }}
            />
          ) : null}
          <div
            className="absolute inset-y-0 left-0 rounded-full bg-primary"
            style={{ width: `${playedPct}%` }}
          />
        </div>
        {maxSeekable > 0 ? (
          <div
            aria-hidden
            className={cn(
              "pointer-events-none absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary shadow-xs ring-2 ring-background transition-transform",
              draggingSeconds !== null
                ? "scale-110"
                : "scale-0 group-hover/scrubber:scale-100 group-focus-visible/scrubber:scale-100",
            )}
            style={{ left: `${playedPct}%` }}
          />
        ) : null}
      </div>
      <span className="w-9 shrink-0 text-2xs text-muted-foreground tabular-nums">
        {progress.durationSeconds !== null
          ? formatTime(progress.durationSeconds)
          : estimate > 0
            ? `≈${formatTime(estimate)}`
            : progress.bufferedSeconds > 0
              ? `${formatTime(progress.bufferedSeconds)}+`
              : "0:00"}
      </span>
    </div>
  );
}

function BarButton(props: {
  readonly label: string;
  readonly onClick: () => void;
  readonly variant?: "ghost" | "secondary";
  readonly children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant={props.variant ?? "ghost"}
            aria-label={props.label}
            onClick={props.onClick}
          >
            {props.children}
          </Button>
        }
      />
      <TooltipPopup>{props.label}</TooltipPopup>
    </Tooltip>
  );
}
