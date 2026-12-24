import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DailyUsageEntry } from "../../../src/shared.js";

/** Amp and Capy report UTC days already; every other reader uses local days. */
const UTC_TOOLS = new Set(["amp", "capy"]);

interface Portion { date: string; tokens: number; costUSD: number }
interface RecordDay {
  date: string;
  tokens: number;
  costUSD: number;
  other?: Portion;
}

export function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

const dayMs = 86_400_000;

/**
 * Display-only ledger. The readers and submission path keep their original
 * cumulative local dates. Store only hashed row keys and recent counts so
 * reopening the app after midnight doesn't count the previous day again.
 */
export class UtcUsage {
  private rows = new Map<string, RecordDay>();
  private dirty = false;
  private file?: string;

  constructor(directory?: string) {
    if (!directory) return;
    this.file = join(directory, "utc-usage-v1.json");
    try {
      const data: Record<string, RecordDay> = JSON.parse(readFileSync(this.file, "utf8"));
      for (const [key, row] of Object.entries(data)) {
        if (!/^[0-9a-f]{64}$/.test(key) || !row || typeof row.date !== "string" ||
            !Number.isFinite(row.tokens) || !Number.isFinite(row.costUSD)) continue;
        if (row.other && (typeof row.other.date !== "string" ||
            !Number.isFinite(row.other.tokens) || !Number.isFinite(row.other.costUSD))) continue;
        this.rows.set(key, row);
      }
    } catch { /* First run or unusable cache. Collection can still continue. */ }
  }

  portions(entries: DailyUsageEntry[], now: Date, offset = -now.getTimezoneOffset()) {
    const today = utcDay(now);
    const yesterday = utcDay(new Date(now.getTime() - dayMs));
    const tomorrow = utcDay(new Date(now.getTime() + dayMs));
    const local = utcDay(new Date(now.getTime() + offset * 60_000));
    const since = utcDay(new Date(now.getTime() - 14 * dayMs));
    for (const [key, row] of this.rows) {
      if (row.date < since) {
        this.rows.delete(key);
        this.dirty = true;
      }
    }
    const result: (Portion & Pick<DailyUsageEntry, "model" | "tool">)[] = [];
    for (const e of entries) {
      if (e.date < since || e.date > tomorrow) continue;
      const { date, tool, model, costUSD } = e;
      const tokens = e.inputTokens + e.outputTokens + e.cacheCreationTokens + e.cacheReadTokens;
      if (UTC_TOOLS.has(tool)) {
        result.push({ date, tool, model, tokens, costUSD });
        continue;
      }
      const key = createHash("sha256").update(JSON.stringify([date, tool, model, e.origin ?? "cli"])).digest("hex");
      const old = this.rows.get(key);
      let other = old?.other;
      if (date === tomorrow) {
        other = { date: today, tokens, costUSD };
      } else if (date === yesterday && date === local && (!other || other.date === today)) {
        const moved = Math.max(0, Math.min(tokens, (other?.tokens ?? 0) + tokens - (old?.tokens ?? 0)));
        other = { date: today, tokens: moved,
          costUSD: Math.max(0, Math.min(costUSD, (other?.costUSD ?? 0) + costUSD - (old?.costUSD ?? 0))) };
      }
      if (other) {
        const moved = Math.min(tokens, other.tokens);
        other = { ...other, tokens: moved, costUSD: moved === 0 ? 0 :
          moved === tokens ? costUSD : Math.min(costUSD, other.costUSD) };
        if (moved > 0) result.push({ ...other, tool, model });
      }
      result.push({ date, tool, model, tokens: tokens - (other?.tokens ?? 0), costUSD: costUSD - (other?.costUSD ?? 0) });
      if ((date === today || other) && (tokens !== old?.tokens || costUSD !== old.costUSD ||
          other?.date !== old.other?.date || other?.tokens !== old.other?.tokens)) {
        this.rows.set(key, { date, tokens, costUSD, other });
        this.dirty = true;
      }
    }
    return result;
  }

  save() {
    if (!this.file || !this.dirty) return;
    try {
      const tmp = this.file + "." + process.pid + ".tmp";
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.rows)), { mode: 0o600 });
      renameSync(tmp, this.file);
      this.dirty = false;
    } catch { /* Keep the in-memory split if the cache is unavailable. */ }
  }
}
