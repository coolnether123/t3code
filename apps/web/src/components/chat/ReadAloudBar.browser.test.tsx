import {
  createTimedWords,
  type ReadAloudProgress,
  type ReadAloudState,
} from "@t3tools/client-runtime/read-aloud";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EnvironmentId,
  ThreadId,
  type SpeechSynthesisTimings,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import "~/index.css";
import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import {
  createReadAloudAudioCache,
  readAloudAudioCache,
  environmentReadAloud,
  setReadAloudOrigin,
  readAloudAudioCacheKey,
  readAloudController,
} from "../../speech/readAloud";
import { toastManager } from "../ui/toast";
import { TooltipProvider } from "../ui/tooltip";
import { ReadAloudBar } from "./ReadAloudBar";
import { ReadAloudButton } from "./ReadAloudButton";

const speech = {
  start: vi.fn(),
  load: vi.fn<() => Promise<SpeechSynthesisTimings>>(),
};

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

    const toolbar = screen.getByRole("toolbar").element();
    const slider = screen.getByRole("slider").element();
    expect(slider.querySelector('[style*="40%"]')).not.toBeNull();
    const key = (target: Element, key: string) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    key(toolbar, "ArrowRight");
    key(slider, "ArrowLeft");
    key(screen.getByRole("button", { name: "Forward 5 seconds" }).element(), "ArrowRight");
    expect(ctrl.skipBy.mock.calls).toEqual([[5], [-5]]);
    key(toolbar, " ");
    expect(ctrl.pause).toHaveBeenCalledOnce();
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
  setReadAloudOrigin("envA:threadA:msg-1", {
    threadRef: { environmentId: EnvironmentId.make("envA"), threadId: ThreadId.make("threadA") },
    routeThreadKey: "envA:threadA",
    threadTitle: "Example conversation",
  });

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
  await expect.element(screen.getByText("Example conversation")).toBeVisible();
  using retry = vi.spyOn(readAloudController, "retry").mockReturnValue(null);
  ctrl.setState({ id: "envA:threadA:msg-1", status: "error", error: "Speech failed" });
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Speech failed");
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(retry).toHaveBeenCalledOnce();
  await screen.getByRole("button", { name: "Dismiss" }).click();
  expect(ctrl.stop).toHaveBeenCalledOnce();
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
      key: readAloudAudioCacheKey(`msg-${i}`, DEFAULT_READ_ALOUD_SETTINGS, "breeze", 1),
      text: `Message ${i}`,
      blob,
      durationSeconds: i,
    });
  }
  expect(cache.size()).toBe(8);
  expect(revoked).toEqual([]);

  // Touch msg-1 so msg-2 becomes least-recently-used.
  expect(
    cache.get(readAloudAudioCacheKey("msg-1", DEFAULT_READ_ALOUD_SETTINGS, "breeze", 1))?.objectUrl,
  ).toBe("blob:test-1");

  // Adding msg-9 evicts msg-2 and revokes its object URL.
  cache.set({
    key: readAloudAudioCacheKey("msg-9", DEFAULT_READ_ALOUD_SETTINGS, "breeze", 1),
    text: "Message 9",
    blob,
    durationSeconds: 9,
  });
  expect(cache.size()).toBe(8);
  expect(
    cache.get(readAloudAudioCacheKey("msg-2", DEFAULT_READ_ALOUD_SETTINGS, "breeze", 1)),
  ).toBeUndefined();
  expect(
    cache.get(readAloudAudioCacheKey("msg-1", DEFAULT_READ_ALOUD_SETTINGS, "breeze", 1)),
  ).toBeDefined();
  expect(revoked).toEqual(["blob:test-2"]);

  cache.clear();
  expect(cache.size()).toBe(0);
  expect(revoked).toHaveLength(9);
  const small = createReadAloudAudioCache(8, 5);
  for (const key of ["a", "b"]) small.set({ key, text: key, blob, durationSeconds: 1 });
  expect(small.get("a")).toBeUndefined();
  expect(small.get("b")).toBeDefined();
  small.set({ key: "c", text: "large", blob: new Blob([blob, blob]), durationSeconds: 2 });
  expect(small.size()).toBe(1);
  small.clear();
  const settings = DEFAULT_READ_ALOUD_SETTINGS;
  const identities = [
    ...[
      settings,
      { ...settings, environmentId: EnvironmentId.make("other") },
      { ...settings, voice: "other" },
      { ...settings, language: "de" },
    ].map((value) => readAloudAudioCacheKey("id", value, "model", 1)),
    readAloudAudioCacheKey("id", settings, "other", 1),
    readAloudAudioCacheKey("id", settings, "model", 1.2),
  ];
  expect(new Set(identities).size).toBe(6);
});

