import { execFile } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import type {
  AgentStat,
  BlockEntry,
  CodexReplayPriorRow,
  CodexReplayPriorScope,
  DailyUsageEntry,
  PricingTokenCounts,
  SessionEntry,
  SkillStat,
  ToolStat,
} from "./shared.js";
import { AMP_TOOL, collectAmp } from "./amp.js";
import { collectAttribution } from "./attribution.js";
import { CAPY_TOOL, collectCapyNative } from "./capy.js";
import { collectContinue } from "./continue.js";
import { collectCursor } from "./cursor.js";
import {
  collectClaudeNative,
  resolveClaudeConfigRoots,
  type IncompleteRead,
  type NativeCollectResult,
} from "./native/claude.js";
import { collectCodexNative } from "./native/codex.js";
import { collectDevinNative, DEVIN_TOOL } from "./native/devin.js";
import {
  MAX_BACKGROUND_READ_BUDGET_MS,
  NATIVE_READ_BUDGET_MS,
  readBudgetMs,
} from "./native/read-budget.js";
import { plausibleUsageDate } from "./native/usage-date.js";
import { collectVscodeAgent, VSCODE_AGENTS } from "./native/vscode-agents.js";
import { collectTokscaleExtras } from "./tokscale.js";
import { loadLivePricing } from "./pricing-live.js";
import {
  estimateCostUSD,
  floorCostAtListPrice,
  LIST_PRICE_TOOLS,
  resolveModelPrice,
  tableCostUSD,
} from "./pricing.js";
import {
  loadProvenanceStore,
  provenanceStorePath,
  reconcileProvenance,
  saveProvenanceStore,
} from "./provenance-store.js";
import {
  sanitizeAgentStat,
  sanitizeBlocks,
  sanitizeCodexReplayScopes,
  sanitizeDailyEntries,
  sanitizeSessions,
  sanitizeSkillStats,
  sanitizeToolStats,
} from "./wire-sanitize.js";

/**
 * Sources scanned natively before a deferred ccusage pass. Claude uses ccusage
 * only as fallback; Codex always uses the deferred replay-aware result and keeps
 * its native scan for diagnostics/tombstone discovery. Neither is probed in the
 * parallel phase, avoiding concurrent passes over the same multi-GB corpus.
 */
export const NATIVE_COVERED_SOURCES = new Set(["claude", "codex"]);

/**
 * Wall-clock cap for one ccusage probe. Generous for the ordinary case: a
 * source with no data on disk answers in well under a second, so this only ever
 * bites a source that really is reading a large corpus.
 */
export const CCUSAGE_TIMEOUT_MS = 25_000;

/**
 * Cap for the claude/codex FALLBACK probe. It re-reads the same corpus the
 * native reader just failed to finish, so it gets the native reader's budget:
 * a fallback that gives up sooner than the reader it replaces can never rescue
 * the run it exists for. (With the old shared 25s cap against a 45s reader, a
 * corpus too big for the reader was by construction too big for the fallback —
 * and Claude Code vanished from the payload entirely.) A run with a longer read
 * budget (see read-budget.ts) passes that instead.
 */
export const CCUSAGE_FALLBACK_TIMEOUT_MS = NATIVE_READ_BUDGET_MS;

/**
 * Least time for the Codex pass. Unlike the native readers it keeps no cache
 * between runs: ccusage re-reads the whole session archive every time, so a
 * history that doesn't fit once never fits, and Codex dropped out of every
 * background sync of a big enough machine. It normally ends in seconds.
 */
export const CODEX_READ_TIMEOUT_MS = MAX_BACKGROUND_READ_BUDGET_MS;

/**
 * `session` and `blocks` are NOT per-source: each re-reads EVERY agent's
 * transcripts in one child, so it does roughly the work of all the per-source
 * children combined — while those children run concurrently against the same
 * disk. On a large corpus the short per-source cap is therefore too small by
 * construction: the call and its retry both timed out, runCcusage returned
 * null, and payload.sessions stayed empty on every run. Since per-day message
 * counts reach the server only through sessions[].messageCount (DailyUsageEntry
 * has no message field), dashboards showed "0 messages" indefinitely.
 */
export const CCUSAGE_AGGREGATE_TIMEOUT_MS = 180_000;
export const CCUSAGE_MAX_CONCURRENCY = 4;
const CCUSAGE_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/** Ordered map with a hard worker cap, avoiding one large child per provider. */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await fn(items[index]!, index);
    }
  };
  const workers = Math.min(
    items.length,
    Math.max(1, Math.floor(concurrency) || 1),
  );
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return out;
}

/** Sources ccusage can read, in the order we probe them. */
export const SOURCES = [
  "claude",
  "codex",
  "gemini",
  "copilot",
  "opencode",
  "amp",
  "droid",
  "goose",
  "kimi",
  "qwen",
  "kilo",
  "openclaw",
  "hermes",
  "pi",
  "codebuff",
  // Read by ccusage >= 20.0.29 (Antigravity's conversations/*.db ledgers,
  // Grok Build CLI's sessions/**/updates.jsonl, ZCode's cli/db/db.sqlite).
  "antigravity",
  "grok",
  "zcode",
  // DeepSeek Harness (`~/.dsh/sessions`, zstd JSONL), read by ccusage >= 20.1.
  "dsh",
  // AutoClaw (Z.ai) runs OpenClaw in its own home; one extra `ccusage openclaw`
  // pass pointed at it (see collectAutoclaw).
  "autoclaw",
] as const;

