import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The native Claude reader ran out of budget part way through the history.
const reader = vi.fn(async () => ({
  entries: [], found: false, filesScanned: 3, timedOut: true,
  incomplete: { filesReady: 3, filesTotal: 9, outOfTime: true, failed: [] },
}));
vi.mock("../src/native/claude.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/native/claude.js")>()),
  collectClaudeNative: reader,
}));

const { collectAll } = await import("../src/collect.js");
const { FOREGROUND_READ_BUDGET_MS, NATIVE_READ_BUDGET_MS } = await import("../src/native/read-budget.js");

const KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "WHOBURNEDMORE_CONFIG_DIR",
  "WHOBURNEDMORE_PRICING_OFFLINE", "WHOBURNEDMORE_READ_BUDGET_MS", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;
let saved: Record<string, string | undefined> = {};
let root = "";

beforeEach(async () => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  root = await mkdtemp(join(tmpdir(), "wbm-incomplete-"));
  await mkdir(join(root, ".claude", "projects", "p"), { recursive: true });
  Object.assign(process.env, {
    HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, ".claude"),
    CODEX_HOME: join(root, ".codex"), WHOBURNEDMORE_CONFIG_DIR: join(root, "cfg"),
    WHOBURNEDMORE_PRICING_OFFLINE: "1", XDG_CONFIG_HOME: join(root, "xdg"), XDG_DATA_HOME: join(root, "xdg"),
  });
  delete process.env.WHOBURNEDMORE_READ_BUDGET_MS;
  reader.mockClear();
});

afterEach(async () => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await rm(root, { recursive: true, force: true });
});

describe("collectAll with an unfinished Claude read", () => {
  it("reports it, sends no Claude rows, and uses the background budget", async () => {
    const result = await collectAll(undefined, { offline: true, background: true });
    expect(result.entries.filter((e) => e.tool === "claude")).toEqual([]);
    expect(result.incompleteClaude).toMatchObject({ filesReady: 3, filesTotal: 9 });
    expect(reader).toHaveBeenCalledWith(process.env, { budgetMs: NATIVE_READ_BUDGET_MS });
  }, 60_000);

  it("stays quiet when ccusage read the whole history instead, and reads longer in the foreground", async () => {
    const ts = new Date(Date.now() - 86_400_000).toISOString();
    await writeFile(join(root, ".claude", "projects", "p", "s.jsonl"), JSON.stringify({
      timestamp: ts, requestId: "r1", sessionId: "s", version: "1.0.0",
      message: { role: "assistant", id: "m1", model: "claude-sonnet-4-5",
        usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
    }) + "\n");
    const result = await collectAll(undefined, { offline: true });
    expect(result.entries.filter((e) => e.tool === "claude")).toHaveLength(1);
    expect(result.incompleteClaude).toBeUndefined();
    expect(reader).toHaveBeenCalledWith(process.env, { budgetMs: FOREGROUND_READ_BUDGET_MS });
  }, 60_000);

  it("reports a reader that crashed too", async () => {
    reader.mockRejectedValueOnce(new Error("boom"));
    const result = await collectAll(undefined, { offline: true });
    expect(result.incompleteClaude).toMatchObject({ filesTotal: 0 });
  }, 60_000);
});
