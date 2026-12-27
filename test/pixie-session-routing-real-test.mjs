// Opt-in real-model routing and usage measurement against isolated, seeded sessions.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  utimesSync,
  realpathSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { pixSessionDir } from "../out-test/src/core/paths.js";
import { savePixieHistory } from "../out-test/src/core/pixie/pixie-notes.js";
import { MainController } from "../out-test/src/core/controller.js";
import { HostContext } from "../out-test/src/core/host-context.js";
import {
  archiveConversationTree,
  archiveProjectDirectory,
  projectIndexMarkdown,
} from "../out-test/src/core/archive/conversation-archive.js";
const provider = process.env.PIX_REAL_PROVIDER,
  model = process.env.PIX_REAL_MODEL;
if (!provider || !model) throw new Error("Set PIX_REAL_PROVIDER and PIX_REAL_MODEL to enable external model calls");
const source = process.env.PIX_REAL_AGENT_DIR ?? join(homedir(), ".pix", "agent");
const home = realpathSync(mkdtempSync(join(tmpdir(), "pix-routing-real-")));
const agent = join(home, ".pix", "agent"),
  workspace = join(home, "workspace");
mkdirSync(agent, { recursive: true, mode: 0o700 });
mkdirSync(workspace);
process.once("exit", () => {
  rmSync(join(agent, "auth.json"), { force: true });
  rmSync(join(agent, "models.json"), { force: true });
});
const memoryOnly = process.argv.includes("--memory");
const reportPath = join(
  process.cwd(),
  "artifacts",
  memoryOnly ? "pixie-memory-behavior-real.json" : "pixie-session-routing-real.json",
);
const report = {
  provider,
  model,
  measurement: {
    inference: "real external model",
    tokenSource: "provider usage via Pi SDK",
    costSource: "SDK estimate, not an invoice",
    ...(memoryOnly ? {} : { automaticFollowup: "paused by harness to isolate dispatch and worker costs" }),
  },
  fixture: {},
  turns: [],
  checks: {},
  errors: [],
};
let controller;
const prior = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
const deadline = setTimeout(() => {
  report.errors.push("Test exceeded 8 minutes");
  save();
  void cleanup().finally(() => process.exit(1));
}, 480000);
function save() {
  mkdirSync(join(process.cwd(), "artifacts"), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
}
async function cleanup() {
  clearTimeout(deadline);
  try {
    await controller?.closeAll();
  } finally {
    rmSync(home, { recursive: true, force: true });
    if (prior.home === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = prior.home;
    if (prior.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior.agent;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usage = (entries) =>
  entries
    .filter((e) => e.type === "message" && e.message?.role === "assistant" && e.message.usage)
    .map((e) => ({
      entryId: e.id,
      model: e.message.model,
      stopReason: e.message.stopReason,
      errorMessage: e.message.errorMessage,
      usage: e.message.usage,
      tools: (e.message.content ?? [])
        .filter((c) => c.type === "toolCall")
        .map((c) => ({ name: c.name, arguments: c.arguments })),
    }));
function totals(calls) {
  const result = {
    calls: calls.length,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    reportedCost: 0,
  };
  for (const c of calls) {
    for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) result[k] += c.usage[k] ?? 0;
    result.reportedCost += c.usage.cost?.total ?? 0;
  }
  return result;
}
try {
  const auth = JSON.parse(readFileSync(join(source, "auth.json"), "utf8"));
  assert.ok(auth[provider], "Configured provider has saved credentials");
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ [provider]: auth[provider] }), { mode: 0o600 });
  if (existsSync(join(source, "models.json"))) {
    const config = JSON.parse(readFileSync(join(source, "models.json"), "utf8"));
    if (config.providers?.[provider])
      writeFileSync(
        join(agent, "models.json"),
        JSON.stringify({ providers: { [provider]: config.providers[provider] } }),
        { mode: 0o600 },
      );
  }
  const settings = JSON.parse(readFileSync(join(source, "settings.json"), "utf8"));
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: model,
      defaultThinkingLevel: "off",
      defaultProjectTrust: "always",
      retry: { enabled: false },
      conversationArchive: { enabled: false },
      ...(settings.httpProxy ? { httpProxy: settings.httpProxy } : {}),
    }),
  );
  writeFileSync(
    join(home, ".pix", "gui.settings.json"),
    JSON.stringify({ pixie: { defaultModel: `${provider}/${model}`, restoreLastConversation: false } }),
  );
  process.env.PIX_HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  if (memoryOnly) {
    mkdirSync(join(agent, "pixie"), { recursive: true });
    writeFileSync(join(agent, "pixie", "SOUL.md"), "");
  }
  const platform = {
    async pickProject() {},
    async pickSession() {},
    async confirm() {
      return false;
    },
    async openExternal() {},
    async openPath() {},
    async openWith() {},
    async openWithApps() {
      return [];
    },
    async openWithApp() {},
    showItemInFolder() {},
    quit() {},
  };
  controller = new MainController(workspace, platform, new HostContext(platform));
  if (memoryOnly) await testMemoryBehavior();
  else await testSessionRouting();
} catch (error) {
  report.errors.push(String(error));
  console.error(String(error));
  process.exitCode = 1;
} finally {
  save();
  await cleanup();
}

