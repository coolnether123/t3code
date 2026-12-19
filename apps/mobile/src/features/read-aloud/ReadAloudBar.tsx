import { readAloudTimeline } from "@t3tools/client-runtime/read-aloud";
import {
  READ_ALOUD_SPEEDS,
  type EnvironmentId,
  type ReadAloudReadyBehavior,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, View, type GestureResponderEvent, type LayoutChangeEvent } from "react-native";
import Animated, {
  Easing,
  FadeInDown,
  FadeOut,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import { ComposerSurface } from "../../components/ComposerSurface";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { alertReadAloudError } from "./ReadAloudButton";
import { useReadAloudSettings } from "./useReadAloudSettings";
import { readAloudController } from "./playback";
import { getReadAloudAway, scrollToReadAloud, subscribeReadAloudAway } from "./readAloudFollow";

// The same meter as web's player: newest level on the right, bars resting at a fifth.
const WAVEFORM_BAR_COUNT = 16;
const WAVEFORM_HEIGHT = 14;
const WAVEFORM_REST_SCALE = 0.2;
const WAVEFORM_TIMING = { duration: 100, easing: Easing.out(Easing.quad) };
const WAVEFORM_BAR_IDS = Array.from({ length: WAVEFORM_BAR_COUNT }, (_, index) => String(index));
const SILENT_LEVELS: ReadonlyArray<number> = Array<number>(WAVEFORM_BAR_COUNT).fill(0);
const BAR_SHAPE = { borderRadius: 20, borderCurve: "circular", overflow: "hidden" } as const;

function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/**
 * Controls for the reply read aloud in this thread, above its composer while it is read:
 * processing status, Play/Notify toggle, scrubbable timeline, -5s/+5s, section skip, speed, stop.
 */
export function ReadAloudBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const id = state.id;
  const gt = useGT();
  if (id?.startsWith(`${props.environmentId}:${props.threadId}:`) && state.status === "error")
    return (
      <View className="flex-row items-center gap-2 px-3">
        <Text className="min-w-0 flex-1 text-xs text-foreground" numberOfLines={2}>
          {state.error || gt`Could not read aloud`}
        </Text>
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center px-2"
          onPress={() => void readAloudController.retry()}
        >
          <Text>{gt`Retry`}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center px-2"
          onPress={readAloudController.stop}
        >
          <Text>{gt`Dismiss`}</Text>
        </Pressable>
      </View>
    );
  if (
    !id?.startsWith(`${props.environmentId}:${props.threadId}:`) ||
    (state.status !== "loading" &&
      state.status !== "ready" &&
      state.status !== "playing" &&
      state.status !== "paused")
  )
    return null;
  return (
    <Animated.View
      className="shrink-0 px-3 pb-2"
      entering={FadeInDown.duration(180)}
      exiting={FadeOut.duration(120)}
    >
      <ReadAloudBarControls
        id={id}
        status={state.status}
        provider={state.provider}
        totalChunks={state.totalChunks}
        completedChunks={state.completedChunks}
        readyBehavior={state.readyBehavior}
      />
    </Animated.View>
  );
}

