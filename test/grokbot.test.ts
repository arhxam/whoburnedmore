import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { toolDisplayName } from "../src/embeds.js";
import {
  aggregateGrokbotUsage,
  collectGrokbot,
  decodeGrokbotSliceName,
  grokbotCandidateDirs,
  GROKBOT_TOOL,
  mergeGrokbotEntries,
  readGrokbotUsage,
  type GrokbotUsageHit,
} from "../src/grokbot.js";
import { renderDashboardHtml } from "../src/local-dashboard.js";
import { DailyUsageEntry, SubmitPayload } from "../src/shared.js";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Test helper. The app writes this encoding; the reader only decodes. */
function encodeBase32(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

const NOON = new Date(2026, 5, 10, 12, 0, 0).getTime();

function blob(value: unknown): string {
  return JSON.stringify({ schemaVersion: 1, value });
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "wbm-grokbot-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("Grok Bot paths", () => {
  it("uses the platform userData dir and the box store, not ~/.grokbot", () => {
    const env = { HOME: "/Users/ada", SAND_DATA_ROOT: "/data/sand" } as NodeJS.ProcessEnv;
    const mac = grokbotCandidateDirs(env, "darwin");
    expect(mac[0]).toBe("/Users/ada/Library/Application Support/Grok Bot");
    expect(mac).toContain("/data/sand");
    expect(mac).toContain("/home/box/sand-data");
    expect(mac).toContain("/home/box/agent-data");
    expect(mac.some((dir) => dir.endsWith(".grokbot") || dir.includes(`${"/Users/ada"}/.grokbot`))).toBe(false);

    const linux = grokbotCandidateDirs(
      { HOME: "/home/ada", XDG_CONFIG_HOME: "/xdg" } as NodeJS.ProcessEnv,
      "linux",
    );
    expect(linux[0]).toBe("/xdg/Grok Bot");

    const win = grokbotCandidateDirs(
      { USERPROFILE: "C:\\Users\\ada", APPDATA: "C:\\Users\\ada\\AppData\\Roaming" } as NodeJS.ProcessEnv,
      "win32",
    );
    expect(win[0]).toBe(join("C:\\Users\\ada\\AppData\\Roaming", "Grok Bot"));
  });

  it("lets WHOBURNEDMORE_GROKBOT_DIR replace discovery and =0 disable it", () => {
    expect(
      grokbotCandidateDirs({ WHOBURNEDMORE_GROKBOT_DIR: "/tmp/ledger" } as NodeJS.ProcessEnv, "linux"),
    ).toEqual(["/tmp/ledger"]);
    expect(
      grokbotCandidateDirs({ WHOBURNEDMORE_GROKBOT: "0", HOME: "/home/ada" } as NodeJS.ProcessEnv, "linux"),
    ).toEqual([]);
  });
});

describe("slice names", () => {
  it("round-trips an ASCII slice key through lowercase unpadded base32", () => {
    const key = "sand.client.slice.account.acc.transcript.replicas.agent-1";
    expect(decodeGrokbotSliceName(`${encodeBase32(key)}.blob`)).toBe(key);
    expect(decodeGrokbotSliceName("my.blob")).toBe("f");
    expect(decodeGrokbotSliceName("not blob")).toBeNull();
  });
});

