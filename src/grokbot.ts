/**
 * Grok Bot (desktop app + the Linux "box"), as a tool id distinct from ccusage's
 * `grok` source (Grok Build CLI).
 *
 * What is verified, from public write-ups of the shipping app (codeburn mapped
 * app 0.30.0, ClawMetry, grokbot-usage, the community disk SDK):
 *
 *  - Desktop transcripts live in Electron userData, one JSON file per client
 *    slice, named with unpadded lowercase base32 of the slice key:
 *      macOS:   ~/Library/Application Support/Grok Bot/sand-client-persistence
 *      Windows: %APPDATA%\Grok Bot\sand-client-persistence
 *      Linux:   $XDG_CONFIG_HOME/Grok Bot/sand-client-persistence
 *               (default ~/.config/Grok Bot/...)
 *    Body: {"schemaVersion":N,"value":{...}}. Transcript slices are
 *    `sand.client.slice.account.<account>.transcript.replicas.<agentId>`
 *    and `value.entries[]` is a chat window (kind, timestampMs, requestId,
 *    role, content). Those entries have no token, cost, or model fields.
 *  - `~/.grokbot` is the local-exec control plane (host, settings, secrets).
 *    It is not a usage store and this reader never opens it unless
 *    WHOBURNEDMORE_GROKBOT_DIR or SAND_DATA_ROOT points there explicitly.
 *    `sand-secrets.json` is never read.
 *  - The box store is `/home/box/sand-data`, also aliased as
 *    `/home/box/agent-data`, overridable with SAND_DATA_ROOT. Per-agent
 *    `audit.jsonl`, `store.db`, and `conversation-blobs.db` record activity
 *    and transcripts, not cumulative tokens. A context-window fill is a
 *    snapshot and is not usage. SQLite files are not opened.
 *
 * What is NOT verified: no shipping build checked for this change writes a
 * per-request token ledger. This module does not estimate tokens from text,
 * quotas, or activity. It counts a row only when a record carries explicit
 * token counts:
 *
 *  1. Inside a persistence blob, an entry (or the slice value) with a
 *     `tokenUsage` or `usage` object that itself has input/output/cache
 *     fields. Not observed in the transcript mirror. Forward-compatible only.
 *  2. A JSONL ledger named `usage.jsonl`, `usage-events.jsonl`, or
 *     `token-usage.jsonl` at the data root or under `agents/<id>/`. Each line
 *     may be the Cursor dashboard event shape (`tokenUsage`, optional
 *     `totalCents`, optional `product`) or the same counts at the top level
 *     (`inputTokens` / `input_tokens`, …). No such file is part of the
 *     documented Grok Bot layout; this is the contract for
 *     WHOBURNEDMORE_GROKBOT_DIR and for a future export.
 *
 * `product: "cursor"` on a ledger line is skipped so a mixed Cursor export
 * dropped into the override directory is not relabeled as Grok Bot. Lines
 * with `product: "grok-bot"` or no product are counted.
 *
 * Metered account events are a separate path: cursor.ts attributes dashboard
 * events whose `product` is `grok-bot` to this tool. That field is documented
 * on Cursor's team and organization usage-event APIs. The personal dashboard
 * endpoint this CLI already calls returns the same event objects; whether
 * `product` is present there was not re-checked against a live session.
 * Overlapping local and dashboard (date, model) rows keep the dashboard row.
 *
 * Set WHOBURNEDMORE_GROKBOT=0 to turn the local reader off. Set
 * WHOBURNEDMORE_GROKBOT_DIR to scan one directory instead of the defaults.
 */