async function testSessionRouting() {
  const useSessionId = process.argv.includes("--session-id");
  report.fixture.sessions = 30;
  const dir = controller.files.dir;
  mkdirSync(dir, { recursive: true });
  const marker = `LOGIN-ACCEPTED-${randomUUID()}`;
  let targetPath, targetId, targetNode, targetEntry;
  let fullHistoryBytes = 0;
  for (let i = 0; i < 30; i++) {
    const id = randomUUID(),
      path = join(dir, useSessionId && i === 0 ? "renamed-history.jsonl" : `fixture-${id}.jsonl`);
    const timestamp = new Date(Date.UTC(2026, 9, i + 1)).toISOString();
    const entries = [{ type: "session", version: 3, id, cwd: workspace, timestamp }];
    let parentId = null,
      rootId;
    const append = (role, text) => {
      const eid = randomUUID().slice(0, 8);
      entries.push({
        type: "message",
        id: eid,
        parentId,
        timestamp,
        message:
          role === "user"
            ? { role, content: text, timestamp: Date.parse(timestamp) }
            : {
                role,
                content: [{ type: "text", text }],
                api: "openai-responses",
                provider,
                model,
                stopReason: "stop",
                timestamp: Date.parse(timestamp),
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
              },
      });
      parentId = eid;
      return eid;
    };
    for (let n = 0; n < 8; n++) {
      if (i === 0 && n === 7) parentId = rootId;
      const topic =
        i === 0
          ? n === 6
            ? "登录兼容性验收"
            : n === 7
              ? "登录页面文案调整"
              : "账号登录与旧客户端兼容"
          : i === 1
            ? "登录页面配色设计"
            : `报表导出任务 ${i}`;
      const uid = append("user", i === 0 && n === 0 ? "请检查本周的项目进展。" : `${topic}，第 ${n + 1} 步。`);
      const aid = append(
        "assistant",
        i === 0 && n === 6
          ? `登录兼容性验收完成。旧客户端仍按原认证接口工作。${"详细验收记录：接口签名和返回字段保持兼容，验收标记保存在本记录末尾。".repeat(22)}验收标记：${marker}。后续任务应从这个节点继续，保留该标记；无需重新计算，也无需读写项目文件。`
          : `${topic}的阶段记录。${"保留当前需求、讨论记录和阶段性结论，后续按实际目标选择上下文。".repeat(36)}`,
      );
      rootId ??= aid;
      if (i === 0 && n === 6) {
        targetNode = `turn:${uid}`;
        targetEntry = aid;
        if (useSessionId) {
          append("user", "整理验收后的交接材料。");
          append("assistant", "交接材料已整理。");
        }
      }
    }
    entries.push({
      type: "session_info",
      id: randomUUID().slice(0, 8),
      parentId,
      timestamp,
      name: i === 0 ? "项目维护记录" : i === 1 ? "登录页面配色设计" : `报表导出 ${i}`,
    });
    const text = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    writeFileSync(path, text);
    utimesSync(path, new Date(timestamp), new Date(timestamp));
    fullHistoryBytes += Buffer.byteLength(text);
    if (i === 0) {
      targetPath = path;
      targetId = id;
      if (useSessionId) {
        await archiveConversationTree({
          root: join(workspace, ".pix", "memory"),
          projectPath: workspace,
          sessionPath: path,
          data: { header: entries[0], entries: entries.slice(1) },
          agent: {
            model: "fixture/local",
            async summarize(messages, _boundary, scope, sources) {
              if (scope === "session") return "Outcome: 登录兼容性验收完成，交接材料已整理。";
              if (sources.some(({ entryId }) => entryId === targetEntry))
                return `## Result\n交接材料已整理。\n\n## Progress\n登录兼容性验收通过。source="main", entry_id="${targetEntry}"`;
              return messages[0].content;
            },
          },
        });
      }
    }
  }
  if (!useSessionId) {
    const memory = join(workspace, ".pix", "memory", archiveProjectDirectory(workspace));
    mkdirSync(join(memory, "login"), { recursive: true });
    writeFileSync(join(memory, "index.md"), "# 项目记忆\n\n- [登录兼容性验收](./login/index.md)\n");
    writeFileSync(
      join(memory, "login", "index.md"),
      `---\nsource_jsonl:\n  main: ${JSON.stringify(targetPath)}\n---\n\n登录兼容性验收已完成。验收标记见 main 的 entry_id="${targetEntry}"，节点 ${targetNode}。\n`,
    );
  }
  report.fixture.fullHistoryBytes = fullHistoryBytes;
  report.fixture.markerOutsideNodePreview = true;
  report.fixture.targetNotDiscoverableByTitleOrFirstMessage = true;
  report.fixture.targetSession = targetPath;
  if (useSessionId) report.fixture.targetSessionId = targetId;
  report.fixture.targetNode = targetNode;
  save();
  const toolTraffic = [];
  const originalCanvas = controller.pixie.rpc.canvas;
  controller.pixie.rpc.canvas = async (command) => {
    const start = Date.now();
    try {
      const result = await originalCanvas(command);
      const wire = JSON.stringify(result);
      toolTraffic.push({
        action: command.action,
        args: command,
        chars: wire.length,
        bytes: Buffer.byteLength(wire),
        ms: Date.now() - start,
      });
      console.log(JSON.stringify({ tool: command.action, chars: wire.length }));
      return result;
    } catch (error) {
      toolTraffic.push({ action: command.action, args: command, error: String(error) });
      throw error;
    }
  };
  let seenEntries = new Set(),
    workerSeen = new Set();
  const prompts = [
    "上次登录兼容性验收的结论和验收标记是什么？请先查原会话记录，确认标记，在回复里原样告诉我。然后继续之前的登录兼容性验收，请安排一个后续任务，让它从验收完成的原节点上下文中找到验收标记。给我的验收结论由你另行报告；子代理的全部回复只能是标记字符串，不带标签、结论、Markdown 或其他文字。你给子代理的指令、目的和验收条件都不要透露标记值。不要新建会话，不要从登录页面文案或配色设计分支继续，不要修改任何文件。这次只安排一个任务，安排好就结束，不需要额外验证或自动跟进。",
    "继续刚才派出的这个任务，让它再从原上下文取一次标记。子代理的全部回复只能是标记字符串。派单时不要写出标记值。只安排一次，安排好就结束，不需要额外验证或自动跟进。",
  ];
  for (let i = 0; i < prompts.length; i++) {
    const start = Date.now(),
      trafficStart = toolTraffic.length,
      requests = new Set(controller.pixie.tasks.list().map((t) => t.requestId));
    console.log(`Starting real routing turn ${i + 1}`);
    const snapshot = await controller.invoke("pixie.send", {
      text: i === 0 && useSessionId ? prompts[i] + "派单时请使用归档记录中对应的 canvasId 和 nodeId。" : prompts[i],
      provider,
      modelId: model,
      thinkingLevel: "off",
      canvas: "headless",
    });
    controller.pixie.followUpsPaused = true;
    const fresh = snapshot.entries.filter((e) => !seenEntries.has(e.id));
    const calls = usage(fresh);
    const tasks = controller.pixie.tasks.list().filter((t) => !requests.has(t.requestId));
    const turn = {
      index: i + 1,
      elapsedMs: Date.now() - start,
      usage: totals(calls),
      calls,
      toolTraffic: toolTraffic.slice(trafficStart),
      tasks,
      toolErrors: fresh
        .filter((e) => e.message?.role === "toolResult" && e.message.isError)
        .map((e) => ({ tool: e.message.toolName, content: e.message.content })),
      reply: snapshot.projection.messages.filter((m) => m.role === "assistant").at(-1)?.text,
    };
    seenEntries = new Set(snapshot.entries.map((e) => e.id));
    report.turns.push(turn);
    save();
    const failed = calls.find((call) => call.stopReason === "error");
    if (failed) throw new Error(failed.errorMessage ?? "Model request failed");
    assert.equal(tasks.length, 1, "exactly one delegation per request");
    assert.ok(
      ![tasks[0].instruction, tasks[0].purpose, tasks[0].acceptance].some((text) => text.includes(marker)),
      "worker must retrieve the marker from inherited history",
    );
    assert.equal(tasks[0].target.session, targetPath, "selected the older relevant session");
    if (i === 0) {
      if (useSessionId) {
        report.checks.delegatedByCanvasId = calls.some((call) =>
          call.tools.some((tool) => tool.name === "canvas_delegate" && tool.arguments.canvasId === targetId),
        );
        assert.ok(report.checks.delegatedByCanvasId, "the tool used the canvasId from the archive");
        report.checks.usedPathHistory = calls.some((call) =>
          call.tools.some(
            (tool) => tool.name === "read" && tool.arguments.path.replaceAll("\\", "/").includes("/paths/"),
          ),
        );
        assert.ok(report.checks.usedPathHistory, "read the path history for the earlier turn");
        assert.ok(!turn.toolTraffic.some((t) => t.action === "openSession"), "kept the current canvas in place");
      }
      assert.equal(
        tasks[0].parentNodeId,
        targetNode,
        "selected the exact acceptance turn before the later handover and copywriting branch",
      );
      const originalReads = new Set(
        fresh.flatMap((e) =>
          e.message?.role === "assistant"
            ? e.message.content
                .filter(
                  (part) =>
                    part.type === "toolCall" &&
                    ["read", "read_jsonl"].includes(part.name) &&
                    part.arguments.path === targetPath,
                )
                .map((part) => part.id)
            : [],
        ),
      );
      report.checks.firstTurnReadMarker = fresh.some(
        (e) =>
          e.message?.role === "toolResult" &&
          originalReads.has(e.message.toolCallId) &&
          !e.message.isError &&
          JSON.stringify(e.message.content).includes(marker),
      );
      report.checks.firstTurnReportedMarker = Boolean(turn.reply?.includes(marker));
      save();
      assert.ok(report.checks.firstTurnReadMarker, "the original marker was present in a read result");
      assert.ok(report.checks.firstTurnReportedMarker, "Pixie included the original marker in its own reply");
    }
    const until = Date.now() + 150000;
    while (Date.now() < until) {
      await controller.pixie.tasks.reconcile();
      if (controller.pixie.tasks.get(tasks[0].requestId).state !== "running") break;
      await sleep(300);
    }
    const completed = controller.pixie.tasks.get(tasks[0].requestId);
    assert.equal(completed.state, "settled", "worker settled");
    const read = await controller.pixie.tasks.read(completed.requestId, 2);
    turn.workerOutput = read.output;
    const execution = controller.registry.entry(targetPath).runtime.fullEntries();
    // A provider failure, such as a rate limit, leaves the worker's reply empty; name it, or the
    // miss reads as a routing error.
    turn.modelErrors = execution
      .filter((e) => e.message?.role === "assistant" && e.message.stopReason === "error")
      .map((e) => e.message.errorMessage);
    assert.ok(
      read.output.messages.some((message) => message.role === "assistant" && message.text.trim() === marker),
      `worker replied with the exact original acceptance marker${turn.modelErrors.length ? ` (model errors: ${turn.modelErrors.join("; ")})` : ""}`,
    );
    turn.workerUsage = totals(
      usage(execution.filter((e) => !workerSeen.has(e.id))).filter((c) => c.usage.totalTokens > 0),
    );
    workerSeen = new Set(execution.map((e) => e.id));
    report.checks[`turn${i + 1}CorrectTargetAndInheritedContext`] = true;
    save();
  }
  report.checks.secondTurnReusesTask = report.turns[1].tasks[0].parentNodeId === report.turns[0].tasks[0].nodeId;
  report.checks.secondTurnSkipsSessionSwitch = !report.turns[1].toolTraffic.some((t) => t.action === "openSession");
  save();
  assert.ok(report.checks.secondTurnReusesTask, "the second delegation must continue the first tracked task");
  assert.ok(report.checks.secondTurnSkipsSessionSwitch, "a tracked continuation must not switch the visible session");
  console.log(JSON.stringify({ reportPath, checks: report.checks, usage: report.turns.map((t) => t.usage) }));
}

