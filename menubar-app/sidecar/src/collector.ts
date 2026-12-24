/**
 * The Mac app's collection orchestrator. Mirrors the CLI collectAll() but
 * is compiled-binary-safe: collectAll resolves ccusage and tokscale through
 * require.resolve, which cannot work inside a bun single-file executable, so
 * this spawns the standalone binaries shipped in the app's Resources folder
 * (paths via BURNBAR_CCUSAGE and BURNBAR_TOKSCALE).
 *
 * Two tiers, one shape:
 *  - collectNativeTier(): the fast, file-watch-driven tier. Claude Code, Cline,
 *    Roo and Continue via native readers, Codex via the replay-aware ccusage
 *    binary (native Codex is diagnostic-only and never published).
 *  - collectSlowTier(): every other tool the CLI knows, on a timer.
 */
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { DailyUsageEntry } from "../../../src/shared.js";

import { collectAmp } from "../../../src/amp.js";
import { collectCapyNative } from "../../../src/capy.js";
import {
  ccusageChildEnv,
  ccusageClaudeEnv,
  collectAutoclaw,
  collectHermesHomes,
  dedupeDaily,
  mapCcusageDaily,
  mapConcurrent,
  resolveCcusageBin,
  selectAmpEntries,
  selectDevinEntries,
  SOURCES,
  type CcusageRead,
} from "../../../src/collect.js";
import { collectContinue } from "../../../src/continue.js";
import { collectCursor } from "../../../src/cursor.js";
import {
  collectClaudeNative,
  resolveClaudeProjectDirs,
  type NativeCollectResult,
} from "../../../src/native/claude.js";
import { resolveCodexSessionsDirs } from "../../../src/native/codex.js";
import { collectDevinNative } from "../../../src/native/devin.js";
import {
  VSCODE_AGENTS,
  collectVscodeAgent,
} from "../../../src/native/vscode-agents.js";
import { loadLivePricing } from "../../../src/pricing-live.js";
import { collectTokscaleExtras, resolveTokscaleBin } from "../../../src/tokscale.js";
import { transcriptFingerprint } from "./transcript-fingerprint.js";

/** What one collection pass read. */
export interface Tier {
  /** Rows per source. A source that failed has none here. */
  rows: Map<string, DailyUsageEntry[]>;
  /** Sources that could not be read this time (as opposed to unused ones). */
  failed: Set<string>;
  /** True when the numbers are known to be incomplete. */
  partial: boolean;
}

/**
 * For DISPLAY only: a source that failed this time keeps the rows it had, so
 * one slow or busy read never makes a tool drop out of the total. Uploads use
 * the fresh tiers instead, because an old day total could overwrite a newer one.
 */
export function keepLastGood(previous: Tier | null, next: Tier): Tier {
  if (!previous || next.failed.size === 0) return next;
  const rows = new Map(next.rows);
  for (const source of next.failed) {
    const last = previous.rows.get(source);
    if (last?.length) rows.set(source, last);
  }
  return { ...next, rows };
}

/** One row set from both tiers. Claude's native reader wins over the slow fallback. */
export function mergeTiers(native: Tier, slow: Tier | null): DailyUsageEntry[] {
  const merged = [...native.rows.values()].flat();
  for (const [source, rows] of slow?.rows ?? []) {
    if (!native.rows.get(source)?.length) merged.push(...rows);
  }
  return dedupeDaily(merged);
}

// The CLI's foreground throughput cap is too expensive for a resident menu-bar
// utility. Bound ALL parser children, whichever tier starts them.
const MAX_BACKGROUND_PARSERS = 2;
const PARSER_TIMEOUT_MS = 25_000;
/**
 * Codex alone gets longer: its parser re-reads the whole session archive every
 * time, so a history too big for one read never appeared at all. The app stops
 * waiting for a sync after 150 s, which this, the other parsers (25 s), the
 * Codex proof (45 s) and the upload (SYNC_SUBMIT_TOTAL_MS, 30 s) must share.
 */
const CODEX_PARSER_TIMEOUT_MS = 50_000;
let parserSlots = 0;
const parserWaiters: Array<() => void> = [];
let parsers = new AbortController();

/** The app owns every parser it starts. Termination must not leave a CPU-
 * intensive scan reparented and running after the menu-bar app exits. */
export function terminateCollectorProcesses(): void {
  parsers.abort();
  parsers = new AbortController();
}

/** Run `work` in one of the parser slots; null when terminated while queued. */
async function inParserSlot<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const { signal } = parsers;
  if (parserSlots >= MAX_BACKGROUND_PARSERS) {
    await new Promise<void>((resolve) => parserWaiters.push(resolve));
  } else {
    parserSlots += 1;
  }
  try {
    return signal.aborted ? null : await work(signal);
  } finally {
    const next = parserWaiters.shift();
    if (next) next();
    else parserSlots -= 1;
  }
}

