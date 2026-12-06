import * as Effect from "effect/Effect";
import { readAntigravityDatabase } from "../provider/Drivers/antigravityUsageReader.ts";
import type { makeScanHistory } from "./usageScanHistory.ts";
import type { IndexAppend } from "./usageHistoryIndex.ts";
import type { CachedFileMeta, CachedFile, ScanCoverage } from "./usageScanCache.ts";
import { UsageScanStore } from "./usageScanStore.ts";
import {
  listTranscriptFilesBounded,
  readTranscriptRecords,
  readTranscriptPrefixFingerprint,
} from "./usageTranscriptReader.ts";

function operations(filename: string) {
  const store = UsageScanStore.open(filename);
  const appends = new WeakMap<CachedFileMeta, IndexAppend>();
  let history: ReturnType<typeof makeScanHistory> | undefined;
  return {
    updateHistory: async (...args: Parameters<ReturnType<typeof makeScanHistory>["update"]>) => {
      history ??= (await import("./usageScanHistory.ts")).makeScanHistory(store, appends);
      await history.update(...args);
    },
    queryHistory: (...args: Parameters<ReturnType<typeof makeScanHistory>["query"]>) =>
      history?.query(...args),
    warm: () => true,
    readAntigravityDatabase: (...args: Parameters<typeof readAntigravityDatabase>) =>
      Effect.runPromise(readAntigravityDatabase(...args)),
    initialize: () => ({
      persistent: store.persistent,
      openError: store.openError == null ? undefined : String(store.openError),
      index: store.index(),
      coverage: store.coverageValues(),
    }),
    load: (path: string) => store.load(path),
    setMany: (
      entries: readonly (readonly [string, CachedFile])[],
      replaceRecords: boolean,
      append: boolean,
    ) => {
      const previous = entries.map(([path]) => store.meta(path));
      store.setMany(entries, { replaceRecords });
      if (append)
        entries.forEach(([path, entry], i) => {
          const before = previous[i];
          const after = store.meta(path);
          if (before && after && entry.records.length > before.recordCount)
            appends.set(after, {
              previousRevision: before,
              records: entry.records.slice(before.recordCount),
            });
        });
      return entries.map(([path]) => store.meta(path)!);
    },
    delete: (path: string) => store.delete(path),
    setCoverage: (value: ScanCoverage) => store.setCoverage(value),
    readFlag: (key: string) => store.readFlag(key),
    writeFlag: (key: string, value: string) => store.writeFlag(key, value),
    prune: (cutoff: number) => {
      const expired = [...store.index()].filter(([, meta]) => meta.latestMs < cutoff);
      store.prune(cutoff);
      return expired.map(([path]) => path);
    },
    release: () => store.release(),
    listTranscriptFilesBounded: (
      root: string,
      since: number,
      provider: Parameters<typeof listTranscriptFilesBounded>[2],
      duration: number,
    ) => listTranscriptFilesBounded(root, since, provider, duration),
    readTranscriptRecords,
    readTranscriptPrefixFingerprint,
  };
}

export type ScanOperations = ReturnType<typeof operations>;
export interface ScanRequest {
  id: number;
  method: keyof ScanOperations;
  args: unknown[];
}
export type ScanResponse = { id: number; value: unknown } | { id: number; error: string };

export function runUsageScanWorker(filename: string) {
  if (!process.send) throw new Error("The usage scanner requires an IPC channel.");
  const handlers = operations(filename);
  process.on("message", async ({ id, method, args }: ScanRequest) => {
    let response: ScanResponse;
    try {
      response = { id, value: await Reflect.apply(handlers[method], undefined, args) };
    } catch (cause) {
      response = { id, error: String(cause) };
    }
    if (process.connected) process.send!(response);
  });
  process.once("disconnect", () => process.exit());
}
