import { cancelSpeechSynthesis, startSpeechSynthesis } from "@t3tools/client-runtime/voice-input";
import { DEFAULT_READ_ALOUD_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import * as Haptics from "expo-haptics";
import * as Notifications from "expo-notifications";
import * as Speech from "expo-speech";
import { AppState, Platform } from "react-native";
import { createAudioPlayer, setAudioModeAsync, type AudioStatus } from "expo-audio";
import { File } from "expo-file-system";
import { acquireAudioSession, releaseAudioSession } from "../../lib/audioSession";
import { readAloudController } from "./playback";

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return "active";
    },
    addEventListener: () => ({ remove() {} }),
  },
  Platform: {
    get OS() {
      return "ios";
    },
  },
}));
vi.mock("expo-speech", () => ({
  getAvailableVoicesAsync: vi.fn(async () => []),
  speak: vi.fn(),
  resume: vi.fn(async () => {}),
  pause: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
}));
vi.mock("expo-audio", () => ({
  AudioModule: { setAudioSessionOwner: vi.fn() },
  setAudioModeAsync: vi.fn(async () => {}),
  setIsAudioActiveAsync: vi.fn(async () => {}),
  createAudioPlayer: vi.fn(),
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  File: Object.assign(vi.fn(), {
    downloadFileAsync: vi.fn(async () => ({
      uri: "file:///cache/speech.mp3",
      exists: true,
      delete: vi.fn(),
    })),
  }),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Success: "success" },
  notificationAsync: vi.fn(async () => {}),
}));
vi.mock("expo-notifications", () => ({
  getPermissionsAsync: vi.fn(async () => ({ granted: true })),
  scheduleNotificationAsync: vi.fn(async () => "notif-1"),
}));
vi.mock("../../state/atom-registry", async () => {
  const Option = await import("effect/Option");
  return { appAtomRegistry: { get: () => Option.some({ environmentId: "host" }) } };
});
vi.mock("../../state/preferences", () => ({ mobilePreferencesAtom: {} }));
vi.mock("../../state/session", () => ({
  environmentSession: { preparedConnectionValueAtom: () => null },
}));
vi.mock("@t3tools/client-runtime/voice-input", () => ({
  cancelSpeechSynthesis: vi.fn(() => ({ kind: "cancel" })),
  startSpeechSynthesis: vi.fn(() => ({ kind: "audio" })),
  getSpeechSynthesisTimings: vi.fn(() => ({ kind: "timings" })),
  getSpeechSynthesisModels: vi.fn((_prepared: unknown, provider: string) => ({
    kind: "catalog",
    provider,
  })),
}));
vi.mock("../voice-input/voiceDestination", async () => {
  const { EMPTY_SPEECH_SYNTHESIS_CATALOG } = await import("@t3tools/contracts");
  return {
    runSpeech: async (operation: { kind: string; provider?: string }) =>
      operation.kind === "catalog"
        ? {
            ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
            defaultModel: "server-model",
            speedAppliedByProvider: operation.provider !== "openrouter",
          }
        : operation.kind === "timings"
          ? { words: [], done: true }
          : operation.kind === "cancel"
            ? undefined
            : { url: "https://host.test/api/voice/synthesis/audio?token=stream", token: "stream" },
  };
});

it("falls back from a removed system voice and completes playback", async () => {
  vi.mocked(Speech.getAvailableVoicesAsync).mockResolvedValue([]);
  vi.mocked(Speech.speak).mockImplementation((_text, options) => options?.onDone?.());
  try {
    await readAloudController.start("system", "reply", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "system",
      voice: "removed-voice",
    });
    expect(Speech.speak).toHaveBeenLastCalledWith(
      "reply.",
      expect.not.objectContaining({ voice: "removed-voice" }),
    );
    expect(readAloudController.getSnapshot().status).toBe("idle");
  } finally {
    readAloudController.stop();
  }
});

