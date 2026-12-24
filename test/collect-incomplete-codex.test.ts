import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Stand in for the ccusage child: Codex reads fail the way each test asks.
let codexFailure: Error | null = null;
const calls: Array<{ args: string[]; timeout: number }> = [];
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const run = async (_cmd: string, args: string[], opts: { timeout: number }) => {
    calls.push({ args, timeout: opts.timeout });
    if (args.includes("codex") && codexFailure) throw codexFailure;
    if (args.includes("blocks") && codexFailure) throw codexFailure;
    return { stdout: JSON.stringify({ daily: [], blocks: [] }), stderr: "" };
  };
  const execFile = Object.assign((...a: Parameters<typeof actual.execFile>) => actual.execFile(...a), {
    [promisify.custom]: run,
  });
  return { ...actual, execFile };
});

const { collectAll, ccusageProblem, CODEX_READ_TIMEOUT_MS } = await import("../src/collect.js");

const KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "WHOBURNEDMORE_CONFIG_DIR",
  "WHOBURNEDMORE_PRICING_OFFLINE", "WHOBURNEDMORE_AMP", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;
let saved: Record<string, string | undefined> = {};
let root = "";

beforeEach(async () => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  root = await mkdtemp(join(tmpdir(), "wbm-codex-"));
  Object.assign(process.env, {
    HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, ".claude"),
    CODEX_HOME: join(root, ".codex"), WHOBURNEDMORE_CONFIG_DIR: join(root, "cfg"),
    WHOBURNEDMORE_PRICING_OFFLINE: "1", WHOBURNEDMORE_AMP: "0",
    XDG_CONFIG_HOME: join(root, "xdg"), XDG_DATA_HOME: join(root, "xdg"),
  });
  calls.length = 0;
  codexFailure = null;
});
afterEach(async () => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await rm(root, { recursive: true, force: true });
});

const addSession = async () => {
  const dir = join(root, ".codex", "sessions", "2026", "12", "20");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "rollout-a.jsonl"), '{"type":"session_meta","payload":{"id":"a"}}\n');
};
const killed = () => Object.assign(new Error("killed"), { killed: true, signal: "SIGTERM" });

describe.skipIf(ccusageProblem() !== null)("collectAll when ccusage can't read Codex", () => {
  it("reports the missing Codex usage and allows it the long background budget", async () => {
    await addSession();
    codexFailure = killed();
    const result = await collectAll(undefined, { offline: true, background: true });
    expect(result.incompleteCodex).toEqual({ timedOut: true });
    expect(result.blocksUnavailable).toBe(true);
    const codex = calls.filter((c) => c.args.includes("codex"));
    expect(codex.map((c) => c.timeout)).toEqual([CODEX_READ_TIMEOUT_MS]); // no second try after a timeout
  }, 30_000);

  it("tells a failure from a timeout", async () => {
    await addSession();
    codexFailure = Object.assign(new Error("bad"), { code: 1 });
    expect((await collectAll(undefined, { offline: true })).incompleteCodex).toEqual({ timedOut: false });
  }, 30_000);

  it("stays quiet without Codex sessions, and when the read works", async () => {
    codexFailure = killed();
    expect((await collectAll(undefined, { offline: true })).incompleteCodex).toBeUndefined();
    await addSession();
    codexFailure = null;
    const result = await collectAll(undefined, { offline: true });
    expect(result.incompleteCodex).toBeUndefined();
    expect(result.blocksUnavailable).toBeUndefined();
  }, 30_000);
});
