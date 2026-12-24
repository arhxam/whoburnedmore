import {
  autoSyncDrift,
  autoSyncInstalled,
  autoSyncLoaded,
  autoSyncSupported,
  CLI_VERSION,
  resolveNodePath,
  SYNC_INTERVAL_MINUTES,
  syncIntervalLabel,
  syncLogPath,
  type DriftState,
} from "./autosync.js";
import { loadConfig } from "./config.js";
import { isNewerVersion, readLatestVersionCacheSync, updateNoticeLines } from "./version-check.js";

export interface StatusInput {
  /** False where we have no scheduler to install into (Android). Default true. */
  supported?: boolean;
  installed: boolean;
  loaded: boolean;
  drift: DriftState;
  intervalMinutes: number;
  lastSyncAt: number | null;
  /** Agents the last sync could not read, and so left out. */
  lastSyncMissing?: string[];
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
      : s.supported === false
        ? "  • Background agent: not available on this system — keep `npx whoburnedmore daemon` running instead"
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
  if (s.lastSyncAt === null) {
    lines.push("  • Last sync: never recorded");
    lines.push("  ⚠ STALE: no successful sync recorded yet — run `npx whoburnedmore`");
  } else {
    const age = s.now - s.lastSyncAt;
    lines.push(`  • Last sync: ${ago(age)}`);
    if (age > staleAfterMs) {
      lines.push(
        `  ⚠ STALE: last sync was over ${syncIntervalLabel(s.intervalMinutes * 2)} ago — your dashboard may be behind. Run \`npx whoburnedmore\`.`,
      );
    } else if (s.lastSyncMissing?.length) {
      lines.push(
        `  ⚠ The last sync left out ${s.lastSyncMissing.join(" and ")}: the local history could not be read in time. Run \`npx whoburnedmore\`, which allows more time.`,
      );
    } else {
      lines.push("  ✓ Fresh — your dashboard is up to date.");
    }
  }

  lines.push(`  • Node: ${s.nodePath}`);
  if (!s.nodePathStable) {
    lines.push(
      "    ⚠ that node path is version-pinned and may break on a node upgrade — a run will re-point it to a stable path",
    );
  }
  lines.push(`  • Log: ${s.logPath}`);
  return lines;
}

/** Gather real status inputs from this machine and build the report. */
export function agentStatusReport(now: number = Date.now()): string[] {
  const cfg = loadConfig();
  const nodePath = resolveNodePath();
  const versionCache = readLatestVersionCacheSync();
  return buildStatusReport({
    supported: autoSyncSupported(),
    installed: autoSyncInstalled(),
    loaded: autoSyncLoaded(),
    drift: autoSyncDrift(),
    intervalMinutes: SYNC_INTERVAL_MINUTES,
    lastSyncAt: typeof cfg?.lastSyncAt === "number" ? cfg.lastSyncAt : null,
    lastSyncMissing: cfg?.lastSyncMissing,
    now,
    nodePath,
    nodePathStable: !nodePath.includes("/Cellar/"),
    logPath: syncLogPath(),
    optedOut: cfg?.autoSyncOptOut === true,
    currentVersion: CLI_VERSION,
    latestVersion: versionCache?.version ?? null,
  });
}
