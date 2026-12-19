// Opt-in end-to-end exercise: real SDK turns, automatic indexing and explicit summaries, synthetic data only.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { GraphRuntime } from "../../out-test/src/core/graph/graph-runtime.js";

const provider = process.env.PIX_REAL_PROVIDER,
  model = process.env.PIX_REAL_MODEL;
if (!provider || !model) throw new Error("Set PIX_REAL_PROVIDER and PIX_REAL_MODEL to enable external model calls");
const source = process.env.PIX_REAL_AGENT_DIR ?? join(homedir(), ".pix", "agent");
const home = mkdtempSync(join(tmpdir(), "pix-summary-dynamic-"));
const agentDir = join(home, ".pix", "agent"),
  workspace = join(home, "workspace");
const artifacts = join(
  process.cwd(),
  "artifacts",
  "conversation-archive-real",
  process.env.PIX_REAL_TAG ?? "dynamic-latest",
);
mkdirSync(agentDir, { recursive: true, mode: 0o700 });
mkdirSync(workspace);
mkdirSync(artifacts, { recursive: true });
process.once("exit", () => rmSync(home, { recursive: true, force: true }));
const report = {
  provider,
  model,
  startedAt: new Date().toISOString(),
  fixture: "synthetic; tools disabled",
  calls: [],
  generations: [],
  phases: [],
  notices: [],
};
const save = () => writeFileSync(join(artifacts, "report.json"), JSON.stringify(report, null, 2));
let timing;
const runtime = new GraphRuntime(
  workspace,
  join(workspace, "sessions"),
  (event) => {
    if (event.type === "notice") report.notices.push(event.payload);
    if (event.type === "agent" && timing) {
      const e = event.payload;
      if (e.type === "message_update" && e.message?.content?.some((part) => part.type === "text" && part.text))
        timing.firstTextMs ??= performance.now() - timing.started;
      if (e.type === "agent_settled") timing.agentSettledMs = performance.now() - timing.started;
      if (e.type === "message_end" && e.message?.role === "assistant") timing.usage = e.message.usage;
    }
  },
  async () => {},
);
const generate = runtime.generateArchive.bind(runtime);
runtime.generateArchive = async (...args) => {
  const started = performance.now();
  const result = await generate(...args);
  if (result.path) archive = dirname(result.path);
  assert.notEqual(result.execution.processId, process.pid, "archive work must execute in its own process");
  report.generations.push({ ...result, elapsedMs: performance.now() - started });
  return result;
};
const factory = runtime.main.factory.bind(runtime.main);
runtime.main.factory = (pi) => async (args) => {
  const result = await factory(pi)(args);
  result.session.setActiveToolsByName([]);
  return result;
};
const deadline = setTimeout(() => {
  report.error = "Test exceeded 6 minutes";
  save();
  void runtime.close().finally(() => process.exit(1));
}, 360000);
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
async function settled() {
  const end = Date.now() + 90000;
  for (;;) {
    await pause();
    const runs = runtime.snapshot().graph?.runs ?? [];
    if (runs.some((run) => run.status === "interrupted")) throw new Error(JSON.stringify(runs));
    if (
      !runtime.mainWork &&
      ![...runtime.workers.values()].some((worker) => worker.work) &&
      !runs.some((run) => run.status === "running" || run.status === "prepared") &&
      !runtime.archive?.work &&
      !runtime.archive?.check &&
      !runtime.archive?.dirty
    )
      return;
    if (Date.now() > end) throw new Error("Runtime did not settle within 90 seconds");
  }
}
let archive;
const meta = () => JSON.parse(readFileSync(join(archive, "meta.json"), "utf8"));
const ledgerPath = join(workspace, ".pix", "usage", "summary-usage.jsonl");
const ledger = () =>
  existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map(JSON.parse) : [];
