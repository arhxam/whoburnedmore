/**
 * Real-time proof (rubric item 6): spawn the ACTUAL compiled sidecar binary
 * against temp fixture dirs, append a Claude transcript line, and require an
 * updated snapshot event on stdout within 5 seconds of the append.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseEvent, type Event, type Summary } from "../src/protocol.js";

const BIN = join(__dirname, "..", "dist", "burnbar-sidecar");
const CCUSAGE = join(
  realpathSync(join(__dirname, "..", "..", "node_modules", "ccusage")),
  "..",
  "@ccusage",
  `ccusage-${process.platform}-${process.arch}`,
  "bin",
  "ccusage",
);

function claudeLine(requestId: string, tokens: number): string {
  return (
    JSON.stringify({
      timestamp: new Date().toISOString(),
      requestId,
      message: {
        id: `msg_${requestId}`,
        model: "claude-fable-5",
        usage: { input_tokens: tokens, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }) + "\n"
  );
}

function codexLines(tokens: number): string {
  const timestamp = new Date().toISOString();
  return [
    JSON.stringify({
      timestamp,
      type: "session_meta",
      payload: { id: "live-session", model: "gpt-5-codex", model_provider: "openai" },
    }),
    codexTokenLine(tokens, timestamp).trimEnd(),
  ].join("\n") + "\n";
}

function codexTokenLine(tokens: number, timestamp = new Date().toISOString()): string {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: {
          input_tokens: tokens,
          cached_input_tokens: 0,
          output_tokens: 10,
        },
      },
    },
  }) + "\n";
}

function codexRateLimitLine(percent: number, resetsAt: number): string {
  return JSON.stringify({
    timestamp: new Date().toISOString(),
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        limit_id: "codex",
        plan_type: "pro",
        primary: { used_percent: percent, window_minutes: 10080, resets_at: resetsAt },
        secondary: null,
      },
    },
  }) + "\n";
}

/** Deterministic parser stand-in for the directory-discovery test. Replay
 * correctness against the real bundled binary is covered in collector.test and
 * packages/cli/test/ccusage-codex-replay.test; this test is specifically about
 * a watch process noticing a sessions tree that did not exist at launch.
 * Daily reports use the local calendar date, matching real ccusage and the
 * sidecar summarizer even when local and UTC dates differ. */
function fakeCodexParser(root: string): string {
  const file = join(root, "fake-ccusage.cjs");
  writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
if (process.argv[2] !== "codex") {
  process.stdout.write(JSON.stringify({ daily: [] }));
  process.exit(0);
}
let latest = null;
const walk = (dir) => {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const target = path.join(dir, name);
    const stat = fs.statSync(target);
    if (stat.isDirectory()) walk(target);
    else if (name.endsWith(".jsonl")) {
      for (const line of fs.readFileSync(target, "utf8").trim().split("\\n")) {
        try {
          const parsed = JSON.parse(line);
          const usage = parsed?.payload?.info?.total_token_usage;
          if (usage) latest = usage;
        } catch {}
      }
    }
  }
};
walk(process.env.CODEX_HOME || "");
const daily = latest ? [{
  date: new Date().toLocaleDateString("en-CA"),
  totalCost: 0,
  modelBreakdowns: [{
    modelName: "gpt-5-codex",
    inputTokens: latest.input_tokens || 0,
    outputTokens: latest.output_tokens || 0,
    cacheCreationTokens: 0,
    cacheReadTokens: latest.cached_input_tokens || 0,
    cost: 0
  }]
}] : [];
process.stdout.write(JSON.stringify({ daily }));
`,
  );
  chmodSync(file, 0o755);
  return file;
}

describe("watch mode real-time integration", () => {
  let root = "";
  let child: ChildProcess | null = null;

  beforeAll(() => {
    execFileSync("bun", ["build", "--compile", "--outfile", BIN, join(__dirname, "..", "src", "main.ts")], {
      stdio: "ignore",
      timeout: 120_000,
    });
    root = mkdtempSync(join(tmpdir(), "bb-watch-"));
    mkdirSync(join(root, "claude", "projects", "proj"), { recursive: true });
    mkdirSync(join(root, "codex", "sessions", "2026", "08", "02"), { recursive: true });
    writeFileSync(
      join(root, "claude", "projects", "proj", "session-a.jsonl"),
      claudeLine("req_initial", 1000),
    );
  });

  afterAll(async () => {
    await stopChild(child);
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("stops parser children when a one-shot sync is cancelled", { timeout: 30_000 }, async () => {
    const syncRoot = mkdtempSync(join(tmpdir(), "bb-sync-cancel-"));
    const parser = join(syncRoot, "blocking-parser.cjs");
    const pidFile = join(syncRoot, "parser-pid");
    writeFileSync(parser, `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => process.stdout.write('{"daily":[]}'), 60000);
