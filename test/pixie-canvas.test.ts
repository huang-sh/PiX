import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRouteInput } from "../src/shared/contracts.js";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { pixieProjectMemory } from "../src/shared/pixie-prompt.js";
import { PixieRpc } from "../src/core/pixie/pixie-rpc.js";
import { PixieRuntime } from "../src/core/pixie/pixie-runtime.js";
import type { SessionSnapshot } from "../src/shared/types.js";
import {
  CANVAS_ACTIONS,
  CANVAS_TOOLS,
  CANVAS_SKILLS,
  PIXIE_DEFAULT_TOOLS,
  canvasToolName,
  canvasToolCommand,
  canvasCommand,
  type CanvasAction,
  type CanvasCommand,
} from "../src/shared/pixie-tools.js";

test("each canvas operation has a scoped native schema and cannot be redirected by arguments", () => {
  assert.equal(CANVAS_TOOLS.length, Object.keys(CANVAS_ACTIONS).length);
  assert.equal(new Set(CANVAS_TOOLS.map((tool) => tool.name)).size, CANVAS_TOOLS.length);
  for (const tool of CANVAS_TOOLS) {
    assert.ok(!Object.hasOwn(tool.parameters.properties, "action"));
    assert.equal(tool.parameters.additionalProperties, false);
  }
  const validate = (action: CanvasAction, args: Parameters<typeof validateToolArguments>[1]["arguments"]) => {
    const tool = CANVAS_TOOLS.find((tool) => tool.action === action)!;
    return canvasToolCommand(
      action,
      validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: args }),
    );
  };
  assert.deepEqual(validate("inspect", {}), { action: "inspect" });
  assert.throws(() => validate("newSession", {}), /context/);
  assert.throws(() => validate("label", { context: "c", text: "label" }), /nodeId/);
  assert.throws(() => validate("move", { context: "c", nodeId: "n", x: 1 }), /y/);
  assert.throws(() => validate("delegate", { context: "c", purpose: "why", acceptance: "proof" }), /text/);
  assert.throws(() => validate("read", { context: "c" }), /Validation failed/);
  assert.equal(validate("read", { taskId: "t" }).taskId, "t");
  assert.throws(() => canvasToolCommand("read", { context: "c", nodeId: "n" }), /Unexpected argument/);
  assert.throws(() => validate("delegate", { taskId: "t", text: "work" }), /acceptance/);
  const work = { text: "work", acceptance: "proof" };
  assert.throws(() => validate("delegate", work), /Validation failed/);
  assert.throws(() => canvasCommand({ action: "delegate", ...work }), /Choose an existing delegation target/);
  assert.throws(() => canvasToolCommand("delegate", { ...work, newSession: true }), /Unexpected argument.*newSession/);
  assert.throws(() => canvasCommand({ action: "delegate", ...work, newSession: true }), /canvas_new_session/);
  assert.throws(
    () => canvasToolCommand("delegate", { ...work, context: "c", sessionName: "Login audit" }),
    /Unexpected argument.*sessionName/,
  );
  assert.equal(validate("newSession", { context: "c", sessionName: "  Login\naudit " }).sessionName, "Login audit");
  assert.throws(() => validate("newSession", { context: "c", sessionName: " \n " }), /sessionName/);
  assert.equal(
    validate("delegate", { ...work, sessionPath: "/project/history.jsonl", nodeId: "turn:abc" }).nodeId,
    "turn:abc",
  );
  assert.equal(validate("delegate", { ...work, sessionId: "history", nodeId: "turn:abc" }).sessionId, "history");
  assert.throws(() => validate("delegate", { ...work, sessionId: "history" }), /Validation failed/);
  assert.throws(
    () => canvasToolCommand("delegate", { ...work, sessionId: "history", sessionPath: "p", nodeId: "turn:abc" }),
    /only target/,
  );
  assert.throws(() => validate("delegate", { ...work, nodeId: "turn:abc" }), /Validation failed/);
  for (const extra of [{}, { nodeId: null }, { nodeId: "n", context: "c" }, { nodeId: "n", taskId: "t" }])
    assert.throws(
      () => canvasToolCommand("delegate", { ...work, sessionPath: "/project/history.jsonl", ...extra }),
      /only target/,
    );
  assert.equal(validate("delegate", { context: "c", text: "work", purpose: "why", acceptance: "proof" }).nodeId, null);
  assert.equal(
    validate("delegate", { taskId: "t", text: "work", purpose: "why", acceptance: "proof" }).nodeId,
    undefined,
  );
  assert.throws(() => canvasToolCommand("inspect", { action: "delete" }), /Unexpected argument/);
  assert.throws(() => validate("minimap", { context: "c", enabled: true, text: "unused" }), /text/);
});

