import type {
  CloudSpeechModelId,
  CloudSpeechProvider,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import { encodeSpeechWav } from "@t3tools/shared/speech";

import { useComposerDraftStore } from "../composerDraftStore";
import { usePromptStashStore } from "../promptStashStore";

// The server deletes pending uploads after a day, and an in-app recording has no original file
// to attach again, so its bytes stay here (too large for the localStorage drafts) until
// no draft or stashed prompt names it.
const DATABASE_NAME = "t3code:voice-recordings";
const DATABASE_VERSION = 2;
const STORE_NAME = "recordings";
const DICTATION_SESSIONS_STORE = "dictation-sessions";
const DICTATION_CHUNKS_STORE = "dictation-chunks";
const DICTATION_CHUNKS_SESSION_INDEX = "by-session";
// Another tab may have saved a recording its draft has not persisted yet.
const PRUNE_MIN_AGE_MS = 60 * 60 * 1000;

export const DICTATION_SAMPLE_RATE = 16_000 as const;
const DICTATION_VAULT_MAX_CLIPS = 10;
const DICTATION_VAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DICTATION_VAULT_MAX_BYTES = 50 * 1024 * 1024;

interface StoredRecording {
  readonly file: File;
  readonly savedAt: number;
}

export type DictationSessionStatus = "recording" | "pending-retry" | "transcribed" | "failed";

export interface DictationSessionRecord {
  readonly id: string;
  readonly ownerKey: string;
  readonly environmentId: string | null;
  readonly label: string | null;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly sampleRate: typeof DICTATION_SAMPLE_RATE;
  readonly encoding: "pcm16";
  readonly chunkCount: number;
  readonly totalBytes: number;
  readonly status: DictationSessionStatus;
  readonly options: SpeechTranscriptionOptions;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  readonly cloudModel?: CloudSpeechModelId | undefined;
  readonly transcript?: string | undefined;
  readonly error?: string | undefined;
  readonly dismissedAt?: number | undefined;
}

export interface DictationChunkRecord {
  readonly sessionId: string;
  readonly seq: number;
  readonly bytes: ArrayBuffer;
}

export interface CreateDictationSessionInput {
  readonly id: string;
  readonly ownerKey: string;
  readonly environmentId: string | null;
  readonly label: string | null;
  readonly options: SpeechTranscriptionOptions;
  readonly status?: DictationSessionStatus | undefined;
  readonly startedAt?: number | undefined;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  readonly cloudModel?: CloudSpeechModelId | undefined;
}

export interface UpdateDictationSessionPatch {
  readonly status?: DictationSessionStatus | undefined;
  readonly transcript?: string | undefined;
  readonly error?: string | undefined;
  readonly dismissedAt?: number | undefined;
  readonly label?: string | null | undefined;
  readonly updatedAt?: number | undefined;
}

let database: Promise<IDBDatabase> | undefined;
let openDb: IDBDatabase | undefined;
const dictationListeners = new Set<() => void>();

function notifyDictationListeners(): void {
  for (const listener of dictationListeners) listener();
}

export function subscribeDictationSessions(listener: () => void): () => void {
  dictationListeners.add(listener);
  return () => {
    dictationListeners.delete(listener);
  };
}

export function dictationSessionDurationSeconds(
  session: Pick<DictationSessionRecord, "totalBytes" | "sampleRate">,
): number {
  return session.totalBytes / (session.sampleRate * 2);
}

function openDatabase(): Promise<IDBDatabase> {
  if (openDb) return Promise.resolve(openDb);
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
      if (!db.objectStoreNames.contains(DICTATION_SESSIONS_STORE)) {
        db.createObjectStore(DICTATION_SESSIONS_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(DICTATION_CHUNKS_STORE)) {
        const chunks = db.createObjectStore(DICTATION_CHUNKS_STORE, {
          keyPath: ["sessionId", "seq"],
        });
        chunks.createIndex(DICTATION_CHUNKS_SESSION_INDEX, "sessionId", { unique: false });
      }
    });
    request.addEventListener("success", () => {
      const db = request.result;
      openDb = db;
      const forget = () => {
        if (openDb === db) openDb = undefined;
        database = undefined;
        db.close();
      };
      db.addEventListener("close", forget);
      db.addEventListener("versionchange", forget);
      resolve(db);
    });
    request.addEventListener("error", () => {
      openDb = undefined;
      database = undefined;
      reject(request.error);
    });
  }));
}

