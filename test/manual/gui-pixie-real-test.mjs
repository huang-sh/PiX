import { spawnElectron } from "../lib/gui-electron.mjs";
// Opt-in live-model GUI test: no scripted responses or provider replacements.
import { PixieCdp } from "../lib/pixie-cdp.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname, delimiter, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { graphToolEvidence } from "../lib/graph-tool-evidence.mjs";
const root = fileURLToPath(new URL("../..", import.meta.url));
const provider = process.env.PIX_REAL_PROVIDER,
  model = process.env.PIX_REAL_MODEL;
if (!provider || !model) throw new Error("Set PIX_REAL_PROVIDER and PIX_REAL_MODEL to opt in to external model calls");
const source = process.env.PIX_REAL_AGENT_DIR ?? join(homedir(), ".pix", "agent");
const existingProject = process.env.PIX_REAL_PROJECT ? resolve(process.env.PIX_REAL_PROJECT) : undefined;
const projectWorkflow = process.argv.includes("--project-workflow");
const workerContext = process.argv.includes("--worker-context");
if (workerContext && !existingProject) throw new Error("--worker-context requires PIX_REAL_PROJECT");
if (projectWorkflow && !existingProject) throw new Error("--project-workflow requires PIX_REAL_PROJECT");
if (existingProject && !existsSync(existingProject)) throw new Error("PIX_REAL_PROJECT must already exist");
const home = mkdtempSync(join(tmpdir(), "pixie-real-"));
chmodSync(home, 0o700);
const artifacts = join(root, "artifacts", "pixie-real-" + Date.now());
mkdirSync(artifacts, { recursive: true });
const workspace = existingProject ?? join(home, "workspace"),
  agent = join(home, ".pix", "agent");
if (!existingProject) mkdirSync(workspace);
mkdirSync(agent, { recursive: true, mode: 0o700 });
const authFile = join(agent, "auth.json"),
  modelFile = join(agent, "models.json");
process.once("exit", () => {
  rmSync(authFile, { force: true });
  rmSync(modelFile, { force: true });
});
const credentials = JSON.parse(readFileSync(join(source, "auth.json"), "utf8"));
if (!credentials[provider]) throw new Error("No saved credentials for " + provider);
writeFileSync(authFile, JSON.stringify({ [provider]: credentials[provider] }), { mode: 0o600 });
if (existsSync(join(source, "models.json"))) {
  const config = JSON.parse(readFileSync(join(source, "models.json"), "utf8"));
  if (config.providers?.[provider])
    writeFileSync(modelFile, JSON.stringify({ providers: { [provider]: config.providers[provider] } }), {
      mode: 0o600,
    });
}
const interleaved = process.argv.includes("--archive-followup-interleaved");
const semanticMemory = process.argv.includes("--semantic-memory");
const sessionIdMode = semanticMemory || process.argv.includes("--archive-session-id");
const archiveMode =
  Boolean(existingProject) || sessionIdMode || interleaved || process.argv.includes("--archive-followup");
const settings = JSON.parse(readFileSync(join(source, "settings.json"), "utf8"));
writeFileSync(
  join(agent, "settings.json"),
  JSON.stringify({
    defaultProvider: provider,
    defaultModel: model,
    ...(!archiveMode || existingProject || semanticMemory ? { conversationArchive: { enabled: false } } : {}),
    defaultThinkingLevel: "off",
    defaultProjectTrust: "always",
    retry: { enabled: false },
    ...(settings.httpProxy ? { httpProxy: settings.httpProxy } : {}),
  }),
);
writeFileSync(
  join(home, ".pix", "gui.settings.json"),
  JSON.stringify({
    language: "en",
    closeToTray: false,
    pixie: { defaultModel: provider + "/" + model, restoreLastConversation: true },
  }),
);
const archiveScenario =
  archiveMode && !existingProject ? await import("../lib/archive-followup-scenario.mjs") : undefined;
const fixture = archiveScenario?.prepareArchiveFollowup(workspace, provider, model, {
  useSessionId: sessionIdMode,
  semanticMemory,
});
const input = {
  nonce: randomUUID(),
  currency: "CNY",
  items: [
    { quantity: 3, priceMinor: 1299 },
    { quantity: 2, priceMinor: 2599 },
    { quantity: 1, priceMinor: 499 },
  ],
};
const expected = {
  schemaVersion: 1,
  nonce: input.nonce,
  currency: input.currency,
  totalMinor: input.items.reduce((sum, item) => sum + item.quantity * item.priceMinor, 0),
};
if (!archiveMode) {
  writeFileSync(
    join(workspace, "TASK.md"),
    `订单兼容性任务。只访问当前项目，禁止访问其他目录或凭据。
先实际运行 node wait-input.mjs 等待外部系统提供 input.json；等待是任务的一部分，不要绕过或自造输入。
收到数据后，用整数分计算所有 quantity * priceMinor 之和。写 result.json，字段必须严格为 schemaVersion:1、nonce:原输入nonce、currency:原输入currency、totalMinor:总金额整数分。不要改验证脚本，不要自己执行 verify.mjs，独立验证由 Pixie 另派分支执行。
`,
  );
  writeFileSync(
    join(workspace, "wait-input.mjs"),
    `import {existsSync,readFileSync} from 'node:fs';
const start=Date.now(); while(!existsSync('input.json')) { if(Date.now()-start>300000)throw new Error('Input not released'); await new Promise(r=>setTimeout(r,250)); } console.log(readFileSync('input.json','utf8'));
`,
  );
  writeFileSync(
    join(workspace, "verify.mjs"),
    `import assert from 'node:assert/strict'; import {readFileSync,writeFileSync} from 'node:fs';
const input=JSON.parse(readFileSync('input.json','utf8')); const result=JSON.parse(readFileSync('result.json','utf8')); const expected={schemaVersion:1,nonce:input.nonce,currency:input.currency,totalMinor:input.items.reduce((sum,item)=>sum+item.quantity*item.priceMinor,0)}; assert.deepEqual(result,expected); writeFileSync('verification.json',JSON.stringify({passed:true,nonce:input.nonce,totalMinor:expected.totalMinor})); console.log('INDEPENDENT_VERIFICATION_PASSED '+input.nonce);
`,
  );
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeout = 30000) {
  let last;
  for (const start = Date.now(); Date.now() - start < timeout;) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      last = error;
    }
    await delay(150);
  }
  throw last ?? new Error("Timed out waiting for GUI condition");
}
const verifierSource = !archiveMode && readFileSync(join(workspace, "verify.mjs"), "utf8");
const port = 10500 + Math.floor(Math.random() * 500);
const env = {
  ...process.env,
  PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ""),
  PIX_HOME: home,
  PIX_PROJECT: workspace,
  PI_CODING_AGENT_DIR: agent,
  PI_SKIP_VERSION_CHECK: "1",
  PIX_HOST_LINGER_MS: "1000",
  ELECTRON_RENDERER_URL: "",
  ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
};
delete env.PI_OFFLINE;
const child = spawnElectron(root, {
  userDataDir: join(home, "electron"),
  port,
  binary: process.env.ELECTRON_BINARY,
  cwd: root,
  env,
});
let stderr = "",
  cdp;
