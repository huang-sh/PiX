// Local performance probe: real Pi SDK/graph/FS, synthetic messages, controlled model latency.
// Run after: npm run build:test. No network or real credentials are used.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, platform, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { GraphRuntime } from "../../out-test/src/core/graph/graph-runtime.js";
import { requestConversationArchive } from "../../out-test/src/core/archive/conversation-archive-client.js";
import { archiveHttpFixture } from "../../out-test/test/archive-http-fixture.js";

const output = resolve(process.env.PIX_PERF_OUTPUT ?? "artifacts/conversation-archive-performance/latest");
mkdirSync(output, { recursive: true });
const home = mkdtempSync(join(tmpdir(), "pix-summary-perf-"));
process.env.PIX_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, "agent");
const report = {
  startedAt: new Date().toISOString(),
  environment: { node: process.version, platform: platform(), release: release(), cpu: cpus()[0]?.model },
  method:
    "Real SDK, graph persistence and archive filesystem. Faux agent response delayed 20 ms; summary delayed 40 ms. Scale probe uses immediate deterministic HTTP summaries from an independent process; cache runs make no HTTP calls. Host runtime creation excluded; first nonempty service requests include SDK initialization. Heartbeat and event loop delay are measured in the host process; no GUI FPS measurement.",
  runtime: [],
  scale: [],
};
const save = () => writeFileSync(join(output, "report.json"), JSON.stringify(report, null, 2));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  const end = Date.now() + 120000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out");
    await pause(2);
  }
}
async function measured(job) {
  const lag = monitorEventLoopDelay({ resolution: 2 });
  lag.enable();
  let last = performance.now(),
    maxHeartbeatGapMs = 0;
  const heartbeat = setInterval(() => {
    const now = performance.now();
    maxHeartbeatGapMs = Math.max(maxHeartbeatGapMs, now - last);
    last = now;
  }, 2);
  await pause(15);
  lag.reset();
  maxHeartbeatGapMs = 0;
  last = performance.now();
  const cpu = process.cpuUsage(),
    started = performance.now(),
    beforeRss = process.memoryUsage().rss;
  try {
    const result = await job();
    const elapsedMs = performance.now() - started,
      used = process.cpuUsage(cpu);
    await pause(8); // Let the heartbeat observe the final synchronous block.
    return {
      result,
      elapsedMs,
      cpuMs: (used.user + used.system) / 1000,
      loopP99Ms: lag.percentile(99) / 1e6,
      loopMaxMs: lag.max / 1e6,
      maxHeartbeatGapMs,
      rssMiB: process.memoryUsage().rss / 1048576,
      rssDeltaMiB: (process.memoryUsage().rss - beforeRss) / 1048576,
    };
  } finally {
    clearInterval(heartbeat);
    lag.disable();
  }
}
function disk(root) {
  let files = 0,
    bytes = 0;
  for (const name of readdirSync(root, { recursive: true })) {
    const st = statSync(join(root, name));
    if (st.isFile()) {
      files++;
      bytes += st.size;
    }
  }
  return { files, bytes };
}
async function runtimeCase(enabled, repetition) {
  const cwd = join(home, `runtime-${repetition}-${enabled}`),
    agentDir = join(cwd, "agent");
  mkdirSync(agentDir, { recursive: true });
  const notices = [],
    phases = [];
  let active,
    summaries = 0,
    checks = 0;
  const runtime = new GraphRuntime(
    cwd,
    join(cwd, "sessions"),
    (e) => {
      if (e.type === "notice") notices.push(e.payload);
      if (active && e.type === "agent" && e.payload.type === "agent_settled")
        active.agentSettledMs = performance.now() - active.started;
    },
    async () => {},
  );
  runtime.main.agentDir = () => agentDir;
  runtime.setConversationArchiveEnabled(enabled);
  runtime.main.sessionServicesOptions = (pi) => ({
    cwd,
    agentDir: join(cwd, "host-agent"),
    settingsManager: pi.SettingsManager.inMemory({}),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true },
  });
  const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
  const factory = runtime.main.factory.bind(runtime.main);
  runtime.main.factory = (pi) => async (args) => {
    const result = await factory(pi)(args);
    result.services.modelRuntime.registerNativeProvider(faux.provider);
    result.session.setActiveToolsByName([]);
    return result;
  };
  const server = await archiveHttpFixture(async () => {
    summaries++;
    await pause(40);
    return "## Goal\nSynthetic branch facts, unchanged.";
  });
  server.install(agentDir);
  const generate = runtime.generateArchive.bind(runtime);
  runtime.generateArchive = async (...args) => {
    checks++;
    return generate(...args);
  };
  try {
    await runtime.create();
    await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
    await until(() => !runtime.archive?.work && !runtime.archive?.check);
    let root;
    for (let i = 0; i < 8; i++) {
      const beforeCalls = summaries,
        beforeChecks = checks;
      const measuredPhase = await measured(async () => {
        active = { started: performance.now() };
        faux.setResponses([
          async () => {
            await pause(20);
            return fauxAssistantMessage(`Confirmed synthetic fact ${i}`);
          },
        ]);
        const admitted = performance.now();
        await runtime.control({
          action: "promptAt",
          requestId: `turn-${i}`,
          nodeId: i ? root : null,
          text: `Synthetic turn ${i}`,
          forceFork: i > 1,
          provider: "faux",
          modelId: "test",
        });
        const admissionMs = performance.now() - admitted;
        await until(() => !runtime.busy);
        const agentDoneMs = performance.now() - active.started;
        await until(() => !runtime.archive?.work && !runtime.archive?.check && !runtime.archive?.dirty);
        root ??= runtime.snapshot().projection.nodes[0].id;
        return { admissionMs, agentDoneMs, agentSettledMs: active.agentSettledMs };
      });
      phases.push({
        turn: i,
        ...measuredPhase,
        summaryCalls: summaries - beforeCalls,
        archiveChecks: checks - beforeChecks,
      });
      active = undefined;
    }
    assert.equal(summaries, enabled ? 16 : 0);
    assert.deepEqual(notices, []);
    return { enabled, repetition, phases, summaryCalls: summaries, archiveChecks: checks };
  } finally {
    await runtime.close();
    await server.close();
  }
}
function dataFor(shape, count) {
  const entries = [],
    timestamp = "2026-11-14T00:00:00Z";
  for (let i = 0; i < count; i++) {
    const parentId = !i ? null : shape === "wide" ? "a0" : `a${i - 1}`;
    entries.push(
      {
        type: "message",
        id: `u${i}`,
        parentId,
        timestamp,
        message: { role: "user", content: `Synthetic task ${i}. Preserve public API; do not deploy.` },
      },
      {
        type: "message",
        id: `a${i}`,
        parentId: `u${i}`,
        timestamp,
        message: {
          role: "assistant",
          provider: "faux",
          model: "test",
          content: [{ type: "text", text: `Task ${i} has not been implemented or tested.` }],
          timestamp: 0,
        },
      },
    );
  }
  return { header: { type: "session", version: 3, id: `${shape}-${count}`, cwd: home, timestamp }, entries };
}
const scaleServer = await archiveHttpFixture(
  () => "## Goal\nPreserve public API. Do not deploy.\n## Progress\nNo implementation or tests yet.",
);
const scaleAgentDir = join(home, "scale-agent");
scaleServer.install(scaleAgentDir);
async function scaleCase(shape, count) {
  const data = dataFor(shape, count),
    root = join(home, `scale-${shape}-${count}`);
  mkdirSync(root, { recursive: true });
  data.entries.unshift({
    type: "model_change",
    id: "model",
    parentId: null,
    timestamp: "2026-11-14T00:00:00Z",
    provider: "faux",
    modelId: "test",
  });
  data.entries[1].parentId = "model";
  const options = { projectPath: root, sessionPath: join(root, "source.jsonl"), agentDir: scaleAgentDir };
  const phases = [];
  for (const kind of ["initial", "unchanged-cache", "ordinary-tail"]) {
    if (kind === "ordinary-tail") {
      const id = count;
      data.entries.push(
        {
          type: "message",
          id: `u${id}`,
          parentId: `a${count - 1}`,
          timestamp: "2026-11-14T00:00:01Z",
          message: { role: "user", content: "Ordinary continuation, no new fork." },
        },
        {
          type: "message",
          id: `a${id}`,
          parentId: `u${id}`,
          timestamp: "2026-11-14T00:00:01Z",
          message: {
            role: "assistant",
            provider: "faux",
            model: "test",
            content: [{ type: "text", text: "Acknowledged." }],
            timestamp: 1,
          },
        },
      );
    }
    writeFileSync(
      options.sessionPath,
      [data.header, ...data.entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
    const before = scaleServer.inputs.length;
    const measurement = await measured(() => requestConversationArchive(options, new AbortController().signal));
    const calls = scaleServer.inputs.length;
    assert.notEqual(measurement.result.execution.processId, process.pid);
    phases.push({ kind, ...measurement, summaryCalls: calls - before, disk: disk(join(root, ".pix", "memory")) });
    if (kind === "unchanged-cache") assert.equal(calls, before);
    if (kind === "ordinary-tail") assert.equal(calls - before, 2, "one tail summary and one overview");
    const meta = JSON.parse(readFileSync(join(dirname(measurement.result.path), "meta.json"), "utf8"));
    assert.equal(meta.nodeCount, count + (kind === "ordinary-tail" ? 1 : 0));
    console.log(
      JSON.stringify({
        shape,
        count,
        kind,
        elapsedMs: measurement.elapsedMs,
        heartbeatGapMs: measurement.maxHeartbeatGapMs,
        summaryCalls: calls - before,
      }),
    );
  }
  return { shape, count, phases };
}
try {
  // Warm dynamic imports and filesystem paths before paired measurements.
  await scaleCase("linear", 2);
  for (let repetition = 0; repetition < 3; repetition++) {
    for (const enabled of repetition % 2 ? [true, false] : [false, true]) {
      const result = await runtimeCase(enabled, repetition);
      report.runtime.push(result);
      save();
      console.log(JSON.stringify({ runtime: enabled, repetition, summaryCalls: result.summaryCalls }));
    }
  }
  for (const [shape, count] of [
    ["linear", 100],
    ["linear", 1000],
    ["wide", 50],
    ["wide", 200],
  ]) {
    report.scale.push(await scaleCase(shape, count));
    save();
  }
  report.completedAt = new Date().toISOString();
  save();
} catch (error) {
  report.error = String(error);
  save();
  throw error;
} finally {
  await scaleServer.close();
  rmSync(home, { recursive: true, force: true });
}