/** A reader that threw: no rows, and not the same as "nothing to read". */
const bailed = (): NativeCollectResult => ({ entries: [], found: false, filesScanned: 0, timedOut: true });
/** Codex rows, or null when the replay-aware parser is missing or failed. */
type CodexRows = DailyUsageEntry[] | null;
const fastCodexCache = new Map<string, { at: number; fingerprint: string | null; value: CodexRows }>();
const fastCodexInFlight = new Map<string, Promise<CodexRows>>();
const claudeCache = new Map<string, { at: number; fingerprint: string; value: NativeCollectResult }>();
const pricingRefreshes = new Map<string, { at: number; pending: Promise<unknown> }>();

function fastCodexCacheKey(env: NodeJS.ProcessEnv, command: CcusageCommand | null): string {
  return JSON.stringify([command, resolveCodexSessionsDirs(env)]);
}

/** The replay-aware Codex parser rereads the whole session archive (GBs for a
 * heavy user, seconds of CPU on several cores). While Codex is writing, the
 * live tier reruns it at most once a minute; an explicit refresh forces it. */
function fastCodexMinInterval(env: NodeJS.ProcessEnv): number {
  const configured = Number(env.BURNBAR_CODEX_MIN_INTERVAL_MS ?? 60_000);
  return Number.isFinite(configured) && configured >= 0 ? configured : 60_000;
}

/** BurnBar keeps its own cache dir so it never races the launchd CLI sync's caches. */
export function burnbarCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir =
    env.BURNBAR_CACHE_DIR ??
    join(env.XDG_CONFIG_HOME ?? join(env.HOME ?? homedir(), ".config"), "burnbar");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export async function collectNativeTier(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    firstPaint?: boolean;
    /** Watch mode knows whether a Claude transcript event arrived since the
     *  last collect. `false` reuses the last aggregate without any disk I/O;
     *  `true` skips the metadata fingerprint (it is known to have changed) and
     *  rereads directly. Omitted: fingerprint as before. */
    claudeChanged?: boolean;
    /** Reread Codex even if it was read less than a minute ago. */
    forceCodex?: boolean;
  } = {},
): Promise<Tier> {
  const cacheDir = burnbarCacheDir(env);
  const pricingKey = JSON.stringify([cacheDir, env.WHOBURNEDMORE_PRICING_OFFLINE, env.WHOBURNEDMORE_PRICING_URL]);
  let pricing = pricingRefreshes.get(pricingKey);
  if (!pricing || Date.now() - pricing.at >= 60 * 60_000) {
    pricing = {
      at: Date.now(),
      pending: loadLivePricing(env, Date.now, join(cacheDir, "pricing-cache.json")).catch(() => {}),
    };
    pricingRefreshes.set(pricingKey, pricing);
  }
  // A cold pricing download can take five seconds. Show local counts
  // immediately, then recompute with live rates on the next watch cycle.
  if (!options.firstPaint) await pricing.pending;
  const cache = (name: string) => join(cacheDir, `native-cache-${name}.json`);

  const [claude, codex, cont, ...vscode] = await Promise.all([
    collectFastClaude(env, cache("claude"), !options.firstPaint, options.claudeChanged).catch(bailed),
    collectFastCodex(env, options.forceCodex),
    collectContinue({ env, cachePath: cache("continue") }).catch(bailed),
    ...VSCODE_AGENTS.map((a) =>
      collectVscodeAgent({ tool: a.tool, extIds: a.extIds, env, cachePath: cache(`vscode-${a.tool}`) }).catch(bailed),
    ),
  ]);

  const reads: Array<[string, NativeCollectResult]> = [
    ["claude", claude],
    ["continue", cont],
    ...vscode.map((read, i): [string, NativeCollectResult] => [VSCODE_AGENTS[i].tool, read]),
  ];
  const tier: Tier = {
    rows: new Map(reads.map(([source, read]) => [source, read.entries])),
    failed: new Set(reads.filter(([, read]) => couldNotRead(read)).map(([source]) => source)),
    partial: codex === null || reads.some(([, read]) => read.timedOut || read.permissionDenied),
  };
  tier.rows.set("codex", codex ?? []);
  if (codex === null) tier.failed.add("codex");
  return tier;
}

/** A reader that bailed returns no rows. One that skipped a few unreadable
 * files is flagged the same way but still has every other row, so it counts. */
function couldNotRead(read: Pick<NativeCollectResult, "timedOut" | "entries">): boolean {
  return read.timedOut === true && read.entries.length === 0;
}

