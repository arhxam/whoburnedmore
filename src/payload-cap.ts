import type { SubmitPayload } from "./shared.js";

/** The API reads at most 5 MiB of JSON per submit. Stay under it with room for
 *  the few short fields added later (device hash, board, org). */
export const MAX_SUBMIT_BYTES = 5 * 1024 * 1024 - 64 * 1024;
const REDUCED_BLOCKS = 1_000;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

/**
 * Shrink a payload that is too big for one request, least important part first:
 * extras, then the Codex correction proof, then the oldest whole days (the
 * server already holds those from earlier syncs). Without this a very long
 * history was refused as a whole. Returns the same object when it already fits.
 */
export function capPayloadBytes(payload: SubmitPayload, maxBytes = MAX_SUBMIT_BYTES): SubmitPayload {
  if (bytes(payload) <= maxBytes) return payload;
  let out: SubmitPayload = { ...payload };
  delete out.sessions;
  if (out.blocks && out.blocks.length > REDUCED_BLOCKS) {
    out.blocks = [...out.blocks].sort((a, b) => b.totalTokens - a.totalTokens).slice(0, REDUCED_BLOCKS);
  }
  if (bytes(out) <= maxBytes) return out;
  delete out.blocks;
  delete out.tools;
  delete out.skills;
  delete out.attributionComplete; // describes the breakdown just removed
  if (bytes(out) <= maxBytes) return out;
  // Must go before any daily row: it authorizes the server to replace a whole
  // Codex day, which is only safe when every row of that day is present.
  delete out.codexReplayPriorScopes;
  delete out.codexReplayTombstoneDates;

  const room = maxBytes - bytes({ ...out, entries: [] });
  const byDate = new Map<string, SubmitPayload["entries"]>();
  for (const entry of out.entries) {
    const day = byDate.get(entry.date);
    if (day) day.push(entry);
    else byDate.set(entry.date, [entry]);
  }
  const kept = new Set<string>();
  let used = 0;
  for (const date of [...byDate.keys()].sort().reverse()) {
    // A day is sent whole or not at all: a partial day would lower its total.
    used += byDate.get(date)!.reduce((sum, entry) => sum + bytes(entry) + 1, 0);
    if (used > room && kept.size > 0) break;
    kept.add(date);
  }
  return { ...out, entries: out.entries.filter((entry) => kept.has(entry.date)) };
}
