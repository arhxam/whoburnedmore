/**
 * Persistent per-file parse cache for the native readers.
 *
 * Why this exists: both native readers (claude.ts, codex.ts) re-read and
 * re-parse the ENTIRE on-disk transcript corpus on every run. That corpus grows
 * without bound (a heavy user's is multiple GB), while the read budget is a
 * fixed wall clock — and the 15-minute background sync runs at launchd
 * `Background` priority, where macOS throttles CPU/IO several-fold. Once the
 * corpus outgrows the budget, EVERY sync abandons the read (`found:false`), the
 * ccusage fallback usually times out too, and the source silently drops out of
 * the payload run after run: the user's day-rows are born hours or days late
 * and they vanish from the daily leaderboard while visibly burning. (Measured
 * live 2026-07-17: 42% of listed users' day-rows were first inserted AFTER the
 * local day had ended.)
 *
 * The fix: transcripts are append-only and immutable once a session ends, so we
 * cache each file's PARSED items keyed by (size, mtime) in the CLI config dir.
 * A run then stats everything but reads only new/changed files — steady state
 * is "today's active sessions", seconds even under background throttling.
 *
 * Two properties the readers rely on:
 *  - Items are cached PER FILE, before any cross-file merge, so claude's
 *    cross-file dedup (forked sessions duplicate (messageId,requestId) pairs)
 *    still sees every file's requests and keeps its max-wins semantics.
 *  - On budget exhaustion the progress so far is PERSISTED before bailing, so a
 *    corpus too large for one tick is finished across ticks — the cold first
 *    pass converges instead of starving forever. The budget pays only for
 *    parsing, and never-read files go first, so every run moves forward.
 */