test("delegation labels accept actual rule names and custom text with the node label limits", () => {
  const base = { context: "ctx", text: "Inspect the change", acceptance: "Report evidence" };
  for (const label of ["architect · Foundational Thinking", "自定义：兼容性检查", "x".repeat(200), ""]) {
    assert.equal(canvasToolCommand("delegate", { ...base, label: `  ${label}  ` }).label, label);
  }
  const input = { action: "promptAt", requestId: "task-1", nodeId: null, text: "Inspect", label: "architect" };
  assert.deepEqual(validateRouteInput("agent.control", input), input);
  for (const label of [42, [], "a\nb", "a\u0000b", "x".repeat(201)]) {
    assert.throws(() => validateRouteInput("agent.control", { ...input, label }), /label/);
    assert.throws(() => canvasToolCommand("delegate", { ...base, label }), /label/);
  }
});

test("the dedicated session creator is exposed by default and delegate has no creation parameters", () => {
  const names = PIXIE_DEFAULT_TOOLS.map((tool) => tool.name);
  assert.ok(names.includes("canvas_new_session"));
  const delegate = CANVAS_TOOLS.find((tool) => tool.action === "delegate")!;
  assert.ok(!Object.hasOwn(delegate.parameters.properties, "newSession"));
  assert.ok(!Object.hasOwn(delegate.parameters.properties, "sessionName"));
  const editing = CANVAS_SKILLS.find((skill) => skill.name === "canvas-editing")!;
  assert.ok(!(editing.actions as readonly string[]).includes("newSession"));
});

test("canvas commands reject unknown actions, missing context and malformed attachments", () => {
  assert.throws(() => canvasCommand({ action: "shell" }), /Unknown/);
  assert.throws(() => canvasCommand({ action: "send", text: "hello", nodeId: null }), /context/);
  assert.throws(() => canvasCommand({ action: "move", context: "x", x: NaN }), /finite/);
  assert.throws(() => canvasCommand({ action: "inspect", limit: -1 }), /limit/);
  assert.throws(() => canvasCommand({ action: "send", context: "x", images: [{}] }), /image/i);
  assert.throws(() => canvasCommand({ action: "delegate", context: "x", nodeId: "null" }), /JSON null without quotes/);
  assert.equal(canvasCommand({ action: "delegate", context: "x" }).nodeId, null);
  assert.equal(canvasCommand({ action: "delegate", taskId: "task-1" }).nodeId, undefined);
});

test("a concurrent Pixie send cannot take over the current turn's canvas", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pixie-canvas-owner-")),
    previous = process.env.PIX_HOME;
  process.env.PIX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  const snapshot = {} as SessionSnapshot;
  t.mock.method(runtime, "ensure", async () => snapshot);
  t.mock.method(runtime as any, "snapshot", async () => snapshot);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.mock.method(runtime["rpc"], "request", async (...[command]: Parameters<PixieRpc["request"]>) => {
    if (command.type === "prompt") {
      entered();
      await gate;
    }
    return {};
  });
  const first = runtime.send({ text: "first" }, async () => "window-a");
  await started;
  assert.equal(runtime.busy, true);
  await assert.rejects(
    runtime.send({ text: "second" }, async () => "window-b"),
    /already answering/,
  );
  assert.equal(await runtime["rpc"]["canvas"]!({ action: "inspect" }), "window-a");
  release();
  runtime["onWireEvent"]({ type: "agent_settled" });
  await first;
  assert.equal(runtime.busy, false);
  await assert.rejects(async () => runtime["rpc"]["canvas"]!({ action: "inspect" }), /no live canvas/);
});

