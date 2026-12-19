// UsageService owns rate fetching; pricing here stays pure.
import type {
  UsageCategoryCost,
  UsageCostSource,
  UsageModelPriceOverride,
  UsageTokenTotals,
} from "@t3tools/contracts";

/**
 * The subset of a LiteLLM entry we price against. All values are USD per token.
 *
 * Context-length and service tiers use each request's metadata. Missing service
 * tier metadata retains the standard estimate and is identified in the UI.
 */
export interface ModelRate {
  readonly inputCostPerToken: number;
  readonly outputCostPerToken: number;
  readonly cacheReadCostPerToken: number | null;
  readonly cacheCreationCostPerToken: number | null;
  readonly cacheCreation1hCostPerToken?: number | null;
  readonly above200kTokens?: ModelRate;
  readonly above272kTokens?: ModelRate;
  readonly priority?: ModelRate;
  readonly fast?: ModelRate;
  readonly ultrafast?: ModelRate;
  readonly flex?: ModelRate;
}

export type RateTable = ReadonlyMap<string, ModelRate>;

/** Custom prices use the exact model key supplied by the user. */
export function createOverrideRateTable(
  overrides: Readonly<Record<string, UsageModelPriceOverride>>,
): RateTable {
  return new Map(
    Object.entries(overrides).map(([model, prices]) => [
      model.trim(),
      {
        inputCostPerToken: prices.inputCostPerMillionTokens / 1_000_000,
        outputCostPerToken: prices.outputCostPerMillionTokens / 1_000_000,
        cacheReadCostPerToken:
          (prices.cacheReadCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
        cacheCreationCostPerToken:
          (prices.cacheWriteCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
      },
    ]),
  );
}

/** Raw shape of one LiteLLM entry, narrowed to the fields we read. */
interface LiteLlmEntry {
  readonly [key: string]: unknown;
  readonly input_cost_per_token?: unknown;
  readonly output_cost_per_token?: unknown;
  readonly cache_read_input_token_cost?: unknown;
  readonly cache_creation_input_token_cost?: unknown;
  readonly input_cost_per_token_cache_hit?: unknown;
  readonly input_cost_per_token_above_200k_tokens?: unknown;
  readonly output_cost_per_token_above_200k_tokens?: unknown;
  readonly cache_read_input_token_cost_above_200k_tokens?: unknown;
  readonly cache_creation_input_token_cost_above_200k_tokens?: unknown;
  readonly input_cost_per_token_above_272k_tokens?: unknown;
  readonly output_cost_per_token_above_272k_tokens?: unknown;
  readonly cache_read_input_token_cost_above_272k_tokens?: unknown;
  readonly cache_creation_input_token_cost_above_272k_tokens?: unknown;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

// LiteLLM prefixes for the model makers' own APIs; their price beats a cloud's or reseller's for a bare name.
const FIRST_PARTY_PROVIDERS = new Set([
  "anthropic",
  "deepseek",
  "gemini",
  "meta",
  "minimax",
  "mistral",
  "moonshot",
  "openai",
  "xai",
  "zai",
]);

/** Drops models missing input or output rates to avoid understating cost. */
export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  const aliasTargets = new Map<string, string>();
  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const key = normalizeModelName(name);
    if (key.length === 0) continue;
    const input = finiteNumber(entry.input_cost_per_token);
    const output = finiteNumber(entry.output_cost_per_token);
    if (input === null || output === null) {
      const target = entry["alias_of"];
      if (typeof target === "string") {
        const normalizedTarget = normalizeModelName(target);
        if (normalizedTarget.length > 0) aliasTargets.set(key, normalizedTarget);
      }
      continue;
    }

    const aboveInput = finiteNumber(entry.input_cost_per_token_above_272k_tokens);
    const aboveOutput = finiteNumber(entry.output_cost_per_token_above_272k_tokens);
    const above200Input = finiteNumber(entry.input_cost_per_token_above_200k_tokens);
    const above200Output = finiteNumber(entry.output_cost_per_token_above_200k_tokens);
    const rate: ModelRate = {
      inputCostPerToken: input,
      outputCostPerToken: output,
      cacheReadCostPerToken:
        finiteNumber(entry.cache_read_input_token_cost) ??
        finiteNumber(entry.input_cost_per_token_cache_hit),
      cacheCreationCostPerToken: finiteNumber(entry.cache_creation_input_token_cost),
      cacheCreation1hCostPerToken: finiteNumber(entry.cache_creation_input_token_cost_above_1hr),
      ...(above200Input !== null && above200Output !== null
        ? {
            above200kTokens: {
              inputCostPerToken: above200Input,
              outputCostPerToken: above200Output,
              cacheReadCostPerToken: finiteNumber(
                entry.cache_read_input_token_cost_above_200k_tokens,
              ),
              cacheCreationCostPerToken: finiteNumber(
                entry.cache_creation_input_token_cost_above_200k_tokens,
              ),
              cacheCreation1hCostPerToken: finiteNumber(
                entry.cache_creation_input_token_cost_above_1hr_above_200k_tokens,
              ),
            },
          }
        : {}),
      ...(aboveInput !== null && aboveOutput !== null
        ? {
            above272kTokens: {
              inputCostPerToken: aboveInput,
              outputCostPerToken: aboveOutput,
              cacheReadCostPerToken: finiteNumber(
                entry.cache_read_input_token_cost_above_272k_tokens,
              ),
              cacheCreationCostPerToken: finiteNumber(
                entry.cache_creation_input_token_cost_above_272k_tokens,
              ),
              cacheCreation1hCostPerToken: finiteNumber(
                entry.cache_creation_input_token_cost_above_1hr_above_272k_tokens,
              ),
            },
          }
        : {}),
    };
    const tiers: { priority?: ModelRate; flex?: ModelRate } = {};
    for (const tier of ["priority", "flex"] as const) {
      const tierInput = finiteNumber(entry[`input_cost_per_token_${tier}`]);
      const tierOutput = finiteNumber(entry[`output_cost_per_token_${tier}`]);
      if (tierInput === null || tierOutput === null) continue;
      const contexts: { above200kTokens?: ModelRate; above272kTokens?: ModelRate } = {};
      for (const limit of [200, 272] as const) {
        const suffix = `_above_${limit}k_tokens_${tier}`;
        const longInput = finiteNumber(entry[`input_cost_per_token${suffix}`]);
        const longOutput = finiteNumber(entry[`output_cost_per_token${suffix}`]);
        const standardLong = limit === 272 ? rate.above272kTokens : rate.above200kTokens;
        if (longInput !== null && longOutput !== null) {
          contexts[`above${limit}kTokens`] = {
            inputCostPerToken: longInput,
            outputCostPerToken: longOutput,
            cacheReadCostPerToken: finiteNumber(entry[`cache_read_input_token_cost${suffix}`]),
            cacheCreationCostPerToken: finiteNumber(
              entry[`cache_creation_input_token_cost${suffix}`],
            ),
            cacheCreation1hCostPerToken: finiteNumber(
              entry[`cache_creation_input_token_cost_above_1hr${suffix}`],
            ),
          };
        } else if (
          standardLong &&
          tier === "priority" &&
          /^(?:openai\/)?gpt-5\.6-(?:sol|terra|luna)$/.test(key)
        ) {
          // OpenAI Fast mode pricing, verified 2026-08-30: 2x at both context lengths.
          // https://developers.openai.com/api/docs/pricing
          contexts[`above${limit}kTokens`] = {
            inputCostPerToken: standardLong.inputCostPerToken * 2,
            outputCostPerToken: standardLong.outputCostPerToken * 2,
            cacheReadCostPerToken:
              standardLong.cacheReadCostPerToken === null
                ? null
                : standardLong.cacheReadCostPerToken * 2,
            cacheCreationCostPerToken:
              standardLong.cacheCreationCostPerToken === null
                ? null
                : standardLong.cacheCreationCostPerToken * 2,
            cacheCreation1hCostPerToken:
              standardLong.cacheCreation1hCostPerToken == null
                ? null
                : standardLong.cacheCreation1hCostPerToken * 2,
          };
        }
      }
      tiers[tier] = {
        inputCostPerToken: tierInput,
        outputCostPerToken: tierOutput,
        cacheReadCostPerToken:
          finiteNumber(entry[`cache_read_input_token_cost_${tier}`]) ??
          (rate.cacheReadCostPerToken !== null && rate.inputCostPerToken > 0
            ? (rate.cacheReadCostPerToken / rate.inputCostPerToken) * tierInput
            : null),
        cacheCreationCostPerToken:
          finiteNumber(entry[`cache_creation_input_token_cost_${tier}`]) ??
          (rate.cacheCreationCostPerToken !== null && rate.inputCostPerToken > 0
            ? (rate.cacheCreationCostPerToken / rate.inputCostPerToken) * tierInput
            : null),
        cacheCreation1hCostPerToken:
          finiteNumber(entry[`cache_creation_input_token_cost_above_1hr_${tier}`]) ??
          (rate.cacheCreation1hCostPerToken != null && rate.inputCostPerToken > 0
            ? (rate.cacheCreation1hCostPerToken / rate.inputCostPerToken) * tierInput
            : null),
        ...contexts,
      };
    }
    const fastMultiple =
      typeof entry.provider_specific_entry === "object" && entry.provider_specific_entry !== null
        ? finiteNumber((entry.provider_specific_entry as Record<string, unknown>).fast)
        : null;
    const scaled = (multiple: number): ModelRate => ({
      inputCostPerToken: rate.inputCostPerToken * multiple,
      outputCostPerToken: rate.outputCostPerToken * multiple,
      cacheReadCostPerToken:
        rate.cacheReadCostPerToken === null ? null : rate.cacheReadCostPerToken * multiple,
      cacheCreationCostPerToken:
        rate.cacheCreationCostPerToken === null ? null : rate.cacheCreationCostPerToken * multiple,
      cacheCreation1hCostPerToken:
        rate.cacheCreation1hCostPerToken == null
          ? null
          : rate.cacheCreation1hCostPerToken * multiple,
    });
    const ultraInput = finiteNumber(entry.input_cost_per_token_ultrafast);
    const ultraOutput = finiteNumber(entry.output_cost_per_token_ultrafast);
    table.set(key, {
      ...rate,
      ...tiers,
      ...(fastMultiple !== null && fastMultiple > 0 ? { fast: scaled(fastMultiple) } : {}),
      ...(ultraInput !== null && ultraOutput !== null
        ? {
            ultrafast: {
              inputCostPerToken: ultraInput,
              outputCostPerToken: ultraOutput,
              cacheReadCostPerToken:
                finiteNumber(entry.cache_read_input_token_cost_ultrafast) ??
                (rate.inputCostPerToken > 0
                  ? ((rate.cacheReadCostPerToken ?? rate.inputCostPerToken) /
                      rate.inputCostPerToken) *
                    ultraInput
                  : ultraInput),
              cacheCreationCostPerToken:
                finiteNumber(entry.cache_creation_input_token_cost_ultrafast) ?? ultraInput,
              cacheCreation1hCostPerToken:
                finiteNumber(entry.cache_creation_input_token_cost_above_1hr_ultrafast) ??
                (rate.cacheCreation1hCostPerToken != null && input > 0
                  ? (rate.cacheCreation1hCostPerToken / input) * ultraInput
                  : null),
            },
          }
        : {}),
    });
  }
  addBareNames(table);

  // Aliases come after priced entries so they cannot void or replace a bare name a priced entry already supplies.
  const aliases = new Map<string, ModelRate>();
  for (const [key, target] of aliasTargets) {
    if (table.has(key)) continue;
    let next: string | undefined = target;
    // Bounded so a cyclic alias_of chain cannot loop forever.
    for (let hops = 0; next !== undefined && hops <= aliasTargets.size; hops++) {
      const rate = table.get(next);
      if (rate !== undefined) {
        aliases.set(key, rate);
        break;
      }
      next = aliasTargets.get(next);
    }
  }
  for (const [key, rate] of aliases) table.set(key, rate);
  addBareNames(table);

  return table;
}

function addBareNames(table: Map<string, ModelRate>) {
  const aliasCandidates = new Map<string, { rate: ModelRate | null; firstParty: boolean }>();
  for (const [key, rate] of table) {
    const bare = key.slice(key.lastIndexOf("/") + 1);
    const alias = bare.startsWith("anthropic.") ? bare.slice("anthropic.".length) : bare;
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    const firstParty = FIRST_PARTY_PROVIDERS.has(key.slice(0, key.indexOf("/")));
    const held = aliasCandidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, { rate, firstParty });
    } else if (held.rate !== null && firstParty === held.firstParty) {
      aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty });
    }
  }
  for (const [alias, { rate }] of aliasCandidates) {
    if (rate !== null) table.set(alias, rate);
  }
}

