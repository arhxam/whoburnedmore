import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { createInterface } from "node:readline";
import type { ParsedRequest } from "./claude.js";

export class VerificationMemoryError extends Error {}

/** Temporary content-free request storage for verification histories. */
export class VerificationStore {
  private readonly directory = mkdtempSync(join(tmpdir(), "wbm-verify-"));
  private readonly buckets = new Set<string>();
  private ordinal = 0;

  constructor(private readonly tokens: (request: ParsedRequest) => number) {}

  add(request: ParsedRequest): void {
    const bucket = createHash("sha256").update(request.key).digest("hex").slice(0, 2);
    const path = join(this.directory, bucket);
    appendFileSync(path, JSON.stringify({ request, ordinal: this.ordinal++ }) + "\n", { mode: 0o600 });
    this.buckets.add(path);
  }

  async newest(limit: number, deadline: number, now: () => number): Promise<ParsedRequest[]> {
    type Entry = { request: ParsedRequest; ordinal: number };
    let selected: Entry[] = [];
    const compare = (a: Entry, b: Entry) => b.request.ts - a.request.ts || a.ordinal - b.ordinal;
    for (const path of this.buckets) {
      const records = new Map<string, Entry>();
      let retainedBytes = 0;
      const size = (entry: Entry) => 256 + 2 * (
        entry.request.key.length + entry.request.model.length + entry.request.date.length
      );
      const input = createReadStream(path, { encoding: "utf8" });
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (now() > deadline) throw new Error("Verification collection timed out");
          const entry: Entry = JSON.parse(line);
          const previous = records.get(entry.request.key);
          if (!previous || this.tokens(entry.request) > this.tokens(previous.request)) {
            retainedBytes += size(entry) - (previous ? size(previous) : 0);
            if (retainedBytes > 16 * 1024 * 1024) throw new VerificationMemoryError();
          }
          if (!previous) records.set(entry.request.key, entry);
          else if (this.tokens(entry.request) > this.tokens(previous.request)) {
            records.set(entry.request.key, { request: entry.request, ordinal: previous.ordinal });
          }
        }
      } finally {
        const closed = finished(input, { cleanup: true }).catch(() => undefined);
        lines.close();
        input.destroy();
        await closed;
      }
      selected = selected.concat([...records.values()]).sort(compare).slice(0, limit);
      if (selected.reduce((bytes, entry) => bytes + size(entry), 0) > 64 * 1024 * 1024) {
        throw new VerificationMemoryError();
      }
    }
    return selected.map(entry => entry.request);
  }

  close(): void {
    rmSync(this.directory, { recursive: true, force: true });
  }
}
