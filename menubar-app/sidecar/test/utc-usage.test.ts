import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DailyUsageEntry } from "../../../src/shared.js";
import { UtcUsage } from "../src/utc-usage.js";

const make = (date: string, tokens: number) => ({
  date, tool: "claude", model: "sonnet", inputTokens: tokens, outputTokens: 0,
  cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: tokens / 100,
} as DailyUsageEntry);

describe("UTC display boundaries", () => {
  it.each([[330, "2026-12-15"], [-480, "2026-12-14"]] as const)(
    "preserves observed totals through restart at offset %i without moving upload dates",
    (offset, date) => {
      const dir = mkdtempSync(join(tmpdir(), "wbm-utc-"));
      try {
        const clock = new UtcUsage(dir);
        const before = new Date("2026-12-14T23:59:59Z");
        const after = new Date("2026-12-15T00:00:00Z");
        const row = make(date, 500);
        expect(clock.portions([row], before, offset).find(r => r.date === "2026-12-14")?.tokens).toBe(500);
        clock.save();
        const next = new UtcUsage(dir);
        expect(next.portions([row], after, offset).filter(r => r.date === "2026-12-15" && r.tokens)).toHaveLength(0);
        for (let i = 0; i < 2; i++) {
          const rows = next.portions([make(date, 600)], after, offset);
          expect(rows.find(r => r.date === "2026-12-15")).toMatchObject({tokens: 100, costUSD: 1});
          expect(rows.find(r => r.date === "2026-12-14")).toMatchObject({tokens: 500, costUSD: 5});
        }
        expect(row).toEqual(make(date, 500));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  );
  it("leaves tools that already report UTC days alone", () => {
    const row = { ...make("2026-12-14", 500), tool: "amp" };
    const rows = new UtcUsage().portions([row], new Date("2026-12-15T01:00Z"), -480);
    expect(rows).toEqual([expect.objectContaining({ date: "2026-12-14", tokens: 500, costUSD: 5 })]);
  });
  it("preserves the new UTC portion past California midnight", () => {
    const clock = new UtcUsage();
    const read = (hour: string, n: number) => clock.portions([make("2026-12-14", n)], new Date(hour), -480);
    read("2026-12-14T23:00Z", 200);
    read("2026-12-15T01:00Z", 300);
    expect(read("2026-12-15T09:00Z", 300).find(r => r.date === "2026-12-15")?.tokens).toBe(100);
  });
});
