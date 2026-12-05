// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off - the inventory sweep interval is wall-clock, like file mtimes.
// Direct filesystem streaming keeps cold transcript scans within the page-load budget.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import * as NodeStream from "node:stream";

import type { UsageProviderKind } from "@t3tools/contracts";

import {
  initialCodexScanState,
  initialGeminiScanState,
  mightCarryUsage,
  parseAntigravityTokenCache,
  parseClaudeRecords,
  parseCodexRecords,
  parseGeminiLine,
  parseGeminiValue,
  parseOpenCodeMessageValue,
  type CodexScanState,
  type UsageRecord,
} from "./usageTranscripts.ts";
import { parseAiStudioExport, parseChatGptExport } from "./usageImportedChats.ts";
import {
  initialRepeatedInputParserState,
  parseCodexRepeatedInputLineDetailed,
  type ParseCodexRepeatedInputOptions,
  type RepeatedInputObservation,
  type RepeatedInputParserState,
} from "./usageRepeatedInput.ts";

export interface TranscriptFile {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs?: number;
  readonly fileId?: string;
}

export interface TranscriptFileListing {
  readonly files: readonly TranscriptFile[];
  /** False when the bounded directory walk stopped before it saw every entry. */
  readonly complete: boolean;
}

interface TranscriptInventoryWalk {
  running: boolean;
  incomplete: boolean;
  readonly directories: string[];
  directoryOffset: number;
  readonly transcripts: string[];
  transcriptOffset: number;
  readonly files: Map<string, TranscriptFile>;
  /** Each directory's mtime, taken before its entries were read. */
  readonly directoryMtimes: Map<string, number>;
}

const pendingTranscriptInventories = new Map<string, TranscriptInventoryWalk>();

// Periodic full sweeps detect resumed transcripts whose parent directory mtime did not change.
interface KnownTranscriptInventory {
  readonly files: Map<string, TranscriptFile>;
  readonly directoryMtimes: Map<string, number>;
  readonly sweptAtMs: number;
}

const knownTranscriptInventories = new Map<string, KnownTranscriptInventory>();
const FULL_INVENTORY_SWEEP_MS = 5 * 60_000;
/** Transcripts written within this span are re-stat'd on every refresh. */
const ACTIVE_TRANSCRIPT_MS = 48 * 60 * 60_000;
const METADATA_BATCH = 128;

// Preserve the fractional milliseconds used by existing cached Node Stats.
const millisecondsFromNs = (ns: bigint): number =>
  Number(ns / 1_000_000_000n) * 1000 + Number(ns % 1_000_000_000n) / 1e6;

async function statTranscript(path: string): Promise<TranscriptFile | null> {
  const stats = await NodeFSP.stat(path, { bigint: true });
  if (!stats.isFile()) return null;
  return {
    path,
    size: Number(stats.size),
    mtimeMs: millisecondsFromNs(stats.mtimeNs),
    ctimeMs: millisecondsFromNs(stats.ctimeNs),
    fileId: `${stats.dev}:${stats.ino}`,
  };
}

const statMtime = async (path: string): Promise<number | null> => {
  try {
    return (await NodeFSP.stat(path)).mtimeMs;
  } catch {
    return null;
  }
};

const isInside = (directory: string, path: string) =>
  path.startsWith(directory.endsWith(NodePath.sep) ? directory : directory + NodePath.sep);

/**
 * Brings a known inventory up to date. Returns false when the deadline passed
 * first; what was refreshed so far is kept and the rest is retried next time.
 */
async function refreshKnownInventory(
  known: KnownTranscriptInventory,
  isTranscript: (name: string) => boolean,
  expired: () => boolean,
  wallClock: () => number,
): Promise<boolean> {
  let complete = true;
  const changed: string[] = [];
  const directories = [...known.directoryMtimes.keys()];
  for (let offset = 0; offset < directories.length; offset += METADATA_BATCH) {
    const batch = directories.slice(offset, offset + METADATA_BATCH);
    const mtimes = await Promise.all(batch.map(statMtime));
    batch.forEach((directory, index) => {
      const mtime = mtimes[index];
      if (mtime === null) {
        for (const path of known.directoryMtimes.keys()) {
          if (path === directory || isInside(directory, path)) known.directoryMtimes.delete(path);
        }
        for (const path of known.files.keys()) {
          if (isInside(directory, path)) known.files.delete(path);
        }
      } else if (mtime !== known.directoryMtimes.get(directory)) {
        changed.push(directory);
      }
    });
    if (expired()) return false;
  }

  const restat = new Set<string>();
  const queue = [...changed];
  while (queue.length > 0) {
    const batch = queue.splice(0, 64);
    const listings = await Promise.all(
      batch.map(async (directory) => {
        const mtime = await statMtime(directory);
        try {
          return {
            directory,
            mtime,
            entries: await NodeFSP.readdir(directory, { withFileTypes: true }),
          };
        } catch {
          return { directory, mtime, entries: null };
        }
      }),
    );
    for (const { directory, mtime, entries } of listings) {
      if (entries === null || mtime === null) {
        complete = false;
        continue;
      }
      known.directoryMtimes.set(directory, mtime);
      const present = new Set<string>();
      for (const entry of entries) {
        const child = NodePath.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (!known.directoryMtimes.has(child)) queue.push(child);
        } else if (isTranscript(entry.name)) {
          present.add(child);
          restat.add(child);
        }
      }
      for (const path of known.files.keys()) {
        if (NodePath.dirname(path) === directory && !present.has(path)) known.files.delete(path);
      }
    }
    if (expired()) return false;
  }

  const activeSince = wallClock() - ACTIVE_TRANSCRIPT_MS;
  for (const file of known.files.values()) {
    if (file.mtimeMs >= activeSince) restat.add(file.path);
  }
  const paths = [...restat];
  for (let offset = 0; offset < paths.length; offset += METADATA_BATCH) {
    const batch = paths.slice(offset, offset + METADATA_BATCH);
    const stats = await Promise.all(
      batch.map(async (path) => {
        try {
          return (await statTranscript(path)) ?? { path, size: -1, mtimeMs: -1 };
        } catch {
          return { path, size: -1, mtimeMs: -1 };
        }
      }),
    );
    for (const file of stats) {
      if (file.size < 0) known.files.delete(file.path);
      else known.files.set(file.path, file);
    }
    if (expired()) return false;
  }
  return complete;
}

