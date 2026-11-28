// Opt-in provider integration check. Copies only selected credentials into a
// private temporary profile and sends synthetic evidence, never project data.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { requestConversationArchive } from "../../out-test/src/core/archive/conversation-archive-client.js";

const initial = process.env.PIX_REAL_INITIAL_MODEL;
const selected = process.env.PIX_REAL_SUMMARY_MODEL;
if (!initial || !selected) throw new Error("Set PIX_REAL_INITIAL_MODEL and PIX_REAL_SUMMARY_MODEL to provider/modelId");
const split = (value) => {
  const at = value.indexOf("/");
  assert.ok(at > 0 && at < value.length - 1, "Expected provider/modelId");
  return { provider: value.slice(0, at), id: value.slice(at + 1) };
};
const firstModel = split(initial),
  nextModel = split(selected);
const source = process.env.PIX_REAL_AGENT_DIR ?? join(homedir(), ".pix", "agent");
const home = mkdtempSync(join(tmpdir(), "pix-summary-model-real-"));
const agentDir = join(home, "agent"),
  workspace = join(home, "workspace");
mkdirSync(agentDir, { mode: 0o700 });
mkdirSync(workspace);
process.once("exit", () => rmSync(home, { recursive: true, force: true }));
const artifacts = join(
  process.cwd(),
  "artifacts",
  "conversation-archive-real",
  process.env.PIX_REAL_TAG ?? "model-selection",
);
mkdirSync(artifacts, { recursive: true });
const report = {
  startedAt: new Date().toISOString(),
  initial,
  selected,
  fixture: "Synthetic conversation; no user or project content",
  phases: [],
};
const reportPath = join(artifacts, "report.json");
const save = () => writeFileSync(reportPath, JSON.stringify(report, null, 2));
const abort = new AbortController();
const deadline = setTimeout(() => abort.abort(new Error("Real-provider test exceeded 6 minutes")), 360000);
try {
  const auth = JSON.parse(readFileSync(join(source, "auth.json"), "utf8"));
  const providers = [...new Set([firstModel.provider, nextModel.provider])];
  for (const provider of providers) assert.ok(auth[provider], `No saved credentials for ${provider}`);
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify(Object.fromEntries(providers.map((p) => [p, auth[p]]))), {
    mode: 0o600,
  });
  if (existsSync(join(source, "models.json"))) {
    const config = JSON.parse(readFileSync(join(source, "models.json"), "utf8"));
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: Object.fromEntries(
          providers.filter((p) => config.providers?.[p]).map((p) => [p, config.providers[p]]),
        ),
      }),
      { mode: 0o600 },
    );
  }
  const existing = JSON.parse(readFileSync(join(source, "settings.json"), "utf8"));
  const settings = {
    defaultProvider: firstModel.provider,
    defaultModel: firstModel.id,
    defaultThinkingLevel: "off",
    defaultProjectTrust: "always",
    retry: { enabled: false },
    ...(existing.httpProxy ? { httpProxy: existing.httpProxy } : {}),
  };
  const configure = (model) =>
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ ...settings, conversationArchive: { model } }));
  configure("session");
  const timestamp = new Date().toISOString();
  const sessionPath = join(workspace, "synthetic.jsonl");
  const entries = [
    { type: "session", version: 3, id: "summary-model-selection", cwd: workspace, timestamp },
    {
      type: "model_change",
      id: "model",
      parentId: null,
      timestamp,
      provider: firstModel.provider,
      modelId: firstModel.id,
    },
    // A one-line prompt that is the whole title makes this a short turn: the session summary quotes
    // the reply verbatim rather than a model-written finding.
    {
      type: "message",
      id: "user",
      parentId: "model",
      timestamp,
      message: { role: "user", content: "Verify CSV export. No deployment is allowed.", timestamp: Date.now() },
    },
    {
      type: "message",
      id: "answer",
      parentId: "user",
      timestamp,
      message: {
        role: "assistant",
        provider: firstModel.provider,
        model: firstModel.id,
        content: [
          {
            type: "text",
            text: "Ordinary-order test passed. Empty-order test failed with EMPTY_ROWS. No deployment occurred.",
          },
        ],
        timestamp: Date.now(),
      },
    },
  ];
  const writeSource = () => writeFileSync(sessionPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeSource();
  const request = { projectPath: workspace, sessionPath, agentDir };
  const run = async (phase, expectedGenerated, expectedModel) => {
    const before = readFileSync(sessionPath, "utf8"),
      started = performance.now();
    const result = await requestConversationArchive(request, abort.signal);
    const meta = JSON.parse(readFileSync(join(dirname(result.path), "meta.json"), "utf8"));
    assert.equal(result.generated, expectedGenerated, phase);
    assert.equal(result.reused, expectedGenerated ? 0 : 1, phase);
    assert.ok(meta.model?.startsWith(`${expectedModel}:`), `${phase}: correct generating model`);
    assert.equal(readFileSync(sessionPath, "utf8"), before, "Source conversation must remain untouched");
    assert.ok(meta.summary.trim());
    if (!expectedGenerated) assert.equal(result.execution.summaryTokens, 0);
    const record = {
      phase,
      generated: result.generated,
      reused: result.reused,
      elapsedMs: Math.round(performance.now() - started),
      tokens: result.execution.summaryTokens,
      model: meta.model,
      generatedAt: meta.generatedAt,
      summary: meta.summary,
    };
    report.phases.push(record);
    save();
    console.log(JSON.stringify({ ...record, summary: undefined }));
    return meta;
  };
  const original = await run("initial generation", 1, initial);
  configure(selected);
  const cached = await run("switch model; reuse cache", 0, initial);
  assert.equal(cached.summary, original.summary);
  assert.equal(cached.generatedAt, original.generatedAt);
  // The summary quotes at most 160 characters of the reply, Markdown-escaping the underscore,
  // so the marker leads the appended fact.
  entries.at(-1).message.content[0].text +=
    " Marker: NOT_IMPLEMENTED. Additional verified fact: the proposed fix was not implemented.";
  writeSource();
  const updated = await run("changed evidence; selected model", 1, selected);
  assert.match(updated.summary, /NOT\\?_IMPLEMENTED/);
  const final = await run("repeat; reuse selected-model cache", 0, selected);
  assert.equal(final.summary, updated.summary);
  assert.equal(final.generatedAt, updated.generatedAt);
  report.completedAt = new Date().toISOString();
  report.passed = true;
  save();
  console.log(JSON.stringify({ passed: true, report: reportPath }));
} catch (error) {
  report.passed = false;
  report.error = error instanceof Error ? error.message : String(error);
  save();
  console.error(JSON.stringify({ passed: false, report: reportPath, error: report.error }));
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  rmSync(home, { recursive: true, force: true });
}