test(
  "the real Pi subprocess loads skills on demand, preserves core tools and resets auxiliary tools next turn",
  { timeout: 60_000 },
  async (t) => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "pixie-canvas-")));
    const previousHome = process.env.PIX_HOME;
    process.env.PIX_HOME = home;
    const agentDir = join(home, "agent");
    mkdirSync(agentDir);
    const index = join(home, "index.md");
    writeFileSync(index, "archive page fixture");
    const defaultTools = [
      "bash",
      "canvas_delegate",
      "canvas_delete",
      "canvas_export",
      "canvas_follow_up",
      "canvas_inspect",
      "canvas_new_session",
      "canvas_open_session",
      "canvas_read",
      "canvas_skill",
      "canvas_steer",
      "canvas_stop",
      "canvas_tasks",
      "canvas_update_task",
      "edit",
      ...(process.platform === "win32" ? ["powershell"] : []),
      "read",
      "read_jsonl",
      "skill_manage",
      "write",
    ];
    const extension = join(home, "faux.mjs");
    writeFileSync(
      extension,
      `
    import { getCurrentSystemMessage, getCurrentTools } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
    import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "canvas-test", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      faux.setResponses([
        context => {
          if (!getCurrentTools(context.messages).some(tool => tool.name === 'read')) throw new Error('Missing initial memory reader');
          const section = getCurrentSystemMessage(context.messages)?.sections?.project_memory;
          if (!section?.includes(${JSON.stringify(JSON.stringify(index))}) || section.includes('archive page fixture')) throw new Error('Startup memory must contain only the index path');
          for (const field of ['paths/', 'nodes/', 'node_id', 'session_id', 'parent_id', 'turn:<branch_id>:<user_id>'])
            if (!section.includes(field)) throw new Error('Missing archive routing guidance for ' + field);
          return fauxAssistantMessage('Archive available.');
        },
        context => {
          if (!getCurrentTools(context.messages).some(tool => tool.name === 'read')) throw new Error('Built-in read must remain available');
          if (!getCurrentSystemMessage(context.messages)?.sections?.project_memory?.includes(${JSON.stringify(JSON.stringify(index))})) throw new Error('Startup index lost');
          return fauxAssistantMessage('Archive retained.');
        },
        context => {
          const names = getCurrentTools(context.messages).map(tool => tool.name).sort();
          if (JSON.stringify(names) !== JSON.stringify(${JSON.stringify(defaultTools)})) throw new Error('Unexpected active tool set: ' + names.join(','));
          const section = getCurrentSystemMessage(context.messages)?.sections?.project_memory;
          if (!section?.includes('<project_memory>') || !section.includes(${JSON.stringify(JSON.stringify(index))})) throw new Error('Missing project memory section');
          return fauxAssistantMessage([fauxToolCall("read", { path: ${JSON.stringify(index)} })], { stopReason: "toolUse" });
        },
        context => {
          const result = context.messages.findLast(m => m.role === 'toolResult');
          if (!JSON.stringify(result).includes('archive page fixture')) throw new Error('Missing archive result');
          return fauxAssistantMessage([fauxToolCall("canvas_inspect", {})], { stopReason: "toolUse" });
        },
        fauxAssistantMessage([fauxToolCall("canvas_skill", { name: "canvas-editing" })], { stopReason: "toolUse" }),
        context => {
          const names = getCurrentTools(context.messages).map(tool => tool.name).sort();
          const expected = ${JSON.stringify([...defaultTools, ...CANVAS_SKILLS.find((s) => s.name === "canvas-editing")!.actions.map(canvasToolName)].sort())};
          if (JSON.stringify(names) !== JSON.stringify(expected)) throw new Error('Skill activated incorrect tools: ' + names);
          const result = context.messages.findLast(m => m.role === 'toolResult');
          if (!JSON.stringify(result).includes('Drafts and direct session editing')) throw new Error('Skill instructions missing');
          return fauxAssistantMessage([fauxToolCall("canvas_send", { context: "fixture", nodeId: "turn:root", text: "new branch" })], { stopReason: "toolUse" });
        },
        fauxAssistantMessage([fauxToolCall("canvas_skill", { name: "canvas-view" })], { stopReason: "toolUse" }),
        context => {
          const names = getCurrentTools(context.messages).map(tool => tool.name);
          if (!names.includes('canvas_send') || !names.includes('canvas_label') || names.includes('canvas_clear_queue')) throw new Error('Skill groups must activate cumulatively and independently');
          return fauxAssistantMessage([fauxToolCall("canvas_label", { context: "fixture", nodeId: "turn:new", text: "Reviewed" })], { stopReason: "toolUse" });
        },
        fauxAssistantMessage([fauxToolCall("canvas_delete", { context: "fixture", nodeId: "turn:busy" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Canvas work submitted; busy node was kept."),
        context => {
          const section = getCurrentSystemMessage(context.messages)?.sections?.project_memory;
          if (!section?.includes(${JSON.stringify(JSON.stringify(index))}) || section.includes('/second/index.md')) throw new Error('Startup memory changed after switching');
          return fauxAssistantMessage('Project memory retained.');
        },
        context => {
          const names = getCurrentTools(context.messages).map(tool => tool.name).sort();
          if (JSON.stringify(names) !== JSON.stringify(${JSON.stringify(defaultTools)})) throw new Error('Auxiliary tools leaked into the next turn: ' + names);
          const section = getCurrentSystemMessage(context.messages)?.sections?.project_memory;
          if (!section?.includes(${JSON.stringify(JSON.stringify(index))})) throw new Error('Lost startup memory');
          return fauxAssistantMessage('Core tools restored.');
        }
      ]);
    }
  `,
    );
    const commands: CanvasCommand[] = [];
    let indexes = [index],
      memoryLoads = 0;
    const rpc = new PixieRpc(
      async (command) => {
        commands.push(command);
        if (command.action === "delete") throw new Error("The branch is running");
        return command.action === "inspect"
          ? { context: "fixture", nodes: [{ id: "turn:root" }] }
          : { submitted: true, nodeId: "turn:new" };
      },
      {
        projectContext: async () => {
          memoryLoads++;
          return {
            host: "local",
            cwd: home,
            memory: pixieProjectMemory(indexes.map((path) => ({ path }))),
          };
        },
      },
    );
    t.after(async () => {
      await rpc.stop();
      if (previousHome === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    });
    await rpc.start(
      home,
      { PI_CODING_AGENT_DIR: agentDir, PIX_HOME: home, PI_OFFLINE: "1" },
      { extensions: [extension], noSkills: true, noPromptTemplates: true },
    );
    await rpc.request({ type: "set_model", provider: "faux", modelId: "canvas-test" });
    const events: any[] = [];
    rpc.onEvent((event) => events.push(event));
    assert.match(await nextTurn("Hello."), /Archive available/);
    indexes = [];
    assert.match(await nextTurn("Continue in an empty project."), /Archive retained/);
    indexes = [index];
    await nextTurn("Create a canvas branch, then try deleting a busy node.");
    assert.deepEqual(
      commands.map((command) => command.action),
      ["inspect", "send", "label", "delete"],
      JSON.stringify(events.filter((event) => event.type === "message_end")),
    );
    const results = events.filter((event) => event.type === "tool_execution_end");
    assert.equal(results.length, 7);
    assert.match(JSON.stringify(results[3].result), /turn:new/);
    assert.match(JSON.stringify(results[6].result), /branch is running/);
    assert.equal(results[6].isError, true);
    async function nextTurn(message: string) {
      const nextSettled = new Promise<void>((resolve) => {
        const off = rpc.onEvent((event) => {
          if (event.type === "agent_settled") {
            off();
            resolve();
          }
        });
      });
      await rpc.request({ type: "prompt", message });
      await nextSettled;
      return JSON.stringify(events.filter((e) => e.type === "message_end").at(-1));
    }
    indexes = ["/second/index.md"];
    assert.match(await nextTurn("Continue in the other project."), /Project memory retained/);
    indexes = [];
    assert.match(await nextTurn("An unrelated coordination question."), /Core tools restored/);
    assert.equal(memoryLoads, 1);
  },
);

