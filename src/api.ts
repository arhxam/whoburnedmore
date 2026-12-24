import type {
  DeviceCodeResponse,
  DeviceTokenResponse,
  SubmitPayload,
  SubmitResponse,
  VerifyPayload,
  VerifyResponse,
} from "./shared.js";
import { readTextResponseCapped } from "./http-bounds.js";
import { sanitizeServerText } from "./output.js";
import { capPayloadBytes } from "./payload-cap.js";

const DEFAULT_API_BASE = "https://api.whoburnedmore.com";
const MAX_SERVER_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Server-supplied text that ends up in an Error message (and so on the user's
 * terminal). Strips control bytes so a hostile/compromised response can't
 * clear the screen, retitle the window, or paint fake colored instructions.
 * Non-strings (missing fields) pass through as undefined.
 */
function serverText(v: unknown): string | undefined {
  return typeof v === "string" ? sanitizeServerText(v) : undefined;
}

export interface ServerInstallRedeemResponse {
  ok: true;
  handle: string;
  profileUrl: string;
  mergedDays: number;
  alreadyLinked: boolean;
  /** Authenticated CLI token so a headless install submits via /v1/submit. */
  cliToken?: string;
  /** Long-lived server-issued credential for unattended access-token recovery. */
  refreshToken?: string;
}

export function apiBase(): string {
  const raw = process.env.WHOBURNEDMORE_API?.trim() || DEFAULT_API_BASE;
  try {
    const url = new URL(raw);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    const trustedTransport = url.protocol === "https:" || (url.protocol === "http:" && loopback);
    if (
      !trustedTransport ||
      url.username ||
      url.password ||
      (url.pathname !== "" && url.pathname !== "/") ||
      url.search ||
      url.hash
    ) {
      throw new Error("untrusted");
    }
    return url.origin;
  } catch {
    throw new Error("WHOBURNEDMORE_API must be a trusted HTTPS or loopback HTTP origin");
  }
}

/**
 * The web app origin (whoburnedmore.com). The local dashboard bakes this into
 * its "Connect your account" form so the file:// page can hand its data off to
 * the website. Overridable for local dev / tests.
 */
export function webBase(): string {
  return process.env.WHOBURNEDMORE_WEB ?? "https://whoburnedmore.com";
}

/**
 * True only if `url` is an http(s) URL whose origin matches the configured web base
 * (https://whoburnedmore.com by default, or WHOBURNEDMORE_WEB for dev). The CLI opens a
 * dashboard/board URL that comes BACK from the server, so a malicious or MITM'd server
 * could otherwise return a `javascript:` / `file:` / custom-scheme / wrong-host URL and
 * make the OS launch an arbitrary handler. Guard the host before ever auto-opening.
 */
export function isTrustedWebUrl(url: string): boolean {
  let u: URL;
  let base: URL;
  try {
    u = new URL(url);
    base = new URL(webBase());
  } catch {
    return false; // not a parseable absolute URL (e.g. "-a foo", "javascript:…")
  }
  return (
    (u.protocol === "https:" || u.protocol === "http:") &&
    u.protocol === base.protocol &&
    u.host === base.host
  );
}

/**
 * True only if `url` is safe to hand to the OS opener (`open`/`xdg-open`/`start`): an
 * http(s) URL or a local `file:` URL. Blocks `javascript:`/`data:`/custom schemes and any
 * leading-`-` string that the opener would treat as a command-line flag. Second layer under
 * `isTrustedWebUrl` — used for the locally-built `file://` dashboard too.
 */
export function isOpenableUrl(url: string): boolean {
  return /^(https?|file):\/\//.test(url);
}

/**
 * The OS command that opens a (pre-validated, see isOpenableUrl) URL in the
 * default browser. Windows deliberately avoids `cmd /c start`: cmd.exe parses
 * `&`, `|`, `^` and `%VAR%` inside the URL, so a hostile server URL like
 * `https://whoburnedmore.com/cli?code=X&calc.exe` would run a command.
 * `rundll32 url.dll,FileProtocolHandler` hands the URL to the default handler
 * with no shell in between.
 */
