import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaySampler, dayQuotas } from "../verify-sample.js";
import type { ParsedRequest } from "./claude.js";

export class VerificationMemoryError extends Error {}
export class VerificationStorageError extends Error {}

/** Deduped requests held in memory before anything is written to disk. */
const SPILL_BYTES = 32 * 1024 * 1024;
const MAX_GROUP_BYTES = 16 * 1024 * 1024;
const MAX_SELECTED_BYTES = 64 * 1024 * 1024;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

type Entry = { request: ParsedRequest };

const size = (r: ParsedRequest) => 256 + 2 * (r.key.length + r.model.length + r.date.length);

/** Content-free request storage for `verify`. Requests stay in memory until the
 * deduped set passes `spillBytes`; only larger histories are partitioned into
 * private temporary files, one batch at a time. */
export class VerificationStore {
  private directory: string | undefined;
  private pending = new Map<string, Entry>();
  private pendingBytes = 0;
  private readonly buckets = new Set<string>();

  constructor(
    private readonly tokens: (request: ParsedRequest) => number,
    private readonly spillBytes = SPILL_BYTES,
  ) {}

  /** Keep the highest-token copy of each key. Returns the growth in retained bytes. */
  private keepLargest(into: Map<string, Entry>, entry: Entry): number {
    const previous = into.get(entry.request.key);
    if (previous && this.tokens(entry.request) <= this.tokens(previous.request)) return 0;
    into.set(entry.request.key, entry);
    return size(entry.request) - (previous ? size(previous.request) : 0);
  }

  add(request: ParsedRequest): void {
    this.pendingBytes += this.keepLargest(this.pending, { request });
    if (this.pendingBytes > this.spillBytes) this.spill();
  }

  private spill(): void {
    const batches = new Map<string, string[]>();
    for (const entry of this.pending.values()) {
      const bucket = createHash("sha256").update(entry.request.key).digest("hex").slice(0, 2);
      const lines = batches.get(bucket);
      if (lines) lines.push(JSON.stringify(entry));
      else batches.set(bucket, [JSON.stringify(entry)]);
    }
    try {
      if (!this.directory) {
        this.directory = mkdtempSync(join(tmpdir(), "wbm-verify-"));
        // The default signal action skips `finally`, which would leave the files behind.
        for (const signal of SIGNALS) process.once(signal, this.onSignal);
      }
      for (const [bucket, lines] of batches) {
        const path = join(this.directory, bucket);
        appendFileSync(path, lines.join("\n") + "\n", { mode: 0o600 });
        this.buckets.add(path);
      }
    } catch (error) {
      throw new VerificationStorageError("Could not write temporary verification files", { cause: error });
    }
    this.pending = new Map();
    this.pendingBytes = 0;
  }

  /** The deduped requests, one group at a time. A request's copies all share a
   *  group, so only one group has to fit in memory. */
  private async *groups(deadline: number, now: () => number): AsyncGenerator<Iterable<Entry>> {
    if (!this.directory) {
      yield this.pending.values();
      return;
    }
    for (const path of this.buckets) {
      if (now() > deadline) throw new Error("Verification collection timed out");
      const records = new Map<string, Entry>();
      let retainedBytes = 0;
      // Split on "\n" only: readline also breaks on U+2028/U+2029, which JSON leaves raw.
      for (const line of (await readFile(path, "utf8")).split("\n")) {
        if (!line) continue;
        retainedBytes += this.keepLargest(records, JSON.parse(line) as Entry);
        if (retainedBytes > MAX_GROUP_BYTES) throw new VerificationMemoryError();
      }
      yield records.values();
    }
  }

  /** At most `limit` requests, newest first, with every day represented (see
   *  verify-sample.ts). `total` is how many there were to choose from. */
  async sample(
    limit: number,
    deadline: number,
    now: () => number,
  ): Promise<{ requests: ParsedRequest[]; total: number }> {
    if (this.directory) this.spill();
    const counts = new Map<string, number>();
    let total = 0;
    for await (const group of this.groups(deadline, now)) {
      for (const { request } of group) {
        counts.set(request.date, (counts.get(request.date) ?? 0) + 1);
        total += 1;
      }
    }
    const sampler = new DaySampler(counts, dayQuotas(counts, limit));
    for await (const group of this.groups(deadline, now)) {
      for (const { request } of group) sampler.add(request);
    }
    const requests = sampler.result();
    if (requests.reduce((bytes, r) => bytes + size(r), 0) > MAX_SELECTED_BYTES) {
      throw new VerificationMemoryError();
    }
    return { requests, total };
  }

  private readonly onSignal = (signal: NodeJS.Signals): void => {
    try {
      this.close();
    } finally {
      process.kill(process.pid, signal);
    }
  };

  close(): void {
    for (const signal of SIGNALS) process.removeListener(signal, this.onSignal);
    if (this.directory) rmSync(this.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
