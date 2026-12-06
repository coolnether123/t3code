// @effect-diagnostics nodeBuiltinImport:off -- Filesystem I/O runs inside the Node scanner subprocess.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { WeeklyPlanReadings } from "@t3tools/contracts";
import { planOutlook, PLANS } from "@t3tools/shared/usagePlanOutlook";
import { decodeClaudeQuotaHistory } from "./claudeQuotaHistory.ts";
import { decodeQuotaHistory } from "./usageQuotaHistory.ts";
import * as DateTime from "effect/DateTime";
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

const weeklyReadings = new Map<string, WeeklyPlanReadings[number][]>();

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
    weeklyPlanReadings: async () =>
      (
        await Promise.all(
          PLANS.map(async (plan) => {
            const provider = plan.id === "gemini" ? "antigravity" : plan.id;
            const file = NodePath.join(
              NodePath.dirname(filename),
              "usage-" + provider + "-quota-history.json",
            );
            // A file locked mid-replace or half written keeps that plan's last reading and
            // must not blank the others. Only a missing file means there is no reading.
            const kept = weeklyReadings.get(plan.id) ?? [];
            const content = await NodeFSP.readFile(file, "utf8").catch(
              (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? "" : null),
            );
            if (content === null) return kept;
            if (!content) {
              weeklyReadings.delete(plan.id);
              return [];
            }
            let document: unknown;
            try {
              document = JSON.parse(content);
            } catch {
              return kept;
            }
            const samples =
              plan.id === "codex"
                ? decodeQuotaHistory(document).samples
                : decodeClaudeQuotaHistory(document).windows[
                    plan.weekly.slice(provider.length + 1)
                  ]?.samples.map(([observed, remainingPercent, reset]) => ({
                    observedAt: DateTime.formatIso(DateTime.makeUnsafe(observed)),
                    remainingPercent,
                    resetsAt: DateTime.formatIso(DateTime.makeUnsafe(reset)),
                  }));
            const reading = planOutlook(
              samples,
              Date.parse(samples?.at(-1)?.observedAt ?? ""),
              plan.id,
            );
            if (!("remaining" in reading)) return [];
            const current = [
              {
                plan: plan.id,
                remaining: reading.remaining,
                observed: reading.observed,
                reset: reading.reset,
                ...(reading.status === "runsOut" ? { runsOutAt: reading.runsOutAt } : {}),
                ...(reading.status === "leftover" ? { unused: reading.unused } : {}),
              },
            ];
            weeklyReadings.set(plan.id, current);
            return current;
          }),
        )
      ).flat(),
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
