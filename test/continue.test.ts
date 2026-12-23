import { describe, expect, it } from "vitest";
import { appendFile, chmod, mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTINUE_CACHE_VERSION,
  collectContinue,
  mapContinueRecords,
  parseContinueJsonl,
} from "../src/continue.js";

const total = (e: {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}) =>
  e.inputTokens + e.outputTokens + e.cacheCreationTokens + e.cacheReadTokens;

// A fixed local-noon so date bucketing is timezone-stable in CI.
const ISO = new Date(2026, 5, 10, 12, 0, 0).toISOString();
const EPOCH_MS = new Date(2026, 5, 10, 12, 0, 0).getTime();

describe("mapContinueRecords — token mapping", () => {
  it("maps a tokensGenerated event (prompt/generated + model + timestamp) with a request fingerprint", () => {
    const entries = mapContinueRecords([
      { model: "claude-sonnet-4-5", provider: "anthropic", promptTokens: 100, generatedTokens: 40, timestamp: ISO },
    ]);
    expect(entries).toHaveLength(1);
    const e = entries[0];
    expect(e.tool).toBe("continue");
    expect(e.inputTokens).toBe(100);
    expect(e.outputTokens).toBe(40);
    expect(total(e)).toBe(140);
    expect(e.requestCount).toBe(1);
    expect(e.origin).toBe("cli");
    expect(e.verified).toBe(false);
  });

  it("accepts an epoch-ms numeric timestamp as well as an ISO string", () => {
    const entries = mapContinueRecords([
      { model: "gpt-5", promptTokens: 10, generatedTokens: 5, timestamp: EPOCH_MS },
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0].date).toBe("2026-06-10");
  });
});

describe("mapContinueRecords — grouping & filtering", () => {
  it("groups by local date and model", () => {
    const nextDayIso = new Date(2026, 5, 11, 12, 0, 0).toISOString();
    const entries = mapContinueRecords([
      { model: "claude-sonnet-4-5", promptTokens: 10, generatedTokens: 1, timestamp: ISO },
      { model: "gpt-5", promptTokens: 20, generatedTokens: 1, timestamp: ISO },
      { model: "claude-sonnet-4-5", promptTokens: 30, generatedTokens: 1, timestamp: nextDayIso },
    ]);
    expect(entries).toHaveLength(3);
    expect(new Set(entries.map((e) => e.date)).size).toBe(2);
    expect(new Set(entries.map((e) => e.model)).size).toBe(2);
  });

  it("reads the real 0.2.0 record envelope and ignores sibling event types via eventName", () => {
    // Exactly the flat top-level shape Continue writes to
    // dev_data/0.2.0/tokensGenerated.jsonl (base fields + token fields).
    const real = {
      eventName: "tokensGenerated",
      schema: "0.2.0",
      timestamp: ISO,
      userId: "",
      userAgent: "vscode/1.x (Continue/1.x)",
      selectedProfileId: "local",
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      promptTokens: 1234,
      generatedTokens: 567,
    };
    // A record from a sibling file (autocomplete) that happens to share fields —
    // must NOT be counted because its eventName isn't tokensGenerated.
    const sibling = { eventName: "autocomplete", timestamp: ISO, model: "gpt-5", promptTokens: 99, generatedTokens: 99 };
    const entries = mapContinueRecords([real, sibling]);
    expect(entries).toHaveLength(1);
    expect(entries[0].model).toBe("claude-sonnet-4-5");
    expect(total(entries[0])).toBe(1234 + 567);
    expect(entries[0].requestCount).toBe(1);
  });

  it("skips records with no model, no timestamp, or zero tokens", () => {
    const entries = mapContinueRecords([
      { promptTokens: 5, generatedTokens: 5, timestamp: ISO }, // no model
      { model: "gpt-5", promptTokens: 5, generatedTokens: 5 }, // no timestamp
      { model: "gpt-5", promptTokens: 0, generatedTokens: 0, timestamp: ISO }, // no tokens
      { model: "gpt-5", promptTokens: 5, generatedTokens: 5, timestamp: 1 }, // 1970, before coding agents
      { model: "gpt-5", promptTokens: 5, generatedTokens: 5, timestamp: Number.MAX_VALUE }, // invalid Date
      { model: "gpt-5", promptTokens: 9, generatedTokens: 1, timestamp: ISO }, // the one real event
    ]);
    expect(entries).toHaveLength(1);
    expect(total(entries[0])).toBe(10);
  });

  it("estimates cost from the model (priced → >0, unknown → 0)", () => {
    const priced = mapContinueRecords([
      { model: "claude-sonnet-4-5", promptTokens: 1_000_000, generatedTokens: 1_000_000, timestamp: ISO },
    ]);
    expect(priced[0].costUSD).toBeGreaterThan(0);
    const unknown = mapContinueRecords([
      { model: "some-unlisted-model", promptTokens: 1_000_000, generatedTokens: 1_000_000, timestamp: ISO },
    ]);
    expect(unknown[0].costUSD).toBe(0);
  });
});

