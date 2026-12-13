import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { autoclawHome, SOURCES } from "../src/collect.js";

function home(withAutoclaw: boolean): string {
  const h = mkdtempSync(join(tmpdir(), "wbm-autoclaw-"));
  if (withAutoclaw) mkdirSync(join(h, ".openclaw-autoclaw", "agents", "main", "sessions"), { recursive: true });
  return h;
}

describe("autoclawHome", () => {
  it("reads AutoClaw's own OpenClaw home when it exists", () => {
    const h = home(true);
    expect(autoclawHome({}, h)).toBe(join(h, ".openclaw-autoclaw"));
  });

  it("does nothing without an AutoClaw install", () => {
    expect(autoclawHome({}, home(false))).toBeNull();
  });

  it("skips the pass when OPENCLAW_DIR already covers it, so the openclaw pass can't double count", () => {
    const h = home(true);
    const dir = join(h, ".openclaw-autoclaw");
    expect(autoclawHome({ OPENCLAW_DIR: dir }, h)).toBeNull();
    expect(autoclawHome({ OPENCLAW_DIR: `${join(h, ".openclaw")}, ${dir}` }, h)).toBeNull();
    const link = join(h, "claw-link");
    symlinkSync(dir, link);
    expect(autoclawHome({ OPENCLAW_DIR: link }, h)).toBeNull();
  });

  it("skips a shared default OpenClaw home unless an explicit directory replaces it", () => {
    const h = home(true);
    const dir = join(h, ".openclaw-autoclaw");
    symlinkSync(dir, join(h, ".openclaw"), "junction");
    expect(autoclawHome({}, h)).toBeNull();
    expect(autoclawHome({ OPENCLAW_DIR: " , " }, h)).toBeNull();
    expect(autoclawHome({ OPENCLAW_DIR: "~/other" }, h)).toBe(dir);
  });

  it("recognizes home-relative entries in ccusage's directory list", () => {
    const h = home(true);
    expect(autoclawHome({ OPENCLAW_DIR: "~/other, ~/.openclaw-autoclaw" }, h)).toBeNull();
  });

  it("still runs when OPENCLAW_DIR points elsewhere", () => {
    const h = home(true);
    expect(autoclawHome({ OPENCLAW_DIR: join(h, ".openclaw") }, h)).toBe(join(h, ".openclaw-autoclaw"));
  });
});

describe("ccusage sources", () => {
  it("reads DeepSeek Harness and AutoClaw", () => {
    expect(SOURCES).toContain("dsh");
    expect(SOURCES).toContain("autoclaw");
  });
});
