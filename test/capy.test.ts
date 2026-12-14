import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CAPY_READ_BUDGET_MS,
  CAPY_WINDOW_DAYS,
  aggregateCapySeries,
  collectCapyNative,
  pickCapyMember,
  readCapyKey,
  type CapySeriesRow,
} from "../src/capy.js";
import { sanitizeDailyEntries } from "../src/wire-sanitize.js";

// Shape captured from GET https://api.capy.ai/api/v1/usage/series
// ?granularity=day&groupBy=item on 2026-12-12. Numbers here are synthetic.
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

function row(over: Partial<CapySeriesRow> = {}): CapySeriesRow {
  const captured = {
    start: "2026-12-02T00:00:00.000Z",
    end: "2026-12-03T00:00:00.000Z",
    dimensions: {
      itemType: "llm",
      itemId: "openai/gpt-5.6-luna",
      model: "openai/gpt-5.6-luna",
      label: "GPT-5.6 Luna",
    },
    llmDollars: 0,
    imageDollars: 0,
    vmDollars: 0,
    standaloneTokenFeeDollars: 0,
    billedDollars: 0,
    referenceDollars: { connectedSubscription: 0, byok: 0 },
    tokens: {
      inputTokens: 1889,
      outputTokens: 63,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  };
  return { ...captured, ...over };
}

const dayAt = (offsetDays: number): string =>
  new Date(Date.UTC(2026, 9, 26) + offsetDays * 86_400_000).toISOString();

describe("aggregateCapySeries", () => {
  it("maps one row onto a capy daily entry, cache write counted as cache creation", () => {
    const [entry] = aggregateCapySeries(
      [
        row({
          dimensions: { itemType: "llm", itemId: "particle/particle-1", model: "particle/particle-1" },
          billedDollars: 4.25,
          tokens: {
            inputTokens: 268_686_548,
            outputTokens: 1_802_856,
            cacheReadTokens: 263_209_728,
            cacheWriteTokens: 8_530,
          },
        }),
      ],
      NOW,
    );
    expect(entry).toEqual({
      date: "2026-12-02",
      tool: "capy",
      model: "particle/particle-1",
      inputTokens: 268_686_548,
      outputTokens: 1_802_856,
      cacheCreationTokens: 8_530,
      cacheReadTokens: 263_209_728,
      costUSD: 4.25,
      origin: "cli",
      verified: false,
    });
  });

  it('coerces "Infinity", "NaN", null, string and negative values to usable numbers', () => {
    const [entry] = aggregateCapySeries(
      [
        row({
          billedDollars: "Infinity",
          tokens: {
            inputTokens: "Infinity",
            outputTokens: null,
            cacheReadTokens: "-Infinity",
            cacheWriteTokens: "NaN",
          },
        }),
        row({
          billedDollars: "0.5",
          tokens: {
            inputTokens: "1234.7",
            outputTokens: -90,
            cacheReadTokens: "0",
            cacheWriteTokens: 3,
          },
        }),
      ],
      NOW,
    );
    expect(entry.inputTokens).toBe(1235);
    expect(entry.outputTokens).toBe(0);
    expect(entry.cacheCreationTokens).toBe(3);
    expect(entry.cacheReadTokens).toBe(0);
    expect(entry.costUSD).toBe(0.5);
  });

  it("folds repeated rows per day and per model, and keeps days apart", () => {
    const entries = aggregateCapySeries(
      [
        row({ tokens: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }),
        row({ tokens: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 7, cacheWriteTokens: 0 } }),
        row({
          start: "2026-12-03T00:00:00.000Z",
          tokens: { inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
        row({
          dimensions: { itemType: "llm", itemId: "openai/gpt-6-luna", model: "openai/gpt-6-luna" },
          tokens: { inputTokens: 40, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
      ],
      NOW,
    );
    const luna = entries.filter((e) => e.model === "openai/gpt-5.6-luna");
    expect(luna.map((e) => [e.date, e.inputTokens])).toEqual([
      ["2026-12-02", 15],
      ["2026-12-03", 100],
    ]);
    expect(luna[0].outputTokens).toBe(3);
    expect(luna[0].cacheReadTokens).toBe(7);
    expect(entries.find((e) => e.model === "openai/gpt-6-luna")?.date).toBe("2026-12-02");
  });

  it("drops rows with no tokens and rows billed for something other than a model", () => {
    const entries = aggregateCapySeries(
      [
        // A machine-time row: dollars, no tokens.
        row({
          dimensions: { itemType: "machine", itemId: "large", model: null },
          billedDollars: 12,
          tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
        // A code-review fee.
        row({ dimensions: { itemType: "review", itemId: "review", model: null }, billedDollars: 2 }),
        // A completely empty bucket.
        row({ tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }),
        // Only this one is real model usage.
        row({ tokens: { inputTokens: 7, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }),
      ],
      NOW,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].model).toBe("openai/gpt-5.6-luna");
  });

  it("falls back from model to item id to the tool name, and rejects impossible days", () => {
    const entries = aggregateCapySeries(
      [
        row({ dimensions: { itemType: "llm", itemId: "openai/gpt-6-luna", model: null } }),
        row({
          start: "2026-12-04T00:00:00.000Z",
          dimensions: { itemType: "llm", itemId: null, model: null },
        }),
        row({ start: "2026-02-31T00:00:00.000Z" }),
        row({ start: "not-a-date" }),
        row({ start: "2099-01-01T00:00:00.000Z" }),
      ],
      NOW,
    );
    expect(entries.map((e) => [e.date, e.model])).toEqual([
      ["2026-12-02", "openai/gpt-6-luna"],
      ["2026-12-04", "capy"],
    ]);
  });

  it("survives the wire boundary as a normal cli row", () => {
    const safe = sanitizeDailyEntries(aggregateCapySeries([row({ billedDollars: 1 })], NOW));
    expect(safe).toHaveLength(1);
    expect(safe[0].tool).toBe("capy");
    expect(safe[0].origin).toBe("cli");
    expect(safe[0].verified).toBe(false);
  });
});

describe("readCapyKey", () => {
  it("prefers CAPY_API_KEY over CAPY_API_KEY_FILE", () => {
    const home = mkdtempSync(join(tmpdir(), "wbm-capy-home-"));
    const file = join(home, "named.env");
    writeFileSync(file, "CAPY_API_KEY=capy_test_file\n");
    expect(readCapyKey({ CAPY_API_KEY: " capy_test_env " }, { home })).toBe("capy_test_env");
    expect(readCapyKey({ CAPY_API_KEY_FILE: file }, { home })).toBe("capy_test_file");
  });

  it("reads a bare key, a quoted key and ignores comments and other variables", () => {
    const read = (text: string) => readCapyKey({}, { home: "/nowhere", readFile: () => text });
    expect(read("capy_test_bare\n")).toBe("capy_test_bare");
    expect(read('# usage key\nCAPY_API_KEY="capy_test_quoted"\n')).toBe("capy_test_quoted");
    expect(read("OTHER=1\nCAPY_API_KEY='capy_test_named'\n")).toBe("capy_test_named");
    expect(read("OTHER=capy_test_other\n")).toBeNull();
    expect(read("not a key\n")).toBeNull();
    expect(read("")).toBeNull();
  });

  it("falls back to ~/.config/capy/usage.env, honoring XDG_CONFIG_HOME", () => {
    const home = mkdtempSync(join(tmpdir(), "wbm-capy-xdg-"));
    const xdg = join(home, "xdg");
    const wanted = join(xdg, "capy", "usage.env");
    const readFile = (path: string) => {
      if (path !== wanted) throw new Error("ENOENT");
      return "CAPY_API_KEY=capy_test_xdg\n";
    };
    expect(readCapyKey({}, { home, readFile })).toBeNull();
    expect(readCapyKey({ XDG_CONFIG_HOME: xdg }, { home, readFile })).toBe("capy_test_xdg");
  });
});

/** A fetch stub that answers with queued responses and records every call. */
function fetchQueue(responses: Response[]) {
  const calls: URL[] = [];
  const impl = (async (input: URL | RequestInfo) => {
    calls.push(new URL(String(input)));
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra request");
    return next;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const page = (items: CapySeriesRow[], cursor: string | null = null) =>
  new Response(
    JSON.stringify({ currency: "USD", granularity: "day", groupBy: ["item"], items, cursor }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

const collect = (impl: typeof fetch, over: Record<string, unknown> = {}) =>
  collectCapyNative({
    env: { CAPY_API_KEY: "capy_test_0000", CAPY_USER_ID: "user_me" },
    home: "/nowhere",
    fetchImpl: impl,
    now: () => NOW,
    ...over,
  });

describe("collectCapyNative", () => {
  it("makes no request without a key or in offline mode", async () => {
    const q = fetchQueue([]);
    await expect(
      collectCapyNative({ env: {}, home: "/nowhere", fetchImpl: q.impl, now: () => NOW }),
    ).resolves.toEqual({ entries: [], found: false });
    await expect(collect(q.impl, { offline: true })).resolves.toEqual({
      entries: [],
      found: false,
    });
    expect(q.calls).toHaveLength(0);
  });

  it("asks for a day-only window for the last 90 days with the bearer key", async () => {
    const q = fetchQueue([page([row()])]);
    const res = await collect(q.impl);
    expect(res.found).toBe(true);
    expect(res.entries).toHaveLength(1);
    expect(q.calls).toHaveLength(1);
    const url = q.calls[0];
    expect(url.origin).toBe("https://api.capy.ai");
    expect(url.pathname).toBe("/api/v1/usage/series");
    expect(url.searchParams.get("granularity")).toBe("day");
    expect(url.searchParams.getAll("groupBy")).toEqual(["item"]);
    // A window whose bounds carry a time component is silently truncated.
    expect(url.searchParams.get("from")).toBe(
      new Date(NOW - CAPY_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10),
    );
    // `to` is exclusive, so tomorrow: today's buckets must be read.
    expect(url.searchParams.get("to")).toBe("2026-12-15");
    expect(url.searchParams.getAll("userIds")).toEqual(["user_me"]);
  });

  it("follows the cursor until the API stops offering one", async () => {
    const q = fetchQueue([
      page([row()], "1797033600000:abc"),
      page([row({ start: "2026-12-03T00:00:00.000Z" })], "1797120000000:def"),
      page([row({ start: "2026-12-04T00:00:00.000Z" })]),
    ]);
    const res = await collect(q.impl);
    expect(q.calls).toHaveLength(3);
    expect(q.calls[1].searchParams.get("cursor")).toBe("1797033600000:abc");
    expect(q.calls[2].searchParams.get("cursor")).toBe("1797120000000:def");
    expect(res.entries.map((e) => e.date)).toEqual(["2026-12-02", "2026-12-03", "2026-12-04"]);
  });

  it("treats a rejected key as a clean no-op, not a failure", async () => {
    const q = fetchQueue([new Response('{"_tag":"capy/Unauthorized"}', { status: 401 })]);
    await expect(collect(q.impl)).resolves.toEqual({ entries: [], found: false });
  });

  it("sends nothing at all when a page fails mid-pagination", async () => {
    const q = fetchQueue([
      page([row()], "1797033600000:abc"),
      new Response("upstream unavailable", { status: 503 }),
    ]);
    await expect(collect(q.impl)).resolves.toEqual({
      entries: [],
      found: false,
      timedOut: true,
    });
  });

  it("sends nothing when the body is not the expected JSON", async () => {
    const q = fetchQueue([new Response("<html>maintenance</html>", { status: 200 })]);
    await expect(collect(q.impl)).resolves.toEqual({
      entries: [],
      found: false,
      timedOut: true,
    });
  });

  it("drops the last day it saw when the page cap stops the read early", async () => {
    const q = fetchQueue(
      Array.from({ length: 40 }, (_, i) => page([row({ start: dayAt(i) })], `cursor-${i}`)),
    );
    const res = await collect(q.impl);
    expect(q.calls).toHaveLength(40);
    expect(res.entries).toHaveLength(39);
    expect(res.entries.at(-1)?.date).toBe(dayAt(38).slice(0, 10));
  });

  it("stops paginating when the read budget is spent", async () => {
    let calls = 0;
    // The window and deadline read the clock three times, then the first page
    // check passes; every later read lands past the budget.
    const now = () => (++calls > 4 ? NOW + CAPY_READ_BUDGET_MS + 1 : NOW);
    const q = fetchQueue([page([row()], "1797033600000:abc"), page([row()])]);
    const res = await collectCapyNative({
      env: { CAPY_API_KEY: "capy_test_0000", CAPY_USER_ID: "user_me" },
      home: "/nowhere",
      fetchImpl: q.impl,
      now,
    });
    expect(q.calls).toHaveLength(1);
    // The single day read is also the boundary day, so it is not offered.
    expect(res.entries).toHaveLength(0);
  });
});

const members = (items: Array<{ id: string; email?: string }>) =>
  new Response(JSON.stringify({ items }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

describe("Capy member scoping (the key reads the whole organization)", () => {
  const keyOnly = { CAPY_API_KEY: "capy_test_0000" };

  it("scopes a one-person organization to its only member", async () => {
    const q = fetchQueue([members([{ id: "user_solo", email: "me@example.com" }]), page([row()])]);
    const res = await collect(q.impl, { env: keyOnly });
    expect(q.calls.map((u) => u.pathname)).toEqual(["/api/v1/users", "/api/v1/usage/series"]);
    expect(q.calls[1].searchParams.getAll("userIds")).toEqual(["user_solo"]);
    expect(res.entries).toHaveLength(1);
  });

  it("sends nothing for a team organization when no member is chosen", async () => {
    const q = fetchQueue([
      members([
        { id: "user_a", email: "a@example.com" },
        { id: "user_b", email: "b@example.com" },
      ]),
    ]);
    await expect(collect(q.impl, { env: keyOnly })).resolves.toEqual({ entries: [], found: false });
    // The series (the team's spend) is never even requested.
    expect(q.calls).toHaveLength(1);
  });

  it("picks the member CAPY_USER_EMAIL names, case-insensitively", async () => {
    const q = fetchQueue([
      members([
        { id: "user_a", email: "a@example.com" },
        { id: "user_b", email: "B@Example.com" },
      ]),
      page([row()]),
    ]);
    await collect(q.impl, { env: { ...keyOnly, CAPY_USER_EMAIL: "b@example.com" } });
    expect(q.calls[1].searchParams.getAll("userIds")).toEqual(["user_b"]);
  });

  it("CAPY_USER_ID skips the member lookup", async () => {
    const q = fetchQueue([page([row()])]);
    await collect(q.impl);
    expect(q.calls.map((u) => u.pathname)).toEqual(["/api/v1/usage/series"]);
  });

  it("a rejected member lookup is a clean no-op", async () => {
    const q = fetchQueue([new Response("{}", { status: 403 })]);
    await expect(collect(q.impl, { env: keyOnly })).resolves.toEqual({ entries: [], found: false });
  });

  it("pickCapyMember never guesses", () => {
    expect(pickCapyMember([], {})).toBeNull();
    expect(pickCapyMember([{ id: "u1" }, { id: "u2" }], {})).toBeNull();
    expect(pickCapyMember([{ id: "u1", email: "x@y.z" }], { CAPY_USER_EMAIL: "nobody@y.z" })).toBeNull();
    expect(pickCapyMember([{ id: "u1" }], {})).toBe("u1");
    expect(pickCapyMember([{ id: "u1" }, { id: "u2" }], { CAPY_USER_ID: " u2 " })).toBe("u2");
  });
});