// Resellers may omit tiers; conflicting prices still make a bare model name ambiguous.
function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
  if (
    a.inputCostPerToken !== b.inputCostPerToken ||
    a.outputCostPerToken !== b.outputCostPerToken ||
    a.cacheReadCostPerToken !== b.cacheReadCostPerToken ||
    a.cacheCreationCostPerToken !== b.cacheCreationCostPerToken ||
    (a.cacheCreation1hCostPerToken ?? a.cacheCreationCostPerToken) !==
      (b.cacheCreation1hCostPerToken ?? b.cacheCreationCostPerToken)
  ) {
    return null;
  }
  const merged = { ...a };
  for (const tier of [
    "above200kTokens",
    "above272kTokens",
    "priority",
    "fast",
    "ultrafast",
    "flex",
  ] as const) {
    const left = a[tier];
    const right = b[tier];
    if (left === undefined) {
      if (right !== undefined) merged[tier] = right;
    } else if (right !== undefined) {
      const rate = mergeAliasRate(left, right);
      if (rate === null) return null;
      merged[tier] = rate;
    }
  }
  return merged;
}

/**
 * Canonicalises a model name for lookup.
 *
 * Retains the provider namespace: resellers can charge different rates for the
 * same underlying model. Only casing and surrounding whitespace are normalized.
 */
