import test from "node:test";
import assert from "node:assert/strict";
import { headlessCanvas, type HeadlessCanvasDeps } from "../src/core/pixie/pixie-headless-canvas.js";
import { canvasCommand } from "../src/shared/pixie-tools.js";
import { desktopRoutes, validateRouteInput } from "../src/shared/contracts.js";
import { projectSession } from "../src/shared/session.js";
import type { ProjectInfo, SessionSnapshot, SessionSummary } from "../src/shared/types.js";

const project: ProjectInfo = { name: "work", path: "/work" };
const sessionPath = "/work/.pi/sessions/s1.jsonl";
const scope = { projectId: "local:/work", path: sessionPath };

function snapshot(status: "running" | "idle" = "idle", withGraph = true) {
  const entries = [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-11-08",
      message: { role: "user", content: "fix the login" },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-11-08",
      message: { role: "assistant", content: "done" },
    },
  ] as never;
  return {
    session: { id: "s1", path: sessionPath },
    entries,
    projection: {
      ...projectSession(entries, "a1"),
      nodes: [
        {
          id: "turn:u1",
          parentId: null,
          title: "fix the login",
          preview: "done",
          running: status === "running",
          hasError: false,
          forkable: status !== "running",
          continuable: true,
          branchId: "main",
          leafEntryId: "a1",
          timestamp: "2026-11-08",
        },
      ],
    },
    runtime: { available: true },
    ...(withGraph
      ? {
          graph: {
            id: sessionPath,
            revision: 1,
            runs:
              status === "running" ? [{ runId: "run-1", branchId: "main", nodeId: "turn:u1", status: "running" }] : [],
          },
        }
      : {}),
  } as unknown as SessionSnapshot;
}

function deps(current = snapshot(), overrides: Partial<HeadlessCanvasDeps> = {}): HeadlessCanvasDeps {
  return {
    project: () => project,
    listSessions: async () => [
      {
        id: "s1",
        path: sessionPath,
        cwd: "/work",
        created: "2026-11-08",
        modified: "2026-11-08",
        messageCount: 2,
        firstMessage: "fix",
      } satisfies SessionSummary,
    ],
    openSession: async () => current,
    snapshot: async () => current,
    createSession: async () => current,
    ...overrides,
  };
}

test("inspect picks the latest session and mirrors the visible-canvas shape", async () => {
  const f = deps();
  const canvas = headlessCanvas(f);
  const result = (await canvas(canvasCommand({ action: "inspect" }))) as {
    canvasId: string;
    session: { path: string };
    nodes: Array<{ id: string }>;
    totalNodes: number;
  };
  assert.equal(result.canvasId, "s1");
  assert.equal(result.session.path, sessionPath);
  assert.equal(result.nodes[0]!.id, "turn:u1");
  assert.equal(result.totalNodes, 1);
});

test("inspect reports an empty project instead of failing", async () => {
  const canvas = headlessCanvas(deps(snapshot(), { listSessions: async () => [] }));
  const result = (await canvas(canvasCommand({ action: "inspect" }))) as { session: null; nodes: unknown[] };
  assert.equal(result.session, null);
  assert.deepEqual(result.nodes, []);
});

test("an idle branch without a run has no pending node to stop", async () => {
  const view = snapshot();
  view.graph!.runs.push({ branchId: "main", runId: "", status: "idle", nodeId: null });
  const result = (await headlessCanvas(deps(view))({ action: "inspect" })) as { runs: unknown[] };
  assert.deepEqual(result.runs, []);
});

test("view operations require the desktop canvas", async () => {
  const canvas = headlessCanvas(deps());
  const canvasId = "s1";
  await assert.rejects(
    canvas(canvasCommand({ action: "select", canvasId, nodeId: "turn:u1" })),
    /needs the desktop canvas/,
  );
  await assert.rejects(
    canvas(canvasCommand({ action: "compose", canvasId, nodeId: null, text: "draft" })),
    /needs the desktop canvas/,
  );
});

test("inspect refuses another canvas and a replacement at the saved path", async () => {
  const current = snapshot();
  const canvas = headlessCanvas(deps(current));
  await canvas(canvasCommand({ action: "inspect" }));
  await assert.rejects(
    canvas(canvasCommand({ action: "inspect", canvasId: "other" }), { ...scope, path: "/other.jsonl" }),
    /session changed/,
  );
  current.session.id = "replacement";
  await assert.rejects(canvas({ action: "inspect" }), /session changed/);
});

test("newSession mints a fresh canvasId", async () => {
  const created = { ...snapshot(), session: { id: "s2", path: "/work/.pi/sessions/s2.jsonl" } } as SessionSnapshot;
  const f = deps(snapshot(), { createSession: async () => created, openSession: async () => snapshot() });
  const canvas = headlessCanvas(f);
  const first = ((await canvas(canvasCommand({ action: "inspect" }))) as { canvasId: string }).canvasId;
  const reply = (await canvas(canvasCommand({ action: "newSession" }))) as {
    canvasId: string;
    session: { path: string };
  };
  assert.notEqual(reply.canvasId, first);
  await assert.rejects(canvas(canvasCommand({ action: "inspect", canvasId: first }), scope), /session changed/);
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
  assert.throws(
    () => validateRouteInput("pixie.tasks", { conversationId: " " }),
    /conversationId must be a non-empty string/,
  );
});

test("opening a known session changes subsequent reads", async () => {
  const oldPath = "/work/.pi/sessions/older.jsonl";
  const sessions = [
    {
      id: "old",
      path: oldPath,
      name: "Login",
      firstMessage: "x".repeat(10000),
      modified: "2026-11-01",
      messageCount: 2,
    },
    {
      id: "s1",
      path: sessionPath,
      name: "Other task",
      firstMessage: "unrelated",
      modified: "2026-11-08",
      messageCount: 2,
    },
  ] as SessionSummary[];
  const opened: string[] = [];
  const f = deps(snapshot(), {
    listSessions: async () => sessions,
    snapshot: async (path) => ({ ...snapshot(), session: sessions.find((row) => row.path === path)! }),
    openSession: async (path) => {
      if (path === "/outside") throw new Error("Session does not belong to the selected project");
      opened.push(path);
      return { ...snapshot(), session: { ...snapshot().session, path, id: path === oldPath ? "old" : "s1" } };
    },
  });
  const canvas = headlessCanvas(f);
  const first = (await canvas(canvasCommand({ action: "inspect" }))) as { canvasId: string };
  assert.deepEqual(opened, []);
  await assert.rejects(
    canvas(canvasCommand({ action: "openSession", canvasId: "outside" }), { ...scope, path: "/outside" }),
    /selected project/,
  );
  const selected = (await canvas(canvasCommand({ action: "openSession", canvasId: "old" }), {
    ...scope,
    path: oldPath,
  })) as { canvasId: string; session: { path: string }; nodes?: unknown[] };
  assert.equal(selected.session.path, oldPath);
  assert.equal(selected.nodes, undefined, "opening does not dump node history");
  await assert.rejects(
    canvas(canvasCommand({ action: "inspect", canvasId: first.canvasId }), scope),
    /session changed/,
  );
  await canvas(canvasCommand({ action: "inspect", canvasId: selected.canvasId }), { ...scope, path: oldPath });
  assert.equal(opened.at(-1), oldPath);
});
