import {
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceRecorder,
  type VoiceStreamingSession,
  type VoiceInputFailure,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import type {
  CloudSpeechModelId,
  CloudSpeechProvider,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import { encodeSpeechPcm16 } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { requestMicrophone } from "./requestMicrophone";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { msg } from "gt-react";
import {
  messageFromError,
  translatableError,
  translatableMessage,
} from "@t3tools/client-runtime/errors";
import { randomUUID } from "../lib/utils";
import { appendDictationChunk, createDictationSession } from "../lib/voiceRecordingStore";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

// ~1.5 seconds of 16 kHz mono PCM16 (32 KB/s) per IndexedDB chunk write.
const DEFAULT_FLUSH_INTERVAL_MS = 1_500;
const DEFAULT_FLUSH_THRESHOLD_BYTES = 48_000;

export interface DictationPersistenceMetadata {
  readonly ownerKey: string;
  readonly environmentId: string | null;
  readonly label: string | null;
  readonly options: SpeechTranscriptionOptions;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  readonly cloudModel?: CloudSpeechModelId | undefined;
}

type PreparedBrowserTranscription = PreparedVoiceTranscription & {
  readonly streaming?: VoiceStreamingSession & { readonly feed: (pcm: Float32Array) => void };
};

export function createBrowserPcmCapture(
  input: {
    readonly getMicrophoneId: () => string | Promise<string>;
    readonly onLevel: (level: number) => void;
    readonly onError: (failure: VoiceInputFailure) => void;
    readonly getDictationMetadata?: () => DictationPersistenceMetadata | null;
    readonly onDictationSessionCreated?: (sessionId: string) => void;
    readonly flushIntervalMs?: number;
    readonly flushThresholdBytes?: number;
  },
  prepare: (
    options: VoiceTranscriptionOptions,
    canStream: () => boolean,
    /** Settles once audio flows, or once it never will; `canStream` tells which. */
    recording: Promise<void>,
    /** Detaches a dead live stream mid-recording so capture continues locally for batch transcription. */
    detachStreaming: () => void,
  ) => Promise<PreparedBrowserTranscription>,
) {
  const flushIntervalMs = input.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const flushThresholdBytes = input.flushThresholdBytes ?? DEFAULT_FLUSH_THRESHOLD_BYTES;

  let stream: MediaStream | undefined;
  let recordingUri: string | null = null;
  let chunks: Float32Array<ArrayBuffer>[] = [];
  let audioContext: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let signal: AbortSignal | undefined;
  let stopAcceptingAudio: (() => void) | undefined;
  let feed: ((pcm: Float32Array) => void) | undefined;
  let recordingStarted: (() => void) | undefined;
  let stopped:
    | { readonly resolve: () => void; readonly reject: (error: Error) => void }
    | undefined;

  let dictationSessionId: string | null = null;
  let sessionCreateReady = false;
  let pendingWriteChain: Promise<void> = Promise.resolve();
  let chunkSeq = 0;
  let pendingPcm16: Uint8Array<ArrayBuffer>[] = [];
  let pendingPcm16Bytes = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let removeFlushListeners: (() => void) | undefined;

  const clearFlushTimer = () => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  };

  const flushPendingPcm16 = (): Promise<void> => {
    clearFlushTimer();
    const sessionId = dictationSessionId;
    if (!sessionId || pendingPcm16Bytes === 0) return pendingWriteChain;
    const merged = new Uint8Array(new ArrayBuffer(pendingPcm16Bytes));
    let offset = 0;
    for (const part of pendingPcm16) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    pendingPcm16 = [];
    pendingPcm16Bytes = 0;
    const seq = chunkSeq++;
    if (sessionCreateReady) {
      const write = appendDictationChunk(sessionId, seq, merged).then(() => undefined);
      pendingWriteChain = Promise.all([pendingWriteChain, write]).then(() => undefined);
    } else {
      pendingWriteChain = pendingWriteChain
        .then(() => appendDictationChunk(sessionId, seq, merged))
        .then(() => undefined);
    }
    return pendingWriteChain;
  };

  const installFlushListeners = () => {
    removeFlushListeners?.();
    const onHidden = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        void flushPendingPcm16();
      }
    };
    const onUnload = () => {
      void flushPendingPcm16();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onHidden);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", onUnload);
      window.addEventListener("beforeunload", onUnload);
    }
    removeFlushListeners = () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onHidden);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", onUnload);
        window.removeEventListener("beforeunload", onUnload);
      }
      removeFlushListeners = undefined;
    };
  };

  const ensureDictationSession = () => {
    if (dictationSessionId !== null || !input.getDictationMetadata) return;
    let metadata: DictationPersistenceMetadata | null;
    try {
      metadata = input.getDictationMetadata();
    } catch {
      return;
    }
    if (!metadata) return;
    const id = randomUUID();
    dictationSessionId = id;
    chunkSeq = 0;
    sessionCreateReady = false;
    input.onDictationSessionCreated?.(id);
    pendingWriteChain = createDictationSession({ id, ...metadata }).then(
      () => {
        sessionCreateReady = true;
      },
      () => {
        sessionCreateReady = true;
      },
    );
    installFlushListeners();
  };

  const cleanupCapture = () => {
    void flushPendingPcm16();
    clearFlushTimer();
    removeFlushListeners?.();
    worklet?.disconnect();
    worklet?.port.close();
    worklet = undefined;
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    void audioContext?.close();
    audioContext = undefined;
    stopped?.resolve();
    stopped = undefined;
    chunks = [];
    stopAcceptingAudio?.();
    stopAcceptingAudio = undefined;
    feed = undefined;
    recordingStarted?.();
    recordingStarted = undefined;
    input.onLevel(0);
  };

  const recorder: VoiceRecorder = {
    get uri() {
      return recordingUri;
    },
    prepareToRecordAsync: async (captureSignal = signal) => {
      if (!captureSignal) throw translatableError(msg("Voice transcription is not prepared."));
      signal = captureSignal;
      captureSignal.throwIfAborted();
      if (recordingUri) URL.revokeObjectURL(recordingUri);
      recordingUri = null;
      chunks = [];
      dictationSessionId = null;
      chunkSeq = 0;
      sessionCreateReady = false;
      pendingPcm16 = [];
      pendingPcm16Bytes = 0;
      clearFlushTimer();
      removeFlushListeners?.();
      const microphoneId = await input.getMicrophoneId();
      captureSignal.throwIfAborted();
      const captured = await new Promise<MediaStream>((resolve, reject) => {
        const onAbort = () => reject(captureSignal.reason);
        const permission = requestMicrophone(microphoneId, captureSignal);
        captureSignal.addEventListener("abort", onAbort, { once: true });
        void permission.then(
          (media) => {
            captureSignal.removeEventListener("abort", onAbort);
            if (captureSignal.aborted) media.getTracks().forEach((track) => track.stop());
            else resolve(media);
          },
          (error: unknown) => {
            captureSignal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
      if (captureSignal.aborted) {
        captured.getTracks().forEach((track) => track.stop());
        captureSignal.throwIfAborted();
      }
      stream = captured;
      try {
        const context = new AudioContext();
        audioContext = context;
        await context.audioWorklet.addModule(workletUrl);
        captureSignal.throwIfAborted();
        const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
        worklet = node;
        node.port.onmessage = ({
          data,
        }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped">) => {
          if (captureSignal.aborted) return;
          if (data === "stopped") {
            stopped?.resolve();
            return;
          }
          if (typeof data === "number") {
            input.onLevel(data);
            return;
          }
          // Always retain local audio even when streaming is active.
          chunks.push(data);
          if (feed) feed(data);
          ensureDictationSession();
          if (dictationSessionId !== null) {
            const pcm16 = encodeSpeechPcm16(data);
            if (pcm16.byteLength > 0) {
              pendingPcm16.push(pcm16);
              pendingPcm16Bytes += pcm16.byteLength;
              if (pendingPcm16Bytes >= flushThresholdBytes) {
                void flushPendingPcm16();
              } else if (flushTimer === undefined) {
                flushTimer = setTimeout(() => {
                  flushTimer = undefined;
                  void flushPendingPcm16();
                }, flushIntervalMs);
              }
            }
          }
        };
        node.onprocessorerror = () => {
          const error = translatableError(msg("Microphone processing failed."));
          stopped?.reject(error);
          input.onError({ ...messageFromError(error), code: "microphone-failed" });
        };
        for (const track of captured.getTracks())
          track.addEventListener(
            "ended",
            () =>
              input.onError({
                ...translatableMessage(msg("The microphone disconnected.")),
                code: "microphone-disconnected",
              }),
            {
              once: true,
            },
          );
        context.createMediaStreamSource(captured).connect(node);
        // The processor emits silence, keeping the graph active without microphone playback.
        node.connect(context.destination);
        await context.resume();
        captureSignal.throwIfAborted();
      } catch (error) {
        cleanupCapture();
        throw error;
      }
    },
    record: () => {
      ensureDictationSession();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet?.port.postMessage("start");
      recordingStarted?.();
      recordingStarted = undefined;
    },
    stop: async () => {
      if (!worklet) return;
      if (signal?.aborted) {
        cleanupCapture();
        await pendingWriteChain;
        return;
      }
      const pending = new Promise<void>((resolve, reject) => {
        stopped = { resolve, reject };
      });
      const timeout = setTimeout(
        () => stopped?.reject(translatableError(msg("Microphone capture did not stop."))),
        5_000,
      );
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet.port.postMessage("stop");
      try {
        await pending;
        if (chunks.length > 0) {
          const blob = new Blob(chunks, { type: "application/octet-stream" });
          recordingUri = URL.createObjectURL(blob);
        }
      } finally {
        clearTimeout(timeout);
        const flushed = flushPendingPcm16();
        cleanupCapture();
        await flushed;
      }
    },
  };

  return {
    recorder,
    get dictationSessionId() {
      return dictationSessionId;
    },
    flushPendingAudio: flushPendingPcm16,
    cancelRecording: cleanupCapture,
    deleteRecording: (uri: string) => {
      URL.revokeObjectURL(uri);
      if (recordingUri === uri) recordingUri = null;
    },
    transcriber: {
      prepare: async (options: VoiceTranscriptionOptions): Promise<PreparedVoiceTranscription> => {
        signal = options.signal;
        let acceptingAudio = true;
        stopAcceptingAudio = () => {
          acceptingAudio = false;
        };
        const canStream = () => acceptingAudio && !options.signal.aborted;
        const recording = Promise.withResolvers<void>();
        recordingStarted = recording.resolve;
        options.signal.addEventListener("abort", () => recording.resolve(), { once: true });
        let streaming: VoiceStreamingSession | undefined;
        let destination: PreparedBrowserTranscription | undefined;
        let detached = false;
        const detachStreaming = () => {
          detached = true;
          feed = undefined;
          streaming = undefined;
        };
        const pending = prepare(options, canStream, recording.promise, detachStreaming)
          .then((prepared) => {
            options.signal.throwIfAborted();
            destination = prepared;
            if (!detached && canStream() && prepared.streaming) {
              streaming = prepared.streaming;
              feed = prepared.streaming.feed;
              for (const chunk of chunks) feed(chunk);
            }
            return prepared;
          })
          .catch((cause: unknown) => {
            const error = new VoiceTranscriptionError({
              code: "preparation-failed",
              ...(isVoiceTranscriptionError(cause)
                ? messageFromError(cause)
                : translatableMessage(msg("Could not prepare voice transcription."))),
              cause,
            });
            if (canStream()) input.onError(messageFromError(error));
            throw error;
          });
        void pending.catch(() => {});
        return {
          get locale() {
            return destination?.locale ?? "auto";
          },
          get streaming() {
            return streaming;
          },
          async transcribe(uri, transcriptionOptions) {
            const prepared = await pending;
            return prepared.transcribe(uri, transcriptionOptions);
          },
        };
      },
    },
  };
}