import { lstat, open, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import type { DailyUsageEntry } from "./shared.js";
import { estimateCostUSD } from "./pricing.js";
import type { NativeCollectResult } from "./native/claude.js";
import { NATIVE_READ_BUDGET_MS } from "./native/claude.js";
import { readJsonlStream } from "./native/jsonl-stream.js";
import { localUsageDate } from "./native/usage-date.js";

export const GROKBOT_TOOL = "grokbot";

/** Model id used when a usage row names no model. Not a priced model id. */
export const GROKBOT_MODEL_FALLBACK = "grok-bot";

const PERSISTENCE_DIR = "sand-client-persistence";
const LEDGER_NAMES = new Set(["usage.jsonl", "usage-events.jsonl", "token-usage.jsonl"]);
const SLICE_PREFIX = "sand.client.slice.";
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const MAX_BLOB_BYTES = 8 * 1024 * 1024;
const MAX_LEDGER_LINE_BYTES = 1024 * 1024;
const MAX_BLOBS = 2_000;
const MAX_LEDGERS = 200;

const INPUT_KEYS = ["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"];
const OUTPUT_KEYS = [
  "outputTokens",
  "output_tokens",
  "generatedTokens",
  "generated_tokens",
  "completionTokens",
  "completion_tokens",
];
const CACHE_WRITE_KEYS = [
  "cacheWriteTokens",
  "cache_write_tokens",
  "cacheCreationTokens",
  "cache_creation_tokens",
  "cache_creation_input_tokens",
];
const CACHE_READ_KEYS = [
  "cacheReadTokens",
  "cache_read_tokens",
  "cache_read_input_tokens",
];

function num(n: unknown): number {
  const v = Math.round(Number(n));
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Opaque product labels. They are not model ids and are not family-priced. */
export function isOpaqueGrokbotModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m === "grok-bot" || m === "grokbot" || m === "grokbot-auto" || m.startsWith("sand-");
}

/** RFC 4648 base32, lowercase, unpadded — how slice files are named. */
export function decodeGrokbotSliceName(fileName: string): string | null {
  const base = fileName.endsWith(".blob") ? fileName.slice(0, -".blob".length) : fileName;
  if (!base || /[^a-z2-7]/.test(base)) return null;
  const bytes: number[] = [];
  let value = 0;
  let bits = 0;
  for (const char of base) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  try {
    const text = Buffer.from(bytes).toString("utf8");
    // Reject a decode that isn't valid UTF-8 text (replacement chars from a
    // truncated leftover nibble are fine only when the key is readable).
    if (!text || text.includes("\uFFFD")) return null;
    return text;
  } catch {
    return null;
  }
}

function homeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

/**
 * Directories to scan, in order. An explicit WHOBURNEDMORE_GROKBOT_DIR
 * replaces the defaults. Missing directories are skipped by the collector.
 * `~/.grokbot` is intentionally absent.
 */
export function grokbotCandidateDirs(
  env: NodeJS.ProcessEnv = process.env,
  osPlatform: NodeJS.Platform = platform(),
): string[] {
  if (env.WHOBURNEDMORE_GROKBOT === "0") return [];
  const override = env.WHOBURNEDMORE_GROKBOT_DIR?.trim();
  if (override) return [override];
  const home = homeDir(env);
  const dirs: string[] = [];
  if (osPlatform === "darwin") {
    dirs.push(join(home, "Library", "Application Support", "Grok Bot"));
  } else if (osPlatform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    dirs.push(join(appData, "Grok Bot"));
  } else {
    const xdg = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
    dirs.push(join(xdg, "Grok Bot"));
  }
  const sand = env.SAND_DATA_ROOT?.trim();
  if (sand) dirs.push(sand);
  dirs.push("/home/box/sand-data", "/home/box/agent-data");
  return [...new Set(dirs)];
}

/** Desktop userData directory only (no box paths), for filesystem watches. */
export function grokbotDesktopDataDir(
  env: NodeJS.ProcessEnv = process.env,
  osPlatform: NodeJS.Platform = platform(),
): string | null {
  if (env.WHOBURNEDMORE_GROKBOT === "0") return null;
  const override = env.WHOBURNEDMORE_GROKBOT_DIR?.trim();
  if (override) return override;
  const home = homeDir(env);
  if (osPlatform === "darwin") return join(home, "Library", "Application Support", "Grok Bot");
  if (osPlatform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "Grok Bot");
  }
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(xdg, "Grok Bot");
}

function toEpochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return null;
    return value >= 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const asNum = Number(value);
    if (Number.isFinite(asNum) && asNum > 0) return asNum >= 1e12 ? asNum : asNum * 1000;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pickNum(obj: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== "") return num(obj[key]);
  }
  return 0;
}

function hasRecognizedTokenKey(obj: Record<string, unknown>): boolean {
  return [...INPUT_KEYS, ...OUTPUT_KEYS, ...CACHE_WRITE_KEYS, ...CACHE_READ_KEYS].some(
    (key) => obj[key] !== undefined && obj[key] !== null && obj[key] !== "",
  );
}

function tokenBag(rec: Record<string, unknown>): Record<string, unknown> | null {
  for (const key of ["tokenUsage", "usage"]) {
    const value = rec[key];
    if (isRecord(value) && hasRecognizedTokenKey(value)) return value;
  }
  return null;
}

function reportedCostUSD(
  bag: Record<string, unknown> | null,
  top: Record<string, unknown>,
  allowTopLevelCost: boolean,
): number | null {
  if (bag && bag.totalCents !== undefined && bag.totalCents !== null && bag.totalCents !== "") {
    const cents = Number(bag.totalCents);
    if (Number.isFinite(cents) && cents >= 0) return cents / 100;
  }
  if (!allowTopLevelCost) return null;
  for (const key of ["costUSD", "costUsd", "cost_usd"]) {
    if (top[key] === undefined || top[key] === null || top[key] === "") continue;
    const usd = Number(top[key]);
    if (Number.isFinite(usd) && usd >= 0) return usd;
  }
  return null;
}

export interface GrokbotUsageHit {
  date: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  costUSD: number;
  /** Present when the record names a request. Repeats of the same id count once. */
  dedupeKey: string | null;
}

/**
 * One explicit usage record → one hit, or null when the record has no token
 * counts. `allowTopLevelTokens` is for named usage ledgers. Persistence blobs
 * pass false so a transcript entry is counted only via a nested token object.
 */
export function readGrokbotUsage(
  raw: unknown,
  opts: { allowTopLevelTokens: boolean; now?: number },
): GrokbotUsageHit | null {
  if (!isRecord(raw)) return null;
  const product = raw.product;
  if (typeof product === "string" && product !== "grok-bot") return null;

  const bag = tokenBag(raw);
  const topLevel = opts.allowTopLevelTokens && hasRecognizedTokenKey(raw);
  if (!bag && !topLevel) return null;
  const source = bag ?? raw;

  const ms = toEpochMs(raw.timestampMs ?? raw.timestamp ?? raw.created_at ?? raw.time);
  const now = opts.now ?? Date.now();
  const date = ms === null ? null : localUsageDate(ms, now);
  if (!date) return null;

  const inputTokens = pickNum(source, INPUT_KEYS);
  const outputTokens = pickNum(source, OUTPUT_KEYS);
  const cacheCreationTokens = pickNum(source, CACHE_WRITE_KEYS);
  const cacheReadTokens = pickNum(source, CACHE_READ_KEYS);
  if (inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens === 0) return null;

  const rawModel = raw.model ?? raw.modelId ?? raw.generation_model;
  const model =
    typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : GROKBOT_MODEL_FALLBACK;
  const tokens = { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens };
  const reported = reportedCostUSD(bag, raw, opts.allowTopLevelTokens);
  const costUSD = reported !== null ? reported : isOpaqueGrokbotModel(model) ? 0 : estimateCostUSD(model, tokens);

  const id = raw.requestId ?? raw.request_id ?? raw.usageEventId ?? raw.id;
  const dedupeKey = typeof id === "string" && id.trim() ? id.trim() : typeof id === "number" ? String(id) : null;

  return {
    date,
    model,
    ...tokens,
    costUSD,
    dedupeKey,
  };
}