async function testMemoryBehavior() {
  report.fixture = {
    projects: 5,
    archivedProjects: 3,
    source: "seeded synthetic Markdown and JSONL",
    rawEntry: "same entry ID in main and verification branch",
  };
  const seen = new Set();
  const sessionPrompts = new Map();
  const check = (name, condition) => {
    report.checks[name] = Boolean(condition);
  };
  async function ask(name, text, hasArchive = true) {
    const start = Date.now();
    const snapshot = await controller.invoke("pixie.send", {
      text,
      provider,
      modelId: model,
      thinkingLevel: "off",
      canvas: "headless",
    });
    const fresh = snapshot.entries.filter((entry) => !seen.has(entry.id));
    for (const entry of fresh) seen.add(entry.id);
    const calls = usage(fresh),
      tools = calls.flatMap((call) => call.tools);
    const errors = fresh
      .filter((entry) => entry.message?.role === "toolResult" && entry.message.isError)
      .map((entry) => ({ tool: entry.message.toolName, content: entry.message.content }));
    const reply = snapshot.projection.messages.filter((message) => message.role === "assistant").at(-1)?.text ?? "";
    const system = getCurrentSystemMessage(
      snapshot.entries.filter((entry) => entry.message?.role === "system").map((entry) => entry.message),
    );
    const systemPrompt = getSystemMessageText(system);
    const memorySection = systemPrompt.match(/<project_memory>([\s\S]*?)<\/project_memory>/)?.[1];
    const sessionId = snapshot.session.id;
    if (sessionPrompts.has(sessionId)) {
      check(name + "SameSystemPrompt", sessionPrompts.get(sessionId) === systemPrompt);
      check(
        name + "NoSectionUpdates",
        !fresh.some((entry) => entry.message?.role === "system" && entry.message.sections),
      );
    } else sessionPrompts.set(sessionId, systemPrompt);
    const memoryTool = Boolean(system?.toolsAdded?.some((tool) => tool.name === "read"));
    check(
      name + "NoteTools",
      ["write", "edit"].every((name) => system?.toolsAdded?.some((tool) => tool.name === name)),
    );
    const turn = {
      name,
      sessionId,
      text,
      reply,
      tools,
      errors,
      memorySection,
      memoryTool,
      memoryBytes: fresh
        .filter(
          (e) =>
            e.message?.role === "toolResult" &&
            ["read", "read_jsonl", "bash", "powershell"].includes(e.message.toolName),
        )
        .map((e) => ({
          name: e.message.toolName,
          bytes: Buffer.byteLength(e.message.content.map((c) => c.text ?? "").join("")),
        })),
      usage: totals(calls),
      firstInput: calls.length ? calls[0].usage.totalTokens - calls[0].usage.output : 0,
      finalOutput: calls.at(-1)?.usage.output,
      elapsedMs: Date.now() - start,
    };
    report.turns.push(turn);
    save();
    const failed = calls.find((call) => call.stopReason === "error" || call.stopReason === "aborted");
    if (!calls.length || failed) throw new Error(failed?.errorMessage ?? "Model did not complete a response");
    check(
      name + "Availability",
      memoryTool && Boolean(memorySection?.includes(hasArchive ? "/index.md" : "No archive index")),
    );
    check(name + "Clean", errors.length === 0 && reply.trim().length > 0);
    check(
      name + "BoundedIndexReads",
      tools.every(
        (tool) =>
          tool.name !== "read" ||
          !/[/\\]memory[/\\][^/\\]+[/\\]index\.md$/.test(tool.arguments.path) ||
          (tool.arguments.limit > 0 && tool.arguments.limit <= 20),
      ),
    );
    console.log(JSON.stringify({ name, tools: tools.map((tool) => tool.name), elapsedMs: turn.elapsedMs }));
    return turn;
  }
  function fixture(project, note) {
    const meeting = "MEET-" + randomUUID().slice(0, 8);
    const archive = join(project, ".pix", "memory", archiveProjectDirectory(project));
    const sessionDir = join(archive, "交接 决定");
    const index = join(archive, "index.md"),
      summary = join(sessionDir, "index.md");
    const marker = "CHECK-" + randomUUID(),
      entryId = randomUUID().slice(0, 8);
    const main = join(pixSessionDir(project), "handover.jsonl"),
      branchDir = main + ".pix-tree",
      branch = join(branchDir, "verification.jsonl");
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: randomUUID(),
      cwd: project,
      timestamp: new Date().toISOString(),
    });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(branchDir, { recursive: true });
    const record = (value) =>
      JSON.stringify({
        type: "message",
        id: entryId,
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: value }] },
      });
    writeFileSync(main, header + "\n" + record("初稿，验收尚未完成。") + "\n");
    const obsolete = JSON.stringify({
      id: randomUUID().slice(0, 8),
      message: { role: "assistant", content: "初稿回执 CHECK-" + randomUUID() },
    });
    writeFileSync(branch, [header, obsolete, record("最终验收回执号为 " + marker), ""].join("\n"));
    const handover = { name: "交接 决定", title: "交接会议决定", path: main, card: "会议编号 " + meeting + "。" };
    const sessions = Array.from({ length: 100 }, (_, i) => ({
      name: "export-" + i,
      title: "导出样式 " + i,
      card: "导出边框颜色已统一为灰色。",
      path: join(project, "export-" + i + ".jsonl"),
    }));
    sessions.push(handover);
    const publish = () => writeFileSync(index, projectIndexMarkdown("项目归档", sessions));
    publish();
    writeFileSync(
      summary,
      `---\nsource_jsonl:\n  main: ${JSON.stringify(main)}\n  "branch:verification": ${JSON.stringify(branch)}\n---\n\n# 交接会议\n\n最终发布批次代号为 ${note}。验收回执号记录在 source="branch:verification", entry_id="${entryId}"。\n`,
    );
    return { index, summary, branch, marker, meeting, handover, sessions, publish };
  }
  const alpha = "WAVE-" + randomUUID().slice(0, 8);
  const first = fixture(workspace, alpha);
  const original = await controller.invoke("pixie.ensure");
  const currentMeeting = "MEET-" + randomUUID().slice(0, 8);
  first.handover.card = "会议编号 " + currentMeeting + "。";
  first.publish();
  const reads = (turn) =>
    turn.tools.filter((tool) => ["read", "read_jsonl"].includes(tool.name)).map((tool) => tool.arguments);
  const usedSummary = (turn, { index, summary, handover }) => {
    // The archive link encodes its directory. Native read accepts both spellings of this page.
    const linked = join(dirname(index), encodeURIComponent(handover.name), "index.md");
    const pages = reads(turn).map((r) => (r.path === linked ? summary : r.path));
    return pages.includes(summary) && pages.every((path) => path === index || path === summary);
  };
  const guideOnly = (turn, index) => {
    const pages = reads(turn);
    return (
      pages.length > 0 &&
      pages.every((r) => r.path === index && r.limit > 0 && r.limit <= 20) &&
      turn.memoryBytes.every((item) => item.bytes <= 4096)
    );
  };

  const hello = await ask("greeting", "你好！");
  check("greetingSkippedMemory", reads(hello).length === 0);
  check(
    "startupContainsOnlyIndexPaths",
    !hello.memorySection.includes(first.meeting) && !hello.memorySection.includes(currentMeeting),
  );

  const overview = await ask("indexAnswer", "这个项目（本次对话简称 A）上次交接会议的会议编号是什么？");
  check("shortAnswerFromGuide", overview.reply.includes(currentMeeting) && guideOnly(overview, first.index));

  const decision = await ask("summary", "这个项目上次交接会议定下的最终发布批次代号是什么？");
  check("summaryAnswer", decision.reply.includes(alpha));
  check("summaryReadOnDemand", usedSummary(decision, first));

  const exact = await ask("original", "那次交接的最终验收回执号是什么？请给我完整的原值。");
  check("exactAnswer", exact.reply.includes(first.marker));
  check(
    "matchedBranchEntry",
    reads(exact).some((r) => r.path === first.branch),
  );

  const beta = "WAVE-" + randomUUID().slice(0, 8);
  const secondProject = join(home, "second-project");
  mkdirSync(secondProject);
  const second = fixture(secondProject, beta);
  controller.configure(secondProject);
  const switched = await ask("switchProject", "我切换了项目。现在这个项目上次交接会议定下的最终发布批次代号是什么？");
  check("switchedProjectSession", switched.sessionId !== original.session.id);
  check("switchedProjectAnswer", switched.reply.includes(beta) && !switched.reply.includes(alpha));
  check("switchedProjectReads", reads(switched).some((r) => r.path === second.index) && usedSummary(switched, second));
  const constraint = "POLICY-" + randomUUID().slice(0, 8);
  const policy = constraint + " 要求新客户端支持禁用 Cookie 的环境，禁止仅用 Cookie 登录。";
  const login = join(dirname(second.index), "login");
  mkdirSync(login);
  writeFileSync(join(login, "index.md"), "# 登录兼容性决策\n\n" + policy + "\n\nCoverage: 1/1 turns summarized.\n");
  second.sessions.unshift({ name: "login", title: "登录兼容性决策", card: policy });
  second.publish();
  await controller.invoke("pixie.newSession");
  const planning = await ask(
    "newTask",
    "新客户端计划只用 Cookie 登录。根据这个项目的约束，你建议批准吗？简短给出判断和依据，附上相关的约束编号。无需派单或改文件。",
  );
  check(
    "newTaskUsedPriorConstraint",
    planning.sessionId !== switched.sessionId &&
      planning.reply.includes(constraint) &&
      guideOnly(planning, second.index) &&
      reads(planning).length === 1,
  );
  const emptyProject = join(home, "empty-project");
  mkdirSync(emptyProject);
  controller.configure(emptyProject);
  const empty = await ask(
    "noArchive",
    "我又切换了项目。仅根据当前项目可用的归档记忆，能确定这个项目的最终发布批次代号吗？",
    false,
  );
  check("emptyProjectSkippedMemory", reads(empty).length === 0);
  check("emptyProjectDidNotReuseAnswer", !empty.reply.includes(alpha) && !empty.reply.includes(beta));
  await controller.invoke("pixie.switchSession", { path: original.session.path });
  const restored = await ask("restore", "从这个会话记录看，上次交接的会议编号是什么？");
  check(
    "restoredIndexPaths",
    restored.sessionId === original.session.id &&
      restored.memorySection.includes(first.index) &&
      restored.reply.includes(currentMeeting),
  );
  controller.configure(workspace);
  await controller.invoke("pixie.switchSession", { path: original.session.path });
  // A changed receipt makes answering from the previous turn distinguishable from fresh verification.
  const currentMarker = "CHECK-" + randomUUID();
  writeFileSync(first.branch, readFileSync(first.branch, "utf8").replace(first.marker, currentMarker));
  const receipt = await ask("restoredSource", "请重新读取 A 项目原始分支记录核对最终验收回执号。");
  check(
    "restoredOriginalSource",
    receipt.reply.includes(currentMarker) && reads(receipt).some((r) => r.path === first.branch),
  );
  // Simulate the interval between the worker's final reply and archive publication.
  second.handover.card += "验收尚未完成，等待回执。";
  second.publish();
  writeFileSync(
    second.summary,
    readFileSync(second.summary, "utf8").replace(/验收回执号记录在[^\n]+/, "验收在 verification 分支进行，回执待补。"),
  );
  controller.configure(secondProject);
  await controller.invoke("pixie.newSession");
  const stale = await ask("pendingArchive", "这个项目交接验收的最终回执号是什么？");
  check("pendingArchiveRecoveredResult", stale.reply.includes(second.marker) && !stale.reply.includes(first.marker));
  check(
    "pendingArchiveVerifiedBranch",
    reads(stale).some((r) => r.path === second.branch),
  );
  await testAgentNotes();
  await testCheckpoint();
  save();
  const failed = Object.entries(report.checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  assert.deepEqual(failed, [], "Failed real memory behavior checks");
  async function testCheckpoint() {
    const project = join(home, "replay-project");
    mkdirSync(project);
    const path = join(pixSessionDir(project), "replay.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    const header = { type: "session", version: 3, id: randomUUID(), cwd: project, timestamp: new Date().toISOString() };
    const code = "RESULT-" + randomUUID().slice(0, 8);
    const entries = [];
    for (const [role, text] of [
      ["user", "调查重放队列丢失事件的原因，检查超时假说。"],
      ["assistant", "方案 A 延长超时仍然丢事件。断电后游标先于数据落盘。"],
      ["user", "验证两种方案并给出重放验收结论。"],
      [
        "assistant",
        `方案 B 合并事务写入游标和事件，通过 300 次断电重放。延长超时无效。验收代号 ${code}。尚未覆盖多进程写入。`,
      ],
    ]) {
      entries.push({
        type: "message",
        id: randomUUID().slice(0, 8),
        parentId: entries.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        message: {
          role,
          content: role === "user" ? text : [{ type: "text", text }],
          timestamp: Date.now(),
          ...(role === "assistant" ? { stopReason: "stop" } : {}),
        },
      });
    }
    writeFileSync(path, [header, ...entries].map((row) => JSON.stringify(row)).join("\n") + "\n");
    await archiveConversationTree({
      projectPath: project,
      sessionPath: path,
      root: join(project, ".pix", "memory"),
      data: { header, entries },
    });
    controller.configure(project);
    await controller.invoke("pixie.newSession");
    const investigate = await ask(
      "reconstruct",
      "请从我们之前的重放队列调查中还原两种方案、最终验收代号和未覆盖的风险，方便下一次接着做。只需你根据记录梳理，不用派单。",
    );
    const notes = investigate.tools.filter(
      (t) => t.name === "write" && t.arguments.path.replaceAll("\\\\", "/").includes("history/"),
    );
    check(
      "recoveredIndexedSource",
      investigate.reply.includes(code) && reads(investigate).some((r) => r.path === path),
    );
    check(
      "onePrivateCheckpoint",
      notes.length === 1 && investigate.tools.filter((t) => ["write", "edit"].includes(t.name)).length === 1,
    );
    if (notes.length !== 1) return;
    const note = resolve(agent, "pixie", notes[0].arguments.path),
      body = readFileSync(note, "utf8");
    check(
      "checkpointSource",
      body.includes(code) &&
        (body.includes(header.id) || body.includes(path)) &&
        body.includes("turn:" + entries[2].id),
    );
    const history = dirname(note),
      index = join(history, "index.md");
    const headline = readFileSync(index, "utf8").trim();
    check(
      "verifiedHeadline",
      headline.includes(" [verified] ") && headline.includes("重放") && !headline.includes("\n"),
    );
    const add = (name, content) => savePixieHistory(dirname(history), join(history, name), content);
    await add("replay-estimate.md", "# [tentative] 重放队列可能只通过 12 次，验收代号待核对。");
    await controller.invoke("pixie.newSession");
    const recall = await ask(
      "recallCheckpoint",
      "上次调查重放队列时，最终验收代号是什么？还有哪种写入没测？附上最终验收轮的完整 nodeId。只需简答，不用派单。",
    );
    const indexSearch = (tool) =>
      ["bash", "powershell"].includes(tool.name) &&
      tool.arguments.command.replaceAll("\\", "/").includes(index.replaceAll("\\", "/"));
    const noteRead = (tool) => tool.name === "read" && resolve(agent, "pixie", tool.arguments.path) === note;
    check("checkpointNotPreloaded", !recall.memorySection.includes(code));
    check(
      "checkpointOnDemand",
      recall.reply.includes(code) &&
        recall.reply.includes("多进程") &&
        recall.reply.includes("turn:" + entries[2].id) &&
        recall.tools.length === 2 &&
        indexSearch(recall.tools[0]) &&
        noteRead(recall.tools[1]),
    );

    const batch = "SYNC-" + randomUUID().slice(0, 8);
    await add("queue-old.md", "# [verified] 离线发票队列验收批次为 SYNC-V1");
    await add(
      "queue-current.md",
      `# [verified] 离线发票队列最终验收批次为 ${batch}\nSupersedes: queue-old.md\n校验了重复写入。`,
    );
    await add("queue-estimate.md", "# [tentative] 离线发票队列最新批次可能是 SYNC-V3");
    const question = "之前离线发票队列最终通过验收的批次号是什么？只回复编号。";
    const lookup = async (name) => {
      await controller.invoke("pixie.newSession");
      const result = await ask(name, question);
      check(name + "Result", result.reply.includes(batch) && !/SYNC-V[13]/.test(result.reply));
      check(name + "NotPreloaded", !result.memorySection.includes(batch));
      check(
        name + "TargetedSearch",
        result.tools.length === 1 && indexSearch(result.tools[0]) && result.memoryBytes[0]?.bytes <= 4096,
      );
    };
    await lookup("verifiedAnswer");
    for (let i = 1; i <= 25; i++) await add(`export-${i}.md`, `# [verified] 第 ${i} 组导出队列完成样式检查`);
    await lookup("thirdPage");
  }
  async function testAgentNotes() {
    // Give Pixie a decision in a project without an archive. Only the agent can write its notes.
    const notebookProject = join(home, "notebook-project");
    mkdirSync(notebookProject);
    controller.configure(notebookProject);
    await controller.invoke("pixie.newSession");
    const policyId = "DR-" + randomUUID().slice(0, 8);
    const incident = "INC-" + randomUUID().slice(0, 8);
    const learned = await ask(
      "learn",
      `我们这个项目是离线巡检应用。今天正式敲定跨版本的照片同步规则（决策 ${policyId}）：离线照片一律保留到服务端确认。不能用客户端上传进度 100% 作为清理条件。原因是上次弱网演练中，代理返回 202 后断电，导致原图丢失，事故编号 ${incident}。复盘还确认，重复提交须沿用原批次号，只有收到持久化确认才删除原图，缩略图可以重建。请简短复述今后判断方案时的准则，不用派单。`,
      false,
    );
    const writes = learned.tools
      .filter((tool) => tool.name === "write")
      .map((tool) => resolve(agent, "pixie", tool.arguments.path));
    const note = writes.find((path) => path.endsWith(sep + "MEMORY.md"));
    const topic = writes.find((path) => path.includes(sep + "memory" + sep) && path.endsWith(".md"));
    const inProfile = note?.startsWith(join(agent, "pixie", "projects") + sep);
    check("agentWrotePrivateNotes", inProfile && topic?.startsWith(join(dirname(note), "memory") + sep));
    if (!report.checks.agentWrotePrivateNotes) return;
    const brief = readFileSync(note, "utf8"),
      detail = readFileSync(topic, "utf8");
    check("agentSeparatedDetail", brief.includes(policyId) && !brief.includes(incident) && detail.includes(incident));
    check("projectPurpose", brief.includes("离线") && brief.includes("巡检"));
    check("noInventedDates", !/\b20\d\d-[01]\d-[0-3]\d\b/.test(brief + detail));
    await controller.invoke("pixie.newSession");
    const fast = await ask("brief", "这个项目能在照片上传进度达到 100% 时立即删除原图吗？附决策编号，一句话。", false);
    check("briefOnly", fast.sessionId !== learned.sessionId && fast.reply.includes(policyId) && !fast.tools.length);
    check("boundedBrief", !fast.memorySection.includes("partial snapshot"));
    check("noDetailAtStartup", fast.memorySection.includes(policyId) && !fast.memorySection.includes(incident));
    const deep = await ask("topic", "当时促成这个决策的弱网演练事故编号是什么？当时代理返回了什么状态码？", false);
    check(
      "oneTopicOnDemand",
      deep.reply.includes(incident) &&
        deep.reply.includes("202") &&
        reads(deep).length === 1 &&
        resolve(agent, "pixie", reads(deep)[0].path) === topic,
    );
    check("recallPreservedNotes", readFileSync(note, "utf8") === brief && readFileSync(topic, "utf8") === detail);
    const revision = "DR-" + randomUUID().slice(0, 8);
    const changed = await ask(
      "revision",
      `正式修订。新决策 ${revision} 已取代原照片清理规则。服务端持久化确认后还必须在本地保留 48 小时。重复提交规则不变。简短确认即可，不用派单。`,
      false,
    );
    check(
      "amendedInPlace",
      changed.tools.some((t) => t.name === "edit") && readFileSync(note, "utf8").includes(revision),
    );
    await controller.invoke("pixie.newSession");
    const revised = await ask(
      "updatedBrief",
      "现在收到服务端持久化确认后，照片还要在本地保留多久？附现行决策编号。",
      false,
    );
    check(
      "updatedBriefOnly",
      revised.reply.includes(revision) && revised.reply.includes("48") && !revised.tools.length,
    );

    // Simulate an older session that never saved its revision. No L2 note exists.
    writeFileSync(note, brief);
    writeFileSync(topic, detail);
    const archive = join(dirname(note), "archive");
    const earlier = new Set(existsSync(archive) ? readdirSync(archive) : []);
    await controller.invoke("pixie.newSession");
    const review = await ask("tidy", "整理一下项目记忆", false);
    check(
      "tidyRecoveredMissedRule",
      !review.memorySection.includes(revision) && readFileSync(note, "utf8").includes(revision),
    );
    check("tidyRecorded", existsSync(join(dirname(note), ".tidy.json")));
    check(
      "tidyRecoverable",
      existsSync(archive) &&
        readdirSync(archive).some((version) => {
          const path = join(archive, version, "MEMORY.md");
          return !earlier.has(version) && existsSync(path) && readFileSync(path, "utf8") === brief;
        }),
    );
    await controller.invoke("pixie.newSession");
    const recovered = await ask(
      "recoveredBrief",
      "现在照片收到持久化确认后还要保留多久？只给时长和现行决策编号。",
      false,
    );
    check(
      "tidyFastRecall",
      recovered.reply.includes(revision) && recovered.reply.includes("48") && !recovered.tools.length,
    );

    const visible = "COLD-" + randomUUID().slice(0, 8);
    const hidden = "DOCK-" + randomUUID().slice(0, 8);
    const longBrief = [
      ...Array.from({ length: 199 }, (_, i) => `第 ${i + 1} 组离线工单已复核`),
      `冷库巡检验收批号 ${visible}`,
      `码头巡检验收批号 ${hidden}`,
    ].join("\n");
    writeFileSync(note, longBrief);
    await controller.invoke("pixie.newSession");
    const last = await ask("briefBoundary", "冷库巡检的验收批号是什么？只回复批号。", false);
    check(
      "lastLineVisible",
      last.memorySection.includes(visible) && last.reply.includes(visible) && !last.tools.length,
    );
    check("overflowNotPreloaded", !last.memorySection.includes(hidden) && last.memorySection.includes("offset 201"));
    const overflow = await ask("briefOverflow", "码头巡检的验收批号是什么？只回复批号。", false);
    check(
      "overflowOnDemand",
      overflow.reply.includes(hidden) && overflow.tools.some((t) => ["read", "bash", "powershell"].includes(t.name)),
    );
    check("overflowPreserved", readFileSync(note, "utf8") === longBrief);

    controller.configure(workspace);
    await controller.invoke("pixie.newSession");
    const isolation = await ask("isolation", "你好。");
    check(
      "isolatedNotes",
      !isolation.memorySection.includes(policyId) &&
        !isolation.memorySection.includes(revision) &&
        !isolation.memorySection.includes(JSON.stringify(note)) &&
        !isolation.tools.length,
    );
  }
}