it.each(["ios", "android"] as const)("syncs system controls on %s", async (os) => {
  using _os = vi.spyOn(Platform, "OS", "get").mockReturnValue(os);
  vi.mocked(File.downloadFileAsync).mockClear();
  const started = Promise.withResolvers<void>();
  const playing = Promise.withResolvers<void>();
  const unsubscribe = readAloudController.subscribe(() => {
    if (readAloudController.getSnapshot().status === "playing") playing.resolve();
  });
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    readAloudController.stop();
    unsubscribe();
  });
  const player = {
    play: vi.fn(() => started.resolve()),
    pause: vi.fn(),
    release: vi.fn(),
    setPlaybackRate: vi.fn(),
    setActiveForLockScreen: vi.fn(),
    addListener:
      vi.fn<(_event: string, listener: (status: Partial<AudioStatus>) => void) => void>(),
  };
  vi.mocked(createAudioPlayer).mockReturnValue(
    player as unknown as ReturnType<typeof createAudioPlayer>,
  );
  const run = readAloudController.start("cloud", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "openrouter",
    speed: 1.25,
    environmentId: EnvironmentId.make("host"),
    backgroundPlayback: true,
  });
  await started.promise;
  await playing.promise;
  expect(player.setPlaybackRate).toHaveBeenCalledWith(1.25);
  // Audio the provider did not speed up follows a new speed through the player rate alone.
  await readAloudController.setSpeed(1.5);
  expect(player.setPlaybackRate).toHaveBeenLastCalledWith(1.5);
  // AVPlayer plays a stream of unknown length only at 1×, so iOS plays the downloaded speech.
  expect(createAudioPlayer).toHaveBeenLastCalledWith(
    os === "ios"
      ? "file:///cache/speech.mp3"
      : "https://host.test/api/voice/synthesis/audio?token=stream",
    expect.anything(),
  );
  expect(File.downloadFileAsync).toHaveBeenCalledTimes(os === "ios" ? 1 : 0);
  expect(startSpeechSynthesis).toHaveBeenLastCalledWith(
    expect.anything(),
    "openrouter",
    expect.objectContaining({ model: "server-model", speed: 1.25 }),
  );
  const statusChanged = player.addListener.mock.calls[0]![1];
  const pausedStatus = {
    currentTime: 1,
    duration: os === "android" ? 0 : 10,
    playbackState: "ready",
    playing: false,
    isLoaded: true,
    isBuffering: false,
    timeControlStatus: "paused",
  };
  statusChanged({
    ...pausedStatus,
    playbackState: "buffering",
    isBuffering: true,
    timeControlStatus: "waiting",
  });
  expect(readAloudController.getSnapshot().status).toBe("playing");
  statusChanged({
    ...pausedStatus,
    currentTime: pausedStatus.duration,
    playbackState: "ended",
  });
  expect(readAloudController.getSnapshot().status).toBe("playing");
  statusChanged(pausedStatus);
  expect(readAloudController.getSnapshot().status).toBe("paused");
  expect(player.setActiveForLockScreen).toHaveBeenLastCalledWith(true, expect.anything());
  const pausedRecorder = acquireAudioSession("recording");
  try {
    expect(player.setActiveForLockScreen).toHaveBeenLastCalledWith(false);
  } finally {
    await releaseAudioSession(pausedRecorder);
  }
  await readAloudController.resume();
  statusChanged(pausedStatus);
  const resumed = Promise.withResolvers<void>();
  const unsubscribeResume = readAloudController.subscribe(() => {
    if (readAloudController.getSnapshot().status === "playing") resumed.resolve();
  });
  cleanup.defer(unsubscribeResume);
  statusChanged({ playing: true, isLoaded: true });
  await resumed.promise;
  const recorder = acquireAudioSession("recording");
  try {
    expect(player.setActiveForLockScreen).toHaveBeenLastCalledWith(false);
  } finally {
    readAloudController.stop();
    await run;
    await releaseAudioSession(recorder);
    unsubscribe();
  }
});

it("keeps a reply resumable when recording takes focus while playback activates", async () => {
  // Android changes the rate of a stream; an iOS stream reads again instead.
  using _os = vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
  const activating = Promise.withResolvers<void>();
  const activated = Promise.withResolvers<void>();
  vi.mocked(setAudioModeAsync).mockImplementationOnce(async () => {
    activating.resolve();
    await activated.promise;
  });
  const player = {
    play: vi.fn(),
    pause: vi.fn(),
    release: vi.fn(),
    setPlaybackRate: vi.fn(),
    setActiveForLockScreen: vi.fn(),
    addListener: vi.fn(),
  };
  vi.mocked(createAudioPlayer).mockReturnValue(
    player as unknown as ReturnType<typeof createAudioPlayer>,
  );
  const settled = Promise.withResolvers<string>();
  const unsubscribe = readAloudController.subscribe(() => {
    const { status } = readAloudController.getSnapshot();
    if (status === "playing" || status === "error") settled.resolve(status);
  });
  void readAloudController.start("cloud", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "xai",
    speed: 1.25,
    environmentId: EnvironmentId.make("host"),
  });
  await activating.promise;
  const recorder = acquireAudioSession("recording");
  try {
    expect(readAloudController.getSnapshot().status).toBe("paused");
    activated.resolve();
    await readAloudController.resume();
    expect(await settled.promise).toBe("playing");
    // The provider made this audio at 1.25×, so 1.5× plays it 1.2 times as fast.
    expect(player.setPlaybackRate).not.toHaveBeenCalled();
    await readAloudController.setSpeed(1.5);
    expect(player.setPlaybackRate).toHaveBeenLastCalledWith(1.2);
  } finally {
    unsubscribe();
    readAloudController.stop();
    await releaseAudioSession(recorder);
  }
});

