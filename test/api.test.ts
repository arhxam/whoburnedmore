import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readJson,
  apiBase,
  bindDeviceKey,
  isOpenableUrl,
  isTrustedWebUrl,
  parseRetryAfter,
  redeemServerInstall,
  refreshCliToken,
  removeUsage,
  setVisibility,
  submit,
  UnauthorizedError,
} from "../src/api.js";

describe("apiBase — credentials only reach a trusted transport", () => {
  const original = process.env.WHOBURNEDMORE_API;
  afterEach(() => {
    if (original === undefined) delete process.env.WHOBURNEDMORE_API;
    else process.env.WHOBURNEDMORE_API = original;
  });

  it("accepts HTTPS and explicit loopback HTTP development origins", () => {
    process.env.WHOBURNEDMORE_API = "https://api.example.com";
    expect(apiBase()).toBe("https://api.example.com");
    process.env.WHOBURNEDMORE_API = "http://127.0.0.1:3001";
    expect(apiBase()).toBe("http://127.0.0.1:3001");
  });

  it("rejects plaintext remote, credential-bearing, and path-bearing overrides", () => {
    for (const value of [
      "http://api.example.com",
      "https://user:pass@api.example.com",
      "https://api.example.com/prefix",
      "file:///tmp/socket",
    ]) {
      process.env.WHOBURNEDMORE_API = value;
      expect(() => apiBase(), value).toThrow(/trusted HTTPS or loopback/);
    }
  });
});

describe("isTrustedWebUrl — never auto-open a hostile server URL", () => {
  it("accepts only an https URL on our own web host", () => {
    expect(isTrustedWebUrl("https://whoburnedmore.com/d/abc-def")).toBe(true);
    expect(isTrustedWebUrl("https://whoburnedmore.com/boards/xyz")).toBe(true);
  });
  it("rejects wrong host, wrong scheme, and dangerous schemes", () => {
    for (const bad of [
      "https://evil.com/d/abc", // wrong host
      "https://whoburnedmore.com.evil.com/d/abc", // look-alike host
      "http://whoburnedmore.com/d/abc", // downgraded scheme (base is https)
      "javascript:alert(document.cookie)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "calculator://x",
      "-a /System/Applications/Calculator.app", // arg-injection into `open`
      "--background https://evil.com",
      "",
      "not a url",
    ]) {
      expect(isTrustedWebUrl(bad), bad).toBe(false);
    }
  });
});

describe("isOpenableUrl — what may reach the OS opener", () => {
  it("allows http(s) and local file URLs only", () => {
    expect(isOpenableUrl("https://whoburnedmore.com/d/x")).toBe(true);
    expect(isOpenableUrl("http://localhost:3001/d/x")).toBe(true);
    expect(isOpenableUrl("file:///home/u/.config/whoburnedmore/dashboard.html")).toBe(true);
  });
  it("blocks dangerous schemes and flag-injection", () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,x",
      "vbscript:msgbox(1)",
      "customapp://run",
      "-a Calculator",
      "--args evil",
      "ssh://host",
    ]) {
      expect(isOpenableUrl(bad), bad).toBe(false);
    }
  });
});

describe("signed-in visibility (`private`/`public`)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("POSTs the listed flag with the bearer token to /v1/cli/visibility", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, listed: false, eligible: true }), {
          status: 200,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await setVisibility("cli-jwt", false);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toMatch(/\/v1\/cli\/visibility$/);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer cli-jwt",
    );
    expect(JSON.parse(init.body as string)).toEqual({ listed: false });
    expect(res).toEqual({ listed: false, eligible: true });
  });

  it("reports an ineligible (no-social) account instead of claiming success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: true, listed: false, eligible: false }),
            { status: 200 },
          ),
      ),
    );
    expect(await setVisibility("cli-jwt", true)).toEqual({
      listed: false,
      eligible: false,
    });
  });

  it("throws UnauthorizedError on a 401 so the caller can re-sign-in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "invalid CLI token" }), {
            status: 401,
          }),
      ),
    );
    await expect(setVisibility("dead-jwt", true)).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
  });

  it("throws with the server error on other non-200s", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "nope" }), { status: 400 }),
      ),
    );
    await expect(setVisibility("cli-jwt", true)).rejects.toThrow("nope");
  });
});

