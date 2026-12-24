/**
 * Leaderboard sync: turn collected usage into the same `SubmitPayload` the CLI
 * sends after `collectAll()` and post it through the CLI's authenticated
 * `/v1/submit` path. The app has no separate sign-in: it shares the CLI's
 * config (`~/.config/whoburnedmore/config.json`, via `config.ts`).
 *
 * Tool, skill and agent attribution is intentionally NOT collected here: it
 * needs the CLI's transcript scan, and the server treats it as optional.
 */
import type { SubmitPayload, SubmitResponse } from "../../../src/shared.js";
import { join } from "node:path";
import app from "../../package.json" with { type: "json" };

import {
  capByTokens,
  codexReplayCorrectionMetadata,
} from "../../../src/collect.js";
import {
  sanitizeCodexReplayScopes,
  sanitizeDailyEntries,
} from "../../../src/wire-sanitize.js";
import { refreshCliToken, submit, UnauthorizedError } from "../../../src/api.js";
import {
  clearAuth,
  deviceKeyHash,
  loadConfig,
  recordSync,
  saveAuth,
} from "../../../src/config.js";
import { collectCodexNative } from "../../../src/native/codex.js";

import {
  burnbarCacheDir,
  collectNativeTier,
  collectSlowTier,
  mergeTiers,
  type Tier,
} from "./collector.js";

/** Retries included. The app syncs again soon, and the app stops waiting for a
 *  sync after 150 s (see CODEX_PARSER_TIMEOUT_MS in collector.ts). */
const SYNC_SUBMIT_TOTAL_MS = 30_000;

const SIDECAR_CLI_VERSION = `burnbar-${app.version}`;

function syncConfig(env: NodeJS.ProcessEnv) {
  return loadConfig(env.WHOBURNEDMORE_CONFIG_DIR);
}

function tokensOf(e: {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}): number {
  return e.inputTokens + e.outputTokens + e.cacheCreationTokens + e.cacheReadTokens;
}

/** What one sync uploads. Always a fresh read, never rows retained for display:
 *  the server rewrites recent days, so an old total would lower a newer one. A
 *  source that failed has no rows, and the server keeps what it has for it. */
export interface CollectedUsage {
  native: Tier;
  slow: Tier | null;
}

export async function collectForSync(env: NodeJS.ProcessEnv = process.env): Promise<CollectedUsage> {
  const native = await collectNativeTier(env, { forceCodex: true });
  const claudeFallback = !native.rows.get("claude")?.length;
  const slow = await collectSlowTier(env, { claudeFallback }).catch(() => null);
  return { native, slow };
}

/** Assemble the exact payload a real submit would send. */
export async function buildSyncPayload(
  { native, slow }: CollectedUsage,
  env: NodeJS.ProcessEnv = process.env,
  /** Reuse a Codex proof pass this recent (resident watch mode only). */
  proofMaxAgeMs = 0,
): Promise<SubmitPayload> {
  const mergedEntries = mergeTiers(native, slow);
  const entries = sanitizeDailyEntries(mergedEntries);
  const cappedEntries = capByTokens(entries, 20000, tokensOf);

  // The published Codex rows are replay-aware. A separate cached native pass
  // reconstructs exactly what the legacy parser would have submitted, allowing
  // the API to compare-and-swap only matching overcounted scopes.
  const nativeCodexProof = await codexProof(env, proofMaxAgeMs);
  const replayCorrection =
    entries.length === mergedEntries.length && cappedEntries.length === entries.length
      ? codexReplayCorrectionMetadata(
          nativeCodexProof,
          cappedEntries,
          !native.failed.has("codex"),
        )
      : { tombstoneDates: [], priorScopes: [] };
  const safeReplayScopes = sanitizeCodexReplayScopes(replayCorrection.priorScopes);
  const safeReplayDates = new Set(safeReplayScopes.map((scope) => scope.date));

  const payload: SubmitPayload = {
    cliVersion: SIDECAR_CLI_VERSION,
    entries: cappedEntries,
    // Same rationale as index.ts: ccusage dates usage in the machine's local
    // timezone, so the server needs this offset to bucket into the right
    // local day rather than a UTC one.
    tzOffsetMinutes: -new Date().getTimezoneOffset(),
  };
  const safeTombstones = replayCorrection.tombstoneDates.filter((date) =>
    safeReplayDates.has(date),
  );
  if (safeTombstones.length > 0)
    payload.codexReplayTombstoneDates = safeTombstones;
  if (safeReplayScopes.length > 0)
    payload.codexReplayPriorScopes = safeReplayScopes;
  const machineKey = syncConfig(env)?.anonKey;
  if (machineKey) payload.deviceKeyHash = deviceKeyHash(machineKey);
  return payload;
}

type CodexProof = Awaited<ReturnType<typeof collectCodexNative>>;
let lastProof: { at: number; key: string; value: CodexProof } | null = null;