export function normalizeModelName(model: string): string {
  return model.trim().toLowerCase();
}

/**
 * Models we never price, regardless of the table.
 *
 * `<synthetic>` marks locally generated messages that were never billed. Bare
 * family names ("opus", "sonnet") are genuinely ambiguous across generations,
 * so we report them as unpriced instead of guessing a generation.
 */
const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

/**
 * First-party preview IDs whose token rates matched the stable family they
 * became. This is intentionally narrow: models without a documented paid
 * equivalent remain unpriced instead of borrowing a vaguely similar rate.
 */
const MODEL_RATE_ALIASES = new Map([
  ["gemini-2.0-flash-exp", "gemini-2.0-flash"],
  ["gemini-2.0-flash-thinking-exp-01-21", "gemini-2.0-flash"],
  ["gemini-2.5-flash-preview-04-17", "gemini-2.5-flash"],
  ["gemini-2.5-flash-preview-05-20", "gemini-2.5-flash"],
  ["gemini-2.5-pro-exp-03-25", "gemini-2.5-pro"],
  ["gemini-2.5-pro-preview-03-25", "gemini-2.5-pro"],
  ["gemini-2.5-pro-preview-05-06", "gemini-2.5-pro"],
  ["gemini-2.5-pro-preview-06-05", "gemini-2.5-pro"],
]);