test("canvas schema exposes opt-in details and rejects ignored address combinations", () => {
  assert.deepEqual(canvasCommand({ action: "inspect", include: ["models", "queue"] }).include, ["models", "queue"]);
  assert.throws(() => canvasCommand({ action: "inspect", include: ["unknown"] }), /include/);
  assert.throws(() => canvasCommand({ action: "inspect", include: [["models"]] }), /include/);
  assert.throws(() => canvasCommand({ action: "inspect", include: ["models", "models"] }), /include/);
  assert.throws(() => canvasCommand({ action: "read", taskId: "t", context: "c" }), /not both/);
  assert.throws(() => canvasCommand({ action: "stop", taskId: "t", nodeId: "n" }), /not both/);
  assert.throws(() => canvasCommand({ action: "tasks", taskId: "t", limit: 2 }), /listings/);
  assert.equal(canvasCommand({ action: "delegate", taskId: "t", nodeId: "n" }).nodeId, "n");
});

test("opening a known session requires its path and canvas context", () => {
  assert.equal(
    canvasToolCommand("openSession", { context: "c", sessionPath: "/project/session.jsonl" }).sessionPath,
    "/project/session.jsonl",
  );
  assert.throws(() => canvasCommand({ action: "sessions" }), /Unknown canvas action/);
  assert.equal(canvasToolCommand("inspect", { context: "c" }).context, undefined);
  assert.equal(canvasToolCommand("inspect", { context: "c", offset: 40 }).context, "c");
  assert.throws(() => canvasToolCommand("openSession", { sessionPath: "/project/session.jsonl" }), /context/);
  assert.throws(() => canvasToolCommand("openSession", { context: "c" }), /sessionPath/);
  assert.throws(() => canvasCommand({ action: "openSession", context: "c", sessionPath: " " }), /sessionPath/);
  assert.throws(() => canvasCommand({ action: "read", context: "c", nodeId: "n", sessionPath: "p" }), /only supported/);
});
