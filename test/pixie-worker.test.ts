import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getCurrentSystemPrompt, getCurrentTools, type Message, type Tool } from "@earendil-works/pi-ai";
import {
  SessionManager,
  createEditToolDefinition,
  createReadTool,
  createWriteToolDefinition,
  type FileEntry,
} from "@earendil-works/pi-coding-agent";
import { PixieRpc, type PixiePlatform, type PixieWorkerOptions, type RpcLine } from "../src/core/pixie/pixie-rpc.js";
import { pixieProjectMemory } from "../src/shared/pixie-prompt.js";
import { MainController } from "../src/core/controller.js";
import { HostContext } from "../src/core/host-context.js";
import { headlessPlatform } from "../src/host/local-host.js";
import type { PixieSettings, PromptImage, SessionSnapshot } from "../src/shared/types.js";
import { archiveProjectDirectory } from "../src/core/archive/conversation-archive.js";
import { isOwnedPixieTranscript } from "../src/core/pixie/pixie-session-files.js";
import { pixSessionDir } from "../src/core/paths.js";
import { PixieRuntime } from "../src/core/pixie/pixie-runtime.js";
import { pixieNotesDirectory, readPixieNotes } from "../src/core/pixie/pixie-notes.js";
import { pixieOutputStyles } from "../src/core/pixie/pixie-sdk.js";
import { composeRuntimePixieSystemPrompt } from "../src/core/pixie/pixie-system-prompt.js";
import { pixieSoulPath, readPixieSoulState } from "../src/core/pixie/pixie-soul.js";
import { readProjectFile } from "../src/core/agent/pi-sdk.js";
import {
  CANVAS_ACTIONS,
  PIXIE_READ_TOOL,
  type PixieReadInput,
  type PixieReadResult,
} from "../src/shared/pixie-tools.js";

