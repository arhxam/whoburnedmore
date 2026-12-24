import type { SubmitResponse } from "./shared.js";
import type { IncompleteCodexRead } from "./collect.js";
import type { IncompleteRead } from "./native/claude.js";

export function formatTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

export function formatUSD(n: number): string {
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

/**
 * Strip terminal control bytes (C0, DEL, C1) from any string that came BACK from
 * the server before it is printed. A hostile, compromised, or MITM'd API response
 * (or a user-pointed WHOBURNEDMORE_API) could otherwise embed ANSI/OSC escape
 * sequences — OSC 52 clipboard writes, window-title rewrites, hyperlink spoofing,
 * cursor games — that take effect the moment the line is printed. The background
 * sync prints these unattended every 15 minutes, so escaping at the print
 * boundary matters. Printable text (URLs, handles, codes) is left intact; only the
 * escape bytes are removed.
 */
export function sanitizeServerText(s: string): string {
  // eslint-disable-next-line no-control-regex -- the whole point is to remove control bytes
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/**
 * Post-submit "next steps" for a SIGNED-IN run. The user is already on the
 * leaderboard (no "sign in + add X" funnel), so this just points them at the
 * destination — org board, friends board, or their own profile. Free of usage
 * numbers (the web reviews the burn). Pure + side-effect-free for tests.
 */
export function signedInNextStepLines(result: {
  profileUrl: string;
  boardUrl?: string | null;
  orgBoardUrl?: string | null;
  needsSocial?: boolean | null;
}): string[] {
  if (result.orgBoardUrl) {
    return [
      `  🏢 You're on your team board: ${sanitizeServerText(result.orgBoardUrl)}`,
      "  → Open it to see who burned more.",
    ];
  }
  if (result.boardUrl) {
    const code = result.boardUrl.split("/").filter(Boolean).pop() ?? "";
    // Friends boards rank only publicly listed members, so a member without a
    // social handle has joined but is not shown yet — say exactly that.
    if (result.needsSocial) {
      return [
        `  🤝 You joined the board: ${sanitizeServerText(result.boardUrl)}`,
        "  → You'll show up on it once you're on the public leaderboard:",
        `  → add a social handle (X, GitHub, or Instagram) on your dashboard: ${sanitizeServerText(result.profileUrl)}`,
      ];
    }
    return [
      `  🤝 You're on the board: ${sanitizeServerText(result.boardUrl)}`,
      "  → Open it to see who burned more.",
      `  → Get a friend on it — have them run: npx whoburnedmore --board=${sanitizeServerText(code)}`,
    ];
  }
  // Signed in but not on the public board yet — the ONLY thing missing is a
  // social handle. Say so plainly instead of implying they already rank.
  if (result.needsSocial) {
    return [
      `  Your dashboard: ${sanitizeServerText(result.profileUrl)}`,
      "  → You're synced, but not on the public leaderboard yet.",
      "  → Add a social handle (X, GitHub, or Instagram) on your dashboard to appear.",
    ];
  }
  return [
    `  Your dashboard: ${sanitizeServerText(result.profileUrl)}`,
    "  → Open it to see your rank and share your profile.",
  ];
}

/**
 * The submit API joins a board/org only when the code (and org password) are
 * right, and otherwise just leaves the field out of its reply — so a typo'd
 * code, wrong --pass or missing --pass used to look exactly like success.
 * Compare what the user asked for with what the server confirmed.
 */
export function scopeWarningLines(
  requested: { board?: string; org?: string; orgCode?: string },
  result: { boardUrl?: string | null; orgBoardUrl?: string | null },
): string[] {
  const lines: string[] = [];
  if (requested.board && !result.boardUrl) {
    lines.push(
      `  ! Didn't join friends board "${sanitizeServerText(requested.board)}" — check the code (your usage still synced).`,
    );
  }
  if (requested.org && !result.orgBoardUrl) {
    lines.push(
      requested.orgCode
        ? `  ! Didn't join org "${sanitizeServerText(requested.org)}" — check the org name and the --pass code (your usage still synced).`
        : `  ! Didn't join org "${sanitizeServerText(requested.org)}" — it may need a password: add --pass=CODE from your org's page (your usage still synced).`,
    );
  }
  return lines;
}

/**
 * One line telling the user what the sync achieved: the account total the
 * server now holds, their all-time rank (only when they are publicly listed,
 * so it can't contradict a "not on the board yet" message), and how many days
 * this sync covered.
 */
export function syncSummaryLine(
  result: { totalTokens?: number | null; rank?: number | null; listed?: boolean | null },
  entries: ReadonlyArray<{ date: string }>,
): string | null {
  if (typeof result.totalTokens !== "number" || !Number.isFinite(result.totalTokens)) return null;
  const days = new Set(entries.map((e) => e.date)).size;
  const parts = [`${formatTokens(result.totalTokens)} tokens on your account`];
  if (result.listed && typeof result.rank === "number" && result.rank > 0) {
    parts.push(`#${result.rank} all-time`);
  }
  if (days > 0) parts.push(`this sync covered ${days} day${days === 1 ? "" : "s"}`);
  return `  ${parts.join(" · ")}`;
}

/** "read 17,551 of 50,965 transcripts", or a plain failure when nothing was counted. */
function claudeReadProgress(read: IncompleteRead): string {
  const n = (value: number) => value.toLocaleString("en-US");
  return read.filesTotal > 0
    ? `read ${n(read.filesReady)} of ${n(read.filesTotal)} transcripts`
    : "its transcripts could not be read";
}

/**
 * Tell the user that Claude Code is missing from this run. Without this a
 * history too big for one read looked exactly like a complete sync.
 */
export function incompleteClaudeLines(read: IncompleteRead): string[] {
  const lines = [
    `  ⚠ Claude Code usage is NOT included in this run: ${claudeReadProgress(read)}.`,
    "    Partial totals are never sent, so Claude numbers already on your page stay as they are.",
  ];
  if (read.outOfTime) {
    lines.push(
      "    Run again to continue where this left off. To read more per run, set WHOBURNEDMORE_READ_BUDGET_MS (milliseconds, e.g. 1200000 for 20 minutes).",
    );
  }
  if (read.failed.length > 0) {
    lines.push(
      `    ${read.failed.length.toLocaleString("en-US")} could not be read, e.g. ${sanitizeServerText(read.failed[0]!)}`,
    );
  }
  return lines;
}

/** The same notice as one line for the background log (no local paths). */
export function incompleteClaudeLogLine(read: IncompleteRead, now: Date = new Date()): string {
  const next = read.outOfTime
    ? "the next sync continues from here"
    : "run `npx whoburnedmore --dry-run` for details";
  return `[${now.toISOString()}] Claude Code usage not sent: ${claudeReadProgress(read)}; ${next}`;
}

/** Tell the user that Codex is missing from this run (see incompleteClaudeLines). */
export function incompleteCodexLines(read: IncompleteCodexRead): string[] {
  return [
    `  ⚠ Codex usage is NOT included in this run: ${codexReadProblem(read)}.`,
    "    Codex numbers already on your page stay as they are.",
    read.timedOut
      ? "    Run again when the machine is idle. To allow more time, set WHOBURNEDMORE_READ_BUDGET_MS (milliseconds, e.g. 1200000 for 20 minutes)."
      : "    Run again; if it keeps happening, `npx ccusage@latest codex daily` shows the error.",
  ];
}

/** The same notice as one line for the background log. */
export function incompleteCodexLogLine(read: IncompleteCodexRead, now: Date = new Date()): string {
  return `[${now.toISOString()}] Codex usage not sent: ${codexReadProblem(read)}; the next sync tries again`;
}

function codexReadProblem(read: IncompleteCodexRead): string {
  return read.timedOut
    ? "its session history took too long to read"
    : "its session history could not be read";
}

/** "2026-12-01, 2026-12-02", shortened when there are many. */
function dayList(dates: readonly string[], max = 10): string {
  const shown = dates.slice(0, max).map((d) => sanitizeServerText(String(d))).join(", ");
  return dates.length > max ? `${shown} and ${dates.length - max} more` : shown;
}

/**
 * Days of this sync that don't count in full right now, and what that means.
 * `notice` lines matter to the user; `detail` lines are background, and the
 * older-days one can come back on every sync.
 */
export function dayStatusLines(
  result: Pick<
    SubmitResponse,
    "pendingApproval" | "quarantinedDates" | "rejectedDates" | "frozenDates"
  >,
): Array<{ tone: "notice" | "detail"; text: string }> {
  const lines: Array<{ tone: "notice" | "detail"; text: string }> = [];
  const add = (dates: string[] | undefined, title: (days: string) => string, detail: string) => {
    if (!Array.isArray(dates) || dates.length === 0) return;
    lines.push({ tone: "notice", text: `  ${title(dayList(dates))}` }, { tone: "detail", text: `  ${detail}` });
  };
  add(
    result.pendingApproval,
    (days) => `Waiting for a review: ${days}`,
    "Very large days are checked by a person before they count on the leaderboard. Your numbers are saved. A short note at whoburnedmore.com/appeal speeds it up.",
  );
  add(
    result.quarantinedDates,
    (days) => `Not on the leaderboard for now: ${days}`,
    "These days look very different from your others. Your data is kept, not deleted; ask for a review at whoburnedmore.com/appeal to have them restored.",
  );
  add(
    result.rejectedDates,
    (days) => `Left out: ${days}`,
    "A day is left out when it is above 100B tokens or $100k, or dated in the future (check this machine's clock). Everything else synced.",
  );
  if (Array.isArray(result.frozenDates) && result.frozenDates.length > 0) {
    const n = result.frozenDates.length;
    lines.push({
      tone: "detail",
      text: `  ${n === 1 ? "1 older day keeps its" : `${n} older days keep their`} stored total: days more than 7 days old no longer change (${dayList(result.frozenDates, 3)}).`,
    });
  }
  return lines;
}