`);
    chmodSync(parser, 0o755);
    const sync = spawn(BIN, ["sync", "--dry-run"], {
      env: {
        ...process.env,
        HOME: syncRoot,
        CLAUDE_CONFIG_DIR: join(syncRoot, "claude"),
        CODEX_HOME: join(syncRoot, "codex"),
        BURNBAR_CACHE_DIR: join(syncRoot, "cache"),
        BURNBAR_CCUSAGE: parser,
        BURNBAR_TOKSCALE: "",
        WHOBURNEDMORE_PRICING_OFFLINE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let parserPid = 0;
    try {
      await waitFor(() => {
        try { parserPid = Number(readFileSync(pidFile, "utf8")); return parserPid > 0; }
        catch { return false; }
      }, 5_000, "sync parser start");
      await stopChild(sync);
      await waitFor(() => {
        try { process.kill(parserPid, 0); return false; }
        catch { return true; }
      }, 2_000, "cancelled sync parser exit");
    } finally {
      await stopChild(sync);
      if (parserPid) { try { process.kill(parserPid, "SIGTERM"); } catch {} }
      rmSync(syncRoot, { recursive: true, force: true });
    }
  });

  it("emits an updated snapshot within 5s of a transcript append", { timeout: 60_000 }, async () => {
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      CODEX_HOME: join(root, "codex"),
      BURNBAR_CACHE_DIR: join(root, "cache"),
      BURNBAR_CCUSAGE: "", // no long tail in the fixture world
      BURNBAR_DEBOUNCE_MS: "300",
      BURNBAR_MIN_COLLECT_GAP_MS: "100",
      HOME: root, // keep vscode/continue readers away from the real machine
    };
    child = spawn(BIN, ["watch"], { env, stdio: ["pipe", "pipe", "pipe"] });

    const snapshots: Summary[] = [];
    let buffer = "";
    const events: Event[] = [];
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        const ev = parseEvent(line);
        if (!ev) continue;
        events.push(ev);
        if (ev.type === "snapshot") snapshots.push(ev.summary);
      }
    });

    // Wait for the initial snapshot (cold collect of the 1000-token fixture).
    await waitFor(() => snapshots.length >= 1, 30_000, "initial snapshot");
    expect(snapshots[0].today.totalTokens).toBe(1010);

    // THE real-time claim: append -> updated snapshot within 5s.
    const appendedAt = Date.now();
    appendFileSync(
      join(root, "claude", "projects", "proj", "session-a.jsonl"),
      claudeLine("req_live", 5000),
    );
    await waitFor(
      () => snapshots.some((s) => s.today.totalTokens === 1010 + 5010),
      5_000,
      "updated snapshot within 5s",
    );
    const elapsed = Date.now() - appendedAt;
    expect(elapsed).toBeLessThan(5_000);

    expect(events.some((e) => e.type === "hello")).toBe(true);
    expect(events.some((e) => e.type === "limits")).toBe(true);
    await stopChild(child);
    child = null;
  });

  it("does not starve live snapshots while a transcript is written continuously", { timeout: 60_000 }, async () => {
    await stopChild(child);
    child = null;
    const liveRoot = mkdtempSync(join(tmpdir(), "bb-watch-continuous-"));
    const projectDir = join(liveRoot, "claude", "projects", "proj");
    mkdirSync(projectDir, { recursive: true });
    const transcript = join(projectDir, "session-live.jsonl");
    writeFileSync(transcript, claudeLine("req_initial", 1000));
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(liveRoot, "claude"),
      CODEX_HOME: join(liveRoot, "missing-codex"),
      BURNBAR_CACHE_DIR: join(liveRoot, "cache"),
      BURNBAR_CCUSAGE: "",
      BURNBAR_DEBOUNCE_MS: "300",
      BURNBAR_MIN_COLLECT_GAP_MS: "100",
      BURNBAR_SLOW_INTERVAL_MS: "600000",
      BURNBAR_WATCH_RESCAN_MS: "600000",
      BURNBAR_NATIVE_POLL_MS: "600000",
      HOME: liveRoot,
    };
    child = spawn(BIN, ["watch"], { env, stdio: ["pipe", "pipe", "pipe"] });

    const snapshots: Summary[] = [];
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const ev = parseEvent(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        if (ev?.type === "snapshot") snapshots.push(ev.summary);
      }
    });
    await waitFor(() => snapshots.length >= 1, 30_000, "initial continuous-write snapshot");
    const initial = snapshots.at(-1)!.today.totalTokens;

    let sequence = 0;
    const writer = setInterval(() => {
      sequence += 1;
      appendFileSync(transcript, claudeLine(`req_stream_${sequence}`, 100));
    }, 100);
    const startedAt = Date.now();
    try {
      await waitFor(
        () => snapshots.some((snapshot) => snapshot.today.totalTokens > initial),
        1_200,
        "snapshot before continuous writes stop",
      );
      expect(Date.now() - startedAt).toBeLessThan(1_200);
    } finally {
      clearInterval(writer);
    }

    await stopChild(child);
    child = null;
    rmSync(liveRoot, { recursive: true, force: true });
  });

  it("does not emit duplicate snapshots for unchanged safety polls", { timeout: 60_000 }, async () => {
    await stopChild(child);
    child = null;
    const idleRoot = mkdtempSync(join(tmpdir(), "bb-watch-idle-dedupe-"));
    const projectDir = join(idleRoot, "claude", "projects", "proj");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "session-idle.jsonl"), claudeLine("req_idle", 1000));
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(idleRoot, "claude"),
      CODEX_HOME: join(idleRoot, "missing-codex"),
      BURNBAR_CACHE_DIR: join(idleRoot, "cache"),
      BURNBAR_CCUSAGE: "",
      BURNBAR_DEBOUNCE_MS: "600000",
      BURNBAR_SLOW_INTERVAL_MS: "600000",
      BURNBAR_WATCH_RESCAN_MS: "600000",
      BURNBAR_NATIVE_POLL_MS: "100",
      HOME: idleRoot,
    };
    child = spawn(BIN, ["watch"], { env, stdio: ["pipe", "pipe", "pipe"] });

    let snapshotCount = 0;
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const ev = parseEvent(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        if (ev?.type === "snapshot") snapshotCount += 1;
      }
    });
    await waitFor(() => snapshotCount >= 1, 30_000, "initial idle snapshot");
    await delay(700);
    expect(snapshotCount).toBe(1);

    await stopChild(child);
    child = null;
    rmSync(idleRoot, { recursive: true, force: true });
  });

  it("emits native usage before a blocked slow tier completes", { timeout: 60_000 }, async () => {
    await stopChild(child);
    child = null;
    const fastRoot = mkdtempSync(join(tmpdir(), "bb-watch-fast-start-"));
    const projectDir = join(fastRoot, "claude", "projects", "proj");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "session-fast.jsonl"), claudeLine("req_fast", 1000));
    const slowParser = join(fastRoot, "slow-ccusage.cjs");
    writeFileSync(
      slowParser,
      `#!/usr/bin/env node