export interface TranscriptScanSelection<File extends TranscriptFile = TranscriptFile> {
  readonly files: readonly File[];
  readonly deferredFiles: number;
  readonly deferredBytes: number;
  readonly coldBytes: number;
}

/** Resolves Claude Desktop's JSONL store when Windows provides its app-data root. */
export function resolveClaudeDesktopLocalAgentDir(appDataPath: string | undefined): string | null {
  return appDataPath ? NodePath.join(appDataPath, "Claude", "local-agent-mode-sessions") : null;
}

/**
 * Chooses newest transcripts first while bounding uncached I/O for one request.
 * Warm files cost zero and validated append reads cost only their new bytes.
 * This allows repeated reads to progressively
 * fill the cache without making the usage page wait on an unbounded cold scan.
 */
export function selectTranscriptFilesForScan<File extends TranscriptFile>(
  files: readonly File[],
  bytesToRead: (file: File) => number,
  maxColdBytes: number,
  attemptedAt?: (file: File) => number,
): TranscriptScanSelection<File> {
  const selected: File[] = [];
  let deferredFiles = 0;
  let deferredBytes = 0;
  let coldBytes = 0;
  const oversized: File[] = [];
  let selectedColdFile = false;

  const newestFirst = [...files].sort(
    (left, right) =>
      (attemptedAt === undefined ? 0 : attemptedAt(left) - attemptedAt(right)) ||
      right.mtimeMs - left.mtimeMs ||
      left.path.localeCompare(right.path),
  );
  for (const file of newestFirst) {
    const readBytes = bytesToRead(file);
    if (readBytes === 0) {
      selected.push(file);
      continue;
    }
    if (readBytes <= maxColdBytes - coldBytes) {
      selected.push(file);
      coldBytes += readBytes;
      if (readBytes === file.size && readBytes > 0) selectedColdFile = true;
      continue;
    }
    oversized.push(file);
    deferredFiles += 1;
    deferredBytes += readBytes;
  }

  // Admit one oversized cold file alongside smaller files so it eventually makes progress.
  if (!selectedColdFile && oversized.length > 0) {
    const file = oversized[0]!;
    const readBytes = bytesToRead(file);
    selected.push(file);
    coldBytes += readBytes;
    deferredFiles -= 1;
    deferredBytes -= readBytes;
  }

  return { files: selected, deferredFiles, deferredBytes, coldBytes };
}

/**
 * Lists provider transcript files under `root` last modified at or after `sinceMs`.
 *
 * Errors on individual entries are swallowed: session files rotate and get
 * removed while the walk is in flight, and a partial listing is far better than
 * failing the page.
 */
export async function listTranscriptFiles(
  root: string,
  sinceMs: number,
  provider: UsageProviderKind,
): Promise<readonly TranscriptFile[]> {
  return (await listTranscriptFilesBounded(root, sinceMs, provider, Number.POSITIVE_INFINITY))
    .files;
}

/**
 * Lists recent transcript files without letting directory metadata consume an
 * entire RPC deadline. Callers must surface an incomplete listing as partial.
 */
