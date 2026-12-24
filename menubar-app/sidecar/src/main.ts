/**
 * burnbar-sidecar — the Mac app's headless engine (bun single-file executable).
 *
 * Commands:
 *   watch      long-running: NDJSON event stream, FSEvents-driven (see watch.ts).
 *              This is what the app runs.
 *   snapshot   one-shot: full collect, print Summary JSON
 *   limits     one-shot: print Limits JSON (Codex from local logs, Cursor from
 *              its dashboard API)
 *   sync       one-shot: collect + submit to whoburnedmore via the CLI's stored
 *              sign-in. `--dry-run` prints row counts instead of submitting.
 *   version    print version
 *
 * Env: BURNBAR_CCUSAGE and BURNBAR_TOKSCALE (paths to the bundled binaries),
 *      BURNBAR_CACHE_DIR, the BURNBAR_*_MS intervals in watch-policy.ts, plus the
 *      standard reader envs (CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_CONFIG_HOME).
 */
import app from "../../package.json" with { type: "json" };
import { readCodexLimits } from "./codex-limits.js";
import { burnbarCacheDir, mergeTiers, terminateCollectorProcesses } from "./collector.js";
import { fetchCursorLimits } from "./cursor-limits.js";
import { summarize } from "./summarize.js";
import { collectForSync, runSync } from "./sync.js";
import { UtcUsage } from "./utc-usage.js";
import { runWatch } from "./watch.js";

async function snapshot(): Promise<void> {
  const { native, slow } = await collectForSync();
  const summary = summarize(
    mergeTiers(native, slow),
    native.partial,
    new Date(),
    new UtcUsage(burnbarCacheDir()),
  );
  console.log(JSON.stringify(summary, null, 2));
}

async function limits(): Promise<void> {
  const cursor = await fetchCursorLimits();
  console.log(JSON.stringify({ codex: readCodexLimits(), cursor }, null, 2));
}

const cmd = process.argv[2] ?? "snapshot";
// One-shot commands own their parser children just as watch mode does; otherwise
// those children continue consuming CPU after their parent is gone.
if (cmd !== "watch") {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      terminateCollectorProcesses();
      process.exit(signal === "SIGTERM" ? 143 : 130);
    });
  }
}
process.once("exit", terminateCollectorProcesses);
switch (cmd) {
  case "snapshot":
    await snapshot();
    break;
  case "limits":
    await limits();
    break;
  case "sync":
    await runSync({ dryRun: process.argv.includes("--dry-run") });
    break;
  case "watch":
    await runWatch();
    break;
  case "version":
  case "--version":
    console.log(app.version);
    break;
  default:
    console.error(`unknown command: ${cmd} (expected snapshot|limits|sync|watch|version)`);
    process.exit(2);
}