/**
 * The legacy-parser proof only lets the API lower matching overcounted Codex
 * scopes (compare-and-swap), so a proof a few minutes old is harmless: at worst
 * a scope does not match and nothing changes. Live syncs in the resident watch
 * sidecar reuse one for up to `maxAgeMs` instead of streaming every large
 * active rollout again; explicit syncs pass 0 and always recompute.
 */
async function codexProof(env: NodeJS.ProcessEnv, maxAgeMs: number): Promise<CodexProof> {
  const cachePath = join(burnbarCacheDir(env), "native-cache-codex-proof.json");
  if (maxAgeMs > 0 && lastProof && lastProof.key === cachePath && Date.now() - lastProof.at < maxAgeMs) {
    return lastProof.value;
  }
  const value: CodexProof = await collectCodexNative(env, { cachePath }).catch(
    () => ({ entries: [], found: false, filesScanned: 0, timedOut: true }),
  );
  if (!value.timedOut) lastProof = { at: Date.now(), key: cachePath, value };
  return value;
}

export interface SyncOptions {
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Where the usage comes from. Watch mode hands over what it just read. */
  collect?: () => Promise<CollectedUsage>;
  /** See buildSyncPayload. */
  proofMaxAgeMs?: number;
  /** In-process callers (watch mode) capture output instead of stdout and
   *  receive the exit status as the return value; process.exitCode is untouched. */
  print?: (line: string) => void;
  /** Checked after collection, right before upload. False → `cancelled`. */
  shouldSubmit?: () => boolean;
}

/**
 * Submit as a signed-in user via `/v1/submit`, mirroring `index.ts`'s
 * `submitSignedIn`: on a 401 (expired/invalid token) try the server-issued
 * refresh once. There is no interactive fallback here (`sync` is a one-shot,
 * non-interactive command). A final unauthorized result is reported by the
 * caller, which also clears the stored sign-in.
 */
async function submitWithRefresh(
  token: string,
  refreshToken: string | undefined,
  payload: SubmitPayload,
  configDir: string | undefined,
): Promise<SubmitResponse> {
  try {
    return await submit(token, payload, { totalMs: SYNC_SUBMIT_TOTAL_MS });
  } catch (err) {
    if (err instanceof UnauthorizedError && refreshToken) {
      const healed = await refreshCliToken(refreshToken);
      if (healed) {
        saveAuth(configDir, { cliToken: healed.token, handle: healed.handle });
        return submit(healed.token, payload, { totalMs: SYNC_SUBMIT_TOTAL_MS });
      }
    }
    throw err;
  }
}

/**
 * Run `sync`: collect, assemble the payload, and either print it (--dry-run)
 * or submit it and print a compact result. Never throws — every failure path
 * prints a JSON error object and sets `process.exitCode` instead.
 */
export async function runSync(options: SyncOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const print = options.print ?? ((line: string) => console.log(line));
  const finish = (code: number): number => {
    if (!options.print && code !== 0) process.exitCode = code;
    return code;
  };
  const payloadToSend = async () =>
    buildSyncPayload(await (options.collect ?? (() => collectForSync(env)))(), env, options.proofMaxAgeMs);
  const cfg = syncConfig(env);

  if (options.dryRun) {
    const payload = await payloadToSend();
    print(
      JSON.stringify(
        {
          dryRun: true,
          connected: Boolean(cfg?.cliToken),
          entries: payload.entries.length,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const configDir = env.WHOBURNEDMORE_CONFIG_DIR;
  let token = cfg?.cliToken;
  // An earlier unauthorized response clears the access token but keeps the
  // refresh token. Mint a replacement before reporting that nobody is signed in.
  if (!token && cfg?.refreshToken) {
    const healed = await refreshCliToken(cfg.refreshToken);
    if (healed) {
      saveAuth(configDir, { cliToken: healed.token, handle: healed.handle });
      token = healed.token;
    }
  }

  if (!token) {
    print(JSON.stringify({ error: "not-connected" }));
    return finish(3);
  }

  const payload = await payloadToSend();
  if (options.shouldSubmit && !options.shouldSubmit()) {
    print(JSON.stringify({ error: "cancelled" }));
    return finish(5);
  }
  if (payload.entries.length === 0) {
    print(JSON.stringify({ error: "no-usage" }));
    return finish(4);
  }

  let result: SubmitResponse;
  try {
    result = await submitWithRefresh(
      token,
      cfg?.refreshToken,
      payload,
      configDir,
    );
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      // Refresh already ran (or there was no refresh token). Drop the dead
      // token and handle so the app does not stay "connected".
      try {
        clearAuth(configDir);
      } catch {
        /* best-effort — still report that the sign-in is dead */
      }
      print(JSON.stringify({ error: "unauthorized" }));
      return finish(3);
    }
    print(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    return finish(1);
  }

  try {
    recordSync(env.WHOBURNEDMORE_CONFIG_DIR);
  } catch {
    /* best-effort — never fail an already-good submit over a freshness stamp */
  }

  print(
    JSON.stringify(
      {
        rank: result.rank,
        totalTokens: result.totalTokens,
        totalCostUSD: result.totalCostUSD,
        profileUrl: result.profileUrl,
      },
      null,
      2,
    ),
  );
  return 0;
}