export async function listTranscriptFilesBounded(
  root: string,
  sinceMs: number,
  provider: UsageProviderKind,
  maxDurationMs: number,
  now: () => number = () => performance.now(),
  wallClock: () => number = () => Date.now(),
): Promise<TranscriptFileListing> {
  if (provider === "opencode") {
    return { files: await listOpenCodeDatabase(root, sinceMs), complete: true };
  }

  const isTranscript = (name: string) =>
    provider === "aistudio"
      ? true
      : provider === "chatgpt"
        ? name === "conversations.json"
        : provider === "gemini"
          ? (name.startsWith("session-") && (name.endsWith(".json") || name.endsWith(".jsonl"))) ||
            name === "tokens_cache.json"
          : name.endsWith(".jsonl") ||
            ((provider === "codex" || provider === "claude") && name.endsWith(".jsonl.zst"));
  const inventoryKey = `${provider}\u0000${root}`;
  const deadline = now() + maxDurationMs;
  const expired = () => now() >= deadline;
  const withinWindow = (files: Iterable<TranscriptFile>) =>
    [...files].filter((file) => file.mtimeMs >= sinceMs);

  const known = knownTranscriptInventories.get(inventoryKey);
  if (
    known !== undefined &&
    !pendingTranscriptInventories.has(inventoryKey) &&
    wallClock() - known.sweptAtMs < FULL_INVENTORY_SWEEP_MS
  ) {
    if (expired()) return { files: withinWindow(known.files.values()), complete: false };
    const refreshed = await refreshKnownInventory(known, isTranscript, expired, wallClock);
    return { files: withinWindow(known.files.values()), complete: refreshed };
  }

  const inventory = pendingTranscriptInventories.get(inventoryKey) ?? {
    running: false,
    incomplete: false,
    directories: [root],
    directoryOffset: 0,
    transcripts: [],
    transcriptOffset: 0,
    files: new Map<string, TranscriptFile>(),
    directoryMtimes: new Map<string, number>(),
  };
  pendingTranscriptInventories.set(inventoryKey, inventory);
  const partial = (): TranscriptFileListing => ({
    files: withinWindow(inventory.files.values()),
    complete: false,
  });
  // Effect cancellation does not stop an already-started native filesystem promise.
  if (inventory.running) return partial();
  inventory.running = true;
  try {
    // The provider homes contain thousands of nested directories. Walking one
    // directory at a time made a warm refresh spend tens of seconds on metadata.
    // Breadth-first batches keep I/O bounded while allowing independent folders
    // to resolve together.
    while (true) {
      if (expired()) return partial();
      // Stat as soon as discovery finds a batch. Returning a timed partial
      // inventory therefore carries useful files forward instead of repeating a
      // long directory-only pass on the next request.
      if (inventory.transcriptOffset < inventory.transcripts.length) {
        const paths = inventory.transcripts.slice(
          inventory.transcriptOffset,
          inventory.transcriptOffset + 128,
        );
        inventory.transcriptOffset += paths.length;
        const batch = await Promise.all(
          paths.map(async (child) => {
            try {
              return await statTranscript(child);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") inventory.incomplete = true;
              return null;
            }
          }),
        );
        for (const file of batch) {
          if (file !== null) inventory.files.set(file.path, file);
        }
        if (expired()) return partial();
        continue;
      }
      if (inventory.directoryOffset < inventory.directories.length) {
        const directories = inventory.directories.slice(
          inventory.directoryOffset,
          inventory.directoryOffset + 64,
        );
        inventory.directoryOffset += directories.length;
        const listings = await Promise.all(
          directories.map(async (dir) => {
            // Taken before the entries, so an entry added meanwhile changes it.
            const mtime = await statMtime(dir);
            try {
              return { dir, mtime, entries: await NodeFSP.readdir(dir, { withFileTypes: true }) };
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dir === root)
                inventory.incomplete = true;
              return { dir, mtime: null, entries: [] };
            }
          }),
        );
        for (const { dir, mtime, entries } of listings) {
          if (mtime !== null) inventory.directoryMtimes.set(dir, mtime);
          for (const entry of entries) {
            const child = NodePath.join(dir, entry.name);
            if (entry.isDirectory()) inventory.directories.push(child);
            else if (isTranscript(entry.name)) inventory.transcripts.push(child);
          }
        }
        if (expired()) return partial();
        continue;
      }
      if (pendingTranscriptInventories.get(inventoryKey) === inventory) {
        pendingTranscriptInventories.delete(inventoryKey);
      }
      if (inventory.incomplete) return partial();
      knownTranscriptInventories.set(inventoryKey, {
        files: new Map(inventory.files),
        directoryMtimes: new Map(inventory.directoryMtimes),
        sweptAtMs: wallClock(),
      });
      return { files: withinWindow(inventory.files.values()), complete: true };
    }
  } finally {
    inventory.running = false;
  }
}

/**
 * Returns OpenCode's SQLite store as one cacheable source.
 *
 * SQLite may leave new commits in the WAL while the main database file stays
 * unchanged. Folding the sidecars into the synthetic size/mtime identity makes
 * a newly appended assistant response invalidate only this source's cache.
 */
async function listOpenCodeDatabase(
  root: string,
  sinceMs: number,
): Promise<readonly TranscriptFile[]> {
  const databasePath = NodePath.join(root, "opencode.db");
  let size = 0;
  let mtimeMs = 0;
  let foundDatabase = false;
  for (const path of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
    try {
      const stats = await NodeFSP.stat(path);
      size += stats.size;
      mtimeMs = Math.max(mtimeMs, stats.mtimeMs);
      if (path === databasePath) foundDatabase = true;
    } catch {
      // SQLite sidecars are optional and disappear after checkpoints.
    }
  }
  return foundDatabase && mtimeMs >= sinceMs ? [{ path: databasePath, size, mtimeMs }] : [];
}

/**
 * Filesystem identity of a directory, as `device:inode`.
 *
 * Used to tell "two servers reading the same transcript directory" apart from
 * "two machines whose hostname and home path happen to match". Returns an empty
 * string when the directory cannot be stat'd.
 */
export async function readDirectoryVolumeId(path: string): Promise<string> {
  try {
    const stats = await NodeFSP.stat(path);
    return `${stats.dev}:${stats.ino}`;
  } catch {
    return "";
  }
}