const source = process.argv[2];
const empty = { daily: [] };
if (source === "codex") process.stdout.write(JSON.stringify(empty));
else if (source === "copilot") setTimeout(() => process.stdout.write(JSON.stringify(empty)), 2500);
else if (source === "gemini") setTimeout(() => {
  const payload = { daily: [{
    date: new Date().toLocaleDateString("en-CA"),
    totalCost: 0,
    modelBreakdowns: [{
      modelName: "gemini-test",
      inputTokens: 77,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      cost: 0
    }]
  }] };
  process.stdout.write(JSON.stringify(payload));
}, 2500);
else process.stdout.write(JSON.stringify(empty));
`,
    );
    chmodSync(slowParser, 0o755);
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(fastRoot, "claude"),
      CODEX_HOME: join(fastRoot, "missing-codex"),
      BURNBAR_CACHE_DIR: join(fastRoot, "cache"),
      BURNBAR_CCUSAGE: slowParser,
      BURNBAR_SLOW_INTERVAL_MS: "600000",
      BURNBAR_WATCH_RESCAN_MS: "600000",
      BURNBAR_NATIVE_POLL_MS: "600000",
      HOME: fastRoot,
    };
    child = spawn(BIN, ["watch"], { env, stdio: ["pipe", "pipe", "pipe"] });

    let sawNative = false;
    let sawEnriched = false;
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const ev = parseEvent(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        if (ev?.type === "snapshot" && ev.summary.today.totalTokens === 1010) sawNative = true;
        if (ev?.type === "snapshot" && ev.summary.byToolToday.some((t) => t.tool === "gemini")) {
          sawEnriched = ev.summary.today.totalTokens === 1087;
        }
      }
    });
    const startedAt = Date.now();
    await waitFor(() => sawNative, 2_000, "native snapshot before slow tier");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    await waitFor(() => sawEnriched, 8_000, "slow-tier enrichment after first paint");

    await stopChild(child);
    child = null;
    rmSync(fastRoot, { recursive: true, force: true });
  });

  it("starts live-counting Codex when its sessions directory is created after launch", { timeout: 60_000 }, async () => {
    await stopChild(child);
    child = null;
    const lateRoot = mkdtempSync(join(tmpdir(), "bb-watch-late-codex-"));
    const parser = fakeCodexParser(lateRoot);
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(lateRoot, "missing-claude"),
      CODEX_HOME: join(lateRoot, "codex"),
      BURNBAR_CACHE_DIR: join(lateRoot, "cache"),
      BURNBAR_CCUSAGE: parser,
      BURNBAR_DEBOUNCE_MS: "100",
      BURNBAR_MIN_COLLECT_GAP_MS: "100",
      BURNBAR_SLOW_INTERVAL_MS: "600000",
      BURNBAR_WATCH_RESCAN_MS: "600000",
      BURNBAR_NATIVE_POLL_MS: "100",
      BURNBAR_CODEX_MIN_INTERVAL_MS: "0",
      HOME: lateRoot,
    };
    child = spawn(BIN, ["watch"], { env, stdio: ["pipe", "pipe", "pipe"] });

    const snapshots: Summary[] = [];
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        const ev = parseEvent(line);
        if (ev?.type === "snapshot") snapshots.push(ev.summary);
      }
    });

    await waitFor(() => snapshots.length >= 1, 30_000, "empty initial snapshot");
    expect(snapshots[0].today.totalTokens).toBe(0);

    const liveDir = join(lateRoot, "codex", "sessions", "2026", "08", "08");
    mkdirSync(liveDir, { recursive: true });
    const liveFile = join(liveDir, "rollout-live.jsonl");
    writeFileSync(liveFile, codexLines(7000));

    await waitFor(
      () => snapshots.some((s) => s.today.totalTokens === 7010),
      10_000,
      "new live Codex session snapshot",
    );

    // The rollout remains in the active sessions tree. A later cumulative
    // usage event must replace the live total without waiting for a message to
    // finish or for Codex to move the file into archived_sessions.
    appendFileSync(liveFile, codexTokenLine(9000));
    await waitFor(
      () => snapshots.some((s) => s.today.totalTokens === 9010),
      10_000,
      "updated active Codex rollout snapshot",
    );
    await stopChild(child);
    child = null;
    rmSync(lateRoot, { recursive: true, force: true });
  });

  it("emits Codex limit changes without waiting for the token collector", { timeout: 60_000 }, async () => {
    await stopChild(child);
    child = null;
    const limitRoot = mkdtempSync(join(tmpdir(), "bb-watch-live-limits-"));
    const liveDir = join(limitRoot, "codex", "sessions", "2026", "08", "09");
    mkdirSync(liveDir, { recursive: true });
    const liveFile = join(liveDir, "rollout-live-limits.jsonl");
    const futureReset = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
    writeFileSync(liveFile, codexLines(7000) + codexRateLimitLine(99, futureReset));

    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(limitRoot, "missing-claude"),
      CODEX_HOME: join(limitRoot, "codex"),
      BURNBAR_CACHE_DIR: join(limitRoot, "cache"),
      BURNBAR_CCUSAGE: "",
      // Disable every existing collection trigger. Only the dedicated limits
      // poll is allowed to observe the appended 100% event.
      BURNBAR_DEBOUNCE_MS: "600000",
      BURNBAR_SLOW_INTERVAL_MS: "600000",
      BURNBAR_WATCH_RESCAN_MS: "600000",
      BURNBAR_NATIVE_POLL_MS: "600000",
      BURNBAR_LIMITS_POLL_MS: "100",
      HOME: limitRoot,
    };
    child = spawn(BIN, ["watch"], { env, stdio: ["pipe", "pipe", "pipe"] });

    const percents: number[] = [];
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        const ev = parseEvent(line);
        if (ev?.type === "limits") {
          const percent = ev.limits.codex.secondary?.usedPercent;
          if (percent !== null && percent !== undefined) percents.push(percent);
        }
      }
    });

    await waitFor(() => percents.includes(99), 30_000, "initial Codex limit");
    const appendedAt = Date.now();
    appendFileSync(liveFile, codexRateLimitLine(100, futureReset));
    await waitFor(() => percents.includes(100), 2_000, "live Codex 100% limit");
    expect(Date.now() - appendedAt).toBeLessThan(2_000);

    await stopChild(child);
    child = null;
    rmSync(limitRoot, { recursive: true, force: true });
  });

  it("keeps the last valid Codex limit through a transient missing read", { timeout: 60_000 }, async () => {
    await stopChild(child);
    child = null;
    const limitRoot = mkdtempSync(join(tmpdir(), "bb-watch-limit-lkg-"));
    const liveDir = join(limitRoot, "codex", "sessions", "2026", "08", "10");
    mkdirSync(liveDir, { recursive: true });
    const liveFile = join(liveDir, "rollout-limit-lkg.jsonl");
    const futureReset = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
    writeFileSync(liveFile, codexRateLimitLine(61, futureReset));

    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(limitRoot, "missing-claude"),
      CODEX_HOME: join(limitRoot, "codex"),
      BURNBAR_CACHE_DIR: join(limitRoot, "cache"),
      BURNBAR_CCUSAGE: "",
      BURNBAR_DEBOUNCE_MS: "600000",
      BURNBAR_SLOW_INTERVAL_MS: "600000",
      BURNBAR_WATCH_RESCAN_MS: "600000",
      BURNBAR_NATIVE_POLL_MS: "600000",
      BURNBAR_LIMITS_POLL_MS: "100",
      HOME: limitRoot,
    };
    child = spawn(BIN, ["watch"], { env, stdio: ["pipe", "pipe", "pipe"] });

    const observations: Array<{ present: boolean; percent: number | null }> = [];
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        const ev = parseEvent(line);
        if (ev?.type === "limits") {
          observations.push({
            present: ev.limits.codex.present,
            percent: ev.limits.codex.secondary?.usedPercent ?? null,
          });
        }
      }
    });

    await waitFor(
      () => observations.some((sample) => sample.percent === 61),
      30_000,
      "initial Codex limit",
    );
    const afterValid = observations.length;

    // Active rollouts are routinely moved/replaced while Codex is writing.
    // One poll that sees no readable rate-limit line is not an authoritative
    // reset and must never flash the menu bar back to 0/unavailable.
    rmSync(liveFile);
    await delay(500);
    expect(observations.slice(afterValid).some((sample) => !sample.present)).toBe(false);

    writeFileSync(liveFile, codexRateLimitLine(62, futureReset));
    await waitFor(
      () => observations.some((sample) => sample.percent === 62),
      2_000,
      "restored Codex limit",
    );

    await stopChild(child);
    child = null;
    rmSync(limitRoot, { recursive: true, force: true });
  });

  it("answers an in-process sync request and keeps the parse cache in memory until shutdown", { timeout: 60_000 }, async () => {
    await stopChild(child);
    child = null;
    const syncRoot = mkdtempSync(join(tmpdir(), "bb-watch-sync-"));
    const projectDir = join(syncRoot, "claude", "projects", "proj");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "session.jsonl"), claudeLine("req_sync", 1000));
    const cacheDir = join(syncRoot, "cache");
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(syncRoot, "claude"),
      CODEX_HOME: join(syncRoot, "missing-codex"),
      BURNBAR_CACHE_DIR: cacheDir,
      BURNBAR_CCUSAGE: "",
      BURNBAR_SLOW_INTERVAL_MS: "600000",
      BURNBAR_WATCH_RESCAN_MS: "600000",
      BURNBAR_NATIVE_POLL_MS: "600000",
      WHOBURNEDMORE_CONFIG_DIR: join(syncRoot, "no-config"),
      // Never reach production, even if a regression skips the cancel check.
      WHOBURNEDMORE_API: "http://127.0.0.1:9",
      WHOBURNEDMORE_PRICING_OFFLINE: "1",
      HOME: syncRoot,
    };
    child = spawn(BIN, ["watch"], { env, stdio: ["pipe", "pipe", "pipe"] });
    const events: Event[] = [];
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const ev = parseEvent(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        if (ev) events.push(ev);
      }
    });
    await waitFor(() => events.some((e) => e.type === "snapshot"), 30_000, "initial snapshot");
    // Resident mode: the collect above must not have written the cache file yet.
    expect(() => readFileSync(join(cacheDir, "native-cache-claude.json"))).toThrow();

    child.stdin!.write(JSON.stringify({ cmd: "sync", id: "s1" }) + "\n");
    await waitFor(() => events.some((e) => e.type === "syncResult"), 30_000, "sync result");
    const result = events.find((e) => e.type === "syncResult") as Extract<Event, { type: "syncResult" }>;
    expect(result.id).toBe("s1");
    expect(result.code).toBe(3);
    expect(JSON.parse(result.output)).toEqual({ error: "not-connected" });

    // A sync queued before "sync turned off" must never upload: give it a
    // token so it would otherwise reach the submit step.
    mkdirSync(join(syncRoot, "no-config"), { recursive: true });
    writeFileSync(join(syncRoot, "no-config", "config.json"), JSON.stringify({ cliToken: "t".repeat(32) }));
    child.stdin!.write(
      JSON.stringify({ cmd: "sync", id: "s2" }) + "\n" +
      JSON.stringify({ cmd: "cancelSync" }) + "\n",
    );
    await waitFor(
      () => events.some((e) => e.type === "syncResult" && e.id === "s2"),
      30_000,
      "cancelled sync result",
    );
    const cancelled = events.find((e) => e.type === "syncResult" && e.id === "s2") as Extract<Event, { type: "syncResult" }>;
    expect(cancelled.code).toBe(5);
    expect(JSON.parse(cancelled.output)).toEqual({ error: "cancelled" });

    child.stdin!.write(JSON.stringify({ cmd: "quit" }) + "\n");
    await new Promise<void>((resolve) => child!.once("exit", () => resolve()));
    child = null;
    const flushed = JSON.parse(readFileSync(join(cacheDir, "native-cache-claude.json"), "utf8"));
    expect(Object.keys(flushed.files)).toHaveLength(1);
    rmSync(syncRoot, { recursive: true, force: true });
  });

  it("uploads slow-tier rows that no sync has included yet, however old the read", { timeout: 60_000 }, async () => {
    await stopChild(child);
    child = null;
    const root = mkdtempSync(join(tmpdir(), "bb-watch-late-sync-"));
    const uploads: { entries: { tool: string }[] }[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        if (req.url === "/v1/submit") uploads.push(JSON.parse(body));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ rank: 1, totalTokens: 87, totalCostUSD: 0, profileUrl: "http://127.0.0.1/u/x" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const parser = join(root, "ccusage.cjs");
    writeFileSync(parser, `#!/usr/bin/env node
