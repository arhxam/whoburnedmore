import { describe, expect, it } from "vitest";
import type { ParsedRequest } from "../src/native/claude.js";
import { prepareVerifyUpload } from "../src/verify-upload.js";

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

describe("prepareVerifyUpload", () => {
  it("marks a timed-out local scan as truncated even when it is below the row cap", () => {
    const prepared = prepareVerifyUpload([request("provider-id", 100)], true);
    expect(prepared.truncated).toBe(true);
    expect(prepared.records).toHaveLength(1);
  });

  it("samples every day instead of only the newest, and never exposes raw provider ids", () => {
    const on = (date: string, n: number, from: number) =>
      Array.from({ length: n }, (_, i) => ({ ...request(`${date}-secret-${i}`, from + i), date }));
    const all = [...on("2026-06-18", 500, 1_000), ...on("2026-06-19", 3, 5_000), ...on("2026-06-20", 5_000, 9_000)];
    const prepared = prepareVerifyUpload(all, false, 103);
    expect(prepared.truncated).toBe(true);
    expect(prepared.records).toHaveLength(103);
    const ofDay = (d: string) => prepared.records.filter((r) => r.date === d);
    // The small day is whole; the two big ones share the rest evenly.
    expect(["2026-06-18", "2026-06-19", "2026-06-20"].map((d) => ofDay(d).length)).toEqual([50, 3, 50]);
    expect(prepared.records.map((r) => r.ts)).toEqual(prepared.records.map((r) => r.ts).sort((a, b) => b - a));
    // Spread over the day, not its last minutes, and the same on every run.
    const newestDay = ofDay("2026-06-20").map((r) => r.ts);
    expect(Math.min(...newestDay)).toBeLessThan(9_000 + 1_000);
    expect(prepareVerifyUpload([...all].reverse(), false, 103)).toEqual(prepared);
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