function playbackHarness() {
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler | null>();
  const media = {
    metadata: null,
    playbackState: "none",
    setPositionState: vi.fn(),
    setActionHandler: (name: MediaSessionAction, handler: MediaSessionActionHandler | null) =>
      handlers.set(name, handler),
  };
  const mediaSpy = vi
    .spyOn(navigator, "mediaSession", "get")
    .mockReturnValue(media as unknown as MediaSession);
  const players: TestAudio[] = [];
  class TestAudio extends EventTarget {
    src = "";
    currentTime = 0;
    playbackRate = 1;
    paused = true;
    buffered = { length: 0 };
    seekable = { length: 0 };
    onpause?: () => void;
    onplaying?: () => void;
    constructor() {
      super();
      players.push(this);
    }
    play = vi.fn(async () => {
      this.paused = false;
      this.onplaying?.();
    });
    pause() {
      this.paused = true;
      this.onpause?.();
    }
    removeAttribute() {}
    load() {}
  }
  vi.stubGlobal("Audio", TestAudio);
  speech.start.mockClear();
  const rate = (speed: number) => speed / 1.5;
  const resolveVoice = vi.spyOn(environmentReadAloud, "resolveVoice").mockResolvedValue({
    model: "breeze",
    synthesizedSpeed: 1.5,
    rate,
    provider: "otis",
    prepared: {} as Awaited<ReturnType<typeof environmentReadAloud.resolveVoice>>["prepared"],
  });
  const start = vi.spyOn(environmentReadAloud, "start").mockImplementation(async (text) => {
    speech.start();
    return {
      url: "https://host.test/speech",
      token: "test",
      rate,
      urlAt: (seconds: number) => "https://host.test/speech?at=" + seconds,
      readSeekStart: async () => 4.98,
      cancel: vi.fn(),
      timedWords: (clock) => createTimedWords({ clock, text, load: speech.load }),
    };
  });
  const timings: SpeechSynthesisTimings = {
    words: [
      { start: 0, end: 3, startSeconds: 0, endSeconds: 2 },
      { start: 4, end: 7, startSeconds: 2, endSeconds: 10 },
    ],
    done: true,
    durationSeconds: 10,
  };
  speech.load.mockResolvedValue(timings);
  const fetchAudio = vi.fn(async (_url: string, _options: RequestInit) => new Response("audio"));
  const original = window.fetch;
  vi.stubGlobal("fetch", (url: RequestInfo | URL, options?: RequestInit) =>
    String(url).startsWith("https://host.test/speech")
      ? fetchAudio(String(url), options ?? {})
      : original(url, options),
  );
  const settings = {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "otis" as const,
    environmentId: EnvironmentId.make("host"),
    speed: 1.5,
  };
  return {
    fetchAudio,
    settings,
    players,
    media,
    handlers,
    timings,
    act: (action: MediaSessionAction, seekTime = 0) => handlers.get(action)?.({ action, seekTime }),
    [Symbol.dispose]() {
      readAloudController.stop();
      readAloudAudioCache.clear();
      start.mockRestore();
      resolveVoice.mockRestore();
      mediaSpy.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

it("promotes completed live audio on seek, preserves cached word offsets and syncs external controls", async () => {
  using test = playbackHarness();
  const run = readAloudController.start("audio", "One two.", test.settings);
  await vi.waitFor(() => expect(readAloudAudioCache.size()).toBe(1));
  const player = test.players[0]!;
  expect(player.src).toContain("https://host.test");
  expect(test.media.playbackState).toBe("playing");
  expect(test.media.metadata).toMatchObject({ artist: "T3 Code" });
  expect(test.media.setPositionState).toHaveBeenCalledWith({
    duration: 10,
    position: 0,
    playbackRate: 1,
  });
  player.pause();
  expect(readAloudController.getSnapshot().status).toBe("paused");
  test.act("seekforward");
  expect(player.src).toMatch(/^blob:/);
  expect(player.currentTime).toBe(5);
  test.act("seekbackward");
  expect(player.currentTime).toBe(0);
  test.act("seekto", 2);
  expect(player.currentTime).toBe(2);
  test.act("play");
  await vi.waitFor(() => expect(test.media.playbackState).toBe("playing"));
  test.act("pause");
  expect(test.media.playbackState).toBe("paused");
  const oldStop = test.handlers.get("stop");
  test.act("stop");
  await run;
  expect([...test.handlers.values()]).toEqual(Array(6).fill(null));
  expect(test.media.metadata).toBeNull();
  expect(test.media.playbackState).toBe("none");
  const replay = readAloudController.start("audio", "One two.", test.settings, 4, true);
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  oldStop?.({ action: "stop" });
  const cached = test.players[1]!;
  expect(cached.src).toMatch(/^blob:/);
  expect(cached.playbackRate).toBe(1);
  expect(cached.currentTime).toBe(2);
  expect(readAloudController.getHighlight()).toMatchObject({ id: "audio" });
  await readAloudController.setSpeed(1.2);
  expect(cached.playbackRate).toBeCloseTo(0.8);
  readAloudAudioCache.clear();
  await readAloudController.seek("audio", 0);
  expect(cached.currentTime).toBe(0);
  expect(speech.start).toHaveBeenCalledOnce();
  readAloudController.stop();
  await replay;
});

it("aborts Notify on a seek and keeps a blocked live seek playable at the actual frame", async () => {
  using test = playbackHarness();
  const timings = Promise.withResolvers<SpeechSynthesisTimings>();
  speech.load.mockReturnValueOnce(timings.promise);
  const download = Promise.withResolvers<Response>();
  test.fetchAudio.mockReturnValueOnce(download.promise);
  const run = readAloudController.start("audio", "One two.", {
    ...test.settings,
    readyBehavior: "notify",
  });
  await vi.waitFor(() => expect(test.fetchAudio).toHaveBeenCalledOnce());
  readAloudController.seekSeconds(5);
  expect(test.fetchAudio.mock.calls[0]![1].signal?.aborted).toBe(true);
  download.resolve(new Response("stale"));
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const player = test.players[0]!;
  expect(player.src).toContain("?at=5");
  expect(readAloudController.getProgress().currentSeconds).toBe(4.98);
  player.play.mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
  readAloudController.seekSeconds(8);
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("ready"));
  expect(player.src).toContain("?at=8");
  await readAloudController.resume();
  expect(readAloudController.getSnapshot().status).toBe("playing");
  expect(speech.start).toHaveBeenCalledOnce();
  const background = Promise.withResolvers<Response>();
  test.fetchAudio.mockReturnValueOnce(background.promise);
  timings.resolve(test.timings);
  await vi.waitFor(() => expect(test.fetchAudio).toHaveBeenCalledTimes(2));
  readAloudController.stop();
  expect(test.fetchAudio.mock.calls[1]![1].signal?.aborted).toBe(true);
  background.resolve(new Response("stale"));
  await run;
  expect(readAloudAudioCache.size()).toBe(0);
});

it("ignores old notification and toast clicks even when the same reply is prepared again", async () => {
  using test = playbackHarness();
  using _hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  using add = vi.spyOn(toastManager, "add").mockReturnValue("ready");
  const clicks: Array<() => void> = [];
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      set onclick(handler: () => void) {
        clicks.push(handler);
      }
      close() {}
    },
  );
  vi.stubGlobal("AudioContext", undefined);
  const start = () =>
    readAloudController.start("same", "One two.", { ...test.settings, readyBehavior: "notify" });
  const first = start();
  await vi.waitFor(() => expect(clicks).toHaveLength(1));
  const toast = add.mock.calls[0]![0].actionProps?.onClick;
  const second = start();
  await first;
  await vi.waitFor(() => expect(clicks).toHaveLength(2));
  clicks[0]!();
  if (typeof toast === "function") (toast as () => void)();
  expect(readAloudController.getSnapshot().status).toBe("ready");
  expect(test.players[1]!.play).not.toHaveBeenCalled();
  readAloudController.stop();
  await second;
});
