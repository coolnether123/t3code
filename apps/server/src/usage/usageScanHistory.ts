import type {
  ServerSettings,
  UsageProviderKind,
  UsageSource,
  UsageSummaryInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { BUILT_IN_USAGE_DRIVERS } from "../provider/builtInDrivers.ts";
import { UsageHistoryIndex, type IndexAppend, type IndexInput } from "./usageHistoryIndex.ts";
import {
  makeUsageOwnership,
  UsageAggregator,
  resolveModelAliases,
  type UsageOwnership,
} from "./usageAggregation.ts";
import {
  applyCodexServiceTier,
  type parseCodexTierJournal,
  type parseCodexFastWindows,
} from "./codexServiceTier.ts";
import { createOverrideRateTable, type RateTable } from "./usagePricing.ts";
import { QuotaCostAccumulator } from "./usageQuotaHistory.ts";
import type { CachedFileMeta } from "./usageScanCache.ts";
import type { UsageRecord } from "./usageTranscripts.ts";
import type { UsageScanStore } from "./usageScanStore.ts";

export interface HistoryFile {
  path: string;
  source: UsageSource["fingerprint"];
  records?: readonly UsageRecord[];
}
interface Prices {
  sinceDay: string;
  untilDay: string;
  timeZone: string;
  rates: RateTable;
  priceOverrides: ServerSettings["usagePriceOverrides"];
  modelAliases: ServerSettings["usageModelAliases"];
  tiers: ReturnType<typeof parseCodexTierJournal>;
  fastWindows: ReturnType<typeof parseCodexFastWindows>;
  ownership: UsageOwnership;
}

const providerRateModels = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
    usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
  ),
);

function summarize(
  snapshot: Prices & { files: UsageHistoryIndex["snapshot"] },
  input: UsageSummaryInput,
  providers: readonly UsageProviderKind[],
) {
  const ownership = makeUsageOwnership(snapshot.ownership);
  const aggregator = new UsageAggregator({
    ownership,
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution ?? "day",
    ...(input.resolution === "hour"
      ? { sinceTimeMs: Date.parse(input.sinceTime!), untilTimeMs: Date.parse(input.untilTime!) }
      : {}),
    ...(input.groupBy === undefined ? {} : { groupBy: input.groupBy }),
    ...(input.providers === undefined ? {} : { providers: input.providers }),
    ...(input.runIds === undefined ? {} : { runIds: input.runIds }),
    ...(input.sessionIds === undefined ? {} : { sessionIds: input.sessionIds }),
    ...(input.turnIds === undefined ? {} : { turnIds: input.turnIds }),
    ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    rates: snapshot.rates,
    modelAliases: resolveModelAliases(snapshot.modelAliases),
    rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
    priceOverrides: createOverrideRateTable(snapshot.priceOverrides),
  });
  const window = aggregator.window();
  const aliases = resolveModelAliases(snapshot.modelAliases);
  const overrides = createOverrideRateTable(snapshot.priceOverrides);
  const bySource = new Map<
    string,
    {
      files: number;
      sessions: Set<string>;
      quota: QuotaCostAccumulator;
    }
  >();
  const keyOf = (source: UsageSource["fingerprint"]) =>
    `${source.provider}\0${source.resolvedHomePath}`;
  const intervalProvider = input.quotaProvider ?? "codex";

  for (const { index, source } of snapshot.files) {
    if (index.latestMs < window.sinceTimeMs || !providers.includes(source.provider)) continue;
    const key = keyOf(source);
    let rollup = bySource.get(key);
    if (rollup === undefined) {
      rollup = {
        files: 0,
        sessions: new Set(),
        quota: new QuotaCostAccumulator(
          source.provider === intervalProvider &&
            ownership({ provider: source.provider, sourcePath: source.resolvedHomePath })
              .account === snapshot.ownership.localAccount
            ? (input.quotaIntervals ?? [])
            : [],
          snapshot.rates,
          overrides,
          intervalProvider,
          aliases,
        ),
      };
      bySource.set(key, rollup);
    }
    let contributed = false;
    for (const group of index.groups) {
      if (aggregator.addGroup(group)) {
        contributed = true;
        if (group.sessionId.length > 0) rollup.sessions.add(group.sessionId);
        if (
          input.quotaIntervals !== undefined &&
          ownership(group).account === snapshot.ownership.localAccount
        )
          rollup.quota.addGroup(group, window.sinceTimeMs, window.untilTimeMs);
      }
    }
    for (const priced of index.shared) {
      if (aggregator.addPriced(priced)) {
        contributed = true;
        if (priced.record.sessionId.length > 0) rollup.sessions.add(priced.record.sessionId);
        if (
          input.quotaIntervals !== undefined &&
          ownership(priced.record).account === snapshot.ownership.localAccount
        )
          rollup.quota.addPriced(priced);
      }
    }
    if (contributed) rollup.files += 1;
  }
  return {
    buckets: aggregator.finish().buckets,
    bySource: new Map(
      [...bySource].map(([key, value]) => [
        key,
        { files: value.files, sessions: value.sessions.size, quota: value.quota.rows },
      ]),
    ),
  };
}

export function makeScanHistory(
  store: UsageScanStore,
  appends: WeakMap<CachedFileMeta, IndexAppend>,
) {
  const index = new UsageHistoryIndex();
  const snapshots = new Map<number, Prices & { files: UsageHistoryIndex["snapshot"] }>();
  return {
    async update(
      id: number,
      files: readonly HistoryFile[],
      revision: string,
      prices: Prices,
      providers?: readonly UsageProviderKind[],
    ) {
      const inputs: IndexInput[] = [];
      for (const file of files) {
        const meta = store.meta(file.path);
        if (file.records !== undefined) {
          const records = file.records;
          inputs.push({
            ...file,
            revision: records,
            load: () => records.map((record) => ({ ...record, nativeSessionId: record.sessionId })),
          });
        } else if (meta !== undefined) {
          const append = appends.get(meta);
          inputs.push({
            ...file,
            revision: meta,
            ...(append ? { append } : {}),
            load: () => store.load(file.path)?.records ?? [],
          });
        }
      }
      const aggregator = new UsageAggregator({
        ...prices,
        ownership: makeUsageOwnership(prices.ownership),
        modelAliases: resolveModelAliases(prices.modelAliases),
        priceOverrides: createOverrideRateTable(prices.priceOverrides),
        rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
      });
      await Effect.runPromise(
        index.update(
          inputs,
          revision,
          (record) =>
            aggregator.price(applyCodexServiceTier(record, prices.tiers, prices.fastWindows)),
          providers,
        ),
      );
      snapshots.set(id, { ...prices, files: index.snapshot });
      for (const previous of snapshots.keys()) if (previous < id - 1) snapshots.delete(previous);
    },
    query(id: number, input: UsageSummaryInput, providers: readonly UsageProviderKind[]) {
      const snapshot = snapshots.get(id);
      return snapshot && summarize(snapshot, input, providers);
    },
  };
}
