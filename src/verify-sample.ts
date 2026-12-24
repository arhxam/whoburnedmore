import { createHash } from "node:crypto";
import type { ParsedRequest } from "./native/claude.js";

/**
 * Share `cap` rows out over the days as evenly as the days allow: a day smaller
 * than its share is taken whole and the rest goes to the bigger days. Keeping
 * only the newest rows left a heavy user's upload with less than one day in it,
 * and the day under review was usually not that one.
 */
export function dayQuotas(counts: ReadonlyMap<string, number>, cap: number): Map<string, number> {
  // Smallest first, so what they leave unused reaches the days that need it.
  // Newest first among equals: they get a row when there are more days than rows.
  const days = [...counts].sort((a, b) => a[1] - b[1] || b[0].localeCompare(a[0]));
  const quotas = new Map<string, number>();
  let left = Math.max(0, Math.floor(cap));
  days.forEach(([date, count], i) => {
    const take = Math.min(count, Math.ceil(left / (days.length - i)), left);
    quotas.set(date, take);
    left -= take;
  });
  return quotas;
}

/** Rank by a hash of the request id: unrelated to time or size, and the same
 *  on every run, so verifying twice sends the same rows. */
const rank = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);

/** Picks each day's quota from requests that arrive in any order. */
export class DaySampler {
  private readonly days = new Map<string, Array<{ rank: string; request: ParsedRequest }>>();

  constructor(
    private readonly counts: ReadonlyMap<string, number>,
    private readonly quotas: ReadonlyMap<string, number>,
  ) {}

  add(request: ParsedRequest): void {
    const quota = this.quotas.get(request.date) ?? 0;
    if (quota === 0) return;
    const whole = quota >= (this.counts.get(request.date) ?? 0);
    let day = this.days.get(request.date);
    if (!day) this.days.set(request.date, (day = []));
    day.push({ rank: whole ? "" : rank(request.key), request });
    if (!whole && day.length >= quota * 2 + 64) this.trim(request.date, quota);
  }

  private trim(date: string, quota: number): void {
    const day = this.days.get(date);
    if (!day || day.length <= quota) return;
    day.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
    day.length = quota;
  }

  /** The sample so far, newest first. */
  result(): ParsedRequest[] {
    const out: ParsedRequest[] = [];
    for (const [date, day] of this.days) {
      this.trim(date, this.quotas.get(date) ?? 0);
      for (const row of day) out.push(row.request);
    }
    return out.sort((a, b) => b.ts - a.ts || (a.key < b.key ? -1 : 1));
  }
}

/** Reduce requests to at most `cap`, with every day represented. */
export function sampleByDay(requests: readonly ParsedRequest[], cap: number): ParsedRequest[] {
  const counts = new Map<string, number>();
  for (const r of requests) counts.set(r.date, (counts.get(r.date) ?? 0) + 1);
  const sampler = new DaySampler(counts, dayQuotas(counts, cap));
  for (const r of requests) sampler.add(r);
  return sampler.result();
}