describe("signed-in usage removal (`remove`)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("DELETEs /v1/cli/usage with the bearer token and returns the deleted count", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, deletedDays: 42 }), {
          status: 200,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await removeUsage("cli-jwt");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toMatch(/\/v1\/cli\/usage$/);
    expect(init.method).toBe("DELETE");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer cli-jwt",
    );
    expect(res).toEqual({ deletedDays: 42 });
  });

  it("throws UnauthorizedError on a 401 and the server error otherwise", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "invalid CLI token" }), {
            status: 401,
          }),
      ),
    );
    await expect(removeUsage("dead-jwt")).rejects.toBeInstanceOf(UnauthorizedError);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "nope" }), { status: 400 }),
      ),
    );
    await expect(removeUsage("cli-jwt")).rejects.toThrow("nope");
  });
});

describe("silent CLI token refresh", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("POSTs only the server-issued refresh credential and returns the fresh token + handle", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ ok: true, token: "fresh-jwt", handle: "alice" }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const refreshToken = "a".repeat(64);
    const result = await refreshCliToken(refreshToken);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toMatch(/\/v1\/auth\/cli\/refresh$/);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ refreshToken });
    expect(result).toEqual({ token: "fresh-jwt", handle: "alice" });
  });

  it("returns null (never throws) on an unbound key, a blocked account, or network trouble", async () => {
    for (const status of [404, 403, 400]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ error: "nope" }), { status }),
        ),
      );
      expect(await refreshCliToken("k".repeat(32))).toBeNull();
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect(await refreshCliToken("k".repeat(32))).toBeNull();
  });

  it("returns null on a 200 that carries no token (defensive)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    );
    expect(await refreshCliToken("k".repeat(32))).toBeNull();
  });
});

describe("device identity bind", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("POSTs the identity with the bearer and returns a separate refresh secret", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, alreadyLinked: false, refreshToken: "r".repeat(64) }), {
          status: 200,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await bindDeviceKey("jwt-token", "k".repeat(32))).toEqual({
      definitive: true,
      refreshToken: "r".repeat(64),
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toMatch(/\/v1\/me\/devices\/bind$/);
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer jwt-token",
    );
    expect(JSON.parse(init.body as string)).toEqual({ anonKey: "k".repeat(32) });

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "owned elsewhere" }), {
            status: 409,
          }),
      ),
    );
    expect(await bindDeviceKey("jwt-token", "k".repeat(32))).toEqual({ definitive: true });
  });

  it("returns false on transient failures so a later submit retries", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("bad gateway", { status: 502 })),
    );
    expect(await bindDeviceKey("jwt-token", "k".repeat(32))).toEqual({ definitive: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect(await bindDeviceKey("jwt-token", "k".repeat(32))).toEqual({ definitive: false });
  });
});

describe("server install redeem", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("POSTs the one-time install token with this machine's anon key", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            handle: "alice",
            profileUrl: "https://whoburnedmore.com/u/alice",
            mergedDays: 0,
            alreadyLinked: false,
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await redeemServerInstall("tok.secret", "k".repeat(32));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toMatch(/\/v1\/server-install\/redeem$/);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      token: "tok.secret",
      anonKey: "k".repeat(32),
    });
    expect(result.handle).toBe("alice");
  });

  it("throws the server error on rejected links", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "already linked" }), { status: 409 }),
      ),
    );
    await expect(
      redeemServerInstall("tok.secret", "k".repeat(32)),
    ).rejects.toThrow("already linked");
  });
});