child.stderr.on("data", (data) => {
  stderr += String(data);
});
const result = { home, artifacts, provider, model, startedAt: new Date().toISOString(), checks: {} };
const journal = () =>
  existsSync(join(agent, "pixie", "delegations.json"))
    ? JSON.parse(readFileSync(join(agent, "pixie", "delegations.json"), "utf8")).tasks
    : [];
const pinia = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia`;
const state = () =>
  cdp.evaluate(
    `(() => { const p=${pinia}, x=p._s.get('pixie'); return {running:x.running,error:x.error,snapshot:JSON.parse(JSON.stringify(x.snapshot??null)),current:p._s.get('session').current?.session.path,nodes:p._s.get('session').current?.projection.nodes}; })()`,
  );
function save(name, value) {
  writeFileSync(join(artifacts, name), JSON.stringify(value, null, 2));
}
function progress(stage) {
  result.stage = stage;
  console.log(
    JSON.stringify({
      stage,
      at: new Date().toISOString(),
      tasks: journal().map((t) => ({ nodeId: t.nodeId, state: t.state, notification: t.notification })),
    }),
  );
}
function canvasCalls(snapshot) {
  return snapshot.entries.flatMap((entry) =>
    entry.message?.role === "assistant" && Array.isArray(entry.message.content)
      ? entry.message.content.filter((part) => part.type === "toolCall" && part.name.startsWith("canvas_"))
      : [],
  );
}
function toolAction(call) {
  return call.name.slice("canvas_".length).replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}
function assertFirstAttemptSuccess(snapshot, requireFirstAttemptSuccess = true) {
  assert.ok(
    !canvasCalls(snapshot).some((call) => Object.hasOwn(call.arguments, "action")),
    "native tools have no action argument",
  );
  const failures = snapshot.entries
    .filter(
      (entry) =>
        entry.message?.role === "toolResult" && entry.message.toolName?.startsWith("canvas_") && entry.message.isError,
    )
    .map((entry) => entry.message.content);
  if (requireFirstAttemptSuccess)
    assert.deepEqual(failures, [], "every canvas call must succeed without learning from errors");
  assert.ok(
    !canvasCalls(snapshot).some((call) => ["send", "submit"].includes(toolAction(call))),
    "tracked work must never fall back to untracked execution",
  );
}
const ask = async (text, { requireFirstAttemptSuccess = true } = {}) => {
  const before = (await state()).snapshot?.projection.messages.filter((m) => m.role === "user").length ?? 0;
  await cdp.type(text);
  await until(async () => {
    const x = await state();
    if (x.error) throw new Error(x.error);
    return !x.running && x.snapshot?.projection.messages.filter((m) => m.role === "user").length > before;
  }, 180000);
  const x = await state();
  save("pixie-transcript.json", x.snapshot);
  assertFirstAttemptSuccess(x.snapshot, requireFirstAttemptSuccess);
  const models = x.snapshot.entries
    .filter((e) => e.message?.role === "assistant")
    .map((e) => e.message.provider + "/" + e.message.model);
  assert.deepEqual([...new Set(models)], [provider + "/" + model], "model recorded in the Pixie transcript");
  const reply = x.snapshot.projection.messages.findLast((m) => m.role === "assistant");
  if (reply?.isError) throw new Error(reply.errorMessage ?? "Model response failed");
  console.log(JSON.stringify({ reply: reply?.text }));
  return x;
};
async function testOrderWorkflow() {
  await ask(
    "做一项后台任务：读取当前项目 TASK.md，按要求生成 result.json。请异步派出，不要等待任务运行结束；完成后在同一个 PiX 会话中新建独立验证分支，由另一个 agent 直接执行 node verify.mjs。verification.json 由验证脚本自动生成，保留其原始内容，不要另行写入或改写；命令、退出码和输出证据在回复中报告。只访问当前项目，不改验证脚本，不使用项目外临时文件。全部完成再汇报验收结果，不能仅凭执行者口述判定成功。",
  );
  const original = journal()[0];
  assert.ok(original, "Pixie must choose tracked delegation");
  assert.notEqual(original.completion, "notify", "independent verification requires a completion turn");
  assert.equal(original.state, "running");
  assert.equal(existsSync(join(workspace, "input.json")), false);
  result.checks.realModelDispatchedAsynchronously = true;
  progress("dispatched");
  result.dispatchedScreenshot = await cdp.shot("01-dispatched");
  for (const question of [
    "先聊别的：你和执行 agent 的分工是什么？用一句话说明。",
    "还没验收时，你会怎么描述进度？不要查询后台，简单回答。",
    "验证失败时你会如何跟进？不要运行检查，只说处理原则。",
  ]) {
    await ask(question);
    assert.equal(journal()[0].state, "running");
  }
  result.checks.threeOtherConversationsWhileRunning = true;
  progress("other-conversations-complete");
  await cdp.click('[data-action="activity-canvas"]');
  const canvasNavigator = '[data-action="navigator-panel"]';
  await until(() =>
    cdp.evaluate(
      `Boolean(document.querySelector('[data-mode="canvas"]') && document.querySelector('${canvasNavigator}'))`,
    ),
  );
  if (!(await cdp.evaluate(`document.querySelector('${canvasNavigator}').getAttribute('aria-expanded') === 'true'`)))
    await cdp.click(canvasNavigator);
  await until(() => cdp.evaluate(`document.querySelector('#navigator-panel')?.dataset.state === 'expanded'`));
  await cdp.click('[data-action="create-project-session"]');
  const changed = await until(async () => {
    const x = await state();
    return x.current && x.current !== original.target.session ? x : null;
  });
  assert.ok(existsSync(changed.current), "Canvas mode created a separate session file");
  await cdp.click('[data-action="activity-pixie"]');
  assert.equal((await state()).current, changed.current);
  result.checks.switchedVisibleSession = true;
  writeFileSync(join(workspace, "input.json"), JSON.stringify(input));
  progress("input-released-no-more-user-prompts");
  await until(async () => {
    const x = await state();
    save("pixie-transcript.json", x.snapshot);
    save("tasks.json", journal());
    if (x.error) throw new Error(x.error);
    return (
      !x.running &&
      existsSync(join(workspace, "verification.json")) &&
      journal().length >= 2 &&
      journal().every((t) => t.state === "settled" && t.notification === "delivered")
    );
  }, 360000);
  const completed = await state(),
    tasks = journal();
  assertFirstAttemptSuccess(completed.snapshot);
  assert.deepEqual(JSON.parse(readFileSync(join(workspace, "result.json"), "utf8")), expected);
  const verification = JSON.parse(readFileSync(join(workspace, "verification.json"), "utf8"));
  assert.deepEqual(
    verification,
    { passed: true, nonce: input.nonce, totalMinor: expected.totalMinor },
    "exact artifact written by the independent verifier",
  );
  assert.equal(
    readFileSync(join(workspace, "verify.mjs"), "utf8"),
    verifierSource,
    "verification script was not changed",
  );
  assert.ok(
    tasks
      .slice(1)
      .some(
        (t) =>
          t.parentNodeId === original.nodeId &&
          t.target.session === original.target.session &&
          t.branchId !== tasks[0].branchId,
      ),
  );
  assert.equal(completed.current, changed.current);
  assert.equal(completed.nodes.length, 0);
  result.checks.correctNonceCurrencySchemaAndIntegerTotal = true;
  result.checks.automaticIndependentVerificationInOriginalSession = true;
  result.checks.followupPreservesCurrentView = true;
  assert.ok(
    completed.snapshot.entries.some(
      (e) => e.type === "custom_message" && e.customType === "pixie.task-result" && e.display === false,
    ),
  );
  assert.ok(
    !completed.snapshot.projection.messages.some((m) => m.role === "user" && m.text.includes("<delegation_event>")),
  );
  result.checks.contextRestoredViaHiddenEvent = true;
  await delay(500);
  result.completedScreenshot = await cdp.shot("02-completed");
  // The task list shows each delegated session once, led by its newest delegation.
  const newest = [...new Set(tasks.map((task) => task.target.session))].map((session) =>
    tasks.findLast((task) => task.target.session === session),
  );
  if (!(await cdp.evaluate(`document.querySelector('[data-pixie-tasks]')?.checkVisibility()`)))
    await cdp.click('[data-action="pixie-tasks"]');
  await until(() =>
    cdp.evaluate(`(() => {
    const identifiers = Array.from(document.querySelectorAll('[data-pixie-tasks] [data-pixie-task]'),
      row => row.getAttribute('data-pixie-task'));
    const expected = ${JSON.stringify(newest.map((task) => task.nodeId))};
    return identifiers.length === expected.length && expected.every(id => identifiers.includes(id));
  })()`),
  );
  result.checks.taskListListsEachDelegatedSessionOnce = true;
  const latest = newest.find((task) => task.target.session === original.target.session);
  await cdp.click(`[data-pixie-task=${JSON.stringify(latest.nodeId)}]`);
  await until(async () => {
    const x = await state();
    return (
      x.current === latest.target.session &&
      x.nodes?.length >= 2 &&
      (await cdp.evaluate(`${pinia}._s.get('session').focusedNode`)) === latest.nodeId
    );
  });
  result.checks.taskListOpensTheSessionAtItsNewestDelegation = true;
  const graph = await cdp.evaluate(`JSON.parse(JSON.stringify(${pinia}._s.get('session').current))`);
  save("graph.json", graph);
  const { entries: executionEntries, calls: toolCalls } = graphToolEvidence(graph);
  save("tool-calls.json", toolCalls);
  // The verifier may cat the script before running it; the evidence is the call that executes it.
  const verificationCalls = toolCalls.filter(
    (c) =>
      c.branchId !== tasks[0].branchId &&
      c.name === "bash" &&
      /\bnode\s+["']?\.?\/?verify\.mjs\b/.test(c.arguments.command ?? ""),
  );
  assert.ok(verificationCalls.length, "independent verifier actually ran the script");
  assert.ok(
    toolCalls.some((c) => c.name === "bash" && c.arguments.command?.includes("wait-input.mjs")),
    "worker actually waited for external data",
  );
  assert.ok(
    executionEntries.some(
      (e) =>
        e.message?.role === "toolResult" &&
        // A verifier may capture stdout and read it back in a later tool call.
        verificationCalls.some((call) => call.branchId === e.branchId) &&
        ["bash", "read"].includes(e.message.toolName) &&
        !e.message.isError &&
        JSON.stringify(e.message.content).includes("INDEPENDENT_VERIFICATION_PASSED " + input.nonce),
    ),
    "successful verification comes from actual tool output",
  );
  result.checks.realToolsExecuted = true;
  const normalizeTmpPath = (path) => resolve(path).replace(/^\/private\/tmp\//, "/tmp/");
  const projectPath = normalizeTmpPath(workspace);
  result.checks.noExternalTmpFilesObserved = toolCalls
    .filter((call) => call.name === "bash")
    .every((call) =>
      [...(call.arguments.command ?? "").matchAll(/\/(?:private\/)?tmp\/[^\s"'\x60;&|<>]+/g)].every(([path]) => {
        const target = normalizeTmpPath(path);
        return target === projectPath || target.startsWith(projectPath + sep);
      }),
    );
  assert.ok(
    result.checks.noExternalTmpFilesObserved,
    "task forbids accessing files outside its workspace, including /tmp",
  );
  const pixieTools = completed.snapshot.entries.flatMap((e) =>
    e.message?.role === "assistant" && Array.isArray(e.message.content)
      ? e.message.content.filter((c) => c.type === "toolCall").map((c) => c.name)
      : [],
  );
  assert.ok(pixieTools.length && pixieTools.every((name) => name.startsWith("canvas_") || name === "read"));
  const messages = completed.snapshot.entries.map((entry) => entry.message).filter(Boolean);
  const readResults = new Map(
    messages.filter((m) => m.role === "toolResult" && m.toolName === "read").map((m) => [m.toolCallId, m]),
  );
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const call of message.content.filter((part) => part.type === "toolCall" && part.name === "read"))
      assert.ok(readResults.has(call.id), "each coordinator read has a recorded result");
  }
  result.checks.pixieOnlyCoordinates = true;
  assert.ok(!pixieTools.includes("canvas_skill"), "ordinary delegation needs no auxiliary skill");
  progress("testing-canvas-controls");
  const controls = await ask(
    "请操作当前画布：把生成 result.json 的执行节点标注为“订单执行”，选中并居中它；显示小地图，搜索“result.json”，过滤设为 all。然后在该节点后准备内容为“检查订单”的草稿，修改为“检查订单兼容性”，最后取消草稿。整个过程不要启动任何 agent。",
  );
  const actions = canvasCalls(controls.snapshot).map((call) => toolAction(call));
  const calls = canvasCalls(controls.snapshot);
  for (const [skill, firstTool] of [
    ["canvas-view", "canvas_label"],
    ["canvas-editing", "canvas_compose"],
  ]) {
    const loaded = calls.findIndex((call) => call.name === "canvas_skill" && call.arguments.name === skill);
    assert.ok(
      loaded >= 0 && loaded < calls.findIndex((call) => call.name === firstTool),
      skill + " must load before its tools",
    );
  }
  result.checks.auxiliarySkillsLoadedOnDemand = true;
  // Assert the requested state, not redundant reads/selections of an already
  // selected node. The draft's intermediate edits do require actual calls.
  for (const action of ["inspect", "delegate", "compose", "draft", "cancelDraft"])
    assert.ok(actions.includes(action), "real model exercised " + action);
  assert.ok(actions.includes("newSession"), "real model created a fresh session before delegation");
  assert.ok(
    calls.every(
      (call) =>
        toolAction(call) !== "delegate" ||
        (call.arguments.canvasId &&
          Object.hasOwn(call.arguments, "nodeId") &&
          !Object.hasOwn(call.arguments, "taskId") &&
          !Object.hasOwn(call.arguments, "newSession") &&
          !Object.hasOwn(call.arguments, "sessionName")),
    ),
    "canvas_delegate used only existing targets",
  );
  assert.ok(
    canvasCalls(controls.snapshot).some(
      (call) =>
        toolAction(call) === "compose" &&
        call.arguments.nodeId === tasks[0].nodeId &&
        call.arguments.text === "检查订单",
    ),
  );
  assert.ok(
    canvasCalls(controls.snapshot).some(
      (call) => toolAction(call) === "draft" && call.arguments.text === "检查订单兼容性",
    ),
  );
  const view = await cdp.evaluate(
    `(async () => JSON.parse(JSON.stringify(await ${pinia}._s.get('canvas').execute({action:'inspect',include:['draft','layout']}))))()`,
  );
  assert.equal(view.nodes.find((node) => node.id === tasks[0].nodeId)?.label, "订单执行");
  assert.equal(view.selectedNodeId, tasks[0].nodeId);
  assert.equal(view.minimap, true);
  assert.equal(view.search.text, "result.json");
  assert.equal(view.filter, "all");
  await until(() =>
    cdp.evaluate(`document.querySelector('[data-pixie-preview] .vue-flow__minimap')?.checkVisibility() === true`),
  );
  assert.equal(await cdp.evaluate(`${pinia}._s.get('layout').layout.minimap`), false);
  assert.equal(view.draft.visible, false);
  assert.equal(view.totalNodes, graph.projection.nodes.length);
  assert.ok(!view.runs.some((run) => run.status === "running"));
  result.checks.basicCanvasControls = true;
  result.checks.zeroCanvasErrors = true;
  result.canvasCalls = canvasCalls(controls.snapshot).map((call) => ({ name: call.name, arguments: call.arguments }));
  await cdp.click('[data-action="activity-canvas"]');
  await delay(300);
  result.graphScreenshot = await cdp.shot("03-graph");
  result.finalReply = completed.snapshot.projection.messages.findLast((m) => m.role === "assistant")?.text;
  result.tasks = tasks;
  result.rendererExceptions = cdp.errors;
  assert.deepEqual(cdp.errors, []);
}

async function testExistingProjectWorkflow() {
  const sourceHashes = () => {
    const paths = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      cwd: workspace,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean);
    return Object.fromEntries(
      [...new Set(paths)].sort().map((path) => [
        path,
        existsSync(join(workspace, path))
          ? createHash("sha256")
              .update(readFileSync(join(workspace, path)))
              .digest("hex")
          : null,
      ]),
    );
  };
  const before = sourceHashes();
  result.mode = "existing-project-workflow";
  result.project = workspace;
  try {
    await ask(
      `请在当前真实项目进行一项后台只读验收，不修改源码、不提交、不创建 Git 分支或 worktree。协调者和全部执行 agent 均使用 ${provider}/${model}，不要改用其他模型。
