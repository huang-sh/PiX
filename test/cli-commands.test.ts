import test from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { sdkArguments, sdkInvocation } from "../src/cli/sdk.js";
import { CLI_COMMANDS, runCliCommand, type CommandView } from "../src/cli/commands.js";
import { piSlashCommands } from "../src/core/agent/sdk-internals.js";
import { cliServices, validateCliSettings } from "../src/core/agent/pi-sdk.js";

test("CLI provider services honor project extension trust", async () => {
  const profileRoot = mkdtempSync(join(tmpdir(), "pix-cli-trust-"));
  const agentDir = join(profileRoot, ".pix", "agent"),
    cwd = join(profileRoot, "workspace");
  const previous = { pix: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
  const extension = join(cwd, ".pi", "extensions", "trusted.js");
  writeFileSync(extension, "export default pi => pi.registerCommand('trusted-test', { handler: async () => {} });");
  process.env.PIX_HOME = profileRoot;
  try {
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
    const trusted = await cliServices(cwd);
    assert.ok(trusted.resourceLoader.getExtensions().extensions.some((item) => item.resolvedPath === extension));
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "never" }));
    const untrusted = await cliServices(cwd);
    assert.ok(!untrusted.resourceLoader.getExtensions().extensions.some((item) => item.resolvedPath === extension));
  } finally {
    if (previous.pix === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous.pix;
    if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.agent;
    rmSync(profileRoot, { recursive: true, force: true });
  }
});

test("settings are checked against the SDK schema before saving", async () => {
  await validateCliSettings({ defaultThinkingLevel: "high", compaction: { enabled: false } });
  await validateCliSettings({ defaultThinkingLevel: null, compaction: { enabled: null } });
  await assert.rejects(validateCliSettings({ defaultThinkingLevel: 42 }));
  await assert.rejects(validateCliSettings({ compaction: { enabled: "no" } }));
});

test("PiX advertises every native SDK slash command", async () => {
  const { BUILTIN_SLASH_COMMANDS } = await piSlashCommands();
  const names = new Set(CLI_COMMANDS.map((command) => command.name));
  for (const command of BUILTIN_SLASH_COMMANDS) assert.ok(names.has(command.name), `Missing /${command.name}`);
});

test("the native entry preserves SDK and extension flags and cwd with spaces", () => {
  assert.deepEqual(
    sdkInvocation(["--cwd", "/tmp/work space", "sdk", "--mode", "rpc", "--custom", "a b", "--", "--cwd"]),
    {
      cwd: resolve("/tmp/work space"),
      args: ["--mode", "rpc", "--custom", "a b", "--", "--cwd"],
    },
  );
  assert.deepEqual(sdkInvocation(["auth", "check", "--provider", "openai-codex", "--json"]), {
    cwd: process.cwd(),
    args: ["auth", "check", "--provider", "openai-codex", "--json"],
  });
  assert.equal(sdkInvocation(["run", "hello"]), undefined);
  assert.throws(() => sdkInvocation(["--cwd"]), /requires a directory/);
  assert.deepEqual(sdkInvocation(["sdk", "--system-prompt", "--cwd"])?.args, ["--system-prompt", "--cwd"]);
});

test("native SDK sessions stay separate from the Host's graph sessions", async () => {
  const args = await sdkArguments(["--mode", "rpc"], "/tmp/work", "/tmp/profile");
  assert.equal(args[0], "--session-dir");
  assert.ok(args[1]!.startsWith(join("/tmp/profile", "sdk-sessions")));
  assert.deepEqual(args.slice(2), ["--mode", "rpc"]);
  assert.deepEqual(await sdkArguments(["install", "npm:example"], "/tmp/work"), ["install", "npm:example"]);
  await assert.rejects(
    () => sdkArguments(["--session", "/tmp/profile/sessions/live.jsonl"], "/tmp", "/tmp/profile"),
    /owned by the Host/,
  );
  await assert.rejects(
    () => sdkArguments(["--session-dir", "/tmp/profile/sessions"], "/tmp", "/tmp/profile"),
    /owned by the Host/,
  );
  assert.deepEqual(
    (await sdkArguments(["--", "--session", "/tmp/profile/sessions/live.jsonl"], "/tmp", "/tmp/profile")).slice(2),
    ["--", "--session", "/tmp/profile/sessions/live.jsonl"],
  );
  assert.deepEqual(
    (await sdkArguments(["--system-prompt", "--session", "plain message"], "/tmp", "/tmp/profile")).slice(2),
    ["--system-prompt", "--session", "plain message"],
  );
});

test("auth and session commands never fall through to a model prompt", async () => {
  const calls: unknown[] = [];
  const view = {
    cwd: "/tmp/work",
    snapshot: { session: { path: "/tmp/session.jsonl" } },
    client: {
      async invoke(...args: unknown[]) {
        calls.push(args);
        return { path: "/tmp/export.jsonl" };
      },
    },
    notice() {},
    async login(...args: unknown[]) {
      calls.push(args);
    },
    async entries() {
      return [
        {
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "selected branch answer" }] },
        },
        { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "private tool output" }] } },
      ];
    },
    async copy(text: string) {
      calls.push(text);
    },
  } as unknown as CommandView;
  assert.equal(await runCliCommand("/login openai-codex", view), true);
  assert.equal(await runCliCommand("/logout openai-codex", view), true);
  assert.equal(await runCliCommand("/copy", view), true);
  assert.equal(await runCliCommand('/export "export with  spaces.jsonl"', view), true);
  assert.equal(await runCliCommand("!!printf safe", view), true);
  assert.equal(await runCliCommand("/custom-extension", view), false);
  assert.equal(await runCliCommand("ordinary message", view), false);
  assert.deepEqual(calls, [
    ["openai-codex", false],
    ["openai-codex", true],
    "selected branch answer",
    [
      "agent.control",
      { action: "exportJsonl", outputPath: resolve("/tmp/work/export with  spaces.jsonl") },
      "/tmp/session.jsonl",
    ],
    ["agent.control", { action: "bash", command: "printf safe", excludeFromContext: true }, "/tmp/session.jsonl"],
  ]);
});