describe("readGrokbotUsage", () => {
  const now = NOON + 86_400_000;

  it("reads a dashboard-shaped tokenUsage object and keeps a reported zero cost", () => {
    const hit = readGrokbotUsage(
      {
        timestamp: String(NOON),
        model: "grok-4.7",
        product: "grok-bot",
        requestId: "req-1",
        tokenUsage: { inputTokens: 1_000_000, outputTokens: 0, totalCents: 0 },
      },
      { allowTopLevelTokens: true, now },
    );
    expect(hit).toMatchObject({
      date: "2026-06-10",
      model: "grok-4.7",
      inputTokens: 1_000_000,
      costUSD: 0,
      dedupeKey: "req-1",
    });
  });

  it("does not price an opaque model when no cost was recorded", () => {
    const hit = readGrokbotUsage(
      { timestampMs: NOON, tokenUsage: { inputTokens: 1_000_000, outputTokens: 1_000 } },
      { allowTopLevelTokens: false, now },
    );
    expect(hit?.model).toBe("grok-bot");
    expect(hit?.costUSD).toBe(0);
  });

  it("prices a named Grok model from the table when the record has no cost", () => {
    const hit = readGrokbotUsage(
      { timestampMs: NOON, model: "grok-4.7", usage: { input_tokens: 1_000_000, output_tokens: 0 } },
      { allowTopLevelTokens: false, now },
    );
    expect(hit?.costUSD).toBe(2);
  });

  it("ignores transcript text, quota percents, and Cursor-product rows", () => {
    expect(
      readGrokbotUsage(
        { timestampMs: NOON, kind: "message", role: "user", content: "x".repeat(10_000) },
        { allowTopLevelTokens: false, now },
      ),
    ).toBeNull();
    expect(
      readGrokbotUsage({ usagePercent: 80, timestampMs: NOON }, { allowTopLevelTokens: false, now }),
    ).toBeNull();
    expect(
      readGrokbotUsage(
        { timestampMs: NOON, product: "cursor", inputTokens: 50, outputTokens: 5 },
        { allowTopLevelTokens: true, now },
      ),
    ).toBeNull();
  });
});

describe("aggregateGrokbotUsage", () => {
  it("sums a day and counts a repeated request id once", () => {
    const first: GrokbotUsageHit = {
      date: "2026-06-10",
      model: "grok-4.7",
      inputTokens: 10,
      outputTokens: 1,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      costUSD: 0.1,
      dedupeKey: "same",
    };
    const entries = aggregateGrokbotUsage([
      first,
      { ...first, inputTokens: 40, costUSD: 0.4 },
      { ...first, dedupeKey: "other", inputTokens: 5, costUSD: 0.05 },
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      tool: GROKBOT_TOOL,
      inputTokens: 45,
      requestCount: 2,
      origin: "cli",
      verified: false,
    });
    expect(entries[0].costUSD).toBeCloseTo(0.45, 6);
  });
});

describe("mergeGrokbotEntries", () => {
  it("keeps the dashboard row for an overlapping day and model", () => {
    const local = {
      date: "2026-06-10",
      tool: GROKBOT_TOOL,
      model: "grok-4.7",
      inputTokens: 10,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      costUSD: 0,
      origin: "cli" as const,
      verified: false,
    };
    const dashboard = { ...local, inputTokens: 99, costUSD: 1.5 };
    const otherDay = { ...local, date: "2026-06-11", inputTokens: 7 };
    const merged = mergeGrokbotEntries([local, otherDay], [dashboard]);
    expect(merged.map((entry) => [entry.date, entry.inputTokens])).toEqual([
      ["2026-06-10", 99],
      ["2026-06-11", 7],
    ]);
  });
});

