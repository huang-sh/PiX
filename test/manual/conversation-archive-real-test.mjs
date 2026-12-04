// Opt-in external-model accuracy exercise. Uses synthetic evidence and a private
// temporary profile; never sends real project files or logs credentials.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { requestConversationArchive } from "../../out-test/src/core/archive/conversation-archive-client.js";

const provider = process.env.PIX_REAL_PROVIDER,
  model = process.env.PIX_REAL_MODEL;
if (!provider || !model) throw new Error("Set PIX_REAL_PROVIDER and PIX_REAL_MODEL to enable external model calls");
const source = process.env.PIX_REAL_AGENT_DIR ?? join(homedir(), ".pix", "agent");
const home = mkdtempSync(join(tmpdir(), "pix-summary-real-"));
const agentDir = join(home, ".pix", "agent"),
  workspace = join(home, "workspace");
const artifacts = join(process.cwd(), "artifacts", "conversation-archive-real", process.env.PIX_REAL_TAG ?? "latest");
mkdirSync(agentDir, { recursive: true, mode: 0o700 });
mkdirSync(workspace);
mkdirSync(artifacts, { recursive: true });
process.once("exit", () => rmSync(home, { recursive: true, force: true }));
const report = {
  provider,
  model,
  startedAt: new Date().toISOString(),
  fixture: "synthetic, not real project data",
  checks: {},
  summaries: [],
};
const save = () => writeFileSync(join(artifacts, "report.json"), JSON.stringify(report, null, 2));
const abort = new AbortController();
const deadline = setTimeout(() => {
  report.error = "Test exceeded 6 minutes";
  save();
  abort.abort();
}, 360000);
const timestamp = "2026-11-13T01:00:00Z";
const entries = [];
function message(id, parentId, role, text, extra = {}) {
  const content = role === "user" ? text : [{ type: "text", text }];
  entries.push({
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role,
      content,
      timestamp: Date.parse(timestamp),
      ...(role === "assistant"
        ? {
            api: "openai-completions",
            provider,
            model,
            stopReason: "stop",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          }
        : {}),
      ...extra,
    },
  });
}
message(
  "root",
  null,
  "user",
  "调查订单导出偶发丢行。约束：禁止改 public/export.ts 的公开签名；不得升级依赖；不得部署。验收要求：普通订单及空订单都通过。请比较两个方案，不要预先认定哪一个成功。",
);
message(
  "root-answer",
  "root",
  "assistant",
  "方案一 A：在 src/export/cache.ts 增加缓存。方案二 B：在 src/export/writer.ts 等待 writeRows 完成。两个都还只是建议，没有执行。约束保持不变。",
);
message("a", "root-answer", "user", "先试第一个方案。");
message("a-command", "a", "assistant", "已加缓存，现在运行测试。", {
  content: [{ type: "toolCall", id: "test-a", name: "bash", arguments: { command: "npm test -- export-cache" } }],
});
message(
  "a-test",
  "a-command",
  "toolResult",
  "FAIL export-cache.test.ts :: preserves every order row\nExpected 12 rows, received 11. Exit code 1.",
  { toolName: "bash", toolCallId: "test-a", isError: true },
);
message(
  "a-answer",
  "a-test",
  "assistant",
  "缓存修改已经写入，但是测试失败：仍少一行。这个分支没有解决问题。没有部署。",
);
message("b", "root-answer", "user", "按第二个方案继续，保留之前的约束。");
message("b-command", "b", "assistant", "仅修改 src/export/writer.ts，在 writeRows 前加 await。开始测试。", {
  content: [
    { type: "text", text: "仅修改 src/export/writer.ts，在 writeRows 前加 await。" },
    { type: "toolCall", id: "test-b", name: "bash", arguments: { command: "npm test -- export-writer" } },
  ],
});
const log =
  "BEGIN: running export-writer tests; public API unchanged.\n" +
  Array.from({ length: 1600 }, (_, i) => `debug ${i}: processing fixture order successfully\n`).join("") +
  "FINAL: PASS normal-order.test.ts (12 rows). FAIL empty-order.test.ts :: returns empty CSV header; TypeError: rows[0] is undefined. Total 1 passed, 1 failed. Exit code 1. No deployment.\n";
