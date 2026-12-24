import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  collectNativeTier,
  collectSlowTier,
  keepLastGood,
  mergeTiers,
  resolveCcusageStandalone,
  terminateCollectorProcesses,
  type Tier,
} from "../src/collector.js";
import { watchRoots } from "../src/watch.js";

describe("Codex replay-aware collection", () => {
  it("resolves the installed ccusage dependency during development", () => {
    expect(resolveCcusageStandalone({} as NodeJS.ProcessEnv)).not.toBeNull();
  });

  it("watches live and archived Codex roots", async () => {
    const root = await mkdtemp(join(tmpdir(), "burnbar-codex-watch-"));
    const home = join(root, "codex");
    await Promise.all([
      mkdir(join(home, "sessions"), { recursive: true }),
      mkdir(join(home, "archived_sessions"), { recursive: true }),
    ]);
    const roots = watchRoots({
      CODEX_HOME: home,
      CLAUDE_CONFIG_DIR: join(root, "empty-claude"),
      HOME: root,
    } as NodeJS.ProcessEnv);
    expect(roots).toContain(join(home, "sessions"));
    expect(roots).toContain(join(home, "archived_sessions"));
  });

  it("uses the bundled replay-aware parser in the fast tier", async () => {
    const startedAt = Date.now();
    const root = await mkdtemp(join(tmpdir(), "burnbar-codex-"));
    const bin = join(root, "fake-ccusage");
    const codexHome = join(root, "empty-codex-home");
    const fixture = JSON.stringify({
      daily: [
        {
          date: "2026-08-09",
          totalCost: 0.25,
          modelBreakdowns: [
            {
              modelName: "gpt-5.6-codex",
              inputTokens: 100,
              outputTokens: 20,
              cacheCreationTokens: 0,
              cacheReadTokens: 880,
              cost: 0.25,
            },
          ],
        },
      ],
    });
    await writeFile(
      bin,
      `#!/bin/sh\nif [ "$1" = "codex" ] && [ "$CODEX_HOME" = "${codexHome}" ]; then\n  printf '%s' '${fixture}'\nelse\n  printf '%s' '{}'\nfi\n`,
    );
    await chmod(bin, 0o755);

    const env = {
      CODEX_HOME: codexHome,
      CLAUDE_CONFIG_DIR: join(root, "empty-claude-home"),
      BURNBAR_CCUSAGE: bin,
      BURNBAR_CACHE_DIR: join(root, "cache"),
      WHOBURNEDMORE_PRICING_OFFLINE: "1",
    } as NodeJS.ProcessEnv;
    const tier = await collectNativeTier(env);

    expect(tier.failed.has("codex")).toBe(false);
    const codex = tier.rows.get("codex")!;
    expect(codex).toHaveLength(1);
    expect(codex[0].model).toBe("gpt-5.6-codex");
    expect(
      codex[0].inputTokens + codex[0].outputTokens + codex[0].cacheCreationTokens + codex[0].cacheReadTokens,
    ).toBe(1_000);

    // The slow tier never reads Codex a second time.
    const slow = await collectSlowTier(env, { offline: true });
    expect(slow.rows.has("codex")).toBe(false);
    // This parser-only test must never inherit a real Cursor session and wait
    // on cursor.com. The fake ccusage children finish comfortably under 5s.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("uses one ancestor watcher until both Codex transcript roots exist", async () => {
    const root = await mkdtemp(join(tmpdir(), "burnbar-watch-roots-"));
    const home = join(root, "codex");
    await mkdir(join(home, "sessions"), { recursive: true });
    const env = { HOME: root, CODEX_HOME: home, CLAUDE_CONFIG_DIR: join(root, "claude") };
    expect(watchRoots(env).filter((path) => path.startsWith(home))).toEqual([home]);
    await mkdir(join(home, "archived_sessions"));
    expect(watchRoots(env).filter((path) => path.startsWith(home))).toEqual([
      join(home, "sessions"), join(home, "archived_sessions"),
    ]);
  });

  it("keeps unchanged Claude aggregates in memory without rewriting the parse cache", async () => {
    const root = await mkdtemp(join(tmpdir(), "burnbar-claude-idle-"));
    const project = join(root, "claude", "projects", "fixture");
    await mkdir(project, { recursive: true });
    const transcript = join(project, "session.jsonl");
    const fixture = (tokens: number) => JSON.stringify({
      timestamp: new Date().toISOString(), requestId: "request", message: {
        id: "message", model: "claude-sonnet-4-5", usage: {
          input_tokens: tokens, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
        },
      },
    });
    await writeFile(transcript, fixture(100));
    const bin = join(root, "ccusage");
    await writeFile(bin, "#!/bin/sh\nprintf '{\"daily\":[]}'\n");
    await chmod(bin, 0o755);
    const env = {
      HOME: root, CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"),
      BURNBAR_CACHE_DIR: join(root, "cache"), BURNBAR_CCUSAGE: bin, WHOBURNEDMORE_PRICING_OFFLINE: "1",
    };
    const initial = await collectNativeTier(env);
    const cachePath = join(root, "cache", "native-cache-claude.json");
    const cacheTime = (await stat(cachePath)).mtimeMs;
    const idle = await collectNativeTier(env);
    expect(idle.rows.get("claude")).toEqual(initial.rows.get("claude"));
    expect((await stat(cachePath)).mtimeMs).toBe(cacheTime);
    await writeFile(transcript, fixture(200));
    const updated = await collectNativeTier(env);
    expect(updated.rows.get("claude")?.[0]?.inputTokens).toBe(200);
  });

  it("does not publish native Codex fallback rows when ccusage fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "burnbar-codex-fail-"));
    const bin = join(root, "failing-ccusage");
    const codexHome = join(root, "codex-home");
    const rolloutDir = join(codexHome, "sessions", "2026", "08", "09");
    await mkdir(rolloutDir, { recursive: true });
    await writeFile(bin, "#!/bin/sh\nexit 1\n");
    await chmod(bin, 0o755);
    await writeFile(
      join(rolloutDir, "rollout-2026-08-09-session.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-08-09T12:00:00Z",
          type: "session_meta",
          payload: { model: "gpt-5.6-codex" },
        }),
        JSON.stringify({
          timestamp: "2026-08-09T12:01:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            input_tokens: 900,
            cached_input_tokens: 800,
            output_tokens: 100,
          },
        }),
      ].join("\n"),
    );

    const tier = await collectNativeTier({
      CODEX_HOME: codexHome,
      CLAUDE_CONFIG_DIR: join(root, "empty-claude-home"),
      BURNBAR_CCUSAGE: bin,
      BURNBAR_CACHE_DIR: join(root, "cache"),
    } as NodeJS.ProcessEnv);

    expect(tier.failed.has("codex")).toBe(true);
    expect(tier.rows.get("codex")).toEqual([]);
    expect(tier.partial).toBe(true);
  });

  it("reuses the replay-aware Codex result between frequent native safety polls", async () => {
    const root = await mkdtemp(join(tmpdir(), "burnbar-codex-throttle-"));
    const bin = join(root, "counting-ccusage");
    const count = join(root, "calls");
    await writeFile(
      bin,
      `#!/bin/sh\nn=$(cat '${count}' 2>/dev/null || printf '0')\nprintf '%s' $((n + 1)) > '${count}'\nprintf '%s' '{"daily":[]}'\n`,
    );
    await chmod(bin, 0o755);
    const env = {
      CODEX_HOME: join(root, "codex"),
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      HOME: root,
      BURNBAR_CCUSAGE: bin,
      BURNBAR_CACHE_DIR: join(root, "cache"),
      BURNBAR_CODEX_MIN_INTERVAL_MS: "60000",
    } as NodeJS.ProcessEnv;

    await collectNativeTier(env);
    await collectNativeTier(env);
    expect(await readFile(count, "utf8")).toBe("1");
  });

  it("terminates in-flight parser children during watch shutdown", async () => {
    const root = await mkdtemp(join(tmpdir(), "burnbar-codex-shutdown-"));
    const bin = join(root, "blocking-ccusage");
    const pidFile = join(root, "pid");
    await writeFile(
      bin,
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => process.stdout.write('{"daily":[]}'), 60000);
`,
    );
    await chmod(bin, 0o755);
    const pending = collectNativeTier({
      CODEX_HOME: join(root, "codex"),
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      HOME: root,
      BURNBAR_CCUSAGE: bin,
      BURNBAR_CACHE_DIR: join(root, "cache"),
      WHOBURNEDMORE_PRICING_OFFLINE: "1",
    } as NodeJS.ProcessEnv);

    let pid: number | null = null;
    for (let attempt = 0; attempt < 200 && pid === null; attempt += 1) {
      try {
        const candidate = Number(await readFile(pidFile, "utf8"));
        // The file can exist before writeFileSync fills it. PID 0 targets our
        // process group, so wait for an actual child ID before asserting exit.
        if (Number.isInteger(candidate) && candidate > 0) pid = candidate;
        else await new Promise((resolve) => setTimeout(resolve, 25));
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    expect(pid).not.toBeNull();
    terminateCollectorProcesses();
    await pending;
    // The read settles as soon as it is aborted; the child exits just after.
    await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow(), 2_000);
  });

  it("avoids idle parser launches, reads Codex once and caps all parser children at two", async () => {
    const root = await mkdtemp(join(tmpdir(), "burnbar-parser-budget-"));
    const bin = join(root, "counting-ccusage");
    const events = join(root, "events");
    await writeFile(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const source = process.argv[2];
const events = ${JSON.stringify(events)};
fs.appendFileSync(events, JSON.stringify({ source, delta: 1 }) + "\\n");
setTimeout(() => {
  fs.appendFileSync(events, JSON.stringify({ source, delta: -1 }) + "\\n");
  process.stdout.write('{"daily":[],"sessions":[]}');
}, 50);
`);
    await chmod(bin, 0o755);
    const env = {
      CODEX_HOME: join(root, "codex"),
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      HOME: root,
      BURNBAR_CCUSAGE: bin,
      BURNBAR_CACHE_DIR: join(root, "cache"),
      BURNBAR_CODEX_MIN_INTERVAL_MS: "0",
      WHOBURNEDMORE_PRICING_OFFLINE: "1",
    } as NodeJS.ProcessEnv;

    await Promise.all([collectNativeTier(env), collectSlowTier(env, { offline: true })]);
    await collectNativeTier(env);
    await collectNativeTier(env);
    const observations = (await readFile(events, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(observations.filter((event) => event.source === "codex" && event.delta === 1)).toHaveLength(1);
    let active = 0;
    let peak = 0;
    for (const event of observations) {
      active += event.delta;
      peak = Math.max(peak, active);
    }
    expect(active).toBe(0);
    expect(peak).toBeLessThanOrEqual(2);

    await mkdir(join(root, "codex", "sessions"), { recursive: true });
    await writeFile(join(root, "codex", "sessions", "rollout.jsonl"), "{}\n");
    await collectNativeTier(env);
    const changed = (await readFile(events, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(changed.filter((event) => event.source === "codex" && event.delta === 1)).toHaveLength(2);
  });
});

const row = (tool: string, inputTokens: number) => ({
  date: "2026-12-14",
  tool,
  model: `${tool}-model`,
  inputTokens,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  costUSD: 0,
  origin: "cli" as const,
  verified: false,
});
const tier = (rows: Record<string, ReturnType<typeof row>[]>, failed: string[] = []): Tier => ({
  rows: new Map(Object.entries(rows)),
  failed: new Set(failed),
  partial: failed.length > 0,
});
const totals = (entries: ReturnType<typeof mergeTiers>) =>
  Object.fromEntries(entries.map((e) => [e.tool, e.inputTokens]));

describe("merging what was read", () => {
  it("adds the slow tier's tools to the native ones", () => {
    const merged = mergeTiers(tier({ claude: [row("claude", 10)], codex: [row("codex", 20)] }), tier({ cursor: [row("cursor", 5)] }));
    expect(totals(merged)).toEqual({ claude: 10, codex: 20, cursor: 5 });
  });

  it("uses the slow Claude fallback only when the native reader has nothing", () => {
    const slow = tier({ claude: [row("claude", 99)] });
    expect(totals(mergeTiers(tier({ claude: [row("claude", 10)] }), slow))).toEqual({ claude: 10 });
    expect(totals(mergeTiers(tier({ claude: [] }, ["claude"]), slow))).toEqual({ claude: 99 });
  });

  it("keeps a failed source's last good rows, but believes a successful empty read", () => {
    const first = tier({ codex: [row("codex", 20)], cursor: [row("cursor", 5)] });
    const failed = keepLastGood(first, tier({ codex: [], cursor: [row("cursor", 6)] }, ["codex"]));
    expect(totals(mergeTiers(failed, null))).toEqual({ codex: 20, cursor: 6 });
    // The next failure still has the rows retained by the previous one.
    expect(totals(mergeTiers(keepLastGood(failed, tier({ codex: [], cursor: [] }, ["codex"])), null))).toEqual({ codex: 20 });
    expect(totals(mergeTiers(keepLastGood(failed, tier({ codex: [], cursor: [] })), null))).toEqual({});
  });
});

describe("tools beyond Claude and Codex", () => {
  it("reads Hermes profiles, AutoClaw, Devin and the tokscale-only tools like the CLI does", async () => {
    const root = await mkdtemp(join(tmpdir(), "burnbar-long-tail-"));
    const today = new Date().toISOString().slice(0, 10);
    const ccusage = join(root, "ccusage");
    await writeFile(ccusage, `#!/usr/bin/env node
const [source, kind] = process.argv.slice(2);
const daily = (n) => ({ daily: [{ date: ${JSON.stringify(today)}, totalCost: 0, modelBreakdowns: [
  { modelName: "m", inputTokens: n, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, cost: 0 }] }] });
let out = { daily: [] };
if (source === "gemini") process.exit(1);
if (source === "hermes") {
  const profile = process.env.HERMES_HOME.includes("profiles");
  out = kind === "session" ? { sessions: [{ sessionId: profile ? "b" : "a" }] } : daily(profile ? 7 : 3);
}
if (source === "openclaw") out = (process.env.OPENCLAW_DIR || "").includes("autoclaw") ? daily(11) : { daily: [] };
process.stdout.write(JSON.stringify(out));
`);
    const tokscale = join(root, "tokscale");
    await writeFile(tokscale, `#!/usr/bin/env node
const client = (client, input) => ({ client, modelId: client + "-model", tokens: { input }, cost: 0 });
process.stdout.write(JSON.stringify({ contributions: [{ date: ${JSON.stringify(today)}, clients: [
  client("zed", 13), client("devin-cli", 17), client("claude", 999)] }] }));
`);
    await Promise.all([ccusage, tokscale].map((bin) => chmod(bin, 0o755)));
    const profile = join(root, ".hermes", "profiles", "bot");
    await mkdir(profile, { recursive: true });
    await mkdir(join(root, ".openclaw-autoclaw"), { recursive: true });
    await writeFile(join(root, ".hermes", "state.db"), "a");
    await writeFile(join(profile, "state.db"), "b");

    const slow = await collectSlowTier({
      PATH: process.env.PATH,
      HOME: root,
      HERMES_HOME: join(root, ".hermes"),
      OPENCLAW_DIR: "",
      BURNBAR_CACHE_DIR: join(root, "cache"),
      BURNBAR_CCUSAGE: ccusage,
      BURNBAR_TOKSCALE: tokscale,
    } as NodeJS.ProcessEnv, { offline: true });

    // Claude is never double counted, whatever tokscale returns.
    expect(totals(mergeTiers(tier({}), slow))).toEqual({ hermes: 10, autoclaw: 11, zed: 13, devin: 17 });
    expect(slow.failed.has("gemini")).toBe(true);
    expect(slow.failed.has("goose")).toBe(false);
  });
});

describe("Claude permission-denied transcripts", () => {
  const canDeny =
    process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;

  it.skipIf(!canDeny)(
    "keeps readable usage but never sends a request count from a partial scan",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "burnbar-claude-denied-"));
      const proj = join(root, "claude", "projects", "p");
      await mkdir(proj, { recursive: true });
      const line = (req: string, msg: string, output: number) =>
        JSON.stringify({
          timestamp: new Date(Date.now() - 3_600_000).toISOString(),
          requestId: req,
          message: { role: "assistant", id: msg, model: "claude-sonnet-4-5",
            usage: { input_tokens: 10, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
        }) + "\n";
      await writeFile(join(proj, "ok.jsonl"), line("r1", "m1", 40));
      const locked = join(proj, "locked.jsonl");
      await writeFile(locked, line("r2", "m2", 7));
      await chmod(locked, 0o000);
      try {
        const env = {
          CLAUDE_CONFIG_DIR: join(root, "claude"),
          CODEX_HOME: join(root, "codex"),
          BURNBAR_CACHE_DIR: join(root, "cache"),
          BURNBAR_CCUSAGE: "/usr/bin/false",
          WHOBURNEDMORE_PRICING_OFFLINE: "1",
        } as NodeJS.ProcessEnv;
        const tier = await collectNativeTier(env);
        expect(tier.failed.has("claude")).toBe(false);
        expect(tier.rows.get("claude")![0].outputTokens).toBe(40);
        // The CLI would restore a last-good fingerprint here; the sidecar can't,
        // so it must not send a (possibly lowered) request count at all.
        expect(tier.rows.get("claude")!.every((e) => e.requestCount === undefined)).toBe(true);
        expect(tier.partial).toBe(true);
      } finally {
        await chmod(locked, 0o644);
      }
    },
  );
});
