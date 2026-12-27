import { chmod, mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  accumulatorToResult,
  attributedCodexToolName,
  collectAttribution,
  countRecord,
  createAccumulator,
  createCodexContext,
  createFileContext,
  listTranscripts,
  parseClaudeAttrFile,
  processCodexRecord,
  processRecord,
  streamAttrFile,
} from "../src/attribution.js";

const assistant = (over: Record<string, unknown> = {}) => ({
  type: "assistant",
  cwd: "/home/dev/project-alpha",
  sessionId: "sess-1",
  isSidechain: false,
  message: {
    role: "assistant",
    model: "claude-opus-4-8",
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 40,
    },
    content: [{ type: "text", text: "ok" }],
  },
  ...over,
});

describe("countRecord", () => {
  it("counts tool_use names in an assistant message", () => {
    const tools = new Map<string, number>();
    const skills = new Map<string, number>();
    countRecord(
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "ok" },
            { type: "tool_use", name: "Bash", input: { command: "ls" } },
            { type: "tool_use", name: "Read" },
            { type: "tool_use", name: "mcp__playwright__browser_navigate" },
          ],
        },
      },
      tools,
      skills,
    );
    expect(tools.get("Bash")).toBe(1);
    expect(tools.get("Read")).toBe(1);
    expect(tools.get("mcp__playwright__browser_navigate")).toBe(1);
  });

  it("accumulates across records and counts attributionSkill", () => {
    const tools = new Map<string, number>();
    const skills = new Map<string, number>();
    const rec = (skill: string) => ({
      attributionSkill: skill,
      message: { content: [{ type: "tool_use", name: "Bash" }] },
    });
    countRecord(rec("ultragoal:goal"), tools, skills);
    countRecord(rec("ultragoal:goal"), tools, skills);
    countRecord(rec("superpowers:brainstorming"), tools, skills);
    expect(tools.get("Bash")).toBe(3);
    expect(skills.get("ultragoal:goal")).toBe(2);
    expect(skills.get("superpowers:brainstorming")).toBe(1);
  });

  it("ignores records with no content or bad shapes", () => {
    const tools = new Map<string, number>();
    const skills = new Map<string, number>();
    countRecord(null, tools, skills);
    countRecord({ type: "user" }, tools, skills);
    countRecord({ message: { content: "nope" } }, tools, skills);
    countRecord({ message: { content: [{ type: "text" }] } }, tools, skills);
    expect(tools.size).toBe(0);
    expect(skills.size).toBe(0);
  });
});

describe("processRecord — subagent vs main split", () => {
  it("counts subagent messages + tokens separately from the total", () => {
    const acc = createAccumulator();
    const ctx = createFileContext();
    processRecord(assistant(), acc, ctx); // main
    processRecord(assistant({ isSidechain: true }), acc, ctx); // subagent
    processRecord(assistant({ isSidechain: true }), acc, ctx); // subagent
    const { agent } = accumulatorToResult(acc);
    expect(agent.messageCount).toBe(3);
    expect(agent.subagentMessages).toBe(2);
    expect(agent.totalTokens).toBe(600);
    expect(agent.subagentTokens).toBe(400);
  });
});

describe("processRecord — human-sent message count", () => {
  const userMsg = (over: Record<string, unknown> = {}) => ({
    type: "user",
    isSidechain: false,
    message: { role: "user", content: [{ type: "text", text: "fix the bug" }] },
    ...over,
  });

  it("counts only genuine human prompts (not tool results, sidechain, meta, or system reminders)", () => {
    const acc = createAccumulator();
    const ctx = createFileContext();
    processRecord(userMsg(), acc, ctx); // ✓ real prompt
    processRecord(userMsg({ message: { role: "user", content: "plain string prompt" } }), acc, ctx); // ✓ string content
    processRecord(userMsg({ isSidechain: true }), acc, ctx); // ✗ subagent's injected prompt
    processRecord(userMsg({ isMeta: true }), acc, ctx); // ✗ meta/injected turn
    processRecord(
      userMsg({ message: { role: "user", content: [{ type: "text", text: "<system-reminder>do x</system-reminder>" }] } }),
      acc,
      ctx,
    ); // ✗ system reminder
    processRecord(
      userMsg({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] } }),
      acc,
      ctx,
    ); // ✗ tool result turn (no human text)
    const { agent } = accumulatorToResult(acc);
    expect(agent.userMessageCount).toBe(2);
  });
});

