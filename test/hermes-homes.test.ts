import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hermesHomes, mergeHermesReads } from "../src/collect.js";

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

  it("keeps the profile HERMES_HOME names when profiles/ cannot be listed", () => {
    const home = mkdtempSync(join(tmpdir(), "wbm-hermes-unlisted-"));
    const named = join(home, "srv", "profiles", "bot");
    expect(hermesHomes({ HERMES_HOME: named }, "/nowhere")).toEqual([join(home, "srv"), named]);
  });

  it("falls back to just the home when there are no profiles", () => {
    const home = mkdtempSync(join(tmpdir(), "wbm-hermes-none-"));
    expect(hermesHomes({}, home)).toEqual([join(home, ".hermes")]);
    expect(hermesHomes({ HERMES_HOME: "  " }, home)).toEqual([join(home, ".hermes")]);
  });
});

describe("mergeHermesReads", () => {
  const NOW = Date.parse("2026-12-05T12:00:00Z");
  const day = (model: string, inputTokens: number) => ({
    daily: [{ date: "2026-12-04", totalCost: 1, modelBreakdowns: [{ modelName: model, inputTokens, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, cost: 1 }] }],
  });
  const sessions = (...ids: string[]) => ({ sessions: ids.map((sessionId) => ({ sessionId })) });

  it("adds up distinct profiles", () => {
    const out = mergeHermesReads(
      [
        { daily: day("gpt-5.5", 100), sessions: sessions("a", "b") },
        { daily: day("gpt-5.5", 50), sessions: sessions("c") },
      ],
      NOW,
    );
    expect(out!.map((e) => [e.model, e.inputTokens])).toEqual([["gpt-5.5", 100], ["gpt-5.5", 50]]);
  });

  it("skips a profile whose state.db is a copy of one already read", () => {
    const out = mergeHermesReads(
      [
        { daily: day("gpt-5.5", 100), sessions: sessions("a", "b") },
        // --clone-all copy: the root's sessions plus one new one.
        { daily: day("gpt-5.5", 130), sessions: sessions("a", "b", "z") },
        { daily: day("gpt-5.4", 7), sessions: sessions("c") },
      ],
      NOW,
    );
    expect(out!.map((e) => [e.model, e.inputTokens])).toEqual([["gpt-5.5", 100], ["gpt-5.4", 7]]);
  });

  it("still counts a profile whose session-id read failed (no dedupe possible)", () => {
    const out = mergeHermesReads(
      [
        { daily: day("gpt-5.5", 100), sessions: sessions("a") },
        { daily: day("gpt-5.4", 9), sessions: null },
      ],
      NOW,
    );
    expect(out!.map((e) => [e.model, e.inputTokens])).toEqual([["gpt-5.5", 100], ["gpt-5.4", 9]]);
  });

  it("drops Hermes for the sync when any profile's daily read failed", () => {
    expect(mergeHermesReads([{ daily: day("gpt-5.5", 100), sessions: sessions("a") }, null], NOW)).toBeNull();
  });
});
