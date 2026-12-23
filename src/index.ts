#!/usr/bin/env node
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import pc from "picocolors";
import type { SubmitPayload, SubmitResponse } from "./shared.js";
import {
  applyScope,
  argumentProblem,
  confirmAnswer,
  hasUnsafeInstallTokenArg,
  parseBoard,
  parseOrg,
  parsePass,
  resolveCommand,
} from "./args.js";
import {
  bindDeviceKey,
  deviceStart,
  devicePoll,
  refreshCliToken,
  removeUsage,
  setVisibility,
  submit as submitSignedInUsage,
  apiBase,
  webBase,
  isTrustedWebUrl,
  RateLimitedError,
  redeemServerInstall,
  verifyUsage,
  UnauthorizedError,
} from "./api.js";
import {
  autoSyncInstalled,
  installAutoSync,
  reconcileAutoSync,
  rotateLogIfLarge,
  syncIntervalLabel,
  SYNC_INTERVAL_MINUTES,
  uninstallAutoSync,
} from "./autosync.js";
import { printBanner } from "./banner.js";
import { openBrowser } from "./browser.js";
import { LEGACY_COMMAND, PUBLIC_PRODUCT_NAME } from "./brand.js";
import { daemonLoop } from "./daemon.js";
import { collectAll, type ProgressFn } from "./collect.js";
import { antigravityNoticeLines, detectAntigravity } from "./antigravity.js";
import { collectClaudeRequests } from "./native/claude.js";
import { prepareVerifyUpload } from "./verify-upload.js";
import {
  autoSyncOptedOut,
  clearAuth,
  defaultConfigDir,
  forgetAccount,
  deviceKeyHash,
  ensureAnonKey,
  loadConfig,
  needsDeviceBind,
  recordDeviceBound,
  recordSync,
  saveAuth,
  setAutoSyncOptOut,
} from "./config.js";
import { agentStatusReport } from "./status.js";
import {
  isNewerVersion,
  readLatestVersionCache,
  refreshLatestVersion,
  updateNoticeLines,
} from "./version-check.js";
import { renderDashboardHtml, writeLocalDashboard } from "./local-dashboard.js";
import {
  incompleteClaudeLines,
  incompleteClaudeLogLine,
  scopeWarningLines,
  sanitizeServerText,
  signedInNextStepLines,
  syncSummaryLine,
} from "./output.js";
import { publishLocal } from "./publish.js";

const require = createRequire(import.meta.url);
const VERSION = (require("../package.json") as { version: string }).version;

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
function startProgress(): { onProgress: ProgressFn; stop: () => void } {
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
  const width = 24;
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
    const filled = Math.round(shown * width);
    const bar = pc.yellow("█".repeat(filled)) + pc.dim("░".repeat(width - filled));
    const pct = String(Math.round(shown * 100)).padStart(3);
    process.stdout.write(`\r  ${bar} ${pct}%  ${pc.dim(vibe())}\x1b[K`);
  };
  render();
  const timer = setInterval(render, 60);
  return {
    // Stage labels are no longer surfaced (the narration is friendlier); we only
    // consume the done/total fraction to drive the bar.
    onProgress: (done, total) => {
      target = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
    },
    stop: () => {
      clearInterval(timer);
      process.stdout.write("\r\x1b[2K\x1b[?25h"); // clear the line + restore cursor
    },
  };
}

/**
 * Ask a yes/no question. Pressing Enter takes `defaultYes`, so anything that
 * publishes or deletes must pass `false`: an accidental Enter then does nothing.
 */
async function confirm(question: string, defaultYes = true): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (
    await rl.question(`${question} ${pc.dim(defaultYes ? "[Y/n]" : "[y/N]")} `)
  ).trim();
  rl.close();
  return confirmAnswer(answer, defaultYes);
}

/** Confirmation for irreversible or public actions: Enter means no. */
const confirmDefaultNo = (question: string) => confirm(question, false);

interface Flags {
  dryRun: boolean;
  noSubmit: boolean;
  local: boolean;
  quiet: boolean;
  /** Friends-board code from `--board=<code>`: join it on submit and compare. */
  board?: string;
  /** Organization slug from `--org=<slug>`: join it on submit. */
  org?: string;
  /** Org join password from `--pass=<code>` / `--code=<code>`: gates the org join. */
  orgCode?: string;
}

/** Save the local dashboard, print its location and open it on a desktop. */
function showLocalDashboard(payload: SubmitPayload): void {
  const dir = defaultConfigDir();
  const file = writeLocalDashboard(
    dir,
    renderDashboardHtml(payload.entries, new Date(), { webBaseUrl: webBase() }),
  );
  // Build a proper file URL (pathToFileURL emits file:///C:/… on Windows —
  // string-concatenating `file://${path}` yields an invalid file://C:\… URL
  // that the OS opener chokes on).
  const fileUrl = pathToFileURL(file).href;
  console.log();
  console.log(`  Local dashboard: ${pc.cyan(fileUrl)}`);
  console.log(pc.dim("  Re-run `npx whoburnedmore --local` to refresh it. Nothing left your machine."));
  if (!openBrowser(fileUrl) && process.stdout.isTTY) {
    console.log(pc.dim("  To view this report elsewhere, copy the HTML file to a device with a browser."));
  }
}

/**
 * Print the upgrade nudge when the cached registry answer says this binary is
 * behind. Reads only the local cache — never the network — so it cannot violate
 * any offline guarantee, and it is best-effort: a missing or corrupt cache just
 * means no notice. Only foreground runs print; background ticks stay silent and
 * simply keep the cache fresh for `status` and the next foreground run.
 */
async function printUpgradeNotice(): Promise<void> {
  try {
    const cached = await readLatestVersionCache();
    if (cached && isNewerVersion(VERSION, cached.version)) {
      console.log();
      for (const line of updateNoticeLines(VERSION, cached.version)) {
        console.log(pc.yellow(line));
      }
    }
  } catch {
    // best-effort — never fail a good run over an upgrade hint
  }
}

