import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cursorCookie, fetchCursorEvents, grokBotReportStatus, mapCursorEvents, readCursorToken } from "../src/cursor.js";

// Shape captured from POST cursor.com/api/dashboard/get-filtered-usage-events.
describe("mapCursorEvents", () => {
  it("distinguishes explicit Grok Bot zeros from missing counters and unrelated events", () => {
    const event = { timestamp: "1781012410601", model: "grok-bot-default",
      tokenUsage: { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 } };
    expect(mapCursorEvents([event]).entries).toEqual([]);
    expect(grokBotReportStatus([event])).toBe("zero");
    expect(grokBotReportStatus([])).toBe("read");
    expect(grokBotReportStatus([{ ...event, model: "grok-4.7" }])).toBe("read");
    expect(grokBotReportStatus([{ ...event, tokenUsage: { totalCents: 4 } }])).toBe("read");
    expect(grokBotReportStatus([event, { ...event, tokenUsage: { cacheReadTokens: 3 } }])).toBe("read");
  });

  const events = [
    {
      timestamp: "1781012410601",
      model: "claude-opus-4-8-thinking-high",
      tokenUsage: {
        inputTokens: 100,
        outputTokens: 60,
        cacheWriteTokens: 150,
        cacheReadTokens: 5000,
        totalCents: 486.07,
      },
    },
    // No tokenUsage (errored/included event) → skipped.
    { timestamp: "1781012319855", model: "claude-opus-4-8-thinking-high" },
    // Same day + model → merges into the first entry.
    {
      timestamp: "1781012410000",
      model: "claude-opus-4-8-thinking-high",
      tokenUsage: { inputTokens: 10, outputTokens: 5, totalCents: 13.93 },
    },
  ];

  it("folds events into cursor daily entries (merged by date+model) with USD cost", () => {
    const { entries, blocks } = mapCursorEvents(events);
    expect(entries).toHaveLength(1);
    const e = entries[0];
    expect(e.tool).toBe("cursor");
    expect(e.model).toBe("claude-opus-4-8-thinking-high");
    expect(e.inputTokens).toBe(110);
    expect(e.outputTokens).toBe(65);
    expect(e.cacheReadTokens).toBe(5000);
    expect(e.costUSD).toBeCloseTo(5.0, 2); // (486.07 + 13.93) / 100
    expect(e.origin).toBe("cli");
    expect(e.verified).toBe(false);
    expect(blocks.length).toBeGreaterThanOrEqual(1);
    expect(blocks[0].totalTokens).toBeGreaterThan(0);
  });

  it("files Grok Bot's grok-bot-* / sand-* models under tool grokbot, the rest under cursor", () => {
    const { entries, blocks } = mapCursorEvents([
      ...events,
      // Model ids as stored in production (2026-12-04), with and without `product`.
      { timestamp: "1781012410601", model: "grok-bot-default", product: "grok-bot",
        tokenUsage: { inputTokens: 40, outputTokens: 10, totalCents: 25 } },
      { timestamp: "1781012410602", model: "grok-bot-default",
        tokenUsage: { inputTokens: 60, outputTokens: 0, totalCents: 0 } },
      { timestamp: "1781012410603", model: "grok-bot-cua", tokenUsage: { inputTokens: 7 } },
      { timestamp: "1781012410604", model: "sand-default", tokenUsage: { inputTokens: 3 } },
      // A product tag alone does not move a normal model id (it would create a
      // second key next to rows older CLIs already stored under cursor).
      { timestamp: "1781012410605", model: "grok-4.7", product: "grok-bot",
        tokenUsage: { inputTokens: 5 } },
      // A model id the wire sanitizer would hash stays on cursor, matching what
      // the API (which only sees the hash) does for older CLIs.
      { timestamp: "1781012410606", model: "grok-bot (beta)", tokenUsage: { inputTokens: 2 } },
    ]);
    const byKey = Object.fromEntries(entries.map((e) => [`${e.tool}|${e.model}`, e]));
    expect(Object.keys(byKey).sort()).toEqual([
      "cursor|claude-opus-4-8-thinking-high",
      "cursor|grok-4.7",
      "cursor|grok-bot (beta)",
      "grokbot|grok-bot-cua",
      "grokbot|grok-bot-default",
      "grokbot|sand-default",
    ]);
    expect(byKey["grokbot|grok-bot-default"].inputTokens).toBe(100);
    expect(byKey["grokbot|grok-bot-default"].costUSD).toBeCloseTo(0.25, 4);
    // Peak-hours blocks still count every event on the account.
    const blockTokens = blocks.reduce((n, b) => n + b.totalTokens, 0);
    const entryTokens = entries.reduce(
      (n, e) => n + e.inputTokens + e.outputTokens + e.cacheCreationTokens + e.cacheReadTokens, 0);
    expect(blockTokens).toBe(entryTokens);
  });

  it("skips events without tokenUsage or timestamp", () => {
    expect(mapCursorEvents([{ model: "x" }]).entries).toEqual([]);
    expect(mapCursorEvents([{ tokenUsage: { inputTokens: 5 } }]).entries).toEqual([]);
  });

  it("skips impossible timestamps instead of throwing or poisoning the payload", () => {
    const bad = [
      { timestamp: "1", model: "x", tokenUsage: { inputTokens: 5 } },
      {
        timestamp: String(Number.MAX_VALUE),
        model: "x",
        tokenUsage: { inputTokens: 5 },
      },
    ];
    expect(() => mapCursorEvents(bad)).not.toThrow();
    expect(mapCursorEvents(bad)).toEqual({ entries: [], blocks: [] });
  });
});

