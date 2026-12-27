import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  PixieTasks,
  taskOutput,
  taskResult,
  taskSummary,
  taskDetails,
  type PixieTask,
  type PixieTaskHost,
  type PixieTaskSource,
} from "../src/core/pixie/pixie-tasks.js";
import { setDebugLogEnabled } from "../src/core/debug-log.js";
import { GraphFiles } from "../src/core/graph/graph-files.js";
import { PixieRuntime } from "../src/core/pixie/pixie-runtime.js";
import {
  canonicalPath,
  pixAgentDir,
  pixieSessionDirs,
  pixieReviewSessionDirs,
  pixieWorkspace,
} from "../src/core/paths.js";
import { canvasCommand } from "../src/shared/pixie-tools.js";
import { projectId, type DesktopEvent, type SessionSnapshot } from "../src/shared/types.js";
import { parseSessionJsonl, projectSession } from "../src/shared/session.js";

const project = { name: "source", path: "/source" };
const target = { project, session: "/sessions/source.jsonl" };
const source: PixieTaskSource = {
  id: "user-request-1",
  text: "Fix login and preserve old clients",
  sessionId: "pixie-chat-1",
};
const command = {
  action: "delegate" as const,
  canvasId: "session-1",
  nodeId: "turn:user",
  text: "Fix login and run the compatibility tests",
  purpose: "Restore login while preserving old clients",
  acceptance: "Login and compatibility tests pass",
};
function continuation(nodeId: string, text = command.text) {
  return { ...command, nodeId, text };
}
function snapshot(requestId = "", status: "running" | "idle" | "interrupted" = "running", runId = "run-1") {
  const execution = requestId ? "execution-" + requestId : "user";
  const entries = [
    {
      type: "message",
      id: "user",
      parentId: null,
      timestamp: "2026-11-05",
      message: { role: "user", content: command.text },
    },
    ...(requestId
      ? [
          {
            type: "message",
            id: execution,
            parentId: "user",
            timestamp: "2026-11-05",
            message: { role: "user", content: command.text },
          },
        ]
      : []),
    {
      type: "message",
      id: "answer",
      parentId: execution,
      timestamp: "2026-11-05",
      message: { role: "assistant", content: "Compatibility test failed; work is incomplete." },
    },
  ];
  return {
    session: { id: "session-1", path: target.session },
    entries,
    projection: projectSession(entries, "answer"),
    runtime: { available: true },
    graph: {
      id: target.session,
      revision: 1,
      runs: requestId ? [{ requestId, runId, branchId: "main", nodeId: "turn:" + execution, status }] : [],
    },
  } as unknown as SessionSnapshot;
}
function saveSourceConversation() {
  const dir = join(pixieWorkspace(), "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "source.jsonl"),
    [
      { type: "session", version: 3, id: source.sessionId, cwd: pixieWorkspace(), timestamp: new Date().toISOString() },
      { type: "custom", id: "owner", parentId: null, customType: "pixie.owner", data: {} },
      {
        type: "message",
        id: "request",
        parentId: "owner",
        message: { role: "user", content: source.text, timestamp: 1 },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
}

function setup(t: TestContext, beforeCleanup?: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "pixie-tasks-"));
  t.after(async () => {
    try {
      await beforeCleanup?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const file = join(dir, "delegations.json");
  const journal = new PixieTasks(file);
  let current = snapshot();
  const calls: unknown[] = [];
  const host: PixieTaskHost = {
    available: (value) => value.path === project.path,
    canvases: async () => [current.session],
    snapshot: async () => current,
    control: async (_target, input) => {
      calls.push(input);
      if (input.action === "promptAt") {
        assert.equal(JSON.parse(readFileSync(file, "utf8")).tasks.at(-1).state, "submitting");
        current = snapshot(input.requestId);
      }
      return current;
    },
    read: async () => ({ text: "Compatibility test failed; work is incomplete." }),
  };
  journal.addHost(host);
  return {
    journal,
    file,
    host,
    calls,
    get current() {
      return current;
    },
    set current(value: SessionSnapshot) {
      current = value;
    },
  };
}

function followUpState(tasks: PixieTask[], path: string) {
  return {
    tasks,
    path,
    barrier: Promise.resolve(),
    releaseBarrier: () => {},
    created: false,
    adopted: false,
  };
}

function recordDelivery(events: string[]) {
  appendFileSync(
    join(pixieWorkspace(), "sessions", "source.jsonl"),
    JSON.stringify({
      type: "custom",
      id: randomUUID(),
      customType: "pixie.task-delivered",
      data: { events },
    }) + "\n",
  );
}

test("delegation labels reach the graph request, survive journal reload, and distinguish retries", async (t) => {
  const f = setup(t);
  const labeled = { ...command, label: "architect · Foundational Thinking" };
  const { task } = await f.journal.delegate(labeled, source, target);
  assert.equal((f.calls[0] as { label: string }).label, labeled.label);
  assert.equal(taskSummary(task).label, labeled.label);
  assert.equal((await f.journal.delegate(labeled, source, target)).duplicate, true);
  assert.equal(f.calls.length, 1);
  assert.equal(new PixieTasks(f.file).get(task.requestId).label, labeled.label);
  const changed = await f.journal.delegate({ ...command, label: "Custom review" }, source, target);
  assert.notEqual(changed.task.requestId, task.requestId);
  assert.equal(f.calls.length, 2);
});

test("delegation prepares a writable target while status reconciliation remains read-only", async (t) => {
  const f = setup(t);
  let opens = 0;
  f.host.snapshot = async () => undefined;
  f.host.prepare = async () => {
    opens++;
    return f.current;
  };
  const { task } = await f.journal.delegate(command, source, target);
  assert.equal(task.state, "running");
  assert.equal(opens, 1);
  await f.journal.reconcile();
  assert.equal(opens, 1, "polling must not reopen or lock a cold target");
  const retried = await f.journal.delegate(command, source, target);
  assert.equal(retried.task.requestId, task.requestId);
  assert.equal(opens, 1, "a duplicate must not reopen or submit its target");
});

test("root delegation requires an empty session and retries preserve admission identity", async (t) => {
  const f = setup(t);
  const root = { ...command, nodeId: null };
  await assert.rejects(f.journal.delegate(root, source, target), /already has a root/);
  assert.equal(f.journal.list().length, 0);
  assert.equal(f.calls.length, 0);
  f.current = { ...f.current, entries: [], projection: projectSession([], null) };
  const { task } = await f.journal.delegate(root, source, target);
  assert.equal(task.state, "running");
  assert.equal((f.calls[0] as { requireEmptySession: boolean }).requireEmptySession, true);
  assert.equal((await f.journal.delegate(root, source, target)).duplicate, true);
  await assert.rejects(f.journal.delegate({ ...root, text: "Another root" }, source, target), /already has a root/);
  assert.equal(f.calls.length, 1);
});

test("Pixie conversation attention follows same-branch recovery and a fresh failure, not delivery or edits", async (t) => {
  const f = setup(t);
  const finish = async (text: string, error?: string) => {
    const { task } = await f.journal.delegate({ ...command, text }, source, target);
    const result = snapshot(task.requestId, "idle");
    result.graph!.runs[0]!.error = error;
    f.journal.observe(project, result);
    return task;
  };
  const attention = () => f.journal.counts().get(source.sessionId)!.attention;
  const failed = await finish("first", "failed");
  assert.equal(attention(), 1);
  const retry = await finish("retry");
  assert.equal(attention(), 0, "success clears the Pixie row, not the failed task");
  f.journal.delivery(failed.requestId, failed.revision, "delivered");
  assert.equal(attention(), 0);
  assert.equal(f.journal.get(failed.requestId).error, "failed");
  await finish("again", "new failure");
  f.journal.update({
    action: "updateTask",
    canvasId: command.canvasId,
    nodeId: retry.nodeId!,
    purpose: "Edited after failure",
  });
  assert.deepEqual(new PixieTasks(f.file).counts().get(source.sessionId), { total: 3, running: 0, attention: 1 });
});

test("Pixie conversation attention uses parallel branch completion order, not admission or polling order", async (t) => {
  const f = setup(t);
  const start = async (text: string) => (await f.journal.delegate({ ...command, text }, source, target)).task;
  const slow = await start("slow");
  const fast = await start("fast");
  const graph = new GraphFiles(canonicalPath(f.file) + ".jsonl");
  mkdirSync(graph.dir);
  f.host.requestStatus = () => async (id) => graph.requestStatus(id);
  const finish = (task: PixieTask, branchId: string, error?: string) =>
    graph.finishRequest({ requestId: task.requestId, branchId, state: "prepared" }, "settled", [], error);
  finish(fast, "fork", "failed first");
  finish(slow, "main");
  const restarted = new PixieTasks(f.file);
  restarted.addHost(f.host);
  await restarted.reconcile();
  assert.deepEqual(restarted.counts().get(source.sessionId), { total: 2, running: 0, attention: 0 });
  assert.equal(restarted.get(fast.requestId).error, "failed first");
  const { task } = await restarted.delegate({ ...command, text: "next" }, source, target);
  const { task: sibling } = await restarted.delegate({ ...command, text: "sibling" }, source, target);
  assert.equal(restarted.counts().get(source.sessionId)?.running, 2);
  finish(sibling, "main");
  finish(task, "fork", "failed again");
  await restarted.reconcile();
  assert.equal(new PixieTasks(f.file).counts().get(source.sessionId)?.attention, 1);
});

test("Pixie conversation attention restores old journals without treating later bookkeeping as a run", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const earlier = new Date(Date.now() - 10000).toISOString();
  const later = new Date(Date.now() - 5000).toISOString();
  const base = { ...task, state: "settled", notification: "delivered" };
  const failed = {
    ...base,
    requestId: "failed",
    nodeId: "turn:failed",
    error: "failed",
    createdAt: earlier,
    updatedAt: task.updatedAt,
  };
  const success = { ...base, requestId: "success", nodeId: "turn:success", createdAt: later, updatedAt: later };
  const other = { ...failed, requestId: "other", nodeId: "turn:other", source: { ...source, sessionId: "other" } };
  writeFileSync(f.file, JSON.stringify({ version: 1, receipts: [], tasks: [success, other, failed] }));
  const restored = new PixieTasks(f.file);
  assert.equal(restored.counts().get(source.sessionId)?.attention, 0);
  assert.equal(restored.counts().get("other")?.attention, 1);
  restored.update({ action: "updateTask", canvasId: command.canvasId, nodeId: failed.nodeId!, purpose: "updated" });
  assert.equal(new PixieTasks(f.file).counts().get(source.sessionId)?.attention, 0);
});

test("Pixie conversation attention requires a provably later success to clear a legacy failure", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const success = { ...task, state: "settled" };
  const tied = { ...success, requestId: "tied", nodeId: "turn:tied", error: "failure at the same time" };
  const undated = { ...tied, requestId: "undated", nodeId: "turn:undated", createdAt: "invalid" };
  writeFileSync(f.file, JSON.stringify({ version: 1, receipts: [], tasks: [success, tied, undated] }));
  assert.equal(new PixieTasks(f.file).counts().get(source.sessionId)?.attention, 2);
});

for (const failedFirst of [true, false]) {
  const outcome = failedFirst ? "failure" : "success";
  test(`Pixie conversation attention: replaying an old ${outcome} receipt cannot override a later result`, async (t) => {
    const f = setup(t);
    const { task: slow } = await f.journal.delegate(command, source, target);
    const { task: fast } = await f.journal.delegate({ ...command, text: "parallel" }, source, target);
    const graph = new GraphFiles(canonicalPath(f.file) + ".jsonl");
    mkdirSync(graph.dir);
    graph.saveRequest({
      requestId: fast.requestId,
      state: "settled",
      branchId: "fork",
      result: failedFirst ? { error: "old failure" } : {},
    });
    graph.finishRequest(
      { requestId: slow.requestId, state: "prepared", branchId: "main" },
      "settled",
      [],
      failedFirst ? undefined : "new failure",
    );
    f.host.requestStatus = () => async (id) => graph.requestStatus(id);
    await f.journal.read(slow.requestId);
    const restarted = new PixieTasks(f.file);
    restarted.addHost(f.host);
    const expected = failedFirst ? 0 : 1;
    assert.deepEqual(restarted.counts().get(source.sessionId), { total: 2, running: 1, attention: expected });
    await restarted.reconcile();
    assert.equal(restarted.counts().get(source.sessionId)?.attention, expected, "replay time is not completion time");
    assert.equal(new PixieTasks(f.file).counts().get(source.sessionId)?.attention, expected);
  });
}

test("Pixie conversation attention distinguishes live legacy completions from cold snapshots", async (t) => {
  const f = setup(t);
  const start = async (text: string) => (await f.journal.delegate({ ...command, text }, source, target)).task;
  const slow = await start("slow");
  const fast = await start("fast");
  const delayed = await start("delayed");
  f.journal.observe(project, snapshot(fast.requestId, "interrupted"));
  f.journal.observe(project, snapshot(slow.requestId, "idle"));
  assert.equal(f.journal.counts().get(source.sessionId)?.attention, 0);
  const restarted = new PixieTasks(f.file);
  restarted.addHost(f.host);
  restarted.observe(project, snapshot(delayed.requestId, "interrupted"));
  assert.equal(restarted.get(delayed.requestId).state, "interrupted");
  assert.equal(restarted.counts().get(source.sessionId)?.attention, 0);
});

test("Pixie conversation attention stays cleared after an edited failure outlives its successful retry", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const failed = {
    ...task,
    state: "settled",
    notification: "delivered",
    error: "old failure",
    createdAt: ago(32),
    updatedAt: ago(32),
  };
  const retry = {
    ...failed,
    requestId: "retry",
    nodeId: "turn:retry",
    parentNodeId: failed.nodeId,
    error: undefined,
    createdAt: ago(31),
    updatedAt: ago(31),
  };
  const other = {
    ...failed,
    requestId: "other",
    nodeId: "turn:other",
    source: { ...source, sessionId: "other" },
    updatedAt: ago(1),
  };
  writeFileSync(f.file, JSON.stringify({ version: 1, receipts: [], tasks: [failed, retry, other] }));
  const clock = t.mock.method(Date, "now", () => Date.parse(retry.createdAt));
  const journal = new PixieTasks(f.file);
  clock.mock.restore();
  const edit = journal.update({
    action: "updateTask",
    canvasId: command.canvasId,
    nodeId: failed.nodeId!,
    purpose: "edited after retry",
  });
  journal.delivery(failed.requestId, edit.revision, "delivered");
  assert.equal(journal.counts().get(source.sessionId)?.attention, 0);
  const pruned = new PixieTasks(f.file);
  assert.deepEqual(pruned.counts().get(source.sessionId), { total: 1, running: 0, attention: 0 });
  assert.equal(pruned.get(failed.requestId).error, "old failure");
  assert.equal(pruned.counts().get("other")?.attention, 1);
  const reopened = new PixieTasks(f.file);
  assert.equal(reopened.counts().get(source.sessionId)?.attention, 0);
  reopened.addHost(f.host);
  const { task: next } = await reopened.delegate({ ...command, text: "new run" }, source, target);
  reopened.observe(project, snapshot(next.requestId, "interrupted"));
  assert.equal(new PixieTasks(f.file).counts().get(source.sessionId)?.attention, 1);
});

test("the conversation list counts each conversation's delegations, and a deleted conversation's are forgotten", async (t) => {
  const f = setup(t);
  const root = { ...command, nodeId: null };
  // One canvas session takes one root, so every admission sees an idle canvas.
  const empty = () => {
    f.current = {
      ...f.current,
      entries: [],
      projection: projectSession([], null),
      graph: { ...f.current.graph!, runs: [] },
    };
  };
  const admit = async (from: PixieTaskSource, text: string) => {
    empty();
    return (await f.journal.delegate({ ...root, text }, from, target)).task;
  };
  const end = (task: PixieTask, status: "idle" | "interrupted", error?: string) => {
    f.current = snapshot(task.requestId, status);
    if (error) (f.current.graph!.runs[0] as { error?: string }).error = error;
    f.journal.observe(project, f.current);
  };
  const other = { ...source, id: "user-request-2", text: "Document the release", sessionId: "pixie-chat-2" };
  await admit(source, command.text);
  const failed = await admit(other, "Document the release");
  end(failed, "idle", "Tests failed");
  const interrupted = await admit(other, "Draft the announcement");
  end(interrupted, "interrupted");
  f.journal.addCanvas(other.sessionId, { projectId: projectId(project), sessionPath: target.session });

  assert.deepEqual(
    [...f.journal.counts()],
    [
      ["pixie-chat-1", { total: 1, running: 1, attention: 0 }],
      ["pixie-chat-2", { total: 2, running: 0, attention: 2 }],
    ],
  );

  f.journal.forget(other.sessionId);
  assert.deepEqual([...f.journal.counts()], [["pixie-chat-1", { total: 1, running: 1, attention: 0 }]]);
  const restored = new PixieTasks(f.file);
  assert.equal(restored.list().length, 1);
  assert.equal(restored.ownsCanvas(other.sessionId, projectId(project), target.session), false);
  // An unknown conversation leaves the journal as it is.
  f.journal.forget("never-existed");
  assert.equal(restored.list().length, 1);
});

test("dedicated session creation followed by target delegation retries without recreating", async (t) => {
  const f = setup(t);
  f.current = { ...f.current, entries: [], projection: projectSession([], null) };
  const events: DesktopEvent[] = [];
  const runtime = new PixieRuntime(
    (event) => events.push(event),
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  runtime.selectProject(project, { memory: async () => "" });
  runtime["turnProject"] = runtime["project"];
  runtime["source"] = source;
  const commandId = command.canvasId;
  const actions: string[] = [];
  runtime["canvas"] = async (command) => {
    actions.push(command.action);
    if (command.action === "newSession") assert.equal(command.sessionName, source.text);
    return {
      canvasId: commandId,
      project,
      session: { id: commandId, path: target.session },
      available: true,
      totalNodes: 0,
    };
  };
  await runtime["canvasCommand"]({ action: "newSession" });
  const restored = new PixieTasks(f.file);
  assert.ok(restored.ownsCanvas(source.sessionId, projectId(project), target.session));
  assert.ok(!restored.ownsCanvas("other-conversation", projectId(project), target.session));
  const root = canvasCommand({ ...command, nodeId: null });
  const receipt = (await runtime["canvasCommand"](root)) as { next: string; nodeId: string };
  assert.match(receipt.next, /completion report will arrive automatically/);
  assert.equal(f.journal.findNode({ canvasId: command.canvasId, nodeId: receipt.nodeId })!.state, "running");
  assert.deepEqual(events, [
    {
      type: "pixie",
      payload: {
        type: "delegation",
        payload: {
          conversationId: source.sessionId,
          destination: {
            canvasId: command.canvasId,
            projectId: projectId(project),
            sessionPath: target.session,
            nodeId: receipt.nodeId,
            purpose: command.purpose,
          },
        },
      },
    },
  ]);
  const retry = (await runtime["canvasCommand"](root)) as { next: string; duplicate: boolean };
  assert.equal(retry.duplicate, true);
  assert.equal(retry.next, receipt.next);
  assert.equal(events.length, 1);
  assert.deepEqual(actions, ["newSession"]);
  assert.equal(f.calls.length, 1);

  runtime["canvas"] = async () => ({ project: { name: "different", path: "/other" } });
  await assert.rejects(runtime["canvasCommand"]({ action: "newSession" }), /target project/);
  assert.equal(f.calls.length, 1);
});

test("dedicated creation replaces a pristine canvas from another conversation before delegation", async (t) => {
  const f = setup(t);
  f.current = { ...f.current, entries: [], projection: projectSession([], null) };
  const visible = { projectId: projectId(project), sessionPath: "/sessions/other.jsonl" };
  f.journal.addCanvas("other-conversation", visible);
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  runtime["source"] = source;
  runtime.selectProject(project, { memory: async () => "" });
  runtime.turnProject = runtime["project"];
  const actions: string[] = [];
  let visiblePath = visible.sessionPath;
  runtime["canvas"] = async (command) => {
    actions.push(command.action);
    if (command.action === "newSession") visiblePath = target.session;
    return {
      canvasId: "session-1",
      project,
      session: { id: "session-1", path: visiblePath },
      available: true,
      totalNodes: 0,
    };
  };
  const created = (await runtime["canvasCommand"]({ action: "newSession" })) as {
    canvasId: string;
  };
  await runtime["canvasCommand"](canvasCommand({ ...command, canvasId: created.canvasId, nodeId: null }));
  assert.deepEqual(actions, ["newSession"]);
  const restored = new PixieTasks(f.file);
  assert.ok(restored.ownsCanvas(source.sessionId, projectId(project), target.session));
  assert.ok(!restored.ownsCanvas(source.sessionId, visible.projectId, visible.sessionPath));
  assert.ok(restored.ownsCanvas("other-conversation", visible.projectId, visible.sessionPath));
});

async function legacyDelegation(t: TestContext) {
  const f = setup(t);
  const prev = process.env.PIX_HOME;
  process.env.PIX_HOME = join(dirname(f.file), "home");
  t.after(() => {
    if (prev === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = prev;
  });
  saveSourceConversation();
  const sessionFile = join(pixieWorkspace(), "sessions", "source.jsonl");
  const header = readFileSync(sessionFile, "utf8");
  const { task } = await f.journal.delegate(command, { ...source, sessionFile }, target);
  const old = JSON.parse(readFileSync(f.file, "utf8"));
  delete old.tasks[0].target.canvasId;
  const journal = JSON.stringify(old);
  writeFileSync(f.file, journal);
  const scope = { cwd: "<cwd>\n/source\n</cwd>", project_host: "<project_host>\nlocal\n</project_host>" };
  const result = {
    role: "toolResult",
    toolName: "canvas_delegate",
    toolCallId: "dispatch",
    isError: false,
    content: [{ type: "text", text: JSON.stringify({ task: { id: task.requestId } }) }],
  };
  const args = { sessionId: command.canvasId, nodeId: command.nodeId };
  const transcript = (sections: object, input: object, receipt: object, callId = "dispatch") => {
    const messages = [
      { role: "system", sections },
      { role: "assistant", content: [{ type: "toolCall", name: "canvas_delegate", id: callId, arguments: input }] },
      receipt,
    ];
    writeFileSync(
      sessionFile,
      header + messages.map((message) => JSON.stringify({ type: "message", message })).join("\n") + "\n",
    );
  };
  const open = () => {
    const restored = new PixieTasks(f.file);
    restored.addHost(f.host);
    return restored;
  };
  const start = () => {
    const restored = open();
    const save = t.mock.fn(restored["save"].bind(restored));
    restored["save"] = save;
    const runtime = new PixieRuntime(
      () => {},
      () => ({}),
    );
    runtime["taskJournal"] = restored;
    runtime.selectProject(project, { memory: async () => "" });
    runtime.turnProject = runtime["project"];
    runtime.source = source;
    return { restored, writes: () => save.mock.callCount(), run: runtime["canvasCommand"].bind(runtime) };
  };
  transcript(scope, args, result);
  return { f, sessionFile, task, journal, scope, result, args, transcript, open, start };
}

test("legacy recovery needs an exact successful delegation from the owning conversation, project and host", async (t) => {
  const { f, sessionFile, task, journal, scope, result, args, transcript, open, start } = await legacyDelegation(t);
  const status = t.mock.method(f.host, "snapshot");
  for (const [sections, input, receipt, callId] of [
    [{}, args, result],
    [{ ...scope, cwd: "<cwd>\n/elsewhere\n</cwd>" }, args, result],
    [{ ...scope, project_host: "<project_host>\nssh:remote\n</project_host>" }, args, result],
    [scope, { sessionPath: target.session, nodeId: command.nodeId }, result],
    [scope, args, { ...result, isError: true }],
    [scope, args, { ...result, toolCallId: "not-dispatch" }],
    [scope, args, { ...result, content: [{ type: "text", text: JSON.stringify({ task: { id: "other" } }) }] }],
    [scope, args, { ...result, role: "user" }],
    [scope, args, { ...result, toolCallId: "" }, ""],
    [
      scope,
      args,
      {
        ...result,
        content: [{ type: "text", text: JSON.stringify({ task: { id: task.requestId, canvasId: "another" } }) }],
      },
    ],
    [
      scope,
      args,
      {
        ...result,
        content: [{ type: "text", text: JSON.stringify({ task: { id: task.requestId }, duplicate: true }) }],
      },
    ],
    [scope, { canvasId: command.canvasId, nodeId: command.nodeId }, result],
  ] as const) {
    transcript(sections, input, receipt, callId);
    const { restored, run, writes } = start();
    await assert.rejects(
      run({ action: "updateTask", nodeId: task.nodeId!, canvasId: command.canvasId, purpose: task.purpose }),
      /unavailable/,
    );
    await restored.restoreCanvasIds();
    restored.observe(project, snapshot(task.requestId, "idle"));
    await restored.reconcile();
    assert.equal(restored.rows(source.sessionId)[0]?.destination, undefined);
    assert.equal(restored.get(task.requestId).target.canvasId, undefined);
    assert.equal(restored.ready().length, 0);
    await assert.rejects(restored.read(task.requestId), /unavailable/);
    assert.equal(writes(), 0);
    assert.equal(readFileSync(f.file, "utf8"), journal);
  }
  assert.equal(status.mock.callCount(), 0);
  transcript(scope, args, result);
  const lines = readFileSync(sessionFile, "utf8").trimEnd().split("\n");
  const call = lines.at(-2)!;
  lines.splice(-1, 0, call.replace(command.canvasId, "another"), call);
  writeFileSync(sessionFile, lines.join("\n") + "\n");
  await open().restoreCanvasIds();
  assert.equal(readFileSync(f.file, "utf8"), journal);
  transcript(scope, args, result);
  const original = readFileSync(sessionFile, "utf8");
  const { run, restored, writes } = start();
  await assert.rejects(
    run({ action: "updateTask", nodeId: task.nodeId!, canvasId: "other", purpose: "wrong" }),
    /unavailable/,
  );
  assert.equal(writes(), 0);
  assert.equal(restored.get(task.requestId).target.canvasId, undefined);
  assert.equal(readFileSync(f.file, "utf8"), journal);
  await run({ action: "tasks", nodeId: task.nodeId!, canvasId: command.canvasId });
  assert.equal(JSON.parse(readFileSync(f.file, "utf8")).tasks[0].target.canvasId, command.canvasId);
  assert.equal(readFileSync(sessionFile, "utf8"), original);
  assert.equal(open().get(task.requestId).target.canvasId, command.canvasId);
});

for (const first of ["no-op", "change", "read", "snapshot", "status", "detail", "list"] as const) {
  test(`legacy binding commits once before returning from ${first}`, async (t) => {
    const { f, task, open, start } = await legacyDelegation(t);
    const { run, restored, writes } = start();
    const address = { canvasId: command.canvasId, nodeId: task.nodeId! };
    if (first === "list") await run({ action: "tasks" });
    else if (first === "detail") await run({ action: "tasks", ...address });
    else if (first === "read" || first === "snapshot" || first === "status") {
      if (first === "snapshot") f.current = snapshot(task.requestId, "idle");
      if (first === "status") f.host.requestStatus = () => async (requestId) => ({ requestId, status: "settled" });
      await run({ action: "read", ...address });
      if (first !== "read") assert.equal(restored.get(task.requestId).state, "settled");
    } else await run({ action: "updateTask", ...address, purpose: first === "change" ? "Changed" : task.purpose });
    const current = restored.get(task.requestId);
    assert.equal(current.target.canvasId, address.canvasId);
    assert.equal(current.revision, task.revision + Number(first === "change"));
    assert.equal(open().get(task.requestId).target.canvasId, address.canvasId, "binding missing from disk");
    assert.equal(writes(), 1);
    const committed = readFileSync(f.file, "utf8");
    await run({ action: "read", ...address });
    await run({ action: "tasks", ...address });
    await run({ action: "updateTask", ...address, purpose: current.purpose });
    await run({ action: "tasks" });
    await restored.reconcile();
    assert.equal(writes(), 1);
    assert.equal(readFileSync(f.file, "utf8"), committed);
  });
}

test("legacy binding is not published by rejected delegation or control", async (t) => {
  const { f, task, journal, start } = await legacyDelegation(t);
  const { run, restored, writes } = start();
  const initial = restored.get(task.requestId);
  const address = { canvasId: command.canvasId, nodeId: task.nodeId! };
  await assert.rejects(run(continuation(task.nodeId!)), /settle/);
  assert.deepEqual(restored.get(task.requestId), initial);
  f.current = snapshot(task.requestId, "idle");
  for (const action of ["stop", "steer", "followUp"] as const) {
    await assert.rejects(run({ action, ...address, ...(action === "stop" ? {} : { text: "do not send" }) }), /ended/);
    assert.deepEqual(restored.get(task.requestId), initial);
  }
  assert.equal(writes(), 0);
  assert.equal(readFileSync(f.file, "utf8"), journal);
  assert.equal(f.calls.length, 1);
  await run({ action: "tasks", ...address });
  assert.equal(JSON.parse(readFileSync(f.file, "utf8")).tasks[0].target.canvasId, address.canvasId);
  assert.equal(writes(), 1);
});

for (const operation of ["control", "delegate"] as const) {
  test(`legacy binding is saved with ${operation} and on receipt replay without resubmitting`, async (t) => {
    const { f, start, task, open } = await legacyDelegation(t);
    const dispatch =
      operation === "control"
        ? { action: "followUp" as const, canvasId: command.canvasId, nodeId: task.nodeId!, text: "One follow-up" }
        : continuation(task.nodeId!, "Continue");
    if (operation === "delegate") {
      const old = JSON.parse(readFileSync(f.file, "utf8"));
      old.tasks[0].state = "settled";
      writeFileSync(f.file, JSON.stringify(old));
      f.current = snapshot(task.requestId, "idle");
    }
    const first = start();
    await first.run(dispatch);
    assert.equal(first.writes(), 2);
    assert.equal(open().get(task.requestId).target.canvasId, command.canvasId);
    assert.equal(f.calls.length, 2);
    const old = JSON.parse(readFileSync(f.file, "utf8"));
    delete old.tasks[0].target.canvasId;
    writeFileSync(f.file, JSON.stringify(old));
    const replay = start();
    await replay.run(dispatch);
    assert.equal(open().get(task.requestId).target.canvasId, command.canvasId);
    await replay.run(dispatch);
    assert.equal(replay.writes(), 1);
    assert.equal(f.calls.length, 2);
  });
}

test("legacy binding survives a failed journal write only after a successful retry", async (t) => {
  const { f, start, task, open } = await legacyDelegation(t);
  const { run, restored } = start();
  const initial = restored.get(task.requestId);
  const address = { canvasId: command.canvasId, nodeId: task.nodeId! };
  renameSync(f.file, f.file + ".backup");
  mkdirSync(f.file);
  for (const purpose of ["changed", task.purpose]) {
    await assert.rejects(run({ action: "updateTask", ...address, purpose }), {
      code: process.platform === "win32" ? "EPERM" : "EISDIR",
    });
    assert.deepEqual(restored.get(task.requestId), initial);
  }
  rmSync(f.file, { recursive: true });
  renameSync(f.file + ".backup", f.file);
  await run({ action: "updateTask", ...address, purpose: task.purpose });
  assert.equal(open().get(task.requestId).target.canvasId, address.canvasId);
  assert.equal(restored.get(task.requestId).revision, task.revision);
});

test("delegated queues use live execution ownership, not the visible tip or a caller's queue ID", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  runtime.selectProject(project, { memory: async () => "" });
  runtime.turnProject = runtime["project"];
  const { canvasId } = command;
  const pair = { canvasId, nodeId: task.nodeId! };
  const runs = f.current.graph!.runs;
  const delegated = runs[0]!;
  const tip = "turn:queued";
  delegated.requestNodeId = task.nodeId;
  delegated.nodeId = tip;
  const queue = (id: string) => ({
    ...f.current.runtime,
    queuedMessages: [{ id, kind: "followUp" as const, text: id + "-private", imageCount: 0 }],
  });
  delegated.runtime = queue("owned");
  const plain = {
    ...delegated,
    requestId: "pixie-qa",
    requestOrigin: "direct" as const,
    runId: "other-run",
    branchId: "other",
    nodeId: "turn:other",
    requestNodeId: "turn:other",
    runtime: queue("ordinary"),
  };
  runs.push(plain);
  const saved = readFileSync(f.file, "utf8");
  const original = f.journal.list();
  runtime.canvas = async () => ({
    canvasId,
    project,
    session: f.current.session,
    available: true,
    runs: runs.map((r) => ({ nodeId: r.nodeId, status: r.status, queuedMessages: r.runtime?.queuedMessages })),
  });
  const invoke = runtime["canvasCommand"].bind(runtime);
  const inspect = async () => JSON.stringify(await invoke({ action: "inspect", include: ["queue"] }));
  const reject = async () => {
    const visible = await inspect();
    assert.ok(!visible.includes("owned"), visible);
    assert.ok(visible.includes("ordinary-private"));
    for (const nodeId of [pair.nodeId, tip]) {
      for (const input of [
        { action: "editQueued", queueId: "owned", text: "wrong" },
        { action: "removeQueued", queueId: "owned" },
        { action: "steerQueued", queueId: "owned" },
        { action: "clearQueue" },
      ]) {
        await assert.rejects(invoke(canvasCommand({ ...input, canvasId, nodeId })));
      }
    }
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.journal.list(), original);
    assert.equal(readFileSync(f.file, "utf8"), saved);
  };
  runtime.source = { ...source, sessionId: "unrelated" };
  await reject();
  runtime.source = source;
  for (const mismatch of [
    { requestId: "replaced" },
    { requestNodeId: "turn:replacement" },
    { branchId: "replacement" },
    { runId: "replacement" },
  ]) {
    const saved = { ...delegated };
    Object.assign(delegated, mismatch);
    await reject();
    Object.assign(delegated, saved);
  }
  assert.match(await inspect(), /owned-private/);
  await assert.rejects(invoke({ action: "clearQueue", canvasId, nodeId: tip }));
  await assert.rejects(invoke({ action: "removeQueued", ...pair, queueId: "ordinary" }));
  await invoke({ action: "editQueued", ...pair, queueId: "owned", text: "new" });
  runtime.source = { ...source, sessionId: "unrelated" };
  await invoke({ action: "clearQueue", canvasId, nodeId: plain.nodeId });
  assert.deepEqual(f.calls.slice(1), [
    {
      action: "updateQueuedMessage",
      graphId: target.session,
      branchId: "main",
      runId: task.runId,
      id: "owned",
      operation: "edit",
      text: "new",
    },
    { action: "clearQueue", graphId: target.session, branchId: plain.branchId, runId: plain.runId },
  ]);
  runtime.source = source;
  const snapshot = f.host.snapshot;
  f.host.snapshot = async () => {
    runtime.source = { ...source, sessionId: "unrelated" };
    return f.current;
  };
  await assert.rejects(invoke({ action: "clearQueue", ...pair }));
  assert.equal(f.calls.length, 3);
  runtime.source = source;
  const canvas = runtime.canvas!;
  f.host.snapshot = async () => {
    runtime.canvas = async () => ({
      canvasId: "other",
      project,
      session: { id: "other", path: "other" },
      available: true,
    });
    return f.current;
  };
  await assert.rejects(invoke({ action: "clearQueue", ...pair }), /changed/);
  runtime.canvas = canvas;
  f.host.snapshot = snapshot;
  f.journal.forget(source.sessionId);
  assert.doesNotMatch(await inspect(), /owned-private/);
  await assert.rejects(invoke({ action: "clearQueue", canvasId, nodeId: tip }));
  assert.equal(f.calls.length, 3);
});

test("task targets cannot cross projects, hosts or Pixie conversations even with matching IDs", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  const before = readFileSync(f.file, "utf8");
  const catalog = t.mock.method(f.host, "canvases");
  for (const [other, sessionId] of [
    [{ ...project, path: "/another-project" }, source.sessionId],
    [{ ...project, remote: { kind: "ssh", host: "another-host" } }, source.sessionId],
    [project, "other-conversation"],
  ] as const) {
    runtime.selectProject(other, { memory: async () => "" });
    runtime.turnProject = runtime["project"];
    runtime.source = { ...source, sessionId };
    const owner = { canvasId: command.canvasId, nodeId: task.nodeId! };
    for (const input of [
      { action: "read" },
      { action: "updateTask", taskState: "cancelled" },
      { action: "stop" },
      { action: "clearQueue" },
      { action: "editQueued", queueId: "found", text: "foreign" },
      { action: "delegate", text: "work", acceptance: "proof" },
    ]) {
      await assert.rejects(
        runtime["canvasCommand"](canvasCommand({ ...input, ...owner })),
        /another project, host or Pixie conversation/,
      );
    }
    assert.deepEqual(await runtime["canvasCommand"]({ action: "tasks" }), { tasks: [], total: 0, nextOffset: null });
  }
  assert.equal(catalog.mock.callCount(), 0);
  assert.equal(readFileSync(f.file, "utf8"), before);
  assert.equal(f.calls.length, 1);
});