/** Fold hits into daily (date × model) rows. Same dedupe key: last hit wins. */
export function aggregateGrokbotUsage(hits: readonly GrokbotUsageHit[]): DailyUsageEntry[] {
  const unique: GrokbotUsageHit[] = [];
  const byId = new Map<string, GrokbotUsageHit>();
  for (const hit of hits) {
    if (hit.dedupeKey) byId.set(hit.dedupeKey, hit);
    else unique.push(hit);
  }
  unique.push(...byId.values());

  const byDay = new Map<string, DailyUsageEntry>();
  for (const hit of unique) {
    const key = `${hit.date}|${hit.model}`;
    const row =
      byDay.get(key) ??
      ({
        date: hit.date,
        tool: GROKBOT_TOOL,
        model: hit.model,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        costUSD: 0,
        origin: "cli",
        verified: false,
        requestCount: 0,
      } satisfies DailyUsageEntry);
    row.inputTokens += hit.inputTokens;
    row.outputTokens += hit.outputTokens;
    row.cacheCreationTokens += hit.cacheCreationTokens;
    row.cacheReadTokens += hit.cacheReadTokens;
    row.costUSD += hit.costUSD;
    row.requestCount = (row.requestCount ?? 0) + 1;
    byDay.set(key, row);
  }
  return [...byDay.values()].map((row) => ({
    ...row,
    costUSD: Number(row.costUSD.toFixed(6)),
  }));
}

/**
 * Dashboard rows are metered account events. A local row for the same local
 * day and model is dropped so the two paths are not added together. Local
 * rows for a day the dashboard response did not include are kept.
 */
export function mergeGrokbotEntries(
  local: readonly DailyUsageEntry[],
  dashboard: readonly DailyUsageEntry[],
): DailyUsageEntry[] {
  const covered = new Set(dashboard.map((entry) => `${entry.date}|${entry.model}`));
  return [
    ...dashboard,
    ...local.filter((entry) => entry.tool === GROKBOT_TOOL && !covered.has(`${entry.date}|${entry.model}`)),
  ];
}

interface ListedFiles {
  foundRoot: boolean;
  blobs: string[];
  ledgers: string[];
  aborted: boolean;
}

async function isRealDir(path: string): Promise<boolean> {
  try {
    const st = await lstat(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function listDir(path: string): Promise<import("node:fs").Dirent[] | null> {
  if (!(await isRealDir(path))) return null;
  try {
    return await readdir(path, { withFileTypes: true });
  } catch {
    return null;
  }
}

async function listUsageFiles(
  roots: readonly string[],
  opts: { deadline: number; now: () => number },
): Promise<ListedFiles> {
  const blobs: string[] = [];
  const ledgers: string[] = [];
  let foundRoot = false;
  const considerLedger = (dir: string, name: string) => {
    if (!LEDGER_NAMES.has(name) || ledgers.length >= MAX_LEDGERS) return;
    ledgers.push(join(dir, name));
  };

  for (const root of roots) {
    if (opts.now() > opts.deadline) return { foundRoot, blobs, ledgers, aborted: true };
    const top = await listDir(root);
    if (!top) continue;
    foundRoot = true;
    const persistence = join(root, PERSISTENCE_DIR);
    const blobDirEntries = (await isRealDir(persistence)) ? await listDir(persistence) : top;
    const blobDir = blobDirEntries === top ? root : persistence;
    if (blobDirEntries) {
      for (const ent of blobDirEntries) {
        if (opts.now() > opts.deadline) return { foundRoot, blobs, ledgers, aborted: true };
        if (ent.isSymbolicLink() || !ent.isFile() || !ent.name.endsWith(".blob")) continue;
        const key = decodeGrokbotSliceName(ent.name);
        if (!key?.startsWith(SLICE_PREFIX)) continue;
        if (blobs.length >= MAX_BLOBS) return { foundRoot, blobs, ledgers, aborted: true };
        blobs.push(join(blobDir, ent.name));
      }
    }
    for (const ent of top) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isFile()) considerLedger(root, ent.name);
      if (ent.isDirectory() && ent.name === "agents") {
        const agents = await listDir(join(root, "agents"));
        if (!agents) continue;
        for (const agent of agents) {
          if (agent.isSymbolicLink() || !agent.isDirectory()) continue;
          const agentDir = join(root, "agents", agent.name);
          const files = await listDir(agentDir);
          if (!files) continue;
          for (const file of files) {
            if (file.isSymbolicLink() || !file.isFile()) continue;
            considerLedger(agentDir, file.name);
          }
        }
      }
    }
  }
  return { foundRoot, blobs, ledgers, aborted: false };
}

async function readBlob(path: string): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await lstat(path);
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_BLOB_BYTES || before.size === 0) {
      return null;
    }
    fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = await fh.stat();
    if (!opened.isFile() || opened.size !== before.size) return null;
    const buf = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== buf.length) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

