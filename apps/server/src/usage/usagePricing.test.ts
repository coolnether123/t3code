import { describe, expect, it } from "vite-plus/test";
import type { UsageTokenTotals } from "@t3tools/contracts";

import {
  cacheSavingsUsd,
  lookupRate,
  parseRateTable,
  priceUsage,
  priceUsageRecord,
} from "./usagePricing.ts";

const rate = (input: number, cacheRead?: number) => ({
  input_cost_per_token: input,
  output_cost_per_token: input * 5,
  ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }),
});

const tokens: UsageTokenTotals = {
  uncachedInputTokens: 100,
  cachedInputTokens: 1_000,
  cacheCreationTokens: 10,
  outputTokens: 50,
  reasoningTokens: 30,
};
const opus = {
  input_cost_per_token: 5e-6,
  output_cost_per_token: 25e-6,
  cache_read_input_token_cost: 0.5e-6,
  cache_creation_input_token_cost: 6.25e-6,
};

describe("usage pricing", () => {
  it("prices one-hour Claude cache writes separately from five-minute writes", () => {
    const table = parseRateTable({
      "claude-opus-5": { ...opus, cache_creation_input_token_cost_above_1hr: 10e-6 },
    });
    const priced = priceUsageRecord(table, {
      provider: "claude",
      model: "claude-opus-5",
      sessionId: "session",
      timestampMs: 0,
      dedupeKey: null,
      reportedCostUsd: null,
      cacheCreation1hTokens: 8,
      totals: { ...tokens, uncachedInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    });
    expect(priced.costUsd).toBeCloseTo(2 * 6.25e-6 + 8 * 10e-6, 10);
    expect(priced.categoryCostUsd?.cacheWrite).toBeCloseTo(priced.costUsd, 10);
  });

  it("uses stable-family rates for documented Gemini preview IDs", () => {
    const rate = {
      inputCostPerToken: 1.25e-6,
      outputCostPerToken: 10e-6,
      cacheReadCostPerToken: 0.125e-6,
      cacheCreationCostPerToken: null,
    };
    const table = new Map([["gemini/gemini-2.5-pro", rate]]);

    expect(lookupRate(table, "gemini-2.5-pro-preview-05-06")).toBe(rate);
  });

  it.each([false, true])("keeps reseller prices independent of document order (%s)", (reverse) => {
    const entries = [
      ["claude-opus-5", opus],
      [
        "deepinfra/anthropic/claude-opus-5",
        { input_cost_per_token: 5e-6, output_cost_per_token: 25e-6 },
      ],
    ];
    const rates = parseRateTable(Object.fromEntries(reverse ? entries.toReversed() : entries));
    expect(priceUsage(rates, " CLAUDE-OPUS-5 ", tokens, null).costUsd).toBeCloseTo(0.0023125);
    expect(cacheSavingsUsd(rates, "claude-opus-5", tokens)).toBeCloseTo(0.0045);
    expect(priceUsage(rates, "deepinfra/anthropic/claude-opus-5", tokens, null).costSource).toBe(
      "unpriced",
    );
  });

  it.each([false, true])("keeps a bare alias when a reseller omits speed tiers (%s)", (reverse) => {
    const entries = [
      [
        "provider-a/example-model",
        {
          ...opus,
          input_cost_per_token_priority: 10e-6,
          output_cost_per_token_priority: 50e-6,
          provider_specific_entry: { fast: 3 },
          input_cost_per_token_ultrafast: 20e-6,
          output_cost_per_token_ultrafast: 100e-6,
          input_cost_per_token_flex: 2.5e-6,
          output_cost_per_token_flex: 12.5e-6,
          input_cost_per_token_above_200k_tokens: 10e-6,
          output_cost_per_token_above_200k_tokens: 50e-6,
          input_cost_per_token_above_272k_tokens: 15e-6,
          output_cost_per_token_above_272k_tokens: 75e-6,
        },
      ],
      ["provider-b/example-model", opus],
    ];
    const rates = parseRateTable(Object.fromEntries(reverse ? entries.toReversed() : entries));
    expect(lookupRate(rates, "example-model")).toEqual(
      lookupRate(rates, "provider-a/example-model"),
    );
    for (const tier of [undefined, "priority", "fast", "ultrafast", "flex"]) {
      expect(priceUsage(rates, "example-model", tokens, null, tier)).toEqual(
        priceUsage(rates, "provider-a/example-model", tokens, null, tier),
      );
    }
    expect(priceUsage(rates, "provider-b/example-model", tokens, null, "priority").costSource).toBe(
      "unpriced",
    );
  });

  it.each(["base", "priority", "above200kTokens", "flex"])(
    "leaves a bare alias unpriced when its %s rates conflict",
    (tier) => {
      const tiered = {
        ...opus,
        input_cost_per_token_priority: 10e-6,
        output_cost_per_token_priority: 50e-6,
        input_cost_per_token_above_200k_tokens: 10e-6,
        output_cost_per_token_above_200k_tokens: 50e-6,
        input_cost_per_token_flex: 2.5e-6,
        output_cost_per_token_flex: 12.5e-6,
      };
      const field =
        tier === "base"
          ? "input_cost_per_token"
          : tier === "above200kTokens"
            ? "input_cost_per_token_above_200k_tokens"
            : `input_cost_per_token_${tier}`;
      const rates = parseRateTable({
        "provider-a/example-model": tiered,
        "provider-b/example-model": { ...tiered, [field]: 99e-6 },
      });
      expect(lookupRate(rates, "example-model")).toBeNull();
    },
  );

  it("only aliases recognized first-party model namespaces", () => {
    const rates = parseRateTable({ "claude-opus-5": opus, "gemini/gemini-2.5-pro": opus });
    expect(lookupRate(rates, "anthropic/claude-opus-5")).toEqual(
      lookupRate(rates, "claude-opus-5"),
    );
    expect(lookupRate(rates, "google/gemini-2.5-pro")).toEqual(lookupRate(rates, "gemini-2.5-pro"));
    expect(lookupRate(rates, "local-router/claude-opus-5")).toBeNull();
    expect(lookupRate(rates, "openrouter/anthropic/claude-opus-5")).toBeNull();
  });

  it("prefers an exact provider price to its bare alias", () => {
    const rates = parseRateTable({
      "claude-opus-5": opus,
      "anthropic/claude-opus-5": { ...opus, input_cost_per_token: 8e-6 },
    });
    expect(lookupRate(rates, "anthropic/claude-opus-5")?.inputCostPerToken).toBe(8e-6);
  });

  it.each([200, 272])(
    "applies the %sk context tier only above the request threshold",
    (threshold) => {
      const rates = parseRateTable({
        model: {
          ...opus,
          [`input_cost_per_token_above_${threshold}k_tokens`]: 10e-6,
          [`output_cost_per_token_above_${threshold}k_tokens`]: 40e-6,
          [`cache_read_input_token_cost_above_${threshold}k_tokens`]: 1e-6,
        },
      });
      const base = {
        ...tokens,
        uncachedInputTokens: threshold * 1_000 - 1_000,
        cacheCreationTokens: 0,
      };
      expect(priceUsage(rates, "model", base, null).costUsd).toBeCloseTo(
        base.uncachedInputTokens * 5e-6 + 0.0005 + 0.00125,
      );
      expect(
        priceUsage(
          rates,
          "model",
          { ...base, uncachedInputTokens: base.uncachedInputTokens + 1 },
          null,
        ).costUsd,
      ).toBeCloseTo((base.uncachedInputTokens + 1) * 10e-6 + 0.001 + 0.002);
    },
  );

  it("does not guess missing cache rates or require rates for unused token categories", () => {
    const rates = parseRateTable({
      model: { input_cost_per_token: 5e-6, output_cost_per_token: 25e-6 },
    });
    expect(priceUsage(rates, "model", tokens, null).costSource).toBe("unpriced");
    expect(
      priceUsage(rates, "model", { ...tokens, cachedInputTokens: 0, cacheCreationTokens: 0 }, null)
        .costSource,
    ).toBe("modelPriced");
    expect(cacheSavingsUsd(rates, "model", tokens)).toBe(0);
  });

  it("supports the catalogue's cache-hit spelling without borrowing another provider's rate", () => {
    const rates = parseRateTable({
      model: {
        input_cost_per_token: 5e-6,
        output_cost_per_token: 25e-6,
        input_cost_per_token_cache_hit: 0.5e-6,
      },
    });
    expect(
      priceUsage(rates, "model", { ...tokens, cacheCreationTokens: 0 }, null).costUsd,
    ).toBeCloseTo(0.00225);
  });

  it("uses nonnegative reported cost once, including an explicit zero", () => {
    const rates = parseRateTable({ model: opus });
    expect(priceUsage(rates, "model", tokens, 0)).toEqual({
      costUsd: 0,
      costSource: "providerReported",
    });
    expect(priceUsage(rates, "model", tokens, 42)).toEqual({
      costUsd: 42,
      costSource: "providerReported",
    });
    expect(priceUsage(rates, "model", tokens, -1).costSource).toBe("modelPriced");
    expect(priceUsage(rates, "model", tokens, Infinity).costSource).toBe("modelPriced");
  });

  it("rejects invalid rates and leaves unknown models unpriced", () => {
    const rates = parseRateTable({
      model: { ...opus, input_cost_per_token: -1 },
      other: { ...opus, output_cost_per_token: Infinity },
    });
    expect(rates.size).toBe(0);
    expect(priceUsage(rates, "gpt-5.3-codex-spark", tokens, null).costSource).toBe("unpriced");
  });

  it("prices a name LiteLLM lists only as alias_of at its target's rate", () => {
    const table = parseRateTable({
      "gemini/gemini-4-helium": { alias_of: "gemini/gemini-helium" },
      "gemini/gemini-helium": rate(1.5e-6, 1.5e-7),
    });

    const target = lookupRate(table, "gemini/gemini-helium");
    expect(target).not.toBeNull();
    expect(lookupRate(table, "gemini/gemini-4-helium")).toEqual(target);
    expect(lookupRate(table, "gemini-4-helium")).toEqual(target);
  });

  it("leaves a bare name unpriced when an alias points at one of its conflicting entries", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(2),
      "provider-c/example-model": { alias_of: "provider-a/example-model" },
    });

    expect(lookupRate(table, "provider-c/example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
    expect(lookupRate(table, "example-model")).toBeNull();
  });

  it("keeps a priced entry's bare name when aliases of it point at other prices", () => {
    const table = parseRateTable({
      "fireworks_ai/routers/kimi-latest": rate(2e-6),
      "azure_ai/kimi-latest": { alias_of: "azure_ai/kimi-k3" },
      "azure_ai/kimi-k3": rate(3e-6),
      "together_ai/kimi-latest": { alias_of: "together_ai/kimi-k3" },
      "together_ai/kimi-k3": rate(4e-6),
    });

    expect(lookupRate(table, "kimi-latest")).toEqual(
      lookupRate(table, "fireworks_ai/routers/kimi-latest"),
    );
    expect(lookupRate(table, "azure_ai/kimi-latest")).toEqual(
      lookupRate(table, "azure_ai/kimi-k3"),
    );
  });

  it("prices a bare name at the model maker's rate when a reseller marks it up", () => {
    const reseller = { "kyma/gemini-4-argon": rate(5.4e-6) };
    const makers = {
      "gemini/gemini-4-argon": rate(2e-6, 1e-7),
      "vertex_ai/gemini-4-argon": rate(2e-6, 1e-7),
    };

    for (const document of [
      { ...reseller, ...makers },
      { ...makers, ...reseller },
    ]) {
      const table = parseRateTable(document);
      expect(lookupRate(table, "gemini-4-argon")).toEqual(
        lookupRate(table, "gemini/gemini-4-argon"),
      );
    }
  });

  it("leaves a bare name unpriced when model makers' own entries disagree", () => {
    const table = parseRateTable({
      "openai/example-model": rate(1),
      "xai/example-model": rate(3),
      "kyma/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toBeNull();
  });

  it("prices Z.AI, Moonshot and MiniMax bare names at the maker's rate when resellers disagree", () => {
    const resellers = {
      "kyma/glm-5.3": rate(1.178e-6),
      "together_ai/zai-org/GLM-5.3": rate(1.26e-6),
      "kyma/kimi-k3.1-pro": rate(2.7e-6),
      "azure_ai/kimi-k3.1-pro": rate(2.3e-6),
      "kyma/minimax-m3.1-flash": rate(2.025e-7),
      "refuseless/minimax-m3.1-flash": rate(5e-8),
    };
    const makers = {
      "zai/glm-5.3": rate(1.4e-6),
      "moonshot/kimi-k3.1-pro": rate(2e-6),
      "minimax/MiniMax-M3.1-Flash": rate(1.5e-7),
    };

    for (const document of [
      { ...resellers, ...makers },
      { ...makers, ...resellers },
    ]) {
      const table = parseRateTable(document);
      expect(lookupRate(table, "glm-5.3")).toEqual(lookupRate(table, "zai/glm-5.3"));
      expect(lookupRate(table, "kimi-k3.1-pro")).toEqual(
        lookupRate(table, "moonshot/kimi-k3.1-pro"),
      );
      expect(lookupRate(table, "minimax-m3.1-flash")).toEqual(
        lookupRate(table, "minimax/MiniMax-M3.1-Flash"),
      );
    }
  });
});
