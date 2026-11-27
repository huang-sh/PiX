import test from "node:test";
import assert from "node:assert/strict";
import { headlessCanvas, type HeadlessCanvasDeps } from "../src/core/pixie/pixie-headless-canvas.js";
import { canvasCommand } from "../src/shared/pixie-tools.js";
import { desktopRoutes, validateRouteInput } from "../src/shared/contracts.js";
import { projectSession } from "../src/shared/session.js";
import type { AgentControl, ProjectInfo, SessionSnapshot, SessionSummary } from "../src/shared/types.js";

const project: ProjectInfo = { name: "work", path: "/work" };
const sessionPath = "/work/.pi/sessions/s1.jsonl";

function snapshot(status: "running" | "idle" = "idle", withGraph = true) {
  const entries = [
    { type: "message", id: "u1", parentId: null, timestamp: "2026-11-08", message: { role: "user", content: "fix the login" } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-08", message: { role: "assistant", content: "done" } },
  ] as never;
  return { session: { id: "s1", path: sessionPath }, entries, projection: {
      ...projectSession(entries, "a1"),
      nodes: [{ id: "turn:u1", parentId: null, title: "fix the login", preview: "done", running: status === "running",
        hasError: false, forkable: status !== "running", continuable: true, branchId: "main", leafEntryId: "a1", timestamp: "2026-11-08" }],
    }, runtime: { available: true },
    ...(withGraph ? { graph: { id: sessionPath, revision: 1,
      runs: status === "running" ? [{ runId: "run-1", branchId: "main", nodeId: "turn:u1", status: "running" }] : [] } } : {}) } as unknown as SessionSnapshot;
}

function deps(current = snapshot(), overrides: Partial<HeadlessCanvasDeps> = {}): HeadlessCanvasDeps & { controls: AgentControl[] } {
  const controls: AgentControl[] = [];
  return {
    project: () => project,
    listSessions: async () => [{ id: "s1", path: sessionPath, cwd: "/work", created: "2026-11-08", modified: "2026-11-08", messageCount: 2, firstMessage: "fix" } satisfies SessionSummary],
    openSession: async () => current,
    createSession: async () => current,
    control: async (_path, input) => { controls.push(input); return current; },
    ...overrides,
    controls,
  };
}

test("inspect picks the latest session and mirrors the visible-canvas shape", async () => {
  const f = deps();
  const canvas = headlessCanvas(f);
  const result = await canvas(canvasCommand({ action: "inspect" })) as { context: string; session: { path: string }; nodes: Array<{ id: string }>; totalNodes: number };
  assert.match(result.context, /^h:[0-9a-f]{16}$/);
  assert.equal(result.session.path, sessionPath);
  assert.equal(result.nodes[0]!.id, "turn:u1");
  assert.equal(result.totalNodes, 1);
});

test("inspect reports an empty project instead of failing", async () => {
  const canvas = headlessCanvas(deps(snapshot(), { listSessions: async () => [] }));
  const result = await canvas(canvasCommand({ action: "inspect" })) as { session: null; nodes: unknown[] };
  assert.equal(result.session, null);
  assert.deepEqual(result.nodes, []);
});

test("an idle branch without a run has no pending node to stop", async () => {
  const view = snapshot();
  view.graph!.runs.push({ branchId: "main", runId: "", status: "idle", nodeId: null });
  const result = await headlessCanvas(deps(view))({ action: "inspect" }) as { runs: unknown[] };
  assert.deepEqual(result.runs, []);
});

test("steer addresses the node's running branch; a settled branch is rejected", async () => {
  const f = deps(snapshot("running"));
  const canvas = headlessCanvas(f);
  const context = ((await canvas(canvasCommand({ action: "inspect" }))) as { context: string }).context;
  await canvas(canvasCommand({ action: "steer", context, nodeId: "turn:u1", text: "hurry" }));
  assert.deepEqual(f.controls, [{ action: "steer", text: "hurry", images: undefined, graphId: sessionPath, branchId: "main", runId: "run-1" }]);
  const settled = headlessCanvas(deps(snapshot("idle")));
  const settledContext = ((await settled(canvasCommand({ action: "inspect" }))) as { context: string }).context;
  await assert.rejects(settled(canvasCommand({ action: "steer", context: settledContext, nodeId: "turn:u1", text: "hurry" })), /no longer running/);
});

test("stop aborts the running branch; view operations fail with a clear reason", async () => {
  const f = deps(snapshot("running"));
  const canvas = headlessCanvas(f);
  const context = ((await canvas(canvasCommand({ action: "inspect" }))) as { context: string }).context;
  await canvas(canvasCommand({ action: "stop", context, nodeId: "turn:u1" }));
  assert.deepEqual(f.controls, [{ action: "branchAbort", graphId: sessionPath, branchId: "main", runId: "run-1" }]);
  await assert.rejects(canvas(canvasCommand({ action: "select", context, nodeId: "turn:u1" })), /needs the desktop canvas/);
  await assert.rejects(canvas(canvasCommand({ action: "compose", context, nodeId: null, text: "draft" })), /needs the desktop canvas/);
});

test("a stale context is rejected until the next inspect", async () => {
  const canvas = headlessCanvas(deps());
  await canvas(canvasCommand({ action: "inspect" }));
  await assert.rejects(canvas(canvasCommand({ action: "inspect", context: "h:/other.jsonl" })), /session changed/);
});

test("newSession mints a fresh context", async () => {
  const created = { ...snapshot(), session: { id: "s2", path: "/work/.pi/sessions/s2.jsonl" } } as SessionSnapshot;
  const f = deps(snapshot(), { createSession: async () => created, openSession: async () => created });
  const canvas = headlessCanvas(f);
  const first = ((await canvas(canvasCommand({ action: "inspect" }))) as { context: string }).context;
  const reply = await canvas(canvasCommand({ action: "newSession", context: first })) as { context: string; session: { path: string } };
  assert.notEqual(reply.context, first);
  await assert.rejects(canvas(canvasCommand({ action: "inspect", context: first })), /session changed/);
  assert.equal(reply.session.path, "/work/.pi/sessions/s2.jsonl");
});

test("client routes expose the conversational Pixie surface only", () => {
  for (const route of ["pixie.ensure", "pixie.send", "pixie.stop", "pixie.newSession", "pixie.tasks"] as const)
    assert.equal(desktopRoutes[route].target, "host", `${route} is a local host operation`);
  for (const route of ["pixie.clearHistory", "pixie.reload", "pixie.previewPrompt", "pixie.reveal"] as const)
    assert.equal(desktopRoutes[route].target, "desktop", `${route} stays desktop-only`);
});

test("the Pixie task list accepts an optional non-empty conversation ID", () => {
  assert.equal(validateRouteInput("pixie.tasks", undefined).conversationId, undefined);
  assert.equal(validateRouteInput("pixie.tasks", { conversationId: "pixie-chat" }).conversationId, "pixie-chat");
  assert.throws(() => validateRouteInput("pixie.tasks", { conversationId: " " }), /conversationId must be a non-empty string/);
});

test("session discovery is compact and opening a listed session changes subsequent reads", async () => {
  const oldPath = "/work/.pi/sessions/older.jsonl";
  const sessions = [
    { id: "old", path: oldPath, name: "Login", firstMessage: "x".repeat(10000), modified: "2026-11-01", messageCount: 2 },
    { id: "s1", path: sessionPath, name: "Other task", firstMessage: "unrelated", modified: "2026-11-08", messageCount: 2 },
  ] as SessionSummary[];
  const opened: string[] = [];
  const f = deps(snapshot(), { listSessions: async () => sessions,
    openSession: async path => { if (path === "/outside") throw new Error("Session does not belong to the selected project"); opened.push(path); return { ...snapshot(), session: { ...snapshot().session, path } }; } });
  const canvas = headlessCanvas(f);
  const first = await canvas(canvasCommand({ action: "inspect" })) as { context: string };
  const page = await canvas(canvasCommand({ action: "sessions", context: first.context, limit: 1 })) as any;
  assert.equal(page.sessions[0].path, sessionPath);
  assert.equal(page.nextOffset, 1);
  const filtered = await canvas(canvasCommand({ action: "sessions", context: first.context, offset: 1 })) as any;
  assert.equal(filtered.sessions[0].path, oldPath);
  assert.equal(filtered.sessions[0].preview.length, 160);
  assert.deepEqual(opened, [sessionPath], "listing does not read transcripts");
  await assert.rejects(canvas(canvasCommand({ action: "openSession", context: first.context, sessionPath: "/outside" })), /selected project/);
  const selected = await canvas(canvasCommand({ action: "openSession", context: first.context, sessionPath: oldPath })) as any;
  assert.equal(selected.session.path, oldPath);
  assert.equal(selected.nodes, undefined, "opening does not dump node history");
  await assert.rejects(canvas(canvasCommand({ action: "inspect", context: first.context })), /session changed/);
  await canvas(canvasCommand({ action: "inspect", context: selected.context }));
  assert.equal(opened.at(-1), oldPath);
});

test("discovery starts without inspecting unrelated history and inspect validates optional context", async () => {
  let opens = 0;
  const f = deps(snapshot(), { openSession: async () => { opens++; return snapshot(); } });
  const canvas = headlessCanvas(f);
  const listed = await canvas(canvasCommand({ action: "sessions" })) as any;
  assert.equal(opens, 0, "listing must not open the current transcript");
  assert.ok(listed.context);
  const opened = await canvas(canvasCommand({ action: "openSession", context: listed.context, sessionPath })) as any;
  const inspected = await canvas(canvasCommand({ action: "inspect", context: opened.context })) as any;
  assert.equal(inspected.session.path, sessionPath);
  await assert.rejects(canvas(canvasCommand({ action: "inspect", context: listed.context })), /session changed/);
  await assert.rejects(canvas(canvasCommand({ action: "sessions", context: listed.context })), /session changed/);
});