async function collectFastClaude(
  env: NodeJS.ProcessEnv,
  cachePath: string,
  cacheAggregate: boolean,
  changed?: boolean,
): Promise<NativeCollectResult> {
  const roots = resolveClaudeProjectDirs(env);
  const key = JSON.stringify([roots, cachePath]);
  const cached = claudeCache.get(key);
  if (changed === false && cached && Date.now() - cached.at < 10 * 60_000) {
    return { ...cached.value, filesScanned: 0 };
  }
  // A known change makes the fingerprint walk pure overhead: the reader stats
  // every transcript itself. Cache under an empty fingerprint, which no real
  // fingerprint matches, so an unhinted caller still verifies.
  const fingerprint = changed === true ? "" : await transcriptFingerprint(roots);
  if (fingerprint && cached?.fingerprint === fingerprint && Date.now() - cached.at < 60 * 60_000) {
    return { ...cached.value, filesScanned: 0 };
  }
  const raw = await collectClaudeNative(env, { cachePath });
  // Transcripts the OS refused to read make this scan partial. The sidecar has
  // no last-good fingerprint store like the CLI's reconcileProvenance, so never
  // send a request count that could be LOWER than the stored one (that reads as
  // forgery). Rows without requestCount are what the old ccusage fallback sent.
  const value: NativeCollectResult = raw.permissionDenied
    ? {
        ...raw,
        entries: raw.entries.map(({ requestCount: _dropped, ...entry }) => entry),
      }
    : raw;
  // Retain only aggregate rows, not transcript/request caches. Idle safety
  // polls should not deserialize and rewrite a potentially 128-MiB cache. A
  // permission-denied scan is complete apart from those files, so it is cached
  // too (the hour-long TTL bounds how long a later chmod goes unnoticed).
  if (cacheAggregate && fingerprint !== null && (!value.timedOut || value.permissionDenied)) {
    claudeCache.set(key, { at: Date.now(), fingerprint, value });
  }
  return value;
}

interface CcusageCommand {
  cmd: string;
  prefixArgs: string[];
}

/** Locate ccusage: bundled standalone override in-app, workspace dependency in development. */
export function resolveCcusageStandalone(
  env: NodeJS.ProcessEnv = process.env,
): CcusageCommand | null {
  if (env.BURNBAR_CCUSAGE) return { cmd: env.BURNBAR_CCUSAGE, prefixArgs: [] };
  try {
    return resolveCcusageBin();
  } catch {
    return null;
  }
}

function ccusageReader(command: CcusageCommand, baseEnv: NodeJS.ProcessEnv): CcusageRead {
  return (args, opts = {}) =>
    inParserSlot(
      (signal) =>
        new Promise((resolve) => {
          execFile(
            command.cmd,
            [...command.prefixArgs, ...args],
            {
              encoding: "utf8",
              maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
              timeout: Math.min(opts.timeoutMs ?? PARSER_TIMEOUT_MS, CODEX_PARSER_TIMEOUT_MS),
              env: ccusageChildEnv({ ...process.env, ...(opts.env ?? baseEnv) }),
              signal,
            },
            (error, stdout) => {
              if (error) {
                resolve(null);
                return;
              }
              try {
                resolve(stdout ? JSON.parse(stdout) : null);
              } catch {
                resolve(null);
              }
            },
          );
        }),
    );
}

/**
 * BurnBar needs a correct Codex number on its first, file-watch-driven snapshot,
 * not only after the slower all-source refresh. The bundled ccusage Codex reader
 * removes replayed parent prefixes from forked/subagent rollouts. If that binary
 * is unavailable or transiently fails, return no Codex rows. The native reader
 * intentionally omits fork/subagent rollouts, so publishing it could turn a
 * partial snapshot into an irreversible downward API correction.
 */
async function collectFastCodex(
  env: NodeJS.ProcessEnv,
  force = false,
): Promise<CodexRows> {
  const command = resolveCcusageStandalone(env);
  const cacheKey = fastCodexCacheKey(env, command);
  const inFlight = fastCodexInFlight.get(cacheKey);
  if (inFlight) return inFlight;
  const cached = fastCodexCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.at < fastCodexMinInterval(env)) return cached.value;
  const pending = collectFreshCodex(env, command, cacheKey);
  fastCodexInFlight.set(cacheKey, pending);
  try {
    return await pending;
  } finally {
    fastCodexInFlight.delete(cacheKey);
  }
}

