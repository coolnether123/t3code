import * as Effect from "effect/Effect";
import type { UsageSource, UsageProviderKind } from "@t3tools/contracts";
import {
  buildTranscriptUsageIndex,
  DedupeKeyRegistry,
  type PricedRecord,
  type TranscriptUsageIndex,
} from "./usageRecordIndex.ts";
import type { UsageRecord } from "./usageTranscripts.ts";

const yieldToIo = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

interface IndexedFile {
  readonly source: UsageSource["fingerprint"];
  readonly revision: object;
  readonly priceRevision: string;
  readonly index: Omit<TranscriptUsageIndex, "keyHashes">;
}

export interface IndexAppend {
  readonly previousRevision: object;
  readonly records: readonly UsageRecord[];
}

export interface IndexInput {
  readonly source: UsageSource["fingerprint"];
  readonly path: string;
  readonly revision: object;
  readonly append?: IndexAppend;
  readonly load: () => readonly UsageRecord[];
}

/** A single writer reuses unchanged aggregates. Readers hold the previous snapshot during a pass. */
export class UsageHistoryIndex {
  #files = new Map<string, IndexedFile>();
  #keys = new DedupeKeyRegistry();
  #snapshot: readonly IndexedFile[] = [];

  get snapshot(): readonly IndexedFile[] {
    return this.#snapshot;
  }

  readonly update = Effect.fn("UsageHistoryIndex.update")(
    { self: this },
    function* (
      inputs: readonly IndexInput[],
      priceRevision: string,
      price: (record: UsageRecord) => PricedRecord,
      providers?: readonly UsageProviderKind[],
    ) {
      // Include the provider to keep differently parsed sources apart. Preserve
      // inventory order so copies retain the primary source's attribution.
      const byKey = new Map(
        inputs.map((input) => [`${input.source.provider}\0${input.path}`, input]),
      );
      for (const [key, file] of this.#files) {
        if (
          byKey.has(key) ||
          (providers !== undefined && !providers.includes(file.source.provider))
        )
          continue;
        this.#files.delete(key);
        this.#keys.remove(key);
      }

      const stale = new Set<string>();
      const build = (key: string, input: IndexInput, records: readonly UsageRecord[]) =>
        buildTranscriptUsageIndex(
          records,
          (record) => price({ ...record, sourcePath: input.source.resolvedHomePath }),
          (hash) => this.#keys.isShared(hash, key),
        );
      const save = (key: string, input: IndexInput, index: IndexedFile["index"]) => {
        this.#files.set(key, {
          source: input.source,
          revision: input.revision,
          priceRevision,
          index,
        });
      };
      const rebuild = (key: string, input: IndexInput) => {
        const { keyHashes, ...index } = build(key, input, input.load());
        for (const other of this.#keys.register(key, keyHashes)) stale.add(other);
        save(key, input, index);
      };

      for (const [key, input] of byKey) {
        const previous = this.#files.get(key);
        if (
          previous !== undefined &&
          previous.priceRevision === priceRevision &&
          previous.source.resolvedHomePath === input.source.resolvedHomePath &&
          previous.source.machine === input.source.machine &&
          !stale.has(key)
        ) {
          if (previous.revision === input.revision) continue;
          if (input.append?.previousRevision === previous.revision) {
            const { keyHashes, ...delta } = build(key, input, input.append.records);
            // A collision with a previous record needs both records in the exact dedupe path.
            if (!keyHashes.some((hash) => this.#keys.has(key, hash))) {
              for (const other of this.#keys.append(key, keyHashes)) stale.add(other);
              save(key, input, {
                groups: [...previous.index.groups, ...delta.groups],
                shared: [...previous.index.shared, ...delta.shared],
                recordCount: previous.index.recordCount + delta.recordCount,
                latestMs: Math.max(previous.index.latestMs, delta.latestMs),
              });
              yield* yieldToIo;
              continue;
            }
          }
        }
        rebuild(key, input);
        stale.delete(key);
        yield* yieldToIo;
      }
      for (const key of stale) {
        const input = byKey.get(key);
        if (input === undefined) continue;
        rebuild(key, input);
        yield* yieldToIo;
      }
      this.#snapshot = [
        ...[...byKey.keys()].flatMap((key) => {
          const file = this.#files.get(key);
          return file === undefined ? [] : [file];
        }),
        ...(providers === undefined
          ? []
          : [...this.#files.values()].filter((file) => !providers.includes(file.source.provider))),
      ];
    },
  );
}
