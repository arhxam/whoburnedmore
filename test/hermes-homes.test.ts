import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hermesHomes } from "../src/collect.js";

function fixture(): string {
  const home = mkdtempSync(join(tmpdir(), "wbm-hermes-"));
  const root = join(home, ".hermes");
  for (const name of ["coder", "telegram-bot", "empty", ".deleted"]) {
    mkdirSync(join(root, "profiles", name), { recursive: true });
    if (name !== "empty") writeFileSync(join(root, "profiles", name, "state.db"), "");
  }
  writeFileSync(join(root, "state.db"), "");
  return home;
}

describe("hermesHomes", () => {
  it("reads the default home plus every named profile that has a state.db", () => {
    const home = fixture();
    const root = join(home, ".hermes");
    expect(hermesHomes({}, home)).toEqual([
      root,
      join(root, "profiles", "coder"),
      join(root, "profiles", "telegram-bot"),
    ]);
  });

  it("widens a HERMES_HOME that points at one profile to its whole root", () => {
    const home = fixture();
    const root = join(home, ".hermes");
    const env = { HERMES_HOME: join(root, "profiles", "coder") };
    expect(hermesHomes(env, "/nowhere")).toEqual(hermesHomes({ HERMES_HOME: root }, "/nowhere"));
    expect(hermesHomes(env, "/nowhere")).toHaveLength(3);
  });

  it("falls back to just the home when there are no profiles", () => {
    const home = mkdtempSync(join(tmpdir(), "wbm-hermes-none-"));
    expect(hermesHomes({}, home)).toEqual([join(home, ".hermes")]);
    expect(hermesHomes({ HERMES_HOME: "  " }, home)).toEqual([join(home, ".hermes")]);
  });
});
