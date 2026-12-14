import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openBrowser } from "../src/browser.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

const url = "https://whoburnedmore.com/cli?code=TEST-CODE";
const linux = { platform: "linux", isTTY: true, env: { DISPLAY: ":0" } } as const;

beforeEach(() => {
  spawn.mockReset();
  spawn.mockReturnValue({ pid: 123, on: vi.fn(), unref: vi.fn() });
});

describe("browser launch", () => {
  it.each([
    ["Linux without a display", { ...linux, env: {} }],
    ["headless VM with BROWSER set", { ...linux, env: { BROWSER: "chrome" } }],
    ["SSH with X forwarding", { ...linux, env: { SSH_CONNECTION: "remote", DISPLAY: "localhost:10.0" } }],
    ["SSH on a Mac", { platform: "darwin", isTTY: true, env: { SSH_CLIENT: "remote" } }],
    ["SSH on Windows", { platform: "win32", isTTY: true, env: { SSH_TTY: "tty" } }],
    ["CI with a display", { ...linux, env: { CI: "true", DISPLAY: ":99" } }],
    ["browser disabled", { ...linux, env: { BROWSER: "none", DISPLAY: ":0" } }],
    ["redirected output", { ...linux, isTTY: false }],
  ] as const)("never spawns an opener for %s", (_, session) => {
    expect(openBrowser(url, session)).toBe(false);
    expect(openBrowser("file:///home/user/dashboard.html", session)).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["linux", { DISPLAY: ":0", SSH_AUTH_SOCK: "/tmp/agent" }, "xdg-open"],
    ["linux", { WAYLAND_DISPLAY: "wayland-0", CI: "false" }, "xdg-open"],
    ["darwin", {}, "open"],
    ["win32", {}, "rundll32"],
  ] as const)("launches the desktop opener on %s with %j", (platform, env, cmd) => {
    expect(openBrowser(url, { platform, env, isTTY: true })).toBe(true);
    expect(spawn).toHaveBeenCalledWith(cmd, expect.arrayContaining([url]), {
      detached: true,
      stdio: "ignore",
    });
    expect(spawn.mock.results[0].value.unref).toHaveBeenCalledOnce();
  });

  it("still rejects unsafe URLs on a desktop", () => {
    expect(openBrowser("javascript:alert(1)", linux)).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("tolerates a missing opener even if a display is advertised", () => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    spawn.mockReturnValue(child);
    expect(openBrowser(url, linux)).toBe(false);
    expect(() => child.emit("error", new Error("spawn xdg-open ENOENT"))).not.toThrow();
  });

  it("tolerates a synchronous spawn failure", () => {
    spawn.mockImplementation(() => { throw new Error("EACCES"); });
    expect(openBrowser(url, linux)).toBe(false);
  });
});