function hitsFromBlob(content: string, now: number): GrokbotUsageHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const value = isRecord(parsed.value) ? parsed.value : parsed;
  const hits: GrokbotUsageHit[] = [];
  const entries = Array.isArray(value.entries) ? value.entries : null;
  if (entries) {
    for (const entry of entries) {
      const hit = readGrokbotUsage(entry, { allowTopLevelTokens: false, now });
      if (hit) hits.push(hit);
    }
    return hits;
  }
  const whole = readGrokbotUsage(value, { allowTopLevelTokens: false, now });
  if (whole) hits.push(whole);
  return hits;
}

export interface CollectGrokbotOpts {
  /** Replaces env-based discovery when provided (tests). */
  roots?: readonly string[];
  env?: NodeJS.ProcessEnv;
  budgetMs?: number;
  now?: () => number;
}

/**
 * Best-effort local read. `found` means a Grok Bot data directory is present,
 * not that it contained tokens. A time-budget abort returns no rows.
 */
export async function collectGrokbot(opts: CollectGrokbotOpts = {}): Promise<NativeCollectResult> {
  const env = opts.env ?? process.env;
  if (env.WHOBURNEDMORE_GROKBOT === "0") {
    return { entries: [], found: false, filesScanned: 0 };
  }
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.budgetMs ?? NATIVE_READ_BUDGET_MS);
  const roots = opts.roots ?? grokbotCandidateDirs(env);
  const listed = await listUsageFiles(roots, { deadline, now });
  if (listed.aborted) {
    return { entries: [], found: false, filesScanned: 0, timedOut: true };
  }
  if (!listed.foundRoot) return { entries: [], found: false, filesScanned: 0 };

  const hits: GrokbotUsageHit[] = [];
  let filesScanned = 0;
  for (const path of listed.blobs) {
    if (now() > deadline) return { entries: [], found: false, filesScanned, timedOut: true };
    const content = await readBlob(path);
    filesScanned += 1;
    if (content === null) continue;
    hits.push(...hitsFromBlob(content, now()));
  }
  for (const path of listed.ledgers) {
    if (now() > deadline) return { entries: [], found: false, filesScanned, timedOut: true };
    const read = await readJsonlStream(
      path,
      (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const hit = readGrokbotUsage(JSON.parse(trimmed), { allowTopLevelTokens: true, now: now() });
          if (hit) hits.push(hit);
        } catch {
          // Skip a corrupt ledger line.
        }
      },
      { deadline, now, maxLineBytes: MAX_LEDGER_LINE_BYTES },
    );
    filesScanned += 1;
    if (!read.ok && read.reason === "timed-out") {
      return { entries: [], found: false, filesScanned, timedOut: true };
    }
  }
  return { entries: aggregateGrokbotUsage(hits), found: true, filesScanned };
}
