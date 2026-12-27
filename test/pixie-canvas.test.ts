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
  assert.deepEqual(validate("newSession", {}), { action: "newSession" });
  assert.equal(validate("newSession", { sessionName: " Login\naudit " }).sessionName, "Login audit");
  assert.throws(() => validate("newSession", { sessionName: " " }), /sessionName/);
  assert.throws(() => validate("label", { canvasId: "c", text: "label" }), /nodeId/);
  assert.throws(() => validate("move", { canvasId: "c", nodeId: "n", x: 1 }), /y/);
  const work = { text: "work", acceptance: "proof" };
  const task = { canvasId: "c", taskId: "t" };
  const node = { canvasId: "c", nodeId: "n" };
  assert.equal(validate("delegate", { ...work, ...node }).nodeId, "n");
  assert.equal(validate("delegate", { ...work, canvasId: "c", nodeId: null }).nodeId, null);
  assert.equal(validate("read", node).nodeId, "n");
  assert.deepEqual(validate("tasks", {}), { action: "tasks" });
  assert.equal(validate("tasks", node).canvasId, "c");
  assert.throws(() => validate("delegate", { ...node, text: "work" }), /acceptance/);
  const invalid = (action: CanvasAction, args: Record<string, unknown>) => {
    const tool = CANVAS_TOOLS.find((t) => t.action === action)!;
    assert.throws(
      () =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "call",
          name: tool.name,
          arguments: args as Parameters<typeof validateToolArguments>[1]["arguments"],
        }),
      /Validation failed/,
      `${action} schema: ${JSON.stringify(args)}`,
    );
    assert.throws(() => canvasToolCommand(action, args));
    assert.throws(() => canvasCommand({ action, ...args }));
  };
  for (const action of ["delegate", "stop", "steer", "followUp"] as const) {
    const extra = action === "delegate" ? work : action === "stop" ? {} : { text: "stop" };
    for (const target of [
      {},
      { taskId: "t" },
      task,
      { nodeId: "n" },
      { canvasId: "c" },
      { ...task, nodeId: "n" },
      { ...task, nodeId: null },
      { ...node, canvasId: " " },
      { ...task, taskId: "" },
    ]) {
      invalid(action, { ...extra, ...target });
    }
    if (action !== "delegate") invalid(action, { ...extra, canvasId: "c", nodeId: null });
  }
  // Some models spell the empty-root address as the string "null". Only root actions read it as JSON null.
  for (const action of ["delegate", "compose", "send"] as const) {
    const extra = action === "delegate" ? work : { text: "root" };
    assert.equal(canvasToolCommand(action, { ...extra, canvasId: "c", nodeId: "null" }).nodeId, null, action);
    assert.equal(canvasCommand({ action, ...extra, canvasId: "c", nodeId: "null" }).nodeId, null, action);
  }
  for (const [action, extra] of [
    ["stop", {}],
    ["steer", { text: "details" }],
    ["followUp", { text: "details" }],
    ["read", {}],
    ["updateTask", {}],
    ["tasks", {}],
    ["delete", {}],
    ["label", { text: "label" }],
    ["clearQueue", {}],
  ] as const)
    assert.throws(
      () => canvasToolCommand(action, { canvasId: "c", nodeId: "null", ...extra }),
      /Invalid nodeId/,
      action,
    );
  for (const action of ["delegate", "read", "tasks", "updateTask", "steer", "stop", "followUp"] as const) {
    const extra = action === "delegate" ? work : action === "steer" || action === "followUp" ? { text: "details" } : {};
    for (const legacy of [
      "context",
      "sessionPath",
      "sessionId",
      "newSession",
      "taskId",
      "parentTaskId",
      "parentRequestId",
      "requestId",
      "id",
    ]) {
      invalid(action, { ...extra, ...node, [legacy]: "old" });
      invalid(action, { ...extra, canvasId: "c", [legacy]: "old" });
    }
  }
  for (const tool of CANVAS_TOOLS) {
    assert.ok(
      !["context", "sessionId", "sessionPath", "taskId", "id", "parentTaskId"].some((key) =>
        Object.hasOwn(tool.parameters.properties, key),
      ),
    );
    if (!["inspect", "tasks", "newSession"].includes(tool.action))
      assert.ok(tool.parameters.required.includes("canvasId"), tool.name);
  }
  invalid("tasks", { taskId: "t" });
  invalid("tasks", { canvasId: "c" });
  invalid("tasks", { ...task, limit: 2 });
  invalid("read", task);
  invalid("tasks", { ...node, limit: 2 });
  invalid("updateTask", { taskId: "t" });
  invalid("inspect", { offset: 1 });
  invalid("openSession", { sessionPath: "p" });
  invalid("compose", { canvasId: "c" });
  invalid("delete", { ...node, nodeId: null });
  assert.throws(() => canvasToolCommand("inspect", { action: "delete" }), /Unexpected argument/);
  assert.throws(() => validate("minimap", { canvasId: "c", enabled: true, text: "unused" }), /text/);
});