async function run(flags: Flags): Promise<void> {
  if (!flags.quiet) {
    printBanner();
    console.log(pc.dim(`  ${PUBLIC_PRODUCT_NAME} v${VERSION} · ${flags.local ? "local mode" : apiBase()}`));
    // No prompt — just a one-line heads-up of exactly what's about to happen and
    // how to undo it. The dashboard is claimable/private/removable after the
    // fact, so we don't block the happy path on a confirmation.
    if (!flags.dryRun && !flags.noSubmit && !flags.local) {
      console.log(
        pc.dim("  Counting your token usage and posting your rank — only daily totals leave your machine, never your prompts or code."),
      );
      console.log(
        pc.dim("  (`--local` keeps it fully offline · `private`/`remove` pull it anytime · details: whoburnedmore.com/trust)"),
      );
    }
    console.log();
  }

  const progress = flags.quiet
    ? { onProgress: undefined as ProgressFn | undefined, stop: () => {} }
    : startProgress();
  // Race the read-only registry version check against collection — it answers
  // long before parsing finishes, so it costs the run nothing. Skipped entirely
  // in --local and --dry-run: those runs must not add a network call. The probe
  // only refreshes the cache; the notice prints from cache at the end of the run.
  const versionCheckAbort = new AbortController();
  const latestVersionProbe = flags.local || flags.dryRun
    ? null
    : refreshLatestVersion({ signal: versionCheckAbort.signal }).catch(() => null);
  let collected;
  try {
    collected = await collectAll(progress.onProgress, { offline: flags.local, background: flags.quiet });
  } finally {
    progress.stop();
  }
  // Give a slow registry a brief moment, never the full fetch timeout: the
  // check must not add seconds to a run or a background tick.
  if (latestVersionProbe) {
    await Promise.race([
      latestVersionProbe,
      new Promise<void>((resolve) => setTimeout(resolve, 300).unref()),
    ]);
    // Still pending: cancel it so the open socket can't hold the process open.
    versionCheckAbort.abort();
  }
  const unreadable = collected.unreadableClaudeFiles ?? [];
  if (unreadable.length > 0 && !flags.quiet) {
    console.log(
      pc.yellow(
        `  ⚠ Skipped ${unreadable.length} Claude Code transcript${unreadable.length === 1 ? "" : "s"} this account can't read (permission denied), e.g.`,
      ),
    );
    console.log(pc.dim(`    ${sanitizeServerText(unreadable[0])}`));
    console.log(
      pc.dim("    Their usage isn't counted until you fix the file's owner or permissions (often left by `sudo claude`)."),
    );
  }
  // Claude rows withheld because its transcripts aren't all read yet. Always say
  // so (background runs log it), but keep exit code 0: the other tools' usage is
  // still sent, and a failing exit would mark every scheduled run as broken.
  const { incompleteClaude } = collected;
  const warnIncompleteClaude = () => {
    if (!incompleteClaude) return;
    console.log();
    for (const line of incompleteClaudeLines(incompleteClaude)) console.log(pc.yellow(line));
  };
  if (incompleteClaude && flags.quiet) console.log(incompleteClaudeLogLine(incompleteClaude));
  else if (!flags.dryRun) warnIncompleteClaude();
  const {
    entries,
    codexReplayTombstoneDates,
    codexReplayPriorScopes,
    blocks,
    tools,
    skills,
    agent,
    attributionComplete,
  } = collected;
  if (entries.length === 0 && incompleteClaude) {
    if (flags.dryRun) warnIncompleteClaude();
    return; // not "no usage found": it was found, but isn't readable in full yet
  }
  if (entries.length === 0) {
    console.log();
    console.log("  Nothing to burn yet — no local usage found from any coding agent.");
    console.log(pc.dim("  Use Claude Code, Codex, Gemini CLI (or friends) and come back."));
    // Don't leave an Antigravity-only user thinking their agent went unseen — say
    // plainly why it can't be counted (encrypted, flat-rate, no local token log).
    if (detectAntigravity()) {
      console.log();
      for (const line of antigravityNoticeLines()) console.log(pc.dim(line));
    }
    return;
  }

  const payload: SubmitPayload = { cliVersion: VERSION, entries };
  if (codexReplayTombstoneDates.length > 0)
    payload.codexReplayTombstoneDates = codexReplayTombstoneDates;
  if (codexReplayPriorScopes.length > 0)
    payload.codexReplayPriorScopes = codexReplayPriorScopes;
  const configuredMachineKey = loadConfig()?.anonKey;
  if (configuredMachineKey)
    payload.deviceKeyHash = deviceKeyHash(configuredMachineKey);
  // ccusage dates usage in the machine's LOCAL timezone, so report that zone's
  // UTC offset (minutes east of UTC; getTimezoneOffset is the inverse sign) and
  // let the server compute this member's daily/weekly board in their local day.
  payload.tzOffsetMinutes = -new Date().getTimezoneOffset();
  // Per-conversation identifiers never cross the local/cloud boundary. Session
  // parsing remains local-only for the dashboard; hosted sync sends daily usage
  // and coarse aggregate rollups only.
  if (blocks.length > 0) payload.blocks = blocks;
  if (tools.length > 0) payload.tools = tools;
  if (skills.length > 0) payload.skills = skills;
  if (agent.messageCount > 0) payload.agent = agent;
  // Tell the server the breakdown is a full snapshot (only when we actually have
  // one) so it refreshes the dashboard unconditionally instead of no-shrinking.
  if (attributionComplete && (tools.length > 0 || skills.length > 0))
    payload.attributionComplete = true;
  applyScope(payload, flags);

  if (flags.dryRun) {
    console.log(pc.dim("\n  --dry-run: this exact payload would be sent, nothing else:\n"));
    console.log(JSON.stringify(payload, null, 2));
    if (!payload.deviceKeyHash) {
      // A machine that has never synced has no key yet. The first real run
      // creates one, binds it to your account, and adds its hash to the payload.
      console.log(pc.dim("\n  (A first real run also binds this machine to your account and adds a deviceKeyHash.)"));
    }
    warnIncompleteClaude(); // after the payload, which can be thousands of lines
    return;
  }

  if (flags.local) {
    // No usage numbers in the terminal here either — `--local` is fully offline,
    // so it writes its OWN dashboard (a standalone HTML file) and
    // points you there. Like the online command, the burn is reviewed in the
    // dashboard, never dumped into the terminal.
    showLocalDashboard(payload);
    // --local stays offline by default, but offer to publish from here. The
    // anonymous publish path is retired, so publishing = sign in + the same
    // authenticated submit a normal run does (plus the rotation-proofing
    // bookkeeping, so this machine self-heals like any signed-in one).
    if (!flags.quiet && process.stdin.isTTY) {
      await publishLocal(payload, {
        confirm: confirmDefaultNo,
        // Stored token, then a silent refresh, then device sign-in — the same
        // order as every other signed-in command.
        signIn: () => requireSignedIn("--local"),
        submit: async (token, p) => {
          // Use the same bind-before-submit path as a normal signed-in run. This
          // also attaches the just-created device hash to first-run Codex proof
          // metadata; binding after the write made a valid first correction fail
          // closed and left the inflated total in place.
          // An expired token is refreshed (or re-signed-in) once, like a normal run.
          const result = await submitWithAuthRecovery(token, p, true);
          if (!result) return null;
          try {
            recordSync();
          } catch {
            /* best-effort */
          }
          return result;
        },
        openBrowser,
        log: (line) => console.log(pc.dim(line)),
      });
    }
    return;
  }

  if (flags.noSubmit) {
    console.log(pc.dim("  --no-submit: skipped the dashboard."));
    return;
  }

  // Submission requires a SIGNED-IN account. The CLI authenticates with a
  // server-issued token from the device sign-in flow, so a fabricated POST can
  // no longer land usage on someone's account. Resolution order:
  //   1. a stored CLI token  → authenticated /v1/submit
  //   2. a bound device key (claim / server-install / post-sign-in bind) → mint
  //      a fresh token silently, so a dead token never strands a machine
  //   3. fresh machine, a person at the keyboard → sign in first, then submit
  //   4. fresh machine, unattended → stay silent (never prompt, never mint anon)
  const cfg = loadConfig();
  // Sign-in is only attempted in a foreground run on a real terminal. The device
  // flow doesn't read stdin (approval happens in the browser), but we still gate
  // on a TTY so a non-interactive foreground run (CI/piped) doesn't hang polling
  // for the code's full lifetime. quiet ⇒ background (sync/daemon/link).
  const canSignIn = !flags.quiet && Boolean(process.stdout.isTTY);

  if (cfg?.cliToken) {
    await submitSignedIn(cfg.cliToken, payload, flags, canSignIn);
    return;
  }

  // No stored token. Before involving a human (or giving up in the background),
  // try the SILENT path: a machine whose device key is bound to an account can
  // mint a fresh token on its own. This is what resurrects an unattended
  // background sync whose token died — e.g. a server-side JWT secret rotation
  // 401'd every machine at once and the 401 handler cleared the stored token —
  // without anyone touching the machine.
  const healed = cfg?.refreshToken ? await refreshCliToken(cfg.refreshToken) : null;
  if (healed) {
    saveAuth(undefined, { cliToken: healed.token, handle: healed.handle });
    await submitSignedIn(healed.token, payload, flags, canSignIn);
  } else if (canSignIn) {
    const auth = await ensureSignedIn();
    if (!auth) return; // sign-in aborted/timed out — nothing submitted
    await submitSignedIn(auth.token, payload, flags, canSignIn);
  } else if (!flags.quiet) {
    // Foreground but no usable terminal (CI/piped) and no signed-in token — we
    // can't run the browser sign-in here. The anonymous / device-key submit path
    // has been retired (server returns 410), so point the way instead of writing
    // usage unauthenticated. A machine that has only a legacy device key falls
    // here too: re-link to get an authenticated token.
    console.log(pc.yellow("  Sign in to put your usage on the leaderboard."));
    console.log(
      pc.dim(
        "  Run `npx whoburnedmore` in an interactive terminal to sign in, or generate a one-time `npx whoburnedmore link` code from your profile for servers/CI.",
      ),
    );
  } else {
    // Background with no signed-in token: stay completely silent — never prompt,
    // never submit unauthenticated.
    return;
  }
}

