import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectContinue } from "../src/continue.js";
import { readJsonArrayStream } from "../src/native/json-array-stream.js";
import { collectVscodeAgent } from "../src/native/vscode-agents.js";

let dir = "";
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "wbm-big-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const put = async (path: string, content: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
};
const at = (day: number) => new Date(2026, 5, day, 12).getTime();
const request = (day: number, tokensIn: number) => ({
  ts: at(day), type: "say", say: "api_req_started",
  text: JSON.stringify({ request: 'a "quoted" [ { \\ brace', tokensIn, tokensOut: 1, cost: 0.5 }),
  modelInfo: { modelId: "claude-sonnet-4-5" },
});
const chatter = (day: number) => ({ ts: at(day), say: "text", text: "é\u2028}]\"\\".repeat(50), nested: [[{}], {}] });

describe("Cline and Roo tasks over the whole-file cap", () => {
  const read = (maxFileBytes?: number) => collectVscodeAgent({
    tool: "cline", extIds: ["ext"], roots: [dir],
    cachePath: join(dir, `cache-${maxFileBytes}.json`), maxFileBytes,
  });
  const task = (id: string) => join(dir, "ext", "tasks", id, "ui_messages.json");

  it("counts them exactly like a small one", async () => {
    const messages = [chatter(20), request(20, 100), chatter(20), request(20, 7), request(21, 30)];
    await put(task("a"), JSON.stringify(messages, null, 1));
    await put(task("b"), JSON.stringify([request(21, 5)]));
    const whole = await read();
    const streamed = await read(300);
    expect(whole.entries).toHaveLength(2);
    expect(streamed.entries).toEqual(whole.entries);
    expect(streamed.timedOut).toBeUndefined();
  });

  it("withholds only the days an unreadable one can touch", async () => {
    await put(task("big"), JSON.stringify([chatter(20), request(20, 100)]).slice(0, -1)); // cut off
    await utimes(task("big"), new Date(at(20)), new Date(at(20)));
    await put(task("small"), JSON.stringify([request(20, 5)]));
    await put(task("later"), JSON.stringify([request(21, 9)]));
    const result = await read(500);
    expect(result.entries.map((e) => [e.date, e.inputTokens])).toEqual([["2026-06-21", 9]]);
    expect(result.timedOut).toBe(true);
  });
});

it("streams a Continue ledger over the whole-file cap", async () => {
  const line = (n: number) => JSON.stringify({ eventName: "tokensGenerated", model: "gpt-4o", promptTokens: n, generatedTokens: 1, timestamp: new Date(at(20)).toISOString() });
  await put(join(dir, "dev_data", "0.2.0", "tokensGenerated.jsonl"), [line(10), "{broken", line(20), ""].join("\n"));
  const read = (maxFileBytes?: number) =>
    collectContinue({ continueDir: dir, cachePath: join(dir, `c-${maxFileBytes}.json`), maxFileBytes });
  const streamed = await read(50);
  expect(streamed.entries).toMatchObject([{ inputTokens: 30, outputTokens: 2, requestCount: 2 }]);
  expect(streamed.entries).toEqual((await read()).entries);
  expect(streamed.timedOut).toBeUndefined();
});

describe("readJsonArrayStream", () => {
  const collect = async (content: string, opts = {}) => {
    await put(join(dir, "f.json"), content);
    const seen: unknown[] = [];
    const result = await readJsonArrayStream(join(dir, "f.json"), (j) => seen.push(JSON.parse(j)), { deadline: Infinity, ...opts });
    return { result, seen };
  };

  it("keeps objects whole across read boundaries", async () => {
    const rows = Array.from({ length: 5_000 }, (_, i) => ({ i, text: "ü\\\"[{".repeat(40) }));
    const { result, seen } = await collect(JSON.stringify(rows));
    expect(result).toEqual({ ok: true });
    expect(seen).toEqual(rows);
  });

  it("refuses files that are not one complete array, or hold a giant object", async () => {
    for (const bad of ["", "{}", '[{"a":1}', '[{"a":"x]', "[]]", "[][]"]) {
      expect((await collect(bad)).result, bad).toEqual({ ok: false, reason: "unreadable" });
    }
    expect((await collect("[]")).result).toEqual({ ok: true });
    expect((await collect(JSON.stringify([{ a: "x".repeat(600_000) }]), { maxObjectBytes: 1_000 })).result)
      .toEqual({ ok: false, reason: "too-large" });
  });
});