export function isUnlistedModel(table: RateTable, model: string): boolean {
  const key = normalizeModelName(model).split("[", 1)[0]!;
  return key.length > 0 && !UNPRICEABLE_MODELS.has(key) && lookupRate(table, model) === null;
}

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  const normalized = normalizeModelName(model).split("[", 1)[0]!;
  if (normalized.length === 0 || UNPRICEABLE_MODELS.has(normalized)) return null;
  const exact = table.get(normalized);
  if (exact !== undefined) return exact;
  const alias = MODEL_RATE_ALIASES.get(normalized);
  if (alias !== undefined) {
    return table.get(alias) ?? table.get(`gemini/${alias}`) ?? null;
  }
  // First-party transcript spellings may differ from the catalogue's namespace.
  // Never strip arbitrary reseller or local-router prefixes.
  if (/^(openai\/gpt-|anthropic\/claude-)/.test(normalized)) {
    return table.get(normalized.slice(normalized.indexOf("/") + 1)) ?? null;
  }
  if (normalized.startsWith("google/gemini-")) {
    const name = normalized.slice("google/".length);
    return table.get(`gemini/${name}`) ?? table.get(name) ?? null;
  }
  if (normalized.startsWith("gemini-")) return table.get(`gemini/${normalized}`) ?? null;
  return null;
}