/** Sleep for `ms`. Used to pace device-token polling. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Try silent token recovery using this machine's server-issued credential. */
async function refreshCliTokenFromConfig(): Promise<{
  token: string;
  handle: string;
} | null> {
  const cfg = loadConfig();
  if (!cfg?.refreshToken) return null;
  return refreshCliToken(cfg.refreshToken);
}

/**
 * Return a stored token or print a device code and poll for approval.
 * The user can approve on another machine. Save the token on success and
 * return null if sign-in fails or times out.
 * Only call this with a TTY; background runs must never reach it.
 */
async function ensureSignedIn(): Promise<{ token: string; handle: string } | null> {
  const cfg = loadConfig();
  if (cfg?.cliToken) return { token: cfg.cliToken, handle: cfg.handle ?? "" };

  let dev;
  try {
    dev = await deviceStart();
  } catch (err) {
    console.log(pc.yellow(`  Couldn't start sign-in: ${(err as Error).message}`));
    return null;
  }

  console.log();
  console.log(pc.bold("  Sign in to whoburnedmore to put your usage on the board."));
  const verifyUrl = pc.cyan(sanitizeServerText(dev.verifyUrl));
  if (isTrustedWebUrl(dev.verifyUrl)) {
    console.log(
      openBrowser(dev.verifyUrl)
        ? `  1. Opening ${verifyUrl} — or go there yourself.`
        : `  1. Open ${verifyUrl} in a browser on any device.`,
    );
  } else {
    console.log(pc.yellow("  The server returned an unexpected sign-in address."));
    console.log(`  1. Open ${verifyUrl} only if you trust it.`);
  }
  console.log(`  2. Approve this code: ${pc.bold(sanitizeServerText(dev.userCode))}`);
  console.log(pc.dim("  Waiting for you to approve in the browser…"));

  const deadline = Date.now() + dev.expiresInSeconds * 1000;
  const baseIntervalMs = Math.max(1, dev.pollIntervalSeconds) * 1000;
  let intervalMs = baseIntervalMs;
  let warnedBusy = false;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    let res;
    try {
      res = await devicePoll(dev.deviceCode);
    } catch (err) {
      if (err instanceof RateLimitedError) {
        // Say so once instead of silently waiting out the whole code lifetime,
        // and back off so we stop adding to the pressure.
        if (!warnedBusy) {
          console.log(pc.dim("  The sign-in server is busy right now; still waiting — approve in the browser and this will finish."));
          warnedBusy = true;
        }
        intervalMs = Math.min(intervalMs * 2, 30_000);
      }
      continue; // transient network blip — keep polling until the deadline
    }
    intervalMs = baseIntervalMs;
    if (res.status === "ok") {
      saveAuth(undefined, {
        cliToken: res.token,
        handle: res.handle,
        refreshToken: res.refreshToken,
      });
      console.log(pc.green(`  ✓ Signed in as @${sanitizeServerText(res.handle)}.`));
      return { token: res.token, handle: res.handle };
    }
    if (res.status === "expired") break;
  }
  console.log(
    pc.yellow("  Sign-in timed out. Run `npx whoburnedmore` again to retry."),
  );
  return null;
}

