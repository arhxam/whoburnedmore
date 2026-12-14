/**
 * Reader for Capy (api.capy.ai) — an agent whose models run on Capy's servers,
 * so a Capy session leaves nothing on this machine for ccusage, tokscale or a
 * native reader to count.
 *
 * Why this one asks an API instead of reading a log: Capy bills server-side, so
 * the only real record of what was spent is the organization's own usage API.
 * Cursor is the existing precedent — its usage also lives behind a provider
 * dashboard, and src/cursor.ts calls that dashboard the same way, for the same
 * reason. Nothing here estimates: the numbers are the ones Capy billed.
 *
 * `GET /api/v1/usage/series` (https://docs.capy.ai/api-reference/usage/get-usage-series)
 * returns one row per UTC day and billing item with the four token counters
 * (uncached input, output, cache read, cache write) and the billed USD. With
 * `groupBy=item` an `llm` row's dimensions carry the model id. Rows whose item
 * is not `llm` (code review, machine time, image generation) are not token
 * usage and are skipped rather than filed as models.
 *
 * Auth: an organization API key minted in the Capy app under Settings → API,
 * sent as a bearer token. The key reads the WHOLE organization, so the series
 * is always filtered to one member (`userIds`): the only member of a one-person
 * organization, or the one CAPY_USER_ID / CAPY_USER_EMAIL names. In a team
 * organization with neither set the reader contributes nothing rather than
 * filing the team's spend under one person. `readCapyKey` looks at CAPY_API_KEY first, then a
 * local env file, so a background sync and an interactive `npx` run can share
 * one place to keep it. Without a key this reader is a no-op, exactly as if the
 * agent were not installed — and it makes no request at all in offline mode.
 *
 * Two bounds worth knowing:
 *  - `from`/`to` are bare `YYYY-MM-DD`. The API silently truncates a window
 *    whose bounds carry a time component, so a misaligned window under-reports
 *    with no error (issue #57). `to` is EXCLUSIVE, so it is tomorrow (UTC):
 *    `to=today` would never read today.
 *  - A failed page drops the WHOLE read instead of submitting what arrived, and
 *    a page cap drops the last day it saw. The server keeps a day's stored total
 *    when the payload omits it and overwrites it when the payload carries a
 *    smaller one, the same rule src/cursor.ts follows.
 *
 * Split like the native readers: a PURE core (`aggregateCapySeries`) the unit
 * tests drive with fixtures, and a thin fetch wrapper (`collectCapyNative`).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonResponseCapped } from "./http-bounds.js";
import { plausibleUsageDate } from "./native/usage-date.js";
import type { DailyUsageEntry } from "./shared.js";

export const CAPY_TOOL = "capy";
export const CAPY_DEFAULT_BASE = "https://api.capy.ai";

const SERIES_PATH = "/api/v1/usage/series";
const USERS_PATH = "/api/v1/users";
/** Days of history each sync asks for; older days stay as the server has them. */
export const CAPY_WINDOW_DAYS = 90;
const PAGE_LIMIT = 500;
const MAX_PAGES = 40;
/** Wall-clock cap on the whole paginated read, so a slow API cannot stall a sync. */
export const CAPY_READ_BUDGET_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

/** The API serializes money and token totals as a number or "Infinity"/"NaN". */
export type CapyAmount = number | string | null;

/** One row of GET /api/v1/usage/series. Only the fields this reader uses. */
export interface CapySeriesRow {
  start: string;
  dimensions?: {
    itemType?: string | null;
    itemId?: string | null;
    model?: string | null;
  } | null;
  tokens?: {
    inputTokens?: CapyAmount;
    outputTokens?: CapyAmount;
    cacheReadTokens?: CapyAmount;
    cacheWriteTokens?: CapyAmount;
  } | null;
  billedDollars?: CapyAmount;
}

