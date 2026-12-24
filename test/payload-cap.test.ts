import type { DailyUsageEntry, SubmitPayload } from "../src/shared.js";
import { describe, expect, it } from "vitest";
import { capPayloadBytes } from "../src/payload-cap.js";

const size = (p: SubmitPayload) => Buffer.byteLength(JSON.stringify(p));
const entry = (date: string, model: string): DailyUsageEntry => ({
  date, tool: "codex", model, inputTokens: 1, outputTokens: 1, cacheCreationTokens: 0,
  cacheReadTokens: 0, costUSD: 0.1, origin: "cli", verified: false,
});
const dates = ["2026-12-01", "2026-12-02", "2026-12-03"];
const payload = (): SubmitPayload => ({
  cliVersion: "1.0.0",
  entries: dates.flatMap((d) => [entry(d, "a"), entry(d, "b")]),
  blocks: Array.from({ length: 3_000 }, (_, i) => ({ startTime: `2026-12-01T00:00:00.${i}Z`, totalTokens: i, costUSD: 0 })),
  tools: [{ name: "Bash", count: 3 }],
  attributionComplete: true,
  agent: { messageCount: 1, subagentMessages: 0, subagentTokens: 0, totalTokens: 5, userMessageCount: 1 },
  codexReplayTombstoneDates: ["2026-11-01"],
  codexReplayPriorScopes: [{ date: "2026-12-01", rows: [{ model: "a", inputTokens: 1, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0 }] }],
});

describe("capPayloadBytes", () => {
  it("leaves a payload that fits alone", () => {
    const p = payload();
    expect(capPayloadBytes(p)).toBe(p);
  });

  it("gives up extras before any daily row, biggest activity windows last", () => {
    const p = payload();
    const fewer = capPayloadBytes(p, size(p) - 1);
    expect(fewer.blocks).toHaveLength(1_000);
    expect(fewer.blocks![0].totalTokens).toBe(2_999);
    expect(fewer.tools).toEqual(p.tools);

    const none = capPayloadBytes(p, 3_000);
    expect(none.entries).toEqual(p.entries);
    expect(none).not.toHaveProperty("blocks");
    // A breakdown that isn't there must not be announced as complete.
    expect(none).not.toHaveProperty("attributionComplete");
    expect(none.codexReplayPriorScopes).toEqual(p.codexReplayPriorScopes);
  });

  it("drops the oldest whole days last, never with correction authority", () => {
    const p = payload();
    const rowsOnly = size({ cliVersion: p.cliVersion, entries: p.entries, agent: p.agent });
    const cut = capPayloadBytes(p, rowsOnly - 1);
    expect(cut.entries.map((e) => `${e.date}${e.model}`)).toEqual([
      "2026-12-02a", "2026-12-02b", "2026-12-03a", "2026-12-03b",
    ]);
    expect(cut).not.toHaveProperty("codexReplayPriorScopes");
    expect(cut).not.toHaveProperty("codexReplayTombstoneDates");
    expect(size(cut)).toBeLessThan(rowsOnly);
  });
});