/**
 * Submit as a signed-in user via the authenticated /v1/submit path. On a 401 the
 * stored token is expired/invalid: first try the SILENT recovery (mint a fresh
 * token from this machine's bound device key — survives server-side JWT secret
 * rotations with zero human involvement), then, if interactive, re-sign-in once
 * and retry; unattended and unhealable, give up quietly (the next interactive
 * run re-auths).
 */
async function submitWithAuthRecovery(
  token: string,
  payload: SubmitPayload,
  interactive: boolean,
): Promise<SubmitResponse | null> {
  try {
    return await submitFromBoundDevice(token, payload);
  } catch (err) {
    if (!(err instanceof UnauthorizedError)) throw err;
    const healed = await refreshCliTokenFromConfig();
    if (healed) {
      saveAuth(undefined, { cliToken: healed.token, handle: healed.handle });
      return await submitFromBoundDevice(healed.token, payload);
    }
    clearAuth();
    if (!interactive) return null; // background can't re-auth — stay silent
    const auth = await ensureSignedIn();
    if (!auth) return null;
    return await submitFromBoundDevice(auth.token, payload);
  }
}

async function submitSignedIn(
  token: string,
  payload: SubmitPayload,
  flags: Flags,
  interactive: boolean,
): Promise<void> {
  const result = await submitWithAuthRecovery(token, payload, interactive);
  if (!result) return;

  try {
    recordSync();
  } catch {
    /* best-effort — never fail a submit over a freshness stamp */
  }

  // Signed-in users are already on the board, so there's no claim handoff —
  // open the org board, friends board, or their profile directly.
  const baseUrl = result.orgBoardUrl ?? result.boardUrl ?? result.profileUrl;
  if (!flags.quiet) {
    console.log(
      pc.green("  ✓ Synced securely.") +
        pc.dim(" Only your daily totals left this machine — never your prompts, code, or file names."),
    );
    const summary = syncSummaryLine(result, payload.entries);
    if (summary) console.log(summary);
    // Delisted? Surface it right here and offer the one-step fix in the same
    // session — the user is already signed in and at the keyboard, so this turns
    // "discover you're gone → hunt for the fix → open a terminal" into one prompt.
    if (result.suppressed) {
      console.log();
      console.log(
        pc.yellow(
          "  ⚠ You're currently OFF the leaderboard — we couldn't verify these numbers.",
        ),
      );
      console.log(
        pc.dim(
          "  Verify your usage to get back on — this sends a detailed per-request breakdown (timestamps + token counts, never your prompts or code).",
        ),
      );
      // Verifying uploads a per-request breakdown, so Enter must not opt in.
      if (process.stdin.isTTY && (await confirm("  Verify now?", false))) {
        await runVerify({ alreadyConfirmed: true });
        afterSubmitChores(flags);
        return;
      }
      console.log(
        pc.dim(
          "  Run `npx whoburnedmore verify` anytime, or appeal at whoburnedmore.com/appeal.",
        ),
      );
    }
    // Name any days the anomaly screen pulled off the board on this run. The rows
    // are kept (recoverable) — this makes the removal visible instead of silent,
    // so a genuine breakout day the two-key rule caught can be contested.
    if (result.quarantinedDates && result.quarantinedDates.length > 0) {
      const days = result.quarantinedDates
        .map((d) => sanitizeServerText(d))
        .join(", ");
      console.log();
      console.log(
        pc.yellow(
          `  ⚠ These day(s) were held off the leaderboard as an anomaly: ${days}`,
        ),
      );
      console.log(
        pc.dim(
          "  Your data is kept, not deleted. Run `npx whoburnedmore verify` to get back on the board, or appeal at whoburnedmore.com/appeal to have these days reviewed and restored.",
        ),
      );
    }
    if (isTrustedWebUrl(baseUrl)) {
      if (openBrowser(baseUrl)) {
        console.log(pc.dim("  Opening your dashboard in your browser…"));
      }
    } else {
      console.log(
        pc.dim("  The server returned an unexpected dashboard address, so it was NOT auto-opened. Open it yourself only if you trust it:"),
      );
      console.log(`  ${sanitizeServerText(baseUrl)}`);
    }
    for (const line of signedInNextStepLines(result)) {
      if (line.includes("→")) console.log(pc.bold(line));
      else console.log(line);
    }
    for (const line of scopeWarningLines(flags, result)) console.log(pc.yellow(line));
  }
  afterSubmitChores(flags);
}