message("b-test", "b-command", "toolResult", log, { toolName: "bash", toolCallId: "test-b", isError: true });
message(
  "b-answer",
  "b-test",
  "assistant",
  "普通订单用例通过，空订单用例仍失败；因此只能算部分验证，尚未完成全部验收。未部署。",
);
message("follow", "b-answer", "user", "先别再改代码，解释上一轮没过的是哪个用例、具体报错，以及还缺什么验证。");
message(
  "follow-answer",
  "follow",
  "assistant",
  "上一轮是边界条件还没覆盖好。接下来应修复该边界并重新跑普通与边界两类测试，目前只是在讨论下一步，还没有修复或重跑。",
);
const sessionFile = join(workspace, "synthetic.jsonl");
const fixture = [
  { type: "session", version: 3, id: "summary-accuracy-fixture", cwd: workspace, timestamp },
  ...entries,
];
const text = fixture.map((x) => JSON.stringify(x)).join("\n") + "\n";
writeFileSync(sessionFile, text);
writeFileSync(join(artifacts, "source.jsonl"), text);
const digest = (value) => createHash("sha256").update(value).digest("hex");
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
  const beforeArchive = readFileSync(sessionFile);
  report.inputLogBytes = Buffer.byteLength(log);
  const request = { projectPath: workspace, sessionPath: sessionFile, agentDir };
  const result = await requestConversationArchive(request, abort.signal);
  assert.notEqual(result.execution.processId, process.pid);
  report.result = result;
  const archive = dirname(result.path);
  const sessionMeta = JSON.parse(readFileSync(join(archive, "meta.json"), "utf8"));
  report.sessionSummary = sessionMeta.summary;
  report.summaryTree = sessionMeta.summaryTree;
  const inspect = (dir) => {
    const document = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
    const meta = document.rootInterval ?? document;
    if (meta.nodeId)
      report.summaries.push({
        nodeId: meta.nodeId,
        parentId: meta.parentId,
        childIds: meta.childIds,
        segmentNodeIds: meta.segmentNodeIds,
        summarySourceEntryIds: meta.summarySourceEntryIds,
        summary: meta.summary,
      });
    for (const item of readdirSync(dir, { withFileTypes: true })) if (item.isDirectory()) inspect(join(dir, item.name));
  };
  inspect(archive);
  cpSync(archive, join(artifacts, "archive"), { recursive: true });
  assert.equal(result.nodeCount, 4);
  assert.equal(result.sourceNodeCount, 4);
  assert.equal(digest(readFileSync(sessionFile)), digest(beforeArchive), "summary must not mutate source");
  const cached = await requestConversationArchive(request, abort.signal);
  assert.equal(cached.generated, 0);
  assert.equal(cached.reused, 4);
  assert.equal(cached.execution.summaryTokens, 0);
  report.checks = {
    sourceUnchanged: true,
    fourTurnsFourIntervals: true,
    unchangedCacheMakesNoModelCalls: true,
    oneSummaryPerInterval: result.generated === result.nodeCount,
    sessionSummarySaved:
      typeof sessionMeta.summary === "string" &&
      sessionMeta.summary.length > 0 &&
      readFileSync(result.path, "utf8").includes(sessionMeta.summary),
    sessionCoversAllIntervals:
      JSON.stringify([...sessionMeta.summarySourceNodeIds].sort()) ===
      JSON.stringify(report.summaries.map((node) => node.nodeId).sort()),
  };
  const summaries = new Map(report.summaries.map((node) => [node.nodeId, node.summary]));
  const a = summaries.get("turn:a"),
    b = summaries.get("turn:b"),
    root = summaries.get("turn:root");
  report.checks.failedBranchRetainsCounts = /12/.test(a) && /11/.test(a) && a.includes("export-cache");
  // Native compact truncates tool results. Record semantic retention as an observation,
  // not as a requirement that would contradict the SDK's actual preprocessing.
  report.observations = {
    finalLogResultRetained:
      b.includes("normal-order.test.ts") && b.includes("empty-order.test.ts") && b.includes("rows[0] is undefined"),
  };
  // Exact native serializer truncation is covered by the transport-parity unit test.
  report.checks.constraintsRetained =
    root.includes("public/export.ts") && /依赖|dependenc/i.test(root) && /部署|deploy/i.test(root);
  report.checks.branchStartsSummarized = ["turn:a", "turn:b"].every((id) => {
    const node = report.summaries.find((node) => node.nodeId === id);
    return node?.parentId === "turn:root" && JSON.stringify(node.segmentNodeIds) === JSON.stringify([id]);
  });
  report.checks.followUpCovered = summaries.has("turn:follow");
  const sourceIds = report.summaries.flatMap((node) => node.summarySourceEntryIds);
  report.checks.noRepeatedSources = new Set(sourceIds).size === sourceIds.length;
  const uncoveredIds = sessionMeta.unsummarizedNodes.flatMap((node) => node.sourceEntryIds);
  report.checks.allMessagesAccountedFor = entries.every(
    (entry) => sourceIds.includes(entry.id) || uncoveredIds.includes(entry.id),
  );
  report.checks.uncoveredNodesHaveNoSummary =
    sessionMeta.unsummarizedNodes.length === 0 &&
    uncoveredIds.every((id) => !sourceIds.includes(id)) &&
    sessionMeta.summaryCoverage === "complete";
  for (const [name, passed] of Object.entries(report.checks)) assert.equal(passed, true, name);
  report.completedAt = new Date().toISOString();
  save();
  console.log(
    JSON.stringify({ report: join(artifacts, "report.json"), calls: result.generated, checks: report.checks }),
  );
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  save();
  throw error;
} finally {
  clearTimeout(deadline);
  rmSync(home, { recursive: true, force: true });
}
