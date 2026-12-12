import {
  autoSyncDrift,
  autoSyncInstalled,
  autoSyncLoaded,
  CLI_VERSION,
  resolveNodePath,
  SYNC_INTERVAL_MINUTES,
  syncIntervalLabel,
  syncLogPath,
  type DriftState,
} from "./autosync.js";
import { loadConfig } from "./config.js";
import type { CollectResult } from "./collect.js";
import { isNewerVersion, readLatestVersionCacheSync, updateNoticeLines } from "./version-check.js";

export interface StatusInput {
  installed: boolean;
  loaded: boolean;
  drift: DriftState;
  intervalMinutes: number;
  lastSyncAt: number | null;
  lastSyncFailedAt?: number;
  now: number;
  nodePath: string;
  /** Stable (survives `brew upgrade node`) vs a version-pinned Cellar path. */
  nodePathStable: boolean;
  logPath: string;
  /** The user turned background sync off with `uninstall-sync`. */
  optedOut?: boolean;
  /** Version of the CLI building this report. */
  currentVersion?: string;
  /** Newest version the registry check knows about (null when never checked). */
  latestVersion?: string | null;
}

function ago(ms: number): string {
  const mins = Math.round(ms / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

/**
 * Build the `status` report as plain lines (no color), so it's unit-testable.
 * Data is considered STALE when there's no recorded sync yet, or the last sync is
 * older than ~2× the configured interval (one missed tick is normal; two is not).
 */
export function buildStatusReport(s: StatusInput): string[] {
  const lines: string[] = [];
  lines.push("  whoburnedmore — background sync status");
  lines.push("");

  lines.push(
    s.installed
      ? `  • Background agent: installed${s.loaded ? " and loaded" : " but NOT loaded with the scheduler"}`
      : s.optedOut
        ? "  • Background agent: off (turned off with `uninstall-sync`) — run `npx whoburnedmore install-sync` to turn it back on"
        : "  • Background agent: NOT installed — run `npx whoburnedmore` to set it up",
  );
  if (s.installed && s.drift !== "ok") {
    lines.push(
      "    ↳ config is out of date — it will self-repair on your next run",
    );
  }
  lines.push(`  • Interval: every ${syncIntervalLabel(s.intervalMinutes)}`);

  if (s.currentVersion) {
    lines.push(`  • CLI: v${s.currentVersion}`);
    // The notice is about the pinned background job, so only show it when one
    // is installed and switched on.
    if (
      s.installed &&
      !s.optedOut &&
      s.latestVersion &&
      isNewerVersion(s.currentVersion, s.latestVersion)
    ) {
      // The pinned background agent never follows `latest` on its own — say so
      // plainly, or the user reasonably assumes auto-sync means auto-updated.
      lines.push(...updateNoticeLines(s.currentVersion, s.latestVersion));
    }
  }

  const staleAfterMs = s.intervalMinutes * 2 * 60 * 1000;
  if (s.lastSyncFailedAt !== undefined && (s.lastSyncAt === null || s.lastSyncFailedAt > s.lastSyncAt)) {
    lines.push(`  ⚠ Last upload failed ${ago(s.now - s.lastSyncFailedAt)}. Check the sync log below.`);
    lines.push(`  • Last successful upload: ${s.lastSyncAt === null ? "never recorded" : ago(s.now - s.lastSyncAt)}`);
  } else if (s.lastSyncAt === null) {
    lines.push("  • Last sync: never recorded");
    lines.push("  ⚠ STALE: no successful sync recorded yet — run `npx whoburnedmore`");
  } else {
    const age = s.now - s.lastSyncAt;
    lines.push(`  • Last sync: ${ago(age)}`);
    if (age > staleAfterMs) {
      lines.push(
        `  ⚠ STALE: last sync was over ${syncIntervalLabel(s.intervalMinutes * 2)} ago — your dashboard may be behind. Run \`npx whoburnedmore\`.`,
      );
    } else {
      lines.push("  ✓ Fresh — this machine uploaded usage recently.");
    }
  }

  lines.push("  • Check which sources are included with `npx whoburnedmore --dry-run`.");
  lines.push(`  • Node: ${s.nodePath}`);
  if (!s.nodePathStable) {
    lines.push(
      "    ⚠ that node path is version-pinned and may break on a node upgrade — a run will re-point it to a stable path",
    );
  }
  lines.push(`  • Log: ${s.logPath}`);
  return lines;
}

/** Describe only the final preview. Empty or unavailable sources have unknown usage. */
export function sourceCoverageLines(
  { entries, toolsFound, codexReadFailed, cursorDashboardRead }: Pick<
    CollectResult, "entries" | "toolsFound" | "codexReadFailed" | "cursorDashboardRead"
  >,
): string[] {
  function describe(tool: string, name: string, missing: string): string {
    const rows = entries.filter(e => e.tool === tool);
    if (rows.length === 0) {
      return toolsFound.includes(tool) ? `${name} rows were omitted from the preview.` : missing;
    }
    const hasTokens = rows.some(e => e.inputTokens || e.outputTokens || e.cacheCreationTokens || e.cacheReadTokens);
    return hasTokens ? `${name} usage included.` : `${name} reports 0 tokens in the preview rows.`;
  }
  return [
    "  Source coverage for this preview",
    "  • ChatGPT and OpenAI dot activity that exists only in the cloud is unsupported.",
    "  • " + describe("codex", "Codex CLI", codexReadFailed
      ? "Codex CLI reader failed. Local usage is unknown."
      : "No Codex CLI rows found. Check sessions and archived_sessions under CODEX_HOME (default ~/.codex)."),
    "  • " + describe("grokbot", "Grok Bot", cursorDashboardRead
      ? "No Grok Bot rows found in the Cursor report. Grok Build is separate."
      : "Grok Bot usage unknown. Cursor report unavailable. Check your Cursor sign-in."),
  ];
}

/** Gather real status inputs from this machine and build the report. */
export function agentStatusReport(now: number = Date.now()): string[] {
  const cfg = loadConfig();
  const nodePath = resolveNodePath();
  const versionCache = readLatestVersionCacheSync();
  return buildStatusReport({
    installed: autoSyncInstalled(),
    loaded: autoSyncLoaded(),
    drift: autoSyncDrift(),
    intervalMinutes: SYNC_INTERVAL_MINUTES,
    lastSyncAt: typeof cfg?.lastSyncAt === "number" ? cfg.lastSyncAt : null,
    lastSyncFailedAt: cfg?.lastSyncFailedAt,
    now,
    nodePath,
    nodePathStable: !nodePath.includes("/Cellar/"),
    logPath: syncLogPath(),
    optedOut: cfg?.autoSyncOptOut === true,
    currentVersion: CLI_VERSION,
    latestVersion: versionCache?.version ?? null,
  });
}