/**
 * Bind this machine before its first usage write. The API only performs a
 * destructive whole-day Codex correction for exactly one confirmed device, so
 * pre-binding prevents a second machine's first sync from being mistaken for a
 * single-device snapshot. Binding remains best-effort; an auth/network failure
 * must not turn a normal submit into data loss or a dead CLI.
 */
async function submitFromBoundDevice(
  token: string,
  payload: SubmitPayload,
) {
  let machineKey = loadConfig()?.anonKey;
  try {
    const cfg = loadConfig();
    if (!cfg || needsDeviceBind(cfg)) {
      machineKey = ensureAnonKey();
      const bound = await bindDeviceKey(token, machineKey);
      if (bound.refreshToken) {
        saveAuth(undefined, {
          cliToken: token,
          handle: cfg?.handle,
          refreshToken: bound.refreshToken,
        });
      }
      if (bound.definitive) recordDeviceBound();
    }
  } catch {
    /* best-effort */
  }
  if (machineKey) {
    payload.deviceKeyHash = deviceKeyHash(machineKey);
  }
  return submitSignedInUsage(token, payload);
}

const SYNC_INSTALL_HELP =
  "  Could not set up background sync. Run `npx whoburnedmore install-sync` to retry or keep `npx whoburnedmore daemon` running.";

/**
 * Post-submit housekeeping shared by both submit paths: heal-on-run reconcile of
 * the background sync (install if absent, repair if drifted) and the one-line
 * background-sync status footer. Best-effort — never fails an already-good submit.
 */
function afterSubmitChores(flags: Flags): void {
  if (flags.quiet) {
    // Background ticks must self-heal drift too (stale node path, changed
    // interval) — a machine that only ever runs via launchd would otherwise
    // stay broken until a manual foreground run that may never come. But never
    // INSTALL from a quiet run: cron/daemon-driven syncs on machines that
    // never opted into the launchd agent must not sprout one.
    try {
      if (autoSyncInstalled()) reconcileAutoSync();
    } catch {
      // ignore — best-effort, the submit already succeeded.
    }
    return;
  }
  // `uninstall-sync` is an explicit choice: a later foreground run must not
  // quietly turn background sync back on (only `install-sync`/`link` do).
  const optedOut = autoSyncOptedOut();
  if (!optedOut) {
    try {
      reconcileAutoSync();
    } catch {
      // ignore — the submit already succeeded; user can `install-sync` manually.
    }
  }
  console.log();
  console.log(
    optedOut
      ? pc.dim("  Background sync is off. Re-run anytime to update your page, or `npx whoburnedmore install-sync` to turn it back on.")
      : autoSyncInstalled()
        ? pc.dim(`  Background sync is configured to run every ${syncIntervalLabel()} (\`npx whoburnedmore uninstall-sync\` to stop).`)
        : pc.dim(SYNC_INSTALL_HELP),
  );
}

async function readServerInstallToken(): Promise<string | undefined> {
  const fromEnvironment = process.env.WHOBURNEDMORE_INSTALL_TOKEN?.trim();
  if (fromEnvironment) return fromEnvironment;

  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const value = (await rl.question("  Paste the one-time link code: ")).trim();
    rl.close();
    return value || undefined;
  }

  // CI may pipe a secret from its protected store. Bound input so a forgotten
  // pipe or hostile producer cannot make the CLI accumulate arbitrary data.
  let value = "";
  for await (const chunk of process.stdin) {
    value += String(chunk);
    if (value.length > 512) {
      throw new Error("install code input is too large");
    }
  }
  return value.trim() || undefined;
}

async function linkServerInstall(token: string | undefined): Promise<void> {
  if (!token) {
    throw new Error("missing install code — generate one from your signed-in profile, then paste it when prompted");
  }
  const anonKey = ensureAnonKey();
  const linked = await redeemServerInstall(token, anonKey);
  // Store the authenticated CLI token the server issues so subsequent runs submit
  // via /v1/submit (the anon device-key submit path has been retired).
  if (linked.cliToken) {
    saveAuth(undefined, {
      cliToken: linked.cliToken,
      handle: linked.handle,
      refreshToken: linked.refreshToken,
    });
  }
  const handle = sanitizeServerText(linked.handle);
  console.log(
    linked.alreadyLinked
      ? `  This machine is already linked to @${handle}.`
      : `  Linked this machine to @${handle}.`,
  );
  if (linked.mergedDays > 0) {
    console.log(pc.dim(`  Merged ${linked.mergedDays} existing usage day${linked.mergedDays === 1 ? "" : "s"} from this machine.`));
  }

  await run({
    dryRun: false,
    noSubmit: false,
    local: false,
    quiet: true,
  });

  try {
    // Linking a server is an explicit request for background sync.
    setAutoSyncOptOut(false);
    const action = reconcileAutoSync();
    if (action === "installed") {
      console.log(pc.dim("  Background sync installed; this machine will refresh every 15 min."));
    } else if (action === "reinstalled") {
      console.log(pc.dim("  Background sync repaired; this machine will refresh every 15 min."));
    } else {
      console.log(pc.dim("  Background sync is already configured."));
    }
  } catch {
    console.log(pc.dim(SYNC_INSTALL_HELP));
  }

  console.log(`  Profile: ${sanitizeServerText(linked.profileUrl)}`);
}

/** Sleep for `ms`, resolving early if `signal` aborts (prompt SIGTERM exit). */
function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Foreground sync loop for VMs/containers without a usable OS scheduler. Runs a
 * quiet collect+submit immediately, then every 15 min, until SIGINT/SIGTERM —
 * the portable way to keep a server on the leaderboard when cron/launchd/systemd
 * aren't an option. Meant to be supervised (systemd service, Docker CMD, pm2,
 * nohup); set WHOBURNEDMORE_CONFIG_DIR to a persistent path so the machine
 * identity survives container restarts.
 */
