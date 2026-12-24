/**
 * How long one run may spend parsing local transcripts. The native readers and
 * the ccusage fallback share this value.
 *
 * With the per-file cache a steady-state run reads only the files that changed,
 * in seconds, so the budget matters while a big history is first being read. It
 * was a fixed 45 s, which a 50k-transcript history could not finish.
 */

/**
 * Default for background sync, and the least any run gets. It was 20s once,
 * which a multi-GB corpus blew on every 15-minute tick; a history too big even
 * for 45s converges over several ticks, because progress is saved between them.
 */
export const NATIVE_READ_BUDGET_MS = 45_000;

/**
 * Default for a run someone started and is watching. It costs an ordinary user
 * nothing, and the `ccusage blocks` pass beside it may already take 180 s.
 */
export const FOREGROUND_READ_BUDGET_MS = 180_000;

/**
 * Ceiling for a background run, and what its Codex pass always gets. After the
 * native read, the Claude and Codex ccusage passes may each use this again, so a
 * run takes up to three times this plus the submit (SUBMIT_TOTAL_MS in api.ts).
 * It has to end before the next 15-minute tick (cron would start a second copy)
 * and before Windows stops the task at 14 minutes.
 */
export const MAX_BACKGROUND_READ_BUDGET_MS = 4 * 60_000;

/** Ceiling for a foreground run, where nothing else is waiting on it. */
export const MAX_READ_BUDGET_MS = 60 * 60_000;

/**
 * The read budget for this run: `WHOBURNEDMORE_READ_BUDGET_MS` when it is a
 * positive whole number, clamped, else the default. The floor is the old fixed
 * budget, because a shorter one makes whole tools drop out of the payload (and
 * `300` is more likely meant as seconds). Callers that don't say are treated as
 * background, the stricter case.
 */
export function readBudgetMs(
  env: NodeJS.ProcessEnv = process.env,
  opts: { background?: boolean } = {},
): number {
  const background = opts.background ?? true;
  const raw = env.WHOBURNEDMORE_READ_BUDGET_MS?.trim() ?? "";
  const configured = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (configured <= 0) return background ? NATIVE_READ_BUDGET_MS : FOREGROUND_READ_BUDGET_MS;
  const max = background ? MAX_BACKGROUND_READ_BUDGET_MS : MAX_READ_BUDGET_MS;
  return Math.min(max, Math.max(NATIVE_READ_BUDGET_MS, configured));
}