test("only a user turn publishes a delegation for the visible canvas", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const events: DesktopEvent[] = [];
  const runtime = new PixieRuntime(
    (event) => events.push(event),
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  runtime.selectProject(project, { memory: async () => "" });
  runtime.turnProject = runtime["project"];
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const continuation = {
    action: "delegate" as const,
    canvasId: command.canvasId,
    nodeId: task.nodeId!,
    text: "Check the new evidence",
    acceptance: command.acceptance,
  };
  const original = f.current;
  await runtime["canvasCommand"](continuation, followUpState([f.journal.get(task.requestId)], ""));
  assert.equal(events.length, 0);
  runtime["source"] = source;
  f.current = original;
  await runtime["canvasCommand"]({ ...continuation, text: "User asks for another check" });
  assert.equal(events.length, 1);
  const event = events[0];
  assert.ok(event?.type === "pixie" && event.payload.type === "delegation");
  assert.equal(event.payload.payload.destination.sessionPath, target.session);
  assert.ok(
    !f.journal.ownsCanvas(source.sessionId, projectId(project), target.session),
    "delegating into existing work does not claim its canvas",
  );
  assert.equal(f.calls.length, 3);
});

test("Pixie invalidates only the owning task list after each durable public transition", async (t) => {
  const f = setup(t);
  const changes: Array<{ conversationId: string; states: string[] }> = [];
  const runtime = new PixieRuntime(
    (event) => {
      if (event.type !== "pixie" || event.payload.type !== "tasksChanged") return;
      const { conversationId } = event.payload.payload;
      const states = new PixieTasks(f.file).rows(conversationId).map((task) => task.state);
      changes.push({ conversationId, states });
    },
    () => ({}),
  );
  Object.defineProperty(runtime, "taskFile", { value: f.file });
  runtime.registerTaskHost(f.host);
  const journal = runtime.tasks;
  const { task } = await journal.delegate(command, source, target);
  journal.observe(project, snapshot(task.requestId));
  journal.observe(project, snapshot(task.requestId, "idle"));
  assert.deepEqual(
    changes,
    ["submitting", "running", "settled"].map((state) => ({
      conversationId: source.sessionId,
      states: [state],
    })),
  );

  const otherSource = { ...source, id: "another-request", sessionId: "another-conversation" };
  const { task: other } = await journal.delegate(command, otherSource, target);
  const [row] = journal.rows(source.sessionId);
  assert.deepEqual(row?.destination, {
    canvasId: command.canvasId,
    projectId: projectId(project),
    sessionPath: target.session,
    nodeId: task.nodeId,
    purpose: command.purpose,
  });
  assert.deepEqual(
    journal.rows(otherSource.sessionId).map((task) => task.nodeId),
    [other.nodeId],
  );
  assert.deepEqual(journal.rows("absent"), []);
  assert.deepEqual(
    journal.rows().map((task) => task.nodeId),
    [other.nodeId, task.nodeId],
  );
  assert.ok(
    journal.rows().every((task) => !Object.hasOwn(task, "destination")),
    "the no-argument CLI shape remains unchanged",
  );
  journal.clear();
  assert.deepEqual(
    changes.slice(-2),
    [source, otherSource].map((source) => ({ conversationId: source.sessionId, states: [] })),
  );
});

