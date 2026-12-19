import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import { encodeSpeechPcm16 } from "@t3tools/shared/speech";
import { expect, it, vi } from "vite-plus/test";
import { stubGlobal } from "../../test/render";
import {
  clearDictationStoreForTests,
  getDictationSession,
  readDictationPcm16,
  readDictationWavBlob,
} from "../lib/voiceRecordingStore";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { requestMicrophone } from "./requestMicrophone";

function stubAudioCapture() {
  let receive: ((event: { data: Float32Array<ArrayBuffer> | "stopped" }) => void) | undefined;
  const stopTrack = vi.fn();
  const resources = new DisposableStack();
  resources.use(
    stubGlobal(
      "AudioContext",
      class {
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          set onmessage(handler: typeof receive) {
            receive = handler;
          },
          postMessage(message: string) {
            if (message === "stop") receive?.({ data: "stopped" });
          },
          close() {},
        };
        connect() {}
        disconnect() {}
      },
    ),
  );
  const media = {
    getTracks: () => [{ stop: stopTrack, addEventListener() {} }],
  } as unknown as MediaStream;
  resources.use(vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue(media));
  return {
    feed: (data: Float32Array<ArrayBuffer>) => receive?.({ data }),
    stopTrack,
    [Symbol.dispose]: () => resources.dispose(),
  };
}

it("records from the chosen microphone, cancels an unanswered prompt, and stops a late stream", async () => {
  let grantPermission!: (media: MediaStream) => void;
  const permission = new Promise<MediaStream>((resolve) => {
    grantPermission = resolve;
  });
  using microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockReturnValue(permission);
  const capture = createBrowserPcmCapture(
    {
      getMicrophoneId: async () => "blue-yeti",
      onLevel: vi.fn(),
      onError: vi.fn(),
    },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  await capture.transcriber.prepare({ signal: abort.signal });
  const rejected = vi.fn();
  const preparing = capture.recorder.prepareToRecordAsync(abort.signal).catch(rejected);
  await vi.waitFor(() =>
    expect(microphone).toHaveBeenCalledExactlyOnceWith({
      audio: { deviceId: { exact: "blue-yeti" } },
    }),
  );
  abort.abort();
  const stop = vi.fn();
  try {
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(abort.signal.reason));
  } finally {
    grantPermission({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await preparing;
  }
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
});

it("falls back to the system default when the saved microphone is gone, and reports other failures", async () => {
  const media = {} as MediaStream;
  using microphone = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockRejectedValueOnce(new DOMException("gone", "OverconstrainedError"))
    .mockResolvedValueOnce(media);
  await expect(requestMicrophone("blue-yeti")).resolves.toBe(media);
  expect(microphone).toHaveBeenLastCalledWith({ audio: true });

  const denied = new DOMException("denied", "NotAllowedError");
  microphone.mockRejectedValueOnce(denied);
  await expect(requestMicrophone("blue-yeti")).rejects.toBe(denied);
  expect(microphone).toHaveBeenCalledTimes(3);
});

it("retains full audio and continuously flushes PCM16 to IndexedDB even with a streaming feed attached", async () => {
  await clearDictationStoreForTests();
  await using _store = { [Symbol.asyncDispose]: () => clearDictationStoreForTests() };
  using microphone = stubAudioCapture();
  const streamFeed = vi.fn();
  const createdSessions: string[] = [];
  const ready = Promise.withResolvers<void>();
  const capture = createBrowserPcmCapture(
    {
      getMicrophoneId: () => "",
      onLevel: vi.fn(),
      onError: vi.fn(),
      flushThresholdBytes: 8,
      getDictationMetadata: () => ({
        ownerKey: "thread:42",
        environmentId: "env-a",
        label: "Thread 42",
        options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      }),
      onDictationSessionCreated: (id) => createdSessions.push(id),
    },
    async () => {
      await ready.promise;
      return {
        locale: "en",
        streaming: {
          feed: streamFeed,
          finish: async () => "streamed",
        },
        transcribe: async () => "batched",
      };
    },
  );
  const abort = new AbortController();
  using _cleanup = {
    [Symbol.dispose]: () => {
      abort.abort();
      capture.cancelRecording();
    },
  };

  await capture.transcriber.prepare({ signal: abort.signal });
  await capture.recorder.prepareToRecordAsync(abort.signal);
  capture.recorder.record();

  const first = new Float32Array([0.25, -0.25, 0.5, -0.5]);
  const second = new Float32Array([0.1, 0.2]);
  const third = new Float32Array([-0.75, 0.75]);

  // Opening chunk before stream attaches (8 bytes PCM16 -> triggers immediate threshold flush).
  microphone.feed(first);
  ready.resolve();
  await vi.waitFor(() => expect(streamFeed).toHaveBeenCalledExactlyOnceWith(first));

  // Chunks after streaming feed attaches must STILL be retained locally and flushed to IndexedDB.
  microphone.feed(second);
  window.dispatchEvent(new Event("pagehide"));
  microphone.feed(third);

  await capture.recorder.stop();

  expect(streamFeed.mock.calls).toEqual([[first], [second], [third]]);
  expect(capture.recorder.uri).not.toBeNull();
  const uriBytes = new Float32Array(await (await fetch(capture.recorder.uri!)).arrayBuffer());
  expect([...uriBytes]).toEqual([...first, ...second, ...third]);

  expect(createdSessions).toHaveLength(1);
  const sessionId = capture.dictationSessionId!;
  expect(sessionId).toBe(createdSessions[0]);

  const stored = await getDictationSession(sessionId);
  expect(stored?.ownerKey).toBe("thread:42");
  expect(stored?.totalBytes).toBe((first.length + second.length + third.length) * 2);

  const expectedPcm16 = encodeSpeechPcm16(new Float32Array([...first, ...second, ...third]));
  const storedPcm16 = await readDictationPcm16(sessionId);
  expect(storedPcm16).toEqual(expectedPcm16);

  const wavBlob = await readDictationWavBlob(sessionId);
  expect(wavBlob?.size).toBe(44 + expectedPcm16.byteLength);
});