async function runDaemon(scope: Pick<Flags, "board" | "org" | "orgCode"> = {}): Promise<void> {
  // A fresh VM may go straight to `daemon` without ever running once, so make
  // sure this machine has an identity to own its dashboard.
  ensureAnonKey();

  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  console.log(pc.bold("  whoburnedmore daemon"));
  console.log(
    pc.dim(
      `  Syncing in the foreground every ${syncIntervalLabel()} — run this under systemd, a Docker CMD, pm2 or nohup to keep a server on the leaderboard. Ctrl-C to stop.`,
    ),
  );
  if (!process.env.WHOBURNEDMORE_CONFIG_DIR) {
    console.log(
      pc.dim(
        "  Tip: set WHOBURNEDMORE_CONFIG_DIR to a persistent path so this machine's identity survives container/VM restarts.",
      ),
    );
  }
  console.log();

  const cycles = await daemonLoop({
    intervalMs: SYNC_INTERVAL_MINUTES * 60_000,
    isStopped: () => controller.signal.aborted,
    log: (line) => console.log(`  ${pc.dim(new Date().toISOString())}  ${line}`),
    wait: (ms) => waitOrAbort(ms, controller.signal),
    runOnce: async () => {
      rotateLogIfLarge();
      // Carry `--board`/`--org`/`--pass` through, so `sync --watch --org=acme`
      // keeps submitting into the org like a one-off `sync --org=acme` does.
      await run({ ...scope, dryRun: false, noSubmit: false, local: false, quiet: true });
      // A quiet run on an unlinked machine no-ops silently by design (never
      // prompt, never submit unauthenticated) — but the daemon must not log
      // that as "synced" forever. No stored token after the run means nothing
      // was (or could be) submitted: say so instead of faking success.
      if (!loadConfig()?.cliToken) {
        throw new Error(
          "not linked — nothing submitted (generate a one-time link code from your signed-in profile first)",
        );
      }
    },
  });

  console.log();
  console.log(pc.dim(`  Daemon stopped after ${cycles} sync cycle${cycles === 1 ? "" : "s"}.`));
}

/**
 * Re-verify a delisted account (`whoburnedmore verify`). Reads the local
 * per-request skeleton (timestamps + token counts, NEVER content), uploads it to
 * the authenticated /v1/verify endpoint, and reports the forensic result for
 * operator review. Local logs are unsigned, so this evidence never auto-relists
 * an account by itself. Requires sign-in (it's tied to the moderated account).
 */
async function runVerify(opts: { alreadyConfirmed?: boolean } = {}): Promise<void> {
  printBanner();
  console.log();
  console.log(pc.bold("  Verify your usage to get back on the leaderboard."));
  console.log(
    pc.dim(
      "  This sends a DETAILED per-request breakdown — timestamps and token counts, still never your prompts, code, or file names — so we can confirm your usage is real. It's deleted after review.",
    ),
  );

  // Verify is tied to the delisted account, so it requires sign-in. Try the
  // stored token, then a silent refresh, before asking for a new approval.
  const auth = await requireSignedIn("verify");
  if (!auth) return;

  // Uploading a per-request breakdown is a publish step, so Enter means no.
  // Skip the question when the user just answered "Verify now?" with yes.
  if (process.stdin.isTTY && !opts.alreadyConfirmed) {
    const ok = await confirmDefaultNo("\n  Send this breakdown to verify your usage?");
    if (!ok) {
      console.log(pc.dim("  Cancelled — nothing was sent."));
      return;
    }
  }

  console.log(pc.dim("  Reading your local Claude Code logs (large histories can take a few minutes)…"));
  // `verify` is an interactive, user-initiated command, so it gets a longer read
  // budget than background collection: heavy users are exactly the ones most
  // likely to need verification.
  const { requests, found, timedOut, failureReason } = await collectClaudeRequests(process.env, {
    budgetMs: VERIFY_READ_BUDGET_MS,
  });
  if (failureReason) {
    const reasons = {
      "memory-budget": "The retained Claude Code request data exceeded the memory budget.",
      "too-large": "A Claude Code transcript contains a record larger than the supported limit.",
      "unreadable": "A Claude Code transcript could not be read.",
      "temp-storage": `Temporary files could not be written to ${tmpdir()} (is the disk full?).`,
    };
    console.log(pc.yellow(`  ${reasons[failureReason]} Nothing was sent.`));
    console.log(pc.dim("  If this keeps happening, file a written appeal at whoburnedmore.com/appeal."));
    return;
  }
  if (timedOut === true && requests.length === 0) {
    console.log(
      pc.yellow(
        "  Your Claude Code logs are too large to finish reading in time, so nothing was sent.",
      ),
    );
    console.log(
      pc.dim(
        "  Try again when the machine is idle, or file a written appeal at whoburnedmore.com/appeal.",
      ),
    );
    return;
  }
  if (!found || requests.length === 0) {
    console.log(
      pc.yellow("  No local Claude Code logs found on this machine to verify."),
    );
    console.log(
      pc.dim(
        "  Run this on the machine where you actually use Claude Code, or file a written appeal at whoburnedmore.com/appeal.",
      ),
    );
    return;
  }

  // Bound the upload to the most-recent requests. A wall-clock timeout also
  // means the corpus is partial even when fewer than the numeric cap were read.
  const { records, truncated } = prepareVerifyUpload(
    requests,
    timedOut === true,
  );

  console.log(
    pc.dim(
      `  Sending ${records.length} request records for analysis${truncated ? " (most recent, sampled)" : ""}…`,
    ),
  );
  const body = {
    cliVersion: VERSION,
    requests: records,
    ...(truncated ? { truncated: true } : {}),
  };
  // An expired bearer is refreshed once for the SAME account. Never fall
  // through to a fresh device sign-in here: the breakdown must not go to a
  // different account than the one the user set out to verify.
  const verifyWithRefresh = async () => {
    try {
      return await verifyUsage(auth.token, body);
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) throw err;
      const healed = await refreshCliTokenFromConfig();
      if (!healed) throw err;
      saveAuth(undefined, { cliToken: healed.token, handle: healed.handle });
      return await verifyUsage(healed.token, body);
    }
  };
  let result;
  try {
    result = await verifyWithRefresh();
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      clearAuth();
      console.log(
        pc.yellow(
          "  Your sign-in expired — run `npx whoburnedmore verify` again to retry.",
        ),
      );
      return;
    }
    throw err;
  }

  console.log();
  const line = `  ${sanitizeServerText(result.message)}`;
  if (result.relisted) {
    console.log(pc.green(`  ✓${line.slice(1)}`));
  } else {
    console.log(result.verdict === "fail" ? pc.yellow(line) : line);
    console.log(
      pc.dim(
        "  A reviewer can clear the moderation after checking this evidence — re-run `npx whoburnedmore` anytime to check.",
      ),
    );
  }
}

