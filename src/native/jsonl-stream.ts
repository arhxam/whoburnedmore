import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { MAX_NATIVE_FILE_BYTES } from "./file-cache.js";

/** How much of an oversized line is decoded to decide whether it may be skipped. */
const OVERSIZED_HEAD_BYTES = 64 * 1024;

/** The first OVERSIZED_HEAD_BYTES of a pending line, without joining all of it. */
function lineHead(parts: Buffer[], tail: Buffer): string {
  const picked: Buffer[] = [];
  let size = 0;
  for (const part of [...parts, tail]) {
    if (size >= OVERSIZED_HEAD_BYTES) break;
    const take = part.subarray(0, OVERSIZED_HEAD_BYTES - size);
    picked.push(take);
    size += take.length;
  }
  return Buffer.concat(picked, size).toString("utf8");
}

/** Stream transcripts without a total-file ceiling. Bound individual records so
 * malformed input cannot grow a pending line without limit. Decode only after
 * joining bytes, preserving UTF-8 characters split across read boundaries.
 *
 * A line over `maxLineBytes` fails the whole file ("too-large") unless the
 * caller's `skipOversizedLine` recognises it, from its first bytes, as a record
 * that carries no usage (for example a huge tool result). Such a line is
 * dropped without being buffered and reading resumes at the next newline. */
export async function readJsonlStream(
  path: string,
  onLine: (line: string) => void,
  opts: {
    deadline: number;
    now?: () => number;
    maxLineBytes?: number;
    skipOversizedLine?: (head: string) => boolean;
  },
): Promise<{ ok: true } | { ok: false; reason: "unreadable" | "permission-denied" | "missing" | "too-large" | "timed-out" }> {
  const now = opts.now ?? Date.now;
  const maxLineBytes = Math.max(1, opts.maxLineBytes ?? MAX_NATIVE_FILE_BYTES);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await lstat(path);
    if (!before.isFile()) return { ok: false, reason: "unreadable" };
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = await handle.stat();
    const after = await lstat(path);
    if (!opened.isFile() || !after.isFile() ||
        before.dev !== opened.dev || before.ino !== opened.ino ||
        after.dev !== opened.dev || after.ino !== opened.ino) {
      return { ok: false, reason: "unreadable" };
    }
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let parts: Buffer[] = [];
    let pendingBytes = 0;
    // True while dropping the rest of an oversized line the caller chose to skip.
    let skipping = false;
    while (true) {
      if (now() > opts.deadline) return { ok: false, reason: "timed-out" };
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      let start = 0;
      while (start < bytesRead) {
        const newline = chunk.indexOf(10, start);
        const end = newline >= 0 && newline < bytesRead ? newline : bytesRead;
        if (skipping) {
          if (end < bytesRead) skipping = false;
          start = end + 1;
          continue;
        }
        const length = end - start;
        if (pendingBytes + length > maxLineBytes) {
          const head = lineHead(parts, chunk.subarray(start, end));
          if (!opts.skipOversizedLine?.(head)) return { ok: false, reason: "too-large" };
          parts = [];
          pendingBytes = 0;
          skipping = end >= bytesRead; // the line continues into the next read
          start = end + 1;
          continue;
        }
        // Copy because the I/O buffer is reused on the next read.
        parts.push(Buffer.from(chunk.subarray(start, end)));
        pendingBytes += length;
        if (end < bytesRead) {
          if (now() > opts.deadline) return { ok: false, reason: "timed-out" };
          onLine(Buffer.concat(parts, pendingBytes).toString("utf8"));
          parts = [];
          pendingBytes = 0;
        }
        start = end + 1;
      }
    }
    if (now() > opts.deadline) return { ok: false, reason: "timed-out" };
    if (pendingBytes > 0 && !skipping) onLine(Buffer.concat(parts, pendingBytes).toString("utf8"));
    if (now() > opts.deadline) return { ok: false, reason: "timed-out" };
    return { ok: true };
  } catch (err) {
    // A permission error is permanent for this file (e.g. a root-owned
    // transcript left by `sudo claude`); callers may skip it and keep going.
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "permission-denied" };
    // Deleted after the caller listed it, e.g. a session removed mid-scan.
    if (code === "ENOENT") return { ok: false, reason: "missing" };
    return { ok: false, reason: "unreadable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
