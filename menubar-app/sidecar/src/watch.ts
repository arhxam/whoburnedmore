/**
 * Live mode: FSEvents (fs.watch recursive) on every tool's log root drives the
 * fast native tier — the per-file caches make a re-collect after one new JSONL
 * line a sub-second affair. The ccusage long-tail + Cursor API run on a slow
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
  claudeSessionNames,
  collectNativeTier,
  collectSlowTier,
  mergeTiers,
  terminateCollectorProcesses,
  type NativeTier,
  type SlowTier,
} from "./collector.js";
import { fetchCursorLimits, reconcileCursorLimits } from "./cursor-limits.js";
import { ALERT_THRESHOLDS, detectAlerts, forecastLimitHit, type PercentSample } from "./forecast.js";
import { emit, PROTOCOL_VERSION, type CursorLimits, type Limits } from "./protocol.js";
import { UtcUsage } from "./utc-usage.js";
import { summarize } from "./summarize.js";
import { runSync } from "./sync.js";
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

  let slow: SlowTier | null = null;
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
  /** The latest complete native tier, reused by in-process live syncs. */
  let lastNative: { tier: NativeTier; at: number } | null = null;
  let prevCodexPercent: number | null = null;
  const codexSamples: PercentSample[] = [];
  let lastCodexSampleAt: string | null = null;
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
    const observedPercents = [codex.primary?.usedPercent, codex.secondary?.usedPercent]
      .filter((percent): percent is number => percent !== null && percent !== undefined);
    const percent = observedPercents.length > 0 ? Math.max(...observedPercents) : null;

    // A single rate-limit payload can be observed by many 1s polls. Only feed
    // trend/alert state for a new provider observation (or our synthetic reset
    // transition), otherwise duplicate flat samples drown the real slope.
    const observationKey = `${codex.capturedAt ?? "none"}:${percent ?? "none"}`;
    if (codex.present && observationKey !== lastCodexSampleAt) {
      lastCodexSampleAt = observationKey;
      if (codex.primary?.usedPercent != null) {
        codexSamples.push({ at: now, percent: codex.primary.usedPercent });
        while (codexSamples.length > 240) codexSamples.shift();
      }
      if (percent !== null) {
        for (const alert of detectAlerts(prevCodexPercent, percent)) {
          emit({
            type: "alert",
            kind: alert.kind,
            provider: "codex",
            ...(alert.level !== undefined ? { level: alert.level } : {}),
            percent: alert.percent,
          });
        }
        prevCodexPercent = percent;
      }
    }
    // Re-attach the current forecast to every freshly parsed object so an
    // unchanged poll cannot make it disappear from the next emitted payload.
    if (codex.primary?.usedPercent != null) {
      const hit = forecastLimitHit(codexSamples, now);
      codex.primary.forecastHitAt = hit === null ? null : new Date(hit).toISOString();
    }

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
      let native: NativeTier;
      try {
        native = await collectNativeTier(env, { firstPaint, claudeChanged });
      } catch (err) {
        claudeState = "dirty";
        throw err;
      }
      if (native.claude.timedOut && !native.claude.permissionDenied) claudeState = "dirty";
      // First paint skips live pricing; never upload from that tier.
      if (!firstPaint) lastNative = { tier: native, at: Date.now() };
      const entries = mergeTiers(native, slow);
      const toolsFound = [...new Set([...native.toolsFound, ...(slow?.toolsFound ?? [])])];
      const summary = summarize(
        entries,
        toolsFound,
        native.partial,
        new Date(),
        slow?.sessions ?? [],
        claudeSessionNames(env),
        clock,
      );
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

  // Live leaderboard syncs used to start a cold `sync --native-only` process
  // up to twice a minute. That process reloaded every parse cache and re-ran
  // the Codex parser over the whole session archive. Here they reuse this
  // process's warm caches and the native tier the UI is already showing.
  let syncChain: Promise<unknown> = Promise.resolve();
  /** Bumped by {"cmd":"cancelSync"} (sync turned off): queued and in-flight
   * syncs stop before they upload anything. */
  let syncCancelGeneration = 0;
  const runInProcessSync = (id: string, nativeOnly: boolean) => {
    const generation = syncCancelGeneration;
    syncChain = syncChain.then(async () => {
      const lines: string[] = [];
      let code = 1;
      try {
        if (currentCollect) await currentCollect;
        if (!lastNative || Date.now() - lastNative.at > 15_000) await collectAndEmit();
        // collectAndEmit reports its own failures instead of throwing, so a
        // failed refresh leaves an old tier behind. Never upload one: an hours-
        // old tier has lower day totals than the CLI may already have sent.
        // Without a fresh tier, runSync collects from disk itself.
        const fresh = lastNative && Date.now() - lastNative.at <= 30_000 ? lastNative.tier : undefined;
        code = await runSync({
          env,
          nativeOnly,
          native: fresh,
          proofMaxAgeMs: nativeOnly ? 10 * 60_000 : 0,
          print: (line) => lines.push(line),
          shouldSubmit: () => generation === syncCancelGeneration,
        });
      } catch (err) {
        lines.push(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        code = 1;
      }
      emit({ type: "syncResult", id, code, output: lines.join("\n") });
    });
  };

  // Slow tier first so the first snapshot already has the long tail when cheap.
  // Cursor plan limits ride the same slow cadence (network call) — never on
  // every FS event.
  // Re-entrancy guard (like collectAndEmit): the slow tier is triggered from the
  // initial call, the interval, AND the stdin "refresh" command, each taking up
  // to ~25s. Without this, two overlapping runs let the slower one finish last
  // and clobber the newer results (last-write-wins race).
  let slowInFlight = false;
  let slowPending = false;
  const refreshSlow = async () => {
    if (slowInFlight) {
      slowPending = true;
      return;
    }
    slowInFlight = true;
    try {
      try {
        slow = await collectSlowTier(env);
      } catch {
        /* keep previous slow tier */
      }
      cursorLimits = reconcileCursorLimits(cursorLimits, await fetchCursorLimits(env));
      void collectAndEmit();
    } finally {
      slowInFlight = false;
      if (slowPending) {
        slowPending = false;
        void refreshSlow();
      }
    }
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
      const message = JSON.parse(line) as { cmd?: string; id?: unknown; nativeOnly?: unknown };
      const cmd = message.cmd;
      if (cmd === "sync" && typeof message.id === "string") {
        runInProcessSync(message.id, message.nativeOnly === true);
      }
      else if (cmd === "cancelSync") {
        syncCancelGeneration += 1;
      }
      else if (cmd === "refresh") {
        refreshLimits(true);
        claudeState = "dirty";
        void collectAndEmit();
        void refreshSlow();
      }
      else if (cmd === "quit") shutdown();
    } catch {
      /* ignore garbage on stdin */
    }
  });
  rl.on("close", shutdown); // Swift died → don't linger as an orphan

  // Native readers populate the UI immediately. The slower all-source tier
  // enriches it in the background instead of holding first paint hostage to a
  // slow parser or network timeout.
  void refreshSlow();
  await collectAndEmit();
  // Keep the process alive for watchers/timers.
  await new Promise(() => {});
}

export { ALERT_THRESHOLDS };
