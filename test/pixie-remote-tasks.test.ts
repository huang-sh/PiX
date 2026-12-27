// The remote half of Pixie's task host: a delegated run whose project lives on
// a connected remote (WSL/SSH) host is snapshotted, driven and read through
// the pool's client, while Pixie itself stays on the local machine.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MainController } from "../src/core/controller.js";
import type { Platform } from "../src/core/platform.js";
import { HostContext } from "../src/core/host-context.js";
import { parseRoute } from "../src/shared/contracts.js";
import { projectSession } from "../src/shared/session.js";
import { projectId } from "../src/shared/types.js";
import type { ProjectInfo, SessionSnapshot } from "../src/shared/types.js";

const platform: Platform = {
  async pickProject() {
    return undefined;
  },
  async pickSession() {
    return undefined;
  },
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

const remoteProject: ProjectInfo = { name: "srv", path: "/home/me/ws", remote: { kind: "ssh", host: "synology" } };
const target = { project: remoteProject, session: "/home/me/ws/.pi/sessions/remote.jsonl" };
const source = { id: "user-1", text: "fix the remote build", sessionId: "pixie-1" };

function snapshot(requestId: string, status: "running" | "idle") {
  const user = requestId === "pixie-t1" ? "source" : "u";
  const entries = [
    { type: "message", id: user, parentId: null, timestamp: "2026-11-08", message: { role: "user", content: "work" } },
    {
      type: "message",
      id: "a",
      parentId: user,
      timestamp: "2026-11-08",
      message: { role: "assistant", content: "done" },
    },
  ] as never;
  return {
    session: { id: "remote", path: target.session },
    entries,
    projection: projectSession(entries, "a"),
    runtime: { available: true },
    graph: {
      id: target.session,
      revision: 1,
      runs: [{ requestId, runId: "run-r", branchId: "main", nodeId: "turn:u", status }],
    },
  } as unknown as SessionSnapshot;
}

test("a connected remote project serves delegation, control and reads over the pool client", async (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), "pix-remote-pixie-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = home;
  const controller = new MainController(null, platform, new HostContext(platform));
  t.after(async () => {
    await controller.pixie.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  const requests: Array<{ route: string; input: unknown; session: string | undefined }> = [];
  let current = snapshot("pixie-t1", "running");
  let cold = false;
  let connected = true;
  let durableStatus = false;
  const client = {
    get connected() {
      return connected;
    },
    get hello() {
      return { requestStatus: durableStatus };
    },
    request: async (route: string, input: unknown, _signal: unknown, session?: string) => {
      requests.push({ route, input, session });
      if (route === "session.snapshot") {
        const request = parseRoute("session.snapshot", input);
        if (cold && !request.input.cold) return;
        const snapshot = cold ? { ...current, runtime: { available: false } } : current;
        if (request.input.nodeId === "turn:history:u") {
          const entries = current.entries.map((e) => ({
            ...e,
            id: "history:" + e.id,
            parentId: e.parentId && "history:" + e.parentId,
          }));
          return { ...snapshot, projection: projectSession(entries, "history:a") };
        }
        return snapshot;
      }
      if (route === "session.prepare") {
        cold = false;
        return { path: target.session };
      }
      if (route === "host.delegate") {
        const prompt = parseRoute("agent.control", input).input;
        assert.equal(prompt.action, "promptAt");
        current = snapshot(prompt.requestId, "running");
        current.graph!.runs[0]!.requestOrigin = "delegation";
        return current;
      }
      if (route === "agent.control") return current;
      if (route === "session.branchWindow") return { entries: current.entries, hasEarlier: false, leafId: "a" };
      if (route === "session.requestStatus") {
        const status = parseRoute("session.requestStatus", input).input;
        if (status.waitForNode)
          return {
            requestId: status.requestId,
            status: "running",
            nodeId: "turn:resumed-" + status.requestId,
            branchId: "main",
            runId: "run-r",
          };
        return {
          requestId: (input as { requestId: string }).requestId,
          status: "settled",
          branchId: "main",
          runId: "run-r",
          nodeId: "turn:u",
          leafId: "a",
        };
      }
      throw new Error(`unexpected route ${route}`);
    },
  };
  controller.pool["remotePool"].set(projectId(remoteProject), {
    client: client as never,
    project: remoteProject,
    settings: {} as never,
    activePath: target.session,
    stopEvents: () => {},
    stopDisconnect: () => {},
    lastActivity: 0,
  } as never);

  const hosts = [...controller.pixie.tasks["hosts"]];
  assert.ok(
    hosts.some((host) => host.available(remoteProject)),
    "a connected slot serves the remote target",
  );
  connected = false;
  assert.ok(
    hosts.every((host) => !host.available(remoteProject)),
    "a dropped connection stops serving it",
  );
  connected = true;

  const journal = controller.pixie.tasks;
  const { task } = await journal.delegate(
    {
      action: "delegate",
      canvasId: "remote",
      nodeId: "turn:source",
      text: "Fix the remote build",
      purpose: "Restore the remote build",
      acceptance: "Build passes",
    },
    source,
    target,
  );
  assert.equal(task.state, "running", "admission observed the remote run");
  assert.deepEqual(requests[0], {
    route: "session.snapshot",
    input: { nodeId: "turn:source", cold: true },
    session: target.session,
  });
  const prompt = requests.at(-1)!;
  assert.equal(prompt.route, "host.delegate");
  assert.equal((prompt.input as { canvasId: string }).canvasId, "remote");
  assert.equal(prompt.session, target.session);
  assert.equal(
    (prompt.input as { action: string; requestId: string }).requestId,
    task.requestId,
    "the prompt lands on the remote session with the request identity",
  );

  await journal.read(task.requestId, 5);
  const window = requests.find((request) => request.route === "session.branchWindow")!;
  assert.deepEqual(
    window.input,
    { session: target.session, canvasId: "remote", leafId: "a", limit: 5, bytes: 4 << 20 },
    "reads page the remote session's transcript window inside the wire contract",
  );

  await journal.control({ action: "steer", canvasId: "remote", nodeId: task.nodeId!, text: "hurry" }, source);
  const steer = requests.at(-1)!;
  assert.equal(steer.route, "agent.control");
  assert.equal((steer.input as { action: string }).action, "steer");
  assert.ok(
    controller.pool.slot(projectId(remoteProject))!.lastActivity > 0,
    "remote control refreshes the slot's activity",
  );

  const active = current.graph!.runs[0]!;
  active.requestNodeId = task.nodeId;
  active.nodeId = "turn:later";
  active.runtime = {
    ...current.runtime,
    queuedMessages: [{ id: "remote-item", text: "private", kind: "followUp", imageCount: 0 }],
  };
  const bound = { ...target, canvasId: "remote" };
  const inspect = (chat: string) => journal.queue({ action: "inspect", include: ["queue"] }, bound, chat, () => {});
  const edit = { action: "removeQueued" as const, canvasId: "remote", nodeId: task.nodeId!, queueId: "remote-item" };
  const controls = () => requests.filter((r) => r.route === "agent.control").length;
  const before = controls();
  assert.doesNotMatch(JSON.stringify(await inspect("foreign")), /private|remote-item/);
  await assert.rejects(journal.queue(edit, bound, "foreign", () => {}));
  await assert.rejects(journal.queue({ ...edit, nodeId: active.nodeId }, bound, source.sessionId, () => {}));
  assert.equal(controls(), before);
  assert.match(JSON.stringify(await inspect(source.sessionId)), /remote-item/);
  await journal.queue(edit, bound, source.sessionId, () => {});
  assert.equal(controls(), before + 1);
  const last = requests.at(-1)!;
  assert.equal(last.session, target.session);
  assert.equal(last.route, "agent.control");
  assert.deepEqual(parseRoute("agent.control", last.input).input, {
    action: "updateQueuedMessage",
    operation: "remove",
    graphId: target.session,
    branchId: "main",
    runId: "run-r",
    id: "remote-item",
  });

  // An offline remote host keeps its durable journal state instead of failing.
  connected = false;
  await journal.reconcile();
  assert.equal(journal.get(task.requestId).state, "running", "offline targets retain their durable state");

  connected = true;
  durableStatus = true;
  requests.length = 0;
  await journal.reconcile();
  assert.equal(journal.get(task.requestId).state, "settled");
  await journal.read(task.requestId, 5);
  assert.deepEqual(requests, [
    {
      route: "session.requestStatus",
      input: { session: target.session, canvasId: "remote", requestId: task.requestId },
      session: undefined,
    },
    {
      route: "session.branchWindow",
      input: { session: target.session, canvasId: "remote", leafId: "a", limit: 5, bytes: 4 << 20, cold: true },
      session: target.session,
    },
  ]);
  const fullReply = "Opening\n" + "Remote reply. ".repeat(3_000) + "\nClosing\n";
  current.entries[1]!.message = { role: "assistant", content: fullReply };
  assert.deepEqual((await journal.read(task.requestId, "report")).output, { text: fullReply });
  assert.deepEqual(requests.at(-1), {
    route: "session.branchWindow",
    input: { session: target.session, canvasId: "remote", leafId: "a", limit: 1, bytes: 4 << 20, cold: true },
    session: target.session,
  });

  cold = true;
  requests.length = 0;
  const remoteHost = hosts.find((host) => host.available(remoteProject))!;
  assert.equal(await remoteHost.prepare!({ ...target, canvasId: "remote" }, "turn:u"), current);
  assert.deepEqual(requests, [
    { route: "session.snapshot", input: { nodeId: "turn:u", cold: true }, session: target.session },
    { route: "session.prepare", input: { path: target.session, canvasId: "remote" }, session: undefined },
    { route: "session.snapshot", input: { nodeId: "turn:u" }, session: target.session },
  ]);
  for (const closed of [false, true]) {
    cold = closed;
    const resumed = await journal.delegate(
      {
        action: "delegate",
        nodeId: "turn:history:u",
        canvasId: "remote",
        text: closed ? "resume closed" : "resume open",
        acceptance: "reply",
      },
      source,
      target,
    );
    assert.equal(resumed.task.state, "running");
    assert.equal(resumed.task.nodeId, "turn:resumed-" + resumed.task.requestId);
    assert.equal(resumed.task.parentNodeId, "turn:history:u");
  }
  assert.equal(controller.pool.slot(projectId(remoteProject))!.activePath, target.session);
});
