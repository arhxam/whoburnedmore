import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParsedRequest } from "../src/native/claude.js";
import { VerifyRequests, verifyRecord } from "../src/native/verify-requests.js";
import { verifyReadFailureLines } from "../src/verify-upload.js";

const request = (key: string, ts: number, model = "claude-sonnet-4-6"): ParsedRequest => ({
  key,
  hasRealId: true,
  date: "2026-06-20",
  ts,
  model,
  inputTokens: 10,
  outputTokens: 5,
  cacheCreationTokens: 2,
  cacheReadTokens: 20,
});

describe("verify read failures", () => {
  it.each([
    ["request-budget", /64 MiB.*memory/i],
    ["scratch", /temporary storage/],
    ["too-large", /single.*line/i],
    ["unreadable", /could not read/i],
    ["permission-denied", /permission/i],
    ["timed-out", /time limit/i],
  ] as const)("explains %s and only suggests an idle retry for a timeout", (reason, expected) => {
    const [message, hint] = verifyReadFailureLines(reason);
    expect(message).toMatch(expected);
    expect(message).toContain("nothing was sent");
    expect(hint.includes("idle")).toBe(reason === "timed-out");
  });
});

describe("verification sample", () => {
  it("only buffers projected fields and releases scratch files on success or timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-test-"));
    try {
      for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, dir);
      for (const deadline of [Infinity, 1]) {
        const sample = new VerifyRequests(64 * 1024, 2);
        try {
          sample.add(request("old-secret", 100), 37);
          sample.add(request("new-secret", 300), 37);
          expect(readdirSync(dir)).toEqual([]);
          sample.add(request("mid-secret", 200), 37);
          let clock = 0;
          const result = await sample.finish(deadline, () => clock++);
          const scratch = join(dir, readdirSync(dir)[0]);
          const files = readdirSync(scratch);
          expect(files.length).toBeGreaterThan(0);
          for (const file of files) {
            const path = join(scratch, file);
            expect(readFileSync(path, "utf8")).not.toContain("secret");
            if (process.platform !== "win32") expect(statSync(path).mode & 0o077).toBe(0);
          }
          if (deadline === 1) {
            expect(result).toEqual({ reason: "timed-out" });
          } else {
            if ("reason" in result) throw new Error(result.reason);
            expect(result.truncated).toBe(true);
            expect(result.requests.map(r => r.ts)).toEqual([300, 200]);
            expect(JSON.stringify(result.requests)).not.toMatch(/secret|order|tokens"/);
          }
        } finally { sample.close(); }
        expect(readdirSync(dir)).toEqual([]);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves the UTF-16 cutoff and trimming when copying oversized model names", () => {
    const long = "m".repeat(127) + "🔥" + "x".repeat(1024 * 1024);
    expect(verifyRecord(request("id", 100, "  " + long)).model).toBe(long.slice(0, 128));
    const padding = " ".repeat(1024 * 1024);
    expect(verifyRecord(request("id", 100, padding + "claude-sonnet-4-6")).model).toBe("claude-sonnet-4-6");
    expect(verifyRecord(request("id", 100, padding)).model).toBe("unknown");
  });
});
