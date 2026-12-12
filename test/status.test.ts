import { describe, expect, it } from "vitest";
import { buildStatusReport, sourceCoverageLines, type StatusInput } from "../src/status.js";

const NOW = 1_700_000_000_000;
const HOUR = 3600 * 1000;

function base(overrides: Partial<StatusInput> = {}): StatusInput {
  return {
    installed: true,
    loaded: true,
    drift: "ok",
    intervalMinutes: 15,
    lastSyncAt: NOW - 5 * 60 * 1000, // 5 min ago (within the 15min cadence)
    now: NOW,
    nodePath: "/opt/homebrew/bin/node",
    nodePathStable: true,
    logPath: "/home/u/.config/whoburnedmore/sync.log",
    ...overrides,
  };
}

describe("buildStatusReport (status command)", () => {
  it("reports a healthy agent as fresh, with no stale warning", () => {
    const out = buildStatusReport(base()).join("\n");
    expect(out).toContain("installed and loaded");
    expect(out).toContain("every 15m");
    expect(out).toMatch(/Fresh/);
    expect(out).not.toContain("dashboard is up to date");
    expect(out).toContain("--dry-run");
    expect(out).not.toMatch(/STALE/);
  });

  it("shows a failed upload even when the previous success is recent", () => {
    for (const lastSyncAt of [null, NOW - 300_000]) {
      const out = buildStatusReport(base({ lastSyncAt, lastSyncFailedAt: NOW - 60_000 })).join("\n");
      expect(out).toContain("upload failed 1m ago");
      expect(out).not.toContain("Fresh");
    }
    expect(buildStatusReport(base({ lastSyncFailedAt: NOW - HOUR })).join("\n")).toContain("Fresh");
  });

  it("warns STALE when the last sync is older than ~2x the interval", () => {
    const out = buildStatusReport(
      base({ lastSyncAt: NOW - 1 * HOUR }), // 1h ago, well past 2×15min
    ).join("\n");
    expect(out).toMatch(/STALE/);
    expect(out).not.toMatch(/✓ Fresh/);
  });

  it("warns STALE when no sync has ever been recorded", () => {
    const out = buildStatusReport(base({ lastSyncAt: null })).join("\n");
    expect(out).toMatch(/STALE/);
    expect(out).toContain("never recorded");
  });

  it("says sync was turned off on purpose after uninstall-sync, not 'run npx whoburnedmore'", () => {
    const off = buildStatusReport(base({ installed: false, loaded: false, optedOut: true })).join("\n");
    expect(off).toContain("install-sync");
    expect(off).not.toContain("run `npx whoburnedmore` to set it up");
    const missing = buildStatusReport(base({ installed: false, loaded: false })).join("\n");
    expect(missing).toContain("run `npx whoburnedmore` to set it up");
  });

  it("flags an agent that is installed but not loaded", () => {
    const out = buildStatusReport(base({ loaded: false })).join("\n");
    expect(out).toContain("NOT loaded");
  });

  it("flags a drifted config as self-repairing on next run", () => {
    const out = buildStatusReport(base({ drift: "drift" })).join("\n");
    expect(out).toMatch(/out of date/);
  });

  it("warns about a version-pinned (unstable) node path", () => {
    const out = buildStatusReport(
      base({
        nodePath: "/opt/homebrew/Cellar/node/25.9.0_2/bin/node",
        nodePathStable: false,
      }),
    ).join("\n");
    expect(out).toMatch(/version-pinned/);
  });
});

describe("dry-run source coverage", () => {
  it("distinguishes an unsupported cloud source, an empty scan and a failed reader", () => {
    const empty = { entries: [], toolsFound: [], codexReadFailed: false, cursorDashboardRead: false };
    const out = sourceCoverageLines(empty).join("\n");
    expect(out).toContain("ChatGPT");
    expect(out).toContain("CODEX_HOME");
    expect(out).toContain("Cursor report unavailable");
    expect(out).not.toContain("0 tokens");
    expect(sourceCoverageLines({ ...empty, codexReadFailed: true }).join("\n")).toContain("Codex CLI reader failed");
    expect(sourceCoverageLines({ ...empty, toolsFound: ["codex"] }).join("\n")).toContain("omitted");
  });

  it("reports only token counts present in the preview and keeps Grok Build separate", () => {
    const row = { date: "2026-06-01", model: "private-model", costUSD: 1, inputTokens: 0,
      outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, origin: "cli" as const, verified: false };
    const entries = [{ ...row, tool: "codex" }, { ...row, tool: "grok", inputTokens: 99 }];
    const coverage = () => sourceCoverageLines({
      entries, toolsFound: [], codexReadFailed: false, cursorDashboardRead: true,
    }).join("\n");
    expect(coverage()).toContain("Codex CLI reports 0 tokens");
    expect(coverage()).toContain("No Grok Bot rows");
    entries.push({ ...row, tool: "grokbot", cacheReadTokens: 12 });
    expect(coverage()).toContain("Grok Bot usage included");
    expect(coverage()).not.toContain("private-model");
  });
});

describe("buildStatusReport — version staleness", () => {
  it("shows the CLI version and warns when a newer one is known", () => {
    const out = buildStatusReport(
      base({ currentVersion: "0.9.27", latestVersion: "0.9.28" }),
    ).join("\n");
    expect(out).toContain("• CLI: v0.9.27");
    expect(out).toContain("v0.9.28 is out");
    expect(out).toContain("pinned");
    expect(out).toContain("npx whoburnedmore@latest");
  });

  it("stays quiet when up to date or when nothing is known", () => {
    const current = buildStatusReport(
      base({ currentVersion: "0.9.28", latestVersion: "0.9.28" }),
    ).join("\n");
    expect(current).toContain("• CLI: v0.9.28");
    expect(current).not.toContain("is out");

    const unknown = buildStatusReport(
      base({ currentVersion: "0.9.28", latestVersion: null }),
    ).join("\n");
    expect(unknown).not.toContain("is out");

    // No background job (or sync turned off): nothing is pinned, so no notice.
    const notInstalled = buildStatusReport(
      base({ installed: false, currentVersion: "0.9.27", latestVersion: "0.9.28" }),
    ).join("\n");
    expect(notInstalled).not.toContain("is out");
    const optedOut = buildStatusReport(
      base({ optedOut: true, currentVersion: "0.9.27", latestVersion: "0.9.28" }),
    ).join("\n");
    expect(optedOut).not.toContain("is out");

    // Older inputs without version fields render exactly as before.
    const legacy = buildStatusReport(base()).join("\n");
    expect(legacy).not.toContain("• CLI:");
  });
});