it("cancels Android default speech while the native engine initializes", async () => {
  using _os = vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
  const loading = Promise.withResolvers<void>();
  const initialized = Promise.withResolvers<Speech.Voice[]>();
  vi.mocked(Speech.getAvailableVoicesAsync).mockClear();
  vi.mocked(Speech.getAvailableVoicesAsync).mockImplementationOnce(() => {
    loading.resolve();
    return initialized.promise;
  });
  vi.mocked(Speech.speak).mockClear();
  const run = readAloudController.start("android", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
    voice: "",
  });
  expect(Speech.getAvailableVoicesAsync).toHaveBeenCalled();
  await loading.promise;
  readAloudController.stop();
  initialized.resolve([]);
  await run;
  expect(Speech.speak).not.toHaveBeenCalled();
});

it.each(["system", "xai"] as const)(
  "keeps %s silent when backgrounded during activation",
  async (provider) => {
    using state = vi.spyOn(AppState, "currentState", "get").mockReturnValue("active");
    const activating = Promise.withResolvers<void>();
    const activated = Promise.withResolvers<void>();
    vi.mocked(setAudioModeAsync).mockImplementationOnce(async () => {
      activating.resolve();
      await activated.promise;
    });
    const play = vi.fn();
    vi.mocked(Speech.speak).mockClear();
    const player = {
      play,
      pause: vi.fn(),
      release: vi.fn(),
      addListener: vi.fn(),
      setActiveForLockScreen: vi.fn(),
    };
    vi.mocked(createAudioPlayer).mockReturnValue(
      player as unknown as ReturnType<typeof createAudioPlayer>,
    );
    const paused = Promise.withResolvers<void>();
    const unsubscribe = readAloudController.subscribe(() => {
      if (["paused", "playing"].includes(readAloudController.getSnapshot().status))
        paused.resolve();
    });
    const run = readAloudController.start("activation", "reply", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider,
      environmentId: EnvironmentId.make("host"),
      backgroundPlayback: false,
    });
    try {
      await activating.promise;
      state.mockReturnValue("background");
      activated.resolve();
      await paused.promise;
      expect(play).not.toHaveBeenCalled();
      expect(Speech.speak).not.toHaveBeenCalled();
    } finally {
      readAloudController.stop();
      await run;
      unsubscribe();
    }
  },
);

it("reads an iOS stream again from the current word at a new speed", async () => {
  const player = {
    play: vi.fn(),
    pause: vi.fn(),
    release: vi.fn(),
    setPlaybackRate: vi.fn(),
    setActiveForLockScreen: vi.fn(),
    addListener: vi.fn(),
  };
  vi.mocked(createAudioPlayer).mockReturnValue(
    player as unknown as ReturnType<typeof createAudioPlayer>,
  );
  const playing = Promise.withResolvers<void>();
  const unsubscribe = readAloudController.subscribe(() => {
    if (readAloudController.getSnapshot().status === "playing") playing.resolve();
  });
  const restarted = Promise.withResolvers<unknown>();
  try {
    const run = readAloudController.start("stream", "reply", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "xai",
      speed: 1.25,
      environmentId: EnvironmentId.make("host"),
    });
    await playing.promise;
    vi.mocked(startSpeechSynthesis).mockImplementationOnce((_prepared, _provider, request) => {
      restarted.resolve(request);
      return { kind: "audio" } as unknown as ReturnType<typeof startSpeechSynthesis>;
    });
    void readAloudController.setSpeed(1.5);
    expect(await restarted.promise).toMatchObject({ speed: 1.5 });
    expect(player.setPlaybackRate).not.toHaveBeenCalled();
    readAloudController.stop();
    await run;
  } finally {
    unsubscribe();
    readAloudController.stop();
  }
});

