/**
 * Live mode: FSEvents (fs.watch recursive) on every tool's log root drives the
 * fast native tier — the per-file caches make a re-collect after one new JSONL
 * line a sub-second affair. Every other tool (see collectSlowTier) runs on a slow
 * timer. Emits protocol NDJSON on stdout; reads {"cmd":...} lines on stdin.
 */
import { existsSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { resolveClaudeProjectDirs } from "../../../src/native/claude.js";
import { resolveCodexSessionsDirs } from "../../../src/native/codex.js";
import { VSCODE_AGENTS, vscodeGlobalStorageRoots } from "../../../src/native/vscode-agents.js";
import { enableResidentCaches, flushResidentCaches } from "../../../src/native/file-cache.js";

import { CodexLimitsReader, reconcileCodexLimits } from "./codex-limits.js";
import {
  burnbarCacheDir,
  collectNativeTier,
  collectSlowTier,
  keepLastGood,
  mergeTiers,
  terminateCollectorProcesses,
  type Tier,
} from "./collector.js";
import { fetchCursorLimits, reconcileCursorLimits } from "./cursor-limits.js";
import { emit, PROTOCOL_VERSION, type CursorLimits, type Limits } from "./protocol.js";
import { UtcUsage } from "./utc-usage.js";
import { summarize } from "./summarize.js";
import { collectForSync, runSync } from "./sync.js";
import {
  FixedWindowCoalescer,
  shouldForceLimitDiscovery,
  stableSummarySignature,
  watchIntervals,
} from "./watch-policy.js";

export function watchRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const targets = [
    ...resolveClaudeProjectDirs(env),
    ...resolveCodexSessionsDirs(env),
    ...vscodeGlobalStorageRoots(env),
    join(env.HOME ?? homedir(), ".continue", "dev_data"),
  ];
  // A provider often creates `projects/`, `sessions/`, or `dev_data/` only
  // when its first conversation starts. Watching only those leaf directories
  // means BurnBar, once launched earlier, never sees that first live session.
  // Fall back one level to the provider-owned config directory so creation of
  // the leaf is observable without recursively watching the user's whole home.
  const roots = targets.flatMap((target) => {
    if (existsSync(target)) return [target];
    const parent = dirname(target);
    return parent !== target && existsSync(parent) ? [parent] : [];
  });
  const unique = [...new Set(roots)];
  return unique.filter((root) => !unique.some(
    (other) => root !== other && root.startsWith(`${other}/`),
  ));
}

/** True for `path` inside a target, equal to it, or an ancestor being created. */
export function isRelevantPath(path: string, targets: string[]): boolean {
  return targets.some((target) =>
    path === target || path.startsWith(`${target}/`) || target.startsWith(`${path}/`));
}