function awaitTransaction(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
): Promise<A | undefined> {
  const transaction = (await openDatabase()).transaction(STORE_NAME, mode);
  const request = use(transaction.objectStore(STORE_NAME));
  await awaitTransaction(transaction);
  return request?.result;
}

function toExactArrayBuffer(bytes: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) return bytes.slice(0);
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer.slice(0);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function referencedRecordingNames(): Set<string> {
  const names = new Set<string>();
  for (const draft of Object.values(useComposerDraftStore.getState().draftsByThreadKey)) {
    for (const file of draft.files) names.add(file.name);
  }
  for (const entry of usePromptStashStore.getState().entries) {
    for (const file of entry.files ?? []) names.add(file.name);
  }
  return names;
}

async function pruneRecordings(now: number): Promise<void> {
  const keep = referencedRecordingNames();
  await withStore("readwrite", (store) => {
    const request = store.openCursor();
    request.addEventListener("success", () => {
      const cursor = request.result;
      if (!cursor) return;
      const entry = cursor.value as StoredRecording;
      if (!keep.has(String(cursor.key)) && now - entry.savedAt > PRUNE_MIN_AGE_MS) {
        cursor.delete();
      }
      cursor.continue();
    });
  });
}

/** Recording names are unique (`recording-<ms>.wav`), so the name keys the bytes. */
export function saveVoiceRecording(file: File): void {
  if (typeof indexedDB === "undefined") return;
  const now = Date.now();
  const entry: StoredRecording = { file, savedAt: now };
  void withStore("readwrite", (store) => store.put(entry, file.name))
    .then(() => pruneRecordings(now))
    .catch(() => undefined);
}

export async function readVoiceRecording(file: {
  readonly name: string;
  readonly sizeBytes: number;
}): Promise<File | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const entry = (await withStore("readonly", (store) => store.get(file.name))) as
      | StoredRecording
      | undefined;
    return entry?.file instanceof File && entry.file.size === file.sizeBytes ? entry.file : null;
  } catch {
    return null;
  }
}

export function forgetVoiceRecording(name: string): void {
  if (typeof indexedDB === "undefined") return;
  void withStore("readwrite", (store) => store.delete(name)).catch(() => undefined);
}

export async function createDictationSession(
  input: CreateDictationSessionInput,
): Promise<DictationSessionRecord | null> {
  if (typeof indexedDB === "undefined") return null;
  const now = input.startedAt ?? Date.now();
  const record: DictationSessionRecord = {
    id: input.id,
    ownerKey: input.ownerKey,
    environmentId: input.environmentId,
    label: input.label,
    startedAt: now,
    updatedAt: now,
    sampleRate: DICTATION_SAMPLE_RATE,
    encoding: "pcm16",
    chunkCount: 0,
    totalBytes: 0,
    status: input.status ?? "recording",
    options: input.options,
    ...(input.cloudProvider !== undefined ? { cloudProvider: input.cloudProvider } : {}),
    ...(input.cloudModel !== undefined ? { cloudModel: input.cloudModel } : {}),
  };
  try {
    const db = await openDatabase();
    const transaction = db.transaction(DICTATION_SESSIONS_STORE, "readwrite");
    transaction.objectStore(DICTATION_SESSIONS_STORE).put(record);
    await awaitTransaction(transaction);
    notifyDictationListeners();
    return record;
  } catch {
    return null;
  }
}

function writeDictationChunkInDb(
  db: IDBDatabase,
  sessionId: string,
  seq: number,
  buffer: ArrayBuffer,
): Promise<boolean> {
  const transaction = db.transaction(
    [DICTATION_SESSIONS_STORE, DICTATION_CHUNKS_STORE],
    "readwrite",
  );
  const sessionsStore = transaction.objectStore(DICTATION_SESSIONS_STORE);
  const chunksStore = transaction.objectStore(DICTATION_CHUNKS_STORE);
  let shouldNotify = false;
  const existingChunkRequest = chunksStore.get([sessionId, seq]) as IDBRequest<
    DictationChunkRecord | undefined
  >;
  existingChunkRequest.addEventListener("success", () => {
    const existingChunk = existingChunkRequest.result;
    const chunkRecord: DictationChunkRecord = { sessionId, seq, bytes: buffer };
    chunksStore.put(chunkRecord);
    const sessionRequest = sessionsStore.get(sessionId) as IDBRequest<
      DictationSessionRecord | undefined
    >;
    sessionRequest.addEventListener("success", () => {
      const session = sessionRequest.result;
      if (!session) return;
      const previousBytes = existingChunk?.bytes.byteLength ?? 0;
      const nextTotalBytes = Math.max(0, session.totalBytes - previousBytes + buffer.byteLength);
      if ((session.totalBytes === 0 && nextTotalBytes > 0) || session.status !== "recording") {
        shouldNotify = true;
      }
      const nextSession: DictationSessionRecord = {
        ...session,
        chunkCount: existingChunk ? session.chunkCount : session.chunkCount + 1,
        totalBytes: nextTotalBytes,
        updatedAt: Date.now(),
      };
      sessionsStore.put(nextSession);
    });
  });
  return awaitTransaction(transaction).then(() => {
    if (shouldNotify) notifyDictationListeners();
    return true;
  });
}