export interface PricedUsage {
  readonly costUsd: number;
  readonly costSource: UsageCostSource;
}

function cacheWriteCost(rate: ModelRate, tokens: number, oneHourTokens: number): number {
  const oneHour = Math.min(tokens, Math.max(0, oneHourTokens));
  const standard = rate.cacheCreationCostPerToken ?? rate.inputCostPerToken;
  return (tokens - oneHour) * standard + oneHour * (rate.cacheCreation1hCostPerToken ?? standard);
}

function rateForTotals(
  base: ModelRate,
  totals: UsageTokenTotals,
  serviceTier?: string,
  modelCalls = 1,
): ModelRate | null {
  if (serviceTier === "ultrafast") return base.ultrafast ?? null;
  if (serviceTier === "fast" && base.fast !== undefined) return base.fast;
  const tier = serviceTier === "fast" ? "priority" : serviceTier;
  const rate =
    tier === undefined || tier === "default"
      ? base
      : tier === "priority"
        ? base.priority
        : tier === "flex"
          ? base.flex
          : undefined;
  if (rate === undefined) return null;
  const inputTokens =
    (totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens) /
    Math.max(1, modelCalls);
  if (inputTokens > 272_000 && (base.above272kTokens || rate.above272kTokens)) {
    return rate.above272kTokens ?? null;
  }
  if (inputTokens > 200_000 && (base.above200kTokens || rate.above200kTokens)) {
    return rate.above200kTokens ?? null;
  }
  return rate;
}

/**
 * Prices a bucket's tokens.
 *
 * `reasoningTokens` is intentionally not charged separately: it is already
 * counted inside `outputTokens`.
 */
export function priceUsage(
  table: RateTable,
  model: string,
  totals: UsageTokenTotals,
  reportedCostUsd: number | null,
  serviceTier?: string,
  overrides?: RateTable,
  cacheCreation1hTokens = 0,
  modelCalls = 1,
): PricedUsage {
  if (reportedCostUsd !== null && finiteNumber(reportedCostUsd) !== null) {
    return { costUsd: reportedCostUsd, costSource: "providerReported" };
  }

  const baseRate = lookupRate(overrides ?? table, model) ?? lookupRate(table, model);
  if (baseRate === null) return { costUsd: 0, costSource: "unpriced" };
  const rate = rateForTotals(baseRate, totals, serviceTier, modelCalls);
  if (rate === null) return { costUsd: 0, costSource: "unpriced" };
  if (
    (totals.cachedInputTokens > 0 && rate.cacheReadCostPerToken === null) ||
    (totals.cacheCreationTokens > 0 && rate.cacheCreationCostPerToken === null)
  )
    return { costUsd: 0, costSource: "unpriced" };

  const costUsd =
    totals.uncachedInputTokens * rate.inputCostPerToken +
    totals.cachedInputTokens * (rate.cacheReadCostPerToken ?? 0) +
    cacheWriteCost(rate, totals.cacheCreationTokens, cacheCreation1hTokens) +
    totals.outputTokens * rate.outputCostPerToken;

  return { costUsd, costSource: "modelPriced" };
}

