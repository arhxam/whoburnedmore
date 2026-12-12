import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VerifyRequestRecord } from "../shared.js";
import type { ParsedRequest } from "./claude.js";
import { readJsonlStream, JsonlConsumerError, type JsonlReadFailure } from "./jsonl-stream.js";

const VERIFY_LIMIT = 50_000;
type Candidate = { record: VerifyRequestRecord; order: number; tokens: number };
const newest = (a: Candidate, b: Candidate) => b.record.ts - a.record.ts || a.order - b.order;
const size = ({ record }: Candidate) => 256 + 2 * (record.reqHash.length + record.model.length + record.date.length);

/** Project to the existing wire fields before retaining or spilling anything. */
export function verifyRecord(r: ParsedRequest): VerifyRequestRecord {
  const model = r.model.trim().slice(0, 128) || "unknown";
  return {
    date: r.date,
    ts: r.ts,
    tool: "claude",
    // V8 can keep the entire source alive behind a slice. Copy just the
    // bounded UTF-16 code units, including when only whitespace was removed.
    model: Buffer.from(model, "utf16le").toString("utf16le"),
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cacheCreationTokens: r.cacheCreationTokens,
    cacheReadTokens: r.cacheReadTokens,
    reqHash: createHash("sha256").update(r.key).digest("hex").slice(0, 32),
  };
}

/**
 * A higher-token copy can move a request backwards in time, so evicting old
 * keys during the scan can silently select the wrong sample. Once over the
 * upload cap, group by hash prefix in private scratch files. Resolve each key
 * exactly once, keeping only the newest winners across completed partitions.
 */
export class VerifyRequests {
  private readonly byId = new Map<string, Candidate>();
  private bytes = 0;
  private order = 0;
  private dir?: string;
  private readonly buffers = new Map<string, { text: string; count: number }>();

  constructor(private readonly maxBytes: number, private readonly limit = VERIFY_LIMIT) {}

  private retain(row: Candidate): void {
    const key = row.record.reqHash;
    const prev = this.byId.get(key);
    if (prev && prev.tokens >= row.tokens) return;
    if (prev) row.order = prev.order; // Stable ties use first appearance, even on replacement.
    this.bytes += size(row) - (prev ? size(prev) : 0);
    if (this.bytes > this.maxBytes) throw new JsonlConsumerError("request-budget");
    this.byId.set(key, row);
  }

  add(request: ParsedRequest, tokens: number): void {
    const row = { record: verifyRecord(request), tokens, order: this.order++ };
    if (!this.dir && (this.byId.size < this.limit || this.byId.has(row.record.reqHash))) {
      this.retain(row);
      return;
    }
    try {
      if (!this.dir) {
        this.dir = mkdtempSync(join(tmpdir(), "wbm-verify-"));
        for (const old of this.byId.values()) this.spill(old);
        this.byId.clear();
        this.bytes = 0;
      }
      this.spill(row);
    } catch {
      // A scratch write failure must never be skipped as a denied transcript.
      throw new JsonlConsumerError("scratch");
    }
  }

  private spill(row: Candidate): void {
    const prefix = row.record.reqHash.slice(0, 2);
    const buf = this.buffers.get(prefix) ?? { text: "", count: 0 };
    buf.text += JSON.stringify(row) + "\n";
    buf.count++;
    this.buffers.set(prefix, buf);
    if (buf.text.length >= 8192) this.flush(prefix);
  }

  private flush(prefix: string): void {
    const buf = this.buffers.get(prefix);
    if (!buf?.text) return;
    appendFileSync(join(this.dir!, prefix), buf.text, { mode: 0o600 });
    buf.text = "";
  }

  async finish(deadline: number, now: () => number): Promise<
    { requests: VerifyRequestRecord[]; truncated: boolean } | { reason: JsonlReadFailure }
  > {
    const winners = [...this.byId.values()].sort(newest);
    if (this.dir) {
      for (const [prefix, buf] of this.buffers) {
        if (now() > deadline) return { reason: "timed-out" };
        this.flush(prefix);
        let count = 0;
        const read = await readJsonlStream(join(this.dir, prefix), (line) => {
          this.retain(JSON.parse(line));
          count++;
        }, { deadline, now, maxLineBytes: 4096 });
        if (!read.ok && (read.reason === "timed-out" || read.reason === "request-budget")) return { reason: read.reason };
        if (!read.ok || count !== buf.count) return { reason: "scratch" };
        for (const row of this.byId.values()) winners.push(row);
        this.byId.clear();
        winners.sort(newest);
        winners.length = Math.min(winners.length, this.limit);
        this.bytes = winners.reduce((sum, r) => sum + size(r), 0);
      }
    }
    if (now() > deadline) return { reason: "timed-out" };
    return { requests: winners.map(r => r.record), truncated: !!this.dir };
  }

  close(): void {
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
  }
}