describe("processRecord — message counts per session", () => {
  it("counts assistant messages overall and per sessionId", () => {
    const acc = createAccumulator();
    const ctx = createFileContext();
    processRecord(assistant({ sessionId: "a" }), acc, ctx);
    processRecord(assistant({ sessionId: "a" }), acc, ctx);
    processRecord(assistant({ sessionId: "b" }), acc, ctx);
    const { agent, sessionMessages } = accumulatorToResult(acc);
    expect(agent.messageCount).toBe(3);
    expect(sessionMessages.get("a")).toBe(2);
    expect(sessionMessages.get("b")).toBe(1);
  });
});

describe("processRecord — tool reliability (errors by tool_use_id)", () => {
  it("attributes a tool_result error to the tool that issued it", () => {
    const acc = createAccumulator();
    const ctx = createFileContext();
    // assistant issues two Bash calls + one Read.
    processRecord(
      assistant({
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "t1", name: "Bash" },
            { type: "tool_use", id: "t2", name: "Bash" },
            { type: "tool_use", id: "t3", name: "Read" },
          ],
        },
      }),
      acc,
      ctx,
    );
    // user returns: t1 errored, t2 ok, t3 ok.
    processRecord(
      {
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", is_error: true },
            { type: "tool_result", tool_use_id: "t2", is_error: false },
            { type: "tool_result", tool_use_id: "t3", is_error: false },
          ],
        },
      },
      acc,
      ctx,
    );
    const { tools } = accumulatorToResult(acc);
    const bash = tools.find((t) => t.name === "Bash")!;
    const read = tools.find((t) => t.name === "Read")!;
    expect(bash.count).toBe(2);
    expect(bash.errors).toBe(1);
    // Read had no error → omits the errors field (legacy-shaped).
    expect(read.count).toBe(1);
    expect(read.errors).toBeUndefined();
  });
});

