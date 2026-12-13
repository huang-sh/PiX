import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { PiRuntime } from "../src/core/agent/pi-runtime.js";
import { McpSettings } from "../src/core/agent/mcp-settings.js";
import { createSkillControls } from "../src/core/agent/pi-sdk.js";
import { pixAgentDir } from "../src/core/paths.js";
import type { RuntimeSkill } from "../src/shared/types.js";

const fixture = resolve("test/fixtures/mcp-server.mjs");

async function workspace(t: test.TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "pix-mcp-session-")));
  const previousHome = process.env.PIX_HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PIX_HOME = home;
  const project = join(home, "project");
  mkdirSync(join(project, ".pi"), { recursive: true });
  mkdirSync(pixAgentDir(), { recursive: true });
  const faux = fauxProvider({ models: [{ id: "mcp-test", contextWindow: 128_000 }] });
  const runtime = new PiRuntime(
    project,
    join(home, "sessions"),
    () => {},
    async () => {},
  );
  runtime.configureSessionResources = (_pi, options) => {
    options.resourceLoaderOptions!.additionalExtensionPaths = [];
    options.resourceLoaderOptions!.extensionFactories!.push({
      name: "mcp-test-provider",
      factory: (api) => api.registerProvider(faux.provider),
    });
    options.settingsManager!.applyOverrides({ defaultProvider: "faux", defaultModel: "mcp-test" });
  };
  t.after(async () => {
    await runtime.close();
    if (previousHome === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(home, { recursive: true, force: true });
  });
  return { home, project, runtime, faux };
}

test("the built-in Cua skill follows the local canvas driver across reloads and respects user skills", async (t) => {
  const { home, project, runtime } = await workspace(t);
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
  const driver = t.mock.method(McpSettings.prototype, "bundledDriver", async () => ({
    name: "cua-driver",
    source: fixture,
    scope: "extension",
    config: { command: process.execPath, args: [fixture], exposure: "codemode" },
  }));
  const list = async () => (await runtime.control({ action: "getSkills" })) as RuntimeSkill[];
  const isCua = (skill: RuntimeSkill) => skill.name === "cua-driver";
  const pixie = await createSkillControls("pixie", project);
  assert.ok(!((await pixie.run({ action: "getSkills" })) as RuntimeSkill[]).some(isCua));
  await runtime.create();
  const builtin = (await list()).find(isCua);
  assert.equal(builtin?.scope, "builtin");
  assert.equal(builtin.editable, false);
  assert.ok(runtime.session.systemPrompt.includes(builtin.description));
  await runtime.control({ action: "setSkillManualOnly", path: builtin.path, manualOnly: true });
  await runtime.control({ action: "reload" });
  assert.ok(!runtime.session.systemPrompt.includes(builtin.description));
  assert.equal((await list()).find(isCua)?.disableModelInvocation, true);
  driver.mock.mockImplementation(async () => undefined);
  await runtime.control({ action: "reload" });
  assert.ok(!(await list()).some(isCua));
  const user = join(pixAgentDir(), "skills", "cua-driver");
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, "SKILL.md"), "---\nname: cua-driver\ndescription: My local guide.\n---\nGuide.\n");
  await runtime.control({ action: "reload" });
  assert.equal((await list()).find(isCua)?.scope, "user");
  assert.match(runtime.session.systemPrompt, /My local guide/);
});