it("pre-renders Notify-when-ready audio to a local temp file, keeps lock screen inactive until play, and cleans up on stop", async () => {
  vi.mocked(File.downloadFileAsync).mockClear();
  vi.mocked(Haptics.notificationAsync).mockClear();
  vi.mocked(Notifications.scheduleNotificationAsync).mockClear();
  vi.mocked(cancelSpeechSynthesis).mockClear();
  const deleteFile = vi.fn();
  vi.mocked(File.downloadFileAsync).mockResolvedValueOnce({
    uri: "file:///cache/ready-otis.mp3",
    exists: true,
    delete: deleteFile,
  } as unknown as File);

  const player = {
    play: vi.fn(),
    pause: vi.fn(),
    release: vi.fn(),
    seekTo: vi.fn(async () => {}),
    setPlaybackRate: vi.fn(),
    setActiveForLockScreen: vi.fn(),
    addListener: vi.fn(),
  };
  vi.mocked(createAudioPlayer).mockReturnValue(
    player as unknown as ReturnType<typeof createAudioPlayer>,
  );

  const ready = Promise.withResolvers<void>();
  const playing = Promise.withResolvers<void>();
  const unsubscribe = readAloudController.subscribe(() => {
    const status = readAloudController.getSnapshot().status;
    if (status === "ready") ready.resolve();
    if (status === "playing") playing.resolve();
  });

  try {
    const run = readAloudController.start("otis-notify", "Hello from Otis.", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "otis",
      environmentId: EnvironmentId.make("host"),
      readyBehavior: "notify",
      backgroundPlayback: true,
    });
    await ready.promise;

    expect(startSpeechSynthesis).toHaveBeenLastCalledWith(
      expect.anything(),
      "otis",
      expect.objectContaining({ hold: true }),
    );
    expect(File.downloadFileAsync).toHaveBeenCalledTimes(1);
    expect(player.setActiveForLockScreen).not.toHaveBeenCalled();
    expect(player.play).not.toHaveBeenCalled();
    expect(Haptics.notificationAsync).toHaveBeenCalledTimes(1);

    await readAloudController.resume();
    await playing.promise;
    expect(createAudioPlayer).toHaveBeenLastCalledWith(
      "file:///cache/ready-otis.mp3",
      expect.objectContaining({ updateInterval: 150 }),
    );
    expect(player.setActiveForLockScreen).toHaveBeenCalledWith(true, expect.anything());
    expect(player.play).toHaveBeenCalledTimes(1);

    readAloudController.stop();
    await run;
    expect(player.setActiveForLockScreen).toHaveBeenLastCalledWith(false);
    expect(deleteFile).toHaveBeenCalledTimes(1);
    expect(cancelSpeechSynthesis).toHaveBeenCalledWith(expect.anything(), "stream");
  } finally {
    unsubscribe();
    readAloudController.stop();
  }
});

it.each([1, 1.5])(
  "keeps iOS playback at %s× when switching Notify to Play before download finishes",
  async (speed) => {
    using _os = vi.spyOn(Platform, "OS", "get").mockReturnValue("ios");
    const waiting = Promise.withResolvers<AbortSignal>();
    const stale = Promise.withResolvers<File>();
    const remove = vi.fn();
    vi.mocked(File.downloadFileAsync).mockImplementationOnce((_url, _file, options) => {
      waiting.resolve(options!.signal!);
      return stale.promise;
    });
    const player = {
      play: vi.fn(),
      pause: vi.fn(),
      release: vi.fn(),
      setPlaybackRate: vi.fn(),
      setActiveForLockScreen: vi.fn(),
      addListener: vi.fn(),
    };
    vi.mocked(createAudioPlayer).mockReturnValue(
      player as unknown as ReturnType<typeof createAudioPlayer>,
    );
    const run = readAloudController.start("ios", "Hello.", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "openrouter",
      environmentId: EnvironmentId.make("host"),
      readyBehavior: "notify",
      speed,
      backgroundPlayback: true,
    });
    try {
      const abort = await waiting.promise;
      readAloudController.setReadyBehavior("play");
      expect(abort.aborted).toBe(true);
      await vi.waitFor(() => expect(player.play).toHaveBeenCalledOnce());
      expect(createAudioPlayer).toHaveBeenLastCalledWith(
        speed === 1 ? expect.stringContaining("https://host.test/") : "file:///cache/speech.mp3",
        expect.anything(),
      );
      if (speed !== 1) expect(player.setPlaybackRate).toHaveBeenCalledWith(speed);
      stale.resolve({ uri: "file:///stale.mp3", exists: true, delete: remove } as unknown as File);
      await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
      expect(readAloudController.getSnapshot().status).toBe("playing");
      expect(player.setActiveForLockScreen).toHaveBeenLastCalledWith(true, expect.anything());
    } finally {
      readAloudController.stop();
      await run;
    }
  },
);
