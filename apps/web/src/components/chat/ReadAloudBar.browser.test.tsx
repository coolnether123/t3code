import type { ReadAloudProgress, ReadAloudState } from "@t3tools/client-runtime/read-aloud";
import { DEFAULT_READ_ALOUD_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "~/index.css";
import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import {
  createReadAloudAudioCache,
  readAloudAudioCacheKey,
  readAloudController,
} from "../../speech/readAloud";
import { TooltipProvider } from "../ui/tooltip";
import { ReadAloudBar } from "./ReadAloudBar";
import { ReadAloudButton } from "./ReadAloudButton";

function spyReadAloudController() {
  let state: ReadAloudState = { id: null, status: "idle" };
  let progress: ReadAloudProgress = {
    currentSeconds: 0,
    bufferedSeconds: 0,
    durationSeconds: null,
    readyToPlay: false,
    canSeek: true,
  };
  const stateListeners = new Set<() => void>();
  const progressListeners = new Set<() => void>();

  const spies = [
    vi.spyOn(readAloudController, "getSnapshot").mockImplementation(() => state),
    vi.spyOn(readAloudController, "subscribe").mockImplementation((listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    }),
    vi.spyOn(readAloudController, "getProgress").mockImplementation(() => progress),
    vi.spyOn(readAloudController, "subscribeProgress").mockImplementation((listener) => {
      progressListeners.add(listener);
      return () => progressListeners.delete(listener);
    }),
    vi.spyOn(readAloudController, "subscribeLevel").mockImplementation(() => () => {}),
  ];
  const toggle = vi.spyOn(readAloudController, "toggle").mockResolvedValue(undefined);
  const pause = vi.spyOn(readAloudController, "pause").mockImplementation(() => {});
  const resume = vi.spyOn(readAloudController, "resume").mockResolvedValue(undefined);
  const stop = vi.spyOn(readAloudController, "stop").mockImplementation(() => {});
  const setSpeed = vi.spyOn(readAloudController, "setSpeed").mockResolvedValue(undefined);
  const setReadyBehavior = vi
    .spyOn(readAloudController, "setReadyBehavior")
    .mockImplementation(() => {});
  const skipBy = vi.spyOn(readAloudController, "skipBy").mockReturnValue(true);
  const skipSection = vi.spyOn(readAloudController, "skipSection").mockResolvedValue(undefined);
  const seekSeconds = vi.spyOn(readAloudController, "seekSeconds").mockReturnValue(true);

  return {
    setState(next: ReadAloudState) {
      state = next;
      for (const listener of stateListeners) listener();
    },
    setProgress(next: ReadAloudProgress) {
      progress = next;
      for (const listener of progressListeners) listener();
    },
    toggle,
    pause,
    resume,
    stop,
    setSpeed,
    setReadyBehavior,
    skipBy,
    skipSection,
    seekSeconds,
    [Symbol.dispose]() {
      for (const spy of [
        ...spies,
        toggle,
        pause,
        resume,
        stop,
        setSpeed,
        setReadyBehavior,
        skipBy,
        skipSection,
        seekSeconds,
      ]) {
        spy.mockRestore();
      }
    },
  };
}

it("renders ReadAloudButton out of the box with Otis when an environment is connected", async () => {
  const previous = getClientSettings().readAloud;
  await updateClientSettings({ readAloud: DEFAULT_READ_ALOUD_SETTINGS });
  using ctrl = spyReadAloudController();
  try {
    const screen = await render(
      <TooltipProvider>
        <ReadAloudButton
          id="thread:msg-1"
          text="Hello from Otis."
          environmentId={EnvironmentId.make("local-host")}
        />
      </TooltipProvider>,
    );
    const button = screen.getByRole("button", { name: "Read aloud" });
    await expect.element(button).toBeVisible();
    await button.click();
    expect(ctrl.toggle).toHaveBeenCalledWith(
      "thread:msg-1",
      "Hello from Otis.",
      expect.objectContaining({
        provider: "otis",
        environmentId: EnvironmentId.make("local-host"),
        model: "breeze-tts-2",
        voice: "otis",
      }),
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

it("displays Otis chunk progress, ready state, Play/Notify toggle, scrubber, ±5s, and section skips", async () => {
  const previous = getClientSettings().readAloud;
  await updateClientSettings({
    readAloud: {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "otis",
      environmentId: EnvironmentId.make("local-host"),
      readyBehavior: "play",
    },
  });
  using ctrl = spyReadAloudController();
  ctrl.setProgress({
    currentSeconds: 12,
    bufferedSeconds: 25,
    durationSeconds: 45,
    readyToPlay: false,
    canSeek: true,
  });
  ctrl.setState({
    id: "thread:msg-1",
    status: "loading",
    provider: "otis",
    phase: "generating",
    totalChunks: 5,
    completedChunks: 2,
    readyBehavior: "play",
  });

  try {
    const screen = await render(
      <TooltipProvider>
        <ReadAloudBar />
      </TooltipProvider>,
    );

    await expect.element(screen.getByText("Otis is generating · 2/5")).toBeVisible();
    await expect.element(screen.getByRole("slider", { name: "Seek audio" })).toBeVisible();

    // Live-toggle Play when ready -> Notify when ready
    await screen.getByRole("button", { name: "Play when ready" }).click();
    expect(ctrl.setReadyBehavior).toHaveBeenCalledWith("notify");

    // Transition to ready state
    ctrl.setState({
      id: "thread:msg-1",
      status: "ready",
      provider: "otis",
      phase: "ready",
      totalChunks: 5,
      completedChunks: 5,
      readyBehavior: "notify",
    });
    await expect.element(screen.getByText("Ready to play")).toBeVisible();
    await screen.getByRole("button", { name: "Play ready audio" }).click();
    expect(ctrl.resume).toHaveBeenCalledTimes(1);

    // Transport skips
    await screen.getByRole("button", { name: "Back 5 seconds" }).click();
    expect(ctrl.skipBy).toHaveBeenCalledWith(-5);
    await screen.getByRole("button", { name: "Forward 5 seconds" }).click();
    expect(ctrl.skipBy).toHaveBeenCalledWith(5);
    await screen.getByRole("button", { name: "Previous section" }).click();
    expect(ctrl.skipSection).toHaveBeenCalledWith(-1);
    await screen.getByRole("button", { name: "Next section" }).click();
    expect(ctrl.skipSection).toHaveBeenCalledWith(1);

    // System provider hides timeline scrubber and ±5s controls cleanly
    ctrl.setState({
      id: "thread:msg-1",
      status: "playing",
      provider: "system",
    });
    await expect
      .element(screen.getByRole("slider", { name: "Seek audio" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Back 5 seconds" }))
      .not.toBeInTheDocument();
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

it("scopes in-composer ReadAloudBar to originating thread and shows Back to chat when docked", async () => {
  using ctrl = spyReadAloudController();
  ctrl.setState({
    id: "envA:threadA:msg-1",
    status: "playing",
    provider: "otis",
  });
  const onBack = vi.fn();

  const screen = await render(
    <TooltipProvider>
      <div data-composer-other>
        <ReadAloudBar routeThreadKey="envA:threadB" />
      </div>
      <div data-docked>
        <ReadAloudBar docked onBackToChat={onBack} />
      </div>
    </TooltipProvider>,
  );

  // Composer bar for another thread does not render a duplicate bar.
  expect(screen.container.querySelector("[data-composer-other] [role='toolbar']")).toBeNull();
  // Docked bar renders with 1-click Back to chat button.
  expect(screen.container.querySelector("[data-docked] [role='toolbar']")).not.toBeNull();
  await screen.getByRole("button", { name: "Back to chat" }).click();
  expect(onBack).toHaveBeenCalledTimes(1);
});

it("caches up to 8 completed audio blobs in LRU order and revokes evicted object URLs", () => {
  const revoked: string[] = [];
  let seq = 0;
  using _createUrl = vi
    .spyOn(URL, "createObjectURL")
    .mockImplementation(() => `blob:test-${++seq}`);
  using _revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
    revoked.push(url);
  });

  const cache = createReadAloudAudioCache(8);
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "audio/mpeg" });
  for (let i = 1; i <= 8; i++) {
    cache.set({
      key: readAloudAudioCacheKey(`msg-${i}`, "otis", "otis"),
      text: `Message ${i}`,
      blob,
      durationSeconds: i,
    });
  }
  expect(cache.size()).toBe(8);
  expect(revoked).toEqual([]);

  // Touch msg-1 so msg-2 becomes least-recently-used.
  expect(cache.get(readAloudAudioCacheKey("msg-1", "otis", "otis"))?.objectUrl).toBe("blob:test-1");

  // Adding msg-9 evicts msg-2 and revokes its object URL.
  cache.set({
    key: readAloudAudioCacheKey("msg-9", "otis", "otis"),
    text: "Message 9",
    blob,
    durationSeconds: 9,
  });
  expect(cache.size()).toBe(8);
  expect(cache.get(readAloudAudioCacheKey("msg-2", "otis", "otis"))).toBeUndefined();
  expect(cache.get(readAloudAudioCacheKey("msg-1", "otis", "otis"))).toBeDefined();
  expect(revoked).toEqual(["blob:test-2"]);

  cache.clear();
  expect(cache.size()).toBe(0);
  expect(revoked).toHaveLength(9);
});