export function browserOpenCommand(
  os: NodeJS.Platform | string,
  url: string,
): [string, string[]] {
  if (os === "darwin") return ["open", [url]];
  if (os === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", url]];
  return ["xdg-open", [url]];
}

/** Parse a response body as JSON, tolerating empty or non-JSON responses. */
export async function readJson<T>(res: Response): Promise<T> {
  // 204 No Content (and HEAD-like replies) carry no body at all.
  if (!res.body) return {} as T;
  let text: string;
  try {
    text = await readTextResponseCapped(res, MAX_SERVER_RESPONSE_BYTES);
  } catch (err) {
    // The 30s timeout firing mid-body, an oversized error page, or a body that
    // isn't UTF-8: give a plain message rather than a raw "operation was
    // aborted" or decoder error.
    if (err instanceof Error && err.message === "response body too large") {
      throw new Error(`the leaderboard server's response was too large to read (HTTP ${res.status})`);
    }
    throw new Error(
      res.status >= 500
        ? "the leaderboard server is temporarily unavailable — try again in a minute"
        : `couldn't read the leaderboard server's response (HTTP ${res.status}) — try again in a minute`,
    );
  }
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    // The gateway returned HTML/plain text (e.g. a 502/503 during an Azure cold
    // start or deploy). Surface a clear, parseable error instead of a raw
    // "Unexpected token <" crash.
    return {
      error:
        res.status >= 500
          ? "the leaderboard server is temporarily unavailable — try again in a minute"
          : `unexpected response from the server (HTTP ${res.status})`,
    } as T;
  }
}

/** Bound on one request, so a hung server can't hang the CLI. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Waits before the second and third attempt at a submit. */
const SUBMIT_BACKOFF_MS = [2_000, 6_000];
/**
 * All attempts at one submit, waits included. A background run may already have
 * spent about 12 minutes reading, and Windows ends it at 14.
 */
export const SUBMIT_TOTAL_MS = 90_000;

