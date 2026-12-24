import type { DailyUsageEntry } from "../../../src/shared.js";
import { sanitizeMachineLabel } from "../../../src/wire-sanitize.js";

import type { DayPoint, Summary, ToolBreakdown } from "./protocol.js";
import { utcDay, UtcUsage } from "./utc-usage.js";

/** The last `n` UTC days ending today, ascending. */
export function lastDays(n: number, now: Date = new Date()): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - i);
    out.push(utcDay(d));
  }
  return out;
}

/** Everything the dashboard shows, from the merged usage rows. */
export function summarize(
  entries: DailyUsageEntry[],
  partial: boolean,
  now: Date = new Date(),
  clock = new UtcUsage(),
): Summary {
  const today = utcDay(now);
  const days = new Map<string, DayPoint>(
    lastDays(14, now).map((date) => [date, { date, tokens: 0, costUSD: 0 }]),
  );
  const tools = new Map<string, ToolBreakdown>();
  const total = { totalTokens: 0, costUSD: 0 };

  for (const { date, tool: rawTool, tokens, costUSD } of clock.portions(entries, now)) {
    if (tokens <= 0 && costUSD <= 0) continue;
    if (date === today) {
      total.totalTokens += tokens;
      total.costUSD += costUSD;
      const tool = sanitizeMachineLabel(rawTool, "agent", 64);
      const row = tools.get(tool) ?? { tool, tokens: 0, costUSD: 0 };
      row.tokens += tokens;
      row.costUSD += costUSD;
      tools.set(tool, row);
    }
    const day = days.get(date);
    if (day) {
      day.tokens += tokens;
      day.costUSD += costUSD;
    }
  }

  const cents = <T extends { costUSD: number }>(row: T): T => ({
    ...row,
    costUSD: Number(row.costUSD.toFixed(2)),
  });
  return {
    generatedAt: now.toISOString(),
    today: cents(total),
    days: [...days.values()].map(cents),
    byToolToday: [...tools.values()]
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 32)
      .map(cents),
    partial,
  };
}