import {
  chmodSync,
  constants,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { defaultConfigDir } from "../config.js";
import { MAX_BACKGROUND_READ_BUDGET_MS } from "./read-budget.js";

interface CachedFile<T> {
  size: number;
  mtimeMs: number;
  items: T[];
}

interface CacheShape<T> {
  v: number;
  /** IANA zone the cached rows' local days were computed in (absent before 0.9.25). */
  tz?: string;
  files: Record<string, CachedFile<T>>;
}

/** One corrupt local agent file must not allocate the sidecar/CLI without bound. */
export const MAX_NATIVE_FILE_BYTES = 64 * 1024 * 1024;
/** Largest cache file we will read back. */
export const MAX_NATIVE_CACHE_BYTES = 128 * 1024 * 1024;
/**
 * A cache over this size is split into parts (`x.json`, `x.2.json`, …), so
 * saving or loading never holds one huge string. The part count bounds the
 * whole cache at 512 MB, about 160k Claude transcripts. Before the split a
 * cache over 128 MB (about 40k transcripts) was never saved at all.
 */
const CACHE_PART_BYTES = 32 * 1024 * 1024;
export const MAX_NATIVE_CACHE_PARTS = 16;
/** How often a long pass saves its progress, in case it is interrupted. */
const CHECKPOINT_INTERVAL_MS = 60_000;
/** Files stat'd at once; 50k one at a time takes many seconds on a busy disk. */
const STAT_CONCURRENCY = 32;
const READ_CHUNK_BYTES = 64 * 1024;

export type CappedTextRead =
  | { ok: true; content: string }
  | { ok: false; reason: "unreadable" | "too-large" | "timed-out" };

/**
 * Owner-safe, symlink-refusing, bounded text read. Reads in chunks so a file
 * that grows after stat() still cannot cross the byte ceiling, and checks the
 * caller's wall-clock deadline between I/O operations.
 */
export async function readTextFileCapped(
  path: string,
  opts: {
    maxBytes?: number;
    deadline?: number;
    now?: () => number;
  } = {},
): Promise<CappedTextRead> {
  const maxBytes = Math.max(1, opts.maxBytes ?? MAX_NATIVE_FILE_BYTES);
  const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
  const now = opts.now ?? Date.now;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const metadata = await handle.stat();
    if (!metadata.isFile()) return { ok: false, reason: "unreadable" };
    if (metadata.size > maxBytes) return { ok: false, reason: "too-large" };

    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      if (now() > deadline) return { ok: false, reason: "timed-out" };
      // Leave room for one sentinel byte once the cap is reached. If a file
      // grew after stat(), that next byte detects it without unbounded growth.
      const allowance = Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total);
      if (allowance <= 0) return { ok: false, reason: "too-large" };
      const chunk = Buffer.allocUnsafe(allowance);
      const { bytesRead } = await handle.read(chunk, 0, allowance, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return { ok: false, reason: "too-large" };
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return { ok: true, content: Buffer.concat(chunks, total).toString("utf8") };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Resolve the on-disk cache path for a reader's cache inside the config dir.
 * Honors the caller's env object (the readers thread a test env through), then
 * the process default — so tests never touch the real config dir and the
 * background sync (which forwards WHOBURNEDMORE_CONFIG_DIR in its plist) shares
 * the cache with interactive runs.
 */
export function nativeCachePath(
  reader: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.WHOBURNEDMORE_CONFIG_DIR?.trim();
  const dir = override || defaultConfigDir();
  return join(dir, `native-cache-${reader}.json`);
}

/**
 * The timezone cached rows were bucketed in. Readers assign each request to a
 * LOCAL calendar day before caching, so rows built under another timezone
 * would keep finished sessions on the old zone's days forever (their size and
 * mtime never change again). A zone change therefore invalidates the cache.
 */
export function cacheTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Resident mode (BurnBar's long-running watch sidecar only; the CLI never
 * enables it). A live collect runs every few seconds while an agent writes, and
 * the parse cache of a heavy user is 10+ MB: deserializing and rewriting it on
 * every collect cost about a fifth of a CPU core. In resident mode the parsed
 * cache stays in memory after the first load, saves only mark it dirty, and the
 * file is written at most once per flush interval and at shutdown.
 *
 * Cached items are treated as immutable by every reader (they are copied into
 * fresh accumulators), so sharing them between collects is safe.
 */
interface ResidentEntry {
  version: number;
  /** Zone the resident rows' local days were bucketed in (fixed at load). */
  tz: string;
  maxBytes: number;
  files: Record<string, CachedFile<unknown>>;
  dirty: boolean;
}

let residentFlushMs: number | null = null;
const resident = new Map<string, ResidentEntry>();
let residentTimer: ReturnType<typeof setInterval> | null = null;

export function enableResidentCaches(options: { flushIntervalMs?: number } = {}): void {
  residentFlushMs = Math.max(1_000, options.flushIntervalMs ?? 60_000);
  if (residentTimer) clearInterval(residentTimer);
  residentTimer = setInterval(flushResidentCaches, residentFlushMs);
  residentTimer.unref?.();
}

/** Write every dirty resident cache to disk now (timer tick and shutdown). */
export function flushResidentCaches(): void {
  for (const [path, entry] of resident) {
    if (!entry.dirty) continue;
    entry.dirty = false;
    // Rows bucketed in a zone the machine has since left must not be stamped
    // with the new zone; the next load (a miss below) rebuilds them instead.
    if (entry.tz !== cacheTimeZone()) continue;
    writeCacheFile(path, entry.version, entry.files, entry.maxBytes);
  }
}

/** Test hook: forget resident state and return to disk-only mode. */
export function resetResidentCachesForTests(): void {
  if (residentTimer) clearInterval(residentTimer);
  residentTimer = null;
  residentFlushMs = null;
  resident.clear();
}

async function loadCache<T>(
  path: string,
  version: number,
  maxBytes: number,
): Promise<Record<string, CachedFile<T>>> {
  if (residentFlushMs !== null) {
    const tz = cacheTimeZone();
    const hit = resident.get(path);
    // Same invalidation as the disk cache: a timezone change orphans every
    // row's local day, so a resident hit must match the current zone too.
    if (hit && hit.version === version && hit.tz === tz) return hit.files as Record<string, CachedFile<T>>;
    const files = await loadCacheFile<T>(path, version, maxBytes);
    resident.set(path, { version, tz, maxBytes, files: files as Record<string, CachedFile<unknown>>, dirty: false });
    return files;
  }
  return loadCacheFile<T>(path, version, maxBytes);
}

function saveCache<T>(
  path: string,
  version: number,
  files: Record<string, CachedFile<T>>,
  maxBytes: number,
): void {
  if (residentFlushMs !== null) {
    // Keep the zone the rows were loaded under: a save after a zone change
    // must not relabel old-zone rows as current.
    const tz = resident.get(path)?.tz ?? cacheTimeZone();
    resident.set(path, { version, tz, maxBytes, files: files as Record<string, CachedFile<unknown>>, dirty: true });
    return;
  }
  writeCacheFile(path, version, files, maxBytes);
}

/** Path of part `part` (0-based) of a cache: `x.json`, `x.2.json`, `x.3.json`, … */
function cachePartPath(path: string, part: number): string {
  return part === 0 ? path : `${path.replace(/\.json$/, "")}.${part + 1}.json`;
}

/**
 * Load every part of a cache. Parts need no index: each row is checked against
 * its file's size and mtime before use, so a part left over from an older save
 * can only cost a re-read. Earlier parts win, because they are written first.
 */
async function loadCacheFile<T>(
  path: string,
  version: number,
  maxBytes: number,
): Promise<Record<string, CachedFile<T>>> {
  let files: Record<string, CachedFile<T>> = {};
  for (let part = 0; part < MAX_NATIVE_CACHE_PARTS; part++) {
    const read = await readTextFileCapped(cachePartPath(path, part), { maxBytes });
    if (!read.ok) break;
    try {
      const parsed = JSON.parse(read.content) as CacheShape<T>;
      // Caches written before the zone was recorded are assumed to match, so an
      // upgrade doesn't force every machine through a cold re-read.
      const sameZone = parsed?.tz === undefined || parsed.tz === cacheTimeZone();
      if (parsed && parsed.v === version && sameZone && parsed.files && typeof parsed.files === "object") {
        files = part === 0 ? parsed.files : Object.assign(parsed.files, files);
      }
    } catch {
      // Corrupt part: its files are simply read again. Never fatal.
    }
  }
  return files;
}

function writeCacheFile<T>(
  path: string,
  version: number,
  files: Record<string, CachedFile<T>>,
  maxBytes: number,
): void {
  try {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const head = `${JSON.stringify({ v: version, tz: cacheTimeZone() }).slice(0, -1)},"files":{`;
    const partBytes = Math.min(maxBytes, CACHE_PART_BYTES);
    let part = 0;
    let rows: string[] = [];
    let bytes = head.length + 2;
    const flush = () => {
      writeCachePart(cachePartPath(path, part), `${head}${rows.join(",")}}}`);
      part += 1;
      rows = [];
      bytes = head.length + 2;
    };
    for (const [file, row] of Object.entries(files)) {
      const text = `${JSON.stringify(file)}:${JSON.stringify(row)}`;
      const size = Buffer.byteLength(text, "utf8") + 1;
      if (head.length + 2 + size > maxBytes) continue; // could never be read back
      if (rows.length > 0 && bytes + size > partBytes) {
        flush();
        if (part === MAX_NATIVE_CACHE_PARTS) break;
      }
      rows.push(text);
      bytes += size;
    }
    if (part === 0 || rows.length > 0) flush();
    // Drop parts a bigger earlier save left behind.
    for (; part < MAX_NATIVE_CACHE_PARTS; part++) {
      unlinkSync(cachePartPath(path, part));
    }
  } catch {
    // Cache persistence is best-effort; the reader still returns correct data.
    // (The cleanup loop also ends here, at the first part that doesn't exist.)
  }
}

/** Atomic replace: a crash mid-write must never leave a truncated JSON that a
 *  later run would half-trust. rename() is atomic on the same volume. */
function writeCachePart(path: string, content: string): void {
  let tmp: string | null = `${path}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    // Explicit chmod also repairs platforms/filesystems that ignored creation mode.
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    tmp = null;
  } finally {
    if (tmp) {
      try {
        unlinkSync(tmp);
      } catch {
        // Best-effort cleanup of a failed atomic write.
      }
    }
  }
}

/** Identifies one saved version of the cache, to notice another process saving. */
async function cacheStamp(path: string): Promise<string> {
  const s = await stat(path).catch(() => null);
  return s ? `${s.ino}:${s.size}:${s.mtimeMs}` : "";
}

/** Size and mtime of each file, in order; null when it can't be used. */
async function statFiles(
  files: string[],
  regularOnly: boolean,
): Promise<Array<{ size: number; mtimeMs: number } | null>> {
  const out: Array<{ size: number; mtimeMs: number } | null> = [];
  for (let i = 0; i < files.length; i += STAT_CONCURRENCY) {
    out.push(...(await Promise.all(files.slice(i, i + STAT_CONCURRENCY).map(async (f) => {
      try {
        const s = regularOnly ? await lstat(f) : await stat(f);
        return regularOnly && !s.isFile() ? null : { size: s.size, mtimeMs: s.mtimeMs };
      } catch {
        return null; // vanished between listing and stat
      }
    }))));
  }
  return out;
}

export interface FileCacheResult<T> {
  /** Per-file item lists in input-file order, or null when the budget ran out. */
  itemsByFile: T[][] | null;
  /** Files actually READ (parsed) this run — cache hits don't count. */
  filesRead: number;
  /** Files whose current contents are parsed, from this run or an earlier one. */
  filesReady: number;
  timedOut: boolean;
  /** A strict streaming reader could not read some file; never submit partial rows. */
  incomplete?: boolean;
  /** The files behind `incomplete`. */
  failed?: string[];
  /** Files skipped because the OS denied read access. Their usage is missing
   *  from `itemsByFile`, so the scan must not be treated as authoritative. */
  permissionDenied?: string[];
  /** Files the whole-file path skipped because they were over the size cap or
   *  could not be read. Their usage is missing from `itemsByFile` too, so the
   *  scan must not be treated as authoritative either. */
  skipped?: string[];
}

/**
 * Read `files` through the persistent per-file cache: reuse the cached parse for
 * files whose (size, mtime) are unchanged, re-parse the rest, persist progress
 * (even on timeout), and return every file's items for the caller to merge.
 *
 * Order matters for a corpus too big for one run. Never-read files are parsed
 * first and oldest first: old transcripts no longer change, so that work is never
 * thrown away, and new arrivals queue behind the backlog. Files that changed since
 * they were cached (live sessions, re-read on every run) come last.
 *
 * `deadline` pays for parsing only: time spent loading the cache and stat'ing is
 * added back. No file starts after it, but one that already started may finish
 * (up to MAX_BACKGROUND_READ_BUDGET_MS), or a transcript that needs more than a
 * whole budget would be abandoned and restarted forever.
 *
 * On timeout the entries parsed so far are SAVED and `itemsByFile` is null: the
 * caller keeps its established "abandon and fall back" semantics (a partial
 * corpus must never be submitted — recent days would be $set to an undercount
 * server-side), but the next run resumes from the persisted progress.
 */
export async function readFilesWithCache<T>(opts: {
  files: string[];
  cachePath: string;
  version: number;
  /** Parse one file's content into cacheable items. `path` lets the parser mint
   *  file-scoped identifiers (claude's synthetic request keys must never collide
   *  across files or across runs, or the max-wins dedup would merge them). */
  parseFile: (content: string, path: string) => T[];
  /** Optional bounded streaming parser for transcripts exceeding the text cap.
   *  It must stop at the `deadline` it is given. */
  streamFile?: (path: string, deadline: number) => Promise<
    { ok: true; items: T[] } | { ok: false; reason: string }
  >;
  /** Use `streamFile` only for files over the text cap; read the rest whole.
   *  A file the stream can't finish (other than the deadline) is reported in
   *  `skipped` instead of failing the whole pass. For rollups that can live
   *  with one missing file, unlike the usage readers. */
  streamOversizedOnly?: boolean;
  /** Keep and return the cached items of an unlisted file, for files the caller
   *  knows still exist but could not list (their directory denied access). */
  keepCached?: (path: string) => boolean;
  deadline: number;
  now?: () => number;
  maxFileBytes?: number;
  maxCacheBytes?: number;
}): Promise<FileCacheResult<T>> {
  const now = opts.now ?? Date.now;
  const maxFileBytes = Math.max(1, opts.maxFileBytes ?? MAX_NATIVE_FILE_BYTES);
  const maxCacheBytes = Math.max(1, opts.maxCacheBytes ?? MAX_NATIVE_CACHE_BYTES);
  const setupStartedAt = now();
  // Taken before the load, so a save that lands during it is noticed too.
  let stamp = residentFlushMs === null ? await cacheStamp(opts.cachePath) : "";
  const cached = await loadCache<T>(opts.cachePath, opts.version, maxCacheBytes);

  // Strict streaming (the usage readers): every file goes through streamFile and
  // any failure fails the pass. Lenient (streamOversizedOnly): only oversized
  // files stream, and a failed one is skipped and reported.
  const strictStream = Boolean(opts.streamFile) && !opts.streamOversizedOnly;
  const stats = await statFiles(opts.files, strictStream);

  const items: Array<T[] | undefined> = new Array(opts.files.length).fill(undefined);
  // What gets saved: valid rows, plus outdated rows of files not re-read yet.
  // Only listed files are kept (deleted transcripts must drop out, or their
  // usage would survive on disk forever).
  const rows: Record<string, CachedFile<T>> = {};
  const pending: Array<{ index: number; path: string; size: number; mtimeMs: number; changed: boolean }> = [];
  const permissionDenied: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  let filesRead = 0;
  opts.files.forEach((path, index) => {
    const s = stats[index];
    if (!s) {
      if (strictStream) failed.push(path);
      return;
    }
    if (s.size > maxFileBytes && !opts.streamFile) {
      // Never reuse an old cache row for a file that has since become hostile,
      // but report it: its usage is missing from this scan.
      skipped.push(path);
      return;
    }
    const hit = cached[path];
    if (hit) rows[path] = hit;
    if (hit && hit.size === s.size && hit.mtimeMs === s.mtimeMs) items[index] = hit.items;
    else pending.push({ index, path, ...s, changed: hit !== undefined });
  });
  const kept: T[][] = [];
  if (opts.keepCached) {
    for (const [path, hit] of Object.entries(cached)) {
      if (rows[path] || !opts.keepCached(path)) continue;
      rows[path] = hit;
      kept.push(hit.items);
    }
  }
  pending.sort((a, b) => Number(a.changed) - Number(b.changed) || a.mtimeMs - b.mtimeMs);

  const saveProgress = async (): Promise<void> => {
    // Another run may have saved since we loaded (a background tick during a long
    // foreground read). Take over what it parsed instead of overwriting it.
    if (residentFlushMs === null && (await cacheStamp(opts.cachePath)) !== stamp) {
      const other = await loadCacheFile<T>(opts.cachePath, opts.version, maxCacheBytes);
      for (const p of pending) {
        const row = other[p.path];
        if (items[p.index] || !row || row.size !== p.size || row.mtimeMs !== p.mtimeMs) continue;
        rows[p.path] = row;
        items[p.index] = row.items;
      }
    }
    saveCache(opts.cachePath, opts.version, rows, maxCacheBytes);
    if (residentFlushMs === null) stamp = await cacheStamp(opts.cachePath);
  };

  const parsingStartedAt = now();
  const deadline = opts.deadline + (parsingStartedAt - setupStartedAt);
  const hardStop = Math.max(deadline, parsingStartedAt + MAX_BACKGROUND_READ_BUDGET_MS);
  let savedAt = parsingStartedAt;
  let timedOut = false;
  for (const { index, path, size, mtimeMs } of pending) {
    const at = now();
    if (at > deadline) {
      timedOut = true;
      break;
    }
    if (at - savedAt >= CHECKPOINT_INTERVAL_MS) {
      await saveProgress();
      savedAt = now();
    }
    if (items[index]) continue; // another run parsed it meanwhile
    let parsed: T[];
    if (opts.streamFile && (strictStream || size > maxFileBytes)) {
      const streamed = await opts.streamFile(path, hardStop)
        .catch(() => ({ ok: false as const, reason: "unreadable" }));
      if (!streamed.ok) {
        // Never trust a partial parse, nor the outdated row of a file that
        // couldn't be read again.
        delete rows[path];
        if (streamed.reason === "timed-out") {
          timedOut = true;
          break;
        }
        // One unreadable transcript must not disable the whole reader. Skip it
        // WITHOUT caching anything, so a later chmod/chown (which changes
        // neither size nor mtime) is picked up on the very next run. Any other
        // failure fails a strict pass, but the remaining files are still parsed
        // and cached so that one bad file doesn't hold back the backlog.
        if (streamed.reason === "permission-denied") permissionDenied.push(path);
        else (strictStream ? failed : skipped).push(path);
        continue;
      }
      parsed = streamed.items;
    } else {
      const read = await readTextFileCapped(path, { maxBytes: maxFileBytes, deadline: hardStop, now });
      if (!read.ok) {
        delete rows[path];
        if (read.reason === "timed-out") {
          timedOut = true;
          break;
        }
        // Unreadable/oversized: skip, drop the stale cache entry, and report it.
        skipped.push(path);
        continue;
      }
      parsed = opts.parseFile(read.content, path);
    }
    // Stat was taken BEFORE the read: if the file grew in between, the recorded
    // mtime is older than the content we parsed — the next run simply re-reads
    // it. Never the reverse (a recorded mtime newer than the parsed content).
    rows[path] = { size, mtimeMs, items: parsed };
    items[index] = parsed;
    filesRead += 1;
  }

  const done = !timedOut && failed.length === 0;
  if (done) saveCache(opts.cachePath, opts.version, rows, maxCacheBytes);
  else await saveProgress();
  const ready = items.filter((i): i is T[] => i !== undefined);
  return {
    itemsByFile: done ? ready.concat(kept) : null,
    filesRead,
    filesReady: ready.length,
    timedOut,
    ...(failed.length > 0 ? { incomplete: true, failed } : {}),
    ...(permissionDenied.length > 0 ? { permissionDenied } : {}),
    ...(skipped.length > 0 ? { skipped } : {}),
  };
}