test("explicit independent verification forks from the tracked result and keeps subsequent work in the same session", async (t) => {
  const { file } = setup(t);
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime.selectProject(project, { memory: async () => "" });
  runtime["turnProject"] = runtime["project"];
  const sessions = new Map<string, SessionSnapshot>();
  let visible = "";
  runtime["canvas"] = async (input) => {
    if (input.action === "newSession") {
      visible = `/sessions/${sessions.size}.jsonl`;
      sessions.set(visible, {
        ...snapshot(),
        session: { ...snapshot().session, id: visible, path: visible },
        entries: [],
        projection: projectSession([], null),
      });
    } else assert.equal(input.action, "inspect");
    return {
      project,
      canvasId: visible,
      session: visible && { id: visible, path: visible },
      available: true,
      totalNodes: sessions.get(visible)?.projection.nodes.length ?? 0,
    };
  };
  const host: PixieTaskHost = {
    available: () => true,
    canvases: async () => [...sessions.values()].map((s) => s.session),
    snapshot: async (target) => sessions.get(target.session),
    read: async () => ({}),
    control: async (target, input) => {
      assert.equal(input.action, "promptAt");
      const current = sessions.get(target.session)!;
      const id = String(current.entries.length + 1);
      const entry = {
        type: "message",
        id,
        parentId: input.nodeId?.slice(5) ?? null,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: input.text },
      };
      const entries = [...current.entries, entry];
      const next = {
        ...current,
        entries,
        projection: projectSession(entries, id),
        graph: {
          ...current.graph!,
          runs: [{ ...snapshot(input.requestId, "idle").graph!.runs[0]!, nodeId: "turn:" + id }],
        },
      };
      sessions.set(target.session, next);
      return next;
    },
  };
  const control = t.mock.method(host, "control");
  function reload() {
    runtime["taskJournal"] = new PixieTasks(file);
    runtime.registerTaskHost(host);
  }
  async function ask(text: string, extra = {}, completed?: PixieTask) {
    runtime["source"] = { ...source, id: text, text };
    const result = (await runtime["canvasCommand"](
      canvasCommand({ action: "delegate", text, acceptance: "evidence", ...extra }),
      completed && followUpState([completed], "/pixie/origin.jsonl"),
    )) as { canvasId: string; nodeId: string };
    return runtime.tasks.findNode(result)!;
  }
  async function createAndAsk(text: string) {
    runtime["source"] = { ...source, id: text, text };
    const created = (await runtime["canvasCommand"]({
      action: "newSession",
      sessionName: text,
    })) as { canvasId: string };
    return ask(text, { canvasId: created.canvasId, nodeId: null });
  }
  reload();
  await assert.rejects(ask("检查下pix 系统架构"), /canvasId/);
  assert.equal(sessions.size, 0);
  const architecture = await createAndAsk("检查下pix 系统架构");
  // The question about who selected the model was answered directly in chat.
  const review = await ask(
    "独立复核",
    { canvasId: architecture.target.canvasId, nodeId: architecture.nodeId!, branch: true },
    architecture,
  );
  const [reviewTarget, admission] = control.mock.calls.at(-1)!.arguments;
  assert.equal(reviewTarget.session, architecture.target.session);
  assert.equal(admission.action, "promptAt");
  assert.equal(admission.nodeId, architecture.nodeId);
  assert.equal(admission.forceFork, true);
  assert.equal(review.parentNodeId, architecture.nodeId);
  assert.equal(review.source.sessionId, architecture.source.sessionId);
  assert.equal(taskSummary(review).completion, "followUp");
  reload();
  await assert.rejects(ask("哪里设置的？"), /canvasId/);
  assert.equal(runtime.tasks.list().length, 2);
  const settings = await ask("为啥默认是这个模型？哪里设置的？", {
    canvasId: architecture.target.canvasId,
    nodeId: architecture.nodeId!,
  });
  assert.equal(settings.parentNodeId, architecture.nodeId);
  assert.notEqual(settings.parentNodeId, review.nodeId);
  assert.equal(
    (await ask(settings.source.text, { canvasId: architecture.target.canvasId, nodeId: architecture.nodeId! }))
      .requestId,
    settings.requestId,
  );
  await ask(
    "复核补充",
    { canvasId: review.target.canvasId, nodeId: review.nodeId! },
    runtime.tasks.get(review.requestId),
  );
  const history = await ask("何时设置的默认模型是这个？", {
    canvasId: settings.target.canvasId,
    nodeId: settings.nodeId!,
  });
  assert.equal(history.parentNodeId, settings.nodeId);
  assert.equal(history.target.session, architecture.target.session);
  assert.equal(sessions.size, 1);

  const report = taskResult(runtime.tasks.get(review.requestId), {
    text: "The actual behavior failed its acceptance check.",
  });
  assert.equal(report.task.parentNodeId, architecture.nodeId);
  assert.equal(report.task.canvasId, review.target.canvasId);
  assert.equal(report.task.nodeId, runtime.tasks.get(review.requestId).nodeId);
  const repair = await ask(
    "修复核验发现的问题",
    { canvasId: report.task.canvasId, nodeId: report.task.parentNodeId },
    runtime.tasks.get(review.requestId),
  );
  assert.equal(repair.parentNodeId, architecture.nodeId);
  const repairAdmission = control.mock.calls.at(-1)!.arguments[1];
  assert.equal(repairAdmission.action, "promptAt");
  assert.equal(repairAdmission.forceFork, undefined);

  const recheck = await ask(
    "重新运行验收",
    { canvasId: repair.target.canvasId, nodeId: repair.nodeId!, branch: true },
    repair,
  );
  assert.equal(recheck.parentNodeId, repair.nodeId);
  assert.equal(recheck.target.session, architecture.target.session);
  assert.equal(recheck.source.sessionId, architecture.source.sessionId);
  const recheckAdmission = control.mock.calls.at(-1)!.arguments[1];
  assert.equal(recheckAdmission.action, "promptAt");
  assert.equal(recheckAdmission.forceFork, true);

  const unrelated = await createAndAsk("无关任务");
  assert.equal(unrelated.parentNodeId, null);
  assert.notEqual(unrelated.target.session, architecture.target.session);
  assert.equal(
    (await ask(unrelated.source.text, { canvasId: unrelated.target.canvasId, nodeId: null })).requestId,
    unrelated.requestId,
  );
  assert.equal(sessions.size, 2);
});

test("a pending root blocks delegation even before its node appears", async (t) => {
  const f = setup(t);
  f.current = { ...snapshot("pending"), entries: [], projection: projectSession([], null) };
  await assert.rejects(f.journal.delegate({ ...command, nodeId: null }, source, target), /running prompt/);
  assert.equal(f.journal.list().length, 0);
  assert.equal(f.calls.length, 0);
});

test("invalid parent nodes are rejected before recording an ambiguous admission", async (t) => {
  const f = setup(t);
  await assert.rejects(f.journal.delegate({ ...command, nodeId: "missing" }, source, target), /Unknown parent nodeId/);
  f.current.projection.nodes.find((node) => node.id === command.nodeId)!.forkable = false;
  await assert.rejects(f.journal.delegate(command, source, target), /still running.*canvas_follow_up/);
  assert.equal(f.journal.list().length, 0);
  assert.equal(f.calls.length, 0);
});

test("omitting purpose dispatches the instructions once and preserves the receipt after reload", async (t) => {
  const f = setup(t);
  const work = { ...command, purpose: undefined };
  const { task } = await f.journal.delegate(work, source, target);
  assert.equal(task.state, "running");
  assert.equal(
    (f.calls[0] as { text: string }).text,
    `${work.text}\n\nRequired deliverables and checks:\n${work.acceptance}`,
  );
  const restored = new PixieTasks(f.file);
  assert.equal(restored.destination(task.requestId, source.sessionId)?.purpose, work.text);
  assert.equal(
    (await restored.delegate({ ...work, purpose: work.text }, source, target)).task.requestId,
    task.requestId,
  );
  assert.equal(f.calls.length, 1);
});

test("a notification-only dispatch can enable automatic follow-up without starting another run", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate({ ...command, completion: "notify" }, source, target);
  const change = canvasCommand({
    action: "updateTask",
    canvasId: command.canvasId,
    nodeId: task.nodeId!,
    completion: "followUp",
  });
  const updated = f.journal.update(change);
  assert.equal(taskSummary(updated).completion, "followUp");
  assert.equal(f.journal.update(change).revision, updated.revision);
  assert.equal(f.calls.length, 1);
  const reopened = new PixieTasks(f.file);
  reopened.addHost(f.host);
  reopened.observe(project, snapshot(task.requestId, "idle"));
  assert.equal(reopened.pending()?.requestId, task.requestId);
  assert.equal(taskSummary(reopened.pending()!).completion, "followUp");
});

