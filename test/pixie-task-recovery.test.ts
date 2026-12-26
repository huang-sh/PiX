import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PixieTasks, taskOutput, taskResult, type PixieTaskHost } from "../src/core/pixie/pixie-tasks.js";
import { PromptAdmissionRejected, type GraphRequestStatus } from "../src/shared/request-status.js";
import { projectSession } from "../src/shared/session.js";
import type { SessionSnapshot } from "../src/shared/types.js";

const source = { id: "source-turn", text: "Verify the change", sessionId: "pixie-conversation" };
const command = {
  action: "delegate" as const,
  canvasId: "session",
  nodeId: null,
  text: "Verify the change",
  acceptance: "The test passes",
};

function fixture(t: TestContext, admittedNode?: string) {
  const path = mkdtempSync(join(tmpdir(), "pixie-task-recovery-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const file = join(path, "delegations.json");
  const target = { project: { name: "example", path }, session: join(path, "execution.jsonl") };
  const snapshot = (requestId?: string): SessionSnapshot => ({
    session: {
      id: "session",
      path: target.session,
      cwd: path,
      created: "",
      modified: "",
      messageCount: 0,
      firstMessage: "",
    },
    entries: [],
    projection: projectSession([], null),
    runtime: { available: true } as SessionSnapshot["runtime"],
    graph: {
      id: target.session,
      revision: 1,
      runs: requestId ? [{ requestId, branchId: "main", runId: "run", nodeId: null, status: "running" }] : [],
    },
  });
  let live: SessionSnapshot | undefined = snapshot();
  let status: GraphRequestStatus | null | undefined;
  let failure: Error | undefined;
  let submissions = 0;
  const host: PixieTaskHost = {
    available: () => true,
    canvases: async () => [snapshot().session],
    snapshot: async () => live,
    requestStatus: () =>
      status === null
        ? undefined
        : async (requestId) => {
            if (failure) throw failure;
            if (status) assert.equal(requestId, status.requestId);
            return status ?? undefined;
          },
    control: async (_target, input) => {
      assert.equal(input.action, "promptAt");
      submissions++;
      const next = snapshot(input.requestId);
      const run = next.graph!.runs[0]!;
      if (admittedNode) run.nodeId = run.requestNodeId = admittedNode;
      return next;
    },
    read: async (_target, leafId) => ({ text: leafId }),
  };
  const open = () => {
    const journal = new PixieTasks(file);
    journal.addHost(host);
    return journal;
  };
  return {
    target,
    host,
    snapshot,
    open,
    get submissions() {
      return submissions;
    },
    set live(value: SessionSnapshot | undefined) {
      live = value;
    },
    set status(value: GraphRequestStatus | null | undefined) {
      status = value;
    },
    set failure(value: Error | undefined) {
      failure = value;
    },
  };
}

test("a restarted delegation reconciles and reads its durable transcript without opening the session", async (t) => {
  const f = fixture(t);
  const { task } = await f.open().delegate(command, source, f.target);
  f.live = undefined;
  f.status = {
    requestId: task.requestId,
    status: "settled",
    branchId: "main",
    runId: "run",
    nodeId: "turn:delegated",
    leafId: "durable-answer",
  };

  const restarted = f.open();
  const laterTurn = f.snapshot(task.requestId);
  laterTurn.graph!.runs[0]!.status = "idle";
  laterTurn.graph!.runs[0]!.nodeId = "turn:later-input";
  laterTurn.projection = projectSession(
    [
      {
        type: "message",
        id: "later-input",
        parentId: null,
        timestamp: "2026-11-25",
        message: { role: "user", content: "Later follow-up" },
      },
    ],
    "later-input",
  );
  restarted.observe(f.target.project, laterTurn);
  assert.equal(
    restarted.get(task.requestId).state,
    "running",
    "the live branch tip is not evidence of the original outcome",
  );
  assert.equal(restarted.pending(), undefined);
  await restarted.reconcile();
  const restored = restarted.get(task.requestId);
  assert.equal(restored.state, "settled");
  assert.equal(restored.nodeId, "turn:delegated");
  assert.equal(restored.leafId, "durable-answer");
  assert.equal(restarted.pending()?.requestId, task.requestId);
  assert.deepEqual((await f.open().read(task.requestId)).output, { text: "durable-answer" });
  await assert.rejects(
    restarted.control({ action: "stop", canvasId: "session", nodeId: restored.nodeId! }, source),
    /run has ended/,
  );
  assert.equal(f.submissions, 1);
});

test("an interruption keeps the original request node address but clears the live result leaf", async (t) => {
  const f = fixture(t);
  const journal = f.open();
  const { task } = await journal.delegate(command, source, f.target);
  const live = f.snapshot(task.requestId);
  live.graph!.runs[0]!.nodeId = "turn:live-input";
  live.graph!.runs[0]!.requestNodeId = "turn:live-input";
  live.graph!.runs[0]!.requestLeafId = "live-input";
  live.projection = projectSession(
    [
      {
        type: "message",
        id: "live-input",
        parentId: null,
        timestamp: "2026-11-25",
        message: { role: "user", content: "Live tip" },
      },
    ],
    "live-input",
  );
  journal.observe(f.target.project, live);
  assert.equal(journal.get(task.requestId).leafId, "live-input");

  f.live = undefined;
  f.status = { requestId: task.requestId, status: "interrupted", resultKnown: true, error: "Execution stopped" };
  const { task: recovered, output } = await journal.read(task.requestId);
  assert.equal(recovered.state, "interrupted");
  assert.equal(recovered.error, "Execution stopped");
  assert.equal(recovered.nodeId, "turn:live-input");
  assert.equal(recovered.leafId, undefined);
  assert.equal(output, null);
});

test("a legacy terminal receipt keeps the task's persisted node and report when it cannot reconstruct them", async (t) => {
  const f = fixture(t);
  f.status = null;
  const journal = f.open();
  const { task } = await journal.delegate(command, source, f.target);
  const live = f.snapshot(task.requestId);
  live.graph!.runs[0]!.nodeId = "turn:legacy-input";
  live.projection = projectSession(
    [
      {
        type: "message",
        id: "legacy-input",
        parentId: null,
        timestamp: "2026-11-25",
        message: { role: "user", content: "Legacy input" },
      },
    ],
    "legacy-input",
  );
  journal.observe(f.target.project, live);
  f.live = undefined;
  f.status = { requestId: task.requestId, status: "settled" };

  const { task: restored, output } = await f.open().read(task.requestId);
  assert.equal(restored.nodeId, "turn:legacy-input");
  assert.equal(restored.leafId, "legacy-input");
  assert.deepEqual(output, { text: "legacy-input" });
});

test("a running task uses request evidence instead of the branch's later tip", async (t) => {
  const f = fixture(t);
  const journal = f.open();
  const { task } = await journal.delegate(command, source, f.target);
  const live = f.snapshot(task.requestId);
  live.graph!.runs[0]!.nodeId = "turn:later-input";
  live.projection = projectSession(
    [
      {
        type: "message",
        id: "later-input",
        parentId: null,
        timestamp: "2026-11-25",
        message: { role: "user", content: "Later input" },
      },
    ],
    "later-input",
  );
  f.live = live;
  f.status = { requestId: task.requestId, status: "running" };
  journal.observe(f.target.project, live);
  assert.equal((await journal.read(task.requestId)).output, null);
  assert.equal(journal.rows(source.sessionId)[0]?.destination?.nodeId, undefined);

  live.graph!.runs[0]!.requestNodeId = "turn:delegated";
  live.graph!.runs[0]!.requestLeafId = "request-only-answer";
  journal.observe(f.target.project, live);
  assert.deepEqual((await journal.read(task.requestId)).output, { text: "request-only-answer" });
  assert.equal(journal.rows(source.sessionId)[0]?.destination?.nodeId, "turn:delegated");
});

test("missing execution nodes cannot enqueue or revive notifications from a legacy journal", async (t) => {
  const f = fixture(t);
  const journal = f.open();
  const { task } = await journal.delegate(command, source, f.target);
  f.status = { requestId: task.requestId, status: "interrupted", resultKnown: true, error: "Model not found" };
  await journal.reconcile();
  const failed = journal.get(task.requestId);
  assert.equal(failed.nodeId, undefined);
  assert.equal(failed.notification, undefined);
  assert.throws(() => taskResult(failed, null), /confirmed execution node/);
  journal.delivery(task.requestId, task.revision, "delivered");
  assert.deepEqual(journal.get(task.requestId), failed);
  assert.equal(journal.pending(), undefined);
  const file = join(f.target.project.path, "delegations.json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  for (const notification of ["pending", "delivering", "delivered"]) {
    saved.tasks[0].notification = notification;
    writeFileSync(file, JSON.stringify(saved));
    const next = f.open();
    assert.equal(next.pending(), undefined);
    assert.equal(next.get(task.requestId).notification, undefined);
    assert.equal(next.get(task.requestId).error, failed.error);
  }
});

test("a definite admission rejection persists the error and allows an identical retry", async (t) => {
  const f = fixture(t);
  const journal = f.open();
  const submit = f.host.control;
  f.host.control = async () => {
    throw new PromptAdmissionRejected("Wait for the Git branch switch to finish");
  };
  f.failure = new Error("Status lookup failed");
  const { task } = await journal.delegate(command, source, f.target);
  assert.equal(task.state, "cancelled");
  assert.equal(task.error, "Wait for the Git branch switch to finish");
  const restored = f.open().get(task.requestId);
  assert.equal(restored.state, task.state);
  assert.equal(restored.error, task.error);
  assert.equal(restored.notification, undefined);
  assert.equal(journal.pending(), undefined);

  f.host.control = submit;
  const retry = await journal.delegate(command, source, f.target);
  assert.equal(retry.duplicate, undefined);
  assert.equal(retry.task.state, "running");
  assert.notEqual(retry.task.requestId, task.requestId);
});

test("a rejected receipt resolves ambiguous admission without retrying automatically", async (t) => {
  const f = fixture(t);
  const journal = f.open();
  f.host.control = async () => {
    throw new Error("Connection lost during admission");
  };
  const { task } = await journal.delegate(command, source, f.target);
  assert.equal(task.state, "submitting");
  f.status = { requestId: task.requestId, status: "rejected", error: "The canvas already has a root" };
  await journal.reconcile();
  assert.equal(journal.get(task.requestId).state, "cancelled");
  assert.equal(journal.get(task.requestId).error, "The canvas already has a root");
  assert.equal(journal.pending(), undefined);
});

test("a successful stop returns the authoritative terminal result promptly", async (t) => {
  const f = fixture(t, "turn:delegated");
  const journal = f.open();
  const { task } = await journal.delegate(command, source, f.target);
  f.live = f.snapshot(task.requestId);
  f.host.control = async (_target, input) => {
    assert.equal(input.action, "branchAbort");
    f.status = { requestId: task.requestId, status: "interrupted", resultKnown: true, error: "Execution stopped" };
    const terminal = f.snapshot(task.requestId);
    terminal.graph!.runs[0]!.status = "interrupted";
    return terminal;
  };
  const stopped = await journal.control({ action: "stop", canvasId: "session", nodeId: task.nodeId! }, source);
  assert.equal(stopped.task.state, "interrupted");
  assert.equal(stopped.task.error, "Execution stopped");
});

test("offline, missing and unknown execution status keep work pending without replay or follow-up", async (t) => {
  const f = fixture(t);
  const journal = f.open();
  f.host.control = async () => {
    throw new Error("Transport failed after submission");
  };
  const { task } = await journal.delegate(command, source, f.target);
  assert.equal(task.state, "submitting");

  f.live = undefined;
  f.failure = new Error("Offline");
  await journal.reconcile();
  f.failure = undefined;
  await journal.reconcile();
  f.status = { requestId: task.requestId, status: "unknown" };
  await journal.reconcile();
  assert.deepEqual(journal.get(task.requestId), task);
  assert.equal(journal.pending(), undefined);
  assert.equal((await journal.delegate(command, source, f.target)).duplicate, true);

  f.status = { requestId: task.requestId, status: "cancelled" };
  await journal.reconcile();
  assert.equal(journal.get(task.requestId).state, "cancelled");
  assert.equal(journal.pending(), undefined);
});

test("an ended run refuses controls without mutating the journal", async (t) => {
  const f = fixture(t, "turn:delegated");
  const journal = f.open();
  const { task } = await journal.delegate(command, source, f.target);
  const ended = f.snapshot(task.requestId);
  ended.graph!.runs[0]!.status = "idle";
  f.live = ended;
  f.status = { requestId: task.requestId, status: "settled" };
  await assert.rejects(
    journal.control({ action: "stop", canvasId: command.canvasId, nodeId: task.nodeId! }, source),
    /run has ended/,
  );
  assert.deepEqual(journal.get(task.requestId), task);
  assert.equal(f.submissions, 1);
  await journal.reconcile();
  assert.equal(journal.get(task.requestId).state, "settled");
});

test("legacy status falls back to snapshots, while a reused run ID cannot receive task controls", async (t) => {
  const f = fixture(t, "turn:delegated");
  f.status = null;
  const journal = f.open();
  const { task } = await journal.delegate(command, source, f.target);
  f.live = f.snapshot("another-request");

  await assert.rejects(
    journal.control({ action: "stop", canvasId: "session", nodeId: task.nodeId! }, source),
    /run has ended/,
  );
  await journal.reconcile();
  assert.equal(journal.get(task.requestId).state, "uncertain");
  assert.equal(f.submissions, 1);
});

test("an exact terminal event settles a legacy-host task before a later request replaces its run", async (t) => {
  const f = fixture(t);
  f.status = null;
  const journal = f.open();
  const { task } = await journal.delegate(command, source, f.target);
  const live = f.snapshot(task.requestId);
  live.graph!.runs[0]!.nodeId = "turn:original";
  const entries = [
    {
      type: "message",
      id: "original",
      parentId: null,
      timestamp: "2026-11-25",
      message: { role: "user", content: "Original input" },
    },
    {
      type: "message",
      id: "original-answer",
      parentId: "original",
      timestamp: "2026-11-25",
      message: { role: "assistant", content: "Original answer" },
    },
  ];
  live.projection = projectSession(entries, "original-answer");
  journal.observe(f.target.project, live);
  const terminal = structuredClone(live);
  terminal.graph!.runs[0]!.nodeId = "turn:queued";
  const later = {
    type: "message",
    id: "queued",
    parentId: "original-answer",
    timestamp: "2026-11-25",
    message: { role: "user", content: "Queued input" },
  };
  terminal.projection = projectSession([...entries, later], later.id);
  f.live = terminal;
  assert.deepEqual((await journal.read(task.requestId)).output, { text: "original-answer" });
  terminal.graph!.runs[0]!.status = "idle";
  journal.observe(f.target.project, terminal);
  assert.equal(journal.get(task.requestId).state, "settled");
  assert.equal(journal.get(task.requestId).nodeId, "turn:original");
  assert.equal(journal.get(task.requestId).leafId, "original-answer");

  f.live = f.snapshot("another-request");
  await journal.reconcile();
  assert.equal(journal.get(task.requestId).state, "settled");
});

test("an interrupted task report excludes answers from earlier turns", async (t) => {
  const f = fixture(t);
  const journal = f.open();
  const { task } = await journal.delegate(command, source, f.target);
  f.status = { requestId: task.requestId, status: "interrupted", nodeId: "turn:delegated", leafId: "delegated" };
  await journal.reconcile();
  const settled = journal.get(task.requestId);
  const report = taskResult(
    settled,
    taskOutput(
      "delegated",
      { replyFor: settled.nodeId },
      {
        hasEarlier: false,
        entries: [
          {
            type: "message",
            id: "previous",
            parentId: null,
            timestamp: "",
            message: { role: "user", content: "Previous request" },
          },
          {
            type: "message",
            id: "reply",
            parentId: "previous",
            timestamp: "",
            message: { role: "assistant", content: "Previous answer" },
          },
          {
            type: "message",
            id: "delegated",
            parentId: "reply",
            timestamp: "",
            message: { role: "user", content: "Interrupted request" },
          },
        ],
      },
    ),
  );
  assert.equal(report.report, "");
});
