// Opt-in real-model smoke test. Use an isolated profile and never log credentials.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MainController } from "../../out-test/src/core/controller.js";
import { HostContext } from "../../out-test/src/core/host-context.js";
import { GraphFiles } from "../../out-test/src/core/graph/graph-files.js";

const provider = process.env.PIX_REAL_PROVIDER;
const model = process.env.PIX_REAL_MODEL;
const thinkingLevel = process.env.PIX_REAL_THINKING ?? "off";
if (!provider || !model) throw new Error("Set PIX_REAL_PROVIDER and PIX_REAL_MODEL to enable external model calls");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = process.env.PIX_REAL_AGENT_DIR ?? join(homedir(), ".pix", "agent");
const home = mkdtempSync(join(tmpdir(), "pixie-poteto-real-"));
chmodSync(home, 0o700);
const agent = join(home, ".pix", "agent");
const workspace = join(home, "workspace");
const artifacts = join(root, "artifacts", "pixie-poteto-real-" + Date.now());
mkdirSync(agent, { recursive: true, mode: 0o700 });
mkdirSync(workspace);
mkdirSync(artifacts, { recursive: true });
const report = { provider, model, artifacts, checks: {}, errors: [] };
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const entries = (path) =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
const calls = (rows) =>
  rows.flatMap((e) =>
    e.message?.role === "assistant" ? (e.message.content ?? []).filter((c) => c.type === "toolCall") : [],
  );