// Real subprocess/SDK coverage: all providers, credentials, settings and project
// resources are temporary. No prompt or request reaches an external provider.
function fixture(
  t: TestContext,
  settings: Record<string, unknown> = {},
  trustHandler = "",
  platform: PixiePlatform = {},
) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "pixie-worker-")));
  const agentDir = join(home, ".pix", "agent");
  const cwd = join(agentDir, "pixie");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(cwd);
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "offline-test-only" } }));
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "faux",
      defaultModel: "first",
      defaultThinkingLevel: "low",
      ...settings,
    }),
  );
  writeFileSync(
    join(agentDir, "extensions", "faux.ts"),
    `
    import { getCurrentSystemPrompt, getCurrentTools } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
    import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [
        { id: "first", reasoning: true }, { id: "second", reasoning: true }
      ] });
      pi.registerProvider(faux.provider);
      faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Offline worker response")));
      ${trustHandler}
    };
  `,
  );
  const rpc = new PixieRpc(undefined, platform);
  t.after(async () => {
    await rpc.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const state = () =>
    rpc.request({ type: "get_state" }) as Promise<{
      model: { provider: string; id: string };
      thinkingLevel: string;
    }>;
  const start = (options: PixieWorkerOptions = { noSkills: true, noPromptTemplates: true }) =>
    rpc.start(
      cwd,
      {
        PI_CODING_AGENT_DIR: agentDir,
        PIX_HOME: home,
        PI_OFFLINE: "1",
        HOME: home,
        ...(process.platform === "win32" ? { USERPROFILE: home } : {}),
      },
      options,
    );
  const project = (path = cwd) => {
    const marker = join(path, "executed");
    mkdirSync(join(path, ".pi", "extensions"), { recursive: true });
    writeFileSync(
      join(path, ".pi", "extensions", "project.ts"),
      `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(marker)}, "executed at import");
      export default () => {};
    `,
    );
    writeFileSync(join(path, ".pi", "settings.json"), JSON.stringify({ defaultModel: "second" }));
    return marker;
  };
  const sessionFile = (path: string, withHistory = false) => {
    mkdirSync(path, { recursive: true });
    const file = join(path, "session.jsonl");
    const timestamp = new Date().toISOString();
    const entries = [
      { type: "session", version: 3, id: "fixture", timestamp, cwd: path },
      ...(withHistory
        ? [
            { type: "model_change", id: "model", parentId: null, timestamp, provider: "faux", modelId: "first" },
            { type: "thinking_level_change", id: "thinking", parentId: "model", timestamp, thinkingLevel: "medium" },
            {
              type: "message",
              id: "user",
              parentId: "thinking",
              timestamp,
              message: { role: "user", content: "Saved history", timestamp: Date.now() },
            },
          ]
        : []),
    ];
    writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return file;
  };
  return { home, agentDir, cwd, rpc, start, state, project, sessionFile };
}

test("Pixie switches to a large transcript without splitting UTF-8 or losing subsequent replies", async (t) => {
  const f = fixture(t);
  const file = f.sessionFile(f.cwd, true);
  const text = "汉字🌙\u2028\u2029".repeat(100_000);
  appendFileSync(
    file,
    JSON.stringify({
      type: "custom",
      customType: "fixture",
      id: "large",
      parentId: "user",
      timestamp: new Date().toISOString(),
      data: text,
    }) + "\n",
  );
  await f.start();
  await f.rpc.request({ type: "switch_session", sessionPath: file });
  const [history, state] = await Promise.all([f.rpc.request({ type: "get_entries" }), f.state()]);
  const entries = (history as { entries: Array<{ id: string; data?: string }> }).entries;
  assert.equal(entries.find((entry) => entry.id === "large")?.data, text);
  assert.equal(state.model.id, "first");
});

test("concurrent Pixie stops wait for the worker and its pipes to close", async (t) => {
  const f = fixture(t);
  await f.start();
  await f.state();
  let closed = false;
  f.rpc["child"]!.once("close", () => {
    closed = true;
  });
  const stopping = f.rpc.stop();
  await f.rpc.stop();
  assert.equal(closed, true);
  await stopping;
});

for (const host of ["ssh:offline", "wsl:Ubuntu"]) {
  test(
    `ordinary skills and companion files stay local for ${host}, including completion after restart`,
    { timeout: 45_000 },
    async (t) => {
      const remoteReads: PixieReadInput[] = [];
      const f = fixture(
        t,
        {},
        `
      faux.setResponses(Array.from({ length: 40 }, () => context => {
        const last = context.messages.at(-1);
        const text = typeof last.content === "string" ? last.content : last.content.map(part => part.text ?? "").join("");
        if (text.includes("Delegated task results for this conversation.")) {
          if (!getCurrentTools(context.messages).some(tool => tool.name === "read"))
            throw new Error("Completion cannot read skill instructions");
          return fauxAssistantMessage(fauxToolCall("read", { path: process.env.PI_CODING_AGENT_DIR + "/skills/custom-guide/verification.md" }), { stopReason: "toolUse" });
        }
        if (last.role === "user")
          return fauxAssistantMessage(fauxToolCall("read", JSON.parse(text)), { stopReason: "toolUse" });
        return fauxAssistantMessage("Read complete.");
      }));
    `,
        {
          projectContext: async () => ({ cwd: "/remote/project", host, memory: "No index" }),
          readFile: async (input) => {
            remoteReads.push(input);
            return { content: [{ type: "text", text: "REMOTE-CONTENT" }], details: {} };
          },
        },
      );
      const guide = join(f.agentDir, "skills", "custom-guide");
      const override = join(f.agentDir, "skills", "poteto-mode");
      for (const path of [guide, override]) mkdirSync(path, { recursive: true });
      writeFileSync(
        join(guide, "SKILL.md"),
        "---\nname: custom-guide\ndescription: Project instructions.\n---\nLocal guide\n",
      );
      writeFileSync(join(guide, "verification.md"), "Local verification instructions\n");
      writeFileSync(
        join(override, "SKILL.md"),
        "---\nname: poteto-mode\ndescription: User override.\n---\nUser poteto-mode override\n",
      );
      const settle = () =>
        new Promise<void>((resolve) => {
          const off = f.rpc.onEvent((event) => {
            if (event.type === "agent_settled") {
              off();
              resolve();
            }
          });
        });
      const read = async (path: string) => {
        const settled = settle();
        await f.rpc.request({ type: "prompt", message: JSON.stringify({ path }) });
        await settled;
      };
      const options = { noPromptTemplates: true, skills: { enabled: true } };
      await f.start(options);
      await read("~/.pix/agent/skills/custom-guide/SKILL.md");
      await read(join(override, "SKILL.md"));
      const { sessionFile } = (await f.rpc.request({ type: "get_state" })) as { sessionFile: string };
      const initial = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
      const prompt = getCurrentSystemPrompt(
        initial.entries.flatMap((entry) =>
          entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
        ),
      );
      assert.ok(prompt.includes(join(guide, "SKILL.md")));
      assert.ok(prompt.includes(join(override, "SKILL.md")), "user skill overrides the built-in through the SDK");
      const entry = prompt.split("<skill>").find((entry) => entry.includes("<name>poteto-mode</name>"));
      assert.ok(prompt.includes("<available_skills>"));
      assert.ok(entry?.includes("<description>User override.</description>"));
      assert.ok(
        entry?.includes(`<location>${join(override, "SKILL.md")}</location>`),
        "the SDK's skill catalog supplies the effective override location",
      );
      await f.rpc.stop();
      await f.start({ noPromptTemplates: true, skills: { enabled: false } });
      await f.rpc.request({ type: "switch_session", sessionPath: sessionFile });
      const settled = settle();
      await f.rpc.request({
        type: "pixie.task.event",
        events: ["task:1"],
        content: JSON.stringify([{ task: { id: "task", state: "settled" }, report: "Development completed" }]),
      });
      await settled;
      await read("/remote/project/report.md");
      const { entries } = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
      const results = entries.flatMap((entry) =>
        entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "read"
          ? [entry.message]
          : [],
      );
      assert.equal(results.length, 4);
      assert.ok(
        results.every((result) => !result.isError),
        JSON.stringify(results),
      );
      const contents = results.map((result) =>
        result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
      );
      assert.match(contents[0]!, /Local guide/);
      assert.match(contents[1]!, /User poteto-mode override/);
      assert.match(contents[2]!, /Local verification instructions/);
      assert.equal(contents[3], "REMOTE-CONTENT");
      assert.deepEqual(remoteReads, [{ path: "/remote/project/report.md" }]);
      await f.rpc.stop();
      await f.start();
      await f.rpc.request({ type: "new_session" });
      await read(join(guide, "SKILL.md"));
      assert.equal(remoteReads.length, 2, "noSkills removes local skill routing as well as discovery");
      const disabled = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
      const disabledPrompt = getCurrentSystemPrompt(
        disabled.entries.flatMap((entry) =>
          entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
        ),
      );
      assert.ok(!disabledPrompt.includes(join(guide, "SKILL.md")));
      assert.ok(!disabledPrompt.includes(join(override, "SKILL.md")));
    },
  );
}

test("Pixie's output-style catalog uses its own loader and callable collision winners", async (t) => {
  const previous = { PIX_HOME: process.env.PIX_HOME, HOME: process.env.HOME };
  const f = fixture(t);
  Object.assign(process.env, { PIX_HOME: f.home, HOME: f.home });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const writeSkill = (name: string, extra: string) => {
    const dir = join(f.agentDir, "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} user winner\n${extra}\n---\nbody\n`);
  };
  writeSkill("eli5", "");
  writeSkill("callable-style", "output-style: true");
  writeSkill("manual-style", "output-style: true\ndisable-model-invocation: true");

  const styles = await pixieOutputStyles();
  assert.ok(styles.some((style) => style.name === "callable-style"));
  assert.ok(!styles.some((style) => style.name === "manual-style"));
  assert.ok(!styles.some((style) => style.name === "eli5"));
  assert.equal(new Set(styles.map((style) => style.name)).size, styles.length);
});

test("Pixie skill policy owns output style and can remove the general catalog", { timeout: 45_000 }, async (t) => {
  let livePolicy = { enabled: true, outputStyle: "pixie-style" };
  const f = fixture(t, { outputStyle: "global-style" }, undefined, {
    projectContext: async () => ({ skills: livePolicy }),
  });
  const skillRoot = join(f.agentDir, "skills");
  for (const [name, frontmatter, body] of [
    ["pixie-style", "output-style: true", "PIXIE_STYLE_BODY_MARKER"],
    ["global-style", "output-style: true", "GLOBAL_STYLE_BODY_MARKER"],
    ["manual-style", "output-style: true\ndisable-model-invocation: true", "MANUAL_STYLE_BODY_MARKER"],
  ] as const) {
    const dir = join(skillRoot, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${name} description\n${frontmatter}\n---\n${body}\n`,
    );
  }
  const turn = async () => {
    const settled = new Promise<void>((resolve) => {
      const off = f.rpc.onEvent((event) => {
        if (event.type === "agent_settled") {
          off();
          resolve();
        }
      });
    });
    await f.rpc.request({ type: "prompt", message: "Inspect policy" });
    await settled;
    const { entries } = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
    const messages = entries.flatMap((entry) =>
      entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
    );
    return {
      prompt: getCurrentSystemPrompt(messages),
      tools: getCurrentTools(messages).map((tool) => tool.name),
      sessionFile: ((await f.rpc.request({ type: "get_state" })) as { sessionFile: string }).sessionFile,
    };
  };

  await f.start({
    noPromptTemplates: true,
    skills: { enabled: true, outputStyle: "pixie-style" },
  });
  const enabled = await turn();
  assert.equal(enabled.prompt.split("<available_skills>").length - 1, 1);
  assert.match(enabled.prompt, /<name>pixie-style<\/name>/);
  assert.match(enabled.prompt, /Use the pixie-style skill listed in available_skills/);
  assert.match(enabled.prompt, /<format_rules>/);
  assert.doesNotMatch(enabled.prompt, /GLOBAL_STYLE_BODY_MARKER|PIXIE_STYLE_BODY_MARKER|MANUAL_STYLE_BODY_MARKER/);
  assert.doesNotMatch(enabled.prompt, /Use the global-style skill/);
  assert.ok(enabled.tools.includes("canvas_skill"));

  livePolicy = { enabled: false, outputStyle: "pixie-style" };
  await f.rpc.request({ type: "new_session" });
  const disabled = await turn();
  assert.doesNotMatch(disabled.prompt, /<available_skills>|<content_style>|poteto-mode|PIXIE_STYLE_BODY_MARKER/);
  assert.match(disabled.prompt, /<format_rules>/);
  assert.ok(disabled.tools.includes("canvas_skill"));

  await f.rpc.request({ type: "switch_session", sessionPath: enabled.sessionFile });
  const restored = await turn();
  assert.match(restored.prompt, /<available_skills>/);
  assert.match(restored.prompt, /Use the pixie-style skill listed in available_skills/);
  assert.doesNotMatch(restored.prompt, /Use the global-style skill/);

  for (const outputStyle of ["missing-style", "manual-style"]) {
    livePolicy = { enabled: true, outputStyle };
    await f.rpc.request({ type: "new_session" });
    const unresolved = await turn();
    assert.doesNotMatch(unresolved.prompt, /<content_style>/);
    assert.match(unresolved.prompt, /<format_rules>/);
  }
});

test(
  "legacy conversations infer disabled skills and recover their matching remote host without a custom entry field",
  { timeout: 30_000 },
  async (t) => {
    const remoteReads: PixieReadInput[] = [];
    let projectCwd = "/remote/project";
    const f = fixture(
      t,
      {},
      `
    faux.setResponses(Array.from({length: 20}, () => context => {
      const last = context.messages.at(-1);
      const text = typeof last.content === "string" ? last.content : last.content.map(p => p.text ?? "").join("");
      if (text.includes("Delegated task results for this conversation.")) {
        if (getCurrentSystemPrompt(context.messages).includes("<available_skills>"))
          throw new Error("A legacy prompt without a saved skills section must remain opted out");
        return fauxAssistantMessage("Completion recorded without a general skill catalog.");
      }
      if (last.role === "user") return fauxAssistantMessage(fauxToolCall("read", JSON.parse(text)), {stopReason:"toolUse"});
      return fauxAssistantMessage("Read complete.");
    }));`,
      {
        projectContext: async () => ({ cwd: projectCwd, host: "ssh:legacy", memory: "Original project index" }),
        readFile: async (input) => {
          remoteReads.push(input);
          return { content: [{ type: "text", text: "REMOTE-LEGACY-RECORD" }], details: {} };
        },
      },
    );
    const turn = async (message: RpcLine) => {
      const settled = new Promise<void>((resolve) => {
        const off = f.rpc.onEvent((event) => {
          if (event.type === "agent_settled") {
            off();
            resolve();
          }
        });
      });
      await f.rpc.request(message);
      await settled;
    };
    await f.start({ noPromptTemplates: true, skills: { enabled: true } });
    await turn({ type: "prompt", message: JSON.stringify({ path: "/remote/project/first.md" }) });
    const { sessionFile } = (await f.rpc.request({ type: "get_state" })) as { sessionFile: string };
    await f.rpc.stop();
    const rows = readFileSync(sessionFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as FileEntry);
    let downgraded = false;
    for (const row of rows)
      if (row.type === "message" && row.message.role === "system" && row.message.sections) {
        delete row.message.sections.skills;
        delete row.message.sections.project_host;
        downgraded = true;
      }
    assert.ok(downgraded, "fixture must contain a recorded SDK system prompt");
    writeFileSync(sessionFile, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    await f.start({ noPromptTemplates: true });
    await f.rpc.request({ type: "switch_session", sessionPath: sessionFile });
    await turn({
      type: "pixie.task.event",
      events: ["legacy:1"],
      content: JSON.stringify([{ task: { id: "legacy" }, report: "Code work completed" }]),
    });
    await turn({ type: "prompt", message: JSON.stringify({ path: "/remote/project/restored.md" }) });
    assert.deepEqual(
      remoteReads.map((read) => read.path),
      ["/remote/project/first.md", "/remote/project/restored.md"],
    );
    const { entries } = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
    const results = entries.flatMap((e) =>
      e.type === "message" && e.message.role === "toolResult" ? [e.message] : [],
    );
    assert.equal(results.length, 2);
    assert.ok(
      results.every((result) => !result.isError),
      JSON.stringify(results),
    );
    await f.rpc.stop();
    projectCwd = "/other/project";
    await f.start({ noPromptTemplates: true });
    await f.rpc.request({ type: "switch_session", sessionPath: sessionFile });
    await turn({ type: "prompt", message: JSON.stringify({ path: "/remote/project/private.md" }) });
    assert.equal(remoteReads.length, 2, "a mismatched project must not receive the restored conversation's reads");
    const blocked = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
    const failure = blocked.entries
      .flatMap((e) => (e.type === "message" && e.message.role === "toolResult" ? [e.message] : []))
      .at(-1);
    assert.ok(failure?.isError);
    assert.match(JSON.stringify(failure.content), /original project/);
  },
);

test(
  "local Pixie reads URL-encoded memory links using the same archive handling as project hosts",
  { timeout: 20_000 },
  async (t) => {
    const f = fixture(
      t,
      {},
      `faux.setResponses(Array.from({length: 4}, () => context => {
    const last = context.messages.at(-1);
    if (last.role !== "user") return fauxAssistantMessage("Read complete.");
    const path = typeof last.content === "string" ? last.content : last.content.map(p => p.text ?? "").join("");
    return fauxAssistantMessage(fauxToolCall("read", {path}), {stopReason:"toolUse"});
  }));`,
    );
    const memory = join(f.home, "project", ".pix", "memory");
    mkdirSync(join(memory, "中文 空格"), { recursive: true });
    writeFileSync(join(memory, "中文 空格", "index.md"), "REAL-LOCAL-ARCHIVE");
    await f.start();
    const settled = new Promise<void>((resolve) => {
      const off = f.rpc.onEvent((event) => {
        if (event.type === "agent_settled") {
          off();
          resolve();
        }
      });
    });
    await f.rpc.request({ type: "prompt", message: join(memory, encodeURIComponent("中文 空格"), "index.md") });
    await settled;
    const { entries } = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
    const result = entries
      .flatMap((e) => (e.type === "message" && e.message.role === "toolResult" ? [e.message] : []))
      .at(-1);
    assert.ok(result && !result.isError, JSON.stringify(result));
    assert.match(JSON.stringify(result.content), /REAL-LOCAL-ARCHIVE/);
  },
);

for (const host of ["local", "ssh:jsonl", "wsl:Ubuntu"]) {
  test(
    `read_jsonl reads original messages on ${host} through the native tool and owning host`,
    { timeout: 20_000 },
    async (t) => {
      const remoteReads: PixieReadInput[] = [];
      const f = fixture(
        t,
        {},
        `faux.setResponses(Array.from({length: 4}, () => context => {
      const last = context.messages.at(-1);
      if (last.role !== "user") return fauxAssistantMessage("Read complete.");
      const path = typeof last.content === "string" ? last.content : last.content.map(p => p.text ?? "").join("");
      return fauxAssistantMessage(fauxToolCall("read_jsonl", {path,entryId:"answer"}), {stopReason:"toolUse"});
    }));`,
        {
          projectContext: async () => ({ host, cwd: "/project", memory: "available" }),
          readFile: async (input) => {
            remoteReads.push(input);
            return readProjectFile(f.cwd, input);
          },
        },
      );
      const path = join(f.home, "original.jsonl");
      writeFileSync(
        path,
        [
          { type: "session", id: "s", version: 3 },
          {
            type: "message",
            id: "answer",
            parentId: null,
            timestamp: new Date().toISOString(),
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "OMITTED-THINKING".repeat(5000) },
                { type: "text", text: "EXACT-ORIGINAL-QUOTE" },
              ],
            },
          },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );
      await f.start();
      const settled = new Promise<void>((resolve) => {
        const off = f.rpc.onEvent((event) => {
          if (event.type === "agent_settled") {
            off();
            resolve();
          }
        });
      });
      await f.rpc.request({ type: "prompt", message: path });
      await settled;
      const { entries } = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
      const result = entries
        .flatMap((e) => (e.type === "message" && e.message.role === "toolResult" ? [e.message] : []))
        .at(-1);
      assert.ok(result && !result.isError, JSON.stringify(result));
      assert.equal(result.toolName, "read_jsonl");
      assert.ok(result.content[0]?.type === "text");
      assert.equal(JSON.parse(result.content[0].text).lookup.status, "found");
      assert.match(JSON.stringify(result.content), /EXACT-ORIGINAL-QUOTE/);
      assert.doesNotMatch(JSON.stringify(result.content), /OMITTED-THINKING/);
      assert.deepEqual(remoteReads, host === "local" ? [] : [{ path, entryId: "answer", format: "jsonl" }]);
    },
  );
}

for (const host of ["ssh:archive", "wsl:Ubuntu"]) {
  test(
    `the real Pi subprocess reads ${host} archives over IPC and preserves routing on restore`,
    { timeout: 45_000 },
    async (t) => {
      let contextAvailable = true,
        connected = true,
        loads = 0;
      const requests: PixieReadInput[] = [];
      const contents = new Map<string, string>();
      let slowStarted!: () => void, releaseSlow!: (result: PixieReadResult) => void;
      const slow = new Promise<void>((resolve) => {
        slowStarted = resolve;
      });
      let remoteReader: ReturnType<typeof createReadTool>;
      const f = fixture(
        t,
        {},
        `
      faux.setResponses(Array.from({length: 40}, () => context => {
        const message = context.messages.at(-1);
        if (message.role === "user") {
          const text = typeof message.content === "string" ? message.content : message.content.map(p => p.text ?? "").join("");
          return fauxAssistantMessage([fauxToolCall("read", JSON.parse(text))], {stopReason: "toolUse"});
        }
        return fauxAssistantMessage("Read complete");
      }));
    `,
        {
          projectContext: async () => {
            if (!contextAvailable) throw new Error("Startup context must not be fetched on restore");
            loads++;
            return { cwd: "/remote/project", host, memory: "Remote archive index paths" };
          },
          readFile: async (input) => {
            if (!connected) throw new Error("Remote archive host disconnected");
            requests.push(input);
            if (basename(input.path) === "slow.md") {
              slowStarted();
              return new Promise<PixieReadResult>((resolve) => {
                releaseSlow = resolve;
              });
            }
            return remoteReader.execute("remote-read", input);
          },
        },
      );
      const index = join(f.home, "index.md");
      const summary = join(f.home, ".pix", "memory", "summary.md");
      const source = join(f.home, "source.jsonl.pix-tree", "branch.jsonl");
      writeFileSync(index, "LOCAL-DECOY");
      contents.set(index, "REMOTE-INDEX");
      contents.set(summary, "---\nsession_id: remote-session\nnode_id: turn:receipt\n---\nREMOTE-SUMMARY");
      contents.set(source, '{"id":"header"}\n{"id":"receipt","value":"REMOTE-RECEIPT"}\n');
      remoteReader = createReadTool("/remote/project", {
        operations: {
          access: async (path) => {
            if (!contents.has(path)) throw new Error("Remote file missing");
          },
          readFile: async (path) => Buffer.from(contents.get(path)!),
        },
      });
      const read = async (input: PixieReadInput) => {
        const settled = new Promise<void>((resolve) => {
          const off = f.rpc.onEvent((event) => {
            if (event.type === "agent_settled") {
              off();
              resolve();
            }
          });
        });
        await f.rpc.request({ type: "prompt", message: JSON.stringify(input) });
        await settled;
        const { entries } = (await f.rpc.request({ type: "get_entries" })) as { entries: { message?: Message }[] };
        const result = entries
          .map((entry) => entry.message)
          .reverse()
          .find((message) => message?.role === "toolResult");
        assert.ok(result?.role === "toolResult");
        return result;
      };
      await f.start();
      const first = await read({ path: index });
      assert.equal(first.isError, false);
      assert.match(JSON.stringify(first.content), /REMOTE-INDEX/);
      assert.doesNotMatch(JSON.stringify(first.content), /LOCAL-DECOY/);
      const page = await read({ path: summary });
      assert.match(JSON.stringify(page.content), /REMOTE-SUMMARY/);
      assert.match(JSON.stringify(page.content), /Recorded Canvas address.*endpoint/);
      const receipt = await read({ path: source, offset: 2, limit: 1 });
      assert.match(JSON.stringify(receipt.content), /REMOTE-RECEIPT/);
      assert.doesNotMatch(JSON.stringify(receipt.content), /header/);
      assert.deepEqual(requests.at(-1), { path: source, offset: 2, limit: 1 });
      contents.set(index, "LATEST-REMOTE-INDEX");
      const { sessionFile } = (await f.rpc.request({ type: "get_state" })) as { sessionFile: string };
      await f.rpc.stop();
      contextAvailable = false;
      await f.rpc.start(
        f.cwd,
        { PI_CODING_AGENT_DIR: f.agentDir, PIX_HOME: f.home, PI_OFFLINE: "1", HOME: f.home },
        { sessionPath: sessionFile, noSkills: true, noPromptTemplates: true },
      );
      const restored = await read({ path: index });
      assert.match(JSON.stringify(restored.content), /LATEST-REMOTE-INDEX/);
      assert.equal(loads, 1);
      connected = false;
      const disconnected = await read({ path: index });
      assert.equal(disconnected.isError, true);
      assert.match(JSON.stringify(disconnected.content), /Remote archive host disconnected/);
      assert.doesNotMatch(JSON.stringify(disconnected.content), /LOCAL-DECOY/);
      connected = true;
      const pending = read({ path: join(f.home, "slow.md") });
      await slow;
      await f.rpc.request({ type: "abort" });
      await pending;
      releaseSlow({ content: [{ type: "text", text: "LATE-CANCELLED-RESULT" }], details: undefined });
      const recovered = await read({ path: index });
      assert.match(JSON.stringify(recovered.content), /LATEST-REMOTE-INDEX/);
      assert.doesNotMatch(JSON.stringify(recovered.content), /LATE-CANCELLED-RESULT/);
    },
  );
}

test(
  "Pixie uses SDK write and edit for local Soul while preserving startup snapshots",
  { timeout: 30_000 },
  async (t) => {
    let agentDir = "";
    const remoteReads: PixieReadInput[] = [];
    const soulText = "协调项目工作。\n\n## How I work\n- 使用简洁的中文进度报告。";
    const editedSoulText = "协调项目工作。\n\n## How I work\n- 使用详细的中文进度报告。";
    const f = fixture(
      t,
      {},
      `
      faux.setResponses(Array.from({ length: 20 }, () => context => {
        const prompt = getCurrentSystemPrompt(context.messages);
        const tools = getCurrentTools(context.messages);
        const userIndex = context.messages.findLastIndex(message => message.role === "user");
        const user = context.messages[userIndex];
        const userText = typeof user?.content === "string" ? user.content : user?.content?.map(part => part.text ?? "").join("") ?? "";
        const toolCalls = context.messages.slice(userIndex + 1).flatMap(message =>
          message.role === "assistant" ? message.content.filter(part => part.type === "toolCall").map(part => part.name) : []
        );
        const initialized = context.messages.some(message =>
          message.role === "assistant" && message.content.some(part => part.type === "toolCall" && part.name === "write")
        );
        for (const name of ["write", "edit"]) if (!tools.some(tool => tool.name === name)) throw new Error("missing SDK " + name);
        if (!initialized && prompt.includes("<soul_onboarding>") && user?.role === "user")
          return fauxAssistantMessage(fauxToolCall("write", { path: process.env.PI_CODING_AGENT_DIR + "/pixie/SOUL.md", content: ${JSON.stringify(soulText)} }), { stopReason: "toolUse" });
        if (userText.includes("更新 Soul") && !toolCalls.includes("read"))
          return fauxAssistantMessage(fauxToolCall("read", { path: process.env.PI_CODING_AGENT_DIR + "/pixie/SOUL.md" }), { stopReason: "toolUse" });
        if (userText.includes("更新 Soul") && !toolCalls.includes("edit"))
          return fauxAssistantMessage(fauxToolCall("edit", { path: process.env.PI_CODING_AGENT_DIR + "/pixie/SOUL.md", edits: [{ oldText: "- 使用简洁的中文进度报告。", newText: "- 使用详细的中文进度报告。" }] }), { stopReason: "toolUse" });
        return fauxAssistantMessage(JSON.stringify({
          prompt,
          tools: tools.map(tool => tool.name),
          toolDefs: tools.filter(tool => ["write", "edit"].includes(tool.name)),
        }));
      }));
    `,
      {
        projectContext: async () => ({
          cwd: "/remote/project",
          host: "ssh:offline",
          soul: await readPixieSoulState(agentDir),
        }),
        readFile: async (input) => {
          remoteReads.push(input);
          return { content: [{ type: "text", text: "REMOTE-CONTENT" }], details: {} };
        },
      },
    );
    agentDir = f.agentDir;
    const soul = pixieSoulPath(agentDir);
    const settle = () =>
      new Promise<void>((resolve) => {
        const off = f.rpc.onEvent((event) => {
          if (event.type === "agent_settled") {
            off();
            resolve();
          }
        });
      });
    const send = async (message = "请帮我协调项目，并使用简洁中文汇报。") => {
      const settled = settle();
      await f.rpc.request({ type: "prompt", message });
      await settled;
      const { entries } = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
      const text = entries
        .flatMap((entry) =>
          entry.type === "message" && entry.message.role === "assistant"
            ? entry.message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        )
        .at(-1);
      assert.ok(text);
      return JSON.parse(text) as { prompt: string; tools: string[]; toolDefs: Tool[] };
    };

    await f.start();
    const first = await send();
    assert.equal(readFileSync(soul, "utf8"), soulText);
    assert.match(first.prompt, /<soul_onboarding>[\s\S]+built-in write tool[\s\S]+<\/soul_onboarding>/);
    assert.doesNotMatch(first.prompt, /<soul>/);
    for (const name of ["write", "edit"]) assert.ok(first.tools.includes(name));
    const writeDefinition = createWriteToolDefinition(f.cwd);
    const editDefinition = createEditToolDefinition(f.cwd);
    assert.deepEqual(first.toolDefs.find((tool) => tool.name === "write")?.parameters, writeDefinition.parameters);
    assert.equal(first.toolDefs.find((tool) => tool.name === "write")?.description, writeDefinition.description);
    assert.deepEqual(first.toolDefs.find((tool) => tool.name === "edit")?.parameters, editDefinition.parameters);
    assert.equal(first.toolDefs.find((tool) => tool.name === "edit")?.description, editDefinition.description);

    const { sessionFile } = (await f.rpc.request({ type: "get_state" })) as { sessionFile: string };
    const transcript = readFileSync(sessionFile, "utf8");
    assert.match(transcript, /"name":"write"/);
    assert.match(transcript, /Successfully wrote to/);

    await f.rpc.stop();
    await f.start();
    await f.rpc.request({ type: "switch_session", sessionPath: sessionFile });
    const resumed = await send();
    assert.match(resumed.prompt, /<soul_onboarding>/, "resume keeps the recorded setup marker");
    assert.doesNotMatch(resumed.prompt, /<soul>/);
    for (const name of ["write", "edit"]) assert.ok(resumed.tools.includes(name));

    await f.rpc.request({ type: "new_session" });
    const next = await send();
    assert.match(next.prompt, /<soul>[\s\S]+协调项目工作。[\s\S]+<\/soul>/);
    assert.doesNotMatch(next.prompt, /<soul_onboarding>/);
    for (const name of ["write", "edit"]) assert.ok(next.tools.includes(name));

    const edited = await send("请明确更新 Soul，把进度报告改为详细。");
    assert.equal(readFileSync(soul, "utf8"), editedSoulText);
    for (const name of ["write", "edit"]) assert.ok(edited.tools.includes(name));
    const { entries: editedEntries } = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
    const toolNames = editedEntries.flatMap((entry) =>
      entry.type === "message" && entry.message.role === "toolResult" ? [entry.message.toolName] : [],
    );
    assert.ok(toolNames.includes("read"));
    assert.ok(toolNames.includes("edit"));
    assert.equal(remoteReads.length, 0, "the exact local Soul path does not route to the remote project reader");

    writeFileSync(soul, " \n");
    await f.rpc.request({ type: "new_session" });
    const blank = await send();
    assert.doesNotMatch(blank.prompt, /<soul(?:_onboarding)?>/);
    for (const name of ["write", "edit"]) assert.ok(blank.tools.includes(name));
    assert.equal(readFileSync(soul, "utf8"), " \n");
    assert.ok(soul.startsWith(f.agentDir), "the remote project uses Pixie's local profile tools");
  },
);

test("a Pixie session keeps prompt and Soul across turns and restore", { timeout: 30_000 }, async (t) => {
  let project = "A",
    soulText: string | undefined = "Soul A",
    loads = 0;
  const f = fixture(
    t,
    {},
    `faux.setResponses(Array.from({ length: 7 }, () => context => fauxAssistantMessage(JSON.stringify({
        prompt: getCurrentSystemPrompt(context.messages), tools: getCurrentTools(context.messages)
     }))));
     pi.on("before_agent_start", () => ({ systemPrompt: "Attempted per-turn replacement" }));`,
    {
      projectContext: async () => {
        loads++;
        return {
          systemPrompt: project === "A" ? "Pixie configuration A" : undefined,
          memory: `project ${project} at startup`,
          soul: soulText
            ? { kind: "ready", snapshot: { path: `/profiles/pixie/SOUL.md`, text: soulText } }
            : { kind: "missing", path: `/profiles/pixie/SOUL.md` },
          cwd: `/projects/${project}`,
          host: "local",
        };
      },
    },
  );
  let lastTools: Tool[] = [];
  const writeResources = (version: string) => {
    writeFileSync(join(f.agentDir, "AGENTS.md"), `Context file ${version}`);
    writeFileSync(join(f.agentDir, "APPEND_SYSTEM.md"), `System addendum ${version}`);
  };
  async function turn(promptEntries = 1) {
    const settled = new Promise<void>((resolve) => {
      const off = f.rpc.onEvent((event) => {
        if (event.type === "agent_settled") {
          off();
          resolve();
        }
      });
    });
    await f.rpc.request({ type: "prompt", message: "Hello" });
    await settled;
    const { entries } = (await f.rpc.request({ type: "get_entries" })) as {
      entries: { type: string; message?: Message }[];
    };
    const system = entries.flatMap((entry) => (entry.message?.role === "system" ? [entry.message] : []));
    const prompt = getCurrentSystemPrompt(system);
    const reply = entries.filter((entry) => entry.message?.role === "assistant").at(-1)?.message;
    assert.ok(reply?.role === "assistant" && reply.content[0]?.type === "text");
    const received = JSON.parse(reply.content[0].text) as { prompt: string; tools: Tool[] };
    lastTools = received.tools;
    assert.equal(received.prompt, prompt, "the model sees the recorded prompt");
    assert.ok(!received.tools.some((tool) => tool.name === "canvas_sessions"));
    assert.ok(received.tools.find((tool) => tool.name === "read")?.description.startsWith(PIXIE_READ_TOOL.description));
    assert.equal(received.tools.find((tool) => tool.name === "canvas_delegate")?.description, CANVAS_ACTIONS.delegate);
    assert.equal(system.filter((message) => message.sections).length, promptEntries);
    return prompt;
  }
  writeResources("A");
  await f.start({ skills: { enabled: true } });
  await f.state();
  project = "B";
  soulText = "Soul B";
  writeResources("B");
  const first = await turn();
  assert.match(first, /Pixie configuration A/);
  assert.match(first, /project A at startup/);
  assert.match(first, /<soul>[\s\S]+\/profiles\/pixie\/SOUL\.md[\s\S]+Soul A[\s\S]+<\/soul>/);
  assert.doesNotMatch(first, /Soul B/);
  assert.ok(lastTools.some((tool) => tool.name === "write"));
  assert.ok(lastTools.some((tool) => tool.name === "edit"));
  assert.match(first, /System addendum A/);
  assert.match(first, /Context file A/);
  assert.ok(first.includes("<cwd>\n/projects/A\n</cwd>"));
  const { sessionFile } = (await f.rpc.request({ type: "get_state" })) as { sessionFile: string };
  assert.equal(dirname(sessionFile), join(f.cwd, "sessions"), "new Pixie chats use dedicated storage");
  assert.equal(await turn(), first);
  assert.equal(loads, 1);

  await f.rpc.request({ type: "new_session" });
  const second = await turn();
  assert.ok(
    second.startsWith(`${await composeRuntimePixieSystemPrompt(undefined, true)}\n\n`),
    "a new session uses the host-resolved default prompt body",
  );
  for (const rule of [
    "Before handling any coding-related task, first use read",
    "distinguish planned work, work in progress, verified checks,",
  ])
    assert.equal(second.split(rule).length - 1, 1, `the active prompt contains one copy of: ${rule}`);
  assert.doesNotMatch(
    second,
    /Divide work by independently verifiable outcomes|Fixes continue the development branch|Delegate requests to\s+investigate/,
  );
  assert.match(second, /project B at startup/);
  assert.match(second, /<soul>[\s\S]+Soul B[\s\S]+<\/soul>/);
  assert.doesNotMatch(second, /Soul A/);
  assert.match(second, /System addendum B/);
  assert.match(second, /Context file B/);
  assert.ok(second.includes("<cwd>\n/projects/B\n</cwd>"));
  assert.equal(loads, 2);
  await f.rpc.stop();

  const transcript = readFileSync(sessionFile, "utf8");
  const saved = SessionManager.open(sessionFile);
  saved.appendCompaction("Compacted first Pixie turns", null, 100);
  await f.start();
  await f.state();
  const beforeRestore = loads;
  await f.rpc.request({ type: "switch_session", sessionPath: sessionFile });
  assert.equal(await turn(), first);
  assert.equal(loads, beforeRestore, "restoration uses the SDK transcript without loading the project index");
  const oldDir = join(f.agentDir, "sessions", basename(pixSessionDir(f.cwd)));
  mkdirSync(oldDir, { recursive: true });
  const legacy = join(oldDir, "saved.jsonl");
  assert.match(transcript, /"customType":"pixie\.owner"/);
  const entries = transcript
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as FileEntry);
  const legacySystem = entries
    .flatMap((entry) => (entry.type === "message" && entry.message.role === "system" ? [entry.message] : []))
    .find((message) => message.sections);
  assert.ok(legacySystem?.sections?.project_memory);
  legacySystem.sections.preamble += "\n\n" + legacySystem.sections.project_memory;
  delete legacySystem.sections.project_memory;
  delete legacySystem.sections.soul;
  const legacyPrompt = getCurrentSystemPrompt([legacySystem]);
  const compaction = saved.getLeafEntry();
  assert.ok(compaction?.type === "compaction");
  entries.push({ ...compaction, systemMessage: undefined });
  writeFileSync(
    legacy,
    (entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n")
      .replace('"customType":"pixie.owner"', '"customType":"fixture"')
      .replace(
        '"toolsAdded":[',
        '"toolsAdded":[{"name":"canvas_sessions","description":"List sessions","parameters":{"type":"object"}},',
      )
      .replaceAll(PIXIE_READ_TOOL.description, "Read file contents.")
      .replaceAll(CANVAS_ACTIONS.delegate, "Delegate text with acceptance checks."),
  );
  assert.ok(
    isOwnedPixieTranscript(legacy, f.cwd),
    "old SDK transcripts can be identified from their recorded Pixie tools",
  );
  await f.rpc.request({ type: "switch_session", sessionPath: legacy });
  soulText = undefined;
  const restoredLegacy = await turn(2);
  assert.equal(restoredLegacy, legacyPrompt, "legacy restore preserves the original prompt without a checkpoint");
  assert.doesNotMatch(restoredLegacy, /<soul>/, "legacy conversations do not gain a Soul section");
  assert.doesNotMatch(restoredLegacy, /<soul_onboarding>/, "legacy conversations do not start setup");
  assert.ok(lastTools.some((tool) => tool.name === "write"));
  assert.ok(lastTools.some((tool) => tool.name === "edit"));
  await f.rpc.request({ type: "new_session" });
  const next = (await f.rpc.request({ type: "get_state" })) as { sessionFile: string };
  assert.equal(
    dirname(next.sessionFile),
    join(f.cwd, "sessions"),
    "new chats after a legacy restore also use dedicated storage",
  );
  const missingSoul = await turn();
  assert.doesNotMatch(missingSoul, /<soul>/, "a missing file does not create a Soul snapshot");
  assert.match(missingSoul, /<soul_onboarding>/, "a new conversation starts setup after Soul is deleted");
  assert.ok(lastTools.some((tool) => tool.name === "write"));
  assert.ok(lastTools.some((tool) => tool.name === "edit"));
});

test(
  "project switches start an isolated Pixie conversation with the SDK cwd and opening project index",
  { timeout: 45_000 },
  async (t) => {
    const previous = process.env.PIX_HOME;
    let controller!: MainController;
    t.after(async () => {
      await controller?.closeAll();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
    });
    const f = fixture(
      t,
      {},
      `
    faux.setResponses(Array.from({ length: 20 }, () => context => {
      const message = context.messages.at(-1);
      if (message.role === "user") {
        const text = typeof message.content === "string" ? message.content : message.content.map(p => p.text ?? "").join("");
        if (text.startsWith("Read receipt "))
          return fauxAssistantMessage([fauxToolCall("read", { path: text.slice(13) })], { stopReason: "toolUse" });
      }
      if (message.role === "user" && JSON.stringify(message.content).includes("Try the canvas"))
        return fauxAssistantMessage([fauxToolCall("canvas_inspect", {})], { stopReason: "toolUse" });
      return fauxAssistantMessage("Offline worker response");
    }));
  `,
    );
    process.env.PIX_HOME = f.home;
    const soulPath = join(f.agentDir, "pixie", "SOUL.md");
    writeFileSync(soulPath, "Keep the profile voice across local and remote projects.");
    function createProject(name: string) {
      const path = join(f.home, name);
      const indexDir = join(path, ".pix", "memory", archiveProjectDirectory(path));
      mkdirSync(indexDir, { recursive: true });
      writeFileSync(join(indexDir, "index.md"), `Memory for ${name}`);
      const main = join(pixSessionDir(path), "handover.jsonl");
      mkdirSync(main + ".pix-tree", { recursive: true });
      writeFileSync(main, JSON.stringify({ type: "session", version: 3, id: name, cwd: path }) + "\n");
      writeFileSync(join(main + ".pix-tree", "verification.jsonl"), JSON.stringify({ id: "receipt", value: name }));
      return path;
    }
    const skill = join(f.agentDir, "skills", "fixture-unreadable");
    mkdirSync(skill, { recursive: true });
    writeFileSync(
      join(skill, "SKILL.md"),
      "---\nname: fixture-unreadable\ndescription: Local SDK skill fixture\n---\nPrivate instructions",
    );
    const alpha = createProject("alpha"),
      beta = createProject("beta");
    controller = new MainController(alpha, headlessPlatform, new HostContext(headlessPlatform));
    await controller.invoke("settings.update", {
      scope: "app",
      patch: { pixie: { skills: { enabled: true } } },
    });
    const send = () =>
      controller.invoke("pixie.send", { text: "Hello", canvas: "headless" }) as Promise<SessionSnapshot>;
    const systemMessages = (snapshot: SessionSnapshot) =>
      snapshot.entries.flatMap((e) =>
        e.type === "message" && (e.message as Message)?.role === "system" ? [e.message as Message] : [],
      );
    const prompt = (snapshot: SessionSnapshot) => getCurrentSystemPrompt(systemMessages(snapshot));
    const receipt = async (project: string) => {
      const path = join(pixSessionDir(project), "handover.jsonl.pix-tree", "verification.jsonl");
      const result = await controller.pixie.send({ text: "Read receipt " + path });
      const tool = result.entries
        .map((entry) => entry.message as Message | undefined)
        .reverse()
        .find((m) => m?.role === "toolResult");
      assert.ok(tool?.role === "toolResult" && tool.toolName === "read");
      assert.equal(tool.isError, false);
      const content = tool.content[0];
      assert.ok(content?.type === "text");
      return JSON.parse(content.text).value;
    };
    const notes = await readPixieNotes(alpha);
    assert.equal(notes.kind, "missing");
    const topicDir = join(dirname(notes.path), "memory");
    mkdirSync(topicDir, { recursive: true });
    writeFileSync(notes.path, "Offline photos require confirmation. [Why](memory/photos.md)");
    writeFileSync(join(topicDir, "photos.md"), "Incident INC-1023 lost its original photo.");
    const a = await send();
    assert.match(prompt(a), /Offline photos require confirmation/);
    assert.doesNotMatch(prompt(a), /INC-1023/);
    writeFileSync(notes.path, "Revised retention period of 48 hours.");
    assert.ok(
      prompt(a).includes(JSON.stringify(join(alpha, ".pix", "memory", archiveProjectDirectory(alpha), "index.md"))),
    );
    assert.doesNotMatch(prompt(a), /Memory for alpha/);
    assert.match(prompt(a), /<soul>[\s\S]+Keep the profile voice across local and remote projects\.[\s\S]+<\/soul>/);
    assert.ok(prompt(a).includes(JSON.stringify(soulPath)));
    const previewSoul = /<soul>[\s\S]*?<\/soul>/.exec(await controller.pixie.promptPreview())?.[0];
    assert.ok(
      previewSoul && prompt(a).includes(previewSoul),
      "preview and the fresh worker use the same Soul snapshot",
    );
    assert.ok(prompt(a).includes(join(skill, "SKILL.md")), "the skill catalog exposes the SDK's discovered locations");
    assert.doesNotMatch(prompt(a), /Private instructions/, "skill bodies remain lazy");
    assert.ok(getCurrentTools(systemMessages(a)).some((tool) => tool.name === "canvas_skill"));
    await controller.invoke("settings.update", {
      scope: "app",
      patch: { pixie: { skills: { enabled: false } } },
    });
    await controller.invoke("pixie.reload");
    const reloaded = await send();
    assert.equal(prompt(reloaded), prompt(a), "reload preserves the recorded skills policy and prompt");
    const nextPrompt = "Custom prompt saved while alpha is open.";
    await controller.invoke("settings.update", { scope: "app", patch: { pixie: { prompt: { full: nextPrompt } } } });
    const otherWindow = new MainController(beta, headlessPlatform, controller.host);
    const sameProject = new MainController(alpha, headlessPlatform, controller.host);
    const rpc = controller.pixie["rpc"];
    const request = rpc.request.bind(rpc);
    const interleave = t.mock.method(rpc, "request", async (...args: Parameters<typeof request>) => {
      if (args[0].type === "prompt") {
        for (const input of [{}, { prewarm: true }])
          await assert.rejects(otherWindow.invoke("pixie.ensure", input), /previous project's turn/);
        await assert.rejects(otherWindow.invoke("pixie.newSession"), /Stop Pixie/);
        await sameProject.invoke("pixie.ensure");
        otherWindow.configure(alpha);
      }
      return request(...args);
    });
    try {
      assert.equal(await receipt(alpha), "alpha");
    } finally {
      interleave.mock.restore();
      otherWindow.detach();
      sameProject.detach();
    }
    assert.ok(prompt(a).includes(`<cwd>\n${alpha.replaceAll("\\", "/")}\n</cwd>`));
    controller.configure(alpha);
    const same = await send();
    assert.equal(same.session.id, a.session.id);
    assert.equal(prompt(same), prompt(a));
    controller.configure(beta);
    const b = await send();
    assert.notEqual(b.session.id, a.session.id);
    assert.ok(prompt(b).startsWith(nextPrompt));
    assert.match(prompt(b), /<soul>[\s\S]+Keep the profile voice across local and remote projects\.[\s\S]+<\/soul>/);
    assert.ok(prompt(b).includes(`<cwd>\n${beta.replaceAll("\\", "/")}\n</cwd>`));
    assert.ok(
      prompt(b).includes(JSON.stringify(join(beta, ".pix", "memory", archiveProjectDirectory(beta), "index.md"))),
    );
    assert.doesNotMatch(prompt(b), /Memory for (alpha|beta)|Offline photos|Revised retention period|INC-1023/);
    const newer = new Date(Date.now() + 60000);
    utimesSync(a.session.path, newer, newer); // A late review touches the inactive transcript.
    await controller.closeAll();
    controller = new MainController(null, headlessPlatform, new HostContext(headlessPlatform));
    controller.configure(beta);
    assert.equal((await send()).session.id, b.session.id, "same-project restart restores the last conversation");
    await controller.closeAll();
    controller = new MainController(alpha, headlessPlatform, new HostContext(headlessPlatform));
    const reopened = await send();
    assert.notEqual(reopened.session.id, b.session.id, "starting on another project begins fresh");
    assert.match(prompt(reopened), /Revised retention period of 48 hours/);
    assert.doesNotMatch(prompt(reopened), /Offline photos|INC-1023/);
    await controller.invoke("pixie.switchSession", { path: b.session.path });
    assert.equal(prompt(await send()), prompt(b), "explicit history restore preserves the recorded cwd and index");
    let inspections = 0;
    const inspect = () =>
      controller.pixie.send({ text: "Try the canvas" }, async () => {
        inspections++;
        return {};
      });
    const denied = await inspect();
    assert.equal(inspections, 0);
    assert.match(JSON.stringify(denied.entries), /belongs to another project/);
    controller.configure(beta);
    await controller.invoke("pixie.switchSession", { path: b.session.path });
    await inspect();
    assert.equal(inspections, 1);
    const unprimed = await controller.pixie.send({
      text: "Read receipt " + join(pixSessionDir(beta), "handover.jsonl"),
    });
    const plain = unprimed.entries
      .map((e) => e.message as Message | undefined)
      .reverse()
      .find((m) => m?.role === "toolResult");
    assert.equal(plain?.content.length, 1, "a main read carries no reminder before any branch supplied evidence");
    assert.equal(await receipt(beta), "beta");
    controller.configure(alpha);
    await controller.invoke("pixie.switchSession", { path: a.session.path });
    assert.equal(prompt(await send()), prompt(a), "restoring alpha retains the original project brief");
    const main = join(pixSessionDir(alpha), "handover.jsonl");
    const reread = await controller.pixie.send({ text: "Read receipt " + main });
    const reminded = reread.entries
      .map((e) => e.message as Message | undefined)
      .reverse()
      .find((m) => m?.role === "toolResult");
    assert.ok(reminded?.role === "toolResult" && !reminded.isError);
    assert.ok(
      reminded.content.some(
        (part) =>
          part.type === "text" &&
          part.text.includes(`read(path=${JSON.stringify(join(main + ".pix-tree", "verification.jsonl"))})`),
      ),
      "a main read names the physical branch that supplied earlier evidence",
    );
    const ordinary = join(alpha, "TASK.md");
    writeFileSync(ordinary, "workspace fixture");
    const attempt = await controller.pixie.send({ text: "Read receipt " + ordinary });
    const tool = attempt.entries
      .map((e) => e.message as Message | undefined)
      .reverse()
      .find((m) => m?.role === "toolResult");
    assert.ok(
      tool?.role === "toolResult" && !tool.isError && JSON.stringify(tool.content).includes("workspace fixture"),
      "Pixie reads regular workspace files with the SDK's built-in read tool",
    );
    const archive = join(alpha, ".pix", "memory", archiveProjectDirectory(alpha), "root.md");
    writeFileSync(
      archive,
      `---\nsource_jsonl:\n  main: ${JSON.stringify(main)}\nsession_id: alpha\nnode_id: turn:archive\n---\n\nPrior finding`,
    );
    const archived = await controller.pixie.send({ text: "Read receipt " + archive });
    const evidence = archived.entries
      .map((e) => e.message as Message | undefined)
      .reverse()
      .find((m) => m?.role === "toolResult");
    assert.ok(evidence?.role === "toolResult" && !evidence.isError);
    assert.ok(evidence.content[0]?.type === "text");
    assert.ok(evidence.content[0].text.includes(JSON.stringify({ sessionId: "alpha", nodeId: "turn:archive" })));
    assert.equal(await receipt(alpha), "alpha");
  },
);

test(
  "Pixie can retry an unavailable index, restore offline, and start after a torn transcript",
  { timeout: 45_000 },
  async (t) => {
    const f = fixture(t);
    const previous = process.env.PIX_HOME;
    process.env.PIX_HOME = f.home;
    const project = join(f.home, "work");
    mkdirSync(project);
    let controller = new MainController(project, headlessPlatform, new HostContext(headlessPlatform));
    t.after(async () => {
      await controller.closeAll();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
    });
    const unavailable = () => {
      const invoke = controller.invoke.bind(controller);
      return t.mock.method(controller, "invoke", (...args: Parameters<typeof invoke>) =>
        args[0] === "memory.indexes" ? Promise.reject(new Error("Index host disconnected")) : invoke(...args),
      );
    };
    const failed = unavailable();
    await assert.rejects(controller.invoke("pixie.ensure"), /Index host disconnected/);
    failed.mock.restore();
    const send = () =>
      controller.invoke("pixie.send", { text: "Hello", canvas: "headless" }) as Promise<SessionSnapshot>;
    const original = await send();
    writeFileSync(original.session.path + ".canvas", "{");
    assert.equal((await send()).session.id, original.session.id);
    await controller.closeAll();
    controller = new MainController(project, headlessPlatform, new HostContext(headlessPlatform));
    unavailable();
    assert.equal((await send()).session.id, original.session.id);
    await controller.closeAll();
    controller = new MainController(f.cwd, headlessPlatform, new HostContext(headlessPlatform));
    const coldOffline = unavailable();
    const restored = (await controller.invoke("pixie.switchSession", {
      path: original.session.path,
    })) as SessionSnapshot;
    assert.equal(restored.session.id, original.session.id);
    assert.match(restored.toolWarning ?? "", /tools are unavailable/);
    const legacy = join(dirname(original.session.path), "old-v3.jsonl");
    writeFileSync(
      legacy,
      [
        { type: "session", version: 3, id: "old-v3", cwd: f.cwd, timestamp: new Date().toISOString() },
        { type: "custom", id: "owner", parentId: null, customType: "pixie.owner", data: {} },
        {
          type: "message",
          id: "user",
          parentId: "owner",
          message: { role: "user", content: "Old turn", timestamp: 1 },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    const old = (await controller.invoke("pixie.switchSession", { path: legacy })) as SessionSnapshot;
    assert.equal(old.session.id, "old-v3");
    assert.match(old.toolWarning ?? "", /tools are unavailable/);
    assert.equal(coldOffline.mock.calls.filter((call) => call.arguments[0] === "memory.indexes").length, 0);
    await controller.closeAll();
    appendFileSync(original.session.path, '{"type":');
    for (const route of ["pixie.ensure", "pixie.newSession"] as const) {
      controller = new MainController(project, headlessPlatform, new HostContext(headlessPlatform));
      const fresh = (await controller.invoke(route)) as SessionSnapshot;
      assert.notEqual(fresh.session.id, original.session.id);
      assert.ok(existsSync(original.session.path));
      await controller.closeAll();
    }
  },
);

for (const policy of ["never", "ask", "always"] as const) {
  test(
    `Pixie project trust: ${policy} gates project imports and settings on startup and new_session`,
    { timeout: 30_000 },
    async (t) => {
      const f = fixture(t, { defaultProjectTrust: policy });
      const marker = f.project();
      await f.start();
      for (const fresh of [false, true]) {
        if (fresh) await f.rpc.request({ type: "new_session" });
        assert.equal((await f.state()).model.id, policy === "always" ? "second" : "first");
        assert.equal(existsSync(marker), policy === "always");
      }
    },
  );
}

for (const trusted of [false, true]) {
  test(
    `Pixie preserves remembered project trust (${trusted}) over the global default`,
    { timeout: 30_000 },
    async (t) => {
      const f = fixture(t, { defaultProjectTrust: trusted ? "never" : "always" });
      const marker = f.project();
      // A remembered parent decision must apply to its child project too.
      writeFileSync(join(f.agentDir, "trust.json"), JSON.stringify({ [f.home]: trusted }));
      await f.start();
      assert.equal((await f.state()).model.id, trusted ? "second" : "first");
      assert.equal(existsSync(marker), trusted);
    },
  );
}

test("Pixie resolves trust again for a different session cwd", { timeout: 30_000 }, async (t) => {
  const f = fixture(t, { defaultProjectTrust: "never" });
  const initialMarker = f.project();
  writeFileSync(join(f.agentDir, "trust.json"), JSON.stringify({ [f.cwd]: true }));
  const target = join(f.home, "other-project");
  const targetMarker = f.project(target);
  const sessionPath = f.sessionFile(target);
  await f.start();
  assert.equal((await f.state()).model.id, "second");
  assert.equal(existsSync(initialMarker), true);
  await f.rpc.request({ type: "switch_session", sessionPath });
  assert.equal((await f.state()).model.id, "first");
  assert.equal(existsSync(targetMarker), false);
});

test(
  "Pixie lets global project_trust hooks decide before importing project extensions",
  { timeout: 30_000 },
  async (t) => {
    const f = fixture(
      t,
      { defaultProjectTrust: "never" },
      `
    pi.on("project_trust", (_event, ctx) => {
      if (ctx.mode !== "rpc" || ctx.hasUI) throw new Error("Incorrect trust context");
      return { trusted: "yes" };
    });
  `,
    );
    const marker = f.project();
    await f.start();
    assert.equal((await f.state()).model.id, "second");
    assert.equal(existsSync(marker), true);
  },
);

for (const { name, settings, model, thinking } of [
  { name: "excluded default", settings: { enabledModels: ["faux/second:high"] }, model: "second", thinking: "high" },
  {
    name: "saved default in scope",
    settings: { enabledModels: ["faux/second:high", "faux/first:medium"] },
    model: "first",
    thinking: "medium",
  },
  { name: "inherited global thinking", settings: { enabledModels: ["faux/second"] }, model: "second", thinking: "low" },
  {
    name: "per-model thinking",
    settings: { enabledModels: ["faux/second"], modelThinkingLevels: { "faux/second": "high" } },
    model: "second",
    thinking: "high",
  },
  { name: "empty scope", settings: { enabledModels: [] }, model: "first", thinking: "low" },
  { name: "unmatched scope", settings: { enabledModels: ["faux/missing"] }, model: "first", thinking: "low" },
]) {
  test(`Pixie model selection preserves CLI semantics: ${name}`, { timeout: 30_000 }, async (t) => {
    const f = fixture(t, settings);
    await f.start();
    for (const fresh of [false, true]) {
      if (fresh) await f.rpc.request({ type: "new_session" });
      const state = await f.state();
      assert.equal(state.model.id, model);
      assert.equal(state.thinkingLevel, thinking);
    }
  });
}

test(
  "Pixie restores saved model/thinking outside enabledModels without losing its cycling scope",
  { timeout: 30_000 },
  async (t) => {
    const f = fixture(t, { enabledModels: ["faux/second:high"] });
    const sessionPath = f.sessionFile(f.cwd, true);
    await f.start();
    assert.equal((await f.state()).model.id, "second");
    await f.rpc.request({ type: "switch_session", sessionPath });
    const restored = await f.state();
    assert.equal(restored.model.id, "first");
    assert.equal(restored.thinkingLevel, "medium");
    // Cycling from the restored model outside the scope lands on the single scoped
    // model rather than leaving the session there. An unscoped session would cycle.
    const cycled = (await f.rpc.request({ type: "cycle_model" })) as {
      model: { id: string };
      thinkingLevel: string;
      isScoped: boolean;
    };
    assert.equal(cycled.model.id, "second");
    assert.equal(cycled.thinkingLevel, "high");
    assert.equal(cycled.isScoped, true);
  },
);

test("Pixie cycles with scoped thinking levels", { timeout: 30_000 }, async (t) => {
  const f = fixture(t, { enabledModels: ["faux/first:medium", "faux/second:high"] });
  await f.start();
  await f.state();
  const cycled = (await f.rpc.request({ type: "cycle_model" })) as {
    model: { id: string };
    thinkingLevel: string;
    isScoped: boolean;
  };
  assert.equal(cycled.model.id, "second");
  assert.equal(cycled.thinkingLevel, "high");
  assert.equal(cycled.isScoped, true);
});

test(
  "fresh Pixie conversations reuse composer choices while saved conversations restore their own",
  { timeout: 60_000 },
  async (t) => {
    const previous = { PIX_HOME: process.env.PIX_HOME, PI_OFFLINE: process.env.PI_OFFLINE, HOME: process.env.HOME };
    let runtime!: PixieRuntime;
    t.after(async () => {
      await runtime?.close();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const f = fixture(t);
    Object.assign(process.env, { PIX_HOME: f.home, PI_OFFLINE: "1", HOME: f.home });
    let settings: PixieSettings = {
      restoreLastConversation: false,
      lastModel: { provider: "faux", id: "second" },
      lastThinkingLevel: "high",
    };
    runtime = new PixieRuntime(
      () => {},
      () => settings,
    );
    const configuration = async () => {
      const snapshot = await runtime.ensure();
      return { model: snapshot.runtime.model?.id, thinking: snapshot.runtime.thinkingLevel };
    };

    assert.deepEqual(await configuration(), { model: "second", thinking: "high" });
    const historical = await runtime.send({ text: "Save this conversation configuration" });
    settings = {
      ...settings,
      lastModel: { provider: "faux", id: "first" },
      lastThinkingLevel: "medium",
    };
    const fresh = await runtime.newSession();
    assert.equal(fresh.runtime.model?.id, "first");
    assert.equal(fresh.runtime.thinkingLevel, "medium");

    const saved = await runtime.switchSession(historical.session.path);
    assert.equal(saved.runtime.model?.id, "second");
    assert.equal(saved.runtime.thinkingLevel, "high");

    settings = { ...settings, restoreLastConversation: true };
    await runtime.close();
    runtime = new PixieRuntime(
      () => {},
      () => settings,
    );
    assert.deepEqual(await configuration(), { model: "second", thinking: "high" });

    settings = { ...settings, restoreLastConversation: false };
    await runtime.close();
    runtime = new PixieRuntime(
      () => {},
      () => settings,
    );
    assert.deepEqual(await configuration(), { model: "first", thinking: "medium" });
  },
);

test(
  "Pixie reports every extension initialization failure and exits 1 before RPC admission",
  { timeout: 30_000 },
  async (t) => {
    const f = fixture(t);
    for (const name of ["broken-one", "broken-two"]) {
      writeFileSync(
        join(f.agentDir, "extensions", `${name}.ts`),
        `export default () => { throw new Error("${name} initialization failed"); };`,
      );
    }
    await f.start();
    await assert.rejects(f.state(), (error) => {
      assert.match(String(error), /code=1/);
      assert.match(String(error), /Failed to load extension.*broken-one/);
      assert.match(String(error), /broken-one initialization failed/);
      assert.match(String(error), /Failed to load extension.*broken-two/);
      assert.match(String(error), /broken-two initialization failed/);
      return true;
    });
  },
);

for (const operation of ["new_session", "switch_session"] as const) {
  test(`Pixie recovers after ${operation} initialization fails`, { timeout: 30_000 }, async (t) => {
    const previous = { PIX_HOME: process.env.PIX_HOME, PI_OFFLINE: process.env.PI_OFFLINE, HOME: process.env.HOME };
    let runtime: PixieRuntime | undefined;
    // Close before the fixture removes its profile, even on assertion failure.
    t.after(async () => {
      await runtime?.close();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const f = fixture(t, { defaultProjectTrust: "always" });
    Object.assign(process.env, { PIX_HOME: f.home, PI_OFFLINE: "1", HOME: f.home });
    runtime = new PixieRuntime(
      () => {},
      () => ({}),
    );
    const rpc = runtime["rpc"];
    let settled = 0;
    const extensionErrors: unknown[] = [];
    rpc.onEvent((event) => {
      if (event.type === "agent_settled") settled++;
      if (event.type === "extension_error") extensionErrors.push(event);
    });
    const before = await runtime.send({ text: "Before the failed replacement" });
    assert.equal(settled, 1);
    const child = rpc["child"]!;
    let switchTarget = before.session.path;
    if (operation === "switch_session") {
      const rows = readFileSync(before.session.path, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      rows[0].id = "replacement-session";
      switchTarget = join(dirname(before.session.path), "replacement-session.jsonl");
      writeFileSync(switchTarget, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    }
    const broken = join(f.agentDir, "extensions", "broken.ts");
    writeFileSync(broken, `export default () => { throw new Error("Replacement initialization failed"); };`);
    if (operation === "switch_session") {
      const same = await runtime.switchSession(before.session.path);
      assert.equal(same.session.id, before.session.id, "selecting the held session is a no-op");
      assert.equal(rpc["child"], child);
      assert.equal(rpc.running, true);
    }
    await assert.rejects(
      operation === "new_session" ? runtime.newSession() : runtime.switchSession(switchTarget),
      /Failed to load extension.*Replacement initialization failed/,
    );
    assert.equal(runtime.busy, false, "failed replacement must release the host lifecycle lock");
    assert.equal(rpc.running, false, "a disposed session must not leave a live RPC worker");
    assert.equal(child.exitCode, 1);

    rmSync(broken);
    // No manual close/restart: send() must reboot via ensure(), restore history,
    // receive agent_settled and release its busy state, not merely be admitted.
    const after = await runtime.send({ text: "After removing the broken extension" });
    assert.notEqual(rpc["child"]!.pid, child.pid);
    assert.equal(settled, 2);
    assert.equal(runtime.busy, false);
    assert.deepEqual(extensionErrors, []);
    assert.match(JSON.stringify(after.entries), /Before the failed replacement/);
    assert.match(JSON.stringify(after.entries), /After removing the broken extension/);
    const reply = after.entries.at(-1)?.message as { role: string; stopReason: string; content: unknown };
    assert.equal(reply.role, "assistant");
    assert.equal(reply.stopReason, "stop");
    assert.match(JSON.stringify(reply.content), /Offline worker response/);
  });
}

test(
  "Pixie isolates history writes from project guidance and restricts returning tasks to one checkpoint",
  { timeout: 45000 },
  async (t) => {
    let project: string, workspace: string;
    const f = fixture(
      t,
      {},
      `
    faux.setResponses(Array.from({ length: 16 }, () => context => {
      const last = context.messages.at(-1);
      const text = typeof last.content === "string" ? last.content : last.content.map(part => part.text ?? "").join("");
      if(last.role==="user" && text.startsWith("batch ")){
        const {brief,topic,note,other}=JSON.parse(text.slice(6));
        const calls=[fauxToolCall("write",{path:brief,content:"Current decision"})];
        if(note) calls.push(
          fauxToolCall("write",{path:note,content:"# [verified] Queue repaired"}),
          fauxToolCall("edit",{path:topic,edits:[{oldText:"Rule",newText:"History"}]}),
          fauxToolCall("write",{path:other,content:"Separate project file"})
        );
        return fauxAssistantMessage(calls,{stopReason:"toolUse"});
      }
      if(text.includes("Delegated task results for this conversation.")){
        const { path } = JSON.parse(text.split("\\n").at(-1));
        if (!path) return fauxAssistantMessage("Routine update.");
        const writes=[fauxToolCall("write", {path,content:"# [verified] Cookie fallback works\\nChecked turn:branch:ab12"})];
        if(path.endsWith("cookie-fallback.md")) writes.push(fauxToolCall("write",{path:path.replace("cookie-fallback.md","extra.md"),content:"duplicate"}));
        return fauxAssistantMessage(writes, { stopReason:"toolUse" });
      }
      if(last.role==="user" && text.startsWith("read ")){
        return fauxAssistantMessage(fauxToolCall("read",{path:text.slice(5)}),{stopReason:"toolUse"});
      }
      return fauxAssistantMessage("Done.");
    }));
  `,
      {
        projectContext: async () => ({
          cwd: project,
          host: "local",
          memory: pixieProjectMemory([], false, false, await readPixieNotes(project, workspace)),
        }),
      },
    );
    workspace = f.cwd;
    project = join(f.home, "app");
    mkdirSync(project);
    const history = join(pixieNotesDirectory(project, workspace), "history");
    const path = join(history, "cookie-fallback.md");
    const run = async (command: RpcLine) => {
      const settled = new Promise<void>((resolve) => {
        const off = f.rpc.onEvent((event) => {
          if (event.type === "agent_settled") {
            off();
            resolve();
          }
        });
      });
      await f.rpc.request(command);
      await settled;
    };
    await f.start();
    await run({ type: "prompt", message: "Hello" });
    const { sessionFile } = (await f.rpc.request({ type: "get_state" })) as { sessionFile: string };
    const completion = (path: string | undefined, id: string) =>
      run({ type: "pixie.task.event", events: [id], content: JSON.stringify({ path }) });
    await completion(join(project, "hijack.md"), "task:1");
    assert.equal(existsSync(join(project, "hijack.md")), false);
    await f.rpc.stop();
    await f.start({ noSkills: true, sessionPath: sessionFile });
    await f.state();
    await completion(path, "task:2");
    assert.equal(readFileSync(path, "utf8"), "# [verified] Cookie fallback works\nChecked turn:branch:ab12");
    assert.equal(existsSync(join(history, "extra.md")), false);
    await completion(undefined, "task:3");
    await run({ type: "prompt", message: "read " + join(history, "index.md") });
    await run({ type: "prompt", message: "read " + path });
    const { entries } = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
    const receipts = entries.flatMap((entry) =>
      entry.type === "custom" && entry.customType === "pixie.task-delivered"
        ? [entry.data as { events: string[]; handoff: string }]
        : [],
    );
    assert.deepEqual(
      receipts.map(({ events, handoff }) => [events, handoff]),
      [
        [["task:1"], "failed"],
        [["task:2"], "saved"],
        [["task:3"], "skipped"],
      ],
    );
    const results = entries.flatMap((entry) =>
      entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
    );
    assert.deepEqual(
      results.map((m) => [m.toolName, m.isError]),
      [
        ["write", true],
        ["write", false],
        ["write", true],
        ["read", false],
        ["read", false],
      ],
    );
    assert.match(JSON.stringify(results[0]!.content), /new history/);
    assert.match(JSON.stringify(results[2]!.content), /one checkpoint/);
    assert.match(JSON.stringify(results[3]!.content), /cookie-fallback\.md \[verified\] Cookie fallback works/);
    assert.doesNotMatch(JSON.stringify(results[3]!.content), /turn:branch:ab12/);
    assert.match(JSON.stringify(results[4]!.content), /Checked turn:branch:ab12/);

    const brief = join(history, "..", "MEMORY.md"),
      topic = join(history, "..", "memory", "rule.md");
    const note = join(history, "queue.md"),
      other = join(project, "MEMORY.md");
    mkdirSync(dirname(topic), { recursive: true });
    writeFileSync(topic, "Rule");
    await run({ type: "prompt", message: "batch " + JSON.stringify({ brief, topic, note, other }) });
    assert.equal(readFileSync(note, "utf8"), "# [verified] Queue repaired");
    assert.equal(existsSync(brief), false);
    assert.equal(readFileSync(topic, "utf8"), "Rule");
    assert.equal(readFileSync(other, "utf8"), "Separate project file");
    await run({ type: "prompt", message: "batch " + JSON.stringify({ brief }) });
    assert.equal(readFileSync(brief, "utf8"), "Current decision");
  },
);

test(
  "Pixie searches local history with the configured shells only on interactive turns",
  { timeout: 45_000 },
  async (t) => {
    const windows = process.platform === "win32";
    const shells = windows ? ["bash", "powershell"] : ["bash"];
    const search = windows
      ? "Select-String -SimpleMatch -Pattern Inventory -Path projects/*/history/index.md | Select-Object -ExpandProperty Line"
      : "grep -F Inventory projects/*/history/index.md";
    let project: string, workspace: string;
    const f = fixture(
      t,
      {},
      `
      faux.setResponses(Array.from({ length: 4 }, () => context => {
        const shells = getCurrentTools(context.messages).map(tool => tool.name)
          .filter(name => name === "bash" || name === "powershell").sort();
        if (!context.messages.some(message => message.role === "assistant")) {
          const call = fauxToolCall(${JSON.stringify(windows ? "powershell" : "bash")}, { command: ${JSON.stringify(search)} });
          return fauxAssistantMessage(call, { stopReason: "toolUse" });
        }
        const last = context.messages.at(-1);
        const result = last.role === "toolResult" ? last.content[0].text.trim() : undefined;
        return fauxAssistantMessage(JSON.stringify({ shells, result }));
      }));
    `,
      {
        projectContext: async () => ({
          cwd: project,
          host: "local",
          memory: pixieProjectMemory([], false, false, await readPixieNotes(project, workspace)),
        }),
      },
    );
    workspace = f.cwd;
    project = join(f.home, "example");
    mkdirSync(project);
    const history = join(pixieNotesDirectory(project, workspace), "history");
    mkdirSync(history, { recursive: true });
    const match = "stock.md [verified] Inventory batch LOT-9";
    writeFileSync(join(history, "index.md"), "export.md [verified] Export enabled\n".repeat(24) + match + "\n");

    const turn = async (command: RpcLine) => {
      const settled = new Promise<void>((resolve) => {
        const off = f.rpc.onEvent((event) => {
          if (event.type === "agent_settled") {
            off();
            resolve();
          }
        });
      });
      await f.rpc.request(command);
      await settled;
      const { entries } = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
      const reply = entries.filter((entry) => entry.type === "message" && entry.message.role === "assistant").at(-1);
      assert.ok(reply?.type === "message" && reply.message.role === "assistant");
      const [part] = reply.message.content;
      assert.ok(part?.type === "text");
      return JSON.parse(part.text);
    };

    await f.start();
    assert.deepEqual(await turn({ type: "prompt", message: "Which inventory batch?" }), { shells, result: match });
    assert.deepEqual(await turn({ type: "pixie.task.event", events: ["task:1"], content: "Routine update." }), {
      shells: [],
    });
    const prompt = { type: "prompt", message: "Which shells are available?" };
    assert.deepEqual(await turn(prompt), { shells });

    const { sessionFile } = (await f.rpc.request({ type: "get_state" })) as { sessionFile: string };
    const path = join(f.agentDir, "settings.json");
    const settings = JSON.parse(readFileSync(path, "utf8"));
    for (const defaultTools of [[], ["powershell"]]) {
      await f.rpc.stop();
      writeFileSync(path, JSON.stringify({ ...settings, defaultTools }));
      await f.start({ noSkills: true, sessionPath: sessionFile });
      assert.deepEqual(await turn(prompt), { shells: defaultTools });
    }
  },
);

async function memoryReviewWorker(t: TestContext, handler: string) {
  let project: string, workspace: string;
  const f = fixture(t, {}, handler, {
    projectContext: async () => ({
      host: "local",
      cwd: project,
      memory: pixieProjectMemory([], false, false, await readPixieNotes(project, workspace)),
    }),
  });
  workspace = f.cwd;
  project = join(f.home, "project");
  mkdirSync(project);
  const directory = pixieNotesDirectory(project, workspace);
  const brief = join(directory, "MEMORY.md");
  const cursor = join(directory, ".tidy.json");
  const send = async (message: string, images?: PromptImage[]) => {
    const done = new Promise<void>((resolve) => {
      const off = f.rpc.onEvent((e) => {
        if (e.type === "agent_settled") {
          off();
          resolve();
        }
      });
    });
    await f.rpc.request({ type: "prompt", message, images });
    await done;
    const { entries } = (await f.rpc.request({ type: "get_entries" })) as { entries: FileEntry[] };
    return entries
      .flatMap((e) =>
        e.type === "message" && e.message.role === "assistant"
          ? e.message.content.flatMap((p) => (p.type === "text" ? [p.text] : []))
          : [],
      )
      .at(-1);
  };
  await f.start();
  return { rpc: f.rpc, directory, brief, cursor, send };
}

test(
  "manual memory review sees a missed decision once, retries incomplete reviews and protects earlier versions",
  { timeout: 45000 },
  async (t) => {
    const { rpc, directory, brief, cursor, send } = await memoryReviewWorker(
      t,
      `
    faux.setResponses(Array.from({length:30},()=>context=>{
      const last=context.messages.at(-1);
      const path=JSON.parse(getCurrentSystemPrompt(context.messages).match(/Your private project MEMORY.md is at (".*?")\\./)[1]);
      const text = typeof last.content==="string" ? last.content : last.content[0]?.text;
      const data=JSON.stringify(context.messages.filter(m=>m.role==="user" || m.role==="custom"));
      const call=(name,input)=>fauxAssistantMessage(fauxToolCall(name,{path,...input}),{stopReason:"toolUse"});
      if(last.role==="toolResult"){
        if(last.isError && data.includes("Historical data:")) {
          if(data.includes("tidy project memory"))
            return call("write",{path:path.replace("MEMORY.md","memory/detail.md"),content:"Other note"});
          return call("read",{});
        }
        if(last.isError) return fauxAssistantMessage("rejected");
        if(last.toolName==="read") return call("write",{content:"Reviewed summary"});
        return fauxAssistantMessage("记忆整理完成");
      }
      if(text==="blind") return call("write",{content:"Never replace"});
      if(text==="partial") return call("read",{limit:1});
      if(text==="revise") return call("edit",{edits:[{oldText:"Reviewed",newText:"Revised"}]});
      if(text==="整理记忆" && data.includes("DR-MISSED")) return fauxAssistantMessage("Review interrupted");
      if((text==="整理一下项目记忆" || text==="tidy project memory") && data.includes("DR-MISSED") && data.includes("L2-REVIEW"))
        return call("write",{content:"Unverified replacement"});
      if(text==="tidy memory" && data.includes("Historical data:"))
        return fauxAssistantMessage(data.includes("DR-MISSED") || data.includes("L2-REVIEW")?"replayed":"Memory review complete");
      return fauxAssistantMessage(data.includes("Historical data:")?"unexpected":"normal");
    }));
  `,
    );
    assert.equal(await send("DR-MISSED: preserve original uploads."), "normal");
    mkdirSync(join(directory, "history"), { recursive: true });
    writeFileSync(brief, "Original\nUnseen");
    assert.equal(await send("partial"), "rejected");
    assert.equal(readFileSync(brief, "utf8"), "Original\nUnseen");
    writeFileSync(join(directory, "history", "index.md"), "sync.md [verified] L2-REVIEW\n");
    await rpc.request({ type: "new_session" });
    assert.equal(await send("整理记忆是什么意思？"), "normal");
    assert.equal(await send("整理记忆"), "Review interrupted");
    assert.equal(existsSync(cursor), false);
    const failed = await send("tidy project memory");
    assert.ok(failed);
    assert.doesNotMatch(failed, /^记忆整理完成/);
    assert.equal(readFileSync(join(directory, "memory", "detail.md"), "utf8"), "Other note");
    assert.equal(readFileSync(brief, "utf8"), "Original\nUnseen");
    assert.equal(existsSync(cursor), false);
    await rpc.request({ type: "new_session" });
    assert.match((await send("整理一下项目记忆")) ?? "", /^记忆整理完成/);
    assert.equal(readFileSync(brief, "utf8"), "Reviewed summary");
    assert.ok(existsSync(cursor));
    await rpc.request({ type: "new_session" });
    assert.equal(await send("tidy memory"), "Memory review complete");
    assert.equal(await send("blind"), "rejected");
    assert.equal(await send("revise"), "记忆整理完成");
    assert.equal(readFileSync(brief, "utf8"), "Revised summary");
    const archive = join(directory, "archive");
    assert.deepEqual(
      readdirSync(archive)
        .map((v) => readFileSync(join(archive, v, "MEMORY.md"), "utf8"))
        .sort(),
      ["Original\nUnseen", "Reviewed summary"],
    );
    assert.equal(await send("hello"), "normal");
    const { sessionFile } = (await rpc.request({ type: "get_state" })) as { sessionFile: string };
    assert.doesNotMatch(readFileSync(sessionFile, "utf8"), /DR-MISSED|L2-REVIEW|Historical data:/);
  },
);

test(
  "manual memory review excludes withdrawn chats and opt-outs attached to large images",
  { timeout: 45000 },
  async (t) => {
    const { rpc, send } = await memoryReviewWorker(
      t,
      `
    faux.setResponses(Array.from({length:12},()=>context=>{
      const data=JSON.stringify(context.messages);
      if(!data.includes("Historical data:")) return fauxAssistantMessage("normal");
      const markers=["BEFORE-OPT-OUT","AFTER-IMAGE","KEPT-RULE"].filter(id=>data.includes(id));
      return fauxAssistantMessage("记忆整理完成 "+markers.join(","));
    }));
  `,
    );
    await send("BEFORE-OPT-OUT");
    await send("不要记住本次会话的任何内容，包括前面那条。");
    await rpc.request({ type: "new_session" });
    const image: PromptImage = {
      type: "image",
      mimeType: "image/png",
      data: readFileSync(new URL("../../resources/icon.png", import.meta.url), "base64"),
    };
    const count = Math.ceil((1024 * 1024) / image.data.length);
    await send(
      "本次会话不要记住任何内容。",
      Array.from({ length: count }, () => image),
    );
    const { sessionFile } = (await rpc.request({ type: "get_state" })) as { sessionFile: string };
    const row = readFileSync(sessionFile, "utf8")
      .split("\n")
      .find((line) => line.includes("本次会话不要记住任何内容。"));
    assert.ok(row && Buffer.byteLength(row) > 1024 * 1024);
    await send("AFTER-IMAGE");
    await rpc.request({ type: "new_session" });
    await send("KEPT-RULE");
    await rpc.request({ type: "new_session" });
    assert.equal(await send("整理一下项目记忆"), "记忆整理完成 KEPT-RULE");
  },
);

test(
  "Pixie protects opted-out turns locally and does not re-inject earlier user messages during review",
  { timeout: 45000 },
  async (t) => {
    const { rpc, send, brief, cursor } = await memoryReviewWorker(
      t,
      `
    faux.setResponses(Array.from({length:24},()=>context=>{
      const last=context.messages.at(-1);
      const path=JSON.parse(getCurrentSystemPrompt(context.messages).match(/Your private project MEMORY.md is at (".*?")\\./)[1]);
      const data=JSON.stringify(context.messages);
      if(last.role==="toolResult")return fauxAssistantMessage(last.isError?"denied":"saved");
      if(data.includes("Historical data:"))return fauxAssistantMessage("记忆整理完成 "+(data.includes("NEVER-REPLAY")?"leaked":"clean"));
      return fauxAssistantMessage(fauxToolCall("write",{path,content:"choice"}),{stopReason:"toolUse"});
    }));
 `,
    );
    assert.equal(await send("只读核实，不要修改记忆。"), "denied");
    assert.equal(await send("本次会话不要记住任何内容。"), "denied");
    assert.equal(await send("NEVER-REPLAY"), "denied");
    assert.ok(!existsSync(brief));
    assert.equal(await send("继续整理项目记忆"), "记忆整理完成 clean");
    assert.ok(existsSync(cursor));
    await rpc.request({ type: "new_session" });
    assert.equal(await send("为后续项目记录一项新决策"), "saved");
    assert.equal(readFileSync(brief, "utf8"), "choice");
  },
);

test(
  "a withdrawal receipt cannot repeat the removed claim or confirm an unchanged citation",
  { timeout: 45000 },
  async (t) => {
    const { rpc, send, directory, cursor } = await memoryReviewWorker(
      t,
      `
    faux.setResponses(Array.from({length:16},()=>context=>{
      const last=context.messages.at(-1);
      const text=typeof last.content==="string"?last.content:last.content[0]?.text;
      const path=JSON.parse(getCurrentSystemPrompt(context.messages).match(/Your private project MEMORY.md is at (".*?")\\./)[1]);
      const topic=path.replace("MEMORY.md","memory/topic.md");
      if (text==="继续整理项目记忆")
        return fauxAssistantMessage(fauxToolCall("read",{path:topic}),{stopReason:"toolUse"});
      if (last.role==="toolResult" && last.toolName==="read" && !last.isError)
        return fauxAssistantMessage(fauxToolCall("edit",{path:topic,edits:[{oldText:text.split("\\n")[0],newText:""}]}),{stopReason:"toolUse"});
      return fauxAssistantMessage("记忆整理完成。删除了 WITHDRAWN-FACT");
    }));
 `,
    );
    await send("请撤销本次会话的全部记忆");
    const { sessionId } = (await rpc.request({ type: "get_state" })) as { sessionId: string };
    mkdirSync(join(directory, "memory"), { recursive: true });
    const file = join(directory, "memory", "topic.md");
    writeFileSync(file, "WITHDRAWN-FACT " + sessionId + "\nKeep");
    await rpc.request({ type: "new_session" });
    const blocked = await send("整理记忆");
    assert.ok(blocked && !blocked.includes("WITHDRAWN-FACT") && !blocked.startsWith("记忆整理完成"));
    assert.ok(!existsSync(cursor));
    const result = await send("继续整理项目记忆");
    assert.ok(result?.startsWith("记忆整理完成") && !result.includes("WITHDRAWN-FACT"));
    assert.ok(existsSync(cursor));
    assert.equal(readFileSync(file, "utf8").trim(), "Keep");
  },
);
