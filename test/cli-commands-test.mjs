// Offline SDK, Host and real PTY coverage; no account login or external model calls.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pty from "node-pty";
import { terminalScreen } from "./lib/terminal-screen.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "pix-cli-commands-"));
const cwd = join(home, "workspace with spaces"),
  agent = join(home, ".pix", "agent");
mkdirSync(cwd);
mkdirSync(join(agent, "extensions"), { recursive: true });
writeFileSync(
  join(agent, "auth.json"),
  JSON.stringify({
    faux: { type: "api_key", key: "offline-only" },
    deepseek: { type: "api_key", key: "initial-offline" },
  }),
);
writeFileSync(
  join(agent, "settings.json"),
  JSON.stringify({
    defaultProvider: "faux",
    defaultModel: "cli-test",
    defaultThinkingLevel: "off",
    defaultProjectTrust: "always",
    conversationArchive: { enabled: false },
    compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 1 },
    retry: { enabled: false },
  }),
);
writeFileSync(
  join(agent, "extensions", "offline.js"),
  `
import { appendFileSync } from 'node:fs';
import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
export default pi => {
  const faux = fauxProvider({ models: [
    { id: 'cli-test', contextWindow: 128000 },
    { id: 'reasoning', contextWindow: 128000, reasoning: true },
  ] });
  faux.getModel('reasoning').thinkingLevelMap = { off: null, minimal: null };
  const respond = async context => {
    faux.appendResponses([respond]);
    const user = [...context.messages].reverse().find(m => m.role === 'user');
    const text = typeof user?.content === 'string' ? user.content : (user?.content ?? []).map(c => c.text ?? '').join('');
    appendFileSync(${JSON.stringify(join(cwd, "model-prompts.jsonl"))}, JSON.stringify({ text }) + String.fromCharCode(10));
    return fauxAssistantMessage('OFFLINE RESPONSE ' + text);
  };
  faux.setResponses([respond]);
  pi.registerProvider(faux.provider);
};
`,
);
const env = {
  ...process.env,
  PIX_HOME: home,
  PI_CODING_AGENT_DIR: agent,
  PI_OFFLINE: "1",
  PI_SKIP_VERSION_CHECK: "1",
  PIX_HOST_LINGER_MS: "60000",
};
const children = new Set();
function cli(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "bin/pix.mjs"), "--cwd", cwd, ...args], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.add(child);
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGTERM"), 45000);
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timer);
      children.delete(child);
      if (code !== 0) reject(new Error(`${args[0]} failed (${code}): ${stderr.slice(-2500)}`));
      else resolve(stdout);
    });
    child.stdin.end(input);
  });
}
async function until(check, label, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${label}\n${screen?.viewport ?? ""}`);
}
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const settings = () => json(join(agent, "settings.json"));
let terminal, screen;
try {
  const help = await cli(["sdk", "--help"]);
  assert.match(help, /--mode/);
  assert.match(help, /rpc/);
  assert.match(await cli(["auth", "check", "--provider", "deepseek", "--json"]), /ready/);
  console.log("native SDK flags and auth commands passed");
  const output = await cli(["sdk", "--mode", "json", "--print", "native SDK message"]);
  const nativeReplies = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
    .map((event) => event.message);
  assert.ok(
    nativeReplies.some((message) =>
      message.content.some((part) => part.text?.includes("OFFLINE RESPONSE native SDK message")),
    ),
    JSON.stringify(nativeReplies).slice(-2000),
  );
  const nativeDir = join(agent, "sdk-sessions");
  const nativeFile = readdirSync(nativeDir, { recursive: true }).find((path) => path.endsWith(".jsonl"));
  assert.ok(nativeFile, "native session persisted in its separate directory");
  writeFileSync(join(cwd, "import source.jsonl"), readFileSync(join(nativeDir, nativeFile)));
  const rpc = await cli(["sdk", "--mode", "rpc"], JSON.stringify({ id: "state", type: "get_state" }) + "\n");
  assert.ok(
    rpc
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .some((e) => e.id === "state" && e.success === true),
  );
  console.log("native JSON and RPC modes passed");

  terminal = pty.spawn(process.execPath, [join(root, "bin/pix.mjs"), "--cwd", cwd], {
    cwd: root,
    env,
    name: "xterm-256color",
    cols: 110,
    rows: 36,
  });
  screen = terminalScreen(terminal, 110, 36);
  const send = async (command, check, label = command) => {
    terminal.write(command + "\r");
    await until(check, label);
    await new Promise((resolve) => setTimeout(resolve, 80));
  };
  await until(() => /What would you like/.test(screen.viewport), "TUI ready");
  await send("/help", () => /\/login/.test(screen.viewport) && /\/sdk/.test(screen.viewport));
  await send("/login deepseek", () => /API key/i.test(screen.viewport));
  terminal.write("offline-login-fixture\r");
  await until(
    () =>
      json(join(agent, "auth.json")).deepseek?.key === "offline-login-fixture" && /Logged in to/.test(screen.viewport),
    "native API key login",
  );
  await send(
    "/logout deepseek",
    () => !json(join(agent, "auth.json")).deepseek && /Removed saved login/.test(screen.viewport),
  );
  assert.equal(json(join(agent, "auth.json")).faux.key, "offline-only");
  await send("/login openai-codex", () => /browser|device code/i.test(screen.viewport), "OAuth method selector");
  terminal.write("\x1b");
  await until(() => /Login cancelled/.test(screen.viewport), "OAuth cancellation");
  assert.equal(json(join(agent, "auth.json"))["openai-codex"], undefined);
  console.log("native API key login/logout and cancellable Codex OAuth passed");

  await send("/name CLI parity", () => /Session name: CLI parity/.test(screen.viewport));
  const sessions = JSON.parse(await cli(["sessions", "--json"])).sessions;
  const original = sessions.find((s) => s.name === "CLI parity");
  assert.ok(original);
  await send('/settings defaultThinkingLevel "off"', () => /Saved defaultThinkingLevel/.test(screen.viewport));
  await send('/scoped-models ["faux/*"]', () => /Saved model cycling/.test(screen.viewport));
  assert.deepEqual(settings().enabledModels, ["faux/*"]);
  await send("/model faux/reasoning", () => /faux\/reasoning · thinking low/.test(screen.viewport));
  terminal.write("\x10");
  await until(() => /Model: faux\/cli-test/.test(screen.viewport), "SDK model cycling");
  await send("!printf shell-ready", () => /shell-ready/.test(screen.viewport) && /Exit code: 0/.test(screen.viewport));
  await send(
    "!!printf hidden-ready",
    () => /hidden-ready/.test(screen.viewport) && /Exit code: 0/.test(screen.viewport),
  );
  const before = readFileSync(join(cwd, "model-prompts.jsonl"), "utf8").trim().split("\n").length;
  await send("hello", () => /OFFLINE RESPONSE hello/.test(screen.viewport));
  const prompts = readFileSync(join(cwd, "model-prompts.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(prompts.length, before + 1, "built-in commands never call the model");
  assert.equal(prompts.at(-1).text, "hello");
  assert.ok(!JSON.stringify(prompts).includes("offline-login-fixture"), "credentials never enter model prompts");
  await send("context for compaction", () => /OFFLINE RESPONSE context for compaction/.test(screen.viewport));
  await send("/compact keep the facts", () => /Context compacted/.test(screen.viewport));
  assert.ok(
    readFileSync(original.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .some((entry) => entry.type === "compaction"),
  );
  const tree = JSON.parse(await cli(["tree", "--session", original.path, "--json"])).snapshot;
  await send(`/fork ${tree.projection.nodes[0].id}`, () => /Edit the prompt/.test(screen.viewport));
  terminal.write("\x15");
  await send("forked", () => /OFFLINE RESPONSE forked/.test(screen.viewport));
  const branched = JSON.parse(await cli(["tree", "--session", original.path, "--json"])).snapshot;
  assert.equal(branched.projection.nodes.length, tree.projection.nodes.length + 1);
  await send("/clone", () => /Cloned current session/.test(screen.viewport));
  const clone = JSON.parse(await cli(["sessions", "--json"])).sessions.find(
    (session) => session.path !== original.path && session.name?.includes("forked"),
  );
  assert.ok(clone, "clone preserves the selected branch");
  const cloned = JSON.parse(await cli(["tree", "--session", clone.path, "--json"])).snapshot;
  assert.deepEqual(
    cloned.projection.nodes.map((node) => node.title),
    ["forked"],
  );
  await send(
    '/export "export with spaces.jsonl"',
    () => existsSync(join(cwd, "export with spaces.jsonl")) && /Exported session/.test(screen.viewport),
  );
  assert.ok(readFileSync(join(cwd, "export with spaces.jsonl"), "utf8").includes("OFFLINE RESPONSE forked"));
  await send("/reload", () => /Reloaded Pi resources/.test(screen.viewport));
  await send("/bug offline regression check", () => /Report a bug/.test(screen.viewport));
  terminal.write("\x1b");
  await until(() => /Bug report cancelled/.test(screen.viewport), "native bug-report cancellation");
  const piVersion = json(join(root, "package.json")).dependencies["@earendil-works/pi-coding-agent"];
  await send("/sdk", () => screen.viewport.includes(`v${piVersion}`), "native SDK interactive entry");
  await send("/quit", () => /Returned to PiX shared Host/.test(screen.viewport), "return from native SDK");
  await send("/trust no", () => /Project trust saved for future sessions: no/.test(screen.viewport));
  await send('/import "import source.jsonl"', () => /OFFLINE RESPONSE native SDK message/.test(screen.viewport));
  await send("/exit", () => /Resume: pix/.test(screen.text));
  console.log("settings, model scope, shell commands, naming, export/import, resource reload and shared Host passed");
  console.log("CLI command integration passed (offline)");
} finally {
  screen?.dispose();
  terminal?.kill();
  for (const child of children) child.kill("SIGTERM");
  await cli(["host", "stop", "--force"]).catch(() => {});
  rmSync(home, { recursive: true, force: true });
}