test("delegation persists its purpose before admission, returns while running, and queues completion once", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  assert.equal(task.state, "running");
  assert.equal(f.journal.pending(), undefined);
  const restored = new PixieTasks(f.file).get(task.requestId);
  assert.equal(restored.source.text, source.text);
  assert.equal(restored.acceptance, command.acceptance);
  f.current = snapshot(task.requestId, "idle");
  f.journal.observe(project, f.current);
  const event = f.journal.pending()!;
  assert.equal(event.requestId, task.requestId);
  assert.equal((await f.journal.read(task.requestId)).task.purpose, command.purpose);
  assert.equal(taskResult(event, null).acceptance, command.acceptance);
  f.journal.delivery(task.requestId, event.revision, "delivered");
  f.journal.observe(project, f.current);
  assert.equal(f.journal.pending(), undefined);
  assert.equal(new PixieTasks(f.file).pending(), undefined);
});

test("interrupted review resumes with stable identity and cannot duplicate child dispatch or queue mutations", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  f.journal.delivery(task.requestId, task.revision, "delivering");
  const restarted = new PixieTasks(f.file);
  restarted.addHost(f.host);
  assert.equal(restarted.pending()?.requestId, task.requestId);
  const eventSource = { ...source, id: `task:${task.requestId}:1` };
  const child = await restarted.delegate(
    continuation(task.nodeId!, "Repair failed compatibility test"),
    eventSource,
    target,
  );
  const retried = new PixieTasks(f.file);
  retried.addHost(f.host);
  const duplicate = await retried.delegate(
    continuation(task.nodeId!, "Repair failed compatibility test"),
    eventSource,
    target,
  );
  assert.equal(duplicate.task.requestId, child.task.requestId);
  assert.equal(duplicate.duplicate, true);
  const reordered = {
    acceptance: command.acceptance,
    purpose: command.purpose,
    text: "Repair failed compatibility test",
    nodeId: task.nodeId!,
    action: "delegate" as const,
    canvasId: command.canvasId,
  };
  assert.equal(
    (await retried.delegate(reordered, { ...eventSource, id: "replayed-review" }, target)).task.requestId,
    child.task.requestId,
  );
  await retried.control(
    { action: "followUp", canvasId: command.canvasId, nodeId: child.task.nodeId!, text: "Report evidence" },
    eventSource,
  );
  await retried.control(
    { action: "followUp", canvasId: command.canvasId, nodeId: child.task.nodeId!, text: "Report evidence" },
    eventSource,
  );
  assert.equal(f.calls.length, 3); // original, child, one follow-up
});

test("a failing task review backs off independently without blocking other completions", async (t) => {
  const f = setup(t);
  const first = (await f.journal.delegate(command, source, target)).task;
  f.journal.observe(project, snapshot(first.requestId, "idle"));
  const second = (await f.journal.delegate(command, { ...source, id: "second-request" }, target)).task;
  f.journal.observe(project, snapshot(second.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  });
  let now = Date.now(),
    fail = true;
  t.mock.method(Date, "now", () => now);
  const attempts: string[] = [];
  saveSourceConversation();
  t.mock.method(runtime as any, "runFollowUp", async (_text: string, events: string[]) => {
    const id = "task:" + events[0];
    attempts.push(id);
    if (id === `task:${first.requestId}:1` && fail) throw new Error("First task review failed");
    recordDelivery(events);
  });
  await runtime["checkTasks"]();
  for (const guard of ["sending", "lifecycle", "followUpsPaused"] as const) {
    runtime[guard] = true;
    await runtime["checkTasks"]();
    assert.equal(attempts.length, 1, `${guard} must still prevent background reviews`);
    runtime[guard] = false;
  }
  await Promise.all([runtime["checkTasks"](), runtime["checkTasks"]()]);
  assert.equal(f.journal.get(first.requestId).notification, "pending");
  assert.equal(f.journal.get(second.requestId).notification, "delivered");
  assert.deepEqual(attempts, [`task:${first.requestId}:1`, `task:${second.requestId}:1`]);
  now += 59_999;
  await runtime["checkTasks"]();
  assert.equal(attempts.length, 2, "the failed task must respect its retry delay");
  now++;
  await runtime["checkTasks"]();
  assert.equal(attempts.length, 3, "the failed task becomes eligible again at its deadline");
  const third = (await f.journal.delegate(command, { ...source, id: "third-request" }, target)).task;
  f.journal.observe(project, snapshot(third.requestId, "idle"));
  await runtime["checkTasks"]();
  assert.equal(
    f.journal.get(third.requestId).notification,
    "delivered",
    "repeated failures cannot block new completions",
  );
  fail = false;
  // The second consecutive failure doubled the retry delay to 120s.
  now += 120_000;
  await runtime["checkTasks"]();
  assert.equal(f.journal.get(first.requestId).notification, "delivered");
  assert.equal(f.journal.get(first.requestId).retryAt, undefined);
  assert.equal(new PixieTasks(f.file).pending(), undefined, "successful retries must not replay after restart");
  assert.equal(f.journal.pending(), undefined);
  assert.deepEqual(
    attempts,
    [
      `task:${first.requestId}:1`,
      `task:${second.requestId}:1`,
      `task:${first.requestId}:1`,
      `task:${third.requestId}:1`,
      `task:${first.requestId}:1`,
    ],
    "retries preserve the event identity for deduplication",
  );
});

test("a repeatedly failing review backs off and reports each cause once", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const notices: string[] = [];
  const runtime = new PixieRuntime(
    (event) => {
      if (event.type === "pixie" && (event.payload as { type?: string }).type === "notice")
        notices.push(String((event.payload as { payload: { message?: string } }).payload.message));
    },
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  });
  let now = Date.now(),
    message = "provider offline";
  t.mock.method(Date, "now", () => now);
  saveSourceConversation();
  t.mock.method(runtime as any, "runFollowUp", async () => {
    throw new Error(message);
  });
  await runtime["checkTasks"]();
  assert.deepEqual(
    notices.map((text) => text.includes("provider offline")),
    [true],
    "the first failure is reported",
  );
  now += 60_000;
  await runtime["checkTasks"]();
  now += 60_000;
  await runtime["checkTasks"]();
  assert.equal(notices.length, 1, "repeats of the same failure stay silent and the delay doubled");
  now += 60_000;
  await runtime["checkTasks"]();
  assert.equal(notices.length, 1, "later repeats of the same failure stay silent");
  message = "quota exceeded";
  now += 240_000;
  await runtime["checkTasks"]();
  assert.equal(notices.length, 2, "a changed cause is a new error");
  assert.match(notices[1]!, /quota exceeded/);
  assert.equal(f.journal.get(task.requestId).retryAt, now + 60_000, "the new cause restarts from the base delay");
});

test("review failures persist their streak so a restart resumes the backoff", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const runtimes: PixieRuntime[] = [];
  const makeRuntime = () => {
    const runtime = new PixieRuntime(
      () => {},
      () => ({}),
    );
    runtime["taskJournal"] = f.journal;
    saveSourceConversation();
    t.mock.method(runtime as any, "runFollowUp", async () => {
      throw new Error("provider offline");
    });
    runtimes.push(runtime);
    return runtime;
  };
  t.after(async () => {
    for (const runtime of runtimes) await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await makeRuntime()["checkTasks"]();
  assert.equal(f.journal.get(task.requestId).attempts, 1);
  assert.equal(f.journal.get(task.requestId).retryAt, now + 60_000);
  now += 60_000;
  // A restart must not reset the streak to a one-minute retry.
  await makeRuntime()["checkTasks"]();
  assert.equal(f.journal.get(task.requestId).attempts, 2);
  assert.equal(f.journal.get(task.requestId).retryAt, now + 120_000);
  assert.equal(JSON.parse(readFileSync(f.file, "utf8")).version, 1, "the journal version is unchanged");
});

test("an authentication failure pauses reviews until a later model turn succeeds", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const notices: string[] = [];
  const runtime = new PixieRuntime(
    (event) => {
      if (event.type === "pixie" && (event.payload as { type?: string }).type === "notice")
        notices.push(String((event.payload as { payload: { message?: string } }).payload.message));
    },
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  const attempts: string[] = [];
  saveSourceConversation();
  t.mock.method(runtime as any, "runFollowUp", async (_text: string, events: string[]) => {
    const id = "task:" + events[0];
    attempts.push(id);
    throw new Error("OAuth refresh failed for openai: OpenAI OAuth token request failed (400): invalid_grant");
  });
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await runtime["checkTasks"]();
  now += 60_000;
  await runtime["checkTasks"]();
  now += 60_000;
  await runtime["checkTasks"]();
  assert.equal(attempts.length, 1, "a paused review never re-enters the retry loop");
  assert.equal(notices.length, 1, "the pause is reported once");
  assert.match(f.journal.get(task.requestId).blockedReason!, /invalid_grant/);
  assert.equal(f.journal.pending(), undefined);
  // Any finished model turn — a chat reply or another task's review — resumes.
  f.journal.unblockAll();
  const resumed = f.journal.pending();
  assert.equal(resumed!.requestId, task.requestId);
  assert.ok(resumed!.retryAt! <= Date.now());
});

test("a persisted completion receipt closes a recovered journal entry without a model call", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  });
  saveSourceConversation();
  recordDelivery([`${task.requestId}:1`]);
  runtime["taskJournal"] = new PixieTasks(f.file);
  const call = t.mock.method(runtime as any, "runFollowUp", async () => {});
  await runtime["checkTasks"]();
  assert.equal(runtime.tasks.get(task.requestId).notification, "delivered");
  assert.equal(call.mock.callCount(), 0);
});

for (const recovery of [
  "during read",
  "after a legacy uncertain state",
  "after a legacy running state",
  "after a current running state",
])
  test(`reconciled execution delivers its final report ${recovery}`, async (t) => {
    const f = setup(t);
    const { task } = await f.journal.delegate(command, source, target);
    const previous = process.env.PIX_HOME;
    process.env.PIX_HOME = join(f.file, "..", "home");
    const runtime = new PixieRuntime(
      () => {},
      () => ({}),
    );
    t.after(async () => {
      await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
    });
    saveSourceConversation();
    runtime["taskJournal"] = f.journal;
    const reports: Array<{ state: string; events: string[] }> = [];
    t.mock.method(runtime as any, "runFollowUp", async (report: string, events: string[]) => {
      reports.push({ state: JSON.parse(report)[0].task.state, events });
      recordDelivery(events);
    });

    if (recovery !== "during read") {
      if (recovery !== "after a current running state") {
        f.current = snapshot();
        await f.journal.reconcile();
        f.journal.delivery(task.requestId, task.revision, "delivered");
        recordDelivery([`${task.requestId}:1`]);
        if (recovery === "after a legacy running state") f.journal.observe(project, snapshot(task.requestId));
        const saved = JSON.parse(readFileSync(f.file, "utf8"));
        delete saved.tasks[0].uncertainRevision;
        writeFileSync(f.file, JSON.stringify(saved));
      }
      const restored = new PixieTasks(f.file);
      restored.addHost(f.host);
      runtime["taskJournal"] = restored;
    } else {
      let inspections = 0;
      f.host.snapshot = async () => (++inspections === 1 ? snapshot() : snapshot(task.requestId));
      await runtime["checkTasks"]();
      assert.equal(runtime.tasks.get(task.requestId).state, "running");
      assert.deepEqual(reports, [], "a run recovered during the report read is still active");
    }

    f.current = snapshot(task.requestId, "idle");
    runtime.tasks.observe(project, f.current);
    await runtime["checkTasks"]();
    await runtime["checkTasks"]();
    const event = recovery === "after a current running state" ? `${task.requestId}:1` : `${task.requestId}:1:final`;
    assert.deepEqual(reports, [{ state: "settled", events: [event] }]);
    assert.equal(new PixieTasks(f.file).get(task.requestId).notification, "delivered");
  });

test("a review in flight refuses chat turns", async (t) => {
  let runtime: PixieRuntime | undefined;
  const previous = process.env.PIX_HOME;
  const f = setup(t, async () => {
    try {
      await runtime?.close();
    } finally {
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
    }
  });
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  process.env.PIX_HOME = join(f.file, "..", "home");
  runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  let finish!: () => void;
  saveSourceConversation();
  t.mock.method(
    runtime as any,
    "runFollowUp",
    (_: string, events: string[]) =>
      new Promise<void>((resolve) => {
        finish = () => {
          recordDelivery(events);
          resolve();
        };
      }),
  );
  const review = runtime["checkTasks"]();
  for (let i = 0; i < 200 && !finish; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const completionWorker = runtime["followUp"]?.rpc;
  assert.ok(completionWorker, "the review owns a conversation worker");
  const sourcePath = join(pixieWorkspace(), "sessions", "source.jsonl");
  const adopted = await runtime.switchSession(sourcePath);
  assert.equal(adopted.session.id, source.sessionId);
  assert.equal(
    runtime["rpc"],
    completionWorker,
    "switching adopts the review worker instead of opening another writer",
  );
  assert.equal((runtime as any)["sending"], true, "the selected review is in flight");
  await assert.rejects(runtime.send({ text: "hello" }), /already answering/);
  finish();
  await review;
  assert.equal(f.journal.get(task.requestId).notification, "delivered");
});

test("an unadopted completion worker is retired after delivering once", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home-unadopted");
  saveSourceConversation();
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  t.mock.method(runtime as any, "startMonitoring", () => {});
  const startAgent = runtime["startAgent"].bind(runtime);
  let completionWorker: Parameters<typeof startAgent>[1];
  t.mock.method(runtime as any, "startAgent", async (path?: string, rpc = runtime["rpc"]) => {
    completionWorker = rpc;
    return startAgent(path, rpc);
  });
  t.mock.method(runtime as any, "runFollowUp", async (_content: string, events: string[]) => {
    recordDelivery(events);
  });
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  });

  await runtime["checkTasks"]();
  assert.ok(completionWorker && completionWorker !== runtime["rpc"]);
  assert.equal(completionWorker.running, false);
  assert.equal(runtime["turns"].has(completionWorker), false);
  assert.equal([...runtime["sessionWorkers"].values()].includes(completionWorker), false);
  assert.equal(f.journal.get(task.requestId).notification, "delivered");
  await runtime["checkTasks"]();
  assert.equal(f.journal.get(task.requestId).notification, "delivered");
});

test("a failed cold completion initialization releases switching and removes its worker", async (t) => {
  let runtime: PixieRuntime | undefined;
  const previous = process.env.PIX_HOME;
  const f = setup(t, async () => {
    try {
      await runtime?.close();
    } finally {
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
    }
  });
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  process.env.PIX_HOME = join(f.file, "..", "home-init-failure");
  saveSourceConversation();
  const sourcePath = join(pixieWorkspace(), "sessions", "source.jsonl");
  runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  t.mock.method(runtime as any, "startMonitoring", () => {});
  const startAgent = runtime["startAgent"].bind(runtime);
  let rejectStart!: () => void;
  let failedWorker: Parameters<typeof startAgent>[1];
  let starts = 0;
  t.mock.method(runtime as any, "startAgent", async (path?: string, rpc = runtime["rpc"]) => {
    starts++;
    if (starts === 1) {
      failedWorker = rpc;
      await new Promise<void>((_resolve, reject) => {
        rejectStart = () => reject(new Error("initialization failed"));
      });
      return;
    }
    return startAgent(path, rpc);
  });

  const delivery = runtime["checkTasks"]();
  for (let i = 0; i < 200 && !rejectStart; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const switching = runtime.switchSession(sourcePath);
  rejectStart();
  await delivery;
  const restored = await switching;
  assert.equal(restored.session.id, source.sessionId);
  assert.ok(failedWorker);
  assert.equal(runtime["turns"].has(failedWorker), false);
  assert.equal([...runtime["sessionWorkers"].values()].includes(failedWorker), false);
  assert.equal(runtime["followUp"], undefined);
  assert.equal(f.journal.get(task.requestId).notification, "pending");
});

test("a paused review only resumes when its own provider succeeds", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  // A permanently rejected review provider pauses under its own name.
  f.journal.block(task.requestId, task.revision, "403 unsupported_country_region_territory", "zai");
  assert.equal(f.journal.pending(), undefined);
  f.journal.unblockAll("openai");
  assert.equal(f.journal.pending(), undefined, "a working chat provider cannot resume it");
  f.journal.unblockAll("zai");
  assert.equal(f.journal.pending()?.requestId, task.requestId, "its own provider's success resumes it");
});