export async function runWatch(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  emit({ type: "hello", version: PROTOCOL_VERSION, pid: process.pid });
  const intervals = watchIntervals(env);
  const clock = new UtcUsage(burnbarCacheDir(env));
  // Keep parse caches in memory between collects and write them to disk once a
  // minute (and at shutdown) instead of on every collect.
  if (env.BURNBAR_RESIDENT_CACHE !== "0") enableResidentCaches({ flushIntervalMs: 60_000 });
  const codexLimitReader = new CodexLimitsReader(env);

  /** The latest reads. `shown*` keep a failed source's last good rows for the
   *  dashboard; `last*` are exactly what was read, which is what syncs upload. */
  let shownNative: Tier | null = null;
  let shownSlow: Tier | null = null;
  let lastNative: { tier: Tier; at: number } | null = null;
  let lastSlow: { tier: Tier; at: number } | null = null;
  /** The slow tier the running sync includes, and the last one that got there. */
  let sentSlow: Tier | null = null;
  let uploadedSlow: Tier | null = null;
  let forceCodex = false;
  let cursorLimits: CursorLimits = {
    present: false,
    planPercent: null,
    used: null,
    limit: null,
    renewsAt: null,
  };
  let lastFullCollectAt: string | null = null;
  let collecting = false;
  /** A collect requested while one runs: by a file event (respect the gap) or
   * by new data or the user (slow tier, refresh, new root: run right after). */
  let pending: "none" | "gap" | "now" = "none";
  let currentCollect: Promise<void> | null = null;
  let lastCollectStartedAt = 0;
  let deferredCollect: ReturnType<typeof setTimeout> | null = null;
  /** What the next collect knows about Claude transcripts: an FS event arrived
   * ("dirty"), nothing arrived ("clean": reuse the last aggregate with no disk
   * I/O), or a safety poll wants a cheap metadata check ("verify"). */
  let claudeState: "dirty" | "verify" | "clean" = "dirty";
  let lastLimitsSignature: string | null = null;
  let lastSummarySignature: string | null = null;
  let lastCodexLimits: Limits["codex"] | null = null;

  const refreshLimits = (forceDiscover = false) => {
    const now = Date.now();
    const codex = reconcileCodexLimits(
      lastCodexLimits,
      codexLimitReader.read(now, forceDiscover),
      now,
    );
    if (codex.present) lastCodexLimits = codex;
    const limits: Limits = { codex, cursor: cursorLimits };
    const signature = JSON.stringify(limits);
    if (signature !== lastLimitsSignature) {
      lastLimitsSignature = signature;
      emit({ type: "limits", limits });
    }
  };

  /** File events while an agent is writing arrive constantly. Start at most one
   * event-driven collect per `minCollectGapMs`, so a busy session costs a
   * bounded amount of CPU instead of a collect back-to-back forever. */
  const requestCollect = () => {
    const wait = lastCollectStartedAt + intervals.minCollectGapMs - Date.now();
    if (wait <= 0) {
      void collectAndEmit(false);
      return;
    }
    if (deferredCollect !== null) return;
    deferredCollect = setTimeout(() => {
      deferredCollect = null;
      void collectAndEmit(false);
    }, wait);
  };

  const collectAndEmit = (urgent = true): Promise<void> => {
    if (collecting) {
      if (urgent) pending = "now";
      else if (pending === "none") pending = "gap";
      return currentCollect ?? Promise.resolve();
    }
    collecting = true;
    lastCollectStartedAt = Date.now();
    currentCollect = runCollect();
    return currentCollect;
  };

  const runCollect = async () => {
    emit({ type: "status", collecting: true, lastFullCollectAt });
    try {
      // Publish cap/reset changes before any transcript aggregation awaits.
      refreshLimits();
      const firstPaint = lastSummarySignature === null;
      const claudeChanged = claudeState === "dirty" ? true : claudeState === "clean" ? false : undefined;
      claudeState = "clean";
      const codexForced = forceCodex;
      forceCodex = false;
      let native: Tier;
      try {
        native = await collectNativeTier(env, { firstPaint, claudeChanged, forceCodex: codexForced });
      } catch (err) {
        claudeState = "dirty";
        throw err;
      }
      if (native.failed.has("claude")) claudeState = "dirty";
      // First paint skips live pricing; never upload from that tier.
      if (!firstPaint) lastNative = { tier: native, at: Date.now() };
      shownNative = keepLastGood(shownNative, native);
      const summary = summarize(mergeTiers(shownNative, shownSlow), native.partial, new Date(), clock);
      clock.save();
      const signature = stableSummarySignature(summary);
      if (signature !== lastSummarySignature) {
        lastSummarySignature = signature;
        emit({ type: "snapshot", summary });
      }

      lastFullCollectAt = new Date().toISOString();
      emit({ type: "status", collecting: false, lastFullCollectAt });
    } catch (err) {
      emit({
        type: "status",
        collecting: false,
        lastFullCollectAt,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      collecting = false;
      currentCollect = null;
      const next = pending;
      pending = "none";
      if (next === "now") void collectAndEmit();
      else if (next === "gap") requestCollect();
    }
  };

  // Every other tool, plus Cursor plan limits, on the slow timer. Requests that
  // arrive while a run is in progress share it, so two runs can never overlap
  // and let the older one finish last.
  let slowRun: Promise<void> | null = null;
  const refreshSlow = (): Promise<void> => {
    slowRun ??= (async () => {
      const claudeFallback = !shownNative?.rows.get("claude")?.length;
      const [tier, cursor] = await Promise.all([
        collectSlowTier(env, { claudeFallback }).catch(() => null),
        fetchCursorLimits(env),
      ]);
      cursorLimits = reconcileCursorLimits(cursorLimits, cursor);
      if (tier) {
        lastSlow = { tier, at: Date.now() };
        shownSlow = keepLastGood(shownSlow, tier);
      }
      void collectAndEmit();
    })().finally(() => {
      slowRun = null;
    });
    return slowRun;
  };

  // Leaderboard syncs run in this process: they reuse its warm caches and the
  // rows it read moments ago instead of reading every log again.
  let syncChain: Promise<unknown> = Promise.resolve();
  /** Bumped by {"cmd":"cancelSync"} (sync turned off): queued and in-flight
   * syncs stop before they upload anything. */
  let syncCancelGeneration = 0;
  /** `full`: the user asked for it (or the Mac woke up), so reread everything. */
  const collectUsage = async (full: boolean) => {
    if (full) {
      claudeState = "dirty";
      forceCodex = true;
      await refreshSlow();
    }
    const slowIsRecent = () =>
      lastSlow !== null && Date.now() - lastSlow.at <= intervals.slowUploadMaxAgeMs;
    // Rows too old to upload that no sync has included yet (uploads failed for a
    // while): read them again, or this sync would silently leave them out.
    if (lastSlow && lastSlow.tier !== uploadedSlow && !slowIsRecent()) await refreshSlow();
    if (currentCollect) await currentCollect;
    if (!lastNative || Date.now() - lastNative.at > 15_000) await collectAndEmit();
    // collectAndEmit reports its own failures instead of throwing, so a failed
    // refresh leaves an old tier behind. Never upload one: an hours-old tier has
    // lower day totals than the CLI may already have sent.
    if (!lastNative || Date.now() - lastNative.at > 30_000) return collectForSync(env);
    return { native: lastNative.tier, slow: slowIsRecent() ? lastSlow!.tier : null };
  };
  const runInProcessSync = (id: string, full: boolean) => {
    const generation = syncCancelGeneration;
    syncChain = syncChain.then(async () => {
      const lines: string[] = [];
      let code = 1;
      try {
        code = await runSync({
          env,
          collect: async () => {
            const usage = await collectUsage(full);
            sentSlow = usage.slow;
            return usage;
          },
          proofMaxAgeMs: full ? 0 : 10 * 60_000,
          print: (line) => lines.push(line),
          shouldSubmit: () => generation === syncCancelGeneration,
        });
        if (code === 0 && sentSlow) uploadedSlow = sentSlow;
      } catch (err) {
        lines.push(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        code = 1;
      }
      emit({ type: "syncResult", id, code, output: lines.join("\n") });
    });
  };

  const watchers = new Map<string, FSWatcher>();
  const collectCoalescer = new FixedWindowCoalescer(
    intervals.debounceMs,
    requestCollect,
  );
  let limitsForceDiscover = false;
  // An active Codex rollout is appended to many times a second; reading its
  // tail more than once a second only burns CPU.
  const limitsCoalescer = new FixedWindowCoalescer(
    Math.min(1_000, intervals.debounceMs),
    () => {
      const forceDiscover = limitsForceDiscover;
      limitsForceDiscover = false;
      refreshLimits(forceDiscover);
    },
  );
  const codexTargets = resolveCodexSessionsDirs(env);
  const isCodexWatchRoot = (root: string) => codexTargets.some(
    (target) => target === root || target.startsWith(`${root}/`) || root.startsWith(`${target}/`),
  );
  const claudeTargets = resolveClaudeProjectDirs(env);
  const otherTargets = [
    ...vscodeGlobalStorageRoots(env).flatMap((storage) =>
      VSCODE_AGENTS.flatMap((agent) => agent.extIds.map((extId) => join(storage, extId)))),
    join(env.HOME ?? homedir(), ".continue", "dev_data"),
  ];
  const isClaudeWatchRoot = (root: string) => claudeTargets.some(
    (target) => target === root || target.startsWith(`${root}/`) || root.startsWith(`${target}/`),
  );
  const onFsEvent = (root: string, eventType?: string, filename?: string | Buffer | null) => {
    let claudeEvent = isClaudeWatchRoot(root);
    let codexEvent = isCodexWatchRoot(root);
    if (filename !== undefined && filename !== null) {
      // A fallback root such as ~/.codex (when archived_sessions is missing) or
      // an editor's whole globalStorage also contains databases and logs that
      // are written constantly. Only paths on the way to, or inside, a
      // provider's usage directory may wake a collect.
      const path = join(root, String(filename));
      claudeEvent &&= isRelevantPath(path, claudeTargets);
      codexEvent &&= isRelevantPath(path, codexTargets);
      if (!claudeEvent && !codexEvent && !isRelevantPath(path, otherTargets)) return;
    }
    if (claudeEvent) claudeState = "dirty";
    collectCoalescer.trigger();
    if (codexEvent) {
      limitsForceDiscover ||= shouldForceLimitDiscovery(eventType);
      limitsCoalescer.trigger();
    }
  };
  const attachNewWatchers = (): boolean => {
    let added = false;
    const desired = watchRoots(env);
    for (const root of desired) {
      if (watchers.has(root)) continue;
      try {
        const w = watch(root, { recursive: true }, (eventType, filename) => onFsEvent(root, eventType, filename));
        watchers.set(root, w);
        added = true;
        // FSWatcher can emit 'error' AFTER creation (watched dir deleted/moved,
        // EMFILE, FSEvents failure). Drop the root and let the rescan timer
        // attach again if/when the provider recreates it.
        w.on("error", () => {
          watchers.delete(root);
          try {
            w.close();
          } catch {
            /* already closed */
          }
        });
      } catch {
        /* root vanished or is not ready yet — the rescan timer will retry */
      }
    }
    // Once provider leaf directories exist, retire the broad startup fallback.
    // Otherwise both recursive watchers keep waking us for each transcript write
    // and the config root also reacts to unrelated editor/cache activity forever.
    if (desired.every((root) => watchers.has(root))) {
      for (const [root, watcher] of watchers) {
        if (desired.includes(root)) continue;
        watcher.close();
        watchers.delete(root);
      }
    }
    return added;
  };
  attachNewWatchers();

  // Provider config roots can be created after BurnBar starts (fresh install,
  // first Codex/Claude conversation). Reconcile cheaply instead of requiring an
  // app restart; when a new root appears, collect immediately because its first
  // transcript may have been written before the watcher was attached.
  const watchRescanTimer = setInterval(() => {
    if (attachNewWatchers()) {
      refreshLimits(true);
      claudeState = "dirty";
      void collectAndEmit();
    }
  }, intervals.watchRescanMs);

  // FSEvents is a latency accelerator, not a delivery guarantee. In practice,
  // recursive watches on a large real-world transcript tree can miss an append
  // even while the active rollout's size and mtime keep advancing. The native
  // readers are persistent-cache incremental, so a 30-second safety collect
  // reads only changed active files and guarantees forward progress for every
  // provider without falling back to the five-minute slow tier or archives.
  const nativePollTimer = setInterval(() => {
    if (claudeState === "clean") claudeState = "verify";
    requestCollect();
  }, intervals.nativePollMs);
  const limitsPollTimer = setInterval(() => refreshLimits(), intervals.limitsPollMs);

  const slowTimer = setInterval(() => void refreshSlow(), intervals.slowMs);
  const heartbeat = setInterval(
    () => emit({ type: "heartbeat", ts: new Date().toISOString() }),
    intervals.heartbeatMs,
  );

  const scheduleMidnight = (): ReturnType<typeof setTimeout> => {
    const next = new Date();
    next.setUTCHours(24, 0, 0, 0);
    return setTimeout(() => {
      void collectAndEmit();
      midnight = scheduleMidnight();
    }, Math.max(1, next.getTime() - Date.now()));
  };
  let midnight = scheduleMidnight();

  const shutdown = () => {
    clearTimeout(midnight);
    for (const w of watchers.values()) w.close();
    clearInterval(slowTimer);
    clearInterval(watchRescanTimer);
    clearInterval(nativePollTimer);
    clearInterval(limitsPollTimer);
    clearInterval(heartbeat);
    collectCoalescer.cancel();
    limitsCoalescer.cancel();
    if (deferredCollect !== null) clearTimeout(deferredCollect);
    terminateCollectorProcesses();
    flushResidentCaches();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    try {
      const message = JSON.parse(line) as { cmd?: string; id?: unknown; full?: unknown };
      const cmd = message.cmd;
      if (cmd === "sync" && typeof message.id === "string") {
        runInProcessSync(message.id, message.full === true);
      }
      else if (cmd === "cancelSync") {
        syncCancelGeneration += 1;
      }
      else if (cmd === "refresh") {
        refreshLimits(true);
        claudeState = "dirty";
        forceCodex = true;
        void collectAndEmit();
        void refreshSlow();
      }
      else if (cmd === "quit") shutdown();
    } catch {
      /* ignore garbage on stdin */
    }
  });
  rl.on("close", shutdown); // Swift died → don't linger as an orphan

  // The native tier fills the UI immediately; the slow one adds the other tools
  // right after, instead of holding first paint hostage to a slow parser.
  await collectAndEmit();
  void refreshSlow();
  // Keep the process alive for watchers/timers.
  await new Promise(() => {});
}
