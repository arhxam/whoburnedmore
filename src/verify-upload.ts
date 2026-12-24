import { createHash } from "node:crypto";
import type { VerifyRequestRecord } from "./shared.js";
import { VERIFY_MAX_REQUESTS, type ParsedRequest } from "./native/claude.js";
import { sampleByDay } from "./verify-sample.js";

/** Convert a local scan into the bounded, content-free verification payload.
 *  `partial` says the scan itself left requests out (timed out or sampled). */
export function prepareVerifyUpload(
  requests: ParsedRequest[],
  partial: boolean,
  cap = VERIFY_MAX_REQUESTS,
): { records: VerifyRequestRecord[]; truncated: boolean } {
  const truncated = partial || requests.length > cap;
  const capped = requests.length > cap
    ? sampleByDay(requests, cap)
    : requests.slice().sort((a, b) => b.ts - a.ts);
  const records = capped.map((r) => ({
    date: r.date,
    ts: r.ts,
    tool: "claude",
    model: r.model.trim().slice(0, 128) || "unknown",
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cacheCreationTokens: r.cacheCreationTokens,
    cacheReadTokens: r.cacheReadTokens,
    reqHash: createHash("sha256").update(r.key).digest("hex").slice(0, 32),
  }));
  return { records, truncated };
}