test("delegation labels accept actual rule names and custom text with the node label limits", () => {
  const base = { canvasId: "ctx", nodeId: null, text: "Inspect the change", acceptance: "Report evidence" };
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

test("canvas commands reject unknown actions, missing canvasId and malformed attachments", () => {
  assert.throws(() => canvasCommand({ action: "shell" }), /Unknown/);
  assert.throws(() => canvasCommand({ action: "send", text: "hello", nodeId: null }), /canvasId/);
  assert.throws(() => canvasCommand({ action: "move", canvasId: "x", nodeId: "n", x: NaN, y: 0 }), /finite/);
  assert.throws(() => canvasCommand({ action: "inspect", limit: -1 }), /limit/);
  assert.throws(() => canvasCommand({ action: "send", canvasId: "x", nodeId: null, images: [{}] }), /image/i);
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
          return fauxAssistantMessage([fauxToolCall("canvas_send", { canvasId: "fixture", nodeId: "turn:root", text: "new branch" })], { stopReason: "toolUse" });
        },
        fauxAssistantMessage([fauxToolCall("canvas_skill", { name: "canvas-view" })], { stopReason: "toolUse" }),
        context => {
          const names = getCurrentTools(context.messages).map(tool => tool.name);
          if (!names.includes('canvas_send') || !names.includes('canvas_label') || names.includes('canvas_clear_queue')) throw new Error('Skill groups must activate cumulatively and independently');
          return fauxAssistantMessage([fauxToolCall("canvas_label", { canvasId: "fixture", nodeId: "turn:new", text: "Reviewed" })], { stopReason: "toolUse" });
        },
        fauxAssistantMessage([fauxToolCall("canvas_delete", { canvasId: "fixture", nodeId: "turn:busy" })], { stopReason: "toolUse" }),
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
          ? { canvasId: "fixture", nodes: [{ id: "turn:root" }] }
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

test(
  'the registered canvas tools read the string "null" as the empty-root address and nothing else',
  { timeout: 60_000 },
  async (t) => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "pixie-canvas-null-")));
    const previousHome = process.env.PIX_HOME;
    process.env.PIX_HOME = home;
    const agentDir = join(home, "agent");
    mkdirSync(agentDir);
    const canvasId = "01a2b2c5-83a7-76e2-8a5c-d31bfa52346a";
    // A live glm-5.4 run spelled the empty-root address as the string "null" on every attempt.
    const delegate = { canvasId, nodeId: "null", text: "Report ALPHA", acceptance: "ALPHA is quoted" };
    const extension = join(home, "faux.mjs");
    writeFileSync(
      extension,
      `
    import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "canvas-test", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("canvas_delegate", ${JSON.stringify(delegate)})], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("canvas_stop", { canvasId: ${JSON.stringify(canvasId)}, nodeId: "null" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Done."),
      ]);
    }
  `,
    );
    const commands: CanvasCommand[] = [];
    const rpc = new PixieRpc(
      async (command) => {
        commands.push(command);
        return { canvasId, nodeId: "turn:execution" };
      },
      {
        projectContext: async () => ({ host: "local", cwd: home, memory: pixieProjectMemory([]) }),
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
      { PI_CODING_AGENT_DIR: agentDir, PIX_HOME: home, PI_OFFLINE: "1", HOME: home },
      { extensions: [extension], noSkills: true, noPromptTemplates: true },
    );
    await rpc.request({ type: "set_model", provider: "faux", modelId: "canvas-test" });
    const events: any[] = [];
    rpc.onEvent((event) => events.push(event));
    const settled = new Promise<void>((resolve) => {
      const off = rpc.onEvent((event) => {
        if (event.type === "agent_settled") {
          off();
          resolve();
        }
      });
    });
    await rpc.request({ type: "prompt", message: "Create a canvas, then delegate the root task and stop it." });
    await settled;
    const results = events.filter((event) => event.type === "tool_execution_end");
    assert.equal(results.length, 2);
    assert.equal(results[0].isError, false, JSON.stringify(results[0].result));
    assert.equal(results[1].isError, true, 'a non-root tool must refuse the string "null"');
    assert.match(JSON.stringify(results[1].result), /Invalid nodeId/);
    assert.deepEqual(commands, [
      { action: "delegate", canvasId, nodeId: null, text: "Report ALPHA", acceptance: "ALPHA is quoted" },
    ]);
  },
);

test("canvas schema exposes opt-in details and rejects ignored address combinations", () => {
  assert.deepEqual(canvasCommand({ action: "inspect", include: ["models", "queue"] }).include, ["models", "queue"]);
  assert.throws(() => canvasCommand({ action: "inspect", include: ["unknown"] }), /include/);
  assert.throws(() => canvasCommand({ action: "inspect", include: [["models"]] }), /include/);
  assert.throws(() => canvasCommand({ action: "inspect", include: ["models", "models"] }), /include/);
});

test("explicit navigation and paging require a persistent canvasId", () => {
  assert.equal(canvasToolCommand("openSession", { canvasId: "c" }).canvasId, "c");
  assert.equal(canvasToolCommand("inspect", { canvasId: "c", offset: 40 }).canvasId, "c");
  assert.throws(() => canvasCommand({ action: "sessions" }), /Unknown canvas action/);
});
