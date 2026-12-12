import { createHash } from "node:crypto";
import type { VerifyRequestRecord } from "./shared.js";
import { MAX_CLAUDE_REQUEST_BYTES, type ParsedRequest } from "./native/claude.js";
import type { JsonlReadFailure } from "./native/jsonl-stream.js";

/** Explain a failed read without exposing local paths or raw parser errors. */
export function verifyReadFailureLines(reason: JsonlReadFailure): [string, string] {
  const causes = {
    "request-budget": `Your Claude Code request history exceeds the ${MAX_CLAUDE_REQUEST_BYTES / 1024 ** 2} MiB memory limit for verification`,
    "too-large": "A single line in your Claude Code logs exceeds the size limit",
    "unreadable": "We could not read a Claude Code log file",
    "permission-denied": "You don't have permission to read some Claude Code logs",
    "timed-out": "Reading your Claude Code logs took longer than the time limit",
  };
  const hint = reason === "timed-out"
    ? "Try again when the machine is idle, or file a written appeal at whoburnedmore.com/appeal."
    : "You can file a written appeal at whoburnedmore.com/appeal.";
  return [`${causes[reason]}, so nothing was sent.`, hint];
}

/** Convert a local scan into the bounded, content-free verification payload. */
export function prepareVerifyUpload(
  requests: ParsedRequest[],
  scanIncomplete: boolean,
  cap = 50_000,
): { records: VerifyRequestRecord[]; truncated: boolean } {
  const sorted = requests.slice().sort((a, b) => b.ts - a.ts);
  const truncated = scanIncomplete || sorted.length > cap;
  const capped = sorted.length > cap ? sorted.slice(0, cap) : sorted;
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
