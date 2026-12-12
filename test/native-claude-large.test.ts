import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { appendFile, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectClaudeNative, collectClaudeRequests } from "../src/native/claude.js";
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
  it("caps after max-token dedup even when a later copy changes the winning timestamp", async () => {
    const { dir, project, env } = await corpus();
    const row = (id: string, tokens: number, hour: number) =>
      usage(id, tokens).replace("12:00", `${hour}:00`);
    try {
      // A newer but smaller copy of C must not bring it back. A larger copy
      // of A moves it below the cutoff. Equal timestamps keep first-seen order.
      const lines = [row("A", 1, 19), row("B", 2, 18), row("C", 3, 11),
        row("D", 4, 17), row("E", 5, 17), row("C", 1, 20), row("A", 9, 10), row("B", 8, 18)];
      await writeFile(join(project, "session.jsonl"), lines.join("\n"));
      const result = await collectClaudeRequests(env, { maxRequests: 2 });
      expect(result.truncated).toBe(true);
      expect(result.requests.map(r => r.outputTokens)).toEqual([8, 4]);
      expect(result.requests.map(r => r.reqHash)).toEqual(["B", "D"].map(id =>
        createHash("sha256").update(`${id}|${id}`).digest("hex").slice(0, 32)));
      await writeFile(join(project, "session.jsonl"), [lines[0], lines[1], lines[7]].join("\n"));
      const exact = await collectClaudeRequests(env, { maxRequests: 2 });
      expect(exact.truncated).toBe(false);
      expect(exact.requests.map(r => r.outputTokens)).toEqual([1, 8]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("verifies more than 64 MiB of estimated requests and keeps the newest 50,000 across files", async () => {
    const { dir, project, env } = await corpus();
    try {
      const start = Date.parse("2026-01-01T00:00:00Z");
      // Each distinct request costs at least 256 + 2 * (81 + 10) bytes.
      for (let batch = 0; batch < 16; batch++) {
        const rows = Array.from({ length: 10_000 }, (_, i) => {
          const n = i * 16 + batch;
          return usage(String(n).padStart(40, "0"), n + 1)
            .replace("2026-10-20T12:00:00Z", new Date(start + n).toISOString());
        });
        await writeFile(join(project, `${batch}.jsonl`), rows.join("\n"));
      }
      const result = await collectClaudeRequests(env, { budgetMs: 60_000 });
      expect(result.reason).toBeUndefined();
      expect(result.truncated).toBe(true);
      expect(result.requests).toHaveLength(50_000);
      expect(result.requests.every((r, i) => r.ts === start + 159_999 - i && r.outputTokens === 160_000 - i)).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 90_000);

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

  it("fails closed when the sample needs unavailable temporary storage", async () => {
    const { dir, project, env } = await corpus();
    try {
      const path = join(project, "session.jsonl");
      await writeFile(path, [usage("a", 1), usage("b", 2)].join("\n"));
      for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, path);
      expect(await collectClaudeRequests(env, { maxRequests: 1 }))
        .toEqual({ requests: [], found: false, reason: "scratch" });
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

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
        .toEqual({ found: false, requests: [], reason: "request-budget" });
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
      expect(verify).toEqual({ found: false, requests: [], reason: "too-large" });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("distinguishes a verify deadline from a transcript that vanished after listing", async () => {
    const { dir, project, env } = await corpus();
    try {
      const path = join(project, "session.jsonl");
      await writeFile(path, usage("first", 20) + "\n" + usage("second", 30));
      // Expire before opening the file, then while streaming it.
      for (const budgetMs of [0, 3]) {
        let clock = 0;
        expect(await collectClaudeRequests(env, { budgetMs, now: () => clock++ }))
          .toEqual({ found: false, requests: [], reason: "timed-out" });
      }
      let removed = false;
      const now = () => {
        if (!removed) unlinkSync(path);
        removed = true;
        return 0;
      };
      expect(await collectClaudeRequests(env, { now }))
        .toEqual({ found: false, requests: [], reason: "unreadable" });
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
