import { afterEach, describe, expect, it } from "vitest";
import {
  estimateCostUSD,
  litellmToTable,
  resolveModelPriceStrict,
  setLivePricing,
} from "../src/shared.js";
import { repriceCcusageCost } from "../src/collect.js";

afterEach(() => setLivePricing(null));

const HELIUM_TOKENS = {
  inputTokens: 1_000_000,
  outputTokens: 1_000_000,
  cacheCreationTokens: 0,
  cacheReadTokens: 10_000_000,
};

/** The shape LiteLLM publishes for Gemini Helium + its `gemini-4-helium` alias. */
const LITELLM_RAW = {
  "gemini/gemini-helium": {
    mode: "chat",
    litellm_provider: "gemini",
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 7.5e-6,
    cache_read_input_token_cost: 7.5e-8,
  },
  // A bare alias row: no mode, no provider, no rates of its own.
  "gemini/gemini-4-helium": { alias_of: "gemini/gemini-helium" },
};

describe("litellmToTable follows alias_of rows", () => {
  it("prices gemini-4-helium through its gemini-helium alias", () => {
    const table = litellmToTable(LITELLM_RAW);
    expect(table["gemini-helium"]).toEqual([1.5, 7.5, 1.5, 0.075]);
    expect(table["gemini-4-helium"]).toEqual([1.5, 7.5, 1.5, 0.075]);

    setLivePricing(table);
    expect(resolveModelPriceStrict("gemini-4-helium")).toMatchObject({
      in: 1.5,
      out: 7.5,
      cacheRead: 0.075,
    });
    // 1M in ($1.50) + 1M out ($7.50) + 10M cache reads ($0.75) = $9.75.
    expect(estimateCostUSD("gemini-4-helium", HELIUM_TOKENS)).toBeCloseTo(9.75, 6);
  });

  it("lets Antigravity's $0 ccusage row be floored to list price", () => {
    setLivePricing(litellmToTable(LITELLM_RAW));
    // ccusage 20.1.2 reports missingPricing: true and cost $0 for gemini-4-helium.
    expect(repriceCcusageCost("antigravity", "gemini-4-helium", HELIUM_TOKENS, 0)).toBeCloseTo(
      9.75,
      6,
    );
  });

  it("ignores aliases whose target is missing, unpriced, or circular", () => {
    const table = litellmToTable({
      "vendor/dangling": { alias_of: "vendor/nope" },
      "vendor/unpriced-target": { mode: "chat", litellm_provider: "vendor" },
      "vendor/unpriced-alias": { alias_of: "vendor/unpriced-target" },
      "vendor/loop-a": { alias_of: "vendor/loop-b" },
      "vendor/loop-b": { alias_of: "vendor/loop-a" },
    });
    expect(Object.keys(table)).toEqual([]);
  });
});