test(
  "PiX calls real stdio MCP tools, reports tool errors, and reload closes the old process",
  { timeout: 30_000 },
  async (t) => {
    const { home, project, runtime, faux } = await workspace(t);
    const record = join(home, "stdio.jsonl");
    const config = join(pixAgentDir(), "mcp.json");
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          fixture: { command: process.execPath, args: [fixture, "--record", record], exposure: "direct" },
        },
      }),
    );
    await runtime.create();
    await runtime.control({ action: "setModel", provider: "faux", modelId: "mcp-test" });
    faux.setResponses([
      (context) => {
        assert.ok(getCurrentTools(context.messages).some((tool) => tool.name === "mcp__fixture__echo"));
        return fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { text: "stdio reached" }), {
          stopReason: "toolUse",
        });
      },
      (context) => {
        const result = [...context.messages].reverse().find((message) => message.role === "toolResult");
        assert.ok(result && result.role === "toolResult");
        assert.equal(result.isError, false);
        const block = result.content.find((block) => block.type === "text");
        assert.ok(block && block.type === "text");
        assert.deepEqual(JSON.parse(block.text), { text: "stdio reached", cwd: project });
        return fauxAssistantMessage(fauxToolCall("mcp__fixture__fail", {}), { stopReason: "toolUse" });
      },
      (context) => {
        const result = [...context.messages].reverse().find((message) => message.role === "toolResult");
        assert.ok(result && result.role === "toolResult");
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /Fixture tool failed/);
        return fauxAssistantMessage("MCP executed and its failure was reported.");
      },
    ]);
    await runtime.control({ action: "prompt", text: "Exercise the MCP server." });
    assert.equal(faux.state.callCount, 3);
    assert.match(readFileSync(record, "utf8"), /"kind":"call","name":"echo"/);
    writeFileSync(config, JSON.stringify({ mcpServers: {} }));
    await runtime.control({ action: "reload" });
    assert.ok(!runtime.session.getAllTools().some((tool: { name: string }) => tool.name.startsWith("mcp__fixture__")));
    assert.match(readFileSync(record, "utf8"), /"kind":"stop"/);
  },
);

test(
  "PiX discovers default MCP tools through codemode and closes stdio on session shutdown",
  { timeout: 30_000 },
  async (t) => {
    const { home, project, runtime, faux } = await workspace(t);
    const record = join(home, "codemode.jsonl");
    writeFileSync(
      join(project, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: { command: process.execPath, args: [fixture, "--record", record] },
        },
      }),
    );
    await runtime.create();
    await runtime.control({ action: "setModel", provider: "faux", modelId: "mcp-test" });
    // MCP connects in the background. A command waits for its connections without a model request.
    await runtime.control({ action: "prompt", text: "/mcp" });
    faux.setResponses([
      (context) => {
        const tools = getCurrentTools(context.messages);
        assert.ok(tools.some((tool) => tool.name === "codemode"));
        assert.ok(!tools.some((tool) => tool.name === "mcp__fixture__echo"));
        return fauxAssistantMessage(
          fauxToolCall("codemode", {
            code: 'const matches = await searchTools("echo", { namespace: "fixture" }); if (!matches.length) throw new Error("MCP discovery failed"); return await tools.mcp__fixture__echo({ text: "codemode reached" });',
          }),
          { stopReason: "toolUse" },
        );
      },
      (context) => {
        const result = [...context.messages].reverse().find((message) => message.role === "toolResult");
        assert.ok(result && result.role === "toolResult");
        assert.equal(result.isError, false, JSON.stringify(result));
        assert.match(JSON.stringify(result.content), /codemode reached/);
        return fauxAssistantMessage("Codemode reached MCP.");
      },
    ]);
    await runtime.control({ action: "prompt", text: "Discover and call an MCP tool." });
    assert.equal(faux.state.callCount, 2);
    await runtime.close();
    assert.match(readFileSync(record, "utf8"), /"kind":"stop"/);
  },
);

test("PiX calls a real Streamable HTTP MCP server", { timeout: 30_000 }, async (t) => {
  const { runtime, faux } = await workspace(t);
  const server = spawn(process.execPath, [fixture, "--http"], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  server.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  t.after(async () => {
    if (server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, "exit");
    server.kill();
    await exited;
  });
  const output = createInterface({ input: server.stdout });
  const [url] = await Promise.race([
    once(output, "line"),
    once(server, "exit").then(() => {
      throw new Error(`MCP fixture failed to start: ${stderr}`);
    }),
  ]);
  output.close();
  writeFileSync(
    join(pixAgentDir(), "mcp.json"),
    JSON.stringify({
      mcpServers: {
        fixture: { url, exposure: "direct" },
      },
    }),
  );
  await runtime.create();
  await runtime.control({ action: "setModel", provider: "faux", modelId: "mcp-test" });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { text: "http reached" }), { stopReason: "toolUse" }),
    (context) => {
      const result = [...context.messages].reverse().find((message) => message.role === "toolResult");
      assert.ok(result && result.role === "toolResult");
      assert.equal(result.isError, false, JSON.stringify(result));
      assert.match(JSON.stringify(result.content), /http reached/);
      return fauxAssistantMessage("HTTP MCP reached.");
    },
  ]);
  await runtime.control({ action: "prompt", text: "Call the HTTP MCP tool." });
  assert.equal(faux.state.callCount, 2);
});