/** A finite number from an API field that may be a string, "Infinity" or null. */
function num(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/** Token counters are non-negative whole numbers; a billing feed never owes us less. */
function tokens(value: unknown): number {
  return Math.max(0, Math.round(num(value)));
}

const totalTokens = (e: DailyUsageEntry): number =>
  e.inputTokens + e.outputTokens + e.cacheCreationTokens + e.cacheReadTokens;

/**
 * Pure core: fold series rows into one entry per (day, model). The same day and
 * model can arrive as several rows, so they sum. Days are the API's own UTC
 * buckets, which is the day Capy billed.
 */
export function aggregateCapySeries(
  rows: readonly CapySeriesRow[],
  now: number = Date.now(),
): DailyUsageEntry[] {
  const byKey = new Map<string, DailyUsageEntry>();
  for (const row of rows) {
    if (!row || typeof row.start !== "string") continue;
    const itemType = row.dimensions?.itemType;
    if (itemType && itemType !== "llm") continue;
    const date = row.start.slice(0, 10);
    if (!plausibleUsageDate(date, now)) continue;
    const model =
      (row.dimensions?.model && String(row.dimensions.model)) ||
      (row.dimensions?.itemId && String(row.dimensions.itemId)) ||
      CAPY_TOOL;
    const key = `${date}\u0000${model}`;
    const entry = byKey.get(key) ?? {
      date,
      tool: CAPY_TOOL,
      model,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      costUSD: 0,
      // Same provenance a Cursor or Amp row carries; the wire boundary refuses
      // a stronger claim from a local collector anyway (wire-sanitize.ts).
      origin: "cli" as const,
      verified: false,
    };
    entry.inputTokens += tokens(row.tokens?.inputTokens);
    entry.outputTokens += tokens(row.tokens?.outputTokens);
    entry.cacheCreationTokens += tokens(row.tokens?.cacheWriteTokens);
    entry.cacheReadTokens += tokens(row.tokens?.cacheReadTokens);
    entry.costUSD += Math.max(0, num(row.billedDollars));
    byKey.set(key, entry);
  }
  // A row with no tokens but a charge cannot ride the wire (the boundary drops
  // token-less rows), so it is not an entry.
  return [...byKey.values()].filter((e) => totalTokens(e) > 0);
}

export interface CollectCapyOptions {
  env?: NodeJS.ProcessEnv;
  /** Inclusive UTC day, YYYY-MM-DD. Defaults to CAPY_WINDOW_DAYS back. */
  sinceISO?: string;
  /** EXCLUSIVE UTC day, YYYY-MM-DD. Defaults to tomorrow, so today is read. */
  untilISO?: string;
  /** `--local` promises no network at all, so no request is made. */
  offline?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Injectable for tests: read a candidate key file. */
  readFile?: (path: string) => string;
  /** Injectable for tests: the home directory key files are resolved under. */
  home?: string;
}

export interface CapyCollectResult {
  entries: DailyUsageEntry[];
  /** True when the API answered, whether or not it had rows for the window. */
  found: boolean;
  /**
   * True when the read bailed and no rows are offered — a timeout, a 5xx, an
   * unparseable body. A rejected key is a clean no-op (`found:false`, no flag).
   */
  timedOut?: boolean;
}

/**
 * Where the key comes from: CAPY_API_KEY first, then a local env file so a
 * background sync and an interactive run share one place for it. A file accepts
 * `CAPY_API_KEY=value`, a bare key, quoted values and `#` comments.
 */
export function readCapyKey(
  env: NodeJS.ProcessEnv = process.env,
  opts: { home?: string; readFile?: (path: string) => string } = {},
): string | null {
  const direct = env.CAPY_API_KEY?.trim();
  if (direct) return direct;
  const home = opts.home ?? homedir();
  const readFile = opts.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const configDir = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const candidates = [
    env.CAPY_API_KEY_FILE?.trim(),
    join(configDir, "capy", "usage.env"),
  ].filter((p): p is string => Boolean(p));
  for (const path of candidates) {
    let text: string;
    try {
      text = readFile(path);
    } catch {
      continue;
    }
    const key = parseKeyFile(text);
    if (key) return key;
  }
  return null;
}

/** One key file's contents, preferring an explicit CAPY_API_KEY line. */
function parseKeyFile(text: string): string | null {
  const quotes = /^["']|["']$/g;
  const clean = (v: string) => v.trim().replace(quotes, "").trim();
  let bare: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) {
      const value = clean(line);
      if (!bare && value && !/\s/.test(value)) bare = value;
      continue;
    }
    if (line.slice(0, eq).trim() !== "CAPY_API_KEY") continue;
    const value = clean(line.slice(eq + 1));
    if (value) return value;
  }
  return bare;
}

