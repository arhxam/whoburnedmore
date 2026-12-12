import { describe, expect, it } from "vitest";
import type { ParsedRequest } from "../src/native/claude.js";
import { prepareVerifyUpload, verifyReadFailureLines } from "../src/verify-upload.js";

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

describe("prepareVerifyUpload", () => {
  it("marks a scan with skipped files as truncated even below the row cap", () => {
    const prepared = prepareVerifyUpload([request("provider-id", 100)], true);
    expect(prepared.truncated).toBe(true);
    expect(prepared.records).toHaveLength(1);
  });

  it("caps to the most recent records and never exposes raw provider ids", () => {
    const prepared = prepareVerifyUpload(
      [request("old-secret", 100), request("new-secret", 300), request("mid-secret", 200)],
      false,
      2,
    );
    expect(prepared.truncated).toBe(true);
    expect(prepared.records.map((r) => r.ts)).toEqual([300, 200]);
    expect(prepared.records.every((r) => !r.reqHash.includes("secret"))).toBe(true);
  });

  it("normalizes an external model id to the shared schema limit", () => {
    const [record] = prepareVerifyUpload(
      [request("id", 100, `  ${"m".repeat(200)}  `)],
      false,
    ).records;
    expect(record.model).toHaveLength(128);
  });
});
