import { MAX_CLAUDE_REQUEST_BYTES } from "./native/claude.js";
import type { JsonlReadFailure } from "./native/jsonl-stream.js";

/** Explain a failed read without exposing local paths or raw parser errors. */
export function verifyReadFailureLines(reason: JsonlReadFailure): [string, string] {
  const causes = {
    "request-budget": `Your Claude Code request history exceeds the ${MAX_CLAUDE_REQUEST_BYTES / 1024 ** 2} MiB memory limit for verification`,
    "scratch": "Verification could not use temporary storage",
    "too-large": "A single line in your Claude Code logs exceeds the size limit",
    "unreadable": "We could not read a Claude Code log file",
    "permission-denied": "You don't have permission to read some Claude Code logs",
    "timed-out": "Reading your Claude Code logs took longer than the time limit",
  };
  const hint = reason === "timed-out"
    ? "Try again when the machine is idle, or file a written appeal at whoburnedmore.com/appeal."
    : "You can file a written appeal at whoburnedmore.com/appeal.";
  return [`${causes[reason]}, so nothing was sent.`, reason === "scratch"
    ? "Check free space and permissions in your temporary directory, then retry."
    : hint];
}