describe("cursorCookie", () => {
  it("builds the WorkosCursorSessionToken cookie from the JWT sub", () => {
    const payload = Buffer.from(
      JSON.stringify({ sub: "google-oauth2|user_01" }),
    ).toString("base64url");
    const token = `h.${payload}.sig`;
    expect(cursorCookie(token)).toBe(
      `WorkosCursorSessionToken=google-oauth2|user_01%3A%3A${token}`,
    );
  });

  it("returns null for a non-JWT token", () => {
    expect(cursorCookie("notajwt")).toBeNull();
  });
});

describe("Cursor SQLite fallback", () => {
  it("never executes a PATH-shadowed sqlite3 binary", () => {
    const root = mkdtempSync(join(tmpdir(), "wbm-sqlite-path-"));
    const marker = join(root, "executed");
    const fake = join(root, "sqlite3");
    const db = join(root, "invalid.db");
    writeFileSync(fake, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`);
    writeFileSync(db, "not sqlite");
    chmodSync(fake, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${root}:${originalPath ?? ""}`;
    try {
      expect(readCursorToken(db)).toBeNull();
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Cursor token read via node:sqlite", () => {
  it("closes the database handle even when the query throws (missing ItemTable)", async () => {
    let sqlite: typeof import("node:sqlite");
    try {
      sqlite = await import("node:sqlite");
    } catch {
      return; // node:sqlite needs Node 22.5+
    }
    const root = mkdtempSync(join(tmpdir(), "wbm-sqlite-close-"));
    const db = join(root, "state.vscdb");
    const setup = new sqlite.DatabaseSync(db);
    setup.exec("CREATE TABLE other (k TEXT)");
    setup.close();
    const close = vi.spyOn(sqlite.DatabaseSync.prototype, "close");
    try {
      readCursorToken(db);
      expect(close).toHaveBeenCalled();
    } finally {
      close.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("fetchCursorEvents pagination", () => {
  afterEach(() => vi.unstubAllGlobals());

  const okPage = (events: unknown[]) =>
    new Response(JSON.stringify({ usageEventsDisplay: events }), { status: 200 });

  it("stops cleanly on a short (final) page and returns all events", async () => {
    const full = Array.from({ length: 2 }, (_, i) => ({ timestamp: String(i) }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(okPage(full)) // full page → keep going
      .mockResolvedValueOnce(okPage([{ timestamp: "x" }])); // short page → stop
    vi.stubGlobal("fetch", fetchMock);
    const events = await fetchCursorEvents("cookie", 30, 2);
    expect(events).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("drops the partly-fetched boundary day when the page cap is reached", async () => {
    const day = (iso: string) => String(Date.parse(iso));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(okPage([{ timestamp: day("2026-11-06T12:00:00") }, { timestamp: day("2026-11-05T12:00:00") }]))
      .mockResolvedValueOnce(okPage([{ timestamp: day("2026-11-05T09:00:00") }, { timestamp: day("2026-11-04T12:00:00") }]));
    vi.stubGlobal("fetch", fetchMock);
    // Two full pages with maxPages=2: the history continues past 2026-11-04.
    const events = await fetchCursorEvents("cookie", 2, 2);
    expect(events.map((e) => new Date(Number(e.timestamp)).getDate())).toEqual([6, 5, 5]);
  });

  it("throws on a mid-pagination HTTP error rather than returning partial data", async () => {
    // First page succeeds (full), second page 500s. Returning the first page's
    // events would let a partial snapshot overwrite recent-day Cursor totals, so
    // we must abort instead.
    const full = Array.from({ length: 2 }, (_, i) => ({ timestamp: String(i) }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(okPage(full))
      .mockResolvedValueOnce(new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchCursorEvents("cookie", 30, 2)).rejects.toThrow(/HTTP 500/);
  });
});
