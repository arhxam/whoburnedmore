import { afterEach, describe, expect, it, vi } from "vitest";
import { fitCells, progressLine, startProgress } from "../src/progress.js";

const plain = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
/** Terminal cells used: emoji take two. */
const cells = (s: string) =>
  [...plain(s)].reduce((n, ch) => n + ((ch.codePointAt(0) ?? 0) > 0xffff ? 2 : 1), 0);
const NARRATION = "working out what all that burn cost you, model by model 🔥";

describe("progressLine", () => {
  it("never reaches the last column, so a narrow terminal can redraw it in place", () => {
    for (let columns = 10; columns <= 120; columns++) {
      for (const fraction of [0, 0.5, 1]) {
        expect(cells(progressLine(fraction, NARRATION, columns))).toBeLessThan(columns);
      }
    }
  });

  it("keeps the full bar and percentage on a 40-column phone terminal", () => {
    expect(plain(progressLine(1, NARRATION, 40))).toBe(`  ${"█".repeat(24)} 100%`);
  });

  it("shows the whole narration when there is room, or when the size is unknown", () => {
    expect(plain(progressLine(0.5, NARRATION, 120))).toContain(NARRATION);
    // A pseudo-terminal with no size set reports 0 columns.
    expect(plain(progressLine(0.5, "adding it all up…", 0))).toContain("adding it all up…");
  });

  it("clamps an out-of-range fraction", () => {
    expect(plain(progressLine(1.02, "", 80))).toContain("100%");
    expect(plain(progressLine(-1, "", 80))).toContain("  0%");
  });
});

describe("fitCells", () => {
  it("counts an emoji as two cells and marks the cut", () => {
    expect(fitCells("ab🔥", 4)).toBe("ab🔥");
    expect(fitCells("ab🔥", 3)).toBe("ab…");
    expect(fitCells("counting up", 9)).toBe("counting…");
  });
});

describe("startProgress on a terminal", () => {
  const isTTY = process.stdout.isTTY;
  afterEach(() => {
    process.stdout.isTTY = isTTY;
    vi.restoreAllMocks();
  });

  it("restores the cursor when interrupted, then lets the signal end the process", () => {
    process.stdout.isTTY = true;
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const before = process.listenerCount("SIGINT");

    startProgress();
    expect(out).toContain("\u001b[?25l");
    process.emit("SIGINT", "SIGINT");

    expect(out.endsWith("\u001b[?25h")).toBe(true);
    expect(kill).toHaveBeenCalledWith(process.pid, "SIGINT");
    // Our handler is gone, so the re-sent signal gets its default action.
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});
