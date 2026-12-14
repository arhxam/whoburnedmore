import { afterEach, describe, expect, it } from "vitest";
import {
  estimateCostUSD,
  resolveModelPrice,
  resolveModelPriceStrict,
  setLivePricing,
} from "../src/shared.js";
import { repriceCcusageCost } from "../src/collect.js";
import { mapTokscaleGraph } from "../src/tokscale.js";

afterEach(() => setLivePricing(null));

const rate = (model: string, strict = true) => {
  const p = strict ? resolveModelPriceStrict(model) : resolveModelPrice(model);
  return p ? [p.in, p.out] : null;
};

describe("model id resolution keeps version numbers", () => {
  it("doesn't collapse an unseen minor version onto an older, dearer model", () => {
    // claude-opus-4 is $15/$75; the 4.x tier is $5/$25.
    expect(rate("claude-opus-4-9")).toBeNull();
    expect(rate("claude-opus-4-9-20270101")).toBeNull();
    expect(rate("claude-opus-4-9-thinking")).toBeNull();
    expect(rate("claude-opus-4-9", false)).toEqual([5, 25]); // family tier
  });

  it("still resolves the spellings of known versions", () => {
    expect(rate("claude-opus-4-1")).toEqual(rate("claude-opus-4.1"));
    expect(rate("claude-opus-4-1-20250805")).toEqual(rate("claude-opus-4.1"));
    expect(rate("claude-opus-4-0")).toEqual(rate("claude-opus-4"));
    expect(rate("claude-opus-4-5-thinking")).toEqual(rate("claude-opus-4-5"));
    expect(rate("claude-sonnet-4-5-20250929")).toEqual(rate("claude-sonnet-4-5"));
  });

  it("still trims snapshots and revisions that aren't minor versions", () => {
    expect(rate("gemini-2.5-pro-preview-05-06")).not.toBeNull();
    expect(rate("gpt-5.2-codex-max-high")).not.toBeNull();
  });
});

const TOKENS = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheCreationTokens: 0, cacheReadTokens: 10_000_000 };

describe("free and local models are never given a price", () => {
  it("estimateCostUSD is $0 for free-named and local-runtime ids", () => {
    expect(estimateCostUSD("qwen3-coder:30b", TOKENS)).toBe(0);
    expect(estimateCostUSD("llama3.1:8b", TOKENS)).toBe(0);
    expect(estimateCostUSD("deepseek-v4-flash-free", TOKENS)).toBe(0);
    expect(estimateCostUSD("qwen3-coder", TOKENS)).toBeGreaterThan(0);
  });

  it("repriceCcusageCost keeps the recorded cost for a local model on Claude/Codex", () => {
    expect(repriceCcusageCost("codex", "qwen3-coder:30b", TOKENS, 0)).toBe(0);
    expect(repriceCcusageCost("claude", "deepseek-v4-flash-free", TOKENS, 0)).toBe(0);
    // A real vendor-recorded cost is still kept.
    expect(repriceCcusageCost("codex", "qwen3-coder:30b", TOKENS, 0.03)).toBe(0.03);
  });

  it("tokscale rows for a local model stay $0", () => {
    const rows = mapTokscaleGraph({
      contributions: [{
        date: "2026-12-01",
        clients: [{ client: "zed", modelId: "qwen3-coder:30b", tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0 }],
      }],
    }, { zed: "zed" }, Date.parse("2026-12-02T00:00:00Z"));
    expect(rows.length).toBe(1);
    expect(rows[0]!.costUSD).toBe(0);
  });
});
