import { describe, expect, it } from "vitest";
import {
  capByTokens,
  ccusageClaudeEnv,
  ccusageFallbackSources,
  ccusageNoticeLines,
  ccusageProblem,
  CCUSAGE_AGGREGATE_TIMEOUT_MS,
  CCUSAGE_FALLBACK_TIMEOUT_MS,
  CCUSAGE_TIMEOUT_MS,
  codexReplayCorrectionMetadata,
  codexReplayTombstoneDates,
  dedupeBlocks,
  dedupeDaily,
  dedupeSessions,
  isAuthoritativeScan,
  isRetryableCcusageFailure,
  mapCcusageBlocks,
  mapCcusageDaily,
  mapCcusageSessions,
  mapConcurrent,
  NATIVE_COVERED_SOURCES,
  selectSourceEntries,
} from "../src/collect.js";
import type { DailyUsageEntry } from "../src/shared.js";
import {
  NATIVE_READ_BUDGET_MS,
  type NativeCollectResult,
} from "../src/native/claude.js";

const nativeEntry = (tool: string, requestCount: number): DailyUsageEntry => ({
  date: "2026-06-10",
  tool,
  model: tool === "claude" ? "claude-opus-4-8" : "gpt-5-codex",
  inputTokens: 100,
  outputTokens: 50,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  costUSD: 0.01,
  origin: "cli",
  verified: false,
  requestCount,
});
const ccEntry = (tool: string): DailyUsageEntry => ({
  date: "2026-06-10",
  tool,
  model: "fallback-model",
  inputTokens: 999,
  outputTokens: 999,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  costUSD: 9.99,
  origin: "cli",
  verified: false,
});
const found = (entries: DailyUsageEntry[]): NativeCollectResult => ({
  entries,
  found: true,
  filesScanned: entries.length,
});
const notFound: NativeCollectResult = { entries: [], found: false, filesScanned: 0 };

describe("mapConcurrent", () => {
  it("preserves input order while bounding active workers", async () => {
    let active = 0;
    let peak = 0;
    const result = await mapConcurrent([5, 4, 3, 2, 1], 2, async (value) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, value));
      active--;
      return value * 2;
    });
    expect(result).toEqual([10, 8, 6, 4, 2]);
    expect(peak).toBe(2);
  });
});

describe("isAuthoritativeScan (anti-regression guard gating)", () => {
  const ok = { timedOut: false };
  const bailed = { timedOut: true };
  // A thrown native reader's catch-fallback in collectAll() (found:false,
  // timedOut:true) — a bailed scan, NOT genuine emptiness.
  const threw: Pick<NativeCollectResult, "timedOut"> = { timedOut: true };
  // A genuinely-empty reader returns found:false with no timedOut.
  const empty: Pick<NativeCollectResult, "timedOut"> = {};

  it("is authoritative when attribution finished and neither reader bailed", () => {
    expect(isAuthoritativeScan(true, ok, ok)).toBe(true);
  });

  it("is NOT authoritative when the attribution scan is partial", () => {
    expect(isAuthoritativeScan(false, ok, ok)).toBe(false);
  });

  it("is NOT authoritative when a native reader timed out", () => {
    expect(isAuthoritativeScan(true, bailed, ok)).toBe(false);
    expect(isAuthoritativeScan(true, ok, bailed)).toBe(false);
  });

  it("is NOT authoritative when any additional fingerprint reader timed out", () => {
    expect(isAuthoritativeScan(true, ok, ok, bailed)).toBe(false);
  });

  it("is NOT authoritative when a native reader THREW (catch sets timedOut:true)", () => {
    // The regression this guards: a mid-parse throw on data ccusage can still
    // read must not be trusted as a full snapshot, or the day's requestCount
    // fingerprint regresses to zero and reads as forgery.
    expect(isAuthoritativeScan(true, threw, ok)).toBe(false);
    expect(isAuthoritativeScan(true, ok, threw)).toBe(false);
  });

  it("stays authoritative for a genuinely-empty reader (found:false, no bail)", () => {
    // No timeout/throw → "nothing here" is real (shares ccusage's data source),
    // so the run may legitimately refresh a fingerprint down.
    expect(isAuthoritativeScan(true, empty, empty)).toBe(true);
  });
});

