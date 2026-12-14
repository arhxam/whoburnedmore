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
 *    pass converges instead of starving forever.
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
export const MAX_NATIVE_CACHE_BYTES = 128 * 1024 * 1024;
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

async function loadCacheFile<T>(
  path: string,
  version: number,
  maxBytes: number,
): Promise<Record<string, CachedFile<T>>> {
  try {
    const read = await readTextFileCapped(path, { maxBytes });
    if (!read.ok) return {};
    const parsed = JSON.parse(read.content) as CacheShape<T>;
    // Caches written before the zone was recorded are assumed to match, so an
    // upgrade doesn't force every machine through a cold re-read.
    const sameZone = parsed?.tz === undefined || parsed.tz === cacheTimeZone();
    if (parsed && parsed.v === version && sameZone && parsed.files && typeof parsed.files === "object") {
      return parsed.files;
    }
  } catch {
    // Missing or corrupt cache: start over. Never fatal.
  }
  return {};
}

function writeCacheFile<T>(
  path: string,
  version: number,
  files: Record<string, CachedFile<T>>,
  maxBytes: number,
): void {
  let tmp: string | null = null;
  try {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    // Atomic replace: a crash mid-write must never leave a truncated JSON that
    // a later run would half-trust. rename() is atomic on the same volume.
    tmp = `${path}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
    const serialized = JSON.stringify({ v: version, tz: cacheTimeZone(), files });
    if (Buffer.byteLength(serialized, "utf8") > maxBytes) return;
    writeFileSync(tmp, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
    // Explicit chmod also repairs platforms/filesystems that ignored creation mode.
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    tmp = null;
  } catch {
    // Cache persistence is best-effort; the reader still returns correct data.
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

export interface FileCacheResult<T> {
  /** Per-file item lists in input-file order, or null when the budget ran out. */
  itemsByFile: T[][] | null;
  /** Files actually READ (parsed) this run — cache hits don't count. */
  filesRead: number;
  timedOut: boolean;
  /** A streaming reader could not complete a file; never submit partial rows. */
  incomplete?: boolean;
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
 * The deadline is only consulted before actual file reads — stats and cache
 * hits are near-free. On timeout the entries parsed so far are SAVED and
 * `itemsByFile` is null: the caller keeps its established "abandon and fall
 * back" semantics (a partial corpus must never be submitted — recent days would
 * be $set to an undercount server-side), but the next run resumes from the
 * persisted progress instead of starting over.
 */
export async function readFilesWithCache<T>(opts: {
  files: string[];
  cachePath: string;
  version: number;
  /** Parse one file's content into cacheable items. `path` lets the parser mint
   *  file-scoped identifiers (claude's synthetic request keys must never collide
   *  across files or across runs, or the max-wins dedup would merge them). */
  parseFile: (content: string, path: string) => T[];
  /** Optional bounded streaming parser for transcripts exceeding the text cap. */
  streamFile?: (path: string) => Promise<
    { ok: true; items: T[] } | { ok: false; reason: string }
  >;
  /** Use `streamFile` only for files over the text cap; read the rest whole.
   *  A file the stream can't finish (other than the deadline) is reported in
   *  `skipped` instead of failing the whole pass. For rollups that can live
   *  with one missing file, unlike the usage readers. */
  streamOversizedOnly?: boolean;
  deadline: number;
  now?: () => number;
  maxFileBytes?: number;
  maxCacheBytes?: number;
}): Promise<FileCacheResult<T>> {
  const now = opts.now ?? Date.now;
  const maxFileBytes = Math.max(1, opts.maxFileBytes ?? MAX_NATIVE_FILE_BYTES);
  const maxCacheBytes = Math.max(1, opts.maxCacheBytes ?? MAX_NATIVE_CACHE_BYTES);
  const cached = await loadCache<T>(opts.cachePath, opts.version, maxCacheBytes);
  const fresh: Record<string, CachedFile<T>> = {};
  const itemsByFile: T[][] = [];
  const permissionDenied: string[] = [];
  const skipped: string[] = [];
  let filesRead = 0;

  // Strict streaming (the usage readers): every file goes through streamFile and
  // any failure aborts the pass. Lenient (streamOversizedOnly): only oversized
  // files stream, and a failed one is skipped and reported.
  const strictStream = Boolean(opts.streamFile) && !opts.streamOversizedOnly;
  for (const f of opts.files) {
    let size: number;
    let mtimeMs: number;
    try {
      const s = strictStream ? await lstat(f) : await stat(f);
      if (strictStream && !s.isFile()) throw new Error("Not a regular transcript");
      size = s.size;
      mtimeMs = s.mtimeMs;
    } catch {
      if (strictStream) {
        const progress = { ...cached, ...fresh };
        delete progress[f];
        saveCache(opts.cachePath, opts.version, progress, maxCacheBytes);
        return { itemsByFile: null, filesRead, timedOut: false, incomplete: true };
      }
      continue; // vanished between listing and stat — skip
    }
    const streamThis = strictStream || (opts.streamFile !== undefined && size > maxFileBytes);
    if (!streamThis && size > maxFileBytes) {
      // Never reuse an old cache row for a file that has since become hostile,
      // but report it: its usage is missing from this scan.
      skipped.push(f);
      continue;
    }
    const hit = cached[f];
    if (hit && hit.size === size && hit.mtimeMs === mtimeMs) {
      fresh[f] = hit;
      itemsByFile.push(hit.items);
      continue;
    }
    if (now() > opts.deadline) {
      // Persist the progress made so far (keep prior entries for files not yet
      // revisited this run, so partial passes accumulate monotonic progress).
      saveCache(opts.cachePath, opts.version, { ...cached, ...fresh }, maxCacheBytes);
      return { itemsByFile: null, filesRead, timedOut: true };
    }
    if (streamThis && opts.streamFile) {
      const streamed = await opts.streamFile(f).catch(() => ({ ok: false as const, reason: "unreadable" }));
      if (!streamed.ok && streamed.reason === "permission-denied") {
        // One unreadable transcript must not disable the whole reader. Skip it
        // WITHOUT caching anything, so a later chmod/chown (which changes
        // neither size nor mtime) is picked up on the very next run.
        permissionDenied.push(f);
        continue;
      }
      if (!streamed.ok && !strictStream && streamed.reason !== "timed-out") {
        skipped.push(f);
        continue;
      }
      if (!streamed.ok) {
        // Preserve completed files for the next pass, but never trust a partial
        // parse (nor a stale cached row for the changed, incomplete file).
        const progress = { ...cached, ...fresh };
        delete progress[f];
        saveCache(opts.cachePath, opts.version, progress, maxCacheBytes);
        return { itemsByFile: null, filesRead, timedOut: streamed.reason === "timed-out", incomplete: true };
      }
      fresh[f] = { size, mtimeMs, items: streamed.items };
      itemsByFile.push(streamed.items);
      filesRead += 1;
      continue;
    }
    const read = await readTextFileCapped(f, {
      maxBytes: maxFileBytes,
      deadline: opts.deadline,
      now,
    });
    if (!read.ok) {
      if (read.reason === "timed-out") {
        saveCache(opts.cachePath, opts.version, { ...cached, ...fresh }, maxCacheBytes);
        return { itemsByFile: null, filesRead, timedOut: true };
      }
      // Unreadable/oversized: skip, drop the stale cache entry, and report it.
      skipped.push(f);
      continue;
    }
    const items = opts.parseFile(read.content, f);
    // Stat was taken BEFORE the read: if the file grew in between, the recorded
    // mtime is older than the content we parsed — the next run simply re-reads
    // it. Never the reverse (a recorded mtime newer than the parsed content).
    fresh[f] = { size, mtimeMs, items };
    itemsByFile.push(items);
    filesRead += 1;
  }

  // Completed pass: persist ONLY files that still exist (deleted transcripts
  // must drop out, or their usage would survive on disk forever).
  saveCache(opts.cachePath, opts.version, fresh, maxCacheBytes);
  return {
    itemsByFile,
    filesRead,
    timedOut: false,
    ...(permissionDenied.length > 0 ? { permissionDenied } : {}),
    ...(skipped.length > 0 ? { skipped } : {}),
  };
}