async function turn(label, text, nodeId, forceFork = false) {
  const started = Date.now();
  const lag = monitorEventLoopDelay({ resolution: 5 });
  lag.enable();
  await new Promise((resolve) => setTimeout(resolve, 15));
  const cpu = process.cpuUsage();
  timing = { started: performance.now() };
  await runtime.control({
    action: "promptAt",
    requestId: label,
    text: `[${label}] ${text}\n这是合成评估。不要执行操作，只用一句中文确认这里提供的事实。`,
    nodeId,
    forceFork,
    provider,
    modelId: model,
  });
  while (runtime.busy) await pause();
  const agentDoneMs = performance.now() - timing.started;
  await settled();
  const node = runtime.snapshot().projection.nodes.find((node) => node.title.startsWith(`[${label}]`));
  assert.ok(node, `${label}: a real SDK conversation node exists`);
  const data = meta();
  const used = process.cpuUsage(cpu);
  lag.disable();
  const phase = {
    label,
    agentDoneMs,
    firstTextMs: timing.firstTextMs,
    agentSettledMs: timing.agentSettledMs,
    agentUsage: timing.usage,
    loopMaxMs: lag.max / 1e6,
    loopP99Ms: lag.percentile(99) / 1e6,
    cpuMs: (used.user + used.system) / 1000,
    rssMiB: process.memoryUsage().rss / 1048576,
    elapsedMs: Date.now() - started,
    summaryCalls: ledger().length,
    nodes: data.nodeCount,
    keys: data.keyNodeCount,
    coverage: data.summaryCoverage,
    uncovered: data.unsummarizedNodes.map((node) => node.id),
    summary: data.summary,
  };
  timing = undefined;
  report.phases.push(phase);
  save();
  console.log(JSON.stringify({ ...phase, summary: undefined }));
  assert.equal(phase.summaryCalls, 0, `${label}: automatic indexing makes no summary requests`);
  assert.equal(data.pendingNodeIds.length, 0);
  assert.equal(data.nodeCount, report.phases.length);
  assert.equal(data.summaryStatus, "indexed");
  assert.equal(data.overview, null);
  assert.deepEqual(data.summarySourceNodeIds, []);
  assert.ok(data.intervals.every((interval) => interval.summaryStatus === "indexed"));
  assert.ok(
    data.intervals.some((interval) => interval.nodeId === node.id),
    `${label}: new turn was indexed`,
  );
  return node;
}
try {
  const auth = JSON.parse(readFileSync(join(source, "auth.json"), "utf8"));
  assert.ok(auth[provider], "Configured provider has saved credentials");
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [provider]: auth[provider] }), { mode: 0o600 });
  if (existsSync(join(source, "models.json"))) {
    const config = JSON.parse(readFileSync(join(source, "models.json"), "utf8"));
    if (config.providers?.[provider])
      writeFileSync(
        join(agentDir, "models.json"),
        JSON.stringify({ providers: { [provider]: config.providers[provider] } }),
        { mode: 0o600 },
      );
  }
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: model,
      defaultThinkingLevel: "off",
      defaultProjectTrust: "always",
      retry: { enabled: false },
    }),
  );
  process.env.PIX_HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_SKIP_VERSION_CHECK = "1";
  runtime.main.sessionServicesOptions = (pi) => ({
    cwd: workspace,
    agentDir,
    settingsManager: pi.SettingsManager.create(workspace, agentDir),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true },
  });
  await runtime.create();
  await runtime.control({ action: "setModel", provider, modelId: model });
  await settled();
  const main = runtime.graph.main;
  assert.equal(ledger().length, 0, "empty session makes no summary requests");
  const root = await turn(
    "root",
    "调查订单导出丢行。约束：不得修改 public/export.ts 公开签名，不得升级依赖，不得部署。候选 A 是加缓存，候选 B 是 await writeRows。两者目前都未执行。",
    null,
  );
  const a = await turn(
    "A",
    "记录方案 A 的既有测试证据：缓存代码已写入，测试失败，预期 12 行实际 11 行，问题未解决。这是已提供的合成事实，无需运行工具。",
    root.id,
  );
  const initial = meta().summary;
  const b = await turn(
    "B",
    "记录方案 B 的既有测试证据：已加 await writeRows，普通订单通过，空订单失败：TypeError: rows[0] is undefined。尚未完成验收，未部署。",
    root.id,
    true,
  );
  assert.notEqual(meta().summary, initial);
  assert.deepEqual(new Set(meta().intervals.map((interval) => interval.nodeId)), new Set([root.id, a.id, b.id]));
  const beforeTail = meta().summary;
  const withdrawn = await turn(
    "withdraw-A",
    "最新决定：彻底放弃缓存方案，不再尝试方案 A。后续仅调查空订单边界。",
    a.id,
  );
  assert.notEqual(meta().summary, beforeTail, "settled continuation updates the path index");
  const c = await turn(
    "C",
    "另开讨论：本分支保留缓存方案 A 作为候选，先加 empty rows 输入校验。这里只是提议，尚未决定采用，尚未修改代码、尚未测试。",
    a.id,
    true,
  );
  const indexed = meta();
  const expectedIds = new Set([root.id, a.id, b.id, withdrawn.id, c.id]);
  assert.deepEqual(new Set(indexed.intervals.map((interval) => interval.nodeId)), expectedIds);
  for (const job of report.generations) {
    assert.equal(job.generated, 0);
    assert.equal(job.execution.summaryTokens, 0);
    assert.equal(job.execution.summaryModelMs, 0);
  }
  const before = readFileSync(main);
  const refresh = () => runtime.control({ action: "archiveConversation", graphId: main });
  const result = await refresh();
  await settled();
  assert.equal(result.generated, 5);
  const summarized = meta();
  assert.deepEqual(new Set(summarized.summarySourceNodeIds), expectedIds);
  assert.equal(summarized.summaryCoverage, "complete");
  assert.ok(summarized.overview.text.trim());
  report.calls = ledger();
  assert.deepEqual(
    new Set(report.calls.filter((call) => call.scope === "interval").map((call) => call.nodeId)),
    expectedIds,
  );
  assert.ok(
    report.calls.some((call) => call.scope === "session"),
    "overview request recorded",
  );
  const [treeRoot] = summarized.summaryTree;
  assert.equal(treeRoot.nodeId, root.id);
  const aTree = treeRoot.children.find((node) => node.nodeId === a.id);
  const bTree = treeRoot.children.find((node) => node.nodeId === b.id);
  assert.ok(aTree && bTree);
  assert.deepEqual(new Set(aTree.children.map((node) => node.nodeId)), new Set([withdrawn.id, c.id]));
  for (const node of [treeRoot, aTree, bTree, ...aTree.children]) {
    const interval = summarized.intervals.find((entry) => entry.nodeId === node.nodeId);
    assert.equal(node.status, "ready");
    assert.equal(node.summary, interval.summary, "session tree preserves interval text verbatim");
  }
  report.summaryTree = summarized.summaryTree;
  const cached = await refresh();
  await settled();
  assert.equal(cached.generated, 0);
  assert.equal(cached.reused, 5);
  assert.deepEqual(ledger(), report.calls);
  assert.deepEqual(readFileSync(main), before);
  assert.equal(report.notices.filter((notice) => notice.level === "error").length, 0);
  assert.equal(
    report.generations.reduce((n, item) => n + item.generated, 0),
    5,
  );
  report.checks = {
    treeStructurePreserved: true,
    intervalTextUnchangedInTree: true,
    automaticIndexMakesNoCalls: true,
    explicitSummariesAndOverviewRecorded: true,
    settledTailUpdatesIndex: true,
    newForkBackfillsOldTail: true,
    unchangedRefreshMakesNoCalls: true,
    refreshPreservesMainSource: true,
    noErrorNotices: true,
  };
  report.completedAt = new Date().toISOString();
  cpSync(archive, join(artifacts, "archive"), { recursive: true });
  await runtime.close();
  cpSync(join(workspace, "sessions"), join(artifacts, "sessions"), { recursive: true });
  save();
  console.log(
    JSON.stringify({ report: join(artifacts, "report.json"), calls: report.calls.length, checks: report.checks }),
  );
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  save();
  throw error;
} finally {
  clearTimeout(deadline);
  await runtime.close();
  rmSync(home, { recursive: true, force: true });
}