/**
 * Resolve a signed-in CLI token for a self-management command: stored token →
 * silent device-key refresh → interactive device sign-in (TTY only). Returns
 * null (after printing guidance) when the machine can't authenticate here.
 */
async function requireSignedIn(
  commandName: string,
): Promise<{ token: string; handle: string } | null> {
  const cfg = loadConfig();
  if (cfg?.cliToken) return { token: cfg.cliToken, handle: cfg.handle ?? "" };
  const healed = await refreshCliTokenFromConfig();
  if (healed) {
    saveAuth(undefined, { cliToken: healed.token, handle: healed.handle });
    return healed;
  }
  if (process.stdout.isTTY) return ensureSignedIn();
  console.log(
    pc.yellow(
      `  Sign in first — run \`npx whoburnedmore ${commandName}\` in an interactive terminal.`,
    ),
  );
  return null;
}

/** `npx whoburnedmore private` / `public`: flip the leaderboard listing. */
async function runVisibility(listed: boolean): Promise<void> {
  const auth = await requireSignedIn(listed ? "public" : "private");
  if (!auth) return;
  let res;
  try {
    res = await setVisibility(auth.token, listed);
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      clearAuth();
      console.log(
        pc.yellow(
          `  Your sign-in expired — run \`npx whoburnedmore ${listed ? "public" : "private"}\` again to retry.`,
        ),
      );
      return;
    }
    throw err;
  }
  if (!listed) {
    console.log("  ✓ You're off the public leaderboard. `npx whoburnedmore public` puts you back.");
    return;
  }
  if (res.listed) {
    console.log("  ✓ You're back on the public leaderboard.");
  } else if (!res.eligible) {
    console.log(
      pc.yellow("  You're signed in, but not on the leaderboard yet — it lists accounts with a social handle."),
    );
    console.log(
      pc.dim("  Add your X, GitHub or Instagram on your profile at whoburnedmore.com, then you're on."),
    );
  } else {
    console.log("  ✓ Leaderboard listing is on.");
  }
}

/**
 * `npx whoburnedmore remove`: delete the signed-in account's usage data from
 * the leaderboard. Confirms on a TTY and refuses without one; also turns off
 * this machine's background sync (else the next 15-min tick would resubmit the
 * full local snapshot) and drops the local sign-in. Account deletion itself
 * lives on the web dashboard — a machine token can't destroy the account.
 */
async function runRemove(): Promise<void> {
  if (!process.stdin.isTTY) {
    console.log(
      pc.yellow("  `remove` deletes data, so it needs an interactive terminal to confirm."),
    );
    console.log(pc.dim("  Run `npx whoburnedmore remove` in a real terminal."));
    process.exitCode = 1;
    return;
  }
  const auth = await requireSignedIn("remove");
  if (!auth) return;
  const who = auth.handle ? `@${sanitizeServerText(auth.handle)}` : "your account";
  console.log(
    `  This deletes ALL usage data stored for ${who} on whoburnedmore.com and turns off this machine's background sync.`,
  );
  console.log(
    pc.dim("  Your local logs are untouched, and the account itself survives (delete it from your dashboard settings on the web)."),
  );
  if (!(await confirmDefaultNo("  Delete your usage data?"))) {
    console.log(pc.dim("  Cancelled — nothing was deleted."));
    return;
  }
  let res;
  try {
    res = await removeUsage(auth.token);
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      clearAuth();
      console.log(
        pc.yellow("  Your sign-in expired — run `npx whoburnedmore remove` again to retry."),
      );
      return;
    }
    throw err;
  }
  let syncOff = true;
  try {
    uninstallAutoSync();
  } catch {
    syncOff = false;
  }
  // Forget the refresh token and device binding too, not just the access token:
  // otherwise any sync still running (a `daemon` under systemd, a job the
  // uninstall above couldn't remove) mints a new token from the refresh token
  // and uploads the whole history again.
  forgetAccount();
  console.log(
    pc.green(
      `  ✓ Deleted your usage data (${res.deletedDays} day${res.deletedDays === 1 ? "" : "s"})${syncOff ? " and turned off background sync" : ""}.`,
    ),
  );
  if (!syncOff) {
    console.log(pc.yellow("  Background sync couldn't be removed automatically; run `npx whoburnedmore uninstall-sync`."));
  }
  console.log(pc.dim("  Run `npx whoburnedmore` anytime to start fresh."));
}

/** Read budget for the interactive `verify` command. It reads every transcript
 *  uncached, and a 54 GB history needs most of 180 s for the read alone (#44). */
const VERIFY_READ_BUDGET_MS = 600_000;