function norm(n: unknown): number {
  const v = Math.round(Number(n));
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function normCost(n: unknown): number {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Correct a ccusage cost with the CLI's freshly loaded price table. ccusage
 * runs `--offline` with the price list bundled in its release, so a model newer
 * than that bundle comes back as $0 (or, inside a mixed Codex day, as a token-
 * share of the other models' cost). For price-table sources (Claude, Codex)
 * the cost is raised to at least the table's list price for the tokens; a
 * HIGHER ccusage cost is kept, because ccusage prices each request and can
 * apply long-context premiums a daily total can't. Other sources keep their
 * recorded cost (it may be the provider's real, possibly free, charge).
 */
export function repriceCcusageCost(
  tool: string,
  model: string,
  tokens: PricingTokenCounts,
  ccusageCostUSD: number,
): number {
  const known = model.length > 0 && model !== "unknown";
  if (!known) return ccusageCostUSD > 0 ? ccusageCostUSD : 0;
  // Price-table sources (LIST_PRICE_TOOLS: Claude, Codex) derive their
  // ccusage cost from a token price table, so a model newer than that table
  // comes back $0; for them a family-tier guess is the last resort.
  if (!LIST_PRICE_TOOLS.has(tool)) {
    // Agents that record their own charge write $0 for a run their ChatGPT /
    // Claude / Copilot subscription covered (Hermes "included", OpenCode, Pi
    // on an OAuth plan). Fill only that $0 from the table (strict lookup, no
    // guess; free models stay free) — the same rule the server applies.
    return floorCostAtListPrice(tool, model, tokens, ccusageCostUSD);
  }
  const floored = floorCostAtListPrice(tool, model, tokens, ccusageCostUSD);
  if (floored > 0) return floored;
  // Not in the table: keep the old family-tier estimate for a $0 cost.
  return resolveModelPrice(model) ? estimateCostUSD(model, tokens) : 0;
}

/**
 * Strip ccusage's optional `[store] ` display prefix (e.g. `"[pi] gpt-6-astra"`
 * → `"gpt-6-astra"`) so model names match pricing lookups and pass wire label
 * sanitization instead of being pseudonymized as opaque hashes.
 */
export function normalizeCcusageModelName(raw: unknown): string {
  if (typeof raw !== "string") return "unknown";
  const cleaned = raw.trim().replace(/^\[[^\]]+\]\s+/, "").trim();
  return cleaned || "unknown";
}

/**
 * Split a day-level cost (Codex: ccusage reports per-model tokens but only a
 * day total) across models by what each model's tokens COST, not by token
 * count. A token-count split hands a cheap model the expensive model's dollars
 * (gpt-*-luna came out ~5x over list price, gpt-*-astra ~4x under).
 *
 * Models the price table knows get their list price scaled by the day's
 * premium (cost ÷ Σ list price, when ccusage's per-request tiers made the day
 * dearer); models it doesn't know share the remainder by tokens. When the
 * table knows nothing, this is the old token split.
 */
export function splitDayCostByPrice<
  T extends {
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
  },
>(parts: T[], dayCost: number, tokenSum: number): Array<T & { costUSD: number }> {
  const tokensOf = (c: T) =>
    c.inputTokens + c.outputTokens + c.cacheCreationTokens + c.cacheReadTokens;
  const list = parts.map((c) =>
    c.model && c.model !== "unknown" ? tableCostUSD(c.model, c) : null,
  );
  const knownList = list.reduce<number>((s, v) => s + (v ?? 0), 0);
  if (knownList <= 0) {
    return parts.map((c) => ({
      ...c,
      costUSD: tokenSum > 0 ? (dayCost * tokensOf(c)) / tokenSum : 0,
    }));
  }
  const unknownTokens = parts.reduce(
    (s, c, i) => s + (list[i] === null ? tokensOf(c) : 0),
    0,
  );
  // Unknown models keep their token share of the day; known models split the
  // rest in proportion to list price (never below list price — repricing
  // floors them afterwards anyway).
  const unknownCost = tokenSum > 0 ? (dayCost * unknownTokens) / tokenSum : 0;
  const premium = Math.max(1, Math.max(0, dayCost - unknownCost) / knownList);
  return parts.map((c, i) => {
    const l = list[i];
    const costUSD =
      l === null
        ? unknownTokens > 0
          ? (unknownCost * tokensOf(c)) / unknownTokens
          : 0
        : l * premium;
    return { ...c, costUSD: Number(costUSD.toFixed(6)) };
  });
}

/**
 * Sources whose thinking tokens ccusage reports only inside a day's
 * `totalTokens`, never in `outputTokens` or a model breakdown.
 *
 * Antigravity's ledger records total output = thinking + visible response;
 * ccusage puts just the visible part in `outputTokens`, so mapping the four
 * buckets alone silently dropped every thinking token (while its cost, computed
 * from total output, stayed in). Other sources are left out on purpose: there
 * the remainder can be an unexplained total, or reasoning the agent already
 * included in output, and adding it could count tokens twice.
 */
const REASONING_IN_TOTAL_ONLY = new Set(["antigravity"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Map one ccusage daily report (per-source `date` or aggregate `period`
 * variant) to leaderboard entries: one entry per day per model.
 */
export function mapCcusageDaily(
  tool: string,
  json: unknown,
  now: number = Date.now(),
): DailyUsageEntry[] {
  const daily = (json as { daily?: unknown[] } | null)?.daily;
  if (!Array.isArray(daily)) return [];

  const entries: DailyUsageEntry[] = [];
  for (const rawDay of daily) {
    // One malformed entry must not take down the whole sync.
    if (!isRecord(rawDay)) continue;
    const day = rawDay;
    const date = (day.date ?? day.period) as string | undefined;
    if (typeof date !== "string" || !plausibleUsageDate(date, now)) continue;

    const breakdowns = Array.isArray(day.modelBreakdowns)
      ? (day.modelBreakdowns as unknown[]).filter(isRecord)
      : [];
    const modelsMap =
      day.models && typeof day.models === "object" && !Array.isArray(day.models)
        ? (day.models as Record<string, Record<string, unknown>>)
        : null;
    const dayCost = normCost(day.totalCost ?? day.costUSD);

    let candidates: Array<{
      model: string;
      inputTokens: number;
      outputTokens: number;
      cacheCreationTokens: number;
      cacheReadTokens: number;
      cacheCreation1hTokens?: number;
      costUSD: number;
    }>;
    if (breakdowns.length > 0) {
      candidates = breakdowns.map((b) => {
        const cacheCreationTokens = norm(b.cacheCreationTokens);
        // ccusage >= 20.1 reports 1-hour cache writes per model; they bill at
        // a higher rate, so keep them for the price-table floor and the server.
        const oneHour = Math.min(norm(b.cacheCreation1hTokens), cacheCreationTokens);
        return {
          model: normalizeCcusageModelName(b.modelName),
          inputTokens: norm(b.inputTokens),
          outputTokens: norm(b.outputTokens),
          cacheCreationTokens,
          cacheReadTokens: norm(b.cacheReadTokens),
          ...(oneHour > 0 ? { cacheCreation1hTokens: oneHour } : {}),
          costUSD: normCost(b.cost),
        };
      });
    } else if (modelsMap && Object.keys(modelsMap).length > 0) {
      // Codex-style: per-model tokens with only a day-level cost.
      // Attribute the cost proportionally to each model's tokens.
      const partial = Object.entries(modelsMap).filter(([, m]) => isRecord(m)).map(([model, m]) => ({
        model: normalizeCcusageModelName(model),
        inputTokens: norm(m.inputTokens),
        outputTokens: norm(m.outputTokens),
        cacheCreationTokens: norm(m.cacheCreationTokens),
        cacheReadTokens: norm(m.cacheReadTokens),
      }));
      const tokenSum = partial.reduce(
        (s, c) =>
          s + c.inputTokens + c.outputTokens + c.cacheCreationTokens + c.cacheReadTokens,
        0,
      );
      candidates = splitDayCostByPrice(partial, dayCost, tokenSum);
    } else {
      // Sources like droid and opencode report only day-level tokens plus a
      // `modelsUsed` list — there is no per-model breakdown to split the tokens
      // across. When the whole day ran a single model we attribute it to that
      // model; a mixed-model day stays "unknown" because we can't divide the
      // day-level totals between them without fabricating a split.
      const modelsUsed = Array.isArray(day.modelsUsed)
        ? (day.modelsUsed as unknown[]).filter(
            (m): m is string => typeof m === "string" && m.length > 0,
          )
        : [];
      candidates = [
        {
          model: modelsUsed.length === 1 ? normalizeCcusageModelName(modelsUsed[0]) : "unknown",
          inputTokens: norm(day.inputTokens),
          outputTokens: norm(day.outputTokens),
          cacheCreationTokens: norm(day.cacheCreationTokens),
          cacheReadTokens: norm(day.cacheReadTokens),
          costUSD: dayCost,
        },
      ];
    }

    if (REASONING_IN_TOTAL_ONLY.has(tool)) {
      const counted = candidates.reduce(
        (s, c) =>
          s + c.inputTokens + c.outputTokens + c.cacheCreationTokens + c.cacheReadTokens,
        0,
      );
      const reasoning = norm(day.totalTokens) - counted;
      if (reasoning > 0) {
        // Thinking is output (as providers bill it). ccusage gives one number
        // per day, so a mixed-model day can't be split without guessing: keep
        // the recorded amount under "unknown". Its cost is already in the
        // models' rows.
        if (candidates.length === 1) candidates[0]!.outputTokens += reasoning;
        else
          candidates.push({
            model: "unknown",
            inputTokens: 0,
            outputTokens: reasoning,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
            costUSD: 0,
          });
      }
    }

    for (const c of candidates) {
      const tokens =
        c.inputTokens +
        c.outputTokens +
        c.cacheCreationTokens +
        c.cacheReadTokens;
      const costUSD = repriceCcusageCost(tool, c.model, c, c.costUSD);
      if (tokens === 0 && costUSD === 0) continue;
      // CLI-collected usage from local ccusage logs: origin "cli", unverified.
      entries.push({ date, tool, ...c, costUSD, origin: "cli", verified: false });
    }
  }
  return entries;
}

/** Map `ccusage session` JSON to per-conversation entries (aggregate only). */
export function mapCcusageSessions(json: unknown): SessionEntry[] {
  const sessions = (json as { session?: unknown[] } | null)?.session;
  if (!Array.isArray(sessions)) return [];
  const out: SessionEntry[] = [];
  for (const raw of sessions) {
    if (!isRecord(raw)) continue;
    const s = raw;
    const sessionId =
      typeof s.period === "string"
        ? s.period
        : typeof s.sessionId === "string"
          ? s.sessionId
          : null;
    if (!sessionId) continue;
    const inputTokens = norm(s.inputTokens);
    const outputTokens = norm(s.outputTokens);
    const cacheCreationTokens = norm(s.cacheCreationTokens);
    const cacheReadTokens = norm(s.cacheReadTokens);
    if (inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens === 0)
      continue;
    const models = Array.isArray(s.modelsUsed)
      ? (s.modelsUsed as unknown[]).filter((m): m is string => typeof m === "string")
      : [];
    const meta = (s.metadata ?? {}) as { lastActivity?: unknown };
    out.push({
      sessionId: sessionId.slice(0, 128),
      tool: typeof s.agent === "string" ? s.agent : "unknown",
      model: models[0] ?? "unknown",
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      // A single-model session can be re-priced exactly; a mixed-model one has
      // no per-model token split, so it keeps ccusage's own total.
      costUSD:
        models.length === 1
          ? repriceCcusageCost(
              typeof s.agent === "string" ? s.agent : "unknown",
              models[0],
              { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens },
              normCost(s.totalCost ?? s.costUSD),
            )
          : normCost(s.totalCost ?? s.costUSD),
      lastActivity:
        typeof meta.lastActivity === "string"
          ? meta.lastActivity
          : new Date().toISOString(),
    });
  }
  return out;
}

/** Map `ccusage blocks` JSON to time-window entries for peak-hours analysis. */
export function mapCcusageBlocks(json: unknown): BlockEntry[] {
  const blocks = (json as { blocks?: unknown[] } | null)?.blocks;
  if (!Array.isArray(blocks)) return [];
  const out: BlockEntry[] = [];
  for (const raw of blocks) {
    if (!isRecord(raw)) continue;
    const b = raw;
    if (b.isGap === true) continue;
    if (typeof b.startTime !== "string") continue;
    const totalTokens = norm(b.totalTokens);
    const costUSD = normCost(b.costUSD);
    if (totalTokens === 0 && costUSD === 0) continue;
    out.push({ startTime: b.startTime, totalTokens, costUSD });
  }
  return out;
}

/** Locate the ccusage executable installed as our dependency. */
export function resolveCcusageBin(): { cmd: string; prefixArgs: string[] } {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve("ccusage/package.json");
  const pkg = require("ccusage/package.json") as {
    bin?: string | Record<string, string>;
  };
  const rel =
    typeof pkg.bin === "string" ? pkg.bin : (pkg.bin?.ccusage ?? "ccusage");
  const binPath = join(dirname(pkgPath), rel);
  if (/\.(c|m)?js$/.test(binPath)) {
    return { cmd: process.execPath, prefixArgs: [binPath] };
  }
  return { cmd: binPath, prefixArgs: [] };
}

export interface CcusageProblem {
  /** `<platform>-<arch>`, as ccusage names its native packages. */
  target: string;
  /** `unsupported`: ccusage has no build for it. `missing`: npm skipped the build. */
  reason: "unsupported" | "missing";
}

/**
 * Why ccusage can't run here, or null when its native binary is installed. The
 * npm package is only a launcher; the reader is a per-platform optional
 * dependency, so an unsupported system (Termux) or `--omit=optional` still
 * installs cleanly and then every ccusage source silently reads as empty.
 */
export function ccusageProblem(opts?: {
  platform?: string;
  arch?: string;
  resolvePackage?: (name: string) => string;
}): CcusageProblem | null {
  const target = `${opts?.platform ?? process.platform}-${opts?.arch ?? process.arch}`;
  const name = `@ccusage/ccusage-${target}`;
  const require = createRequire(import.meta.url);
  const { optionalDependencies } = require("ccusage/package.json") as {
    optionalDependencies?: Record<string, string>;
  };
  if (!optionalDependencies?.[name]) return { target, reason: "unsupported" };
  const resolvePackage =
    opts?.resolvePackage ?? createRequire(require.resolve("ccusage/package.json")).resolve;
  try {
    resolvePackage(`${name}/package.json`);
    return null;
  } catch {
    return { target, reason: "missing" };
  }
}

/** Tell the user which agents are left out, first line the warning itself. */
export function ccusageNoticeLines({ target, reason }: CcusageProblem): string[] {
  const why = reason === "unsupported"
    ? `ccusage has no build for ${target}`
    : `ccusage's ${target} package isn't installed`;
  return [
    `  ⚠ ${why}, so Codex, Gemini CLI, opencode and the other agents it reads are not counted.`,
    reason === "unsupported"
      ? "    Claude Code and the agents we read ourselves still are."
      : "    npm skipped an optional dependency. Reinstall with them on (`npm config get omit` should not say optional).",
  ];
}

export interface CollectResult {
  entries: DailyUsageEntry[];
  /** Targeted replay-only Codex dates, emitted only after both readers complete safely. */
  codexReplayTombstoneDates: string[];
  /** Exact legacy Codex scopes used as compare-and-swap proof for corrections. */
  codexReplayPriorScopes: CodexReplayPriorScope[];
  sessions: SessionEntry[];
  blocks: BlockEntry[];
  toolsFound: string[];
  /** Tool-call frequencies parsed from local transcripts (names + counts + errors). */
  tools: ToolStat[];
  /** Skill-usage frequencies parsed from local transcripts. */
  skills: SkillStat[];
  /** Subagent-vs-main rollup parsed from local transcripts. */
  agent: AgentStat;
  /** True when transcript scanning finished within its time budget (full snapshot). */
  attributionComplete: boolean;
  /** Claude Code transcripts skipped because read access was denied (local paths;
   *  shown in the terminal only, never submitted). */
  unreadableClaudeFiles?: string[];
  /** Set when Claude Code usage is MISSING from `entries` because its transcripts
   *  could not all be read this run (shown locally, never submitted). */
  incompleteClaude?: IncompleteRead;
  /** Set when Codex usage is MISSING from `entries` although this machine has
   *  Codex sessions, because ccusage could not read them (shown locally only). */
  incompleteCodex?: IncompleteCodexRead;
  /** The `ccusage blocks` pass failed: `blocks` lacks it, which isn't "none". */
  blocksUnavailable?: boolean;
}

export interface IncompleteCodexRead {
  /** Out of time, rather than failed. */
  timedOut: boolean;
}

export function codexReplayTombstoneDates(
  native: Pick<import("./native/codex.js").NativeCollectResult, "timedOut" | "replayCandidateDates">,
  correctedEntries: DailyUsageEntry[],
  replayReadSucceeded: boolean,
): string[] {
  if (!replayReadSucceeded || native.timedOut) return [];
  const correctedDates = new Set(
    correctedEntries.filter((entry) => entry.tool === "codex").map((entry) => entry.date),
  );
  return [...new Set(native.replayCandidateDates ?? [])]
    .filter((date) => !correctedDates.has(date))
    .sort()
    .slice(0, 5000);
}

export interface CodexReplayCorrectionMetadata {
  tombstoneDates: string[];
  priorScopes: CodexReplayPriorScope[];
}

function codexRowsByDate(entries: DailyUsageEntry[]): Map<string, CodexReplayPriorRow[]> {
  const grouped = new Map<string, Map<string, CodexReplayPriorRow>>();
  for (const entry of entries) {
    if (entry.tool !== "codex" || entry.origin !== "cli" || entry.verified === true)
      continue;
    const byModel = grouped.get(entry.date) ?? new Map<string, CodexReplayPriorRow>();
    const row = byModel.get(entry.model) ?? {
      model: entry.model,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    };
    row.inputTokens += entry.inputTokens;
    row.outputTokens += entry.outputTokens;
    row.cacheCreationTokens += entry.cacheCreationTokens;
    row.cacheReadTokens += entry.cacheReadTokens;
    byModel.set(entry.model, row);
    grouped.set(entry.date, byModel);
  }
  return new Map(
    [...grouped].map(([date, byModel]) => [
      date,
      [...byModel.values()].sort((a, b) => a.model.localeCompare(b.model)),
    ]),
  );
}

function codexRowsEqual(
  left: CodexReplayPriorRow[] | undefined,
  right: CodexReplayPriorRow[] | undefined,
): boolean {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? []);
}

/**
 * Build the narrowly-scoped metadata needed to repair legacy native Codex
 * overcounts. No successful replay-aware read, a native timeout, or a missing
 * legacy snapshot means no destructive authority leaves the machine.
 */
export function codexReplayCorrectionMetadata(
  native: Pick<
    import("./native/codex.js").NativeCollectResult,
    "timedOut" | "replayCandidateDates" | "legacyEntries"
  >,
  correctedEntries: DailyUsageEntry[],
  replayReadSucceeded: boolean,
): CodexReplayCorrectionMetadata {
  if (!replayReadSucceeded || native.timedOut || !native.legacyEntries) {
    return { tombstoneDates: [], priorScopes: [] };
  }

  const tombstoneDates = codexReplayTombstoneDates(
    native,
    correctedEntries,
    replayReadSucceeded,
  );
  const legacyByDate = codexRowsByDate(native.legacyEntries);
  const correctedByDate = codexRowsByDate(correctedEntries);
  const changedDates = new Set(tombstoneDates);
  for (const [date, rows] of legacyByDate) {
    if (!codexRowsEqual(rows, correctedByDate.get(date))) changedDates.add(date);
  }

  const priorScopes = [...changedDates]
    .sort()
    .flatMap((date) => {
      const rows = legacyByDate.get(date);
      // Keep the emitted object valid under CodexReplayPriorScope's 100-row
      // bound. An exotic >100-model day simply receives no destructive
      // authority; the normal usage payload remains valid and non-destructive.
      return rows && rows.length > 0 && rows.length <= 100
        ? [{ date, rows }]
        : [];
    })
    .slice(0, 5000);
  const provedDates = new Set(priorScopes.map((scope) => scope.date));
  return {
    tombstoneDates: tombstoneDates.filter((date) => provedDates.has(date)),
    priorScopes,
  };
}

/**
 * Collapse entries that share a server-side unique key so the payload never
 * contains a duplicate. Sending two rows with the same key makes the API's
 * `bulkWrite` race to insert the same document → a duplicate-key error → a 500
 * ("internal error") for the user. ccusage can legitimately emit such dups
 * (repeated model breakdowns, overlapping block hours, reused session ids), so
 * we merge them here before anything leaves the machine.
 */
export function dedupeDaily(entries: DailyUsageEntry[]): DailyUsageEntry[] {
  const byKey = new Map<string, DailyUsageEntry>();
  for (const e of entries) {
    const key = `${e.date}|${e.tool}|${e.model}|${e.origin}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...e });
      continue;
    }
    // Same (date,tool,model,origin): these are partial counts — sum them.
    prev.inputTokens += e.inputTokens;
    prev.outputTokens += e.outputTokens;
    prev.cacheCreationTokens += e.cacheCreationTokens;
    prev.cacheReadTokens += e.cacheReadTokens;
    if (e.cacheCreation1hTokens !== undefined || prev.cacheCreation1hTokens !== undefined) {
      prev.cacheCreation1hTokens =
        (prev.cacheCreation1hTokens ?? 0) + (e.cacheCreation1hTokens ?? 0);
    }
    prev.costUSD = Number((prev.costUSD + e.costUSD).toFixed(6));
    prev.verified = prev.verified && e.verified;
    // Sum the request-id fingerprint too (only present on native-reader rows);
    // if either side carries one, the merged row should reflect the total.
    if (e.requestCount !== undefined || prev.requestCount !== undefined) {
      prev.requestCount = (prev.requestCount ?? 0) + (e.requestCount ?? 0);
    }
  }
  return [...byKey.values()];
}

/** Token total of a daily/session entry (the four token fields). */
function entryTokens(e: {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}): number {
  return e.inputTokens + e.outputTokens + e.cacheCreationTokens + e.cacheReadTokens;
}

/**
 * Cap an array to the server's accepted maximum, keeping the highest-token rows.
 * A no-op when already within the limit (preserves order). Guards against the
 * server rejecting an oversized payload (zod `.max(...)`) with a 400 — a heavy
 * user gets a capped-but-accepted submit instead of a hard failure.
 */
export function capByTokens<T>(rows: T[], max: number, tokens: (r: T) => number): T[] {
  if (rows.length <= max) return rows;
  return [...rows].sort((a, b) => tokens(b) - tokens(a)).slice(0, max);
}

/** Drop duplicate session ids (keep the row with the most tokens). */
export function dedupeSessions(sessions: SessionEntry[]): SessionEntry[] {
  const byId = new Map<string, SessionEntry>();
  const total = (s: SessionEntry) =>
    s.inputTokens + s.outputTokens + s.cacheCreationTokens + s.cacheReadTokens;
  for (const s of sessions) {
    const prev = byId.get(s.sessionId);
    if (!prev || total(s) >= total(prev)) byId.set(s.sessionId, s);
  }
  return [...byId.values()];
}

/** Merge blocks that share a start time (sum their totals). */
export function dedupeBlocks(blocks: BlockEntry[]): BlockEntry[] {
  const byStart = new Map<string, BlockEntry>();
  for (const b of blocks) {
    const prev = byStart.get(b.startTime);
    if (!prev) {
      byStart.set(b.startTime, { ...b });
      continue;
    }
    prev.totalTokens += b.totalTokens;
    prev.costUSD = Number((prev.costUSD + b.costUSD).toFixed(6));
  }
  return [...byStart.values()];
}

/**
 * Choose the authoritative entries for a source. Claude keeps the native reader
 * (correct dedup + the anti-fraud request-id fingerprint). Codex prefers
 * ccusage's replay-aware reader because forked/subagent rollouts repeat their
 * parent's history; the file-local native reader cannot safely remove that
 * cross-file prefix. If ccusage fails, Codex returns no rows: publishing the
 * intentionally incomplete native result could be mistaken by the API for a
 * valid downward historical correction. ccusage stays the reader for every
 * other source.
 */
export function selectSourceEntries(
  source: string,
  ccusageEntries: DailyUsageEntry[],
  native: { claude: NativeCollectResult; codex: NativeCollectResult },
): DailyUsageEntry[] {
  if (source === "claude" && nativeReaderWon(native.claude))
    return native.claude.entries;
  // Codex's native reader is diagnostics-only (see ccusageFallbackSources).
  return ccusageEntries;
}

/**
 * Did a native reader produce usable entries? When it did, ccusage is not
 * consulted for that source at all — which is why `collectAll` can decide
 * whether the fallback probe is needed BEFORE paying for it.
 */
export function nativeReaderWon(result: NativeCollectResult): boolean {
  return result.found && result.entries.length > 0;
}

/**
 * The natively-scanned sources that need a deferred ccusage probe this run.
 * Claude needs one only when its native reader produced no usable entries.
 * Codex always needs one: its native reader is diagnostics-only because it
 * cannot safely remove replayed parent prefixes across forked rollout files.
 * Returned in SOURCES order so the deferred pass is deterministic.
 */
export function ccusageFallbackSources(native: {
  claude: NativeCollectResult;
  codex: NativeCollectResult;
}): string[] {
  return SOURCES.filter(
    (s) => s === "codex" || (s === "claude" && !nativeReaderWon(native.claude)),
  );
}

/**
 * Environment for a ccusage child reading Claude logs. When the user hasn't set
 * CLAUDE_CONFIG_DIR we set it EXPLICITLY to both known roots (~/.claude AND
 * ~/.config/claude) so the fallback scans both even if ccusage's own default
 * ever narrows — reading only one of the two after Claude Code's dir migration
 * is a real ccusage miscount cause. A user-set value is respected verbatim.
 */
export function ccusageClaudeEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim()) return env;
  return { ...env, CLAUDE_CONFIG_DIR: resolveClaudeConfigRoots(env).join(",") };
}

/**
 * Should a failed ccusage probe be retried once?
 *
 * execFile rejects on our own timeout (`killed`), an external signal, a spawn
 * failure (string `code` like ENOENT), or a clean non-zero exit (numeric
 * `code`). Only a spawn failure or an EXTERNAL kill is worth retrying — a busy
 * machine or an OOM-killed pass really can succeed the second time.
 *
 * Our OWN timeout is NOT retried. It means the corpus doesn't fit the budget,
 * which is deterministic: the retry burns another full budget of CPU to fail
 * identically. That doubled cost is not free — it lands on the exact machine
 * already struggling and starves the native readers running alongside, making
 * the silent source drop-out this retry exists to prevent MORE likely. A clean
 * non-zero exit isn't retried either (keeps "not installed" fast).
 */
export function isRetryableCcusageFailure(err: unknown): boolean {
  const e = err as NodeJS.ErrnoException & {
    killed?: boolean;
    signal?: string | null;
  };
  if (e.killed === true) return false; // our own timeout — deterministic
  // Output over maxBuffer is just as deterministic: the same corpus overflows
  // the same buffer again.
  if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return false;
  return e.signal != null || typeof e.code === "string";
}

/**
 * Environment for every ccusage child. ccusage >= 20.1 sends a once-a-day usage
 * ping unless told not to. `--offline` disables it, but the "nothing leaves
 * your machine except daily totals to whoburnedmore" promise should not hinge on
 * one flag staying wired across a future bump, so opt out explicitly as well.
 */
export function ccusageChildEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return { ...env, DO_NOT_TRACK: "1" };
}

async function runCcusageOnce(
  cmd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs: number = CCUSAGE_TIMEOUT_MS,
  maxBuffer: number = CCUSAGE_MAX_BUFFER_BYTES,
): Promise<{ json: unknown | null; transient: boolean; timedOut?: boolean }> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer,
      // A single source shouldn't be able to hang the whole run: a hung source
      // gets killed and (if transient) retried once below rather than stalling
      // everything for minutes. The claude/codex fallback passes a longer cap —
      // see CCUSAGE_FALLBACK_TIMEOUT_MS.
      timeout: timeoutMs,
      env: ccusageChildEnv(env),
    });
    if (!stdout) return { json: null, transient: false };
    try {
      return { json: JSON.parse(stdout), transient: false };
    } catch {
      return { json: null, transient: false };
    }
  } catch (err) {
    return {
      json: null,
      transient: isRetryableCcusageFailure(err),
      timedOut: (err as { killed?: boolean } | null)?.killed === true,
    };
  }
}

async function runCcusage(
  cmd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs: number = CCUSAGE_TIMEOUT_MS,
  maxBuffer: number = CCUSAGE_MAX_BUFFER_BYTES,
): Promise<unknown | null> {
  return (await readCcusage(cmd, args, env, timeoutMs, maxBuffer)).json;
}

/** `runCcusage` that also says whether a failed read ran out of time. */
async function readCcusage(
  cmd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs: number = CCUSAGE_TIMEOUT_MS,
  maxBuffer: number = CCUSAGE_MAX_BUFFER_BYTES,
): Promise<{ json: unknown | null; timedOut: boolean }> {
  const startedAt = Date.now();
  let read = await runCcusageOnce(cmd, args, env, timeoutMs, maxBuffer);
  if (read.json === null && read.transient) {
    // One retry on a transient failure so a flaky source stays in the report
    // run-to-run (data consistency) rather than dropping out intermittently. It
    // gets what is left of a long timeout, so a run still ends on schedule.
    const left = Math.max(CCUSAGE_TIMEOUT_MS, timeoutMs - (Date.now() - startedAt));
    read = await runCcusageOnce(cmd, args, env, Math.min(timeoutMs, left), maxBuffer);
  }
  return { json: read.json, timedOut: read.timedOut === true };
}

/**
 * Buffer for a per-session Hermes report: ~560 bytes per session, so 32 MB
 * overflowed at ~60k sessions (long-running gateway/cron profiles).
 */
const HERMES_SESSION_MAX_BUFFER_BYTES = 512 * 1024 * 1024;

/**
 * Every Hermes Agent home on this machine. Hermes keeps one `state.db` per
 * profile: the default home (`$HERMES_HOME`, else `~/.hermes`) and each named
 * profile under `<root>/profiles/<name>/` (`hermes -p <name>`, gateway bots,
 * cron agents). ccusage reads only the one home it is pointed at, so usage in
 * named profiles was silently missing. A HERMES_HOME that is itself a profile
 * dir (`<root>/profiles/<name>`) widens to its root, so every profile is read
 * once whichever one the shell happens to have active.
 */
export function hermesHomes(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const configured = env.HERMES_HOME?.trim() || join(home, ".hermes");
  let root = configured;
  if (basename(dirname(root)) === "profiles") root = dirname(dirname(root));
  const homes = [root];
  let names: string[] = [];
  try {
    names = readdirSync(join(root, "profiles"));
  } catch {
    // profiles/ unreadable (e.g. a shared server's 0711 dir): still read the
    // profile HERMES_HOME names directly.
    if (configured !== root) homes.push(configured);
    return homes;
  }
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue; // profiles/.deleted tombstones
    const dir = join(root, "profiles", name);
    if (existsSync(join(dir, "state.db"))) homes.push(dir);
  }
  return homes;
}

/**
 * One Hermes home's ccusage reports: null when the daily read failed;
 * `sessions` null when only the session-id read failed (no dedupe possible).
 */
export type HermesHomeRead = { daily: unknown; sessions: unknown | null } | null;

/**
 * Merge per-profile Hermes reads into one source's daily entries.
 *
 * - Any failed read drops Hermes from this sync (returns null): a partial sum
 *   would overwrite the stored days inside the resubmit window with a smaller
 *   number, and the next full sync would look like a restated history.
 * - A home whose session ids overlap one already read is skipped. Older Hermes
 *   builds' `profile create --clone-all` copied state.db verbatim, and a
 *   profile dir can be a symlink; reading such a copy would count every shared
 *   session twice (the daily report carries no session ids to dedupe by).
 * - A home whose session-id read failed (only its daily read worked) is still
 *   counted: a huge profile must not make Hermes vanish from every sync, and a
 *   verbatim clone is rare (the realpath check already catches symlinks).
 */
export function mergeHermesReads(
  reads: readonly HermesHomeRead[],
  now: number = Date.now(),
): DailyUsageEntry[] | null {
  const seen = new Set<string>();
  const out: DailyUsageEntry[] = [];
  for (const read of reads) {
    if (read === null) return null;
    if (read.sessions === null) {
      out.push(...mapCcusageDaily("hermes", read.daily, now));
      continue;
    }
    const list = (read.sessions as { sessions?: unknown } | null)?.sessions;
    const ids = (Array.isArray(list) ? list : [])
      .map((s) => (s as { sessionId?: unknown } | null)?.sessionId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    if (ids.some((id) => seen.has(id))) continue;
    for (const id of ids) seen.add(id);
    out.push(...mapCcusageDaily("hermes", read.daily, now));
  }
  return out;
}

/** One ccusage JSON report, or null when the read failed. */
export type CcusageRead = (
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBuffer?: number },
) => Promise<unknown | null>;

/**
 * Read every Hermes home (default + named profiles). With a single home this
 * is the plain `ccusage hermes daily` probe; with profiles, each home's
 * session ids are read too so copied databases are never double counted.
 * Null when a read failed (as opposed to no usage).
 */
export async function collectHermesHomes(
  read: CcusageRead,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<DailyUsageEntry[] | null> {
  const report = (kind: string) => ["hermes", kind, "--json", "--offline"];
  const homes = hermesHomes(env, home);
  const envFor = (dir: string) => ({ ...env, HERMES_HOME: dir });
  if (homes.length === 1) {
    const json = await read(report("daily"), { env: envFor(homes[0]!) });
    return json ? mapCcusageDaily("hermes", json) : null;
  }
  const reads: HermesHomeRead[] = [];
  const realDbs = new Set<string>();
  for (const dir of homes) {
    let realDb: string;
    try {
      realDb = realpathSync(join(dir, "state.db"));
    } catch {
      continue; // no state.db in this home (e.g. only profiles are used)
    }
    if (realDbs.has(realDb)) continue;
    realDbs.add(realDb);
    const daily = await read(report("daily"), { env: envFor(dir) });
    if (!daily) {
      reads.push(null);
      continue;
    }
    const sessions = await read(report("session"), {
      env: envFor(dir),
      timeoutMs: CCUSAGE_AGGREGATE_TIMEOUT_MS,
      maxBuffer: HERMES_SESSION_MAX_BUFFER_BYTES,
    });
    reads.push({ daily, sessions });
  }
  return mergeHermesReads(reads);
}

/**
 * AutoClaw, Z.ai's desktop agent, runs the OpenClaw runtime in its own home
 * (`~/.openclaw-autoclaw/agents/<id>/sessions/*.jsonl`). ccusage's OpenClaw
 * reader only looks there when told to, so AutoClaw usage was never counted.
 * Returns the directory to read, or null when there is nothing to do: no
 * AutoClaw install, or the user's own OPENCLAW_DIR already includes it (the
 * plain `openclaw` pass reads it then, and a second pass would double count).
 */
export function autoclawHome(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string | null {
  const dir = join(home, ".openclaw-autoclaw");
  if (!existsSync(dir)) return null;
  const configured = (env.OPENCLAW_DIR ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {
    // keep the plain path
  }
  for (const d of configured) {
    let r = d;
    try {
      r = realpathSync(d);
    } catch {
      // not a readable path; compare as written
    }
    if (r === real || d === dir) return null;
  }
  return dir;
}

/**
 * AutoClaw's usage, via `ccusage openclaw` pointed at AutoClaw's home and tagged
 * `autoclaw`. Empty when AutoClaw isn't installed; null when the read failed.
 */
export async function collectAutoclaw(
  read: CcusageRead,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<DailyUsageEntry[] | null> {
  const dir = autoclawHome(env, home);
  if (!dir) return [];
  const json = await read(["openclaw", "daily", "--json", "--offline"], {
    env: { ...env, OPENCLAW_DIR: dir },
  });
  return json ? mapCcusageDaily("autoclaw", json) : null;
}

/**
 * Progress callback for the collection pipeline: invoked once per stage with the
 * number of stages completed, the total, and a short label for the stage just
 * started. Drives the CLI's loading bar; optional everywhere else.
 */
export type ProgressFn = (done: number, total: number, label: string) => void;

/**
 * Total number of collection stages: the ccusage sources, plus the fixed extra
 * ticking tasks — sessions, blocks, Cursor, Capy, attribution (5), the native
 * non-ccusage readers cline, roo, continue, devin (VSCODE_AGENTS.length + 2),
 * the tokscale pass (1), and modern Amp CLI/Orbs (1).
 */
export const COLLECT_STAGES = SOURCES.length + 5 + VSCODE_AGENTS.length + 2 + 1 + 1;

/**
 * Modern Amp stores both local threads and cloud Orbs server-side (`amp usage`),
 * whereas `ccusage amp` only reads legacy `~/.local/share/amp/threads/*.json`.
 * Prefer the Amp CLI/cache collector whenever it finds usage so the two stores
 * never double-count; keep `ccusage amp` as fallback for legacy offline installs.
 */
export function selectAmpEntries(
  ampCli: { found: boolean; entries: DailyUsageEntry[] },
  ccusageAmpEntries: DailyUsageEntry[],
): DailyUsageEntry[] {
  if (ampCli.found && ampCli.entries.length > 0) return ampCli.entries;
  return ccusageAmpEntries;
}

/**
 * Devin has two local stores: the default `sessions.db` (SQLite, read by
 * tokscale) and the opt-in `session_store: "files"` per-session `log.jsonl`
 * files (our native reader). Switching to files imports the SQLite sessions,
 * so the same session can exist in both, and the two can't be de-duplicated
 * against each other here. Exactly ONE store is used: the native reader
 * whenever it finds any session log — even if it timed out, because then
 * sending nothing keeps the server's last good day rather than overwriting it
 * with an undercount — and tokscale's SQLite rows on machines with no logs.
 */
export function selectDevinEntries(
  native: Pick<NativeCollectResult, "found" | "timedOut" | "entries" | "permissionDenied">,
  tokscaleEntries: DailyUsageEntry[],
): { native: DailyUsageEntry[]; tokscale: DailyUsageEntry[] } {
  // A reader that threw reports found:false + timedOut:true; it may well have
  // had logs, so treat it as found (send nothing) rather than as "no logs".
  if (native.found || native.timedOut === true) {
    // A scan flagged only because some logs were unreadable still has every
    // readable session's rows; keep them (the flag only guards fingerprints).
    const partialButRead = native.found && native.permissionDenied !== undefined;
    return {
      native: native.timedOut && !partialButRead ? [] : native.entries,
      tokscale: tokscaleEntries.filter((e) => e.tool !== DEVIN_TOOL),
    };
  }
  return { native: [], tokscale: tokscaleEntries };
}

/**
 * A run is AUTHORITATIVE — safe to lower a stored requestCount fingerprint —
 * only when the attribution scan finished AND neither native fingerprint reader
 * bailed. A reader bails either by timing out or by THROWING (its catch-fallback
 * sets `timedOut: true`); both mean its fingerprints are missing for days that
 * may still be submitted from ccusage, so trusting the current scan would emit a
 * zero requestCount that reads as forgery. When not authoritative, the caller
 * runs the partial-run anti-regression guard, which only ever holds/raises a
 * stored fingerprint, never lowers it. A genuinely-empty reader (found:false
 * with no timeout/throw) stays authoritative — it shares ccusage's data source,
 * so "nothing here" is real, not a bailed read.
 */
export function isAuthoritativeScan(
  attributionComplete: boolean,
  ...fingerprintReaders: Array<Pick<NativeCollectResult, "timedOut">>
): boolean {
  return (
    attributionComplete &&
    fingerprintReaders.every((reader) => reader.timedOut !== true)
  );
}

/** Run ccusage for every known source, add Cursor, and merge the results. */
export async function collectAll(
  onProgress?: ProgressFn,
  opts?: { offline?: boolean; background?: boolean },
): Promise<CollectResult> {
  // One budget for every local read of this run. Someone watching a foreground
  // run gets a longer one than the 15-minute background sync.
  const budgetMs = readBudgetMs(process.env, { background: opts?.background ?? false });
  // Freshen the pricing table BEFORE any reader prices an entry (24h disk
  // cache, ~5s network cap on a cold day, silent fallback to the baked
  // snapshot). This is what keeps costUSD current on already-installed CLIs.
  // In offline mode (`--local`) force the baked table so we make NO network
  // request — the "fully offline" promise must hold literally.
  await loadLivePricing(
    opts?.offline
      ? { ...process.env, WHOBURNEDMORE_PRICING_OFFLINE: "1" }
      : process.env,
  ).catch(() => {});

  const { cmd, prefixArgs } = resolveCcusageBin();
  const read: CcusageRead = (args, o) =>
    runCcusage(cmd, [...prefixArgs, ...args], o?.env, o?.timeoutMs, o?.maxBuffer);
  let done = 0;
  // Each task bumps the bar as it finishes. Because everything runs at once,
  // stages complete out of order — the bar tracks the count, not the sequence.
  const tick = () => onProgress?.(++done, COLLECT_STAGES, "");

  // Independent work overlaps, but per-source ccusage children use a small
  // worker pool. The old all-at-once pass could reserve hundreds of MiB of output
  // buffers and saturate disk on a large corpus; the cap keeps latency low without
  // destabilizing the host.
  // Native readers for the two primary agents (Claude Code, Codex). Claude's
  // reader wins when it finds transcripts. Codex's file-local reader is used
  // only for scan-completeness diagnostics; its rows are never published because
  // only the ccusage source task is replay-aware across parent/child rollouts.
  // A THROW here is a bailed scan, not "no data" — the reader may have crashed
  // mid-parse on a day ccusage can still read, so its fingerprint is missing for
  // days that DO get submitted. Mark it like a timeout (`timedOut: true`) so the
  // anti-regression guard below treats the run as partial and re-attaches the
  // last-good requestCount instead of emitting a zero that reads as forgery.
  const nativeClaudeTask = collectClaudeNative(process.env, { budgetMs }).catch(
    (): NativeCollectResult => ({
      entries: [],
      found: false,
      filesScanned: 0,
      timedOut: true,
      incomplete: { filesReady: 0, filesTotal: 0, outOfTime: false, failed: [] },
    }),
  );
  const nativeCodexTask = collectCodexNative(process.env, { budgetMs }).catch(
    () =>
      ({ entries: [], found: false, filesScanned: 0, timedOut: true }) as NativeCollectResult,
  );

  const sourceTasks = mapConcurrent(
    SOURCES,
    CCUSAGE_MAX_CONCURRENCY,
    async (source) => {
      // claude/codex are scanned by the native readers above, so ccusage is not
      // probed concurrently here. Racing both readers over a multi-GB corpus
      // caused timeouts. The deferred phase conditionally backs up Claude and
      // always performs Codex's authoritative replay-aware read after contention
      // has ended. This stage's tick tracks the native scan in flight.
      if (NATIVE_COVERED_SOURCES.has(source)) {
        await (source === "claude" ? nativeClaudeTask : nativeCodexTask);
        tick();
        return { source, mapped: [] as DailyUsageEntry[] };
      }
      const args = [...prefixArgs, source, "daily", "--json", "--offline"];
      if (source === "autoclaw") {
        const mapped = (await collectAutoclaw(read)) ?? [];
        tick();
        return { source, mapped };
      }
      if (source === "hermes") {
        // One ccusage pass per Hermes profile; distinct stores, so rows that
        // share (date, model) are summed by dedupeDaily.
        const mapped = (await collectHermesHomes(read)) ?? [];
        tick();
        return { source, mapped };
      }
      const json = await runCcusage(cmd, args);
      tick();
      return { source, mapped: json ? mapCcusageDaily(source, json) : [] };
    },
  );

  // Conversation-level rows are never uploaded (identifiers stay on this
  // machine and the server no longer returns them), so the all-agent
  // `ccusage session` pass — which re-reads every transcript, up to 180s per
  // run — is skipped. Its stage still ticks so the progress bar stays calibrated.
  // Blocks power "peak hours".
  const sessionTask = Promise.resolve().then(() => {
    tick();
    return [] as SessionEntry[];
  });
  let blocksUnavailable = false;
  const blockTask = runCcusage(
    cmd,
    [...prefixArgs, "blocks", "--json", "--offline"],
    undefined,
    CCUSAGE_AGGREGATE_TIMEOUT_MS,
  ).then((json) => {
    tick();
    blocksUnavailable = json === null;
    return json ? mapCcusageBlocks(json) : [];
  });
  // Cursor isn't a ccusage source — pull it from the local Cursor session +
  // dashboard API (best effort; no-op if Cursor isn't installed/signed in).
  const cursorTask = collectCursor({ offline: opts?.offline }).then((c) => {
    tick();
    return c;
  });
  // Capy bills server-side, so it keeps no local log: its rows come from the
  // organization's usage API. A no-op without CAPY_API_KEY (like an agent that
  // isn't installed), no request at all under `--local`, and a failure
  // contributes nothing instead of failing the sync or sending a short day.
  const capyTask = collectCapyNative({ offline: opts?.offline })
    .catch(() => ({ entries: [] as DailyUsageEntry[], found: false, timedOut: true }))
    .then((r) => {
      tick();
      return r;
    });
  // Tool/skill/subagent rollups from Claude Code transcripts (ccusage can't see
  // these). Async + yielding, so the loading bar keeps moving while it scans.
  // Per-session message counts join onto the session rollups by sessionId
  // (ccusage's session id is the transcript uuid).
  const attributionTask = collectAttribution(process.env, { budgetMs }).then((a) => {
    tick();
    return a;
  });
  // Non-ccusage native readers for the Cline-lineage VS Code agents (Cline, Roo)
  // and Continue.dev. Best effort like cursor: a no-op (found:false) when the
  // agent isn't installed, and they emit the same anti-fraud requestCount the
  // other native readers do.
  // A throw from one of these must not reject the Promise.all below (that
  // failed the WHOLE sync, so no tool's usage was submitted). Treat it like a
  // bailed scan: no rows from that reader, and a non-authoritative run.
  const bailed = (): NativeCollectResult => ({
    entries: [],
    found: false,
    filesScanned: 0,
    timedOut: true,
  });
  const vscodeTasks = VSCODE_AGENTS.map((a) =>
    collectVscodeAgent({ tool: a.tool, extIds: a.extIds, budgetMs })
      .catch(bailed)
      .then((r) => {
        tick();
        return { tool: a.tool, result: r };
      }),
  );
  const continueTask = collectContinue({ budgetMs })
    .catch(bailed)
    .then((r) => {
      tick();
      return r;
    });
  // Agents only tokscale can read (Devin, Zed, Kiro, Crush, Augment, Junie, …):
  // one offline `tokscale graph` pass restricted to clients no other reader
  // covers. Best effort — a no-op when tokscale isn't installed for this
  // platform, and a failure or timeout contributes nothing.
  const devinTask = collectDevinNative({ budgetMs })
    .catch(bailed)
    .then((r) => {
      tick();
      return r;
    });
  const tokscaleTask = collectTokscaleExtras()
    .catch(() => ({ entries: [] as DailyUsageEntry[], ran: false, timedOut: false }))
    .then((r) => {
      tick();
      return r;
    });
  // Modern Amp (local threads + cloud Orbs) via cached `amp usage --details`.
  const ampTask = collectAmp({ offline: opts?.offline })
    .catch(() => ({ entries: [] as DailyUsageEntry[], found: false }))
    .then((r) => {
      tick();
      return r;
    });

  const [
    sourceResults,
    sessions,
    blocks,
    cursor,
    attribution,
    nativeClaude,
    nativeCodex,
    vscodeResults,
    continueResult,
    devinResult,
    tokscaleExtras,
    ampResult,
    capyResult,
  ] = await Promise.all([
    sourceTasks,
    sessionTask,
    blockTask,
    cursorTask,
    attributionTask,
    nativeClaudeTask,
    nativeCodexTask,
    Promise.all(vscodeTasks),
    continueTask,
    devinTask,
    tokscaleTask,
    ampTask,
    capyTask,
  ]);

  const native = { claude: nativeClaude, codex: nativeCodex };

  // Deferred ccusage pass for natively-scanned sources, only after the parallel
  // phase so it gets the machine to itself. It conditionally rescues Claude and
  // always supplies Codex's authoritative replay-aware rows. The longer native
  // budget keeps a heavy corpus from silently disappearing from the payload.
  const fallbacks = new Map<string, DailyUsageEntry[]>();
  let codexReplayReadSucceeded = false;
  let incompleteCodex: IncompleteCodexRead | undefined;
  for (const source of ccusageFallbackSources(native)) {
    const { json, timedOut } = await readCcusage(
      cmd,
      [...prefixArgs, source, "daily", "--json", "--offline"],
      // For Claude, force ccusage to scan both config roots (dual-dir hardening).
      source === "claude" ? ccusageClaudeEnv() : undefined,
      Math.max(source === "codex" ? CODEX_READ_TIMEOUT_MS : CCUSAGE_FALLBACK_TIMEOUT_MS, budgetMs),
    );
    if (source === "codex") {
      codexReplayReadSucceeded = json !== null;
      // Only a gap if there is something to read. A missing ccusage build has
      // its own notice (ccusageProblem).
      const hasSessions = nativeCodex.found || nativeCodex.timedOut === true;
      if (json === null && hasSessions && ccusageProblem() === null) incompleteCodex = { timedOut };
    }
    fallbacks.set(source, json ? mapCcusageDaily(source, json) : []);
  }
  const codexReplayEntries = fallbacks.get("codex") ?? [];
  const replayCorrection = codexReplayCorrectionMetadata(
    nativeCodex,
    codexReplayEntries,
    codexReplayReadSucceeded,
  );

  const entries: DailyUsageEntry[] = [];
  const toolsFound: string[] = [];
  // Re-assemble in SOURCES order so the "from claude, codex, …" line stays stable.
  // Claude prefers native, Codex prefers replay-aware ccusage, and every other
  // source keeps ccusage's mapped entries (see selectSourceEntries).
  for (const { source, mapped } of sourceResults) {
    const chosen =
      source === AMP_TOOL
        ? selectAmpEntries(ampResult, mapped)
        : selectSourceEntries(source, fallbacks.get(source) ?? mapped, native);
    if (chosen.length > 0) {
      entries.push(...chosen);
      toolsFound.push(source);
    }
  }
  if (capyResult.found && capyResult.entries.length > 0) {
    entries.push(...capyResult.entries);
    toolsFound.push(CAPY_TOOL);
  }
  if (cursor.found) {
    entries.push(...cursor.entries);
    blocks.push(...cursor.blocks);
    // One Cursor sign-in can carry two products: Cursor itself and Grok Bot
    // (tool "grokbot", split by model id in mapCursorEvents).
    for (const tool of new Set(cursor.entries.map((e) => e.tool))) toolsFound.push(tool);
  }
  // Cline / Roo (VS Code globalStorage tasks) and Continue.dev — additive; each
  // no-ops when its agent isn't present.
  for (const { tool, result } of vscodeResults) {
    if (result.found && result.entries.length > 0) {
      entries.push(...result.entries);
      toolsFound.push(tool);
    }
  }
  if (continueResult.found && continueResult.entries.length > 0) {
    entries.push(...continueResult.entries);
    toolsFound.push("continue");
  }
  const devin = selectDevinEntries(devinResult, tokscaleExtras.entries);
  if (devin.native.length > 0) {
    entries.push(...devin.native);
    toolsFound.push(DEVIN_TOOL);
  }
  if (devin.tokscale.length > 0) {
    entries.push(...devin.tokscale);
    for (const tool of new Set(devin.tokscale.map((e) => e.tool)))
      if (!toolsFound.includes(tool)) toolsFound.push(tool);
  }

  const { tools, skills, agent, sessionMessages, complete } = attribution;
  onProgress?.(COLLECT_STAGES, COLLECT_STAGES, "");

  const localSessions = dedupeSessions(sessions).map((s) => {
    const messageCount = sessionMessages.get(s.sessionId);
    return {
      ...s,
      ...(messageCount ? { messageCount } : {}),
    };
  });
  const dedupedSessions = sanitizeSessions(localSessions);

  // Every provider/log format is local-untrusted. Quarantine malformed numeric
  // rows individually and pseudonymize content-shaped labels BEFORE any
  // cross-source arithmetic, so one corrupt transcript cannot poison a valid
  // all-agent sync or leak transcript text as a model/tool dimension.
  const boundaryEntries = sanitizeDailyEntries(entries);
  const boundaryAgent = sanitizeAgentStat(agent);

  // Re-attach last-good provenance so a partial/timed-out run never regresses a
  // day's requestCount fingerprint (or the agent rollup) below a value a prior
  // run already established. "Full snapshot" here is conservative: the
  // attribution scan finished AND neither native reader bailed — if either
  // scan bailed, treat the run as partial so the anti-regression guard engages.
  const scanComplete = isAuthoritativeScan(
    complete,
    nativeClaude,
    nativeCodex,
    ...vscodeResults.map(({ result }) => result),
    continueResult,
    devinResult,
  );
  const storePath = provenanceStorePath();
  const reconciled = reconcileProvenance(
    dedupeDaily(boundaryEntries),
    boundaryAgent,
    scanComplete,
    loadProvenanceStore(storePath),
  );
  const reconciledEntries = sanitizeDailyEntries(reconciled.entries);
  saveProvenanceStore(storePath, reconciled.store);

  const cappedEntries = capByTokens(reconciledEntries, 20000, entryTokens);
  // A capped payload is not a full Codex scope. Never pair it with destructive
  // correction authority: the API could otherwise mistake locally omitted
  // low-token model rows for stale legacy rows and delete them.
  const payloadReplayCorrection =
    boundaryEntries.length === entries.length &&
    reconciledEntries.length === reconciled.entries.length &&
    cappedEntries.length === reconciledEntries.length
      ? replayCorrection
      : { tombstoneDates: [], priorScopes: [] };
  const safeReplayScopes = sanitizeCodexReplayScopes(
    payloadReplayCorrection.priorScopes,
  );
  const safeReplayDates = new Set(safeReplayScopes.map((scope) => scope.date));

  return {
    // Cap each array to the server's accepted maximum (the shared SubmitPayload
    // schema: entries ≤ 20000, sessions/blocks ≤ 10000), keeping the
    // highest-token rows. Without this, a power user with >10000 distinct sessions
    // would have their ENTIRE submit rejected with a 400 instead of a capped one.
    // tools/skills are already bounded upstream (attribution caps).
    entries: cappedEntries,
    codexReplayTombstoneDates: payloadReplayCorrection.tombstoneDates.filter(
      (date) => safeReplayDates.has(date),
    ),
    codexReplayPriorScopes: safeReplayScopes,
    sessions: capByTokens(dedupedSessions, 10000, entryTokens),
    blocks: capByTokens(
      dedupeBlocks(sanitizeBlocks(blocks)),
      10000,
      (b) => b.totalTokens,
    ),
    toolsFound,
    tools: sanitizeToolStats(tools),
    skills: sanitizeSkillStats(skills),
    agent: sanitizeAgentStat(reconciled.agent),
    attributionComplete: complete,
    ...(nativeClaude.permissionDenied
      ? { unreadableClaudeFiles: nativeClaude.permissionDenied }
      : {}),
    // A partial Claude total is never submitted: the server rewrites recent days
    // with whatever arrives, so it would replace correct numbers with lower ones.
    // Say so instead, unless ccusage managed to read the whole history.
    ...(nativeClaude.incomplete && !fallbacks.get("claude")?.length
      ? { incompleteClaude: nativeClaude.incomplete }
      : {}),
    ...(incompleteCodex ? { incompleteCodex } : {}),
    ...(blocksUnavailable ? { blocksUnavailable } : {}),
  };
}