describe("processCodexRecord — Codex rollout attribution", () => {
  it("counts tool calls and splits turn tokens (never reads cwd)", () => {
    const acc = createAccumulator();
    const ctx = createCodexContext();
    // session_meta carries cwd + model, which we deliberately ignore now.
    processCodexRecord(
      { type: "session_meta", payload: { cwd: "/home/dev/project-beta", model: "gpt-5.3-codex" } },
      acc,
      ctx,
    );
    // two tool calls this turn
    processCodexRecord(
      { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c1" } },
      acc,
      ctx,
    );
    processCodexRecord(
      { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c2" } },
      acc,
      ctx,
    );
    // token_count closes the turn: 200 total tokens
    processCodexRecord(
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 120,
              cached_input_tokens: 30,
              output_tokens: 40,
              reasoning_output_tokens: 10,
              total_tokens: 200,
            },
          },
        },
      },
      acc,
      ctx,
    );
    const { tools, agent } = accumulatorToResult(acc);
    const exec = tools.find((t) => t.name === "exec_command")!;
    expect(exec.count).toBe(2);
    expect(exec.tokens).toBe(200); // 2 calls × 100 (200 split across the two)
    expect(agent.messageCount).toBe(1);
    expect(agent.totalTokens).toBe(200);
    expect(agent.subagentMessages).toBe(0); // Codex has no subagent concept
  });

  it("ignores token_count records with no usage and bad shapes", () => {
    const acc = createAccumulator();
    const ctx = createCodexContext();
    processCodexRecord(null, acc, ctx);
    processCodexRecord({ type: "event_msg", payload: { type: "token_count", info: null } }, acc, ctx);
    processCodexRecord({ type: "response_item", payload: { type: "message" } }, acc, ctx);
    const { tools, agent } = accumulatorToResult(acc);
    expect(tools.length).toBe(0);
    expect(agent.totalTokens).toBe(0);
  });

  const tokenCount = (total: number) => ({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: { total_tokens: total } },
    },
  });

  it("attributes a Codex MCP function_call under mcp__server__tool once", () => {
    const acc = createAccumulator();
    const ctx = createCodexContext();
    processCodexRecord(
      {
        type: "response_item",
        payload: {
          type: "function_call",
          name: "js",
          namespace: "mcp__cua_repl",
          call_id: "c1",
        },
      },
      acc,
      ctx,
    );
    processCodexRecord(tokenCount(200), acc, ctx);
    const { tools } = accumulatorToResult(acc);
    expect(tools).toEqual([
      { name: "mcp__cua_repl__js", count: 1, tokens: 200 },
    ]);
    expect(tools.find((t) => t.name === "js")).toBeUndefined();
  });

  it("keeps non-MCP Codex tool names unchanged", () => {
    const acc = createAccumulator();
    const ctx = createCodexContext();
    const calls: Array<Record<string, unknown>> = [
      { type: "function_call", name: "exec", call_id: "c1" },
      { type: "custom_tool_call", name: "apply_patch", call_id: "c2" },
      { type: "function_call", name: "sleep", namespace: "clock", call_id: "c3" },
      {
        type: "function_call",
        name: "mcp__github__search_code",
        namespace: "mcp__github",
        call_id: "c4",
      },
      { type: "function_call", name: "exec_command", namespace: "", call_id: "c5" },
      { type: "function_call", name: "shell", namespace: 12, call_id: "c6" },
    ];
    for (const payload of calls) {
      processCodexRecord({ type: "response_item", payload }, acc, ctx);
    }
    processCodexRecord(tokenCount(600), acc, ctx);
    const { tools } = accumulatorToResult(acc);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual([
      "apply_patch",
      "exec",
      "exec_command",
      "mcp__github__search_code",
      "shell",
      "sleep",
    ]);
    for (const name of Object.keys(byName)) {
      expect(byName[name]).toMatchObject({ count: 1, tokens: 100 });
    }
    expect(tools.reduce((sum, t) => sum + t.count, 0)).toBe(6);
    expect(tools.reduce((sum, t) => sum + (t.tokens ?? 0), 0)).toBe(600);
  });
});

describe("attributedCodexToolName", () => {
  it("rebuilds mcp__server__tool and avoids double-prefixing", () => {
    expect(attributedCodexToolName("js", "mcp__cua_repl")).toBe("mcp__cua_repl__js");
    expect(attributedCodexToolName("mcp__cua_repl__js", "mcp__cua_repl")).toBe(
      "mcp__cua_repl__js",
    );
    expect(attributedCodexToolName("mcp__cua_repl__js", "mcp__other")).toBe(
      "mcp__cua_repl__js",
    );
    expect(attributedCodexToolName("sleep", "clock")).toBe("sleep");
    expect(attributedCodexToolName("exec", undefined)).toBe("exec");
    expect(attributedCodexToolName("exec", "")).toBe("exec");
    expect(attributedCodexToolName("exec", "   ")).toBe("exec");
    expect(attributedCodexToolName("exec", null)).toBe("exec");
  });
});

describe("processRecord — per-tool / per-skill token burn", () => {
  it("splits a turn's tokens across its tool calls and sums skill tokens", () => {
    const acc = createAccumulator();
    const ctx = createFileContext();
    // 200 tokens this turn (100+50+10+40), two tool_use blocks → 100 each.
    processRecord(
      assistant({
        attributionSkill: "ultragoal:goal",
        message: {
          role: "assistant",
          model: "claude-opus-4-8",
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_creation_input_tokens: 10,
            cache_read_input_tokens: 40,
          },
          content: [
            { type: "tool_use", name: "Bash", id: "t1" },
            { type: "tool_use", name: "Read", id: "t2" },
          ],
        },
      }),
      acc,
      ctx,
    );
    const { tools, skills } = accumulatorToResult(acc);
    const bash = tools.find((t) => t.name === "Bash");
    const read = tools.find((t) => t.name === "Read");
    expect(bash).toMatchObject({ count: 1, tokens: 100 });
    expect(read).toMatchObject({ count: 1, tokens: 100 });
    // The skill on that record gets the full 200-token turn.
    expect(skills.find((s) => s.name === "ultragoal:goal")).toMatchObject({
      count: 1,
      tokens: 200,
    });
  });
});

