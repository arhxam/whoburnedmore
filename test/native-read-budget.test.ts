import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectClaudeNative } from "../src/native/claude.js";
import { MAX_NATIVE_CACHE_PARTS, nativeCachePath, readFilesWithCache } from "../src/native/file-cache.js";
import {
  FOREGROUND_READ_BUDGET_MS,
  MAX_BACKGROUND_READ_BUDGET_MS,
  MAX_READ_BUDGET_MS,
  NATIVE_READ_BUDGET_MS,
  readBudgetMs,
} from "../src/native/read-budget.js";
import { incompleteClaudeLines, incompleteClaudeLogLine } from "../src/output.js";
import { SYNC_INTERVAL_MINUTES, syncEnv } from "../src/autosync.js";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "wbm-budget-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function usage(id: string, output: number): string {
  return JSON.stringify({
    timestamp: "2026-10-20T12:00:00Z",
    requestId: `req_${id}`,
    message: { id: `msg_${id}`, role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 0, output_tokens: output } },
  }) + "\n";
}

/** Write a file whose mtime is `at` seconds after a fixed base. */
async function fileAt(path: string, content: string, at: number): Promise<void> {
  await writeFile(path, content);
  await utimes(path, 1_760_000_000 + at, 1_760_000_000 + at);
}

const cachedPaths = async (path: string): Promise<string[]> =>
  Object.keys(JSON.parse(await readFile(path, "utf8")).files);

describe("readBudgetMs", () => {
  const env = (value?: string) => ({ WHOBURNEDMORE_READ_BUDGET_MS: value }) as NodeJS.ProcessEnv;

  it("gives an interactive run longer than a background one", () => {
    expect(readBudgetMs(env())).toBe(NATIVE_READ_BUDGET_MS);
    expect(readBudgetMs(env(), { background: false })).toBe(FOREGROUND_READ_BUDGET_MS);
    expect(FOREGROUND_READ_BUDGET_MS).toBeGreaterThan(NATIVE_READ_BUDGET_MS);
  });

  it("honors the environment variable in both kinds of run", () => {
    expect(readBudgetMs(env(" 120000 "))).toBe(120_000);
    expect(readBudgetMs(env("600000"), { background: false })).toBe(600_000);
  });

  it("clamps: never below the old fixed budget, never above each run's ceiling", () => {
    // `300` is most likely someone thinking in seconds; it must not cut the read to 0.3 s.
    expect(readBudgetMs(env("300"))).toBe(NATIVE_READ_BUDGET_MS);
    expect(readBudgetMs(env("300"), { background: false })).toBe(NATIVE_READ_BUDGET_MS);
    expect(readBudgetMs(env("99999999999"))).toBe(MAX_BACKGROUND_READ_BUDGET_MS);
    expect(readBudgetMs(env("99999999999"), { background: false })).toBe(MAX_READ_BUDGET_MS);
  });

  it("ignores values that are not a positive whole number", () => {
    for (const bad of ["", "0", "-5", "10m", "1e6", "60000.5", "NaN", "Infinity"]) {
      expect(readBudgetMs(env(bad)), bad).toBe(NATIVE_READ_BUDGET_MS);
    }
  });

  it("keeps a whole background run (native read + two ccusage fallbacks) inside one interval", () => {
    // Windows kills the task at 14 min and cron would start a second copy at 15.
    expect(3 * MAX_BACKGROUND_READ_BUDGET_MS).toBeLessThanOrEqual((SYNC_INTERVAL_MINUTES - 3) * 60_000);
  });

  it("reaches the scheduled background job", () => {
    expect(syncEnv({ npmPath: "/usr/bin/npm", env: env("120000") }))
      .toContainEqual(["WHOBURNEDMORE_READ_BUDGET_MS", "120000"]);
  });
});