/**
 * What the cached input would have cost at full input rates, minus what it
 * actually cost. Drives the "cache savings" figure.
 */
export function cacheSavingsUsd(
  table: RateTable,
  model: string,
  totals: UsageTokenTotals,
  serviceTier?: string,
  overrides?: RateTable,
): number {
  const baseRate = lookupRate(overrides ?? table, model) ?? lookupRate(table, model);
  if (baseRate === null) return 0;
  const rate = rateForTotals(baseRate, totals, serviceTier);
  if (rate === null || rate.cacheReadCostPerToken === null) return 0;
  return totals.cachedInputTokens * (rate.inputCostPerToken - rate.cacheReadCostPerToken);
}

/** Allocates reported costs proportionally without changing the provider's total. */
export function priceUsageRecord(
  table: RateTable,
  record: import("./usageTranscripts.ts").UsageRecord,
  overrides?: RateTable,
) {
  const override = overrides?.get(record.model.trim());
  const model = override === undefined ? (record.rateModel ?? record.model) : record.model;
  const speedTier = record.speed === "standard" ? undefined : record.speed;
  const base = override ?? lookupRate(table, model);
  const tier =
    override !== undefined
      ? undefined
      : (record.serviceTier ??
        (speedTier === "fast" && base?.priority === undefined && base?.fast === undefined
          ? undefined
          : speedTier === "ultrafast" && base?.ultrafast === undefined
            ? undefined
            : speedTier));
  const priced =
    override === undefined
      ? priceUsage(
          table,
          model,
          record.totals,
          record.reportedCostUsd,
          tier,
          undefined,
          record.cacheCreation1hTokens,
          record.modelCalls,
        )
      : priceUsage(new Map([[normalizeModelName(model), override]]), model, record.totals, null);
  const rate = base === null ? null : rateForTotals(base, record.totals, tier, record.modelCalls);
  const cacheSavingsUsd =
    rate === null || rate.cacheReadCostPerToken === null
      ? 0
      : record.totals.cachedInputTokens * (rate.inputCostPerToken - rate.cacheReadCostPerToken);
  const unsplit = { ...priced, cacheSavingsUsd, categoryCostUsd: null, speedPremiumUsd: 0 };
  if (rate === null || priced.costSource === "unpriced") return unsplit;
  const categories = (r: ModelRate): UsageCategoryCost => ({
    input: record.totals.uncachedInputTokens * r.inputCostPerToken,
    cacheRead: record.totals.cachedInputTokens * (r.cacheReadCostPerToken ?? r.inputCostPerToken),
    cacheWrite: cacheWriteCost(
      r,
      record.totals.cacheCreationTokens,
      record.cacheCreation1hTokens ?? 0,
    ),
    output: record.totals.outputTokens * r.outputCostPerToken,
  });
  const sum = (c: UsageCategoryCost) => c.input + c.cacheRead + c.cacheWrite + c.output;
  const list = categories(rate),
    total = sum(list);
  if (total <= 0) return unsplit;
  const scale = priced.costUsd / total;
  const standardRate =
    base === null ? null : rateForTotals(base, record.totals, undefined, record.modelCalls);
  return {
    ...priced,
    cacheSavingsUsd,
    categoryCostUsd: {
      input: list.input * scale,
      cacheRead: list.cacheRead * scale,
      cacheWrite: list.cacheWrite * scale,
      output: list.output * scale,
    },
    speedPremiumUsd: standardRate === null ? 0 : (total - sum(categories(standardRate))) * scale,
  };
}