describe("collectAttribution transcript roots", () => {
  it("scans every comma-separated CLAUDE_CONFIG_DIR root, like the usage reader", async () => {
    const root = await mkdtemp(join(tmpdir(), "wbm-attr-roots-"));
    try {
      const line = (tool: string) =>
        JSON.stringify({
          type: "assistant",
          sessionId: `s-${tool}`,
          message: { role: "assistant", content: [{ type: "tool_use", name: tool }] },
        }) + "\n";
      for (const [dir, tool] of [["a", "Bash"], ["b", "Read"]] as const) {
        await mkdir(join(root, dir, "projects", "p"), { recursive: true });
        await writeFile(join(root, dir, "projects", "p", "t.jsonl"), line(tool));
      }
      // HOME points at an empty dir: nothing outside the configured roots counts.
      const env = {
        HOME: join(root, "home"),
        CLAUDE_CONFIG_DIR: `${join(root, "a")},${join(root, "b")}`,
        CODEX_HOME: join(root, "codex"),
        WHOBURNEDMORE_CONFIG_DIR: join(root, "cfg"),
      } as NodeJS.ProcessEnv;
      const result = await collectAttribution(env);
      expect(result.tools.map((t) => t.name).sort()).toEqual(["Bash", "Read"]);
      expect(result.complete).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("processRecord — one API response written as several lines", () => {
  // Claude Code writes thinking, text and each tool_use of ONE response as
  // separate lines that all repeat the response's usage block.
  const line = (blocks: unknown[], over: Record<string, unknown> = {}, output = 50) =>
    assistant({
      requestId: "req_1",
      message: {
        id: "msg_1",
        role: "assistant",
        model: "claude-opus-4-8",
        usage: { input_tokens: 100, output_tokens: output, cache_creation_input_tokens: 10, cache_read_input_tokens: 40 },
        content: blocks,
      },
      ...over,
    });

  it("counts the response once and splits its tokens across all its tool calls", () => {
    const acc = createAccumulator();
    const ctx = createFileContext();
    processRecord(line([{ type: "thinking", thinking: "…" }], { attributionSkill: "ultragoal:goal" }), acc, ctx);
    processRecord(line([{ type: "tool_use", name: "Bash", id: "t1" }], { attributionSkill: "ultragoal:goal" }), acc, ctx);
    processRecord(line([{ type: "tool_use", name: "Read", id: "t2" }], { attributionSkill: "ultragoal:goal" }), acc, ctx);
    // A resumed copy of the same line in the same file adds nothing.
    processRecord(line([{ type: "tool_use", name: "Read", id: "t2" }]), acc, ctx);
    const { tools, skills, agent, sessionMessages } = accumulatorToResult(acc);
    expect(agent.messageCount).toBe(1);
    expect(agent.totalTokens).toBe(200);
    expect(sessionMessages.get("sess-1")).toBe(1);
    expect(tools.find((t) => t.name === "Bash")).toMatchObject({ count: 1, tokens: 100 });
    expect(tools.find((t) => t.name === "Read")).toMatchObject({ count: 1, tokens: 100 });
    expect(skills.find((s) => s.name === "ultragoal:goal")).toMatchObject({ count: 1, tokens: 200 });
  });

  it("takes the largest usage seen when a later line of the response reports more output", () => {
    const acc = createAccumulator();
    const ctx = createFileContext();
    processRecord(line([{ type: "tool_use", name: "Bash", id: "t1" }], { isSidechain: true }, 1), acc, ctx);
    processRecord(line([{ type: "text", text: "done" }], { isSidechain: true }, 250), acc, ctx);
    const { tools, agent } = accumulatorToResult(acc);
    expect(agent).toMatchObject({ messageCount: 1, totalTokens: 400, subagentMessages: 1, subagentTokens: 400 });
    expect(tools.find((t) => t.name === "Bash")).toMatchObject({ count: 1, tokens: 400 });
  });

  it("still matches tool errors to a tool_use recorded on a keyed line", () => {
    const acc = createAccumulator();
    const ctx = createFileContext();
    processRecord(line([{ type: "tool_use", name: "Bash", id: "t9" }]), acc, ctx);
    processRecord(
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t9", is_error: true }] } },
      acc,
      ctx,
    );
    expect(accumulatorToResult(acc).tools.find((t) => t.name === "Bash")).toMatchObject({ errors: 1 });
  });
});

describe("listTranscripts", () => {
  it("keeps the NEWEST files when over the cap, even when readdir lists the oldest first", async () => {
    const root = await mkdtemp(join(tmpdir(), "wbm-attr-list-"));
    try {
      // Codex layout: sessions/YYYY/MM/DD sorts oldest first.
      const days = ["2026/01/01", "2026/06/01", "2026/12/01"];
      for (const [i, day] of days.entries()) {
        const dir = join(root, ...day.split("/"));
        await mkdir(dir, { recursive: true });
        const file = join(dir, "rollout.jsonl");
        await writeFile(file, "{}\n");
        const t = new Date(2026, i * 5, 1);
        await utimes(file, t, t);
      }
      const capped = listTranscripts(root, 2);
      expect(capped.truncated).toBe(true);
      expect(capped.files.map((f) => f.slice(root.length + 1, root.length + 11))).toEqual(["2026/12/01", "2026/06/01"]);
      expect(listTranscripts(root, 5).truncated).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("collectAttribution partial scans", () => {
  const canDenyRead = process.platform !== "win32" && process.getuid?.() !== 0;
  it.skipIf(!canDenyRead)("reports an incomplete snapshot when a transcript can't be read", async () => {
    const root = await mkdtemp(join(tmpdir(), "wbm-attr-skip-"));
    const project = join(root, "claude", "projects", "p");
    await mkdir(project, { recursive: true });
    const line = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] } }) + "\n";
    await writeFile(join(project, "ok.jsonl"), line);
    const locked = join(project, "locked.jsonl");
    await writeFile(locked, line);
    await chmod(locked, 0o000);
    try {
      const result = await collectAttribution({
        HOME: join(root, "home"),
        CLAUDE_CONFIG_DIR: join(root, "claude"),
        CODEX_HOME: join(root, "codex"),
        WHOBURNEDMORE_CONFIG_DIR: join(root, "cfg"),
      } as NodeJS.ProcessEnv);
      expect(result.tools.map((t) => t.name)).toEqual(["Bash"]);
      expect(result.complete).toBe(false);
    } finally {
      await chmod(locked, 0o600).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("streamAttrFile (transcripts too large to read whole)", () => {
  it("produces the same rollup as the whole-file parser, dropping only an oversized line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wbm-attr-stream-"));
    try {
      const tool = (id: string) => assistant({
        requestId: `req-${id}`,
        message: {
          ...assistant().message,
          id: `msg-${id}`,
          content: [{ type: "tool_use", id: `tu-${id}`, name: "Read", input: {} }],
        },
      });
      const lines = [tool("a"), tool("b"), tool("b"), assistant({ isSidechain: true })]
        .map((r) => JSON.stringify(r));
      const content = `${lines.join("\n")}\n`;
      const path = join(dir, "s.jsonl");
      await writeFile(path, content);
      const streamed = await streamAttrFile(path, "claude", Date.now() + 10_000);
      expect(streamed).toEqual({ ok: true, items: parseClaudeAttrFile(content) });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