// Cache empty transcripts, but never memoise a transient read failure as an empty result.
// Model-only turn_context records still feed Codex attribution.
export interface TranscriptReadOptions {
  readonly fileId?: string;
  readonly startByte?: number;
  readonly endByte?: number;
  /** Source length when `endByte` is a bounded chunk rather than EOF. */
  readonly sourceSize?: number;
  /** Continue discarding one oversized JSONL line until its terminating newline. */
  readonly discardPartialLine?: boolean;
  readonly codexState?: CodexScanState;
}

export interface TranscriptReadResult {
  readonly records: readonly UsageRecord[];
  /** First byte not folded into `records` or parser state. Always follows a newline unless EOF. */
  readonly nextByte: number;
  /** Oversized complete records omitted under the bounded-memory policy. */
  readonly discardedLines: number;
  /** `nextByte` remains inside an oversized record and is not a parser cursor. */
  readonly discardingLine: boolean;
  readonly codexState?: CodexScanState;
  readonly decodedSize?: number;
}

/** Streams the decoded byte range without retaining an entire archive in memory. */
async function* readArchiveChunks(
  filePath: string,
  start: number,
  end?: number,
  extent?: { decodedSize: number },
) {
  const source = NodeFS.createReadStream(filePath);
  const decoded = NodeZlib.createZstdDecompress();
  source.on("error", (error) => decoded.destroy(error));
  source.pipe(decoded);
  try {
    let offset = 0;
    for await (const chunk of decoded) {
      const next = offset + chunk.length;
      if (next > start && (end === undefined || offset <= end)) {
        yield chunk.subarray(
          Math.max(0, start - offset),
          end === undefined ? undefined : end + 1 - offset,
        );
      }
      offset = next;
      if (end !== undefined && offset > end && extent === undefined) break;
    }
    if (extent !== undefined) extent.decodedSize = offset;
  } finally {
    source.destroy();
    decoded.destroy();
  }
}