/**
 * Starts the IndexedDB transaction synchronously whenever the database is already open so
 * `pagehide`, `beforeunload`, and `visibilitychange` flushes are committed before tab teardown.
 */
export function appendDictationChunk(
  sessionId: string,
  seq: number,
  bytes: Uint8Array | ArrayBuffer,
): Promise<boolean> {
  if (typeof indexedDB === "undefined") return Promise.resolve(false);
  const buffer = toExactArrayBuffer(bytes);
  if (buffer.byteLength === 0) return Promise.resolve(true);
  if (openDb) {
    try {
      return writeDictationChunkInDb(openDb, sessionId, seq, buffer).catch(() => false);
    } catch {
      return Promise.resolve(false);
    }
  }
  return openDatabase()
    .then((db) => writeDictationChunkInDb(db, sessionId, seq, buffer))
    .catch(() => false);
}

export async function updateDictationSession(
  sessionId: string,
  patch: UpdateDictationSessionPatch,
): Promise<DictationSessionRecord | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await openDatabase();
    const transaction = db.transaction(DICTATION_SESSIONS_STORE, "readwrite");
    const store = transaction.objectStore(DICTATION_SESSIONS_STORE);
    let updated: DictationSessionRecord | null = null;
    const request = store.get(sessionId) as IDBRequest<DictationSessionRecord | undefined>;
    request.addEventListener("success", () => {
      const existing = request.result;
      if (!existing) return;
      const next: DictationSessionRecord = {
        ...existing,
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        updatedAt: patch.updatedAt ?? Date.now(),
      };
      const mutable = next as {
        transcript?: string;
        error?: string;
        dismissedAt?: number;
      };
      if ("transcript" in patch) {
        if (patch.transcript === undefined) delete mutable.transcript;
        else mutable.transcript = patch.transcript;
      }
      if ("error" in patch) {
        if (patch.error === undefined) delete mutable.error;
        else mutable.error = patch.error;
      }
      if ("dismissedAt" in patch) {
        if (patch.dismissedAt === undefined) delete mutable.dismissedAt;
        else mutable.dismissedAt = patch.dismissedAt;
      }
      updated = next;
      store.put(next);
    });
    await awaitTransaction(transaction);
    if (updated) notifyDictationListeners();
    return updated;
  } catch {
    return null;
  }
}

export async function getDictationSession(
  sessionId: string,
): Promise<DictationSessionRecord | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await openDatabase();
    const transaction = db.transaction(DICTATION_SESSIONS_STORE, "readonly");
    const request = transaction.objectStore(DICTATION_SESSIONS_STORE).get(sessionId) as IDBRequest<
      DictationSessionRecord | undefined
    >;
    await awaitTransaction(transaction);
    return request.result ?? null;
  } catch {
    return null;
  }
}

export async function readDictationPcm16(
  sessionId: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await openDatabase();
    const transaction = db.transaction(DICTATION_CHUNKS_STORE, "readonly");
    const index = transaction
      .objectStore(DICTATION_CHUNKS_STORE)
      .index(DICTATION_CHUNKS_SESSION_INDEX);
    const request = index.getAll(IDBKeyRange.only(sessionId)) as IDBRequest<DictationChunkRecord[]>;
    await awaitTransaction(transaction);
    const chunks = request.result;
    if (!chunks || chunks.length === 0) return null;
    chunks.sort((left, right) => left.seq - right.seq);
    let totalBytes = 0;
    for (const chunk of chunks) totalBytes += chunk.bytes.byteLength;
    if (totalBytes === 0) return null;
    const output = new Uint8Array(new ArrayBuffer(totalBytes));
    let offset = 0;
    for (const chunk of chunks) {
      const view = new Uint8Array(chunk.bytes);
      output.set(view, offset);
      offset += view.byteLength;
    }
    return output;
  } catch {
    return null;
  }
}