describe("readFilesWithCache under a budget", () => {
  const base = () => ({ cachePath: join(dir, "cache.json"), version: 1, parseFile: (s: string) => [s] });

  it("does not charge cache loading and stat time to the parse budget", async () => {
    const a = join(dir, "a.txt");
    await writeFile(a, "alpha");
    // The first reading is taken before the cache loads; every later one is after
    // 10 s of setup, twice the budget.
    let calls = 0;
    const res = await readFilesWithCache({
      ...base(), files: [a], deadline: 5_000, now: () => (calls++ === 0 ? 0 : 10_000),
    });
    expect(res.itemsByFile).toEqual([["alpha"]]);
  });

  it("parses never-read files first, oldest first, and changed files last", async () => {
    const names = ["live", "new", "old", "mid"];
    const files = names.map((n) => join(dir, `${n}.txt`));
    await fileAt(files[0]!, "live", 1);
    await readFilesWithCache({ ...base(), files: [files[0]!], deadline: Infinity });
    await fileAt(files[0]!, "live, appended", 2);
    await fileAt(files[1]!, "new", 90);
    await fileAt(files[2]!, "old", 10);
    await fileAt(files[3]!, "mid", 50);
    const order: string[] = [];
    const res = await readFilesWithCache({
      ...base(), files, deadline: Infinity,
      parseFile: (s) => { order.push(s); return [s]; },
    });
    expect(order).toEqual(["old", "mid", "new", "live, appended"]);
    // Results still come back in input order.
    expect(res.itemsByFile).toEqual([["live, appended"], ["new"], ["old"], ["mid"]]);
  });

  it("reports how far it got when the budget runs out", async () => {
    const files = ["a", "b", "c"].map((n) => join(dir, n));
    for (const f of files) await writeFile(f, "x");
    let parsed = 0;
    const res = await readFilesWithCache({
      ...base(), files, deadline: 1, now: () => (parsed < 2 ? 0 : 2),
      parseFile: (s) => { parsed += 1; return [s]; },
    });
    expect(res).toMatchObject({ itemsByFile: null, timedOut: true, filesReady: 2 });
    expect(await cachedPaths(base().cachePath)).toHaveLength(2);
  });

  it("keeps caching the rest when one strict file can't be read", async () => {
    const files = ["bad", "b", "c"].map((n) => join(dir, n));
    for (const [i, f] of files.entries()) await fileAt(f, "x", i);
    const missing = join(dir, "vanished");
    const res = await readFilesWithCache({
      ...base(), files: [missing, ...files], deadline: Infinity,
      streamFile: async (p) => p === files[0] ? { ok: false, reason: "too-large" } : { ok: true, items: ["x"] },
    });
    expect(res).toMatchObject({ itemsByFile: null, timedOut: false, incomplete: true, filesReady: 2 });
    expect(res.failed).toEqual([missing, files[0]]);
    expect(await cachedPaths(base().cachePath)).toEqual(files.slice(1));
  });

  it("lets a file that started in time finish, so one bigger than the budget is still cached", async () => {
    const files = ["huge", "next"].map((n) => join(dir, n));
    for (const [i, f] of files.entries()) await fileAt(f, "x", i);
    let clock = 0;
    const stops: number[] = [];
    const res = await readFilesWithCache({
      ...base(), files, deadline: 100, now: () => clock,
      streamFile: async (_p, deadline) => { stops.push(deadline); clock = 5_000; return { ok: true, items: ["x"] }; },
    });
    expect(res).toMatchObject({ itemsByFile: null, timedOut: true, filesReady: 1 });
    expect(stops).toEqual([MAX_BACKGROUND_READ_BUDGET_MS]); // bounded, and the second file never started
    expect(await cachedPaths(base().cachePath)).toEqual([files[0]]);
  });

  it("saves progress while a long pass is still running", async () => {
    const files = ["a", "b"].map((n) => join(dir, n));
    for (const [i, f] of files.entries()) await fileAt(f, "x", i);
    let clock = 0;
    let savedBeforeSecond: string[] = [];
    await readFilesWithCache({
      ...base(), files, deadline: Infinity, now: () => clock,
      streamFile: async (p) => {
        if (p === files[1]) savedBeforeSecond = await cachedPaths(base().cachePath);
        clock += 120_000;
        return { ok: true, items: ["x"] };
      },
    });
    expect(savedBeforeSecond).toEqual([files[0]]);
  });

  it("keeps the progress another run saved in the meantime", async () => {
    const files = ["a", "b", "c"].map((n) => join(dir, n));
    for (const [i, f] of files.entries()) await fileAt(f, "x", i);
    let clock = 0;
    await readFilesWithCache({
      ...base(), files, deadline: 1, now: () => clock,
      streamFile: async () => {
        // A second process finishes `b` while this one is still on `a`.
        await readFilesWithCache({ ...base(), files: [files[1]!], deadline: Infinity });
        clock = 2;
        return { ok: true, items: ["x"] };
      },
    });
    expect((await cachedPaths(base().cachePath)).sort()).toEqual([files[0], files[1]]);
  });

  it("splits a cache too big for one file into parts instead of silently not saving it", async () => {
    const files = Array.from({ length: 12 }, (_, i) => join(dir, `f${i}.txt`));
    for (const f of files) await writeFile(f, "x".repeat(300));
    const opts = { ...base(), files, deadline: Infinity, maxCacheBytes: 1_200 };
    const parts = async () => (await readdir(dir)).filter((n) => n.startsWith("cache")).sort();
    expect((await readFilesWithCache(opts)).filesRead).toBe(12);
    const written = await parts();
    expect(written.length).toBeGreaterThan(1);
    expect(written.length).toBeLessThanOrEqual(MAX_NATIVE_CACHE_PARTS);
    const warm = await readFilesWithCache(opts);
    expect(warm.filesRead).toBe(0);
    expect(warm.itemsByFile).toHaveLength(12);
    // Shrinking the history removes the parts it no longer needs.
    await readFilesWithCache({ ...opts, files: files.slice(0, 1) });
    expect(await parts()).toEqual(["cache.json"]);
  });
});