// Each chunk is valid only until the next read; callers must copy retained bytes.
async function* readFileChunks(filePath: string, start: number, end?: number, fileId?: string) {
  const file = await NodeFSP.open(filePath, "r");
  try {
    if (fileId !== undefined) {
      const stats = await file.stat({ bigint: true });
      if (fileId !== `${stats.dev}:${stats.ino}`)
        throw new Error("Transcript replaced before read");
    }
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let position = start;
    while (true) {
      if (end !== undefined && position > end) return;
      const length =
        end === undefined ? buffer.length : Math.min(buffer.length, end - position + 1);
      const { bytesRead } = await file.read(buffer, 0, length, position);
      if (bytesRead === 0) return;
      position += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
  } finally {
    await file.close();
  }
}

export interface RepeatedInputReadOptions extends Omit<
  ParseCodexRepeatedInputOptions,
  "project" | "environment"
> {
  readonly startByte?: number | undefined;
  readonly endByte?: number | undefined;
  readonly parserState?: RepeatedInputParserState | undefined;
  readonly project?: string | null | undefined;
  readonly environment?: string | null | undefined;
}

export interface RepeatedInputReadResult {
  readonly observations: readonly RepeatedInputObservation[];
  readonly gaps: readonly import("@t3tools/contracts").UsageRepeatedInputCoverageGap[];
  readonly parserState: RepeatedInputParserState;
}

/** Whether an append cursor follows a complete JSONL record. */
export async function transcriptCursorIsLineBoundary(
  filePath: string,
  offset: number,
): Promise<boolean> {
  if (offset === 0) return true;
  let file: NodeFSP.FileHandle | null = null;
  try {
    file = await NodeFSP.open(filePath, "r");
    const byte = Buffer.allocUnsafe(1);
    const read = await file.read(byte, 0, 1, offset - 1);
    return read.bytesRead === 1 && byte[0] === 0x0a;
  } catch {
    return false;
  } finally {
    await file?.close();
  }
}

/**
 * Visits only complete JSONL records in a byte range and returns the first
 * unread byte. A bounded read never feeds a torn final line to a reducer, so
 * its returned cursor can safely carry parser state into the next request.
 */
const MAX_JSONL_LINE_BYTES = 8 * 1024 * 1024;

interface JsonlReadProgress {
  readonly nextByte: number;
  /** Oversized lines skipped that could have carried usage. */
  readonly discardedLines: number;
  readonly discardingLine: boolean;
}

/**
 * Which oversized lines could have carried usage, using the same markers as
 * the per-line gate. A line without them is ignored whatever its size, so
 * skipping it loses nothing and must not leave the transcript incomplete.
 */
export interface OversizedLineRelevance {
  /** Markers that count only in a line's first `PREFIX_MARKER_BYTES`. */
  readonly prefixMarkers: readonly string[];
  /** Markers that count anywhere in the line. */
  readonly anywhereMarkers: readonly string[];
}

/**
 * Codex writes `{"timestamp":ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦,"type":ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦,"payload":{"type":ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦` with the event
 * type first, so a tool output that merely quotes "token_count" does not match.
 */
const PREFIX_MARKER_BYTES = 4 * 1024;

const CODEX_LINE_RELEVANCE: OversizedLineRelevance = {
  prefixMarkers: [
    '"type":"token_count"',
    '"type":"token_usage_record"',
    '"type":"turn_context"',
    '"type":"session_meta"',
    '"type":"thread_settings_applied"',
  ],
  anywhereMarkers: [],
};
// Claude writes `usage` after the message content, so it can sit anywhere.
const CLAUDE_LINE_RELEVANCE: OversizedLineRelevance = {
  prefixMarkers: [],
  anywhereMarkers: ['"usage"'],
};

async function readCompleteJsonlLines(
  filePath: string,
  options: Pick<
    TranscriptReadOptions,
    "startByte" | "endByte" | "sourceSize" | "discardPartialLine" | "fileId"
  >,
  visit: (line: string) => void,
  relevance: OversizedLineRelevance,
  archive?: { decodedSize: number },
): Promise<JsonlReadProgress> {
  const start = options.startByte ?? 0;
  const end = options.endByte;
  if (end !== undefined && end < start) {
    return { nextByte: start, discardedLines: 0, discardingLine: false };
  }

  const prefixMarkers = relevance.prefixMarkers.map((marker) => Buffer.from(marker));
  const anywhereMarkers = relevance.anywhereMarkers.map((marker) => Buffer.from(marker));
  const overlap = Math.max(0, ...anywhereMarkers.map((marker) => marker.length - 1));
  const holds = (bytes: Buffer, markers: readonly Buffer[]) =>
    markers.some((marker) => bytes.includes(marker));

  let nextByte = start;
  let pending: Buffer = Buffer.alloc(0);
  let discardedLines = 0;
  let discardingLine = options.discardPartialLine === true;
  // A line resumed mid-skip started in an earlier read whose bytes are gone.
  let discardRelevant = discardingLine;
  let discardTail = Buffer.alloc(0);
  const startDiscarding = (line: Buffer) => {
    discardingLine = true;
    discardRelevant =
      holds(line.subarray(0, PREFIX_MARKER_BYTES), prefixMarkers) || holds(line, anywhereMarkers);
    discardTail = overlap > 0 ? Buffer.from(line.subarray(-overlap)) : Buffer.alloc(0);
  };
  const finishDiscarding = () => {
    if (discardRelevant) discardedLines += 1;
    discardingLine = false;
    discardRelevant = false;
    discardTail = Buffer.alloc(0);
  };
  const discardUntilLineEnd = (bytes: Buffer): Buffer => {
    const lineEnd = bytes.indexOf(0x0a);
    const part = lineEnd < 0 ? bytes : bytes.subarray(0, lineEnd);
    if (!discardRelevant && anywhereMarkers.length > 0) {
      const window = Buffer.concat([discardTail, part]);
      discardRelevant = holds(window, anywhereMarkers);
      discardTail = Buffer.from(window.subarray(-overlap));
    }
    if (lineEnd < 0) {
      nextByte += bytes.length;
      return Buffer.alloc(0);
    }
    nextByte += lineEnd + 1;
    finishDiscarding();
    return bytes.subarray(lineEnd + 1);
  };
  const input =
    archive === undefined
      ? readFileChunks(filePath, start, end, options.fileId)
      : readArchiveChunks(filePath, start, end, archive);
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = discardingLine ? discardUntilLineEnd(bytes) : bytes;
    if (discardingLine) continue;
    pending = pending.length === 0 ? remaining : Buffer.concat([pending, remaining]);
    let lineEnd = pending.indexOf(0x0a);
    while (lineEnd >= 0) {
      const hasCarriageReturn = lineEnd > 0 && pending[lineEnd - 1] === 0x0d;
      visit(pending.subarray(0, hasCarriageReturn ? lineEnd - 1 : lineEnd).toString("utf8"));
      nextByte += lineEnd + 1;
      pending = pending.subarray(lineEnd + 1);
      lineEnd = pending.indexOf(0x0a);
    }
    if (pending.length > MAX_JSONL_LINE_BYTES) {
      // Retaining an arbitrary JSON value only to find its newline would make
      // the response memory-unbounded. Skip it in fixed-size chunks instead,
      // and preserve partial source coverage when it could have held usage.
      startDiscarding(pending);
      nextByte += pending.length;
      pending = Buffer.alloc(0);
    } else if (pending.length > 0) {
      pending = Buffer.from(pending);
    }
  }

  // Finish a skipped line past the range end rather than carrying it into the
  // next read: its relevance is known only while its first bytes are at hand.
  const sourceSize = archive?.decodedSize ?? options.sourceSize;
  if (discardingLine && end !== undefined) {
    const sourceEnd = sourceSize === undefined ? undefined : sourceSize - 1;
    if (sourceEnd === undefined || sourceEnd > end) {
      const rest =
        archive === undefined
          ? readFileChunks(filePath, end + 1, sourceEnd, options.fileId)
          : readArchiveChunks(filePath, end + 1);
      for await (const chunk of rest) {
        discardUntilLineEnd(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        if (!discardingLine) break;
      }
    }
  }

  // JSONL producers occasionally omit the final newline. It is safe to parse
  // that final record only when this range reaches the known end of the file.
  const reachesEnd = end === undefined || sourceSize === undefined || end >= sourceSize - 1;
  if (discardingLine) {
    // The line runs to the end of the file; it may still be being written.
    finishDiscarding();
  } else if (pending.length > 0 && reachesEnd) {
    const hasCarriageReturn = pending[pending.length - 1] === 0x0d;
    visit(
      pending.subarray(0, hasCarriageReturn ? pending.length - 1 : pending.length).toString("utf8"),
    );
    nextByte += pending.length;
  }
  return { nextByte, discardedLines, discardingLine };
}

export async function readTranscriptRecords(
  filePath: string,
  provider: UsageProviderKind,
  options: TranscriptReadOptions = {},
): Promise<TranscriptReadResult | null> {
  if (provider === "aistudio" || provider === "chatgpt") {
    const records = await readImportedChatRecords(filePath, provider);
    return records === null
      ? null
      : {
          records,
          nextByte: options.sourceSize ?? (options.endByte ?? -1) + 1,
          discardedLines: 0,
          discardingLine: false,
        };
  }
  if (provider === "gemini") {
    const records = await readGeminiTranscriptRecords(filePath);
    return records === null
      ? null
      : {
          records,
          nextByte: options.sourceSize ?? (options.endByte ?? -1) + 1,
          discardedLines: 0,
          discardingLine: false,
        };
  }
  if (provider === "opencode") {
    const records = await readOpenCodeDatabaseRecords(filePath);
    return records === null
      ? null
      : {
          records,
          nextByte: options.sourceSize ?? (options.endByte ?? -1) + 1,
          discardedLines: 0,
          discardingLine: false,
        };
  }

  const records: UsageRecord[] = [];
  const codexState = options.codexState
    ? {
        ...options.codexState,
        ...(options.codexState.providerState === undefined
          ? {}
          : { providerState: { ...options.codexState.providerState } }),
      }
    : initialCodexScanState();

  try {
    const start = options.startByte ?? 0;
    const end = options.endByte;
    const archive = filePath.endsWith(".jsonl.zst") ? { decodedSize: 0 } : undefined;
    if (end !== undefined && end < start) {
      return provider === "codex"
        ? { records, nextByte: start, discardedLines: 0, discardingLine: false, codexState }
        : { records, nextByte: start, discardedLines: 0, discardingLine: false };
    }
    const progress = await readCompleteJsonlLines(
      filePath,
      options,
      (line) => {
        if (provider === "codex") {
          if (
            !mightCarryUsage(line, provider) &&
            !line.includes('"turn_context"') &&
            !line.includes('"session_meta"') &&
            !line.includes('"thread_settings_applied"')
          ) {
            return;
          }
          records.push(...parseCodexRecords(line, codexState));
          return;
        }

        if (!mightCarryUsage(line, provider)) return;
        records.push(...parseClaudeRecords(line));
      },
      provider === "codex" ? CODEX_LINE_RELEVANCE : CLAUDE_LINE_RELEVANCE,
      archive,
    );
    return {
      records,
      ...progress,
      ...(provider === "codex" ? { codexState } : {}),
      ...archive,
    };
  } catch {
    return null;
  }
}

/**
 * Streams Codex input evidence without returning transcript text. The cursor
 * arguments mirror `readTranscriptRecords`, so the caller can feed only an
 * append after validating the cached prefix fingerprint.
 */
export async function readRepeatedInputRecords(
  filePath: string,
  options: RepeatedInputReadOptions = {},
): Promise<RepeatedInputReadResult | null> {
  const parserState = options.parserState
    ? { ...options.parserState }
    : initialRepeatedInputParserState({
        ...(options.project === undefined ? {} : { project: options.project }),
        ...(options.environment === undefined ? {} : { environment: options.environment }),
      });
  const observations: RepeatedInputObservation[] = [];
  const gaps: import("@t3tools/contracts").UsageRepeatedInputCoverageGap[] = [];
  const start = options.startByte ?? 0;
  const end = options.endByte;
  if (end !== undefined && end < start) return { observations, gaps, parserState };

  try {
    const archive = filePath.endsWith(".jsonl.zst");
    const lines = NodeReadline.createInterface({
      input: !archive
        ? NodeFS.createReadStream(filePath, {
            encoding: "utf8",
            ...(start === 0 ? {} : { start }),
            ...(end === undefined ? {} : { end }),
          })
        : NodeStream.Readable.from(readArchiveChunks(filePath, start, end)),
      crlfDelay: Infinity,
    });
    const parseOptions: ParseCodexRepeatedInputOptions = {
      ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
      ...(options.tokenizer === undefined ? {} : { tokenizer: options.tokenizer }),
      ...(options.maxPayloadBytes === undefined
        ? {}
        : { maxPayloadBytes: options.maxPayloadBytes }),
      ...(options.project === undefined ? {} : { project: options.project }),
      ...(options.environment === undefined ? {} : { environment: options.environment }),
    };
    for await (const line of lines) {
      const parsed = parseCodexRepeatedInputLineDetailed(line, parserState, parseOptions);
      observations.push(...parsed.observations);
      gaps.push(...parsed.gaps);
    }
  } catch {
    gaps.push({
      reason: "unavailable",
      count: 1,
      message: "The Codex transcript could not be read.",
    });
    return { observations, gaps, parserState };
  }
  return { observations, gaps, parserState };
}

export const readCodexRepeatedInputRecords = readRepeatedInputRecords;

/** SHA-256 of the exact UTF-8 prefix used to validate append-only reads. */
export async function readTranscriptPrefixFingerprint(
  filePath: string,
  prefixLength: number,
): Promise<string | null> {
  if (!Number.isSafeInteger(prefixLength) || prefixLength < 0) return null;
  if (prefixLength === 0) return NodeCrypto.createHash("sha256").digest("hex");
  try {
    const hash = NodeCrypto.createHash("sha256");
    const stream = NodeFS.createReadStream(filePath, { start: 0, end: prefixLength - 1 });
    let bytes = 0;
    for await (const chunk of stream) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      bytes += buffer.byteLength;
      hash.update(buffer);
    }
    return bytes === prefixLength ? hash.digest("hex") : null;
  } catch {
    return null;
  }
}