describe("network resilience", () => {
  afterEach(() => vi.unstubAllGlobals());

  const payload = { cliVersion: "0.3.0", entries: [] };
  const noWait = { sleep: async () => {} };

  it("does not crash on a non-JSON 502 (Azure cold start / gateway)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("<html>502 Bad Gateway</html>", { status: 502 }),
      ),
    );
    // Must throw a clean message, not a raw JSON 'Unexpected token <' parse error.
    await expect(submit("cli-jwt", payload, noWait)).rejects.toThrow(
      /temporarily unavailable/,
    );
  });

  it("throws a friendly message when the network is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    await expect(submit("cli-jwt", payload, noWait)).rejects.toThrow(
      /couldn't reach the leaderboard server/,
    );
  });

  it("rejects an oversized server response before buffering it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("{}", {
            status: 200,
            headers: { "content-length": String(3 * 1024 * 1024) },
          }),
      ),
    );
    await expect(submit("cli-jwt", payload, noWait)).rejects.toThrow(/too large/);
  });

  const reply = (status: number, body: unknown = { ok: true }, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers });
  const answers = (...list: Array<Response | Error>) => {
    const fetchMock = vi.fn(async (..._args: unknown[]) => {
      const next = list.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("retries a submit that got no answer, a 5xx or a 429, honouring Retry-After", async () => {
    const fetchMock = answers(new TypeError("fetch failed"), reply(429, { error: "slow down" }, { "retry-after": "20" }), reply(200, { ok: true, upserted: 1 }));
    const sleep = vi.fn(async (_ms: number) => {});
    await expect(submit("cli-jwt", payload, { sleep })).resolves.toMatchObject({ upserted: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2_000, 20_000]);
  });

  it("does not wait for a Retry-After longer than the run allows", async () => {
    const fetchMock = answers(reply(429, { error: "slow down" }, { "retry-after": "3600" }));
    const sleep = vi.fn(async () => {});
    await expect(submit("cli-jwt", payload, { sleep })).rejects.toMatchObject({ status: 429, message: "slow down" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("stops at the total time budget when every attempt hangs", async () => {
    let clock = 0;
    const timeouts: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (timeouts.push(ms), real(ms)));
    vi.stubGlobal("fetch", vi.fn(async () => {
      clock += timeouts.at(-1)!;
      throw new DOMException("timed out", "TimeoutError");
    }));
    try {
      await expect(submit("cli-jwt", payload, {
        now: () => clock, sleep: async (ms) => { clock += ms; }, totalMs: 60_000,
      })).rejects.toThrow(/took too long to answer/);
    } finally {
      spy.mockRestore();
    }
    expect(timeouts).toEqual([30_000, 28_000]);
    expect(clock).toBeLessThanOrEqual(60_000);
  });

  it("never retries a request the server refused", async () => {
    for (const status of [400, 403, 413]) {
      const fetchMock = answers(reply(status, { error: "no" }));
      await expect(submit("cli-jwt", payload, noWait)).rejects.toMatchObject({ status });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    const fetchMock = answers(reply(401, { error: "expired" }));
    await expect(submit("cli-jwt", payload, noWait)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads Retry-After as seconds or a date", () => {
    expect(parseRetryAfter("7")).toBe(7_000);
    expect(parseRetryAfter("Thu, 24 Dec 2026 10:00:10 GMT", Date.parse("2026-12-24T10:00:00Z"))).toBe(10_000);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe("readJson — response bodies the CLI can't use", () => {
  it("treats a 204 with no body as an empty object", async () => {
    await expect(readJson(new Response(null, { status: 204 }))).resolves.toEqual({});
  });

  it("turns a non-UTF-8 5xx page into a plain message, not a decoder error", async () => {
    const res = new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 502 });
    await expect(readJson(res)).rejects.toThrow(/temporarily unavailable/);
  });

  it("turns a body that fails mid-read into a plain message", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":'));
        controller.error(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      },
    });
    await expect(readJson(new Response(body, { status: 200 }))).rejects.toThrow(/couldn't read the leaderboard server's response/);
  });
});