describe("selectSourceEntries", () => {
  it("prefers the native reader for Claude when it found transcripts", () => {
    const native = { claude: found([nativeEntry("claude", 42)]), codex: found([nativeEntry("codex", 7)]) };
    const claude = selectSourceEntries("claude", [ccEntry("claude")], native);
    expect(claude).toHaveLength(1);
    expect(claude[0].requestCount).toBe(42);
    expect(claude[0].model).toBe("claude-opus-4-8"); // native, not the ccusage fallback
  });

  it("prefers replay-aware ccusage for Codex even when native rollouts exist", () => {
    const native = { claude: notFound, codex: found([nativeEntry("codex", 7)]) };
    const codex = selectSourceEntries("codex", [ccEntry("codex")], native);
    expect(codex[0].model).toBe("fallback-model");
    expect(codex[0].requestCount).toBeUndefined();
  });

  it("never publishes incomplete native Codex rows when replay-aware parsing fails", () => {
    const native = { claude: notFound, codex: found([nativeEntry("codex", 7)]) };
    const codex = selectSourceEntries("codex", [], native);
    expect(codex).toEqual([]);
  });

  it("falls back to ccusage when the native reader found nothing on disk", () => {
    const native = { claude: notFound, codex: notFound };
    const claude = selectSourceEntries("claude", [ccEntry("claude")], native);
    expect(claude[0].model).toBe("fallback-model");
    expect(claude[0].requestCount).toBeUndefined();
  });

  it("falls back to ccusage when the native reader found files but no usage", () => {
    const native = { claude: found([]), codex: found([]) };
    const claude = selectSourceEntries("claude", [ccEntry("claude")], native);
    expect(claude[0].model).toBe("fallback-model");
  });

  it("never substitutes native entries for a non-primary source", () => {
    const native = { claude: found([nativeEntry("claude", 1)]), codex: found([nativeEntry("codex", 1)]) };
    const gemini = selectSourceEntries("gemini", [ccEntry("gemini")], native);
    expect(gemini[0].model).toBe("fallback-model");
  });
});

describe("ccusageFallbackSources (deferred fallback probing)", () => {
  // The regression these guard: ccusage used to probe claude/codex in the same
  // parallel burst as the native readers, so a heavy machine ran two full
  // passes over the same multi-GB corpus at once. The contention pushed the
  // readers past their budget AND killed the shorter-capped fallback, and the
  // source vanished from the payload entirely (issue #2).
  const winner = { claude: found([nativeEntry("claude", 5)]), codex: found([nativeEntry("codex", 5)]) };

  it("always probes Codex even when its diagnostic native reader produced entries", () => {
    expect(ccusageFallbackSources(winner)).toEqual(["codex"]);
  });

  it("additionally probes Claude when its native reader came back empty", () => {
    expect(ccusageFallbackSources({ ...winner, claude: notFound })).toEqual(["claude", "codex"]);
    expect(ccusageFallbackSources({ ...winner, codex: notFound })).toEqual(["codex"]);
  });

  it("probes a source that found files but no usable entries", () => {
    expect(ccusageFallbackSources({ ...winner, claude: found([]) })).toEqual(["claude", "codex"]);
  });

  it("probes a source whose native reader timed out or threw", () => {
    const bailed: NativeCollectResult = { entries: [], found: false, filesScanned: 3, timedOut: true };
    expect(ccusageFallbackSources({ claude: bailed, codex: bailed })).toEqual(["claude", "codex"]);
  });

  it("never proposes a fallback probe for a source ccusage owns outright", () => {
    const all = ccusageFallbackSources({ claude: notFound, codex: notFound });
    expect(all.every((s) => NATIVE_COVERED_SOURCES.has(s))).toBe(true);
    expect(all).not.toContain("gemini");
  });
});

describe("codexReplayTombstoneDates", () => {
  it("emits only replay-candidate dates absent from a successful corrected read", () => {
    const corrected = [{ ...ccEntry("codex"), date: "2026-06-10" }];
    expect(
      codexReplayTombstoneDates(
        { replayCandidateDates: ["2026-06-10", "2026-06-11", "2026-06-11"] },
        corrected,
        true,
      ),
    ).toEqual(["2026-06-11"]);
  });

  it("fails closed on replay-parser failure or native timeout", () => {
    const native = { replayCandidateDates: ["2026-06-11"] };
    expect(codexReplayTombstoneDates(native, [], false)).toEqual([]);
    expect(codexReplayTombstoneDates({ ...native, timedOut: true }, [], true)).toEqual([]);
  });
});

