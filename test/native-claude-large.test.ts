import { describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { appendFile, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectClaudeNative, collectClaudeRequests } from "../src/native/claude.js";
import { VerificationStore, VerificationMemoryError } from "../src/native/verification-store.js";
import { prepareVerifyUpload } from "../src/verify-upload.js";
import { MAX_NATIVE_FILE_BYTES, nativeCachePath, readFilesWithCache } from "../src/native/file-cache.js";
import { readJsonlStream } from "../src/native/jsonl-stream.js";

function usage(id: string, output: number): string {
  return JSON.stringify({ timestamp: "2026-10-20T12:00:00Z", requestId: id,
    message: { id, role: "assistant", model: "claude-sonnet-4", usage: { input_tokens: 10, output_tokens: output } } });
}
async function corpus() {
  const dir = await mkdtemp(join(tmpdir(), "wbm-large-"));
  const project = join(dir, "projects", "p");
  await mkdir(project, { recursive: true });
  return { dir, project, env: { CLAUDE_CONFIG_DIR: dir, WHOBURNEDMORE_CONFIG_DIR: dir } };
}

describe("large Claude transcripts", () => {
  it("keeps verifying when a transcript is deleted during the scan", async () => {
    const { dir, project, env } = await corpus();
    try {
      const gone = join(project, "gone.jsonl");
      await writeFile(join(project, "kept.jsonl"), usage("kept", 20));
      await writeFile(gone, usage("gone", 20));
      // The clock is first read after the listing, so this deletes a listed file.
      const now = () => {
        rmSync(gone, { force: true });
        return Date.now();
      };
      const result = await collectClaudeRequests(env, { now });
      expect(result.requests.map((row) => row.key)).toEqual(["kept|kept"]);
      // A file was missed, so the upload must say it is partial.
      expect(result).toMatchObject({ found: true, timedOut: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("selects recent requests after resolving a higher-token duplicate with an older timestamp", async () => {
    const { dir, project, env } = await corpus();
    const stamped = (id: string, output: number, timestamp: string) => {
      const row = JSON.parse(usage(id, output));
      row.timestamp = timestamp;
      return JSON.stringify(row);
    };
    try {
      await writeFile(join(project, "first.jsonl"), [
        stamped("duplicate", 10, "2026-10-22T12:00:00Z"),
        stamped("middle", 20, "2026-10-21T12:00:00Z"),
      ].join("\n"));
      await writeFile(join(project, "second.jsonl"),
        stamped("duplicate", 100, "2026-10-20T12:00:00Z"));
      const result = await collectClaudeRequests(env);
      expect(result.found).toBe(true);
      expect(result.requests.find((row) => row.key === "duplicate|duplicate"))
        .toMatchObject({ outputTokens: 100, ts: Date.parse("2026-10-20T12:00:00Z") });
      const selected = prepareVerifyUpload(result.requests, false, 1);
      expect(selected.records).toHaveLength(1);
      expect(selected.records[0].ts).toBe(Date.parse("2026-10-21T12:00:00Z"));
      expect(selected.truncated).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("samples every day of the history when distinct history exceeds the retained-data budget", async () => {
    const { dir, project, env } = await corpus();
    try {
      const session = join(project, "history.jsonl");
      await writeFile(session, "");
      for (let batch = 0; batch < 200; batch++) {
        const lines = [];
        for (let index = 0; index < 1000; index++) {
          const ordinal = batch * 1000 + index;
          const row = JSON.parse(usage("request-" + ordinal, ordinal));
          row.timestamp = new Date(Date.UTC(2026, 0, 1) + ordinal * 1000).toISOString();
          lines.push(JSON.stringify(row));
        }
        await appendFile(session, lines.join("\n") + "\n");
      }
      const result = await collectClaudeRequests(env, { budgetMs: 180_000 });
      expect(result.found).toBe(true);
      const selected = prepareVerifyUpload(result.requests, result.sampled === true);
      expect(selected.records).toHaveLength(50_000);
      // 200,000 requests, one second apart: at least two whole days and a part.
      const first = selected.records.at(-1)!;
      expect(first.ts).toBeLessThan(Date.UTC(2026, 0, 1, 1));
      const perDay = new Map<string, number>();
      for (const r of selected.records) perDay.set(r.date, (perDay.get(r.date) ?? 0) + 1);
      expect(perDay.size).toBeGreaterThanOrEqual(3);
      expect(Math.min(...perDay.values())).toBeGreaterThan(5_000);
      expect(new Set(selected.records.map((r) => r.reqHash)).size).toBe(50_000);
      expect(selected.truncated).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("cleans temporary verification storage after a write failure and returns no partial requests", async () => {
    const { dir, project, env } = await corpus();
    const close = vi.spyOn(VerificationStore.prototype, "close");
    const add = vi.spyOn(VerificationStore.prototype, "add")
      .mockImplementation(() => { throw Object.assign(new Error("synthetic disk permission failure"), { code: "EACCES" }); });
    try {
      await writeFile(join(project, "session.jsonl"), usage("first", 20));
      expect(await collectClaudeRequests(env)).toEqual({
        requests: [], found: false, failureReason: "unreadable",
      });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      add.mockRestore();
      close.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports an unreadable verification when temporary storage cleanup fails", async () => {
    const { dir, project, env } = await corpus();
    const originalClose = VerificationStore.prototype.close;
    const close = vi.spyOn(VerificationStore.prototype, "close")
      .mockImplementation(function (this: VerificationStore) {
        originalClose.call(this);
        throw Object.assign(new Error("synthetic cleanup I/O failure"), { code: "EIO" });
      });
    try {
      await writeFile(join(project, "session.jsonl"), usage("first", 20));
      await expect(collectClaudeRequests(env)).resolves.toEqual({
        requests: [], found: false, failureReason: "unreadable",
      });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      close.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a deduplication group that exceeds its memory allowance", async () => {
    const store = new VerificationStore(row => row.outputTokens, 0);
    try {
      store.add({
        key: "large", hasRealId: true, date: "2026-10-20", ts: 1,
        model: "x".repeat(8 * 1024 * 1024),
        inputTokens: 0, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0,
      });
      await expect(store.sample(50_000, Infinity, Date.now))
        .rejects.toBeInstanceOf(VerificationMemoryError);
    } finally {
      store.close();
    }
  });

  it("spills to disk with the same result as memory, keeps U+2028 intact and removes its files", async () => {
    const rows = Array.from({ length: 3_000 }, (_, i) => ({
      key: "k" + ((i * 7919) % 1_000), hasRealId: true, date: "2026-10-20", ts: (i * 31) % 97,
      model: i % 50 === 0 ? "model\u2028x" : "claude-opus-5-6",
      inputTokens: 0, outputTokens: (i * 17) % 101, cacheCreationTokens: 0, cacheReadTokens: 0, cacheCreation1hTokens: 0,
    }));
    const memory = new VerificationStore(row => row.outputTokens);
    const disk = new VerificationStore(row => row.outputTokens, 10_000);
    const files = async () => (await readdir(tmpdir())).filter((name) => name.startsWith("wbm-verify-"));
    const before = await files();
    try {
      for (const row of rows) { memory.add(row); disk.add(row); }
      const expected = await memory.sample(500, Infinity, Date.now);
      expect(expected.requests).toHaveLength(500);
      expect(expected.total).toBe(1_000);
      expect(await disk.sample(500, Infinity, Date.now)).toEqual(expected);
      expect((await files()).length).toBeGreaterThan(before.length);
    } finally {
      disk.close();
      memory.close();
    }
    expect(process.listenerCount("SIGINT")).toBe(0);
  });

  it("distinguishes a retained-data limit from elapsed read time", async () => {
    const { dir, project, env } = await corpus();
    try {
      await writeFile(join(project, "session.jsonl"), [
        usage("first", 20), usage("second", 30),
      ].join("\n"));
      const result = await collectClaudeRequests(env, {
        maxRequestBytes: 400,
        budgetMs: 10_000,
        now: () => 100,
      });
      expect(result).toMatchObject({
        found: false,
        requests: [],
        failureReason: "memory-budget",
      });
      expect(result.timedOut).not.toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });


  it("counts a session after it crosses 64 MiB, retains fork dedup, and agrees with verify and warm cache", async () => {
    const { dir, project, env } = await corpus();
    try {
      const session = join(project, "session.jsonl");
      await writeFile(session, usage("request", 20) + "\n");
      expect((await collectClaudeNative(env)).entries[0]?.outputTokens).toBe(20);
      // Real transcripts grow mainly through tool output, not usage records.
      const tool = JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(1024 * 1024) } }) + "\n";
      for (let i = 0; i < 65; i++) await appendFile(session, tool);
      await appendFile(session, usage("request", 50) + "\n" + usage("second", 100));
      await writeFile(join(project, "fork.jsonl"), usage("request", 30));
      const cold = await collectClaudeNative(env);
      expect(cold.found).toBe(true);
      expect(cold.entries).toHaveLength(1);
      expect(cold.entries[0]).toMatchObject({ inputTokens: 20, outputTokens: 150, requestCount: 2 });
      const warm = await collectClaudeNative(env);
      expect(warm.entries).toEqual(cold.entries);
      expect(warm.filesScanned).toBe(0);
      const verified = await collectClaudeRequests(env);
      expect(verified.found).toBe(true);
      expect(verified.requests).toHaveLength(2);
      expect(verified.requests.reduce((sum, row) => sum + row.outputTokens, 0)).toBe(150);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 30_000);

  it("rejects excessive retained request data without persisting or returning a partial corpus", async () => {
    const { dir, project, env } = await corpus();
    try {
      const session = join(project, "session.jsonl");
      await writeFile(session, usage("first", 20) + "\n" + usage("second", 30));
      // One small usage record fits, but retaining both crosses this test budget.
      const result = await collectClaudeNative(env, { maxRequestBytes: 400 });
      expect(result).toMatchObject({ found: false, entries: [], timedOut: true });
      expect(JSON.parse(await readFile(nativeCachePath("claude", env), "utf8")).files[session]).toBeUndefined();
      expect(await collectClaudeRequests(env, { maxRequestBytes: 400 }))
        .toEqual({ found: false, requests: [], failureReason: "memory-budget" });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("rejects partial totals and stale cached usage when a single record exceeds the memory bound", async () => {
    const { dir, project, env } = await corpus();
    try {
      const session = join(project, "session.jsonl");
      await writeFile(session, usage("request", 20) + "\n");
      await collectClaudeNative(env);
      await appendFile(session, "x".repeat(1025));
      const result = await collectClaudeNative(env, { maxLineBytes: 1024 });
      expect(result).toMatchObject({ found: false, entries: [], timedOut: true });
      const cached = JSON.parse(await readFile(nativeCachePath("claude", env), "utf8"));
      expect(cached.files[session]).toBeUndefined();
      const verify = await collectClaudeRequests(env, { maxFileBytes: 1024 });
      expect(verify).toEqual({ found: false, requests: [], failureReason: "too-large" });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("oversized usage-free lines", () => {
  it("skips an oversized tool-result line and keeps counting the file (usage read and verify agree)", async () => {
    const { dir, project, env } = await corpus();
    try {
      const session = join(project, "session.jsonl");
      // A Read of a large PDF stores the base64 on one user line, far over the cap.
      const huge = JSON.stringify({ type: "user", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "t1", content: "A".repeat(4096) },
      ] } });
      await writeFile(session, [usage("first", 20), huge, usage("second", 30)].join("\n") + "\n");
      const result = await collectClaudeNative(env, { maxLineBytes: 1024 });
      expect(result.found).toBe(true);
      expect(result.timedOut).toBeUndefined();
      expect(result.entries[0]).toMatchObject({ outputTokens: 50, requestCount: 2 });
      const verify = await collectClaudeRequests(env, { maxFileBytes: 1024 });
      expect(verify.found).toBe(true);
      expect(verify.requests).toHaveLength(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("still fails the file when the oversized line may be an assistant (usage) record", async () => {
    const { dir, project, env } = await corpus();
    try {
      const session = join(project, "session.jsonl");
      const hugeAssistant = JSON.stringify({ message: { id: "m", role: "assistant", content: "B".repeat(4096),
        usage: { input_tokens: 1, output_tokens: 1 } } });
      await writeFile(session, [usage("first", 20), hugeAssistant].join("\n") + "\n");
      const result = await collectClaudeNative(env, { maxLineBytes: 1024 });
      expect(result).toMatchObject({ found: false, entries: [], timedOut: true });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("resyncs at the next newline when the skipped line spans several reads", async () => {
    const { dir, project } = await corpus();
    try {
      const file = join(project, "big.jsonl");
      const huge = JSON.stringify({ message: { role: "user", content: "C".repeat(200 * 1024) } });
      await writeFile(file, `{"a":1}\n${huge}\n{"b":2}`);
      const lines: string[] = [];
      const read = await readJsonlStream(file, (l) => lines.push(l), {
        deadline: Date.now() + 5_000,
        maxLineBytes: 1024,
        skipOversizedLine: (head) => head.includes('"role":"user"'),
      });
      expect(read).toEqual({ ok: true });
      expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("bounded JSONL streaming", () => {
  it("preserves UTF-8 across chunks, CRLF, empty lines, and an unterminated final line", async () => {
    const { dir, project } = await corpus();
    try {
      const path = join(project, "session.jsonl");
      const line = "x".repeat(64 * 1024 - 1) + "🔥";
      await writeFile(path, line + "\r\n\nlast");
      const lines: string[] = [];
      expect(await readJsonlStream(path, (s) => lines.push(s), { deadline: Infinity })).toEqual({ ok: true });
      expect(lines).toEqual([line + "\r", "", "last"]);
      expect(MAX_NATIVE_FILE_BYTES).toBe(64 * 1024 * 1024);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("refuses symlinks and stops within a file when the deadline expires", async () => {
    const { dir, project } = await corpus();
    try {
      const path = join(project, "session.jsonl");
      const link = join(project, "link.jsonl");
      await writeFile(path, "first\nsecond\n");
      await symlink(path, link, "file");
      expect(await readJsonlStream(link, () => {}, { deadline: Infinity })).toEqual({ ok: false, reason: "unreadable" });
      let clock = 0;
      const lines: string[] = [];
      const result = await readJsonlStream(path, (s) => { lines.push(s); clock = 2; }, { deadline: 1, now: () => clock });
      expect(result).toEqual({ ok: false, reason: "timed-out" });
      expect(lines).toEqual(["first"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});


describe("streaming cache completeness", () => {
  it("rejects a vanished file and a symlink even if the target matches a warm cache row", async () => {
    const { dir, project } = await corpus();
    try {
      const path = join(project, "session.jsonl");
      const target = join(project, "original.jsonl");
      await writeFile(path, "usage");
      const options = { files: [path], cachePath: join(dir, "cache.json"), version: 1,
        parseFile: (s: string) => [s], streamFile: async (p: string) => ({ ok: true as const, items: [await readFile(p, "utf8")] }),
        deadline: Infinity };
      expect((await readFilesWithCache(options)).itemsByFile).toEqual([["usage"]]);
      // Renaming preserves size/mtime/inode, reproducing the stat-following cache bypass.
      const { rename } = await import("node:fs/promises");
      await rename(path, target);
      await symlink(target, path, "file");
      expect(await readFilesWithCache(options)).toMatchObject({ itemsByFile: null, incomplete: true });
      await rm(path);
      expect(await readFilesWithCache(options)).toMatchObject({ itemsByFile: null, incomplete: true });
      await writeFile(path, "usage");
      expect(await readFilesWithCache({ ...options, streamFile: async () => { throw new Error("read failed"); } }))
        .toMatchObject({ itemsByFile: null, incomplete: true });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