describe("collectClaudeNative converges on a big history", () => {
  it("finishes over repeated small budgets while live transcripts keep changing, and never returns partial rows", async () => {
    const proj = join(dir, "projects", "p");
    await mkdir(proj, { recursive: true });
    const env = { CLAUDE_CONFIG_DIR: dir, WHOBURNEDMORE_CONFIG_DIR: dir } as NodeJS.ProcessEnv;
    const FILES = 400;
    await Promise.all(Array.from({ length: FILES }, (_, i) =>
      fileAt(join(proj, `s${String(i).padStart(4, "0")}.jsonl`), usage(`s${i}`, 1), i)));
    // Ten sessions are live: they grow between every two runs. They sort first in
    // the directory, which used to spend each run's budget on them.
    const live = Array.from({ length: 10 }, (_, i) => join(proj, `a-live${i}.jsonl`));
    for (const [i, f] of live.entries()) await writeFile(f, usage(`live${i}-0`, 1));

    // Every clock reading costs 1 ms, so a budget buys a fixed amount of reading.
    let clock = 0;
    const now = () => ++clock;
    const ready: number[] = [];
    let result = await collectClaudeNative(env, { budgetMs: 200, now });
    let runs = 1;
    while (!result.found && runs < 60) {
      expect(result).toMatchObject({ entries: [], timedOut: true });
      expect(result.incomplete?.filesTotal).toBe(FILES + live.length + runs - 1);
      ready.push(result.incomplete!.filesReady);
      for (const [i, f] of live.entries()) await appendFile(f, usage(`live${i}-${runs}`, 1));
      await writeFile(join(proj, `a-new${runs}.jsonl`), usage(`new${runs}`, 1));
      result = await collectClaudeNative(env, { budgetMs: 200, now });
      runs += 1;
    }
    expect(result.found).toBe(true);
    expect(runs).toBeGreaterThan(3);
    for (let i = 1; i < ready.length; i++) expect(ready[i]).toBeGreaterThan(ready[i - 1]!);
    const uncached = await collectClaudeNative(env, { budgetMs: 60_000, cachePath: join(dir, "cold.json") });
    expect(result.entries).toEqual(uncached.entries);
    expect(result.entries[0]?.outputTokens).toBe(FILES + live.length * runs + runs - 1);
    expect(result.incomplete).toBeUndefined();
    expect(await cachedPaths(nativeCachePath("claude", env))).toHaveLength(FILES + live.length + runs - 1);
  }, 60_000);

  it("says which transcript blocked the read when the budget wasn't the problem", async () => {
    const proj = join(dir, "projects", "p");
    await mkdir(proj, { recursive: true });
    const env = { CLAUDE_CONFIG_DIR: dir, WHOBURNEDMORE_CONFIG_DIR: dir } as NodeJS.ProcessEnv;
    const bad = join(proj, "bad.jsonl");
    await writeFile(bad, "x".repeat(2_000));
    await writeFile(join(proj, "ok.jsonl"), usage("ok", 1));
    const res = await collectClaudeNative(env, { maxLineBytes: 1_000 });
    expect(res).toMatchObject({ found: false, entries: [], timedOut: true });
    expect(res.incomplete).toEqual({ filesReady: 1, filesTotal: 2, outOfTime: false, failed: [bad] });
  });
});

describe("incomplete Claude read messages", () => {
  const backlog = { filesReady: 17_551, filesTotal: 50_965, outOfTime: true, failed: [] };

  it("shows progress and how to continue", () => {
    const text = incompleteClaudeLines(backlog).join("\n");
    expect(text).toContain("read 17,551 of 50,965 transcripts");
    expect(text).toContain("Run again to continue");
    expect(text).toContain("WHOBURNEDMORE_READ_BUDGET_MS");
  });

  it("names an unreadable transcript, with control bytes removed", () => {
    const text = incompleteClaudeLines({ filesReady: 1, filesTotal: 2, outOfTime: false, failed: ["/p/\u001b[31mbad.jsonl"] }).join("\n");
    expect(text).toContain("1 of 2 transcripts");
    expect(text).toContain("/p/[31mbad.jsonl");
    expect(text).not.toContain("\u001b");
  });

  it("does not print made-up counts when the reader itself failed", () => {
    const failed = { filesReady: 0, filesTotal: 0, outOfTime: false, failed: [] };
    expect(incompleteClaudeLines(failed).join("\n")).not.toContain("0 of 0");
    expect(incompleteClaudeLogLine(failed)).not.toContain("0 of 0");
  });

  it("is one timestamped line in the background log, without file paths", () => {
    const line = incompleteClaudeLogLine({ ...backlog, failed: ["/secret/x.jsonl"] }, new Date("2026-12-24T01:02:03Z"));
    expect(line).toContain("2026-12-24T01:02:03.000Z");
    expect(line).toContain("17,551 of 50,965");
    expect(line).not.toContain("\n");
    expect(line).not.toContain("/secret");
  });
});