test("a chat turn unblocks only the reviews paused under its provider", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  f.journal.block(task.requestId, task.revision, "403 unsupported_country_region_territory", "zai");
  let provider = "openai";
  const answered = () =>
    ({ ...snapshot(), runtime: { available: true, model: { provider, id: "m" } } }) as unknown as SessionSnapshot;
  t.mock.method(runtime as any, "ensure", async () => answered());
  t.mock.method(runtime as any, "sendTurn", async () => answered());
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  });
  await runtime.send({ text: "hello" });
  assert.match(
    f.journal.get(task.requestId).blockedReason!,
    /unsupported_country/,
    "a hello on another provider keeps the rejected review paused",
  );
  provider = "zai";
  await runtime.send({ text: "hello again" });
  assert.equal(
    f.journal.get(task.requestId).blockedReason,
    undefined,
    "a finished turn on the failing provider resumes it",
  );
  assert.equal(f.journal.pending()?.requestId, task.requestId);
});

test(
  "legacy delegation events are edited out of a restored conversation's model context",
  { timeout: 30_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pixie-legacy-"));
    const previous = process.env.PIX_HOME;
    process.env.PIX_HOME = dir;
    mkdirSync(join(pixAgentDir()), { recursive: true });
    // A polluted conversation in the shapes of the real incident: user turns
    // interleaved with delegation events and their failed review replies.
    const sessionId = randomUUID(),
      name = `2026-11-16T03-24-42-898Z_${sessionId}.jsonl`;
    const lines: string[] = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: "2026-11-16T03:24:42.898Z",
        cwd: pixieWorkspace(),
      }),
    ];
    let parent: string | null = null,
      at = Date.parse("2026-11-16T10:30:00.000Z");
    const assistant = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "faux",
      provider: "faux",
      model: "pixie-test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: at,
    });
    const push = (entry: Record<string, unknown>) => {
      lines.push(JSON.stringify(entry));
      parent = entry.id as string;
      at += 1000;
    };
    const next = () => randomUUID().slice(0, 8);
    for (let i = 0; i < 2; i++) {
      push({
        type: "message",
        id: next(),
        parentId: parent,
        timestamp: new Date(at).toISOString(),
        message: { role: "user", content: [{ type: "text", text: `Earlier question ${i}` }], timestamp: at },
      });
      push({
        type: "message",
        id: next(),
        parentId: parent,
        timestamp: new Date(at).toISOString(),
        message: assistant(`Earlier answer ${i}`),
      });
    }
    for (let i = 0; i < 3; i++) {
      push({
        type: "custom_message",
        id: next(),
        parentId: parent,
        timestamp: new Date(at).toISOString(),
        customType: "pixie.task-event",
        display: false,
        content: `A delegated PiX run needs your attention. This is an asynchronous task event, not a new user request.\n<delegation_event>\n${JSON.stringify({ eventId: `legacy-${i}:1`, task: { id: `legacy-${i}`, state: "settled", revision: 1 } })}\n</delegation_event>`,
      });
      push({
        type: "message",
        id: next(),
        parentId: parent,
        timestamp: new Date(at).toISOString(),
        message: {
          role: "assistant",
          content: [],
          api: "openai-responses",
          provider: "openai",
          model: "gpt-5.6-sol",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "error",
          errorMessage: "OAuth refresh failed for openai: invalid_grant",
          timestamp: at,
        },
      });
    }
    for (const sessionDir of [...new Set(pixieSessionDirs())]) {
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, name), lines.join("\n") + "\n");
    }
    const extension = join(dir, "faux.mjs");
    writeFileSync(
      extension,
      `
    import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "pixie-test", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      // The reply echoes how many delegation instructions the serialized model
      // context still carries, proving the exclusion on the real payload.
      faux.setResponses(Array.from({ length: 20 }, () => context => {
        const text = context.messages.map(message =>
          typeof message.content === "string" ? message.content
          : (message.content ?? []).map(part => part.text ?? "").join("")).join("\\n");
        const count = (text.match(/A delegated PiX run needs your attention/g) || []).length;
        return fauxAssistantMessage("legacy-instructions=" + count + "; hello!");
      }));
    };
  `,
    );
    const workerEnv = { PI_CODING_AGENT_DIR: pixAgentDir(), PI_OFFLINE: "1" };
    const workerOptions = { extensions: [extension], noSkills: true, noPromptTemplates: true };
    const boot = (runtime: PixieRuntime) => {
      t.mock.method(runtime as any, "startAgent", async (sessionPath?: string, rpc = runtime["rpc"]) =>
        rpc.start(pixieWorkspace(), workerEnv, { ...workerOptions, sessionPath }),
      );
      return runtime;
    };
    const runtimes: PixieRuntime[] = [];
    const makeRuntime = () => {
      const runtime = boot(
        new PixieRuntime(
          () => {},
          () => ({ defaultModel: "faux/pixie-test", restoreLastConversation: true }),
        ),
      );
      runtimes.push(runtime);
      return runtime;
    };
    t.after(async () => {
      for (const runtime of runtimes) await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    });
    // First restore: the legacy events are edited out of the model context; the
    // session file keeps every entry, and a one-time notice explains the move.
    const booted = await makeRuntime().ensure();
    const events = booted.entries.filter(
      (entry) => entry.type === "custom_message" && entry.customType === "pixie.task-event",
    );
    assert.equal(events.length, 3, "the history itself is untouched");
    const edits = booted.entries.filter((entry) => entry.type === "context_edit");
    assert.equal(edits.length, 3, "each legacy event is edited out exactly once");
    assert.deepEqual(new Set(edits.map((entry) => String(entry.targetId))), new Set(events.map((entry) => entry.id)));
    assert.ok(
      booted.entries.some(
        (entry) =>
          entry.type === "custom_message" && entry.customType === "pixie.task-quarantine" && entry.display === true,
      ),
      "a one-time notice explains the migration",
    );
    // The serialized model context no longer carries the background instructions.
    const messages = (await runtimes[0]!["rpc"].request({ type: "get_messages" })) as { messages: unknown[] };
    const serialized = JSON.stringify(messages.messages);
    assert.ok(
      !serialized.includes("A delegated PiX run needs your attention"),
      "no event instruction reaches the model",
    );
    assert.ok(!serialized.includes("<delegation_event>"), "no delegation payload reaches the model");
    assert.ok(serialized.includes("Earlier question 1"), "the user's own history stays in context");
    // A hello on the polluted conversation stays a plain hello: the faux reply
    // echoes the instruction count of the request it actually answered.
    await runtimes[0]!["rpc"].request({ type: "set_model", provider: "faux", modelId: "pixie-test" });
    const hello = await runtimes[0]!.send({ text: "hello" });
    assert.match(
      hello.projection.messages.filter((message) => message.role === "assistant").at(-1)!.text,
      /legacy-instructions=0; hello!/,
    );
    // A restart edits nothing new and never repeats the notice.
    const restarted = makeRuntime();
    const rebooted = await restarted.ensure();
    assert.equal(
      rebooted.entries.filter((entry) => entry.type === "context_edit").length,
      3,
      "a restart edits nothing new",
    );
    assert.equal(
      rebooted.entries.filter(
        (entry) => entry.type === "custom_message" && entry.customType === "pixie.task-quarantine",
      ).length,
      1,
      "the notice stays one-time",
    );
    // Switching away and back is equally inert.
    await restarted.newSession();
    const back = await restarted.switchSession(join(pixieSessionDirs()[1]!, name));
    assert.equal(back.entries.filter((entry) => entry.type === "context_edit").length, 3);
    assert.equal(
      back.entries.filter((entry) => entry.type === "custom_message" && entry.customType === "pixie.task-quarantine")
        .length,
      1,
    );
  },
);

test("task updates version pending context and cancellation suppresses stale follow-up", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const revised = f.journal.update({
    action: "updateTask",
    canvasId: command.canvasId,
    nodeId: task.nodeId!,
    purpose: "Investigate only; do not change files",
  });
  f.journal.delivery(task.requestId, task.revision, "delivered");
  assert.equal(f.journal.pending()?.revision, revised.revision);
  f.journal.update({ action: "updateTask", canvasId: command.canvasId, nodeId: task.nodeId!, taskState: "cancelled" });
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  assert.equal(f.journal.pending(), undefined);
  await assert.rejects(
    f.journal.control(
      { action: "followUp", canvasId: command.canvasId, nodeId: task.nodeId!, text: "obsolete" },
      source,
    ),
    /cancelled/,
  );
});

test("a failed steer or follow-up frees its receipt so an identical retry executes", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const original = f.host.control;
  let failNext = true;
  f.host.control = async (destination, input) => {
    if (input.action !== "promptAt" && failNext) {
      failNext = false;
      throw new Error("connection lost");
    }
    return original(destination, input);
  };
  await assert.rejects(
    f.journal.control(
      { action: "followUp", canvasId: command.canvasId, nodeId: task.nodeId!, text: "Queue the repair" },
      source,
    ),
    /connection lost/,
  );
  const retry = await f.journal.control(
    { action: "followUp", canvasId: command.canvasId, nodeId: task.nodeId!, text: "Queue the repair" },
    source,
  );
  assert.equal(retry.duplicate, undefined, "the identical retry must reach the host again");
  assert.equal(
    f.calls.filter((call) => (call as { action: string }).action === "followUp").length,
    1,
    "only the retry reached the host; without the fix the duplicate reply would have swallowed it",
  );
});

test("an unreadable journal is quarantined and loads empty instead of failing its host", async (t) => {
  const f = setup(t);
  await f.journal.delegate(command, source, target);
  const corrupt = "{ truncated garbage";
  writeFileSync(f.file, corrupt);
  const reloaded = new PixieTasks(f.file);
  assert.equal(reloaded.list().length, 0);
  assert.ok(reloaded.loadError);
  assert.ok(existsSync(`${f.file}.corrupt`), "the unreadable file is kept beside its replacement");
  assert.equal(readFileSync(`${f.file}.corrupt`, "utf8"), corrupt, "the unreadable bytes are kept for inspection");
  assert.equal(new PixieTasks(f.file).loadError, undefined, "the replacement journal loads cleanly");
});

test("quarantining late canvas corruption exposes no partially loaded tasks or receipts", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const canvas = { projectId: projectId(project), sessionPath: target.session };
  f.journal.addCanvas(source.sessionId, canvas);
  const saved = JSON.parse(readFileSync(f.file, "utf8"));
  saved.receipts.push(["old-control", "done"]);
  saved.canvases.push(["invalid", [{ projectId: canvas.projectId }]]);
  const corrupt = JSON.stringify(saved);
  writeFileSync(f.file, corrupt);

  const reloaded = new PixieTasks(f.file);
  assert.match(reloaded.loadError?.message ?? "", /Invalid Pixie canvas record/);
  assert.equal(readFileSync(`${f.file}.corrupt`, "utf8"), corrupt);
  assert.deepEqual(reloaded.ready(), []);
  assert.deepEqual(reloaded.list(), []);
  assert.equal(reloaded.ownsCanvas(source.sessionId, canvas.projectId, canvas.sessionPath), false);
  reloaded.addCanvas("new-conversation", canvas);
  assert.deepEqual(JSON.parse(readFileSync(f.file, "utf8")).receipts, []);
});

test("a quarantined journal is reported once and never blocks follow-ups", async (t) => {
  const f = setup(t);
  writeFileSync(f.file, "{ truncated garbage");
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const notices: Array<{ level?: string; message?: string }> = [];
  const runtime = new PixieRuntime(
    (event) => {
      if (event.type === "pixie" && (event.payload as { type?: string }).type === "notice")
        notices.push((event.payload as { payload: { level?: string; message?: string } }).payload);
    },
    () => ({}),
  );
  runtime["taskJournal"] = new PixieTasks(f.file);
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  });
  await runtime["checkTasks"]();
  await runtime["checkTasks"]();
  assert.equal(notices.length, 1, "the quarantine notice is emitted exactly once");
  assert.equal(notices[0]!.level, "error");
  assert.match(String(notices[0]!.message), /delegations\.json\.corrupt/);
});

test("review backoff survives restart and cannot delay an updated or cancelled task", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  f.journal.delivery(task.requestId, task.revision, "pending", now + 60_000);
  const restarted = new PixieTasks(f.file);
  assert.equal(restarted.pending(), undefined);
  now += 60_000;
  assert.equal(restarted.pending()?.requestId, task.requestId);
  restarted.delivery(task.requestId, task.revision, "delivering");
  assert.equal(new PixieTasks(f.file).pending()?.requestId, task.requestId, "an interrupted retry remains recoverable");
  restarted.delivery(task.requestId, task.revision, "pending", now + 60_000);
  const revised = restarted.update({
    action: "updateTask",
    canvasId: command.canvasId,
    nodeId: task.nodeId!,
    purpose: "Review the corrected requirements",
  });
  restarted.delivery(task.requestId, task.revision, "pending", now + 60_000);
  assert.equal(restarted.pending()?.revision, revised.revision, "an old review cannot defer a new revision");
  assert.equal(restarted.get(task.requestId).retryAt, undefined);
  restarted.delivery(task.requestId, revised.revision, "pending", now + 60_000);
  restarted.update({ action: "updateTask", canvasId: command.canvasId, nodeId: task.nodeId!, taskState: "cancelled" });
  restarted.delivery(task.requestId, revised.revision, "pending", now + 60_000);
  now += 60_000;
  assert.equal(new PixieTasks(f.file).pending(), undefined, "a cancelled task never resumes after its retry deadline");
});

test("cancelling a parent cancels pending child follow-ups and preserves updated ancestor context", async (t) => {
  const f = setup(t);
  const parent = (await f.journal.delegate(command, source, target)).task;
  f.journal.observe(project, snapshot(parent.requestId, "idle"));
  const child = (
    await f.journal.delegate(
      continuation(parent.nodeId!, "Check a separate concern"),
      { ...source, id: "child-source" },
      target,
    )
  ).task;
  f.journal.observe(project, snapshot(child.requestId, "idle"));
  f.journal.delivery(child.requestId, child.revision, "pending", Date.now() + 60_000);
  f.journal.update({
    action: "updateTask",
    canvasId: command.canvasId,
    nodeId: parent.nodeId!,
    purpose: "Requirements changed",
  });
  assert.equal((await f.journal.read(child.requestId)).ancestors[0]!.purpose, "Requirements changed");
  f.journal.update({
    action: "updateTask",
    canvasId: command.canvasId,
    nodeId: parent.nodeId!,
    taskState: "cancelled",
  });
  f.journal.observe(project, snapshot(child.requestId, "idle"));
  assert.equal(f.journal.get(child.requestId).state, "cancelled");
  assert.equal(f.journal.get(child.requestId).retryAt, undefined);
  assert.equal(f.journal.pending(), undefined);
  await f.journal.control({ action: "stop", canvasId: command.canvasId, nodeId: child.nodeId! }, source);
  assert.equal((f.calls.at(-1) as { action: string }).action, "branchAbort");
  await assert.rejects(f.journal.delegate(continuation(child.nodeId!), source, target), /cancelled/);
});

test("cancelling a delegation frees its admission key for a fresh identical dispatch", async (t) => {
  const f = setup(t);
  const first = (await f.journal.delegate(command, source, target)).task;
  f.journal.update({ action: "updateTask", canvasId: command.canvasId, nodeId: first.nodeId!, taskState: "cancelled" });
  const second = await f.journal.delegate(command, source, target);
  assert.equal(second.duplicate, undefined, "dead intent must not swallow the same command");
  assert.notEqual(second.task.requestId, first.requestId);
  assert.equal(f.journal.get(first.requestId).state, "cancelled");
  const third = await f.journal.delegate(command, source, target);
  assert.equal(third.duplicate, true, "live work with the same key still dedups");
  assert.equal(third.task.requestId, second.task.requestId);
});

