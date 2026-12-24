import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { MAX_NATIVE_FILE_BYTES } from "./file-cache.js";

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;

/**
 * Read a file that is one JSON array of objects, handing over one object's text
 * at a time, so a file of any size costs one object of memory. Only the nesting
 * is tracked; the caller parses each object. A file that doesn't end where its
 * array does (still being written, or not an array) is refused as a whole.
 */
export async function readJsonArrayStream(
  path: string,
  onObject: (json: string) => void,
  opts: { deadline: number; now?: () => number; maxObjectBytes?: number },
): Promise<{ ok: true } | { ok: false; reason: "unreadable" | "too-large" | "timed-out" }> {
  const now = opts.now ?? Date.now;
  const maxObjectBytes = opts.maxObjectBytes ?? MAX_NATIVE_FILE_BYTES;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!(await handle.stat()).isFile()) return { ok: false, reason: "unreadable" };
    const chunk = Buffer.allocUnsafe(256 * 1024);
    let parts: Buffer[] = [];
    let pending = 0;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closed = false;
    while (true) {
      if (now() > opts.deadline) return { ok: false, reason: "timed-out" };
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      let start = depth >= 2 ? 0 : -1; // where the current object begins in this chunk
      for (let i = 0; i < bytesRead; i++) {
        const byte = chunk[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (byte === BACKSLASH) escaped = true;
          else if (byte === QUOTE) inString = false;
        } else if (byte === QUOTE) {
          inString = true;
        } else if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
          if (depth === 0 && (byte !== OPEN_ARRAY || closed)) return { ok: false, reason: "unreadable" };
          if (depth === 1) start = i;
          depth += 1;
        } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
          depth -= 1;
          if (depth < 0) return { ok: false, reason: "unreadable" };
          if (depth === 0) closed = true;
          if (depth === 1) {
            parts.push(Buffer.from(chunk.subarray(start, i + 1)));
            onObject(Buffer.concat(parts).toString("utf8"));
            parts = [];
            pending = 0;
            start = -1;
          }
        }
      }
      if (start >= 0) {
        // Copy: the read buffer is reused.
        parts.push(Buffer.from(chunk.subarray(start, bytesRead)));
        pending += bytesRead - start;
        if (pending > maxObjectBytes) return { ok: false, reason: "too-large" };
      }
    }
    return closed && depth === 0 && !inString ? { ok: true } : { ok: false, reason: "unreadable" };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