export async function readDictationWavBlob(sessionId: string): Promise<Blob | null> {
  const pcm16 = await readDictationPcm16(sessionId);
  if (!pcm16 || pcm16.byteLength === 0) return null;
  return new Blob([encodeSpeechWav({ s16le: pcm16 })], { type: "audio/wav" });
}

export async function listRecoverableDictationSessions(
  ownerKey?: string,
): Promise<DictationSessionRecord[]> {
  if (typeof indexedDB === "undefined") return [];
  try {
    const db = await openDatabase();
    const transaction = db.transaction(DICTATION_SESSIONS_STORE, "readonly");
    const request = transaction.objectStore(DICTATION_SESSIONS_STORE).getAll() as IDBRequest<
      DictationSessionRecord[]
    >;
    await awaitTransaction(transaction);
    return (request.result ?? [])
      .filter(
        (session) =>
          session.dismissedAt === undefined &&
          session.totalBytes > 0 &&
          (session.status === "recording" ||
            session.status === "pending-retry" ||
            session.status === "failed") &&
          (ownerKey === undefined || session.ownerKey === ownerKey),
      )
      .toSorted((left, right) => right.updatedAt - left.updatedAt);
  } catch {
    return [];
  }
}

export async function dismissDictationSession(
  sessionId: string,
): Promise<DictationSessionRecord | null> {
  const updated = await updateDictationSession(sessionId, { dismissedAt: Date.now() });
  void pruneDictationVault();
  return updated;
}

/**
 * Rolling safety-net vault: never deletes un-dismissed `recording`, `pending-retry`, or `failed`
 * sessions; retains up to 10 recent `transcribed` / `dismissed` clips within 24 hours and <= 50 MB.
 */
export async function pruneDictationVault(now = Date.now()): Promise<number> {
  if (typeof indexedDB === "undefined") return 0;
  try {
    const db = await openDatabase();
    const transaction = db.transaction(
      [DICTATION_SESSIONS_STORE, DICTATION_CHUNKS_STORE],
      "readwrite",
    );
    const sessionsStore = transaction.objectStore(DICTATION_SESSIONS_STORE);
    const chunksStore = transaction.objectStore(DICTATION_CHUNKS_STORE);
    let deletedSessions = 0;

    const allSessionsRequest = sessionsStore.getAll() as IDBRequest<DictationSessionRecord[]>;
    allSessionsRequest.addEventListener("success", () => {
      const allSessions = allSessionsRequest.result ?? [];
      const keepIds = new Set<string>();
      const prunable: DictationSessionRecord[] = [];
      for (const session of allSessions) {
        const isProtected =
          session.dismissedAt === undefined &&
          (session.status === "recording" ||
            session.status === "pending-retry" ||
            session.status === "failed");
        if (isProtected) {
          keepIds.add(session.id);
        } else {
          prunable.push(session);
        }
      }
      prunable.sort(
        (left, right) =>
          (right.dismissedAt ?? right.updatedAt) - (left.dismissedAt ?? left.updatedAt),
      );
      let keptCount = 0;
      let keptBytes = 0;
      for (const candidate of prunable) {
        const age = now - (candidate.dismissedAt ?? candidate.updatedAt);
        if (
          age <= DICTATION_VAULT_MAX_AGE_MS &&
          keptCount < DICTATION_VAULT_MAX_CLIPS &&
          keptBytes + candidate.totalBytes <= DICTATION_VAULT_MAX_BYTES
        ) {
          keepIds.add(candidate.id);
          keptCount += 1;
          keptBytes += candidate.totalBytes;
        } else {
          sessionsStore.delete(candidate.id);
          deletedSessions += 1;
        }
      }
      const chunksCursor = chunksStore.openCursor();
      chunksCursor.addEventListener("success", () => {
        const cursor = chunksCursor.result;
        if (!cursor) return;
        const record = cursor.value as DictationChunkRecord;
        if (!keepIds.has(record.sessionId)) {
          cursor.delete();
        }
        cursor.continue();
      });
    });

    await awaitTransaction(transaction);
    if (deletedSessions > 0) notifyDictationListeners();
    return deletedSessions;
  } catch {
    return 0;
  }
}

export async function clearDictationStoreForTests(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const db = await openDatabase();
    const transaction = db.transaction(
      [DICTATION_SESSIONS_STORE, DICTATION_CHUNKS_STORE],
      "readwrite",
    );
    transaction.objectStore(DICTATION_SESSIONS_STORE).clear();
    transaction.objectStore(DICTATION_CHUNKS_STORE).clear();
    await awaitTransaction(transaction);
    notifyDictationListeners();
  } catch {
    return;
  }
}
