import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  appendDictationChunk,
  clearDictationStoreForTests,
  createDictationSession,
  dictationSessionDurationSeconds,
  dismissDictationSession,
  getDictationSession,
  listRecoverableDictationSessions,
  pruneDictationVault,
  readDictationPcm16,
  readDictationWavBlob,
  readVoiceRecording,
  saveVoiceRecording,
  updateDictationSession,
} from "./voiceRecordingStore";

function pcmBytes(values: readonly number[]): Uint8Array<ArrayBuffer> {
  const samples = new Int16Array(values);
  return new Uint8Array(samples.buffer);
}

async function acquireCleanDictationStore() {
  await clearDictationStoreForTests();
  return {
    [Symbol.asyncDispose]: () => clearDictationStoreForTests(),
  };
}

describe("voiceRecordingStore dictation persistence", () => {
  it("persists PCM16 chunks in sequence, concatenates them, and encodes a valid 16 kHz WAV blob", async () => {
    await using _store = await acquireCleanDictationStore();
    const created = await createDictationSession({
      id: "dict-1",
      ownerKey: "thread:1",
      environmentId: "env-a",
      label: "Thread 1",
      options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    });
    expect(created).not.toBeNull();
    expect(created?.status).toBe("recording");

    // Append out-of-order sequence numbers and ensure concatenation sorts by seq.
    expect(await appendDictationChunk("dict-1", 1, pcmBytes([1000, -1000]))).toBe(true);
    expect(await appendDictationChunk("dict-1", 0, pcmBytes([100, 200, 300]))).toBe(true);
    // Overwrite seq 1 idempotently without inflating totalBytes / chunkCount.
    expect(await appendDictationChunk("dict-1", 1, pcmBytes([400, 500]))).toBe(true);

    const session = await getDictationSession("dict-1");
    expect(session?.chunkCount).toBe(2);
    expect(session?.totalBytes).toBe(10);
    expect(dictationSessionDurationSeconds(session!)).toBeCloseTo(10 / 32_000, 8);

    const pcm = await readDictationPcm16("dict-1");
    expect(pcm).not.toBeNull();
    expect([...new Int16Array(pcm!.buffer)]).toEqual([100, 200, 300, 400, 500]);

    const wav = await readDictationWavBlob("dict-1");
    expect(wav).not.toBeNull();
    expect(wav?.type).toBe("audio/wav");
    const wavBytes = new Uint8Array(await wav!.arrayBuffer());
    const view = new DataView(wavBytes.buffer);
    // RIFF header + 16 kHz mono 16-bit PCM + 10-byte payload.
    expect(new TextDecoder().decode(wavBytes.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wavBytes.subarray(8, 12))).toBe("WAVE");
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(10);
    expect([...new Int16Array(wavBytes.slice(44).buffer)]).toEqual([100, 200, 300, 400, 500]);
  });

  it("preserves the existing recordings object store alongside dictation stores", async () => {
    await using _store = await acquireCleanDictationStore();
    const file = new File([new Uint8Array([1, 2, 3, 4])], "recording-1700000000000.wav", {
      type: "audio/wav",
    });
    saveVoiceRecording(file);
    await createDictationSession({
      id: "dict-coexist",
      ownerKey: "thread:1",
      environmentId: "env-a",
      label: null,
      options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    });
    await appendDictationChunk("dict-coexist", 0, pcmBytes([1, 2]));

    const loaded = await readVoiceRecording({ name: file.name, sizeBytes: file.size });
    expect(loaded?.name).toBe(file.name);
    expect(loaded?.size).toBe(file.size);
    expect(await readDictationPcm16("dict-coexist")).not.toBeNull();
  });

  it("lists only non-dismissed recoverable sessions with audio and supports owner filtering", async () => {
    await using _store = await acquireCleanDictationStore();
    const now = 1_800_000_000_000;
    await createDictationSession({
      id: "empty-rec",
      ownerKey: "owner-a",
      environmentId: "env-a",
      label: null,
      options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      startedAt: now - 5_000,
    });
    await createDictationSession({
      id: "pending-a",
      ownerKey: "owner-a",
      environmentId: "env-a",
      label: "A",
      options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      status: "pending-retry",
      startedAt: now - 4_000,
    });
    await appendDictationChunk("pending-a", 0, pcmBytes([10, 20]));

    await createDictationSession({
      id: "failed-b",
      ownerKey: "owner-b",
      environmentId: "env-a",
      label: "B",
      options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      status: "failed",
      startedAt: now - 3_000,
    });
    await appendDictationChunk("failed-b", 0, pcmBytes([30, 40]));

    await createDictationSession({
      id: "done-a",
      ownerKey: "owner-a",
      environmentId: "env-a",
      label: "Done",
      options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      status: "transcribed",
      startedAt: now - 2_000,
    });
    await appendDictationChunk("done-a", 0, pcmBytes([50, 60]));

    const all = await listRecoverableDictationSessions();
    expect(all.map((session) => session.id)).toEqual(["failed-b", "pending-a"]);

    const forOwnerA = await listRecoverableDictationSessions("owner-a");
    expect(forOwnerA.map((session) => session.id)).toEqual(["pending-a"]);

    await dismissDictationSession("pending-a");
    expect(await listRecoverableDictationSessions("owner-a")).toEqual([]);
  });

  it("vault pruning never deletes un-dismissed pending-retry/recording/failed sessions and enforces the 10-clip / 24h / 50MB cap on transcribed clips", async () => {
    await using _store = await acquireCleanDictationStore();
    const now = 1_800_000_000_000;
    const oldTime = now - 48 * 60 * 60 * 1000;

    // Un-dismissed protected sessions (even older than 24h!) must NEVER be deleted.
    for (const [id, status] of [
      ["prot-rec", "recording"],
      ["prot-retry", "pending-retry"],
      ["prot-fail", "failed"],
    ] as const) {
      await createDictationSession({
        id,
        ownerKey: "owner-a",
        environmentId: "env-a",
        label: null,
        options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        status,
        startedAt: oldTime,
      });
      await appendDictationChunk(id, 0, pcmBytes([1, 2, 3, 4]));
      await updateDictationSession(id, { updatedAt: oldTime });
    }

    // 12 recent transcribed clips: only the 10 newest should survive.
    for (let i = 0; i < 12; i++) {
      const id = `done-${i}`;
      await createDictationSession({
        id,
        ownerKey: "owner-a",
        environmentId: "env-a",
        label: null,
        options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        status: "transcribed",
        startedAt: now - (12 - i) * 1_000,
      });
      await appendDictationChunk(id, 0, pcmBytes([i, i + 1]));
      await updateDictationSession(id, { updatedAt: now - (12 - i) * 1_000 });
    }

    // One transcribed clip older than 24 hours should be pruned.
    await createDictationSession({
      id: "done-expired",
      ownerKey: "owner-a",
      environmentId: "env-a",
      label: null,
      options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      status: "transcribed",
      startedAt: oldTime,
    });
    await appendDictationChunk("done-expired", 0, pcmBytes([9, 9]));
    await updateDictationSession("done-expired", { updatedAt: oldTime });

    const pruned = await pruneDictationVault(now);
    expect(pruned).toBe(3);

    // Protected sessions and their chunks remain intact.
    for (const id of ["prot-rec", "prot-retry", "prot-fail"]) {
      expect(await getDictationSession(id)).not.toBeNull();
      expect(await readDictationPcm16(id)).not.toBeNull();
    }

    // Expired and oldest 2 transcribed clips (done-0, done-1) + their chunks are pruned.
    for (const id of ["done-expired", "done-0", "done-1"]) {
      expect(await getDictationSession(id)).toBeNull();
      expect(await readDictationPcm16(id)).toBeNull();
    }

    // 10 most recent transcribed clips (done-2..done-11) remain in the rolling safety-net vault.
    for (let i = 2; i < 12; i++) {
      expect(await getDictationSession(`done-${i}`)).not.toBeNull();
      expect(await readDictationPcm16(`done-${i}`)).not.toBeNull();
    }
  });
});