describe("codexReplayCorrectionMetadata", () => {
  it("proves changed and replay-only dates using the exact legacy scope", () => {
    const legacy = [
      { ...nativeEntry("codex", 2), date: "2026-06-10", model: "legacy-a" },
      { ...nativeEntry("codex", 3), date: "2026-06-11", model: "legacy-b" },
    ];
    const corrected = [
      { ...ccEntry("codex"), date: "2026-06-10", model: "corrected-a" },
    ];
    const metadata = codexReplayCorrectionMetadata(
      {
        legacyEntries: legacy,
        replayCandidateDates: ["2026-06-11"],
      },
      corrected,
      true,
    );
    expect(metadata.tombstoneDates).toEqual(["2026-06-11"]);
    expect(metadata.priorScopes.map((scope) => scope.date)).toEqual([
      "2026-06-10",
      "2026-06-11",
    ]);
    expect(metadata.priorScopes[0].rows).toEqual([
      {
        model: "legacy-a",
        inputTokens: 100,
        outputTokens: 50,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
    ]);
  });

  it("emits no correction authority when either reader is incomplete", () => {
    const native = {
      legacyEntries: [nativeEntry("codex", 1)],
      replayCandidateDates: ["2026-06-10"],
    };
    expect(codexReplayCorrectionMetadata(native, [], false)).toEqual({
      tombstoneDates: [],
      priorScopes: [],
    });
    expect(
      codexReplayCorrectionMetadata({ ...native, timedOut: true }, [], true),
    ).toEqual({ tombstoneDates: [], priorScopes: [] });
  });

  it("fails closed instead of producing an invalid proof for a >100-model date", () => {
    const legacyEntries = Array.from({ length: 101 }, (_, index) => ({
      ...nativeEntry("codex", 1),
      model: `model-${index}`,
    }));
    expect(
      codexReplayCorrectionMetadata(
        {
          legacyEntries,
          replayCandidateDates: ["2026-06-10"],
        },
        [],
        true,
      ),
    ).toEqual({ tombstoneDates: [], priorScopes: [] });
  });
});

describe("ccusage fallback budget", () => {
  it("is never shorter than the native reader it stands in for", () => {
    // A fallback that gives up sooner than the reader it replaces cannot rescue
    // the run it exists for: a corpus too big for the reader is then by
    // construction too big for the fallback, and the source is dropped.
    expect(CCUSAGE_FALLBACK_TIMEOUT_MS).toBeGreaterThanOrEqual(NATIVE_READ_BUDGET_MS);
    expect(CCUSAGE_FALLBACK_TIMEOUT_MS).toBeGreaterThan(CCUSAGE_TIMEOUT_MS);
  });

  it("gives the session/blocks aggregate read a much longer budget than a per-source probe", () => {
    // session/blocks each re-read every agent's transcripts in one child, so the
    // short per-source cap timed them out and payload.sessions came back empty.
    expect(CCUSAGE_AGGREGATE_TIMEOUT_MS).toBeGreaterThan(CCUSAGE_TIMEOUT_MS);
  });
});

describe("isRetryableCcusageFailure", () => {
  it("does NOT retry our own timeout", () => {
    // Deterministic: the corpus doesn't fit the budget, so a retry burns a
    // second full budget of CPU to fail identically — starving the native
    // readers running alongside on the very machine already struggling.
    expect(isRetryableCcusageFailure({ killed: true, signal: "SIGTERM", code: null })).toBe(false);
  });

  it("retries a spawn failure", () => {
    expect(isRetryableCcusageFailure({ code: "ENOENT" })).toBe(true);
  });

  it("retries an external kill (not ours)", () => {
    expect(isRetryableCcusageFailure({ killed: false, signal: "SIGKILL" })).toBe(true);
  });

  it("does NOT retry a clean non-zero exit", () => {
    expect(isRetryableCcusageFailure({ code: 1, signal: null })).toBe(false);
  });
});

describe("ccusageClaudeEnv (dual config-dir hardening)", () => {
  it("forces CLAUDE_CONFIG_DIR to BOTH roots when unset", () => {
    const out = ccusageClaudeEnv({} as NodeJS.ProcessEnv);
    const dir = out.CLAUDE_CONFIG_DIR ?? "";
    expect(dir).toContain(".claude");
    expect(dir).toContain(".config");
    expect(dir.split(",")).toHaveLength(2);
  });

  it("respects a user-set CLAUDE_CONFIG_DIR verbatim", () => {
    const out = ccusageClaudeEnv({ CLAUDE_CONFIG_DIR: "/only/here" } as NodeJS.ProcessEnv);
    expect(out.CLAUDE_CONFIG_DIR).toBe("/only/here");
  });
});

describe("dedupeDaily — request fingerprint", () => {
  it("sums requestCount when collapsing same-key rows", () => {
    const merged = dedupeDaily([nativeEntry("claude", 3), nativeEntry("claude", 4)]);
    expect(merged).toHaveLength(1);
    expect(merged[0].requestCount).toBe(7);
  });
});

describe("capByTokens", () => {
  const tok = (n: number) => ({ totalTokens: n });
  it("is a no-op when within the limit (order preserved)", () => {
    const rows = [tok(1), tok(2), tok(3)];
    expect(capByTokens(rows, 10, (r) => r.totalTokens)).toEqual(rows);
  });
  it("caps to the max, keeping the highest-token rows", () => {
    const rows = [tok(5), tok(100), tok(1), tok(50), tok(2)];
    const capped = capByTokens(rows, 2, (r) => r.totalTokens);
    expect(capped).toHaveLength(2);
    expect(capped.map((r) => r.totalTokens).sort((a, b) => a - b)).toEqual([50, 100]);
  });
  it("never exceeds the server's session/blocks ceiling for an oversized store", () => {
    const rows = Array.from({ length: 12000 }, (_, i) => tok(i));
    expect(capByTokens(rows, 10000, (r) => r.totalTokens)).toHaveLength(10000);
  });
});

// Shape captured from `ccusage claude daily --json --offline` (v20).
const claudeFixture = {
  daily: [
    {
      date: "2026-05-11",
      inputTokens: 81094,
      outputTokens: 634097,
      cacheCreationTokens: 3381237,
      cacheReadTokens: 101250981,
      totalTokens: 105347409,
      totalCost: 78.305,
      modelsUsed: ["claude-opus-4-7", "claude-sonnet-4-6"],
      modelBreakdowns: [
        {
          modelName: "claude-opus-4-7",
          inputTokens: 26864,
          outputTokens: 393640,
          cacheCreationTokens: 1897212,
          cacheReadTokens: 76636285,
          cost: 64.812,
        },
        {
          modelName: "claude-sonnet-4-6",
          inputTokens: 1797,
          outputTokens: 165467,
          cacheCreationTokens: 645704,
          cacheReadTokens: 14567451,
          cost: 10.731,
        },
      ],
    },
  ],
};

describe("mapCcusageDaily", () => {
  it("skips impossible, pre-agent, and far-future dates before they can poison a submission", () => {
    const entries = mapCcusageDaily(
      "claude",
      {
        daily: [
          { date: "2026-02-31", inputTokens: 10 },
          { date: "1970-01-01", inputTokens: 20 },
          { date: "2099-01-01", inputTokens: 30 },
          { date: "2026-06-10", inputTokens: 40 },
        ],
      },
      new Date("2026-06-10T12:00:00Z").getTime(),
    );

    expect(entries).toHaveLength(1);
    expect(entries[0].date).toBe("2026-06-10");
    expect(entries[0].inputTokens).toBe(40);
  });

  it("maps one entry per day per model with the tool attached", () => {
    const entries = mapCcusageDaily("claude", claudeFixture);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      date: "2026-05-11",
      tool: "claude",
      model: "claude-opus-4-7",
      inputTokens: 26864,
      outputTokens: 393640,
      cacheCreationTokens: 1897212,
      cacheReadTokens: 76636285,
      costUSD: 64.812,
      origin: "cli",
      verified: false,
    });
    expect(entries[1].model).toBe("claude-sonnet-4-6");
  });

  it("falls back to day totals when there are no model breakdowns", () => {
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-06-01",
          inputTokens: 100,
          outputTokens: 50,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalCost: 0.01,
          modelBreakdowns: [],
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].model).toBe("unknown");
    expect(entries[0].inputTokens).toBe(100);
    expect(entries[0].costUSD).toBe(0.01);
  });

  it("accepts the aggregate format that uses `period` instead of `date`", () => {
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          period: "2026-06-02",
          inputTokens: 10,
          outputTokens: 5,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalCost: 0,
          modelBreakdowns: [
            {
              modelName: "gpt-5.3-codex",
              inputTokens: 10,
              outputTokens: 5,
              cacheCreationTokens: 0,
              cacheReadTokens: 0,
              cost: 0,
            },
          ],
        },
      ],
    });
    expect(entries[0].date).toBe("2026-06-02");
  });

  it("rounds fractional token counts and clamps negatives to zero", () => {
    const entries = mapCcusageDaily("gemini", {
      daily: [
        {
          date: "2026-06-03",
          modelBreakdowns: [
            {
              modelName: "gemini-3-pro",
              inputTokens: 10.6,
              outputTokens: -3,
              cacheCreationTokens: 0,
              cacheReadTokens: 0,
              cost: 0.5,
            },
          ],
        },
      ],
    });
    expect(entries[0].inputTokens).toBe(11);
    expect(entries[0].outputTokens).toBe(0);
  });

  it("skips days with no tokens at all", () => {
    const entries = mapCcusageDaily("claude", {
      daily: [
        {
          date: "2026-06-04",
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalCost: 0,
          modelBreakdowns: [],
        },
      ],
    });
    expect(entries).toHaveLength(0);
  });

  // Shape captured from `ccusage codex daily --json` (v20): a `models` object
  // map instead of modelBreakdowns, and day-level `costUSD`.
  it("maps the codex per-source format with a models object map", () => {
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-02-03",
          inputTokens: 334110,
          outputTokens: 5512,
          reasoningOutputTokens: 2176,
          cacheCreationTokens: 0,
          cacheReadTokens: 1151744,
          costUSD: 0.8634,
          totalTokens: 1491366,
          models: {
            "gpt-5.2-codex": {
              inputTokens: 334110,
              outputTokens: 5512,
              reasoningOutputTokens: 2176,
              cacheCreationTokens: 0,
              cacheReadTokens: 1151744,
              totalTokens: 1491366,
              isFallback: false,
            },
          },
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].model).toBe("gpt-5.2-codex");
    expect(entries[0].inputTokens).toBe(334110);
    expect(entries[0].costUSD).toBeCloseTo(0.8634);
  });

  it("prices codex tokens that ccusage reported at $0 from the shared table", () => {
    // Suggested in public PR #26: an older ccusage price snapshot reports real
    // Codex tokens with a zero day cost. 1M input on gpt-5.3-codex = $1.75.
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-02-05",
          costUSD: 0,
          models: {
            "gpt-5.3-codex": {
              inputTokens: 1_000_000,
              outputTokens: 0,
              cacheCreationTokens: 0,
              cacheReadTokens: 0,
            },
          },
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].costUSD).toBeCloseTo(1.75, 6);
  });

  it("keeps a $0 day at $0 for unknown and free models, fills a subscription $0 day", () => {
    const unknown = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-02-05",
          costUSD: 0,
          models: { "not-a-real-model": { inputTokens: 5_000, outputTokens: 0 } },
        },
      ],
    });
    expect(unknown[0].costUSD).toBe(0);
    // OpenCode stores the provider's actual charge: $0 on a paid model is a
    // subscription-covered run (priced at list), a "-free" model stays free.
    const opencodeDay = (model: string) =>
      mapCcusageDaily("opencode", {
        daily: [
          {
            date: "2026-02-05",
            inputTokens: 1_000_000,
            outputTokens: 0,
            totalCost: 0,
            modelsUsed: [model],
          },
        ],
      });
    expect(opencodeDay("gpt-5.3-codex")[0].costUSD).toBeCloseTo(1.75, 6);
    expect(opencodeDay("gpt-5.3-codex-free")[0].costUSD).toBe(0);
  });

  it("raises a Codex cost below the table's list price to list price", () => {
    // ccusage's bundled price list predates a model or splits a day across
    // models by tokens: $0.50 for 1M gpt-5.3-codex input is under its $1.75/M.
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-02-05",
          costUSD: 0.5,
          models: { "gpt-5.3-codex": { inputTokens: 1_000_000, outputTokens: 0 } },
        },
      ],
    });
    expect(entries[0].costUSD).toBeCloseTo(1.75, 6);
  });

  it("keeps a Codex cost above list price (per-request long-context premiums)", () => {
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-02-05",
          costUSD: 3.5,
          models: { "gpt-5.3-codex": { inputTokens: 1_000_000, outputTokens: 0 } },
        },
      ],
    });
    expect(entries[0].costUSD).toBeCloseTo(3.5, 6);
  });

  it("splits a mixed Codex day by each model's price, not its token count", () => {
    // gpt-5.5 lists at $5/M input, gpt-5-mini at $0.25/M. Equal tokens, so a
    // token split would hand the mini half of the day's dollars.
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-02-06",
          costUSD: 5.25,
          models: {
            "gpt-5.5": { inputTokens: 1_000_000, outputTokens: 0 },
            "gpt-5-mini": { inputTokens: 1_000_000, outputTokens: 0 },
          },
        },
      ],
    });
    const big = entries.find((e) => e.model === "gpt-5.5")!;
    const mini = entries.find((e) => e.model === "gpt-5-mini")!;
    expect(big.costUSD).toBeCloseTo(5, 6);
    expect(mini.costUSD).toBeCloseTo(0.25, 6);
  });

  it("prices a model ccusage's bundle didn't know instead of leaving it at a token share", () => {
    // ccusage priced only gpt-5-mini ($0.25); gpt-5.5 came back at $0 inside
    // the day total. The old token split gave each model $0.125.
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-02-07",
          costUSD: 0.25,
          models: {
            "gpt-5.5": { inputTokens: 1_000_000, outputTokens: 0 },
            "gpt-5-mini": { inputTokens: 1_000_000, outputTokens: 0 },
          },
        },
      ],
    });
    expect(entries.find((e) => e.model === "gpt-5.5")!.costUSD).toBeCloseTo(5, 6);
    expect(entries.find((e) => e.model === "gpt-5-mini")!.costUSD).toBeCloseTo(0.25, 6);
  });

  it("scales list prices by the day's premium when ccusage priced the day higher", () => {
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-02-08",
          costUSD: 10.5, // 2x list (e.g. every request above the 272k tier)
          models: {
            "gpt-5.5": { inputTokens: 1_000_000, outputTokens: 0 },
            "gpt-5-mini": { inputTokens: 1_000_000, outputTokens: 0 },
          },
        },
      ],
    });
    expect(entries.find((e) => e.model === "gpt-5.5")!.costUSD).toBeCloseTo(10, 6);
    expect(entries.find((e) => e.model === "gpt-5-mini")!.costUSD).toBeCloseTo(0.5, 6);
  });

  it("splits day-level cost across the models map proportionally to tokens", () => {
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-02-04",
          costUSD: 10,
          models: {
            "gpt-a": { inputTokens: 750, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
            "gpt-b": { inputTokens: 250, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
          },
        },
      ],
    });
    expect(entries).toHaveLength(2);
    const a = entries.find((e) => e.model === "gpt-a")!;
    const b = entries.find((e) => e.model === "gpt-b")!;
    expect(a.costUSD).toBeCloseTo(7.5);
    expect(b.costUSD).toBeCloseTo(2.5);
  });

  it("uses day-level costUSD in the no-breakdown fallback", () => {
    const entries = mapCcusageDaily("codex", {
      daily: [
        {
          date: "2026-06-01",
          inputTokens: 100,
          outputTokens: 50,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          costUSD: 0.25,
        },
      ],
    });
    expect(entries[0].costUSD).toBe(0.25);
  });

  // Shape captured from `ccusage droid|opencode daily --json` (v20): day-level
  // tokens + a `modelsUsed` list, no modelBreakdowns and no models map.
  it("attributes a single-model day to its model via modelsUsed (droid/opencode)", () => {
    const entries = mapCcusageDaily("droid", {
      daily: [
        {
          date: "2026-05-02",
          inputTokens: 100,
          outputTokens: 50,
          cacheCreationTokens: 0,
          cacheReadTokens: 200,
          totalCost: 1.5,
          modelsUsed: ["claude-opus-4-7"],
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].model).toBe("claude-opus-4-7");
    expect(entries[0].inputTokens).toBe(100);
    expect(entries[0].costUSD).toBe(1.5);
  });

  it("keeps a mixed-model day as 'unknown' (can't split day-level tokens)", () => {
    const entries = mapCcusageDaily("opencode", {
      daily: [
        {
          date: "2026-05-03",
          inputTokens: 100,
          outputTokens: 50,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalCost: 0.25,
          modelsUsed: ["gpt-5.2-codex", "claude-sonnet-4-6"],
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].model).toBe("unknown");
  });

  it("falls back to 'unknown' when modelsUsed is absent", () => {
    const entries = mapCcusageDaily("droid", {
      daily: [
        {
          date: "2026-05-04",
          inputTokens: 100,
          outputTokens: 50,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalCost: 0.1,
        },
      ],
    });
    expect(entries[0].model).toBe("unknown");
  });

  it("returns no entries for malformed output", () => {
    expect(mapCcusageDaily("claude", null)).toEqual([]);
    expect(mapCcusageDaily("claude", { nope: true })).toEqual([]);
  });
});

// Shape captured from `ccusage session --json --offline` (v20).
describe("mapCcusageSessions", () => {
  const sessionFixture = {
    session: [
      {
        agent: "claude",
        period: "00d122ca-5acd-4655-902c-7dee4522f86f",
        modelsUsed: ["claude-opus-4-7"],
        inputTokens: 15,
        outputTokens: 3036,
        cacheCreationTokens: 16408,
        cacheReadTokens: 266674,
        totalCost: 0.3734,
        metadata: { lastActivity: "2026-05-14T23:29:52.093Z" },
      },
      // Zero-token session is dropped.
      { agent: "codex", period: "empty", inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalCost: 0 },
    ],
  };

  it("maps a session to a per-conversation entry with id, tool, model, cost, lastActivity", () => {
    const out = mapCcusageSessions(sessionFixture);
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({
      sessionId: "00d122ca-5acd-4655-902c-7dee4522f86f",
      tool: "claude",
      model: "claude-opus-4-7",
      inputTokens: 15,
      outputTokens: 3036,
      cacheCreationTokens: 16408,
      cacheReadTokens: 266674,
      costUSD: 0.3734,
      lastActivity: "2026-05-14T23:29:52.093Z",
    });
  });

  it("returns [] for malformed output", () => {
    expect(mapCcusageSessions(null)).toEqual([]);
    expect(mapCcusageSessions({ nope: 1 })).toEqual([]);
  });
});

// Shape captured from `ccusage blocks --json --offline` (v20).
describe("mapCcusageBlocks", () => {
  const blockFixture = {
    blocks: [
      { startTime: "2026-05-14T01:00:00.000Z", endTime: "2026-05-14T06:00:00.000Z", totalTokens: 2874420, costUSD: 3.83, isGap: false },
      { startTime: "2026-05-14T06:25:20.526Z", totalTokens: 0, costUSD: 0, isGap: false }, // empty
      { startTime: "2026-05-14T12:00:00.000Z", totalTokens: 999, costUSD: 1, isGap: true }, // gap
    ],
  };

  it("keeps non-empty, non-gap windows with start time + totals", () => {
    const out = mapCcusageBlocks(blockFixture);
    expect(out).toEqual([
      { startTime: "2026-05-14T01:00:00.000Z", totalTokens: 2874420, costUSD: 3.83 },
    ]);
  });

  it("returns [] for malformed output", () => {
    expect(mapCcusageBlocks(null)).toEqual([]);
    expect(mapCcusageBlocks({ nope: 1 })).toEqual([]);
  });
});

describe("opencode source (ccusage-only, no native reader)", () => {
  it("always uses ccusage entries for opencode (no native reader exists)", () => {
    const native = {
      claude: found([nativeEntry("claude", 10)]),
      codex: found([nativeEntry("codex", 5)]),
    };
    const cc = ccEntry("opencode");
    const result = selectSourceEntries("opencode", [cc], native);
    expect(result).toHaveLength(1);
    expect(result[0].model).toBe("fallback-model");
    expect(result[0].requestCount).toBeUndefined();
  });

  it("maps opencode daily output with a single model via modelsUsed", () => {
    const entries = mapCcusageDaily("opencode", {
      daily: [
        {
          date: "2026-06-15",
          inputTokens: 500,
          outputTokens: 250,
          cacheCreationTokens: 0,
          cacheReadTokens: 100,
          totalCost: 3.5,
          modelsUsed: ["claude-opus-4-8"],
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      date: "2026-06-15",
      tool: "opencode",
      model: "claude-opus-4-8",
      inputTokens: 500,
      outputTokens: 250,
      cacheCreationTokens: 0,
      cacheReadTokens: 100,
      costUSD: 3.5,
      origin: "cli",
      verified: false,
    });
  });

  it("maps opencode daily output with multiple models as unknown", () => {
    const entries = mapCcusageDaily("opencode", {
      daily: [
        {
          date: "2026-06-16",
          inputTokens: 300,
          outputTokens: 150,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalCost: 1.2,
          modelsUsed: ["gpt-5.2-codex", "claude-sonnet-4-6"],
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].model).toBe("unknown");
    expect(entries[0].tool).toBe("opencode");
  });

  it("maps opencode daily output with empty modelsUsed as unknown", () => {
    const entries = mapCcusageDaily("opencode", {
      daily: [
        {
          date: "2026-06-17",
          inputTokens: 200,
          outputTokens: 100,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalCost: 0.5,
          modelsUsed: [],
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].model).toBe("unknown");
  });

  it("maps opencode daily output with no modelsUsed field as unknown", () => {
    const entries = mapCcusageDaily("opencode", {
      daily: [
        {
          date: "2026-06-18",
          inputTokens: 100,
          outputTokens: 50,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalCost: 0.1,
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].model).toBe("unknown");
  });

  it("dedupes opencode entries sharing the same key", () => {
    const base: DailyUsageEntry = {
      date: "2026-06-19",
      tool: "opencode",
      model: "claude-opus-4-8",
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      costUSD: 0.5,
      origin: "cli",
      verified: false,
    };
    const merged = dedupeDaily([base, { ...base, inputTokens: 200, costUSD: 1.0 }]);
    expect(merged).toHaveLength(1);
    expect(merged[0].inputTokens).toBe(300);
    expect(merged[0].costUSD).toBeCloseTo(1.5);
  });
});

describe("dedupe before send (prevents API duplicate-key 500s)", () => {
  const daily = (over: Record<string, unknown> = {}) => ({
    date: "2026-06-09",
    tool: "claude",
    model: "claude-sonnet-4-6",
    inputTokens: 100,
    outputTokens: 50,
    cacheCreationTokens: 10,
    cacheReadTokens: 200,
    costUSD: 1,
    origin: "cli" as const,
    verified: false,
    ...over,
  });

  it("sums daily entries that share (date,tool,model,origin)", () => {
    const out = dedupeDaily([daily(), daily()]);
    expect(out).toHaveLength(1);
    expect(out[0].inputTokens).toBe(200);
    expect(out[0].cacheReadTokens).toBe(400);
    expect(out[0].costUSD).toBe(2);
  });

  it("keeps distinct (date,tool,model,origin) rows separate", () => {
    const out = dedupeDaily([daily(), daily({ model: "claude-opus-4-7" })]);
    expect(out).toHaveLength(2);
  });

  it("drops duplicate session ids, keeping the largest", () => {
    const s = (over: Record<string, unknown>) => ({
      sessionId: "abc",
      tool: "claude",
      model: "m",
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      costUSD: 0,
      lastActivity: "2026-06-09T00:00:00.000Z",
      ...over,
    });
    const out = dedupeSessions([s({ inputTokens: 10 }), s({ inputTokens: 99 })]);
    expect(out).toHaveLength(1);
    expect(out[0].inputTokens).toBe(99);
  });

  it("merges blocks that share a start time", () => {
    const out = dedupeBlocks([
      { startTime: "2026-06-09T12:00:00.000Z", totalTokens: 100, costUSD: 1 },
      { startTime: "2026-06-09T12:00:00.000Z", totalTokens: 50, costUSD: 0.5 },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].totalTokens).toBe(150);
    expect(out[0].costUSD).toBe(1.5);
  });
});

describe("ccusage mapping robustness", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  it("skips null and non-object entries instead of throwing", () => {
    const json = {
      daily: [
        null,
        42,
        { date: "2026-12-01", modelBreakdowns: [null, { modelName: "claude-sonnet-4-5", inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0, cost: 0.01 }] },
        { date: "2026-12-01", totalCost: 0.02, models: { "gpt-5": null, "gpt-5.1": { inputTokens: 7, outputTokens: 3, cacheCreationTokens: 0, cacheReadTokens: 0 } } },
      ],
    };
    const rows = mapCcusageDaily("claude", json, now);
    expect(rows.map((r) => r.model).sort()).toEqual(["claude-sonnet-4-5", "gpt-5.1"]);
    expect(mapCcusageSessions({ session: [null, "x"] })).toEqual([]);
  });

  it("keeps ccusage's 1-hour cache writes, capped at total cache writes", () => {
    const rows = mapCcusageDaily("claude", {
      daily: [{ date: "2026-12-01", modelBreakdowns: [
        { modelName: "claude-opus-4-5", inputTokens: 1, outputTokens: 1, cacheCreationTokens: 100, cacheCreation1hTokens: 60, cacheReadTokens: 0, cost: 1 },
        { modelName: "claude-sonnet-4-5", inputTokens: 1, outputTokens: 1, cacheCreationTokens: 10, cacheCreation1hTokens: 99, cacheReadTokens: 0, cost: 1 },
        { modelName: "claude-haiku-4-5", inputTokens: 1, outputTokens: 1, cacheCreationTokens: 10, cacheReadTokens: 0, cost: 1 },
      ] }],
    }, now);
    const byModel = Object.fromEntries(rows.map((r) => [r.model, r.cacheCreation1hTokens]));
    expect(byModel).toEqual({ "claude-opus-4-5": 60, "claude-sonnet-4-5": 10, "claude-haiku-4-5": undefined });
  });

  it("does not retry a maxBuffer overflow (deterministic)", () => {
    expect(isRetryableCcusageFailure({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })).toBe(false);
  });
});

describe("tokens ccusage reports only in a day's total", () => {
  const day = {
    date: "2026-06-10",
    inputTokens: 1000,
    outputTokens: 300,
    cacheCreationTokens: 0,
    cacheReadTokens: 5000,
    totalTokens: 7000,
    totalCost: 0.5,
    modelsUsed: ["m1"],
    modelBreakdowns: [
      { modelName: "m1", inputTokens: 1000, outputTokens: 300, cacheReadTokens: 5000, cost: 0.5 },
    ],
  };

  it("counts Antigravity thinking as output without changing the cost", () => {
    const entries = mapCcusageDaily("antigravity", { daily: [day] });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ model: "m1", outputTokens: 1000, costUSD: 0.5 });
  });

  it("adds nothing when Antigravity's buckets already make up the total", () => {
    const entries = mapCcusageDaily("antigravity", { daily: [{ ...day, totalTokens: 6300 }] });
    expect(entries).toHaveLength(1);
    expect(entries[0].outputTokens).toBe(300);
  });

  it("leaves other sources' unexplained remainder out", () => {
    const entries = mapCcusageDaily("opencode", { daily: [day] });
    expect(entries).toHaveLength(1);
    expect(entries[0].outputTokens).toBe(300);
  });
});

describe("ccusageProblem", () => {
  const notInstalled = () => {
    throw new Error("MODULE_NOT_FOUND");
  };

  it("reports a platform ccusage has no build for (Termux)", () => {
    const problem = ccusageProblem({ platform: "android", arch: "arm64" });
    expect(problem).toEqual({ target: "android-arm64", reason: "unsupported" });
    expect(ccusageNoticeLines(problem!)[0]).toContain("no build for android-arm64");
  });

  it("reports a supported platform whose optional package npm skipped", () => {
    const problem = ccusageProblem({ platform: "linux", arch: "x64", resolvePackage: notInstalled });
    expect(problem).toEqual({ target: "linux-x64", reason: "missing" });
    expect(ccusageNoticeLines(problem!).join("\n")).toContain("omit");
  });

  it("is quiet when the native package is there", () => {
    expect(ccusageProblem({ platform: "linux", arch: "x64", resolvePackage: (name) => name })).toBeNull();
  });
});