function requireModelResponse(snapshot) {
  const messages = snapshot.entries.filter((e) => e.message?.role === "assistant").map((e) => e.message);
  const failure = messages.findLast((m) => m.stopReason === "error" || m.errorMessage);
  if (failure) throw new Error(failure.errorMessage ?? "Model request failed");
  assert.ok(
    messages.some((m) => m.usage?.totalTokens > 0),
    "Real model must produce a response",
  );
}
const save = (name, value) => writeFileSync(join(artifacts, name), JSON.stringify(value, null, 2) + "\n");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function workerEvidence(tasks) {
  return tasks.map((task) => {
    if (!task.nodeId) return { nodeId: task.nodeId, branchId: task.branchId, error: task.error, entries: [] };
    const graph = new GraphFiles(task.target.session);
    graph.load({ readOnly: true });
    const record = graph.records.get(task.branchId);
    const rows = record ? graph.readBranch(record, { readOnly: true }).entries : entries(task.target.session);
    const start = rows.findIndex((e) => `turn:${record ? graph.canonical(record, e.id) : e.id}` === task.nodeId);
    assert.ok(start >= 0, "Worker's own turn must be attributable");
    return { nodeId: task.nodeId, branchId: task.branchId, entries: rows.slice(start) };
  });
}
let controller;
let origin;
const removeCredentials = () => {
  rmSync(join(agent, "auth.json"), { force: true });
  rmSync(join(agent, "models.json"), { force: true });
};
process.once("exit", removeCredentials);
const deadline = setTimeout(() => {
  report.errors.push("Real-model test exceeded eight minutes");
  save("report.json", report);
  removeCredentials();
  process.exit(1);
}, 480000);
try {
  const auth = read(join(source, "auth.json"));
  assert.ok(auth[provider], "Selected provider has saved credentials");
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ [provider]: auth[provider] }), { mode: 0o600 });
  if (existsSync(join(source, "models.json"))) {
    const config = read(join(source, "models.json"));
    if (config.providers?.[provider])
      writeFileSync(
        join(agent, "models.json"),
        JSON.stringify({ providers: { [provider]: config.providers[provider] } }),
        { mode: 0o600 },
      );
  }
  const settings = read(join(source, "settings.json"));
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: model,
      defaultThinkingLevel: thinkingLevel,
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
  writeFileSync(
    join(workspace, "sum-even.mjs"),
    "export const sumEven = values => values.filter(value => value % 2 !== 0).reduce((sum, value) => sum + value, 0);\n",
  );
  const testSource =
    "import {test} from 'node:test';\nimport assert from 'node:assert/strict';\nimport {sumEven} from './sum-even.mjs';\ntest('sums only even integers', () => assert.equal(sumEven([1,2,3,4]), 6));\ntest('negative integers', () => assert.equal(sumEven([-4,-3,-2,1]), -6));\ntest('empty input', () => assert.equal(sumEven([]), 0));\n";
  writeFileSync(join(workspace, "sum-even.test.mjs"), testSource);
  const git = (args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8", stdio: "pipe" });
  git(["init", "-q"]);
  git(["add", "."]);
  git(["-c", "user.name=PiX Smoke Test", "-c", "user.email=smoke@example.invalid", "commit", "-qm", "Fixture"]);
  try {
    execFileSync(process.execPath, ["--test", "sum-even.test.mjs"], { cwd: workspace, stdio: "pipe" });
  } catch (error) {
    report.baseline = String(error.stdout);
  }
  assert.ok(report.baseline?.includes("fail 2"));
  process.env.PIX_HOME = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_SKIP_VERSION_CHECK = "1";
  delete process.env.PI_OFFLINE;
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
  const send = (text) =>
    controller.invoke("pixie.send", { text, provider, modelId: model, thinkingLevel, canvas: "headless" });
  console.log(JSON.stringify({ stage: "ordinary-chat", provider, model, artifacts }));
  const greeting = await send("你好，用一句话打个招呼。");
  save("ordinary-chat.json", greeting.entries);
  requireModelResponse(greeting);
  report.checks.ordinaryChatDoesNotReadModeOrDelegate = !calls(greeting.entries).some(
    (c) => c.name === "canvas_delegate" || (c.name === "read" && String(c.arguments.path).includes("poteto-mode")),
  );
  await controller.invoke("pixie.newSession");
  console.log(JSON.stringify({ stage: "coding-task" }));
  const coding = await send(
    "修复当前项目 sumEven 的错误：它应只累加输入数组中的偶数。请实际运行 node --test sum-even.test.mjs，修复后确认三个测试通过。不要改测试文件，不要提交、开 PR 或发布。完成后告诉我修改和实际验证结果。",
  );
  origin = coding.session.path;
  save("coding-transcript.json", coding.entries);
  requireModelResponse(coding);
  let settled = 0;
  while (true) {
    const tasks = controller.pixie.tasks.list();
    const failure = tasks.find((t) => t.lastFailure || t.blockedReason);
    if (failure) throw new Error(failure.lastFailure ?? failure.blockedReason);
    if (tasks.length > 8) throw new Error("Unexpected delegation growth");
    if (tasks.every((t) => t.notification === "delivered" || t.state === "cancelled")) {
      if (++settled >= 3) break;
    } else settled = 0;
    await pause(1000);
  }
  const transcript = entries(origin);
  requireModelResponse({ entries: transcript });
  const toolCalls = calls(transcript);
  const tasks = controller.pixie.tasks.list();
  const workers = workerEvidence(tasks);
  save("coding-transcript.json", transcript);
  save("tasks.json", tasks);
  save("worker-transcripts.json", workers);
  const workerRules = readFileSync(join(root, "skills/poteto-mode/worker.md"), "utf8");
  const developer = workers.find((worker) => worker.nodeId === tasks.find((task) => !task.parentNodeId)?.nodeId);
  const developerRows = developer?.entries ?? [];
  const workerReads = calls(developerRows).filter(
    (call) => call.name === "read" && /poteto-mode\/worker\.md$/.test(call.arguments.path ?? ""),
  );
  const successfulWorkerReads = workerReads.filter((call) =>
    developerRows.some(
      (entry) => entry.message?.role === "toolResult" && entry.message.toolCallId === call.id && !entry.message.isError,
    ),
  );
  report.workerInstructionEvidence = {
    nodeId: developer?.nodeId,
    successfulReadIds: successfulWorkerReads.map((call) => call.id),
    inline: developerRows.some(
      (entry) =>
        entry.message?.role === "user" &&
        JSON.stringify(entry.message.content).includes(JSON.stringify(workerRules).slice(1, -1)),
    ),
    coordinatorEntryReads: workers.flatMap((worker) =>
      calls(worker.entries)
        .filter((call) => call.name === "read" && /poteto-mode\/SKILL\.md$/.test(call.arguments.path ?? ""))
        .map((call) => ({ nodeId: worker.nodeId, path: call.arguments.path })),
    ),
  };
  report.checks.developerReceivesExecutionInstructions =
    successfulWorkerReads.length > 0 || report.workerInstructionEvidence.inline;
  report.checks.workersDoNotLoadCoordinatorEntry = report.workerInstructionEvidence.coordinatorEntryReads.length === 0;
  report.toolCalls = toolCalls;
  const allRows = [...transcript, ...workers.flatMap((worker) => worker.entries)];
  const principleReads = calls(allRows).filter(
    (c) => c.name === "read" && /\/principle-[^/]+\/SKILL\.md$/.test(c.arguments.path ?? ""),
  );
  report.principleReads = principleReads.map((c) => c.arguments.path);
  report.checks.principleReadsSucceed =
    principleReads.length > 0 &&
    principleReads.every((c) =>
      allRows.some((e) => e.message?.role === "toolResult" && e.message.toolCallId === c.id && !e.message.isError),
    );
  const verificationSkill = /\/principle-prove-it-works\/SKILL\.md$/;
  report.checks.delegatesReferenceVerificationSkill = toolCalls.some(
    (call) => call.name === "canvas_delegate" && /principle-prove-it-works\/SKILL\.md/.test(call.arguments.text ?? ""),
  );
  report.checks.workerLoadsVerificationSkill = workers.some((worker) =>
    calls(worker.entries).some(
      (call) =>
        call.name === "read" &&
        verificationSkill.test(call.arguments.path ?? "") &&
        worker.entries.some(
          (entry) =>
            entry.message?.role === "toolResult" && entry.message.toolCallId === call.id && !entry.message.isError,
        ),
    ),
  );
  report.checks.pixieDoesNotLoadWorkerRoles = !toolCalls.some(
    (call) => call.name === "read" && /poteto-mode\/(?:worker\.md|agents\/[^/]+\.md)$/.test(call.arguments.path ?? ""),
  );
  report.checks.firstCodingToolReadsMode =
    toolCalls[0]?.name === "read" && /poteto-mode\/SKILL\.md$/.test(toolCalls[0]?.arguments.path ?? "");
  report.checks.readsBugFixPlaybook = toolCalls.some(
    (c) => c.name === "read" && /playbooks\/bug-fix\.md$/.test(c.arguments.path ?? ""),
  );
  report.checks.delegates = toolCalls.some((c) => c.name === "canvas_delegate");
  const verification = tasks.find((task) => {
    const developer = tasks.find((parent) => parent.nodeId === task.parentNodeId);
    return (
      task.state === "settled" &&
      !task.error &&
      developer?.state === "settled" &&
      !developer.error &&
      task.branchId !== developer.branchId &&
      task.target.session === developer.target.session
    );
  });
  report.checks.separateVerificationBranch = Boolean(verification);
  const verifierRows = workers.find((worker) => worker.nodeId === verification?.nodeId)?.entries ?? [];
  report.checks.verifierRunsChecks =
    calls(verifierRows).some((c) => c.name === "bash" && /node.*--test/.test(c.arguments.command ?? "")) &&
    verifierRows.some(
      (e) =>
        e.message?.role === "toolResult" &&
        !e.message.isError &&
        JSON.stringify(e.message.content).includes("# pass 3"),
    );
  report.toolErrors = transcript
    .filter((e) => e.message?.role === "toolResult" && e.message.isError)
    .map((e) => e.message);
  report.checks.canvasCallsSucceed = !report.toolErrors.some((message) => message.toolName?.startsWith("canvas_"));
  report.warnings = report.toolErrors.filter((message) => !message.toolName?.startsWith("canvas_"));
  report.workerFailures = tasks
    .filter((task) => task.error)
    .map((task) => ({ nodeId: task.nodeId, error: task.error }));
  report.checks.workerRunsSucceed = report.workerFailures.length === 0;
  const firstDelegate = toolCalls.findIndex((c) => c.name === "canvas_delegate");
  const newSession = toolCalls.findIndex((c) => c.name === "canvas_new_session");
  report.checks.createsSessionBeforeFirstDelegate = newSession >= 0 && firstDelegate > newSession;
  const completion = transcript.findIndex((e) => e.customType === "pixie.task-result");
  report.checks.completionRestoresWorkflow = transcript
    .slice(completion)
    .some(
      (entry) =>
        entry.customType === "pixie.task-result" &&
        String(entry.content).includes("Recover its phase checklist") &&
        String(entry.content).includes("Reuse applicable instructions already present"),
    );
  report.completionCoordinatorEntryReads = calls(transcript.slice(completion + 1))
    .filter((call) => call.name === "read" && /poteto-mode\/SKILL\.md$/.test(call.arguments.path ?? ""))
    .map((call) => call.arguments);
  report.checks.testsUnchanged = readFileSync(join(workspace, "sum-even.test.mjs"), "utf8") === testSource;
  try {
    report.verification = execFileSync(process.execPath, ["--test", "sum-even.test.mjs"], {
      cwd: workspace,
      encoding: "utf8",
      stdio: "pipe",
    });
    report.checks.projectTestsPass = true;
  } catch (error) {
    report.verification = String(error.stdout);
    report.checks.projectTestsPass = false;
  }
  report.diff = git(["diff"]);
  const modelMessages = [...transcript, ...workers.flatMap((worker) => worker.entries)]
    .filter((e) => e.message?.role === "assistant")
    .map((e) => e.message);
  report.actualModels = [...new Set(modelMessages.map((m) => `${m.provider}/${m.model}`))];
  report.checks.actualExternalInference = modelMessages.some((m) => m.usage?.totalTokens > 0);
  for (const [name, passed] of Object.entries(report.checks)) if (!passed) report.errors.push(name);
  if (report.errors.length) process.exitCode = 1;
} catch (error) {
  report.errors.push(String(error));
  process.exitCode = 1;
} finally {
  if (origin) save("coding-transcript.json", entries(origin));
  if (controller) save("tasks.json", controller.pixie.tasks.list());
  report.status = report.errors.length ? "failed" : report.warnings?.length ? "passed_with_warnings" : "passed";
  save("report.json", report);
  console.log(JSON.stringify({ artifacts, checks: report.checks, errors: report.errors }));
  clearTimeout(deadline);
  try {
    await controller?.closeAll();
  } finally {
    removeCredentials();
    rmSync(home, { recursive: true, force: true });
  }
}
