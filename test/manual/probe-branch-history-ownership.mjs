import assert from "node:assert/strict";
import { SessionManager, createEditToolDefinition } from "@earendil-works/pi-coding-agent";
import { GraphRuntime } from "../../out-test/src/core/graph/graph-runtime.js";
import { GraphFiles } from "../../out-test/src/core/graph/graph-files.js";
import { PiRuntime } from "../../out-test/src/core/agent/pi-runtime.js";
import { projectSession } from "../../out-test/src/shared/session.js";
const dir = process.cwd();
const branch = (id) => ({
  role: "assistant",
  content: [
    {
      type: "toolCall",
      id,
      name: "edit",
      arguments: { path: "example", edits: '[{"oldText":"before","newText":"after"}]' },
    },
  ],
  api: "anthropic-messages",
  provider: "test",
  model: "test",
  stopReason: "toolUse",
  timestamp: 2,
});
function probe(detached) {
  const root = SessionManager.inMemory(dir);
  root.appendMessage({ role: "user", content: "edit example", timestamp: 1 });
  const call = root.appendMessage(branch("call1"));
  const graph = new GraphRuntime(
    dir,
    null,
    () => {},
    async () => {},
  );
  const attach = (runtime, manager) => {
    runtime.runtime = { session: { sessionId: manager.getSessionId(), sessionManager: manager } };
  };
  attach(graph.main, root);
  const files = new GraphFiles("output/b2/reader.jsonl");
  graph.graph = files;
  const baseline = structuredClone(root.getEntries());
  const id = "fork";
  const m = SessionManager.inMemory(dir, undefined, structuredClone([root.getHeader(), ...baseline]));
  const pi = new PiRuntime(
    dir,
    null,
    () => {},
    async () => {},
  );
  attach(pi, m);
  files.records.set(id, {
    id,
    parentId: "main",
    forkEntryId: call,
    baseline,
    inherited: Object.fromEntries(baseline.map((e) => [e.id, e.id])),
    header: m.getHeader(),
    request: { requestId: "r", text: "next" },
    requestId: "r",
    runId: "run",
    status: "idle",
  });
  const worker = { pi, snapshot: pi.snapshot() };
  graph.workers.set(id, worker);
  // Simulate ONLY what a read from the owned store returns. The stock projection,
  // cache, branch integrity checks and graph status logic are unchanged.
  const live = pi.fullEntries.bind(pi);
  if (detached)
    pi.fullEntries = () => [...structuredClone(baseline), ...structuredClone(live().slice(baseline.length))];
  const run = () => graph.snapshot().graph.runs.find((r) => r.branchId === id);
  assert.equal(run().status, "idle");
  const args = m.getEntry(call).message.content[0].arguments;
  assert.equal(typeof args.edits, "string");
  createEditToolDefinition(dir).prepareArguments(args); // stock normalization; no tool execution
  assert(Array.isArray(args.edits));
  assert.equal(typeof baseline[1].message.content[0].arguments.edits, "string");
  m.appendMessage({ role: "user", content: "next", timestamp: 3 });
  worker.snapshot = pi.snapshot();
  // Projection and integrity intentionally use different readers for the same worker.
  const admitted = [...structuredClone(baseline), structuredClone(m.getLeafEntry())];
  assert.deepStrictEqual(worker.snapshot.entries, admitted);
  assert.deepStrictEqual(worker.snapshot.projection, projectSession(admitted, m.getLeafId()));
  const status = run();
  console.log(
    `${detached ? "owned prefix + actual append" : "current PiX / live manager"}: status=${status.status}, error=${JSON.stringify(status.error ?? null)}`,
  );
  return status;
}
assert.match(probe(false).error, /Branch baseline changed: fork/);
assert.equal(probe(true).status, "idle");