describe("parseContinueJsonl", () => {
  it("parses one-object-per-line JSONL and ignores blank/garbage lines", () => {
    const body = [
      JSON.stringify({ model: "gpt-5", promptTokens: 3, generatedTokens: 2, timestamp: ISO }),
      "",
      "not json",
      JSON.stringify({ model: "gpt-5", promptTokens: 1, generatedTokens: 1, timestamp: ISO }),
    ].join("\n");
    const entries = parseContinueJsonl(body);
    expect(entries).toHaveLength(1); // same date+model → grouped
    expect(total(entries[0])).toBe(7);
    expect(entries[0].requestCount).toBe(2);
  });
});

describe("collectContinue — reads dev_data on disk", () => {
  it("invalidates caches created before the hardened file/date semantics", () => {
    expect(CONTINUE_CACHE_VERSION).toBe(2);
  });

  it("reads dev_data/**/tokensGenerated.jsonl and aggregates, or found:false when absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wbm-continue-"));
    const dataDir = join(dir, "dev_data", "0.2.0");
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, "tokensGenerated.jsonl"),
      JSON.stringify({ model: "claude-sonnet-4-5", promptTokens: 100, generatedTokens: 20, timestamp: ISO }) + "\n",
    );
    // A sibling legacy event file can have token-like fields but no eventName.
    // Discovery must only read the purpose-built tokensGenerated ledger.
    await writeFile(
      join(dataDir, "autocomplete.jsonl"),
      JSON.stringify({ model: "claude-sonnet-4-5", promptTokens: 999, generatedTokens: 999, timestamp: ISO }) + "\n",
    );
    const env = { WHOBURNEDMORE_CONFIG_DIR: dir } as NodeJS.ProcessEnv;
    try {
      const res = await collectContinue({
        continueDir: dir,
        env,
        cachePath: join(dir, "cache.json"),
      });
      expect(res.found).toBe(true);
      expect(res.entries).toHaveLength(1);
      expect(total(res.entries[0])).toBe(120);
      expect(res.entries[0].requestCount).toBe(1);

      const empty = await collectContinue({
        continueDir: join(dir, "nope"),
        env,
        cachePath: join(dir, "cache2.json"),
      });
      expect(empty).toEqual({ entries: [], found: false, filesScanned: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("aborts rather than submitting a partial corpus when discovery exceeds its file cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wbm-continue-cap-"));
    try {
      for (let i = 0; i < 3; i += 1) {
        const schema = join(dir, "dev_data", String(i));
        await mkdir(schema, { recursive: true });
        await writeFile(
          join(schema, "tokensGenerated.jsonl"),
          JSON.stringify({ model: "gpt-5", promptTokens: 1, generatedTokens: 1, timestamp: ISO }),
        );
      }
      const result = await collectContinue({
        continueDir: dir,
        cachePath: join(dir, "cache.json"),
        maxFiles: 2,
      });
      expect(result).toMatchObject({ entries: [], found: false, timedOut: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("collectContinue — partial scans", () => {
  const canDenyRead = process.platform !== "win32" && process.getuid?.() !== 0;
  it.skipIf(!canDenyRead)("keeps last-good rows and still counts new usage when a schema directory is unreadable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wbm-continue-discovery-"));
    const lockedDir = join(dir, "dev_data", "0.1.0");
    const cachePath = join(dir, "cache.json");
    try {
      for (const schema of ["0.1.0", "0.2.0"]) {
        const dataDir = join(dir, "dev_data", schema);
        await mkdir(dataDir, { recursive: true });
        await writeFile(join(dataDir, "tokensGenerated.jsonl"), JSON.stringify({
          model: "gpt-5", promptTokens: 10, generatedTokens: 2, timestamp: ISO,
        }) + "\n");
      }
      const full = await collectContinue({ continueDir: dir, cachePath });
      expect(full.entries[0]).toMatchObject({ inputTokens: 20, outputTokens: 4, requestCount: 2 });
      const cache = await readFile(cachePath, "utf8");

      await chmod(lockedDir, 0o000);
      const partial = await collectContinue({ continueDir: dir, cachePath });
      expect(partial).toMatchObject({ entries: full.entries, found: true, timedOut: true });
      expect(JSON.parse(await readFile(cachePath, "utf8"))).toEqual(JSON.parse(cache));
      await appendFile(join(dir, "dev_data", "0.2.0", "tokensGenerated.jsonl"), JSON.stringify({
        model: "gpt-5", promptTokens: 10, generatedTokens: 2, timestamp: ISO,
      }) + "\n");
      const grown = await collectContinue({ continueDir: dir, cachePath });
      expect(grown.entries[0]).toMatchObject({ inputTokens: 30, requestCount: 3 });

      await chmod(lockedDir, 0o700);
      const recovered = await collectContinue({ continueDir: dir, cachePath });
      expect(recovered.entries).toEqual(grown.entries);
      expect(recovered.timedOut).not.toBe(true);
    } finally {
      await chmod(lockedDir, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!canDenyRead)("distinguishes an unreadable dev_data root from a missing installation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wbm-continue-root-"));
    const dataDir = join(dir, "dev_data");
    try {
      await mkdir(dataDir);
      await chmod(dataDir, 0o000);
      const result = await collectContinue({ continueDir: dir, cachePath: join(dir, "cache.json") });
      expect(result).toMatchObject({ entries: [], found: false, timedOut: true });
    } finally {
      await chmod(dataDir, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("treats a dev_data path that is a file as a failed discovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wbm-continue-notdir-"));
    try {
      await writeFile(join(dir, "dev_data"), "not a directory");
      const result = await collectContinue({ continueDir: dir, cachePath: join(dir, "cache.json") });
      expect(result).toMatchObject({ entries: [], found: false, timedOut: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!canDenyRead)("flags the scan non-authoritative when a ledger file can't be read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wbm-continue-skip-"));
    const okDir = join(dir, "dev_data", "0.2.0");
    const lockedDir = join(dir, "dev_data", "0.1.0");
    await mkdir(okDir, { recursive: true });
    await mkdir(lockedDir, { recursive: true });
    const line = JSON.stringify({ model: "gpt-5", promptTokens: 1, generatedTokens: 1, timestamp: ISO }) + "\n";
    await writeFile(join(okDir, "tokensGenerated.jsonl"), line);
    const locked = join(lockedDir, "tokensGenerated.jsonl");
    await writeFile(locked, line);
    await chmod(locked, 0o000);
    try {
      const res = await collectContinue({ continueDir: dir, cachePath: join(dir, "cache.json") });
      expect(res.found).toBe(true);
      expect(total(res.entries[0])).toBe(2);
      expect(res.timedOut).toBe(true);
    } finally {
      await chmod(locked, 0o600).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