async function collectFreshCodex(
  env: NodeJS.ProcessEnv,
  command: CcusageCommand | null,
  cacheKey: string,
): Promise<CodexRows> {
  const fingerprint = await transcriptFingerprint(resolveCodexSessionsDirs(env));
  const cached = fastCodexCache.get(cacheKey);
  if (fingerprint !== null && cached?.value && cached.fingerprint === fingerprint) {
    cached.at = Date.now();
    return cached.value;
  }
  const json = command
    ? await ccusageReader(command, env)(["codex", "daily", "--json", "--offline"], {
        timeoutMs: CODEX_PARSER_TIMEOUT_MS,
      })
    : null;
  const value = json === null ? null : mapCcusageDaily("codex", json);
  fastCodexCache.set(cacheKey, { at: Date.now(), fingerprint, value });
  return value;
}

function resolveTokscaleStandalone(
  env: NodeJS.ProcessEnv,
): { cmd: string; prefixArgs: string[] } | null {
  if (env.BURNBAR_TOKSCALE !== undefined) {
    return env.BURNBAR_TOKSCALE ? { cmd: env.BURNBAR_TOKSCALE, prefixArgs: [] } : null;
  }
  return resolveTokscaleBin();
}

/** Read by the native tier; everything else in SOURCES is read here. */
const NATIVE_SOURCES = new Set<string>(["claude", "codex"]);

/**
 * Every tool the native tier doesn't cover: the other ccusage sources, Hermes
 * profiles, AutoClaw, Amp, Cursor and Grok Bot (dashboard API), Capy (usage
 * API), Devin, and the tools only tokscale reads (Zed, Kiro, Crush, …). Same
 * readers and same precedence rules as the CLI's collectAll().
 */
export async function collectSlowTier(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    /** Skip readers that use the network. */
    offline?: boolean;
    /** Also read Claude through ccusage, because its native reader found nothing. */
    claudeFallback?: boolean;
  } = {},
): Promise<Tier> {
  const { offline } = options;
  const cacheDir = burnbarCacheDir(env);
  const home = env.HOME ?? homedir();
  const command = resolveCcusageStandalone(env);
  const read = command ? ccusageReader(command, env) : null;
  const tokscale = resolveTokscaleStandalone(env);
  const tier: Tier = { rows: new Map(), failed: new Set(), partial: false };
  const store = (source: string, rows: DailyUsageEntry[] | null) => {
    tier.rows.set(source, rows ?? []);
    if (rows === null) tier.failed.add(source);
  };

  const readSource = async (source: string): Promise<DailyUsageEntry[] | null> => {
    if (!read) return null;
    if (source === "hermes") return collectHermesHomes(read, env, home);
    if (source === "autoclaw") return collectAutoclaw(read, env, home);
    const json = await read([source, "daily", "--json", "--offline"], {
      env: source === "claude" ? ccusageClaudeEnv(env) : env,
    });
    return json === null ? null : mapCcusageDaily(source, json);
  };

  const [, amp, cursor, capy, devin, extras] = await Promise.all([
    mapConcurrent(
      SOURCES.filter((s) => !NATIVE_SOURCES.has(s) || (s === "claude" && options.claudeFallback)),
      MAX_BACKGROUND_PARSERS,
      async (source) => store(source, await readSource(source).catch(() => null)),
    ),
    // Amp allows 60 lookups an hour. This runs every 5 minutes next to the CLI's
    // own sync, so 2 per run (24 an hour) leaves room for both and the user.
    collectAmp({
      offline, env, cachePath: join(cacheDir, "amp-usage-cache.json"), maxRequestsPerRun: 2,
    }).catch(() => null),
    collectCursor({ offline }).catch(() => null),
    collectCapyNative({ offline, env, home }).catch(() => null),
    collectDevinNative({ env, cachePath: join(cacheDir, "native-cache-devin.json") }).catch(bailed),
    tokscale
      ? inParserSlot((signal) => collectTokscaleExtras({ bin: tokscale, env, signal })).catch(() => null)
      : null,
  ]);

  // Current Amp keeps its threads on Amp's servers; `ccusage amp` only reads
  // the legacy local files, so exactly one of the two is used.
  if (amp?.found) store("amp", selectAmpEntries(amp, tier.rows.get("amp") ?? []));
  // Cursor's events also carry Grok Bot (tool "grokbot", split by model id).
  // The reader reports "signed out" and "request failed" alike.
  store("cursor", cursor?.found ? cursor.entries : null);
  store("capy", capy && !capy.timedOut ? capy.entries : null);
  // Devin has two local stores that can hold the same session: use only one.
  const picked = selectDevinEntries(devin, extras?.entries ?? []);
  store("devin", couldNotRead(devin) ? null : picked.native);
  store("tokscale", extras?.ran ? picked.tokscale : null);
  return tier;
}