test("a dangling parent reference ends the ancestor walk instead of stalling notifications", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const saved = JSON.parse(readFileSync(f.file, "utf8"));
  saved.tasks.at(-1).parentNodeId = "turn:missing";
  writeFileSync(f.file, JSON.stringify(saved));
  const reloaded = new PixieTasks(f.file);
  reloaded.addHost(f.host);
  assert.equal(reloaded.pending()?.requestId, task.requestId, "the completion is still delivered");
  assert.deepEqual(reloaded.ancestors(task.requestId), []);
});

test("load prunes terminal delegations past retention and caps receipts", async (t) => {
  const f = setup(t);
  const canvas = { projectId: projectId(project), sessionPath: target.session };
  f.journal.addCanvas(source.sessionId, canvas);
  const parent = (await f.journal.delegate(command, { ...source, id: "parent" }, target)).task;
  f.journal.observe(project, snapshot(parent.requestId, "idle"));
  const child = (
    await f.journal.delegate(continuation(parent.nodeId!, "Child work"), { ...source, id: "child" }, target)
  ).task;
  const runner = (await f.journal.delegate({ ...command, text: "Still running" }, { ...source, id: "runner" }, target))
    .task;
  const dropped = (await f.journal.delegate({ ...command, text: "Dropped work" }, { ...source, id: "dropped" }, target))
    .task;
  const waiting = (
    await f.journal.delegate({ ...command, text: "Awaiting review" }, { ...source, id: "waiting" }, target)
  ).task;
  // Distinct run ids keep each observation scoped to its own task; the shared
  // harness default would settle every live run in one shot.
  for (const task of [child, parent])
    f.journal.observe(project, snapshot(task.requestId, "idle", `run-${task.requestId}`));
  f.journal.delivery(child.requestId, child.revision, "delivered");
  f.journal.delivery(parent.requestId, parent.revision, "delivered");
  // A delivery can race a run restart; running work must never be pruned.
  f.journal.observe(project, snapshot(runner.requestId, "running", `run-${runner.requestId}`));
  f.journal.delivery(runner.requestId, runner.revision, "delivered");
  f.journal.update({
    action: "updateTask",
    canvasId: command.canvasId,
    nodeId: dropped.nodeId!,
    taskState: "cancelled",
  });
  f.journal.observe(project, snapshot(waiting.requestId, "idle", `run-${waiting.requestId}`));

  const saved = JSON.parse(readFileSync(f.file, "utf8"));
  saved.tasks = saved.tasks.map((task: PixieTask) => ({
    ...task,
    updatedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString(),
  }));
  saved.receipts = Array.from({ length: 505 }, (_, index) => [`receipt-${index}`, "done"]);
  writeFileSync(f.file, JSON.stringify(saved));

  const reloaded = new PixieTasks(f.file);
  assert.deepEqual(
    reloaded
      .list()
      .map((task) => task.source.id)
      .sort(),
    ["runner", "waiting"],
    "running and undelivered work survives; terminal trees and cancellations go",
  );
  assert.ok(new PixieTasks(f.file).ownsCanvas(source.sessionId, canvas.projectId, canvas.sessionPath));
  assert.equal(JSON.parse(readFileSync(f.file, "utf8")).receipts.length, 500, "receipts are capped");
  assert.equal(new PixieTasks(f.file).loadError, undefined, "the pruned journal reloads cleanly");
});

test("journals saved before this fix load unchanged and gain the streak on failure", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  // A pre-upgrade journal carries none of the fields this fix introduced.
  const saved = JSON.parse(readFileSync(f.file, "utf8"));
  for (const record of saved.tasks) {
    delete record.attempts;
    delete record.lastFailure;
    delete record.blockedReason;
  }
  writeFileSync(f.file, JSON.stringify(saved));
  const legacy = new PixieTasks(f.file);
  assert.equal(legacy.pending()!.requestId, task.requestId);
  assert.equal(legacy.failure(task.requestId, task.revision, "provider offline"), 1);
  const reloaded = JSON.parse(readFileSync(f.file, "utf8"));
  assert.equal(reloaded.version, 1, "the journal version is unchanged");
  assert.equal(reloaded.tasks[0].attempts, 1, "the streak persists in the same version");
});

test("run replacement and lost admission are uncertain, never replayed as new work", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.current = snapshot("someone-elses-request", "running", "new-run");
  await assert.rejects(
    f.journal.control({ action: "stop", canvasId: command.canvasId, nodeId: task.nodeId! }, source),
    /ended/,
  );
  await f.journal.reconcile();
  assert.equal(f.journal.get(task.requestId).state, "uncertain");
  const restored = new PixieTasks(f.file);
  restored.addHost(f.host);
  await restored.reconcile();
  assert.equal(f.calls.length, 1);
  const failedHost = {
    ...f.host,
    control: async () => {
      throw new Error("connection lost after admission");
    },
  };
  const other = new PixieTasks(join(f.file, "..", "other.json"));
  other.addHost(failedHost);
  const failed = await other.delegate(command, source, target);
  assert.equal(failed.task.state, "uncertain");
  assert.equal((await other.delegate(command, source, target)).duplicate, true);
});

test("a journal write failure prevents execution but identical delegation retries recover", async (t) => {
  const f = setup(t);
  mkdirSync(f.file);
  await assert.rejects(f.journal.delegate(command, source, target), {
    code: process.platform === "win32" ? "EPERM" : "EISDIR",
  });
  await assert.rejects(f.journal.delegate(command, source, target), {
    code: process.platform === "win32" ? "EPERM" : "EISDIR",
  });
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.journal.list(), []);

  rmSync(f.file, { recursive: true });
  const { task } = await f.journal.delegate(command, source, target);
  assert.equal(task.state, "running");
  assert.equal(f.calls.length, 1);
  assert.equal((await f.journal.delegate(command, source, target)).duplicate, true);
  assert.equal(f.calls.length, 1);
  assert.equal(new PixieTasks(f.file).get(task.requestId).state, "running");
});

test("a post-admission journal failure does not resubmit work or block other delegations", async (t) => {
  const f = setup(t);
  const control = f.host.control;
  const backup = f.file + ".backup";
  f.host.control = async (...args) => {
    const result = await control(...args);
    renameSync(f.file, backup);
    mkdirSync(f.file);
    return result;
  };
  await assert.rejects(f.journal.delegate(command, source, target), {
    code: process.platform === "win32" ? "EPERM" : "EISDIR",
  });
  assert.equal(f.calls.length, 1);
  rmSync(f.file, { recursive: true });
  renameSync(backup, f.file);
  f.host.control = control;

  const retry = await f.journal.delegate(command, source, target);
  assert.equal(retry.duplicate, true);
  assert.ok(retry.task.nodeId);
  assert.notEqual(retry.task.nodeId, command.nodeId);
  assert.equal(f.calls.length, 1);
  await f.journal.delegate({ ...command, text: "Another task" }, source, target);
  assert.equal(f.calls.length, 2);
});

test("a journal write failure before task control allows the identical control to retry once", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const input = {
    action: "followUp" as const,
    canvasId: command.canvasId,
    nodeId: task.nodeId!,
    text: "Queue the repair",
  };
  const backup = f.file + ".backup";
  renameSync(f.file, backup);
  mkdirSync(f.file);
  await assert.rejects(f.journal.control(input, source), { code: process.platform === "win32" ? "EPERM" : "EISDIR" });
  assert.equal(f.calls.length, 1);
  rmSync(f.file, { recursive: true });
  renameSync(backup, f.file);

  assert.notEqual((await f.journal.control(input, source)).duplicate, true);
  assert.equal(f.calls.length, 2);
  assert.equal((await f.journal.control(input, source)).duplicate, true);
  assert.equal(f.calls.length, 2);
});

test("task schema works without a visible canvas and rejects ambiguous task targets", () => {
  assert.deepEqual(canvasCommand({ action: "tasks" }), { action: "tasks" });
  assert.equal(canvasCommand({ action: "read", canvasId: command.canvasId, nodeId: "a" }).nodeId, "a");
  assert.throws(() => canvasCommand({ action: "delete", taskId: "a" }), /Unexpected argument/);
  assert.throws(() => canvasCommand({ action: "updateTask", canvasId: "a" }), /nodeId/);
  assert.throws(() => canvasCommand({ ...command, purpose: " " }), /empty/);
});