const daily = process.argv[2] === "gemini" ? [{ date: new Date().toLocaleDateString("en-CA"), totalCost: 0,
  modelBreakdowns: [{ modelName: "gemini-test", inputTokens: 77, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, cost: 0 }] }] : [];
process.stdout.write(JSON.stringify({ daily }));
`);
    chmodSync(parser, 0o755);
    mkdirSync(join(root, "claude", "projects", "proj"), { recursive: true });
    writeFileSync(join(root, "claude", "projects", "proj", "s.jsonl"), claudeLine("req_late", 1000));
    mkdirSync(join(root, "config"));
    writeFileSync(join(root, "config", "config.json"), JSON.stringify({ cliToken: "t".repeat(32), handle: "x" }));
    child = spawn(BIN, ["watch"], {
      env: {
        ...process.env,
        HOME: root,
        CLAUDE_CONFIG_DIR: join(root, "claude"),
        CODEX_HOME: join(root, "missing-codex"),
        BURNBAR_CACHE_DIR: join(root, "cache"),
        BURNBAR_CCUSAGE: parser,
        BURNBAR_TOKSCALE: "",
        BURNBAR_SLOW_INTERVAL_MS: "600000",
        BURNBAR_SLOW_UPLOAD_MAX_AGE_MS: "2000",
        BURNBAR_NATIVE_POLL_MS: "600000",
        WHOBURNEDMORE_CONFIG_DIR: join(root, "config"),
        WHOBURNEDMORE_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        WHOBURNEDMORE_PRICING_OFFLINE: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const sync = async (id: string) => {
      child!.stdin!.write(JSON.stringify({ cmd: "sync", id }) + "\n");
      await waitFor(() => output.includes(`"id":"${id}"`), 30_000, `sync ${id}`);
      return uploads.at(-1)!.entries.map((e) => e.tool).sort();
    };
    await waitFor(() => output.includes('"tool":"gemini"'), 30_000, "slow tier snapshot");
    await delay(2_200);
    expect(await sync("late")).toEqual(["claude", "gemini"]);
    // Once uploaded, the server has them: later syncs don't read them again.
    await delay(2_200);
    expect(await sync("again")).toEqual(["claude"]);

    await stopChild(child);
    child = null;
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
});

function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const force = setTimeout(() => child.kill("SIGKILL"), 2_000);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const t = setInterval(() => {
      if (cond()) {
        clearInterval(t);
        resolve();
      } else if (Date.now() - start > ms) {
        clearInterval(t);
        reject(new Error(`timeout waiting for ${what}`));
      }
    }, 50);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
