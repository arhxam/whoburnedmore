import { describe, expect, it } from "vitest";
import { withholdIncompleteClaude } from "../src/sync.js";

const row = (tool: string, n: number) => ({
  date: "2026-12-14",
  tool,
  model: `${tool}-model`,
  inputTokens: n,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  costUSD: 0,
  origin: "cli" as const,
  verified: false,
});
const entries = [row("claude", 10), row("codex", 20)];
const scan = (over: Record<string, unknown>) =>
  ({ claude: { entries: [], found: true, filesScanned: 1, ...over } }) as never;

describe("an incomplete Claude scan is never synced", () => {
  it("drops Claude rows when the scan ran out of time", () => {
    expect(withholdIncompleteClaude(entries, scan({ timedOut: true }), null).map((e) => e.tool)).toEqual(["codex"]);
  });

  it("keeps them when the scan finished", () => {
    expect(withholdIncompleteClaude(entries, scan({}), null)).toEqual(entries);
  });

  it("keeps them when only some files were unreadable", () => {
    expect(
      withholdIncompleteClaude(entries, scan({ timedOut: true, permissionDenied: ["/x.jsonl"] }), null),
    ).toEqual(entries);
  });

  it("keeps them when the full ccusage pass read Claude successfully", () => {
    expect(
      withholdIncompleteClaude(entries, scan({ timedOut: true }), { succeededSources: new Set(["claude"]) } as never),
    ).toEqual(entries);
  });
});