/** UTC day string, `offsetDays` from `ms` (billing days are UTC, so no local tz). */
function utcDay(ms: number, offsetDays: number): string {
  return new Date(ms + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

/** One member of GET /api/v1/users. Only the fields this reader uses. */
interface CapyMember {
  id?: unknown;
  email?: unknown;
}

/**
 * Whose usage this machine reports. CAPY_USER_ID wins. Otherwise the
 * organization's member list decides: its only member, or the one whose email
 * is CAPY_USER_EMAIL. Anything else (a team organization with no choice made,
 * an email that matches nobody) is null: blending a team's spend into one
 * leaderboard row would be wrong, so the reader sends nothing instead.
 */
export function pickCapyMember(
  members: readonly CapyMember[],
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const pinned = env.CAPY_USER_ID?.trim();
  if (pinned) return pinned;
  const ids = members
    .map((m) => (typeof m?.id === "string" && m.id ? m.id : null))
    .filter((id): id is string => id !== null);
  const email = env.CAPY_USER_EMAIL?.trim().toLowerCase();
  if (email) {
    const match = members.find(
      (m) => typeof m?.email === "string" && m.email.trim().toLowerCase() === email,
    );
    return typeof match?.id === "string" && match.id ? match.id : null;
  }
  return ids.length === 1 ? ids[0] : null;
}

/** An HTTP status the API refused us with, so the caller can tell it apart. */
class CapyHttpError extends Error {
  constructor(readonly status: number) {
    super(`capy usage series HTTP ${status}`);
  }
}

/**
 * Every page of the series window, or nothing: a failed page throws, because a
 * short set of rows would read as a smaller total for a day already stored.
 */
async function fetchCapySeries(
  apiKey: string,
  userId: string,
  opts: CollectCapyOptions,
): Promise<CapySeriesRow[]> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const doFetch = opts.fetchImpl ?? fetch;
  const base = capyBase(env);
  const from = opts.sinceISO ?? utcDay(now(), -CAPY_WINDOW_DAYS);
  // Exclusive end: tomorrow, so today's buckets are read.
  const to = opts.untilISO ?? utcDay(now(), 1);
  const deadline = now() + CAPY_READ_BUDGET_MS;

  const rows: CapySeriesRow[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (now() > deadline) break;
    const url = new URL(`${base}${SERIES_PATH}`);
    // Day-only bounds: a window with a time component is silently truncated.
    url.searchParams.set("from", from);
    url.searchParams.set("to", to);
    url.searchParams.set("granularity", "day");
    url.searchParams.append("groupBy", "item");
    url.searchParams.set("userIds", userId);
    url.searchParams.set("limit", String(PAGE_LIMIT));
    // The cursor is opaque and is passed back URL-encoded, exactly as received.
    if (cursor) url.searchParams.set("cursor", cursor);

    const res = await doFetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) throw new CapyHttpError(res.status);
    const body = await readJsonResponseCapped<{
      items?: CapySeriesRow[];
      cursor?: string | null;
    }>(res, MAX_PAGE_BYTES);
    if (Array.isArray(body.items)) rows.push(...body.items);
    cursor = typeof body.cursor === "string" && body.cursor ? body.cursor : null;
    if (!cursor) return rows;
  }
  // The cursor or the budget stopped us before the end of the window, so the
  // last day we saw is only partly read. Leaving it out keeps whatever the
  // server already stored for it.
  return dropBoundaryDay(rows);
}

function capyBase(env: NodeJS.ProcessEnv): string {
  return (env.CAPY_API_URL?.trim() || CAPY_DEFAULT_BASE).replace(/\/+$/, "");
}

/** The organization's active members (a bounded list, no cursor). */
async function fetchCapyMembers(apiKey: string, opts: CollectCapyOptions): Promise<CapyMember[]> {
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(new URL(`${capyBase(opts.env ?? process.env)}${USERS_PATH}`), {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: "error",
  });
  if (!res.ok) throw new CapyHttpError(res.status);
  const body = await readJsonResponseCapped<{ items?: unknown; users?: unknown }>(res, MAX_PAGE_BYTES);
  const list = Array.isArray(body.items) ? body.items : Array.isArray(body.users) ? body.users : [];
  return list.filter((m): m is CapyMember => Boolean(m) && typeof m === "object");
}

function dropBoundaryDay(rows: CapySeriesRow[]): CapySeriesRow[] {
  const last = rows[rows.length - 1];
  if (!last || typeof last.start !== "string") return rows;
  const boundary = last.start.slice(0, 10);
  return rows.filter(
    (row) => !row || typeof row.start !== "string" || row.start.slice(0, 10) !== boundary,
  );
}

/**
 * Best-effort Capy collection: resolve the key, read the series window, fold it
 * into daily entries. Never throws — a bad key, a timeout or an API change
 * contributes nothing and leaves the rest of the sync alone.
 */
export async function collectCapyNative(
  opts: CollectCapyOptions = {},
): Promise<CapyCollectResult> {
  if (opts.offline) return { entries: [], found: false };
  const env = opts.env ?? process.env;
  const apiKey = readCapyKey(env, { home: opts.home, readFile: opts.readFile });
  if (!apiKey) return { entries: [], found: false };
  try {
    // CAPY_USER_ID skips the member lookup entirely.
    const userId = env.CAPY_USER_ID?.trim()
      ? pickCapyMember([], env)
      : pickCapyMember(await fetchCapyMembers(apiKey, opts), env);
    if (!userId) return { entries: [], found: false };
    const rows = await fetchCapySeries(apiKey, userId, opts);
    return { entries: aggregateCapySeries(rows, (opts.now ?? Date.now)()), found: true };
  } catch (err) {
    // A revoked or mistyped key answers 401/403: nothing to read, nothing wrong.
    const status = err instanceof CapyHttpError ? err.status : 0;
    const unauthorized = status === 401 || status === 403;
    return { entries: [], found: false, ...(unauthorized ? {} : { timedOut: true }) };
  }
}