describe("collectGrokbot", () => {
  it("ignores transcript text, audit events, secrets, and quota slices", async () => {
    await withDir(async (dir) => {
      const persistence = join(dir, "sand-client-persistence");
      const agent = join(dir, "agents", "bot-1");
      await mkdir(persistence, { recursive: true });
      await mkdir(agent, { recursive: true });
      const transcriptKey = "sand.client.slice.account.acc.transcript.replicas.bot-1";
      const quotaKey = "sand.client.slice.account.acc.weekly-usage.cache";
      await writeFile(
        join(persistence, `${encodeBase32(transcriptKey)}.blob`),
        blob({
          entries: [
            {
              kind: "message",
              role: "user",
              requestId: "req-a",
              timestampMs: NOON,
              content: "please do a lot of work ".repeat(200),
            },
          ],
        }),
      );
      await writeFile(
        join(persistence, `${encodeBase32(quotaKey)}.blob`),
        blob({ usagePercent: 64 }),
      );
      await writeFile(
        join(agent, "audit.jsonl"),
        JSON.stringify({ timestampMs: NOON, inputTokens: 500, outputTokens: 500 }) + "\n",
      );
      await writeFile(
        join(dir, "sand-secrets.json"),
        JSON.stringify({ tokenUsage: { inputTokens: 10, outputTokens: 10 }, timestampMs: NOON }),
      );

      const empty = await collectGrokbot({ roots: [dir], now: () => NOON + 86_400_000 });
      expect(empty.found).toBe(true);
      expect(empty.entries).toEqual([]);
      expect(empty.filesScanned).toBeGreaterThan(0);
    });
  });

  it("aggregates an explicit usage ledger and a forward-compatible blob tokenUsage", async () => {
    await withDir(async (dir) => {
      const persistence = join(dir, "sand-client-persistence");
      const agent = join(dir, "agents", "bot-1");
      await mkdir(persistence, { recursive: true });
      await mkdir(agent, { recursive: true });
      const transcriptKey = "sand.client.slice.account.acc.transcript.replicas.bot-1";
      await writeFile(
        join(persistence, `${encodeBase32(transcriptKey)}.blob`),
        blob({
          entries: [
            {
              kind: "send-message",
              requestId: "req-metered",
              timestampMs: NOON,
              model: "grok-4.7",
              tokenUsage: {
                inputTokens: 100,
                outputTokens: 40,
                cacheReadTokens: 5,
                totalCents: 12.5,
              },
            },
            {
              kind: "send-message",
              requestId: "req-metered",
              timestampMs: NOON,
              model: "grok-4.7",
              tokenUsage: { inputTokens: 999, outputTokens: 1, totalCents: 1 },
            },
          ],
        }),
      );
      await writeFile(
        join(agent, "usage.jsonl"),
        [
          JSON.stringify({
            timestampMs: NOON,
            model: "grok-4.7",
            inputTokens: 20,
            outputTokens: 5,
            costUSD: 0.25,
          }),
          JSON.stringify({ timestampMs: NOON, model: "grok-4.7", note: "no tokens" }),
          "{not json",
        ].join("\n") + "\n",
      );

      const result = await collectGrokbot({ roots: [dir], now: () => NOON + 86_400_000 });
      expect(result.found).toBe(true);
      expect(result.entries).toHaveLength(1);
      const entry = result.entries[0];
      expect(entry?.tool).toBe("grokbot");
      expect(entry?.model).toBe("grok-4.7");
      // Last blob row for req-metered (999/1) plus the ledger line (20/5).
      expect(entry?.inputTokens).toBe(1019);
      expect(entry?.outputTokens).toBe(6);
      expect(entry?.cacheReadTokens).toBe(0);
      expect(entry?.requestCount).toBe(2);
      expect(() => DailyUsageEntry.parse(entry)).not.toThrow();
      expect(() =>
        SubmitPayload.parse({ cliVersion: "0.9.31", entries: result.entries }),
      ).not.toThrow();

      const html = renderDashboardHtml(result.entries, new Date(NOON));
      expect(html).toContain("Grok Bot");
      expect(toolDisplayName("grok")).toBe("Grok Build");
      expect(toolDisplayName("grokbot")).toBe("Grok Bot");
    });
  });

  it("stays empty when the reader is disabled, even if a ledger is present", async () => {
    await withDir(async (dir) => {
      await writeFile(
        join(dir, "usage.jsonl"),
        JSON.stringify({ timestampMs: NOON, inputTokens: 10, outputTokens: 10 }) + "\n",
      );
      const result = await collectGrokbot({
        roots: [dir],
        env: { WHOBURNEDMORE_GROKBOT: "0" } as NodeJS.ProcessEnv,
        now: () => NOON + 86_400_000,
      });
      expect(result).toMatchObject({ found: false, entries: [] });
    });
  });

  it("returns found:false when nothing is installed", async () => {
    await withDir(async (dir) => {
      const result = await collectGrokbot({
        roots: [join(dir, "missing")],
        now: () => NOON + 86_400_000,
      });
      expect(result.found).toBe(false);
      expect(result.entries).toEqual([]);
    });
  });
});
