// Install the packed CLI and run it on a real pseudo-terminal: `--dry-run` on a
// wide and a phone-sized window, against synthetic usage in a throwaway home.
// usage: node scripts/smoke-terminal.mjs <directory with node-pty installed>
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pty = createRequire(join(resolve(process.argv[2]), "package.json"))("node-pty");
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "wbm-terminal-")));
const home = join(temp, "home");
const app = join(temp, "app");
mkdirSync(home);
mkdirSync(app);

const tarball = execSync(`npm pack --silent --pack-destination "${temp}"`, { cwd: root, encoding: "utf8" })
  .trim().split(/\r?\n/).pop();
execSync(`npm install --no-audit --no-fund --prefix "${app}" "${join(temp, tarball)}"`, { stdio: "inherit" });
const cli = join(app, "node_modules", "whoburnedmore", "dist", "index.js");

const yesterday = new Date(Date.now() - 86_400_000).toISOString();
const lines = (rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const claudeDir = join(home, ".claude", "projects", "demo");
mkdirSync(claudeDir, { recursive: true });
writeFileSync(join(claudeDir, "11111111-1111-4111-8111-111111111111.jsonl"), lines([{
  type: "assistant", isSidechain: false, timestamp: yesterday, requestId: "req_1",
  message: {
    id: "msg_1", role: "assistant", model: "claude-opus-4-8",
    usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000 },
  },
}]));
const codexId = "22222222-2222-4222-8222-222222222222";
const codexDir = join(home, ".codex", "sessions", ...yesterday.slice(0, 10).split("-"));
const usage = { input_tokens: 400, cached_input_tokens: 100, output_tokens: 200, reasoning_output_tokens: 0, total_tokens: 600 };
mkdirSync(codexDir, { recursive: true });
writeFileSync(join(codexDir, `rollout-${yesterday.slice(0, 19).replaceAll(":", "-")}-${codexId}.jsonl`), lines([
  { timestamp: yesterday, type: "session_meta", payload: { id: codexId, timestamp: yesterday, cwd: "/demo", model_provider: "openai" } },
  { timestamp: yesterday, type: "turn_context", payload: { cwd: "/demo", model: "gpt-5-codex" } },
  { timestamp: yesterday, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: usage, last_token_usage: usage } } },
]));

const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, "AppData", "Roaming"),
  LOCALAPPDATA: join(home, "AppData", "Local"),
  WHOBURNEDMORE_CONFIG_DIR: join(home, "config"),
  // --dry-run never submits; a dead loopback address makes sure of it.
  WHOBURNEDMORE_API: "http://127.0.0.1:9",
};
for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"]) delete env[name];

function dryRun(cols) {
  return new Promise((done) => {
    const child = pty.spawn(process.execPath, [cli, "--dry-run"], { cols, rows: 30, cwd: home, env });
    let output = "";
    child.onData((data) => { output += data; });
    child.onExit(({ exitCode }) => done({ exitCode, output }));
  });
}

let failed = false;
for (const cols of [100, 40]) {
  const { exitCode, output } = await dryRun(cols);
  // eslint-disable-next-line no-control-regex -- strip terminal control sequences
  const text = output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
  const compact = text.replace(/\s/g, ""); // the window wraps the JSON
  const problems = [
    exitCode !== 0 && `exit code ${exitCode}`,
    !/[█░]/.test(text) && "no progress bar was drawn",
    /RangeError|TypeError/.test(text) && "crashed",
    !compact.includes('"tool":"claude"') && "Claude Code usage missing",
    !compact.includes('"tool":"codex"') && "Codex usage missing",
  ].filter(Boolean);
  console.log(`${process.platform} node ${process.version}, ${cols} columns: ${problems.join("; ") || "ok"}`);
  if (problems.length > 0) {
    failed = true;
    console.log(text);
  }
}
rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed ? 1 : 0);