function ReadAloudBarControls(props: {
  readonly id: string;
  readonly status: "loading" | "ready" | "playing" | "paused";
  readonly provider?: string | undefined;
  readonly totalChunks?: number | undefined;
  readonly completedChunks?: number | undefined;
  readonly readyBehavior?: ReadAloudReadyBehavior | undefined;
}) {
  const { id, status, provider, totalChunks, completedChunks = 0 } = props;
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const settings = useReadAloudSettings();
  const away = useSyncExternalStore(subscribeReadAloudAway, getReadAloudAway);
  const levels = useSharedValue(SILENT_LEVELS);
  const silent = useSharedValue(SILENT_LEVELS);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the playback's loudness to the waveform's shared value, which moves the bars without re-rendering
  useEffect(() => {
    let history = SILENT_LEVELS;
    return readAloudController.subscribeLevel((level) => {
      history = [...history.slice(1), level];
      levels.set(history);
    });
  }, [levels]);

  const isSystem = provider === "system";
  const isOtis = provider === "otis";
  const canSeek = !isSystem;
  const hasChunks = typeof totalChunks === "number" && totalChunks > 0;
  const readyBehavior: ReadAloudReadyBehavior =
    props.readyBehavior ?? settings.readyBehavior ?? "play";

  const reportError = () => alertReadAloudError(id, gt`Could not read aloud`);
  const changeSpeed = (speed: number) => {
    if (speed === settings.speed) return;
    void savePreferences({ readAloud: { ...settings, speed } });
    void readAloudController.setSpeed(speed)?.then(reportError);
  };
  const toggleReadyBehavior = () => {
    const next: ReadAloudReadyBehavior = readyBehavior === "play" ? "notify" : "play";
    void savePreferences({ readAloud: { ...settings, readyBehavior: next } });
    readAloudController.setReadyBehavior(next);
  };

  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const speedLabel = gt`${{ speed: speedFormat.format(settings.speed) }}×`;

  const statusText =
    status === "loading"
      ? hasChunks
        ? isOtis
          ? gt`Otis · ${{ completed: completedChunks }}/${{ total: totalChunks }}`
          : gt`Generating · ${{ completed: completedChunks }}/${{ total: totalChunks }}`
        : isOtis
          ? gt`Otis is generating`
          : gt`Preparing to read`
      : status === "ready"
        ? gt`Ready to play`
        : status === "paused"
          ? gt`Paused`
          : hasChunks && completedChunks < totalChunks
            ? gt`Reading · ${{ completed: completedChunks }}/${{ total: totalChunks }}`
            : gt`Reading aloud`;

  return (
    <ComposerSurface animateLayout={false} style={BAR_SHAPE}>
      <View accessibilityRole="toolbar" accessibilityLabel={gt`Read aloud`} className="px-2 py-1.5">
        {/* Top row: status / jump-to-current, Play/Notify toggle, waveform, speed, stop */}
        <View className="flex-row items-center gap-1">
          {status === "loading" ? (
            <View
              accessible
              accessibilityLabel={gt`Preparing speech`}
              accessibilityState={{ busy: true }}
              className="h-8 w-8 items-center justify-center"
            >
              <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
            </View>
          ) : (
            <CompactButton
              label={
                status === "playing"
                  ? gt`Pause reading`
                  : status === "ready"
                    ? gt`Play ready audio`
                    : gt`Resume reading`
              }
              icon={status === "playing" ? "pause.fill" : "play.fill"}
              onPress={() => {
                if (status === "playing") return readAloudController.pause();
                void readAloudController.resume().then(reportError);
              }}
            />
          )}
          <View className="min-w-0 flex-1 flex-row items-center">
            {away?.id === id ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Jump to current`}
                className="h-11 min-w-0 shrink flex-row items-center gap-1 active:opacity-70"
                onPress={scrollToReadAloud}
              >
                <SymbolView
                  name={away.side === "above" ? "arrow.up" : "arrow.down"}
                  size={12}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                />
                <Text
                  className="min-w-0 shrink font-t3-medium text-xs text-foreground"
                  numberOfLines={1}
                >
                  {gt`Jump to current`}
                </Text>
              </Pressable>
            ) : (
              <Text
                className="min-w-0 shrink font-t3-medium text-xs tabular-nums text-foreground"
                numberOfLines={1}
              >
                {statusText}
              </Text>
            )}
          </View>
          {!isSystem ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                readyBehavior === "notify" ? gt`Notify when ready` : gt`Play when ready`
              }
              accessibilityState={{ selected: readyBehavior === "notify" }}
              className="h-11 max-w-[34%] flex-row items-center gap-1 rounded-full bg-surface-subtle px-2 active:opacity-70"
              onPress={toggleReadyBehavior}
            >
              <SymbolView
                name={readyBehavior === "notify" ? "bell.badge" : "bolt.circle"}
                size={12}
                tintColorClassName="accent-foreground-secondary"
                type="monochrome"
              />
              <Text
                numberOfLines={2}
                className="shrink font-t3-medium text-[11px] text-foreground-secondary"
              >
                {readyBehavior === "notify" ? gt`Notify when ready` : gt`Play when ready`}
              </Text>
            </Pressable>
          ) : null}
          <ReadAloudWaveform levels={status === "playing" ? levels : silent} />
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={gt`Playback speed: ${{ speed: speedFormat.format(settings.speed) }}×`}
            title={gt`Playback speed`}
            actions={READ_ALOUD_SPEEDS.map((speed) => ({
              id: String(speed),
              title: gt`${{ speed: speedFormat.format(speed) }}×`,
              state: speed === settings.speed ? ("on" as const) : ("off" as const),
            }))}
            onPressAction={({ nativeEvent }) => changeSpeed(Number(nativeEvent.event))}
          >
            <View className="h-11 min-w-11 flex-row items-center justify-end gap-0.5 px-1">
              <Text className="font-t3-medium text-xs tabular-nums text-foreground-secondary">
                {speedLabel}
              </Text>
              <SymbolView
                name="chevron.down"
                size={10}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </View>
          </Menu>
          <CompactButton
            label={gt`Stop reading`}
            icon="stop.fill"
            onPress={readAloudController.stop}
          />
        </View>

        {/* Bottom row: section & ±5s navigation + scrubbable timeline */}
        <View className="mt-1 flex-row items-center gap-1">
          <CompactButton
            label={gt`Previous section`}
            icon="backward.end.fill"
            onPress={() => void readAloudController.skipSection(-1)?.then(reportError)}
          />
          {canSeek ? (
            <CompactButton
              label={gt`Back 5 seconds`}
              icon="gobackward.5"
              onPress={() => readAloudController.skipBy(-5)}
            />
          ) : null}
          {canSeek ? (
            <MobileReadAloudScrubber
              fraction={hasChunks ? Math.min(1, completedChunks / totalChunks) : 0}
            />
          ) : (
            <View className="flex-1" />
          )}
          {canSeek ? (
            <CompactButton
              label={gt`Forward 5 seconds`}
              icon="goforward.5"
              onPress={() => readAloudController.skipBy(5)}
            />
          ) : null}
          <CompactButton
            label={gt`Next section`}
            icon="forward.end.fill"
            onPress={() => void readAloudController.skipSection(1)?.then(reportError)}
          />
        </View>
      </View>
    </ComposerSurface>
  );
}

/** Isolated scrubber subscribed to the high-frequency progress store so ticks don't re-render the bar. */
function MobileReadAloudScrubber({ fraction }: { readonly fraction: number }) {
  const gt = useGT();
  const progress = useSyncExternalStore(
    readAloudController.subscribeProgress,
    readAloudController.getProgress,
  );
  const trackWidthRef = useRef(0);
  const [draggingSeconds, setDraggingSeconds] = useState<number | null>(null);

  const { estimate, available, totalSeconds } = readAloudTimeline(progress, fraction);
  const displayCurrent = draggingSeconds ?? progress.currentSeconds;
  const playedRatio = totalSeconds > 0 ? Math.min(1, displayCurrent / totalSeconds) : 0;
  const bufferedRatio = totalSeconds > 0 ? Math.min(1, progress.bufferedSeconds / totalSeconds) : 0;

  const secondsFromEvent = (event: GestureResponderEvent) => {
    const width = trackWidthRef.current;
    if (width <= 0 || totalSeconds <= 0) return 0;
    const ratio = Math.max(0, Math.min(1, event.nativeEvent.locationX / width));
    return Math.min(available, ratio * totalSeconds);
  };

  const onLayout = (event: LayoutChangeEvent) => {
    trackWidthRef.current = event.nativeEvent.layout.width;
  };

  return (
    <View className="flex-1 flex-row items-center gap-1.5 px-1">
      <Text className="w-8 text-right font-t3-medium text-[11px] tabular-nums text-foreground-secondary">
        {formatTime(displayCurrent)}
      </Text>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={gt`Seek audio`}
        accessibilityValue={{
          min: 0,
          max: Math.round(available),
          now: Math.round(displayCurrent),
        }}
        className="h-11 flex-1 justify-center"
        onLayout={onLayout}
        onStartShouldSetResponder={() => totalSeconds > 0}
        onMoveShouldSetResponder={() => totalSeconds > 0}
        onResponderGrant={(event) => setDraggingSeconds(secondsFromEvent(event))}
        onResponderMove={(event) => setDraggingSeconds(secondsFromEvent(event))}
        onResponderRelease={(event) => {
          const target = secondsFromEvent(event);
          setDraggingSeconds(null);
          readAloudController.seekSeconds(target);
        }}
        onResponderTerminate={() => setDraggingSeconds(null)}
      >
        <View className="h-1.5 w-full overflow-hidden rounded-full bg-border-subtle">
          {fraction > 0 && fraction < 1 ? (
            <View
              className="absolute inset-y-0 left-0 bg-foreground/10"
              style={{ width: `${fraction * 100}%` }}
            />
          ) : null}
          <View
            className="absolute inset-y-0 left-0 rounded-full bg-foreground/20"
            style={{ width: `${bufferedRatio * 100}%` }}
          />
          <View
            className="absolute inset-y-0 left-0 rounded-full bg-foreground"
            style={{ width: `${playedRatio * 100}%` }}
          />
        </View>
      </View>
      <Text className="w-8 font-t3-medium text-[11px] tabular-nums text-foreground-secondary">
        {progress.durationSeconds !== null
          ? formatTime(progress.durationSeconds)
          : estimate > 0
            ? `≈${formatTime(estimate)}`
            : progress.bufferedSeconds > 0
              ? `${formatTime(progress.bufferedSeconds)}+`
              : "0:00"}
      </Text>
    </View>
  );
}

function CompactButton(props: {
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      className="h-11 w-11 items-center justify-center active:opacity-70"
      onPress={props.onPress}
    >
      <SymbolView
        name={props.icon}
        size={13}
        tintColorClassName="accent-foreground-secondary"
        type="monochrome"
      />
    </Pressable>
  );
}

const ReadAloudWaveform = memo(function ReadAloudWaveform(props: {
  readonly levels: SharedValue<ReadonlyArray<number>>;
}) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="h-8 flex-row items-center justify-end gap-0.5"
    >
      {WAVEFORM_BAR_IDS.map((id, index) => (
        <WaveformBar key={id} levels={props.levels} index={index} />
      ))}
    </View>
  );
});

const WaveformBar = memo(function WaveformBar(props: {
  readonly levels: SharedValue<ReadonlyArray<number>>;
  readonly index: number;
}) {
  const { levels, index } = props;
  const reducedMotion = useReducedMotion();
  const style = useAnimatedStyle(() => {
    const level = levels.value[index] ?? 0;
    return {
      opacity: withTiming(0.3 + level * 0.55, WAVEFORM_TIMING),
      transform: [
        {
          scaleY: reducedMotion
            ? 0.4
            : withTiming(Math.max(WAVEFORM_REST_SCALE, level), WAVEFORM_TIMING),
        },
      ],
    };
  });
  return (
    <Animated.View
      className="w-0.5 rounded-full bg-foreground"
      style={[{ height: WAVEFORM_HEIGHT }, style]}
    />
  );
});
