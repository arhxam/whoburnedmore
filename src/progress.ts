import pc from "picocolors";
import type { ProgressFn } from "./collect.js";

const BAR_CELLS = 24;
/** Below this many cells a narration line is only a stub, so leave it out. */
const MIN_NARRATION_CELLS = 16;

/** Cut `text` to at most `cells` terminal cells, marking the cut with "…". */
export function fitCells(text: string, cells: number): string {
  // Everything we print here is one cell wide except emoji, which take two.
  const width = (ch: string) => ((ch.codePointAt(0) ?? 0) > 0xffff ? 2 : 1);
  const chars = [...text];
  if (chars.reduce((sum, ch) => sum + width(ch), 0) <= cells) return text;
  let used = 1; // the ellipsis
  let out = "";
  for (const ch of chars) {
    used += width(ch);
    if (used > cells) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

/**
 * One frame of the loading bar, never wider than the terminal. A line that wraps
 * can't be redrawn in place: "\r" only returns to the start of its LAST row, so
 * on a phone or a narrow pane every frame used to leave another copy behind.
 * `columns` is read per frame because a phone changes width when it rotates; a
 * pseudo-terminal with no size reports 0, which means unknown.
 */
export function progressLine(fraction: number, narration: string, columns?: number): string {
  // Stay one cell short: writing the last cell makes some terminals wrap.
  const room = (columns || 80) - 1;
  const shown = Math.max(0, Math.min(1, fraction));
  const cells = Math.max(1, Math.min(BAR_CELLS, room - 7)); // indent + " 100%"
  const filled = Math.round(shown * cells);
  const bar = pc.yellow("█".repeat(filled)) + pc.dim("░".repeat(cells - filled));
  const pct = String(Math.round(shown * 100)).padStart(3);
  const left = room - cells - 9; // indent + " 100%" + two spaces
  const text = left >= MIN_NARRATION_CELLS ? `  ${pc.dim(fitCells(narration, left))}` : "";
  return `  ${bar} ${pct}%${text}`;
}

/**
 * Reassuring, slightly playful narration shown beside the loading bar so the
 * wait feels like something is happening *for* you. Every line frames this as
 * *counting* — tokens, cache, cost — and is deliberately kept clear of any
 * "snooping" language: we never claim to read your conversations, and one line
 * states the privacy promise plainly (tokens & totals only, never prompts or
 * code). The bar cycles through these; the last one lands as we wrap up.
 */
const LOADING_VIBES = [
  "counting up your token usage, right here on your machine…",
  "tallying tokens across every coding agent you use…",
  "adding up cache reads, writes & all the burn…",
  "tokens & totals only — never your prompts or code…",
  "summing up your usage, model by model…",
  "working out what all that burn cost you 🔥",
  "crunching your daily token totals…",
  "almost there — adding it all up…",
];

/**
 * A determinate loading bar shown while we read local usage. It paints instantly
 * at 0% and eases smoothly toward each stage's target as `onProgress` fires, so
 * it never looks frozen. Alongside it we narrate what's happening (see
 * LOADING_VIBES), rotating the line every ~1.1s to keep the wait lively. On a
 * non-TTY it logs a few coarse percentage milestones instead. Never prompts.
 */
export function startProgress(): { onProgress: ProgressFn; stop: () => void } {
  if (!process.stdout.isTTY) {
    // No cursor control off a TTY (piped, CI, some npx wrappers), so an animated
    // bar would smear into many lines. Print exactly ONE quiet line the first
    // time progress ticks and nothing more — a single loading indicator, no
    // percentage spam cluttering the terminal.
    let announced = false;
    return {
      onProgress: () => {
        if (announced) return;
        announced = true;
        console.log(pc.dim("  Counting your token usage…"));
      },
      stop: () => {},
    };
  }
  let target = 0; // 0..1 fraction we're easing toward
  let shown = 0; // 0..1 currently rendered fraction
  let ticks = 0; // render ticks, for rotating the narration line
  process.stdout.write("\x1b[?25l"); // hide cursor
  const vibe = () => {
    // Rotate every ~1.1s (≈18 ticks @ 60ms); pin to the final "almost there"
    // line once the bar is nearly full so the close-out reads naturally.
    if (shown >= 0.9) return LOADING_VIBES[LOADING_VIBES.length - 1];
    const i = Math.floor(ticks / 18) % (LOADING_VIBES.length - 1);
    return LOADING_VIBES[i];
  };
  const render = () => {
    ticks++;
    shown += (target - shown) * 0.3;
    if (target - shown < 0.004) shown = target;
    process.stdout.write(`\r${progressLine(shown, vibe(), process.stdout.columns)}\x1b[K`);
  };
  render();
  const timer = setInterval(render, 60);
  const stop = () => {
    clearInterval(timer);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.stdout.write("\r\x1b[2K\x1b[?25h"); // clear the line + restore cursor
  };
  // Ctrl-C mid-count would otherwise end the process with the cursor still
  // hidden, and the user's shell would stay that way. Clean up, then let the
  // signal do what it normally does.
  const onSignal = (signal: NodeJS.Signals) => {
    stop();
    process.kill(process.pid, signal);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return {
    // Stage labels are no longer surfaced (the narration is friendlier); we only
    // consume the done/total fraction to drive the bar.
    onProgress: (done, total) => {
      target = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
    },
    stop,
  };
}