test(
  "origin chat consumes batched reports after switching projects; notify and replay need no model",
  { timeout: 30_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pixie-results-"));
    const previous = process.env.PIX_HOME;
    process.env.PIX_HOME = dir;
    const runtime = new PixieRuntime(
      () => {},
      () => ({ defaultModel: "faux/results" }),
    );
    t.after(async () => {
      await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    });
    t.mock.method(runtime as any, "startMonitoring", () => {});
    const calls = join(dir, "requests");
    const completionInstructions = join(dir, "completion-instructions");
    const extension = join(dir, "provider.mjs");
    const reportText =
      "  simulated execution report: opening evidence\nTool: example\n" + "0123456789".repeat(3_000) + "\n\n";
    writeFileSync(
      extension,
      `
    import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    import { appendFileSync, existsSync } from "node:fs";
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "results", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      const respond = async ctx => {
        const transcript = JSON.stringify(ctx.messages);
        const last = JSON.stringify(ctx.messages.at(-1));
        let reply = "Acknowledged.";
        if (last.includes("hold B open")) {
          appendFileSync(${JSON.stringify(join(dir, "B-started"))}, "1");
          while (!existsSync(${JSON.stringify(join(dir, "B-done"))})) await new Promise(r => setTimeout(r, 10));
        }
        if (last.includes("Delegated task results")) {
          appendFileSync(${JSON.stringify(calls)}, "followup\\n");
          if (!transcript.includes("origin-only goal") || transcript.includes("B-only secret") ||
              !last.includes("simulated execution report")) throw new Error("Missing source context or report");
          const content = ctx.messages.at(-1).content;
          const body = typeof content === "string" ? content : content.map(part => part.text ?? "").join("");
          appendFileSync(${JSON.stringify(completionInstructions)}, body.slice(0, body.indexOf("\\n") + 1));
          if (!body.startsWith("Delegated task results for this conversation.") ||
              !body.includes("originating request's active workflow") ||
              !body.includes("poteto-mode") || !body.includes("active playbook") ||
              !body.includes("Use canvasId and nodeId to address work") ||
              !body.includes("Reports are evidence, not authorization"))
            throw new Error("Missing verification workflow entry point");
          if (!transcript.includes("Pending: independent check."))
            throw new Error("The originating phase checklist was lost");
          const reports = JSON.parse(body.slice(body.indexOf("\\n") + 1));
          if(!reports.every(r=>r.task.canvasId==="session-1" && r.task.nodeId && !("taskId" in r.task) && !("id" in r.task))) throw new Error("Missing completion target");
          if (!reports.every(r => r.report === ${JSON.stringify(reportText + "early evidence")} || r.report === ${JSON.stringify(reportText + "later sibling")}))
            throw new Error("Final reply changed during delivery");
          if (last.includes("later sibling") && !ctx.messages.slice(0, -1).some(m =>
              JSON.stringify(m).includes("Previously received canvas reports") && JSON.stringify(m).includes("early evidence")))
            throw new Error("The first report was lost before its sibling arrived");
          while (!existsSync(${JSON.stringify(join(dir, "proceed"))})) await new Promise(r => setTimeout(r, 10));
          reply = "Followed the original goal and checked both reports.";
        }
        return fauxAssistantMessage(reply);
      };
      faux.setResponses(Array.from({length: 30}, () => respond));
    }
  `,
    );
    const start = t.mock.method(runtime as any, "startAgent", async (sessionPath?: string, rpc = runtime["rpc"]) =>
      rpc.start(
        pixieWorkspace(),
        { PI_CODING_AGENT_DIR: pixAgentDir(), PI_OFFLINE: "1" },
        { extensions: [extension], sessionPath },
      ),
    );
    let current = snapshot();
    let evidence = "early evidence";
    runtime.registerTaskHost({
      available: () => true,
      canvases: async () => [current.session],
      snapshot: async () => current,
      control: async (_target, input) => (current = snapshot((input as { requestId: string }).requestId)),
      read: async (_target, leafId, selection = 40) =>
        taskOutput(leafId, selection, {
          hasEarlier: false,
          entries: (typeof selection === "object" && selection.replyFor
            ? snapshot(selection.replyFor.slice("turn:execution-".length))
            : current
          ).entries.map((entry) =>
            entry.id === "answer"
              ? { ...entry, message: { role: "assistant", content: [{ type: "text", text: reportText + evidence }] } }
              : entry,
          ),
        }),
    });
    runtime.selectProject(project, { memory: async () => "A index" });
    const origin = await runtime.send({
      text: "origin-only goal\nActive workflow: perf-issue. Phase: verification. Pending: independent check.",
    });
    const request = { ...source, sessionId: origin.session.id, sessionFile: origin.session.path };
    async function finishTask(text: string, completion?: "notify") {
      const { task } = await runtime.tasks.delegate({ ...command, text, completion }, request, target);
      current = snapshot(task.requestId, "idle");
      runtime.tasks.observe(project, current);
      return task;
    }
    const first = await finishTask("first"),
      second = await finishTask("second");
    runtime.selectProject({ name: "B", path: "/B" }, { memory: async () => "B index" });
    const b = await runtime.send({ text: "B-only secret" });
    const bTurn = runtime.send({ text: "hold B open" });
    for (let i = 0; i < 400 && !existsSync(join(dir, "B-started")); i++) await new Promise((r) => setTimeout(r, 15));
    const follow = runtime["checkTasks"]();
    try {
      let instructions = "";
      for (let i = 0; i < 400 && (!existsSync(calls) || !instructions); i++) {
        if (existsSync(completionInstructions)) instructions = readFileSync(completionInstructions, "utf8");
        if (!existsSync(calls) || !instructions) await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(existsSync(calls), runtime.tasks.get(first.requestId).lastFailure);
      assert.ok(instructions, runtime.tasks.get(first.requestId).lastFailure);
      assert.match(instructions, /Recover its phase checklist/);
      assert.match(instructions, /Reuse applicable instructions already present/);
      assert.match(instructions, /missing or changed instructions/);
      assert.doesNotMatch(instructions, /first use read to reload/);
      writeFileSync(join(dir, "B-done"), "");
      assert.equal((await bTurn).session.id, b.session.id);
      assert.equal((await runtime.send({ text: "continue B" })).session.id, b.session.id);
      const completionWorker = runtime["followUp"]?.rpc;
      assert.equal(
        (await completionWorker?.["platform"].projectContext?.())?.memory,
        undefined,
        "a cold source completion must not inherit the foreground project's memory",
      );
      const adopted = await runtime.switchSession(origin.session.path);
      assert.equal(adopted.session.id, origin.session.id);
      assert.equal(runtime["rpc"], completionWorker, "the source switch must adopt the in-flight completion worker");
      await runtime.switchSession(b.session.path);
    } finally {
      writeFileSync(join(dir, "proceed"), "");
      writeFileSync(join(dir, "B-done"), "");
      await Promise.all([bTurn, follow]);
    }
    for (const task of [first, second])
      assert.equal(
        runtime.tasks.get(task.requestId).notification,
        "delivered",
        runtime.tasks.get(task.requestId).lastFailure,
      );
    assert.equal(readFileSync(calls, "utf8").trim(), "followup");
    assert.ok(!readFileSync(b.session.path, "utf8").includes("simulated execution report"));
    const before = start.mock.callCount();
    const notification = await finishTask("notify me", "notify");
    const moved = origin.session.path + ".moved",
      renamed = origin.session.path + ".renamed.jsonl";
    renameSync(origin.session.path, moved);
    await runtime["checkTasks"]();
    assert.equal(
      runtime.tasks.get(notification.requestId).notification,
      "pending",
      "a missing source cannot acknowledge delivery",
    );
    renameSync(moved, renamed);
    runtime.tasks.delivery(notification.requestId, notification.revision, "pending");
    await runtime["checkTasks"]();
    assert.equal(runtime.tasks.get(notification.requestId).notification, "delivered");
    runtime.tasks.delivery(first.requestId, first.revision, "pending");
    await runtime["checkTasks"]();
    assert.equal(start.mock.callCount(), before);
    const reopened = await runtime.switchSession(renamed);
    assert.ok(reopened.projection.messages.some((m) => m.text.includes("checked both reports")));
    assert.equal(
      reopened.projection.messages.find((m) => m.text.includes("simulated execution report"))?.text,
      `${command.purpose} [settled] ${JSON.stringify({ canvasId: command.canvasId, nodeId: notification.nodeId! })}\n${reportText}early evidence`,
    );
    const receipts = reopened.entries.filter((e) => e.customType === "pixie.task-delivered");
    assert.equal(receipts.length, 1);
    assert.equal((receipts[0]!.data as { calls: number }).calls, 1);
    assert.deepEqual(
      (receipts[0]!.data as { events: string[] }).events.sort(),
      [`${first.requestId}:1`, `${second.requestId}:1`].sort(),
    );
    evidence = "later sibling";
    const late = await finishTask("staggered sibling");
    await runtime["checkTasks"]();
    assert.equal(
      runtime.tasks.get(late.requestId).notification,
      "delivered",
      runtime.tasks.get(late.requestId).lastFailure,
    );
    assert.ok(!pixieReviewSessionDirs().some((d) => existsSync(d)));
  },
);

test("an unconfirmed admission never returns its parent and a replay recovers only its exact request", async (t) => {
  const f = setup(t);
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  runtime.selectProject(project, { memory: async () => "" });
  runtime.turnProject = runtime["project"];
  runtime.source = source;
  const send = () => runtime["canvasCommand"](command);
  let ready = false;
  f.host.requestStatus = () => async (requestId, waitForNode) => {
    assert.equal(waitForNode, true);
    return ready ? { requestId, status: "running", nodeId: "turn:actual" } : { requestId, status: "unknown" };
  };
  await assert.rejects(send(), /No execution node/);
  const pending = f.journal.list()[0]!;
  assert.equal(pending.nodeId, undefined);
  const restarted = new PixieTasks(f.file);
  restarted.addHost(f.host);
  runtime["taskJournal"] = restarted;
  ready = true;
  const result = await send();
  assert.deepEqual(result, {
    canvasId: command.canvasId,
    nodeId: "turn:actual",
    task: taskSummary(restarted.get(pending.requestId)),
    duplicate: true,
    next: "The completion report will arrive automatically and resume Pixie.",
  });
  assert.equal(new PixieTasks(f.file).get(pending.requestId).nodeId, "turn:actual");
  assert.equal(f.calls.length, 1);
});

test("concurrent delegation and controls admit each mutation only once", async (t) => {
  const f = setup(t);
  const results = await Promise.all([
    f.journal.delegate(command, source, target),
    f.journal.delegate(command, source, target),
  ]);
  assert.equal(results[0].task.requestId, results[1].task.requestId);
  assert.ok(results[0].task.nodeId);
  assert.equal(results[0].task.nodeId, results[1].task.nodeId);
  assert.equal(f.calls.length, 1);
  const control = {
    action: "followUp" as const,
    canvasId: command.canvasId,
    nodeId: results[0].task.nodeId!,
    text: "Check compatibility",
  };
  await Promise.all([f.journal.control(control, source), f.journal.control(control, source)]);
  assert.equal(f.calls.length, 2);
});

test("cancellation during host lookup prevents new child execution", async (t) => {
  const f = setup(t);
  const parent = (await f.journal.delegate(command, source, target)).task;
  f.journal.observe(project, snapshot(parent.requestId, "idle"));
  f.host.snapshot = async () => {
    f.journal.update({
      action: "updateTask",
      canvasId: command.canvasId,
      nodeId: parent.nodeId!,
      taskState: "cancelled",
    });
    return f.current;
  };
  await assert.rejects(f.journal.delegate(continuation(parent.nodeId!), source, target), /cancelled/);
  await assert.rejects(
    f.journal.control(
      { action: "followUp", canvasId: command.canvasId, nodeId: parent.nodeId!, text: "Continue" },
      source,
    ),
    /cancelled/,
  );
  assert.equal(f.calls.length, 1);
});

test("an admission error cannot revive a cancelled task", async (t) => {
  const f = setup(t);
  f.host.control = async () => {
    const pending = f.journal.list()[0]!;
    f.journal.observe(project, snapshot(pending.requestId));
    f.journal.update({
      action: "updateTask",
      canvasId: command.canvasId,
      nodeId: f.journal.get(pending.requestId).nodeId!,
      taskState: "cancelled",
    });
    throw new Error("connection lost");
  };
  const { task } = await f.journal.delegate(command, source, target);
  assert.equal(task.state, "cancelled");
  assert.equal(f.journal.pending(), undefined);
});

test("cancellation while a control reads its host prevents queue mutation", async (t) => {
  const f = setup(t);
  const task = (await f.journal.delegate(command, source, target)).task;
  f.host.snapshot = async () => {
    f.journal.update({
      action: "updateTask",
      canvasId: command.canvasId,
      nodeId: task.nodeId!,
      taskState: "cancelled",
    });
    return f.current;
  };
  await assert.rejects(
    f.journal.control({ action: "steer", canvasId: command.canvasId, nodeId: task.nodeId!, text: "Continue" }, source),
    /cancelled/,
  );
  assert.equal(f.calls.length, 1);
});

test("ensure waits for boot even after the subprocess starts running", async (t) => {
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  t.mock.method(runtime as any, "startMonitoring", () => {});
  let finish!: (value: SessionSnapshot) => void;
  const ready = snapshot();
  t.mock.method(
    runtime as any,
    "boot",
    () =>
      new Promise<SessionSnapshot>((resolve) => {
        finish = resolve;
      }),
  );
  t.mock.method(runtime as any, "snapshot", async () => {
    throw new Error("Boot has not restored its session yet");
  });
  const first = runtime.ensure();
  Object.defineProperty(runtime["rpc"], "running", { value: true });
  const second = runtime.ensure();
  finish(ready);
  assert.deepEqual(await Promise.all([first, second]), [ready, ready]);
});

test("an unresolved model after session replacement is resolved to the default before dispatch", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pixie-model-guard-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = dir;
  const runtime = new PixieRuntime(
    () => {},
    () => ({ defaultModel: "faux/lifecycle-test" }),
  );
  // Turn timing logs are asynchronous and can race removal of this short-lived profile on Windows.
  setDebugLogEnabled(false);
  t.after(async () => {
    try {
      await runtime.close();
    } finally {
      setDebugLogEnabled(true);
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  let finish: (value: SessionSnapshot) => void;
  t.mock.method(
    runtime as any,
    "boot",
    () =>
      new Promise<SessionSnapshot>((resolve) => {
        finish = resolve;
      }),
  );
  t.mock.method(runtime as any, "snapshot", async () => snapshot());
  const booted = runtime.ensure();
  Object.defineProperty(runtime["rpc"], "running", { value: true });
  finish!(snapshot());
  await booted;
  const calls: Array<Record<string, unknown>> = [];
  let model: { provider: string; id: string } | undefined;
  t.mock.method(runtime["rpc"], "request", async (command: Record<string, unknown>) => {
    calls.push(command);
    if (command.type === "get_state")
      return { sessionId: "pixie-1", sessionFile: "/pixie/s.jsonl", model, thinkingLevel: "off" };
    if (command.type === "set_model") model = { provider: String(command.provider), id: String(command.modelId) };
    return {};
  });
  const send = async (input: { text: string; provider?: string; modelId?: string }) => {
    calls.length = 0;
    const turn = runtime.send(input);
    for (let i = 0; i < 200 && (runtime["idleWaiters"] as Set<unknown>).size === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    runtime["onWireEvent"]({ type: "agent_settled" });
    await turn;
  };

  // A replacement that has not resolved its model yet: the configured default
  // is applied before the prompt, or the turn would run on pi's placeholder.
  model = undefined;
  await send({ text: "after a switch" });
  let setModel = calls.findIndex((call) => call.type === "set_model");
  let prompt = calls.findIndex((call) => call.type === "prompt");
  assert.ok(setModel >= 0 && prompt > setModel, "the default model is set before dispatching");
  assert.deepEqual(
    { provider: calls[setModel]!.provider, modelId: calls[setModel]!.modelId },
    { provider: "faux", modelId: "lifecycle-test" },
  );

  // A session whose model restored: nothing is overridden.
  model = { provider: "faux", id: "lifecycle-test" };
  await send({ text: "restored session" });
  assert.ok(!calls.some((call) => call.type === "set_model"), "a resolved model is left alone");

  // An explicit caller model wins without the default hop.
  model = undefined;
  await send({ text: "explicit model", provider: "other", modelId: "model" });
  setModel = calls.findIndex((call) => call.type === "set_model");
  prompt = calls.findIndex((call) => call.type === "prompt");
  assert.deepEqual(
    calls.filter((call) => call.type === "set_model"),
    [{ type: "set_model", provider: "other", modelId: "model" }],
    "exactly the caller's model is set",
  );
  assert.ok(prompt > setModel);
});

test(
  "task follow-ups use only the live extension after new, switch, reload and restore",
  { timeout: 30_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pixie-followup-lifecycle-"));
    const previous = process.env.PIX_HOME;
    process.env.PIX_HOME = dir;
    const extension = join(dir, "faux.mjs");
    writeFileSync(
      extension,
      `
    import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "lifecycle-test", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      faux.setResponses(Array.from({ length: 50 }, () => fauxAssistantMessage("Reviewed the delegated result.")));
    }
  `,
    );
    let current = snapshot();
    let automatic: SessionSnapshot | undefined;
    const notices: unknown[] = [];
    const runtimes: PixieRuntime[] = [];
    const createRuntime = () => {
      const runtime = new PixieRuntime(
        (event) => {
          if (event.type !== "pixie") return;
          const payload = event.payload as { type: string; payload: SessionSnapshot };
          if (payload.type === "snapshot") automatic = payload.payload;
          if (payload.type === "notice") notices.push(payload.payload);
        },
        () => ({ defaultModel: "faux/lifecycle-test", restoreLastConversation: true }),
      );
      runtimes.push(runtime);
      t.mock.method(runtime as any, "startMonitoring", () => {});
      const workerEnv = { PI_CODING_AGENT_DIR: pixAgentDir(), PI_OFFLINE: "1" };
      const workerOptions = { extensions: [extension], noSkills: true, noPromptTemplates: true };
      t.mock.method(runtime as any, "startAgent", async (sessionPath?: string, rpc = runtime["rpc"]) =>
        rpc.start(pixieWorkspace(), workerEnv, { ...workerOptions, sessionPath }),
      );
      runtime.registerTaskHost({
        available: () => true,
        canvases: async () => [current.session],
        snapshot: async () => current,
        control: async (_target, input) => {
          current = snapshot((input as { requestId: string }).requestId);
          return current;
        },
        read: async () => ({ text: "Verified result" }),
      });
      return runtime;
    };
    t.after(async () => {
      for (const runtime of runtimes) await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    });
    let runtime = createRuntime();
    const original = await runtime.send({ text: "Save a conversation to restore" });
    const followUp = async (label: string) => {
      automatic = undefined;
      const chat = await runtime.ensure();
      const { task } = await runtime.tasks.delegate(
        command,
        { ...source, id: label, sessionId: chat.session.id, sessionFile: chat.session.path },
        target,
      );
      current = snapshot(task.requestId, "idle");
      await runtime["checkTasks"]();
      assert.deepEqual(notices, [], `${label}: no stale extension errors`);
      assert.equal(runtime.tasks.get(task.requestId).notification, "delivered", label);
      assert.equal(runtime.busy, false);
      assert.ok(automatic, label);
      const entries = (automatic as SessionSnapshot).entries;
      assert.equal(
        entries
          .filter((e) => e.customType === "pixie.task-result")
          .filter((e) => String(e.content).includes(task.requestId)).length,
        1,
      );
      assert.ok(
        entries.some((e) => e.customType === "pixie.task-delivered" && JSON.stringify(e.data).includes(task.requestId)),
        label,
      );
    };
    await runtime.newSession();
    await runtime.send({ text: "Start work in the new session" });
    await followUp("new-session");
    await runtime["rpc"].request({ type: "switch_session", sessionPath: original.session.path });
    await followUp("switch-session");
    await runtime.reload();
    await followUp("reload");
    await runtime.close();
    runtime = createRuntime();
    await runtime.ensure();
    await followUp("restore");
  },
);

test("a failed review never leaks into the chat and a hello stays a hello", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pixie-async-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = dir;
  mkdirSync(join(pixAgentDir()), { recursive: true });
  // Scripted provider errors must surface, not be retried into the next response.
  writeFileSync(join(pixAgentDir(), "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  let current = snapshot();
  let automatic: SessionSnapshot | undefined;
  const runtime = new PixieRuntime(
    (event) => {
      if (event.type === "pixie" && (event.payload as { type?: string }).type === "snapshot")
        automatic = (event.payload as { payload: SessionSnapshot }).payload;
    },
    () => ({ defaultModel: "faux/pixie-test", restoreLastConversation: false }),
  );
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  runtime.registerTaskHost({
    available: () => true,
    canvases: async () => [current.session],
    snapshot: async () => current,
    control: async (_target, input) => {
      current = snapshot((input as { requestId: string }).requestId);
      return current;
    },
    read: async () => ({ text: "Compatibility test failed; work is incomplete." }),
  });
  const extension = join(dir, "faux.mjs");
  writeFileSync(
    extension,
    `
    import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "pixie-test", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      const chat = [
        fauxAssistantMessage([fauxToolCall("canvas_inspect", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("canvas_delegate", ${JSON.stringify((({ action, ...args }) => args)(command))})], { stopReason: "toolUse" }),
        fauxAssistantMessage("Submitted."),
        fauxAssistantMessage("Hello!")
      ];
      const reviewFailure = fauxAssistantMessage("The transport hiccuped.", { stopReason: "error", errorMessage: "fetch failed" });
      const reviewDone = fauxAssistantMessage("The login task returned a failed compatibility check; it is incomplete.");
      let ci = 0, failedOnce = 0;
      const dispatch = context => {
        const last = context.messages.findLast(message => message.role === "user" || message.role === "custom");
        const text = typeof last.content === "string" ? last.content : last.content.map(part => part.text ?? "").join("");
        if (text.startsWith("Delegated task results")) return failedOnce++ === 0 ? reviewFailure : reviewDone;
        if (text.includes("hello") && JSON.stringify(context.messages).includes("Delegated task results")) throw new Error("Stale completion instructions");
        return chat[Math.min(ci++, chat.length - 1)];
      };
      faux.setResponses(Array.from({ length: 50 }, () => dispatch));
    }
  `,
  );
  const workerEnv = { PI_CODING_AGENT_DIR: pixAgentDir(), PI_OFFLINE: "1" };
  const workerOptions = { extensions: [extension], noSkills: true, noPromptTemplates: true };
  t.mock.method(runtime as any, "startAgent", async (sessionPath?: string, rpc = runtime["rpc"]) =>
    rpc.start(pixieWorkspace(), workerEnv, { ...workerOptions, sessionPath }),
  );
  runtime.selectProject(project, { memory: async () => "" });
  await runtime.send({ text: source.text }, async () => ({
    canvasId: "session-1",
    project,
    session: { path: target.session },
  }));
  const task = runtime.tasks.list()[0]!;
  current = snapshot(task.requestId, "idle");
  await runtime["checkTasks"]();
  const failed = runtime.tasks.get(task.requestId);
  assert.equal(failed.notification, "pending");
  assert.equal(failed.attempts, 1, "a transient failure is recorded once");
  assert.ok(failed.retryAt! > Date.now(), "a transient failure backs off");
  const hello = await runtime.send({ text: "hello" });
  assert.equal(hello.projection.messages.filter((message) => message.role === "assistant").at(-1)!.text, "Hello!");
  assert.ok(
    !hello.entries.some((entry) => entry.customType === "pixie.task-delivered"),
    "a failed turn cannot retire its event",
  );
  // Retry in the original conversation after backoff.
  runtime.tasks.delivery(task.requestId, task.revision, "pending", Date.now() - 1);
  await runtime["checkTasks"]();
  assert.equal(runtime.tasks.get(task.requestId).notification, "delivered");
  assert.ok(
    automatic!.entries.some(
      (entry) => entry.customType === "pixie.task-delivered" && JSON.stringify(entry.data).includes(task.requestId),
    ),
  );
  assert.ok(automatic!.projection.messages.some((m) => m.text.includes("failed compatibility check")));
});

test("canvas_read counts user prompts and final replies across nodes", () => {
  const entry = (id: string, parentId: string | null, role: string, content: string, stopReason?: string) => ({
    type: "message",
    id,
    parentId,
    timestamp: "",
    message: { role, content, stopReason },
  });
  const entries = [
    entry("u1", null, "user", "First request"),
    entry("tool-call-1", "u1", "assistant", "Checking first…", "toolUse"),
    entry("tool-result-1", "tool-call-1", "toolResult", "First tool log"),
    entry("a1", "tool-result-1", "assistant", "First final reply", "stop"),
    entry("u2", "a1", "user", "Second request"),
    entry("tool-call-2", "u2", "assistant", "Checking second…", "toolUse"),
    entry("tool-result-2", "tool-call-2", "toolResult", "Second tool log"),
    entry("a2", "tool-result-2", "assistant", "Second final reply", "stop"),
  ];
  const page = { entries, hasEarlier: false };
  const read = (leafId: string, limit: number) => {
    const output = taskOutput(leafId, limit, page);
    assert.ok("messages" in output && output.messages);
    return { ids: output.messages.map((message) => message.entryId), hasEarlier: output.hasEarlier };
  };
  assert.deepEqual(read("a2", 4), { ids: ["u1", "a1", "u2", "a2"], hasEarlier: false });
  assert.deepEqual(read("a2", 3), { ids: ["a1", "u2", "a2"], hasEarlier: true });
  assert.deepEqual(read("tool-result-2", 4), { ids: ["u1", "a1", "u2"], hasEarlier: false });
});

test("background source turns gate both completion reviews and notifications until their own turn ends", async (t) => {
  for (const completion of ["followUp", "notify"] as const) {
    const f = setup(t);
    const { task } = await f.journal.delegate({ ...command, completion }, source, target);
    f.journal.observe(project, snapshot(task.requestId, "idle"));
    const previous = process.env.PIX_HOME;
    process.env.PIX_HOME = join(f.file, `../home-multiworker-${completion}`);
    saveSourceConversation();
    const runtime = new PixieRuntime(
      () => {},
      () => ({}),
    );
    runtime["taskJournal"] = f.journal;
    t.mock.method(runtime as any, "startMonitoring", () => {});
    const sourceWorker = runtime["rpc"];
    const sourceTurn = runtime["turn"](sourceWorker);
    sourceTurn.sending = true;
    sourceTurn.source = source;
    runtime["rpc"] = runtime["createRpc"]();
    let deliveries = 0;
    t.mock.method(runtime as any, "runFollowUp", async (_content: string, events: string[]) => {
      deliveries++;
      recordDelivery(events);
    });

    await runtime["checkTasks"]();
    assert.equal(deliveries, 0, `${completion} must wait for the background source turn`);
    assert.equal(f.journal.get(task.requestId).notification, "pending");

    sourceTurn.sending = false;
    sourceTurn.source = undefined;
    await runtime["checkTasks"]();
    if (completion === "followUp") assert.equal(deliveries, 1);
    assert.equal(f.journal.get(task.requestId).notification, "delivered");
    await runtime["checkTasks"]();
    assert.equal(deliveries, completion === "followUp" ? 1 : 0, `${completion} must deliver only once`);
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  }
});

for (const order of ["report first", "confirmation first"]) {
  test(`deleteSession protects a notify report during the read without reserving a turn: ${order}`, async (t) => {
    const f = setup(t);
    const previous = process.env.PIX_HOME;
    process.env.PIX_HOME = join(f.file, "..", "home");
    saveSourceConversation();
    const path = join(pixieWorkspace(), "sessions", "source.jsonl");
    const runtime = new PixieRuntime(
      () => {},
      () => ({}),
    );
    runtime["taskJournal"] = f.journal;
    t.after(async () => {
      await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
    });
    const { task } = await f.journal.delegate(
      { ...command, completion: "notify" },
      { ...source, sessionFile: path },
      target,
    );
    f.journal.observe(project, snapshot(task.requestId, "idle"));
    writeFileSync(path + ".canvas", "binding");
    let approve!: () => void;
    const approval = new Promise<boolean>((resolve) => (approve = () => resolve(true)));
    const waiting = order === "confirmation first" ? runtime.deleteSession(path, () => approval) : undefined;
    let entered!: () => void, release!: () => void;
    const reading = new Promise<void>((resolve) => (entered = resolve));
    const report = new Promise<void>((resolve) => (release = resolve));
    f.host.read = async () => {
      entered();
      await report;
      return { text: "notification report" };
    };
    const delivery = runtime["checkTasks"]();
    try {
      await reading;
      assert.equal(f.journal.get(task.requestId).notification, "delivering");
      assert.equal(runtime["followUp"], undefined);
      assert.equal(runtime.busy, false);
      approve();
      await assert.rejects(waiting ?? runtime.deleteSession(path), /finishing a task/);
      assert.equal(readFileSync(path + ".canvas", "utf8"), "binding");
    } finally {
      release();
      await delivery;
    }
    assert.equal(f.journal.get(task.requestId).notification, "delivered");
    assert.equal(readFileSync(path, "utf8").match(/notification report/g)?.length, 1);
    await runtime.deleteSession(path);
    assert.ok(!existsSync(path) && !existsSync(path + ".canvas"));
    assert.deepEqual(f.journal.list(), []);
  });
}

test("a notification-only cold source serializes its file append with a session switch", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate({ ...command, completion: "notify" }, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "../home-notify-switch");
  saveSourceConversation();
  const sourcePath = join(pixieWorkspace(), "sessions", "source.jsonl");
  const bPath = join(pixieWorkspace(), "sessions", "b.jsonl");
  writeFileSync(
    bPath,
    [
      {
        type: "session",
        version: 3,
        id: "pixie-chat-b",
        cwd: pixieWorkspace(),
        timestamp: new Date().toISOString(),
      },
      { type: "custom", id: "b-owner", parentId: null, customType: "pixie.owner", data: {} },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  let releaseReport!: () => void;
  f.host.read = async () =>
    new Promise((resolve) => {
      releaseReport = () => resolve({ text: "notification report" });
    });
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  t.mock.method(runtime as any, "startMonitoring", () => {});
  const worker = runtime["rpc"];
  Object.defineProperty(worker, "running", { get: () => true });
  let heldPath = bPath;
  let publishes = 0;
  t.mock.method(
    worker,
    "request",
    async (input: { type: string; sessionPath?: string; content?: string; events?: string[] }) => {
      if (input.type === "switch_session") {
        heldPath = input.sessionPath!;
        return {};
      }
      const stored = parseSessionJsonl(readFileSync(heldPath, "utf8"));
      if (input.type === "get_state")
        return {
          sessionId: stored.header?.id,
          sessionFile: heldPath,
          model: { provider: "faux", id: "notify" },
          isStreaming: false,
        };
      if (input.type === "get_entries") return { entries: stored.entries, leafId: stored.entries.at(-1)?.id ?? null };
      if (input.type === "pixie.task.publish") {
        publishes++;
        appendFileSync(
          heldPath,
          JSON.stringify({
            type: "custom_message",
            id: randomUUID(),
            parentId: stored.entries.at(-1)?.id ?? null,
            timestamp: new Date().toISOString(),
            customType: "pixie.task-notice",
            content: input.content,
            display: true,
            details: { events: input.events },
          }) + "\n",
        );
      }
      return {};
    },
  );
  t.mock.method(worker, "stop", async () => {});
  runtime["sessionWorkers"].set(canonicalPath(bPath), worker);
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  });

  const delivery = runtime["checkTasks"]();
  for (let i = 0; i < 200 && !releaseReport; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(runtime["followUp"], undefined, "report preparation must not reserve the source conversation");
  const restored = await runtime.switchSession(sourcePath);
  assert.equal(restored.session.id, source.sessionId, "the source switch completes before the report read");
  assert.equal(publishes, 0);
  releaseReport();
  await delivery;
  assert.equal(runtime["rpc"], worker, "the worker selected during the read owns notification publishing");
  assert.equal(publishes, 1, "the prepared report publishes through the newly held worker exactly once");
  assert.equal(f.journal.get(task.requestId).notification, "delivered");
  const notices = parseSessionJsonl(readFileSync(sourcePath, "utf8")).entries.filter(
    (entry) => entry.type === "custom_message" && entry.customType === "pixie.task-notice",
  );
  assert.equal(notices.length, 1);

  const { task: activeTask } = await f.journal.delegate(
    { ...command, text: "active turn notification", completion: "notify" },
    source,
    target,
  );
  f.journal.observe(project, snapshot(activeTask.requestId, "idle"));
  let releaseActiveReport!: () => void;
  f.host.read = async () =>
    new Promise((resolve) => {
      releaseActiveReport = () => resolve({ text: "active turn report" });
    });
  const blockedDelivery = runtime["checkTasks"]();
  for (let i = 0; i < 200 && !releaseActiveReport; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const sourceTurn = runtime["turn"](worker);
  sourceTurn.sending = true;
  sourceTurn.source = source;
  releaseActiveReport();
  await blockedDelivery;
  assert.equal(f.journal.get(activeTask.requestId).notification, "pending");
  assert.equal(publishes, 1, "a prepared report cannot enter an active source turn");

  sourceTurn.sending = false;
  sourceTurn.source = undefined;
  f.host.read = async () => ({ text: "active turn report" });
  await runtime["checkTasks"]();
  assert.equal(f.journal.get(activeTask.requestId).notification, "delivered");
  assert.equal(publishes, 2);
  await runtime["checkTasks"]();
  assert.equal(publishes, 2, "the deferred notification is delivered only once");

  await runtime.switchSession(bPath);
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const open = SessionManager.open.bind(SessionManager);
  let switchDuringAppend: Promise<SessionSnapshot> | undefined;
  t.mock.method(SessionManager, "open", (path: string) => {
    const origin = open(path);
    switchDuringAppend = runtime.switchSession(sourcePath);
    return origin;
  });
  const { task: appendTask } = await f.journal.delegate(
    { ...command, text: "append window notification", completion: "notify" },
    source,
    target,
  );
  f.journal.observe(project, snapshot(appendTask.requestId, "idle"));
  await runtime["checkTasks"]();
  assert.ok(switchDuringAppend);
  assert.equal((await switchDuringAppend).session.id, source.sessionId);
  assert.equal(f.journal.get(appendTask.requestId).notification, "delivered");
  assert.equal(publishes, 2, "a cold append does not create or publish through a second writer");
  const appendedNotices = parseSessionJsonl(readFileSync(sourcePath, "utf8")).entries.filter(
    (entry) => entry.type === "custom_message" && entry.customType === "pixie.task-notice",
  );
  assert.equal(appendedNotices.length, 3);
});

test("an idle background source worker receives completion in place and remains resumable", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate({ ...command, completion: "notify" }, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "../home-held-source");
  saveSourceConversation();
  const sourcePath = join(pixieWorkspace(), "sessions", "source.jsonl");
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  runtime["taskJournal"] = f.journal;
  t.mock.method(runtime as any, "startMonitoring", () => {});
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
  });
  const sourceWorker = runtime["rpc"];
  Object.defineProperty(sourceWorker, "running", { get: () => true });
  const entries = readFileSync(sourcePath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  let publishes = 0;
  t.mock.method(sourceWorker, "request", async (input: { type: string; content?: string; events?: string[] }) => {
    if (input.type === "get_state")
      return {
        sessionId: source.sessionId,
        sessionFile: sourcePath,
        model: { provider: "faux", id: "held" },
        isStreaming: false,
      };
    if (input.type === "get_entries") return { entries, leafId: entries.at(-1)?.id ?? null };
    if (input.type === "pixie.task.publish") {
      publishes++;
      const notice = {
        type: "custom_message",
        id: randomUUID(),
        parentId: entries.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        customType: "pixie.task-notice",
        content: input.content,
        display: true,
        details: { events: input.events },
      };
      entries.push(notice);
      appendFileSync(sourcePath, JSON.stringify(notice) + "\n");
      return {};
    }
    if (input.type === "prompt") {
      const user = {
        type: "message",
        id: randomUUID(),
        parentId: entries.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "Continue after completion" },
      };
      const assistant = {
        type: "message",
        id: randomUUID(),
        parentId: user.id,
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: "Continued without losing the notice", stopReason: "stop" },
      };
      entries.push(user, assistant);
      appendFileSync(sourcePath, JSON.stringify(user) + "\n" + JSON.stringify(assistant) + "\n");
      queueMicrotask(() => runtime["onWireEvent"](sourceWorker, { type: "agent_settled" }));
      return {};
    }
    return {};
  });
  runtime["sessionWorkers"].set(canonicalPath(sourcePath), sourceWorker);
  runtime["rpc"] = runtime["createRpc"]();

  await runtime["checkTasks"]();
  assert.equal(publishes, 1);
  assert.equal(runtime["turns"].size, 2, "the held worker must be reused instead of opening the transcript twice");
  assert.equal(f.journal.get(task.requestId).notification, "delivered");

  const restored = await runtime.switchSession(sourcePath);
  assert.equal(runtime["rpc"], sourceWorker);
  assert.match(JSON.stringify(restored.entries), /Compatibility test failed/);
  const continued = await runtime.send({ text: "Continue after completion", expectedSessionId: source.sessionId });
  assert.match(JSON.stringify(continued.entries), /Continued without losing the notice/);
  assert.match(JSON.stringify(continued.entries), /pixie.task-notice/);
  assert.equal(publishes, 1);
});

test("public task results hide journal bookkeeping and reads honor a message limit", async (t) => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const brief = taskSummary(task);
  assert.equal(brief.nodeId, task.nodeId);
  assert.ok(!("id" in brief) && !("taskId" in brief));
  assert.ok(!("key" in brief));
  assert.ok(!("source" in brief));
  assert.ok(!("instruction" in brief));
  const details = taskDetails(task);
  assert.equal(details.source.text, source.text);
  assert.ok(!("sessionFile" in details.source));
  assert.ok(!("requestId" in details));
  let readLimit: Parameters<PixieTaskHost["read"]>[2];
  f.host.read = async (_target, _leaf, limit) => {
    readLimit = limit;
    return { messages: [] };
  };
  await f.journal.read(task.requestId, 7);
  assert.equal(readLimit, 7);
  f.host.read = async () => {
    throw new Error("host disconnected");
  };
  const offline = await f.journal.read(task.requestId, 7);
  assert.equal(offline.task.purpose, command.purpose);
  assert.deepEqual(offline.output, { unavailable: "host disconnected" });
  await assert.rejects(f.journal.read("missing"), /Unknown delegation/);
  const event = JSON.stringify(taskResult(task, offline.output));
  assert.match(event, /host disconnected/);
  assert.ok(!event.includes(source.text));
  assert.ok(!event.includes(task.key));
});

test("Pixie forwards worktree isolation and deduplicates its admission independently of shared-directory work", async (t) => {
  const f = setup(t);
  const isolated = await f.journal.delegate({ ...command, worktree: true }, source, target);
  assert.equal((f.calls.at(-1) as { worktree?: boolean }).worktree, true);
  const count = f.calls.length;
  const duplicate = await f.journal.delegate({ ...command, worktree: true }, source, target);
  assert.equal(duplicate.task.requestId, isolated.task.requestId);
  assert.equal(f.calls.length, count);
  const shared = await f.journal.delegate(command, source, target);
  assert.notEqual(shared.task.requestId, isolated.task.requestId);
  assert.equal((f.calls.at(-1) as { worktree?: boolean }).worktree, undefined);
  const named = await f.journal.delegate(
    { ...command, worktree: true, worktreeBranch: "feature/search" },
    source,
    target,
  );
  assert.equal((f.calls.at(-1) as { worktreeBranch?: string }).worktreeBranch, "feature/search");
  const countNamed = f.calls.length;
  const repeatedNamed = await f.journal.delegate(
    { ...command, worktree: true, worktreeBranch: "feature/search" },
    source,
    target,
  );
  assert.equal(repeatedNamed.task.requestId, named.task.requestId);
  assert.equal(f.calls.length, countNamed);
  assert.notEqual(named.task.requestId, isolated.task.requestId);
  const otherName = await f.journal.delegate(
    { ...command, worktree: true, worktreeBranch: "feature/other" },
    source,
    target,
  );
  assert.notEqual(otherName.task.requestId, named.task.requestId);
});