async function send<T>(
  method: "POST" | "DELETE",
  path: string,
  body: unknown,
  token?: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ status: number; body: T; retryAfterMs?: number }> {
  const url = `${apiBase()}${path}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  // A signed-in run presents its CLI bearer token so the server attributes the
  // usage to the account (the authenticated /v1/submit path) instead of trusting
  // a body-supplied key.
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // Bound the request so a slow/black-holing/hostile server can't hang the CLI
      // — or the unattended 15-minute background sync — indefinitely.
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch (err) {
    throw new Error(
      (err as Error | undefined)?.name === "TimeoutError"
        ? "the leaderboard server took too long to answer — try again in a minute"
        : "couldn't reach the leaderboard server — check your connection and try again",
    );
  }
  const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
  return {
    status: res.status,
    body: await readJson<T>(res),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

/** `Retry-After` in milliseconds: either seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

async function post<T>(
  path: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; body: T }> {
  return send<T>("POST", path, body, token);
}

/**
 * Upload the per-request forensic skeleton for a delisted account
 * (`whoburnedmore verify`). Authenticated with the CLI bearer token — the server
 * ties it to the signed-in account, analyzes it, and attaches the result to the
 * account's review. It never relists anyone by itself.
 */
export async function verifyUsage(
  token: string,
  payload: VerifyPayload,
): Promise<VerifyResponse> {
  const { status, body } = await post<
    VerifyResponse | { error: string; details?: string[] }
  >("/v1/verify", payload, token);
  if (status === 401) throw new UnauthorizedError();
  if (status !== 200) {
    const err = body as { error: string; details?: string[] };
    const details = err.details?.length
      ? `\n  - ${err.details.map((d) => serverText(d) ?? "").join("\n  - ")}`
      : "";
    throw new Error(`${serverText(err.error) ?? "verification failed"}${details}`);
  }
  return body as VerifyResponse;
}

/** Thrown by `submit` when the server rejects the CLI token (expired/invalid). */
export class UnauthorizedError extends Error {
  constructor(message = "your sign-in has expired") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

/**
 * Begin the device sign-in flow: ask the server for a one-time user code and the
 * web URL where the signed-in user approves it. The CLI prints the code, opens
 * the URL, then polls `devicePoll` until approval.
 */
export async function deviceStart(): Promise<DeviceCodeResponse> {
  const { status, body } = await post<DeviceCodeResponse | { error?: string }>(
    "/v1/auth/device",
    {},
  );
  if (status !== 200) {
    throw new Error(
      serverText((body as { error?: string }).error) ?? `sign-in failed (HTTP ${status})`,
    );
  }
  return body as DeviceCodeResponse;
}

/** Poll the device-token endpoint once; returns pending/expired/ok(+token). */
export async function devicePoll(
  deviceCode: string,
): Promise<DeviceTokenResponse> {
  const { status, body } = await post<DeviceTokenResponse | { error?: string }>(
    "/v1/auth/device/token",
    { deviceCode },
  );
  if (status === 429) throw new RateLimitedError();
  if (status !== 200) {
    throw new Error(`sign-in failed (HTTP ${status})`);
  }
  return body as DeviceTokenResponse;
}

/** The server asked us to slow down (HTTP 429). */
export class RateLimitedError extends Error {
  constructor() {
    super("rate limited");
    this.name = "RateLimitedError";
  }
}

/**
 * Silently mint a fresh CLI bearer token from a random server-issued refresh
 * credential. Machine identity (`anonKey`) is intentionally never accepted here.
 */
export async function refreshCliToken(
  refreshToken: string,
): Promise<{ token: string; handle: string } | null> {
  try {
    const { status, body } = await post<{
      ok?: boolean;
      token?: string;
      handle?: string;
    }>("/v1/auth/cli/refresh", { refreshToken });
    if (status === 200 && typeof body.token === "string" && body.token) {
      return { token: body.token, handle: body.handle ?? "" };
    }
  } catch {
    // Network trouble — self-heal is best-effort; the caller decides what's next.
  }
  return null;
}

/**
 * Bind this machine's accounting identity to the signed-in account. A successful
 * bind also returns a distinct server-issued refresh credential. A 409 is a
 * definitive identity conflict but intentionally carries no credential.
 */
export async function bindDeviceKey(
  token: string,
  anonKey: string,
): Promise<{ definitive: boolean; refreshToken?: string }> {
  try {
    const { status, body } = await post<{ ok?: boolean; refreshToken?: string }>(
      "/v1/me/devices/bind",
      { anonKey },
      token,
    );
    // 200 bound/already-linked; 409 owned by another account — both definitive.
    if (status === 200) {
      return {
        definitive: true,
        ...(typeof body.refreshToken === "string" && body.refreshToken
          ? { refreshToken: body.refreshToken }
          : {}),
      };
    }
    return { definitive: status === 409 };
  } catch {
    return { definitive: false };
  }
}

/** The server refused a submit for good (a 4xx other than 401/429, or a 5xx/429
 *  that outlasted the retries). `status` lets the caller tell the two apart. */
export class SubmitRejectedError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "SubmitRejectedError";
  }
}

type SubmitReply =
  | SubmitResponse
  | { error: string; details?: string[]; reason?: string | null; appealUrl?: string };

/**
 * Post a submit, retrying what may pass by itself: no answer, 429 and 5xx. The
 * server overwrites rows with the same values, so a submit that did land before
 * the connection dropped can be sent again safely.
 */
async function postSubmit(
  token: string,
  payload: SubmitPayload,
  opts: { totalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<{ status: number; body: SubmitReply }> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + (opts.totalMs ?? SUBMIT_TOTAL_MS);
  for (let attempt = 0; ; attempt++) {
    const timeoutMs = Math.max(1_000, Math.min(REQUEST_TIMEOUT_MS, deadline - now()));
    let reply: Awaited<ReturnType<typeof send<SubmitReply>>> | undefined;
    let failure: unknown;
    try {
      reply = await send<SubmitReply>("POST", "/v1/submit", payload, token, timeoutMs);
      if (reply.status !== 429 && reply.status < 500) return reply;
    } catch (err) {
      failure = err;
    }
    const backoff = SUBMIT_BACKOFF_MS[attempt];
    const wait = Math.max(backoff ?? 0, reply?.retryAfterMs ?? 0);
    // Out of attempts, or told to wait longer than this run can: the next
    // scheduled sync carries the same totals.
    if (backoff === undefined || now() + wait + 1_000 > deadline) {
      if (reply) return reply;
      throw failure;
    }
    await sleep(wait);
  }
}

/**
 * Submit usage as a SIGNED-IN user: the token authenticates the account, so no
 * key rides in the body and a fabricated POST can't target someone else. Throws
 * `UnauthorizedError` on a 401 so the caller can clear the token and re-sign-in.
 */
export async function submit(
  token: string,
  payload: SubmitPayload,
  opts: { totalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<SubmitResponse> {
  const { status, body } = await postSubmit(token, capPayloadBytes(payload), opts);
  if (status === 401) throw new UnauthorizedError();
  if (status !== 200) {
    const err = body as {
      error: string;
      details?: string[];
      reason?: string | null;
      appealUrl?: string;
    };
    // A hard block (403) is a dead-end unless we tell the user WHY and WHERE to
    // contest it. Relay the operator's reason and the appeal link the server
    // returned, instead of a bare "account blocked".
    if (status === 403 && err.error === "account blocked") {
      const reason = err.reason ? `\n  Reason: ${serverText(err.reason)}` : "";
      const appeal = err.appealUrl
        ? `\n  If you think this is a mistake, appeal at: ${serverText(err.appealUrl)}`
        : "";
      throw new SubmitRejectedError(`Your account is blocked.${reason}${appeal}`, status);
    }
    const details = err.details?.length
      ? `\n  - ${err.details.map((d) => serverText(d) ?? "").join("\n  - ")}`
      : "";
    throw new SubmitRejectedError(
      `${serverText(err.error) ?? `submit failed (HTTP ${status})`}${details}`,
      status,
    );
  }
  return body as SubmitResponse;
}

/**
 * Show or hide the signed-in account on the public leaderboard
 * (`npx whoburnedmore private` / `public`). Same semantics as the web toggle:
 * opting out is sticky, and opting back IN only lists an eligible account —
 * `eligible:false` means a social handle is still missing, and the CLI explains
 * that instead of claiming success.
 */
export async function setVisibility(
  token: string,
  listed: boolean,
): Promise<{ listed: boolean; eligible: boolean }> {
  const { status, body } = await post<{
    ok?: boolean;
    listed?: boolean;
    eligible?: boolean;
    error?: string;
  }>("/v1/cli/visibility", { listed }, token);
  if (status === 401) throw new UnauthorizedError();
  if (status !== 200) {
    throw new Error(serverText(body.error) ?? `failed (HTTP ${status})`);
  }
  return { listed: body.listed === true, eligible: body.eligible === true };
}

/**
 * Permanently delete the signed-in account's usage data from the leaderboard
 * (`npx whoburnedmore remove`). The account itself survives — deleting it stays
 * on the web dashboard behind a web session, so a machine token can never
 * destroy the account.
 */
export async function removeUsage(token: string): Promise<{ deletedDays: number }> {
  const { status, body } = await send<{
    ok?: boolean;
    deletedDays?: number;
    error?: string;
  }>("DELETE", "/v1/cli/usage", undefined, token);
  if (status === 401) throw new UnauthorizedError();
  if (status !== 200) {
    throw new Error(serverText(body.error) ?? `failed (HTTP ${status})`);
  }
  return { deletedDays: body.deletedDays ?? 0 };
}

/** Redeem a one-time install token generated from the signed-in profile page. */
export async function redeemServerInstall(
  token: string,
  anonKey: string,
): Promise<ServerInstallRedeemResponse> {
  const { status, body } = await post<
    ServerInstallRedeemResponse | { error?: string }
  >("/v1/server-install/redeem", { token, anonKey });
  if (status !== 200) {
    throw new Error(
      (body as { error?: string }).error ?? `server install failed (HTTP ${status})`,
    );
  }
  return body as ServerInstallRedeemResponse;
}