async function main(): Promise<void> {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) {
    console.error(`whoburnedmore needs Node 20+ (you have ${process.versions.node})`);
    process.exitCode = 1;
    return;
  }
  const args = process.argv.slice(2);
  const baseCommand = resolveCommand(args);
  const problem = argumentProblem(args, baseCommand);
  if (problem) {
    // Refuse BEFORE collecting anything: the default command uploads publicly,
    // so an ignored flag must never quietly become a real upload.
    console.error(`  ${problem}`);
    console.error("  Nothing was collected or sent. Run `npx whoburnedmore --help` for the options.");
    process.exitCode = 2;
    return;
  }
  // `--watch` on a run/sync promotes to the long-running daemon, so a server can
  // start it the same way it'd start a one-off (`whoburnedmore sync --watch`).
  const command =
    args.includes("--watch") && (baseCommand === "run" || baseCommand === "sync")
      ? "daemon"
      : baseCommand;
  const flags: Flags = {
    dryRun: args.includes("--dry-run"),
    noSubmit: args.includes("--no-submit"),
    local: args.includes("--local"),
    quiet: command === "sync",
    board: parseBoard(args),
    org: parseOrg(args),
    orgCode: parsePass(args),
  };

  switch (command) {
    case "run":
      await run(flags);
      if (!flags.dryRun) await printUpgradeNotice();
      break;
    case "sync": {
      // Background sync only runs once this machine has an anonymous key from a
      // prior run; otherwise it stays silent.
      if (!loadConfig()) return;
      // Keep launchd's append-only log from growing without bound.
      rotateLogIfLarge();
      await run({ ...flags, noSubmit: false, dryRun: false, local: false });
      break;
    }
    case "link":
      if (hasUnsafeInstallTokenArg(args)) {
        throw new Error("`--token` is no longer accepted because command-line secrets leak into shell history and process listings; run `npx whoburnedmore link` and paste the code when prompted");
      }
      await linkServerInstall(await readServerInstallToken());
      break;
    case "daemon":
      await runDaemon({ board: flags.board, org: flags.org, orgCode: flags.orgCode });
      break;
    case "verify":
      await runVerify();
      break;
    case "status":
    case "doctor": {
      for (const line of agentStatusReport()) console.log(line);
      // Diagnostic aid: surface Antigravity here too, so a user who relies on it
      // understands why it never appears on their board.
      if (detectAntigravity()) {
        console.log("");
        for (const line of antigravityNoticeLines()) console.log(line);
      }
      break;
    }
    case "private":
    case "public":
      await runVisibility(command === "public");
      break;
    case "remove":
      await runRemove();
      break;
    case "install-sync":
      console.log(`  ${installAutoSync()}`);
      setAutoSyncOptOut(false);
      break;
    case "uninstall-sync":
      console.log(`  ${uninstallAutoSync()}`);
      // Remember the choice so the next foreground run doesn't reinstall it.
      setAutoSyncOptOut(true);
      break;
    case "help":
      printHelp();
      break;
    case "version":
      console.log(VERSION);
      break;
    default:
      console.error(`unknown command: ${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

function printHelp(): void {
  console.log(`
  ${pc.bold(PUBLIC_PRODUCT_NAME)} — who burned more tokens, you or them?

  ${pc.bold("usage")}
    npx ${LEGACY_COMMAND}              sign in, submit to the leaderboard, get your dashboard link
    npx ${LEGACY_COMMAND} --board=CODE compare with friends — sign in and join their board
    npx ${LEGACY_COMMAND} --org=SLUG --pass=CODE  join your organization's board (companies/hackathons)
    npx ${LEGACY_COMMAND} --local      build an offline HTML dashboard on this machine
    npx ${LEGACY_COMMAND} --dry-run    print exactly what would be sent, send nothing
    npx ${LEGACY_COMMAND} --no-submit  collect locally, send nothing (no dashboard)
    npx ${LEGACY_COMMAND} link                link this server/VM (prompts for a one-time code)
    npx ${LEGACY_COMMAND} daemon       keep syncing in the foreground (VMs/containers with no cron)
    npx ${LEGACY_COMMAND} private      take yourself off the public leaderboard
    npx ${LEGACY_COMMAND} public       put yourself back on it
    npx ${LEGACY_COMMAND} remove       delete your usage data and stop background sync
    npx ${LEGACY_COMMAND} verify       submit detailed usage evidence for review (never prompts or code)
    npx ${LEGACY_COMMAND} status       check background-sync health (last sync, staleness)
    npx ${LEGACY_COMMAND} uninstall-sync   turn off the background sync
    npx ${LEGACY_COMMAND} install-sync     turn it back on after uninstalling

  Your first run signs you in (open the link and approve a short code) and binds
  this machine to your account — your usage lands on the leaderboard under your
  handle. Background sync is on by default: your page then refreshes automatically
  every 15 min (\`uninstall-sync\` to stop); run \`private\`/\`remove\` to pull it. Only
  aggregate numbers leave your machine: daily totals per tool and model (tokens,
  est. cost, requests), time-window totals, tool/skill names with counts, and
  main-agent/subagent totals, plus timezone and device metadata. Never prompts,
  code, file names or project names. --dry-run shows the exact payload; with
  --local, nothing leaves your machine at all.

  ${pc.bold("servers & VMs")}
    Over SSH or on headless Linux, open the printed link on another device.
    You can also run \`npx ${LEGACY_COMMAND} link\` and paste a code from your profile.
    Check \`npx ${LEGACY_COMMAND} status\` after 15 minutes to confirm uploads continue.
    Without cron or a systemd user timer, run \`npx ${LEGACY_COMMAND} daemon\` under
    a process manager. Set WHOBURNEDMORE_CONFIG_DIR to a persistent path so
    the machine identity survives restarts.
`);
}

main().catch((err: Error) => {
  // Last line of defense for any message that carries server text: keep line
  // breaks (some local errors are multi-line) but drop every other control byte.
  // eslint-disable-next-line no-control-regex -- removing control bytes is the point
  const message = String(err?.message ?? err).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
  console.error(pc.red(`\n  ${message}\n`));
  process.exitCode = 1;
});