/**
 * A small identity guard around the start and saved cursor. Inode and size
 * catch replacement and truncation; the guard catches in-place edits to either
 * boundary without hashing the existing transcript on each append.
 */
export async function readTranscriptCursorGuard(
  filePath: string,
  offset: number,
): Promise<string | null> {
  if (offset <= 0) return null;
  const size = Math.min(offset, 512);
  try {
    const file = await NodeFSP.open(filePath, "r");
    try {
      const first = Buffer.allocUnsafe(size);
      const last = Buffer.allocUnsafe(size);
      if ((await file.read(first, 0, size, 0)).bytesRead !== size) return null;
      if ((await file.read(last, 0, size, offset - size)).bytesRead !== size) return null;
      return NodeCrypto.createHash("sha256").update(first).update(last).digest("hex");
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

export interface TranscriptAppendCursor {
  readonly offset: number;
  readonly prefixFingerprint: string;
}

/** Checks both JSONL boundary and byte-prefix identity before an append read. */
export async function transcriptAppendIsSafe(
  filePath: string,
  cursor: TranscriptAppendCursor,
): Promise<boolean> {
  if (cursor.offset <= 0 || !(await transcriptCursorIsLineBoundary(filePath, cursor.offset))) {
    return cursor.offset === 0;
  }
  const fingerprint = await readTranscriptPrefixFingerprint(filePath, cursor.offset);
  return fingerprint !== null && fingerprint === cursor.prefixFingerprint;
}

/** Reads one already-local product export; raw chat text never leaves the server. */
async function readImportedChatRecords(
  filePath: string,
  provider: "aistudio" | "chatgpt",
): Promise<readonly UsageRecord[] | null> {
  try {
    const raw = await NodeFSP.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const stats = await NodeFSP.stat(filePath);
    if (provider === "chatgpt") {
      return parseChatGptExport(parsed, { importedAtMs: stats.mtimeMs });
    }
    const conversationId = NodeCrypto.createHash("sha256").update(raw).digest("hex");
    return parseAiStudioExport(parsed, { conversationId, importedAtMs: stats.mtimeMs });
  } catch {
    return null;
  }
}

interface OpenCodeMessageRow {
  readonly id: unknown;
  readonly session_id: unknown;
  readonly time_created: unknown;
  readonly data: unknown;
}

/** Reads usage-only assistant metadata without touching prompts or credentials. */
async function readOpenCodeDatabaseRecords(
  filePath: string,
): Promise<readonly UsageRecord[] | null> {
  let database: NodeSqlite.DatabaseSync | null = null;
  try {
    database = new NodeSqlite.DatabaseSync(filePath, { readOnly: true });
    const rows = database
      .prepare(
        "SELECT id, session_id, time_created, data FROM message WHERE json_extract(data, '$.role') = 'assistant'",
      )
      .all() as unknown as readonly OpenCodeMessageRow[];
    const records: UsageRecord[] = [];
    for (const row of rows) {
      if (
        typeof row.id !== "string" ||
        typeof row.session_id !== "string" ||
        typeof row.time_created !== "number" ||
        typeof row.data !== "string"
      ) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.data) as unknown;
      } catch {
        continue;
      }
      const record = parseOpenCodeMessageValue(parsed, {
        id: row.id,
        sessionId: row.session_id,
        timestampMs: row.time_created,
      });
      if (record !== null) records.push(record);
    }
    return records;
  } catch {
    return null;
  } finally {
    database?.close();
  }
}

async function readGeminiTranscriptRecords(
  filePath: string,
): Promise<readonly UsageRecord[] | null> {
  const state = initialGeminiScanState();
  const byMessage = new Map<string, UsageRecord>();
  const withoutIdentity: UsageRecord[] = [];
  const keep = (record: UsageRecord | null) => {
    if (record === null) return;
    if (record.dedupeKey === null) withoutIdentity.push(record);
    else byMessage.set(record.dedupeKey, record);
  };

  try {
    if (NodePath.basename(filePath) === "tokens_cache.json") {
      const parsed = JSON.parse(await NodeFSP.readFile(filePath, "utf8")) as unknown;
      const stats = await NodeFSP.stat(filePath);
      keep(
        parseAntigravityTokenCache(parsed, {
          timestampMs: stats.mtimeMs,
          sessionId: NodePath.basename(
            NodePath.dirname(NodePath.dirname(NodePath.dirname(filePath))),
          ),
        }),
      );
      return [...byMessage.values(), ...withoutIdentity];
    }

    if (filePath.endsWith(".json")) {
      const parsed = JSON.parse(await NodeFSP.readFile(filePath, "utf8")) as unknown;
      keep(parseGeminiValue(parsed, state));
      if (typeof parsed === "object" && parsed !== null) {
        const messages = (parsed as Record<string, unknown>)["messages"];
        if (Array.isArray(messages)) {
          for (const message of messages) keep(parseGeminiValue(message, state));
        }
      }
      return [...byMessage.values(), ...withoutIdentity];
    }

    const lines = NodeReadline.createInterface({
      input: NodeFS.createReadStream(filePath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (!mightCarryUsage(line, "gemini") && !line.includes('"sessionId"')) continue;
      // JSONL session files write metadata and messages as standalone records.
      // `$set` patch records repeat message arrays and must not be counted too.
      if (line.includes('"$set"')) continue;
      keep(parseGeminiLine(line, state));
    }
    return [...byMessage.values(), ...withoutIdentity];
  } catch {
    return null;
  }
}

/**
 * Set by the desktop app, from a value it persists, on its Windows server and
 * the WSL server it manages, so both can name one Windows directory alike
 * without merging separate machines that share a hostname and path.
 */
export const DESKTOP_HOST_SCOPE_ENV = "T3CODE_DESKTOP_HOST_SCOPE";

const MOUNT_FIELD_ESCAPE = /\\([0-7]{3})/g;
const WINDOWS_ROOT = /^(?:[A-Za-z]:|\\\\[^\\]+\\[^\\]+)\\?$/;

const unescapeMountField = (field: string) =>
  field.replace(MOUNT_FIELD_ESCAPE, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );

const normalizeWindowsPath = (path: string) =>
  (/^[a-z]:/.test(path) ? path[0]!.toUpperCase() + path.slice(1) : path).replace(/\\$/, "");

/**
 * The Windows directory behind the deepest mount holding `dir`, read from
 * `/proc/self/mountinfo` so a custom automount root resolves and an ext4
 * mount under `/mnt` never passes for a drive.
 */
function windowsMountFor(
  mountInfo: string,
  dir: string,
): { readonly mountPoint: string; readonly windowsRoot: string } | undefined {
  let deepest: { mountPoint: string; windowsRoot: string | undefined } | undefined;
  for (const line of mountInfo.split("\n")) {
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator === -1) continue;
    const mountPoint = unescapeMountField(fields[4] ?? "");
    const contains =
      mountPoint === "/" ||
      dir === mountPoint ||
      dir.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`);
    if (!contains || (deepest !== undefined && deepest.mountPoint.length > mountPoint.length)) {
      continue;
    }
    // WSL2 mounts drives over 9p with `aname=drvfs;path=C:\`; WSL1 as `drvfs`.
    const options = (fields[separator + 3] ?? "").split(/[,;]/);
    const source = options.includes("aname=drvfs")
      ? options.find((option) => option.startsWith("path="))?.slice("path=".length)
      : fields[separator + 1] === "drvfs"
        ? unescapeMountField(fields[separator + 2] ?? "")
        : undefined;
    const root = unescapeMountField(fields[3] ?? "/")
      .split("/")
      .filter(Boolean);
    deepest = {
      mountPoint,
      windowsRoot:
        source !== undefined && WINDOWS_ROOT.test(source)
          ? [normalizeWindowsPath(source), ...root].join("\\")
          : undefined,
    };
  }
  return deepest?.windowsRoot === undefined
    ? undefined
    : { mountPoint: deepest.mountPoint, windowsRoot: deepest.windowsRoot };
}

/**
 * drvfs keeps the casing a path was typed with, while Windows reports the
 * on-disk names. Read those names rather than folding case, which would join
 * distinct entries of a case-sensitive directory.
 */
async function onDiskNames(
  mountPoint: string,
  parts: readonly string[],
): Promise<string[] | undefined> {
  const names: string[] = [];
  let current = mountPoint;
  for (const part of parts) {
    let entries: string[];
    try {
      entries = await NodeFSP.readdir(current);
    } catch {
      return undefined;
    }
    const folded = part.toUpperCase();
    const [name, ...others] = entries.includes(part)
      ? [part]
      : entries.filter((entry) => entry.toUpperCase() === folded);
    if (name === undefined || others.length > 0) return undefined;
    names.push(name);
    current = NodePath.posix.join(current, name);
  }
  return names;
}

export function hashCacheDiscriminator(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

export function physicalSourceIdOf(scope: string, windowsPath: string): string {
  return NodeCrypto.createHash("sha256")
    .update(`${scope}\0${windowsPath}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Identifies a Windows directory the same way from the Windows server and from
 * a WSL server reading it through drvfs. Directories that are not Windows
 * backed, and servers the desktop app did not start, get none.
 */
export async function readPhysicalSourceId(
  dir: string,
  scope: string | undefined,
  platform: NodeJS.Platform,
  mountInfoPath = "/proc/self/mountinfo",
): Promise<string | undefined> {
  if (scope === undefined || scope.length === 0) return undefined;
  try {
    if (platform === "win32") {
      // The native realpath reports on-disk casing; the JS one keeps the input's.
      return physicalSourceIdOf(scope, normalizeWindowsPath(await NodeFSP.realpath(dir)));
    }
    if (platform !== "linux") return undefined;
    const mount = windowsMountFor(await NodeFSP.readFile(mountInfoPath, "utf8"), dir);
    if (mount === undefined) return undefined;
    const names = await onDiskNames(
      mount.mountPoint,
      dir.slice(mount.mountPoint.length).split("/").filter(Boolean),
    );
    return names === undefined
      ? undefined
      : physicalSourceIdOf(scope, [mount.windowsRoot, ...names].join("\\"));
  } catch {
    return undefined;
  }
}
