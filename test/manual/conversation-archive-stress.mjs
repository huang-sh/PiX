// Multi-session soak probe, synthetic local HTTP model and real independent process.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { archiveHttpFixture } from "../../out-test/test/archive-http-fixture.js";
import { requestConversationArchive } from "../../out-test/src/core/archive/conversation-archive-client.js";
const folder = resolve(process.env.PIX_STRESS_OUTPUT ?? "artifacts/conversation-archive-performance/stress-latest");
mkdirSync(folder, { recursive: true });
const root = mkdtempSync(join(tmpdir(), "pix-summary-soak-")),
  agentDir = join(root, "agent");
const server = await archiveHttpFixture(() => "## Goal\nSynthetic evidence remains branch-local.");
server.install(agentDir);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const report = {
  startedAt: new Date().toISOString(),
  sessions: 8,
  keysPerSession: 100,
  updateRounds: Number(process.env.PIX_STRESS_ROUNDS ?? 20),
  rounds: [],
  memorySnapshots: [],
};
const save = () => writeFileSync(join(folder, "report.json"), JSON.stringify(report, null, 2));
async function memory(pid) {
  if (process.platform === "win32") return;
  const { stdout } = await promisify(execFile)("ps", ["-p", String(pid), "-o", "rss="]);
  return Number(stdout.trim()) / 1024;
}
const timestamp = "2026-11-14T00:00:00Z";
const sources = Array.from({ length: report.sessions }, (_, session) => {
  const entries = [{ type: "model_change", id: "model", parentId: null, timestamp, provider: "faux", modelId: "test" }];
  for (let i = 0; i < report.keysPerSession; i++)
    entries.push(
      {
        type: "message",
        id: `u${i}`,
        parentId: i ? "a0" : "model",
        timestamp,
        message: { role: "user", content: `Session ${session}, branch ${i}` },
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
          content: [{ type: "text", text: "No deployment." }],
          timestamp: 0,
        },
      },
    );
  const request = { projectPath: root, agentDir, sessionPath: join(root, `session-${session}.jsonl`) };
  const persist = () =>
    writeFileSync(
      request.sessionPath,
      [{ type: "session", version: 3, id: `stress-${session}`, cwd: root, timestamp }, ...entries]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
  persist();
  return { request, entries, persist };
});
async function measured(job) {
  let last = performance.now(),
    maxHostHeartbeatGapMs = 0,
    ticks = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxHostHeartbeatGapMs = Math.max(maxHostHeartbeatGapMs, now - last);
    last = now;
    ticks++;
  }, 2);
  const started = performance.now();
  try {
    const result = await job();
    const elapsedMs = performance.now() - started;
    await pause(5);
    return { result, elapsedMs, maxHostHeartbeatGapMs, ticks };
  } finally {
    clearInterval(timer);
  }
}
try {
  const warm = await requestConversationArchive(sources[0].request, new AbortController().signal),
    pid = warm.execution.processId;
  report.processId = pid;
  assert.notEqual(pid, process.pid);
  report.memorySnapshots.push({
    phase: "warm",
    childRssMiB: await memory(pid),
    hostRssMiB: process.memoryUsage().rss / 1048576,
  });
  const run = async (label) => {
    const before = server.inputs.length;
    const phase = await measured(() =>
      Promise.all(sources.map((s) => requestConversationArchive(s.request, new AbortController().signal))),
    );
    const generated = phase.result.reduce((sum, result) => sum + result.generated, 0);
    for (const result of phase.result) assert.equal(result.execution.processId, pid);
    report.rounds.push({
      label,
      elapsedMs: phase.elapsedMs,
      maxHostHeartbeatGapMs: phase.maxHostHeartbeatGapMs,
      ticks: phase.ticks,
      generated,
      calls: server.inputs.length - before,
    });
    const project = dirname(dirname(phase.result[0].path));
    const index = readFileSync(join(project, "index.md"), "utf8");
    for (let i = 0; i < sources.length; i++) assert.ok(index.includes(`Session ${i}, branch 0`));
    assert.deepEqual(
      readdirSync(project).filter((name) => name.startsWith(".pending-") || name.startsWith(".previous-")),
      [],
    );
    if (label !== "initial") {
      assert.equal(generated, 0);
      assert.equal(server.inputs.length, before);
    }
    save();
  };
  await run("initial");
  report.memorySnapshots.push({
    phase: "initial",
    childRssMiB: await memory(pid),
    hostRssMiB: process.memoryUsage().rss / 1048576,
  });
  for (let round = 0; round < report.updateRounds; round++) {
    for (const source of sources) {
      source.entries.push({
        type: "message",
        id: `tail-${round}`,
        parentId: round ? `tail-${round - 1}` : "a99",
        timestamp,
        message: { role: "user", content: `Ordinary continuation ${round}` },
      });
      source.persist();
    }
    await run(`tail-${round}`);
    if (round % 5 === 4)
      report.memorySnapshots.push({
        phase: `tail-${round}`,
        childRssMiB: await memory(pid),
        hostRssMiB: process.memoryUsage().rss / 1048576,
      });
  }
  report.summaryCalls = server.inputs.length;
  assert.equal(report.summaryCalls, report.sessions * (report.keysPerSession + 1));
  report.completedAt = new Date().toISOString();
  save();
  console.log(
    JSON.stringify({
      report: join(folder, "report.json"),
      maxHostHeartbeatGapMs: Math.max(...report.rounds.map((r) => r.maxHostHeartbeatGapMs)),
      memory: report.memorySnapshots,
      checks: `8 sessions × ${report.updateRounds} updates, no extra model calls, navigation retained, no staging leftovers`,
    }),
  );
} catch (error) {
  report.error = String(error);
  save();
  throw error;
} finally {
  await server.close();
  rmSync(root, { recursive: true, force: true });
}
