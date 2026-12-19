import {
  cloudSpeechLanguages,
  effectiveSpeechLanguage,
  encodeSpeechPcm16,
} from "@t3tools/shared/speech";
import {
  requireCloudSpeechKey,
  transcribeCloudPcm,
  getEnvironmentSpeechStatus,
  getEnvironmentSpeechStreamUrl,
  openSpeechStream,
  throwIfVoiceTranscriptionAborted,
  transcribeEnvironmentPcm,
  type VoiceInputFailure,
  VoiceTranscriptionError,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type {
  SpeechTranscriptionOptions,
  SpeechStreamText,
  EnvironmentSpeechStatus,
} from "@t3tools/contracts";
import type { CloudSpeechModelId, CloudSpeechProvider } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { readAppleSpeechLocales, resolveAppleSpeechLocale } from "./appleSpeech";
import { createBrowserPcmCapture, type DictationPersistenceMetadata } from "./browserPcmCapture";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import { msg } from "gt-react";
import { messageFromError, translatableMessage } from "@t3tools/client-runtime/errors";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

export function createBrowserVoiceInputPlatform(input: {
  readonly prepared: PreparedConnection;
  /** Latest live connection, so batch fallback after a server restart uses the reconnected socket. */
  readonly getPrepared?: () => PreparedConnection | null;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  /** The exact OpenRouter model the grant names; required with that provider. */
  readonly cloudModel?: CloudSpeechModelId | undefined;
  readonly hasAudioConsent: () => boolean;
  readonly getTranscriptionOptions: () => SpeechTranscriptionOptions;
  readonly getStatusListener?: () => ((status: EnvironmentSpeechStatus) => void) | undefined;
  readonly getStreamingEnabled: () => boolean;
  /** False when the recording's editor shows no live transcript. */
  readonly getPartialText?: () => boolean;
  readonly getMicrophoneId: () => string | Promise<string>;
  readonly getDictationMetadata?: () => DictationPersistenceMetadata | null;
  readonly onDictationSessionCreated?: (sessionId: string) => void;
  readonly onStreamFallback?: () => void;
  readonly onLevel: (level: number) => void;
  readonly onText: (text: SpeechStreamText) => void;
  readonly onError: (failure: VoiceInputFailure) => void;
}) {
  const getPrepared = input.getPrepared ?? (() => input.prepared);
  return createBrowserPcmCapture(input, async (options, canStream, recording, detachStreaming) => {
    const onStatus = input.getStatusListener?.();
    const recordingOptions = input.getTranscriptionOptions();
    const streamingEnabled = input.getStreamingEnabled();
    const transcribeRecording = async (
      uri: string,
      { signal: transcriptionSignal }: VoiceTranscriptionOptions,
    ) => {
      try {
        const currentPrepared = getPrepared();
        if (!currentPrepared) {
          throw new VoiceTranscriptionError({
            code: "transcription-failed",
            ...translatableMessage(
              msg(
                "Voice transcription server is disconnected. Your audio is saved and will transcribe on reconnect.",
              ),
            ),
          });
        }
        const response = await fetch(uri, { signal: transcriptionSignal });
        const recording = await response.arrayBuffer();
        // PCM16 halves the upload; older environments only take the recorder's Float32.
        const pcm = currentPrepared.descriptor?.capabilities.voicePcm16
          ? { s16le: encodeSpeechPcm16(new Float32Array(recording)) }
          : new Uint8Array(recording);
        const result = await runEnvironmentSpeech(
          input.cloudProvider
            ? transcribeCloudPcm(
                currentPrepared,
                input.cloudProvider,
                pcm,
                recordingOptions,
                input.hasAudioConsent,
                input.cloudModel,
              )
            : transcribeEnvironmentPcm(
                currentPrepared,
                pcm,
                recordingOptions,
                input.hasAudioConsent,
              ),
          { signal: transcriptionSignal },
        );
        throwIfVoiceTranscriptionAborted(transcriptionSignal);
        return result.text;
      } catch (cause) {
        throwIfVoiceTranscriptionAborted(transcriptionSignal);
        if (isVoiceTranscriptionError(cause)) throw cause;
        throw new VoiceTranscriptionError({
          code: "transcription-failed",
          ...translatableMessage(
            msg("Voice transcription failed. Check the destination in Settings → Voice."),
          ),
          cause,
        });
      }
    };
    const initialPrepared = getPrepared();
    if (input.cloudProvider) {
      if (input.cloudProvider === "openrouter" && !input.cloudModel)
        throw new VoiceTranscriptionError({
          code: "unavailable",
          ...translatableMessage(msg("Choose an OpenRouter model in Settings → Voice.")),
        });
      if (initialPrepared) {
        await runEnvironmentSpeech(
          requireCloudSpeechKey(initialPrepared, input.cloudProvider),
          options,
        );
      }
      throwIfVoiceTranscriptionAborted(options.signal);
      return {
        locale: effectiveSpeechLanguage(cloudSpeechLanguages, recordingOptions.speechLanguage),
        transcribe: transcribeRecording,
      };
    }
    if (!initialPrepared) {
      return { locale: "auto", transcribe: transcribeRecording };
    }
    let status: EnvironmentSpeechStatus;
    try {
      status = await runEnvironmentSpeech(getEnvironmentSpeechStatus(initialPrepared), options);
    } catch (cause) {
      throwIfVoiceTranscriptionAborted(options.signal);
      if (isVoiceTranscriptionError(cause) || !input.hasAudioConsent()) throw cause;
      // Server may be restarting: keep recording locally and transcribe via batch HTTP on stop.
      return { locale: "auto", transcribe: transcribeRecording };
    }
    throwIfVoiceTranscriptionAborted(options.signal);
    onStatus?.(status);
    throwIfVoiceTranscriptionAborted(options.signal);
    if (!status.supported)
      throw new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
    if (status.state === "missing-model")
      throw new VoiceTranscriptionError({
        code: "unavailable",
        ...translatableMessage(msg("Could not start voice input")),
      });
    const language = status.languages
      ? effectiveSpeechLanguage(
          {
            languages: status.languages,
            supportsLanguageDetection: status.supportsLanguageDetection ?? false,
          },
          recordingOptions.speechLanguage,
        )
      : "auto";
    const nativeStreaming = status.supportsStreaming && streamingEnabled;
    const batchLocale =
      status.supportsTranslation && recordingOptions.speechTranslateToEnglish ? "en" : language;
    const batch = { locale: batchLocale, transcribe: transcribeRecording };
    if (
      !canStream() ||
      (status.supportsStreaming ? !nativeStreaming : !status.supportsBufferedStreaming)
    ) {
      return batch;
    }
    // The environment closes a stream that hears nothing for 15 seconds, and the
    // browser's microphone prompt can stay open longer than that.
    await recording;
    if (!canStream()) return batch;
    const streamPrepared = getPrepared();
    if (!streamPrepared) return batch;
    let url: string;
    try {
      url = await runEnvironmentSpeech(getEnvironmentSpeechStreamUrl(streamPrepared), options);
    } catch (cause) {
      throwIfVoiceTranscriptionAborted(options.signal);
      if (!input.hasAudioConsent()) throw cause;
      return batch;
    }
    if (!canStream()) return batch;
    try {
      return {
        locale: nativeStreaming ? language : batchLocale,
        transcribe: transcribeRecording,
        streaming: openSpeechStream({
          url,
          canSend: input.hasAudioConsent,
          options: recordingOptions,
          audioEncoding: status.supportsStreamPcm16 ? "pcm16" : "float32",
          partialText: input.getPartialText?.() ?? true,
          signal: options.signal,
          onText: input.onText,
          onError: (error) => {
            if (options.signal.aborted) return;
            if (!input.hasAudioConsent()) {
              input.onError(messageFromError(error));
              return;
            }
            // Live WS dropped mid-sentence (e.g. server restart): detach the stream and keep
            // recording locally so the full saved PCM16 transcribes via batch HTTP on stop.
            detachStreaming();
            input.onStreamFallback?.();
          },
        }),
      };
    } catch (cause) {
      throwIfVoiceTranscriptionAborted(options.signal);
      if (!input.hasAudioConsent()) throw cause;
      return batch;
    }
  });
}

async function waitForAppleSpeech<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return await Promise.race([request, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Records like the environment path, then transcribes in the desktop main process; audio stays on this Mac. */
export function createAppleSpeechVoiceInputPlatform(input: {
  readonly hasAudioConsent: () => boolean;
  readonly getTranscriptionOptions: () => SpeechTranscriptionOptions;
  readonly getMicrophoneId: () => string | Promise<string>;
  readonly getDictationMetadata?: () => DictationPersistenceMetadata | null;
  readonly onDictationSessionCreated?: (sessionId: string) => void;
  readonly onLevel: (level: number) => void;
  readonly onError: (failure: VoiceInputFailure) => void;
}) {
  return createBrowserPcmCapture(input, async ({ signal }) => {
    const appleSpeech = window.desktopBridge?.appleSpeech;
    const { speechLanguage } = input.getTranscriptionOptions();
    // The packaged app pins `navigator.language` to en-US, so "auto" asks the OS.
    const system = window.desktopBridge?.getPreferredSystemLanguages?.() ?? [];
    if (!appleSpeech) throw new Error("Apple Speech is not available.");
    signal.throwIfAborted();
    const prepared = await waitForAppleSpeech(
      appleSpeech.prepare(
        resolveAppleSpeechLocale(readAppleSpeechLocales(), speechLanguage, system) ??
          navigator.language,
      ),
      signal,
    );
    throwIfVoiceTranscriptionAborted(signal);
    if (!prepared.ok) {
      if (prepared.code === "failed") throw new Error("Apple Speech could not prepare.");
      throw new VoiceTranscriptionError({
        code: prepared.code,
        ...translatableMessage(
          prepared.code === "unsupported-locale"
            ? msg("Apple Speech does not support this language.")
            : msg("Apple Speech is not available on this Mac."),
        ),
      });
    }
    const locale = prepared.value;
    return {
      locale,
      transcribe: async (uri, { signal: transcriptionSignal }) => {
        const response = await fetch(uri, { signal: transcriptionSignal });
        const pcm = new Uint8Array(await response.arrayBuffer());
        throwIfVoiceTranscriptionAborted(transcriptionSignal);
        if (!input.hasAudioConsent())
          throw new VoiceTranscriptionError({
            code: "cancelled",
            ...translatableMessage(msg("Voice transcription was cancelled.")),
          });
        const result = await waitForAppleSpeech(
          appleSpeech.transcribe({ locale, pcm }),
          transcriptionSignal,
        );
        throwIfVoiceTranscriptionAborted(transcriptionSignal);
        if (!result.ok) throw new Error("Apple Speech could not transcribe.");
        return result.value;
      },
    };
  });
}