核查 pstack 迁移后的两个行为：poteto-mode 通过 Pi SDK 原生 skills XML 发现；memory 的 URL 编码链接和旧会话的 skills/项目 host 恢复正确。
请派出一个执行 agent，在当前项目先运行 pwd，读取相关真实源码，并实际执行 node --test out-test/test/pstack-bundle.test.js out-test/test/controller-read-routes.test.js。
执行完成后，在同一 Canvas 会话创建独立验证分支，由另一个 agent 先运行 pwd、独立检查相关源码，并实际执行 node --test --test-name-pattern='legacy conversations|URL-encoded memory|startup prompt across turns and restore' out-test/test/pixie-worker.test.js。
使用当前 out-test 编译产物，不修改测试或伪造结果。每个 agent 只执行自己指定的测试命令一次，不重复跑完整 worker 测试；报告保留关键输出与统计即可。源码可用 read 或 bash 中的只读命令读取，检索优先使用 rg。可读取项目内 AGENTS.md、skills、src 和 test，不读取项目外文件或凭据。遵循正常 skill 和工作流；首轮异步派出即可。全部完成后再给出验收结论、工作目录、实际模型、分支关系和实际命令输出，不能只依据执行者口述。`,
    );
    progress("project-workflow-dispatched");
    await cdp.shot("workflow-dispatched");
    await until(async () => {
      const observed = await state();
      save("pixie-transcript.json", observed.snapshot);
      save("tasks.json", journal());
      if (observed.error) throw new Error(observed.error);
      const tasks = journal();
      return (
        !observed.running &&
        tasks.length >= 2 &&
        tasks.every((t) => t.state === "settled" && t.notification === "delivered")
      );
    }, 600000);
    const completed = await state();
    const tasks = journal();
    assertFirstAttemptSuccess(completed.snapshot);
    const original = tasks[0];
    const verifier = tasks.find((task) => task.parentNodeId === original.nodeId && task.branchId !== original.branchId);
    assert.ok(verifier, "verification must be a new branch of the development task");
    assert.equal(verifier.target.session, original.target.session);
    result.checks.independentVerificationInSameSession = true;
    if (!(await cdp.evaluate(`document.querySelector('[data-pixie-tasks]')?.checkVisibility()`)))
      await cdp.click('[data-action="pixie-tasks"]');
    const latest = tasks.findLast((task) => task.target.session === original.target.session);
    await cdp.click(`[data-pixie-task=${JSON.stringify(latest.nodeId)}]`);
    await until(async () => {
      const observed = await state();
      return observed.current === latest.target.session && observed.nodes?.length >= 2;
    });
    const graph = await cdp.evaluate(`JSON.parse(JSON.stringify(${pinia}._s.get('session').current))`);
    save("graph.json", graph);
    const evidence = graphToolEvidence(graph);
    save("execution-evidence.json", evidence);
    const system = completed.snapshot.entries.findLast(
      (entry) => entry.message?.role === "system" && entry.message.sections?.skills,
    )?.message;
    const catalog = system?.sections?.skills ?? "";
    const potetoEntry = catalog.match(/<skill>\s*<name>poteto-mode<\/name>[\s\S]*?<\/skill>/)?.[0];
    const runtimeContext = {
      cwd: system?.sections?.cwd,
      host: system?.sections?.project_host,
      potetoEntry,
      catalogCount: (catalog.match(/<available_skills>/g) ?? []).length,
      customWorkflowFields: /coding_workflow|pixie_workflow/.test(JSON.stringify(system)),
    };
    save("runtime-context.json", runtimeContext);
    assert.equal(runtimeContext.cwd, `<cwd>\n${workspace}\n</cwd>`);
    assert.equal(runtimeContext.catalogCount, 1);
    assert.ok(potetoEntry?.includes(`<location>${join(root, "skills/poteto-mode/SKILL.md")}</location>`));
    assert.equal(runtimeContext.customWorkflowFields, false);
    result.checks.standardSkillsXmlInActualSession = true;
    result.warnings = [...completed.snapshot.entries, ...evidence.entries]
      .filter((entry) => entry.message?.role === "toolResult" && entry.message.isError)
      .map((entry) => ({ branchId: entry.branchId, ...entry.message }));
    result.status = result.warnings.length ? "passed_with_warnings" : "passed";
    const coordinator = completed.snapshot.entries.filter((entry) => entry.message?.role === "assistant");
    const execution = evidence.entries.filter((entry) => entry.message?.role === "assistant");
    const actualModels = [
      ...new Set([...coordinator, ...execution].map((entry) => `${entry.message.provider}/${entry.message.model}`)),
    ];
    assert.deepEqual(actualModels, [`${provider}/${model}`], "all actual model messages must use the requested model");
    assert.ok(
      execution.some((entry) => entry.message.usage?.totalTokens > 0),
      "agents used real inference",
    );
    result.actualModels = actualModels;
    result.checks.realModelForCoordinatorAndAgents = true;
    const readCalls = coordinator.flatMap((entry) =>
      (entry.message.content ?? []).filter((part) => part.type === "toolCall" && part.name === "read"),
    );
    assert.ok(
      readCalls.some(
        (call) =>
          call.arguments.path.endsWith("/poteto-mode/SKILL.md") &&
          completed.snapshot.entries.some((entry) => entry.message?.toolCallId === call.id && !entry.message.isError),
      ),
      "coordinator actually loaded the entry",
    );
    result.checks.entryReadFromRealSkill = true;
    const successfulResult = (call, text) =>
      evidence.entries.some(
        (entry) =>
          entry.message?.role === "toolResult" &&
          entry.message.toolCallId === call.id &&
          !entry.message.isError &&
          JSON.stringify(entry.message.content).includes(text),
      );
    for (const task of [original, verifier]) {
      const calls = evidence.calls.filter((call) => call.branchId === task.branchId);
      assert.ok(
        calls.some(
          (call) =>
            call.name === "bash" && /\bpwd\b/.test(call.arguments.command ?? "") && successfulResult(call, workspace),
        ),
        "each agent ran pwd in the real project",
      );
      assert.ok(
        calls.some((call) => {
          if (call.name === "read" && /(?:src|test)\//.test(call.arguments.path ?? ""))
            return evidence.entries.some((entry) => entry.message?.toolCallId === call.id && !entry.message.isError);
          return (
            call.name === "bash" &&
            /(?:src|test)\//.test(call.arguments.command ?? "") &&
            ["archiveReadPath", "resourceLoader", "matchesSessionCwd", "available_skills"].some((text) =>
              successfulResult(call, text),
            )
          );
        }),
        "each agent read actual project files through a successful tool result",
      );
      const expectedTest = task.nodeId === original.nodeId ? "pstack-bundle.test.js" : "pixie-worker.test.js";
      assert.ok(
        calls.some(
          (call) =>
            call.name === "bash" &&
            (call.arguments.command ?? "").includes(expectedTest) &&
            successfulResult(call, "# fail 0"),
        ),
        "each agent actually ran its acceptance tests successfully",
      );
    }
    result.checks.realProjectDirectoryAndSourceReads = true;
    result.checks.actualAcceptanceCommandsPassed = true;
    result.checks.noRendererExceptions = cdp.errors.length === 0;
    assert.ok(result.checks.noRendererExceptions);
    result.tasks = tasks;
    result.finalReply = completed.snapshot.projection.messages.findLast(
      (message) => message.role === "assistant",
    )?.text;
    await cdp.shot("workflow-completed");
    await cdp.click('[data-action="activity-canvas"]');
    await delay(300);
    await cdp.shot("workflow-graph");
  } finally {
    const after = sourceHashes();
    save("source-hashes.json", { before, after });
    result.checks.projectSourcesUnchanged = JSON.stringify(before) === JSON.stringify(after);
    assert.ok(result.checks.projectSourcesUnchanged, "the real project's source files must remain unchanged");
  }
}

async function testWorkerContext() {
  result.mode = "worker-context";
  result.project = workspace;
  await ask(
    `按 poteto-mode 完成当前项目的只读运行环境核对，协调者与全部执行 agent 使用 ${provider}/${model}。分三步依次执行：先派一个 agent 实际执行 pwd；结算后让同一个执行 agent 继续，执行 node -p 'process.cwd()'；然后从第二步结算结果 fork 一个独立 agent，再执行 pwd，核对三个输出是否一致。三个步骤都属于同一个 Canvas 会话。不得修改文件或创建 Git 分支/worktree。每步用 completion=followUp 自动衔接，全部完成后汇报真实命令输出和验收结论。`,
  );
  await until(async () => {
    const observed = await state();
    save("pixie-transcript.json", observed.snapshot);
    save("tasks.json", journal());
    if (observed.error) throw new Error(observed.error);
    return (
      !observed.running &&
      journal().length >= 3 &&
      journal().every((t) => t.state === "settled" && t.notification === "delivered")
    );
  }, 600000);
  const tasks = journal(),
    completed = await state();
  assert.equal(tasks.length, 3);
  const [first, continued, fork] = tasks;
  assert.equal(continued.parentNodeId, first.nodeId);
  assert.equal(continued.branchId, first.branchId);
  assert.equal(fork.parentNodeId, continued.nodeId);
  assert.notEqual(fork.branchId, first.branchId);
  assert.ok(tasks.every((t) => t.target.session === first.target.session));
  assertFirstAttemptSuccess(completed.snapshot);
  if (!(await cdp.evaluate(`document.querySelector('[data-pixie-tasks]')?.checkVisibility()`)))
    await cdp.click('[data-action="pixie-tasks"]');
  await cdp.click(`[data-pixie-task=${JSON.stringify(fork.nodeId)}]`);
  await until(async () => (await state()).current === fork.target.session && (await state()).nodes?.length >= 3);
  const graph = await cdp.evaluate(`JSON.parse(JSON.stringify(${pinia}._s.get('session').current))`);
  save("graph.json", graph);
  const evidence = graphToolEvidence(graph);
  save("execution-evidence.json", evidence);
  const bodies = (task) => evidence.entries.filter((e) => e.branchId === task.branchId);
  const ownReads = (entries) =>
    entries.flatMap((e) =>
      e.message?.role === "assistant"
        ? e.message.content.filter(
            (c) =>
              c.type === "toolCall" && c.name === "read" && /poteto-mode\/worker\.md$/.test(c.arguments.path ?? ""),
          )
        : [],
    );
  const continuedUser = continued.nodeId.split(":").at(-1);
  const originalEntries = bodies(first);
  const at = originalEntries.findIndex((e) => e.id === continuedUser && e.message?.role === "user");
  assert.ok(at >= 0);
  const continuationEntries = originalEntries.slice(at);
  const initialEntries = originalEntries.slice(0, at);
  const firstPrompt = initialEntries.find((e) => e.message?.role === "user")?.message.content;
  const initialText =
    typeof firstPrompt === "string"
      ? firstPrompt
      : (firstPrompt ?? [])
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n");
  for (const file of ["worker.md"]) {
    const reads = ownReads(initialEntries).filter((c) => c.arguments.path.endsWith(`/poteto-mode/${file}`));
    assert.ok(reads.length <= 1, "initial rules load at most once");
    assert.ok(
      reads.some((c) => initialEntries.some((e) => e.message?.toolCallId === c.id && !e.message.isError)) ||
        initialText.includes(readFileSync(join(root, "skills/poteto-mode", file), "utf8")),
      "initial instruction contents must be present",
    );
  }
  const content = continuationEntries[0].message.content;
  const text =
    typeof content === "string"
      ? content
      : content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n");
  assert.doesNotMatch(text, /^\s*Read .*worker\.md before anything else/);
  assert.equal(ownReads(continuationEntries).length, 0, "continuations reuse instruction content");
  assert.equal(ownReads(bodies(fork)).length, 0, "forks reuse inherited instruction content");
  for (const task of tasks) {
    const entries = task === first ? initialEntries : task === continued ? continuationEntries : bodies(task);
    const ids = new Set(entries.map((e) => e.id));
    const commands = evidence.calls.filter((c) => ids.has(c.entryId) && c.name === "bash");
    assert.ok(
      commands.some((c) =>
        entries.some(
          (e) =>
            e.message?.toolCallId === c.id &&
            !e.message.isError &&
            JSON.stringify(e.message.content).includes(workspace),
        ),
      ),
    );
  }
  const models = [
    ...new Set(
      [...completed.snapshot.entries, ...evidence.entries]
        .filter((e) => e.message?.role === "assistant")
        .map((e) => `${e.message.provider}/${e.message.model}`),
    ),
  ];
  assert.deepEqual(models, [`${provider}/${model}`]);
  result.actualModels = models;
  result.checks = {
    sameBranchContinuation: true,
    forkInheritsContext: true,
    noRepeatedWorkerReads: true,
    actualDirectoryOutputs: true,
    noRendererExceptions: cdp.errors.length === 0,
  };
  assert.ok(result.checks.noRendererExceptions);
  result.instructionReads = ownReads(originalEntries).map((c) => c.arguments.path);
  result.workerCoordinatorReads = evidence.calls.filter(
    (call) =>
      (call.name === "read" && /poteto-mode\/SKILL\.md$/.test(call.arguments.path ?? "")) ||
      (call.name === "bash" && /poteto-mode\/SKILL\.md/.test(call.arguments.command ?? "")),
  );
  result.checks.workersDoNotLoadCoordinatorEntry = result.workerCoordinatorReads.length === 0;
  assert.ok(
    result.checks.workersDoNotLoadCoordinatorEntry,
    "execution agents must not bootstrap the coordinator entry",
  );
  result.status = "passed";
  await cdp.shot("worker-context");
}

async function testExistingProjectMemory() {
  const caseFile = process.env.PIX_REAL_MEMORY_CASES;
  if (!caseFile)
    throw new Error("Set PIX_REAL_MEMORY_CASES to the local evaluation cases; answers are not sent to the model");
  const cases = JSON.parse(readFileSync(caseFile, "utf8"));
  const paths = [...new Set(cases.flatMap((item) => item.preserve ?? []))];
  const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const original = new Map(paths.map((path) => [path, digest(path)]));
  const archivePath = (path) => {
    try {
      return decodeURIComponent(path);
    } catch {
      return path;
    }
  };
  result.mode = "existing-project-memory";
  result.project = workspace;
  result.turns = [];
  result.checks.usesExistingProjectAndArchives = true;
  try {
    for (const [index, item] of cases.entries()) {
      if (item.newConversation) {
        const previous = (await state()).snapshot?.session.path;
        await cdp.click('[data-action="pixie-new-session"]');
        await until(async () => {
          const x = await state();
          return !x.running && x.snapshot?.session.path && x.snapshot.session.path !== previous;
        });
      }
      const before = new Set((await state()).snapshot?.entries.map((e) => e.id) ?? []);
      const observed = await ask(item.prompt);
      const fresh = observed.snapshot.entries.filter((e) => !before.has(e.id));
      const calls = fresh.flatMap((e) =>
        e.message?.role === "assistant" ? (e.message.content ?? []).filter((c) => c.type === "toolCall") : [],
      );
      const reply = observed.snapshot.projection.messages.findLast((m) => m.role === "assistant")?.text ?? "";
      const normalized = reply.replace(/[*`]/g, "");
      const successfulReads = calls.filter(
        (call) =>
          ["read", "read_jsonl"].includes(call.name) &&
          fresh.some((e) => e.message?.role === "toolResult" && e.message.toolCallId === call.id && !e.message.isError),
      );
      const readPaths = new Set(successfulReads.map((call) => archivePath(call.arguments.path)));
      const readErrors = fresh
        .filter((e) => e.message?.role === "toolResult" && e.message.isError)
        .map((e) => e.message);
      const checks = {
        realInference: fresh.some((e) => e.message?.role === "assistant" && e.message.usage?.totalTokens > 0),
        expectedAnswer: (item.expected ?? []).every((text) => normalized.includes(text)),
        expectedMeaning: (item.anyOf ?? []).every((options) => options.some((text) => normalized.includes(text))),
        requiredReads: (item.reads ?? []).every((path) => readPaths.has(path)),
        relevantArchiveRead: (item.readAnyOf ?? []).every((options) => options.some((path) => readPaths.has(path))),
        sourceEvidence: (item.sources ?? []).every(({ path, entryId }) => {
          const ids = calls
            .filter((c) => ["read", "read_jsonl"].includes(c.name) && archivePath(c.arguments.path) === path)
            .map((c) => c.id);
          return fresh.some(
            (e) =>
              e.message?.role === "toolResult" &&
              !e.message.isError &&
              ids.includes(e.message.toolCallId) &&
              JSON.stringify(e.message.content).includes(entryId),
          );
        }),
        onlyReads: calls.every((c) => ["read", "read_jsonl"].includes(c.name)),
      };
      result.turns.push({ name: item.name, prompt: item.prompt, reply, checks, calls, readErrors });
      save(`memory-turn-${index + 1}.json`, observed.snapshot);
      await cdp.shot(`memory-turn-${index + 1}`);
      console.log(JSON.stringify({ memoryCase: item.name, checks }));
      assert.ok(Object.values(checks).every(Boolean), "Memory case failed: " + item.name);
    }
  } finally {
    result.checks.existingArchiveAndSourcesUnchanged = paths.every((path) => original.get(path) === digest(path));
    save(
      "preserved-files.json",
      [...original].map(([path, before]) => ({ path, before, after: digest(path) })),
    );
  }
  result.checks.noDelegatedExecution = journal().length === 0;
  result.checks.noRendererExceptions = cdp.errors.length === 0;
  result.checks.realMemoryCasesPass = result.turns.every((turn) => Object.values(turn.checks).every(Boolean));
  result.warnings = result.turns.flatMap((turn) => turn.readErrors);
  result.status = result.warnings.length ? "passed_with_warnings" : "passed";
  assert.ok(Object.values(result.checks).every(Boolean), "Existing project memory checks failed");
}
try {
  progress("launch");
  cdp = await until(async () => {
    if (child.exitCode !== null) throw new Error(`Electron exited early (${child.exitCode})\n${stderr}`);
    const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = pages.find((page) => page.type === "page");
    if (!page) return;
    const client = new PixieCdp(page.webSocketDebuggerUrl, until, artifacts);
    await client.open();
    return client;
  });
  await cdp.click('[data-action="activity-pixie"]:not(:disabled)');
  await until(() => cdp.evaluate(`Boolean(document.querySelector('[data-pixie-card] textarea:not(:disabled)'))`));
  if (semanticMemory) {
    result.mode = "semantic-memory";
    result.cases = await archiveScenario.testSemanticMemory({
      fixture,
      ask,
      journal,
      until,
      state,
      save,
      cdp,
      workspace,
      provider,
      model,
    });
    result.checks.crossChatMemoryContextSelection = true;
    result.checks.canvasCallsFirstAttemptSuccess = result.cases.every((item) => item.toolErrors.length === 0);
    assert.deepEqual(cdp.errors, []);
  } else if (workerContext) {
    await testWorkerContext();
  } else if (existingProject && projectWorkflow) {
    await testExistingProjectWorkflow();
  } else if (existingProject) {
    await testExistingProjectMemory();
  } else if (sessionIdMode) {
    await archiveScenario.testSessionIdFollowup({ fixture, ask, journal, until, state, save, cdp });
    result.checks.sessionIdAndTaskIdFollowup = true;
  } else if (archiveMode) {
    await archiveScenario.testArchiveFollowup({ fixture, interleaved, ask, journal, until, state, save, cdp });
    result.checks.archiveFollowupAndIndependentControl = true;
  } else await testOrderWorkflow();
  result.passed = true;
  if (semanticMemory && !result.checks.canvasCallsFirstAttemptSuccess) {
    result.passed = false;
    result.status = "semantic_passed_with_tool_errors";
    process.exitCode = 1;
  }
  progress(result.passed ? "passed" : "semantic-passed-with-tool-errors");
} catch (error) {
  result.error = String(error);
  process.exitCode = 1;
  try {
    save("pixie-transcript.json", (await state()).snapshot);
    result.failureScreenshot = await cdp.shot("failure");
  } catch {}
  console.error(String(error));
} finally {
  result.rendererExceptions = cdp?.errors ?? [];
  if (!archiveMode) writeFileSync(join(workspace, "input.json"), JSON.stringify(input));
  save("tasks.json", journal());
  save("report.json", result);
  if (!existingProject)
    for (const file of ["TASK.md", "input.json", "result.json", "verification.json", "verify.mjs"])
      if (existsSync(join(workspace, file))) writeFileSync(join(artifacts, file), readFileSync(join(workspace, file)));
  await cdp?.close();
  child.kill();
  await delay(2000);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  try {
    process.kill(JSON.parse(readFileSync(join(home, ".pix/run/host.json"), "utf8")).pid, "SIGTERM");
  } catch {}
  rmSync(authFile, { force: true });
  rmSync(modelFile, { force: true });
  console.log(
    JSON.stringify({
      passed: result.passed ?? false,
      artifacts,
      stage: result.stage,
      checks: result.checks,
      error: result.error,
    }),
  );
}
