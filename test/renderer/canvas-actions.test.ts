import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import GraphPanel from "../../src/renderer/features/graph/GraphPanel.vue";
import { useCanvasStore } from "../../src/renderer/stores/canvas";
import { useSessionStore } from "../../src/renderer/stores/session";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";
import { i18n } from "../../src/renderer/i18n";
import { projectSession, searchGraphNodeIds } from "../../src/shared/session";
import type { SessionSnapshot } from "../../src/shared/types";
import type { CanvasCommand } from "../../src/shared/pixie-tools";

vi.mock("../../src/renderer/lib/frame", () => ({
  nextFrame: async () => {},
  whenVisible: async () => {},
  whenTransitionsSettle: async () => {},
}));
enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.mocked(window.pix!.invoke).mockReset().mockResolvedValue([]);
});
afterEach(() => vi.restoreAllMocks());

async function setup() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const session = useSessionStore(),
    layout = useLayoutStore(),
    canvas = useCanvasStore();
  useWorkspaceStore().project = { name: "project", path: "/project" };
  const entries = [
    ["root", null],
    ["child", "root"],
  ].map(([id, parentId]) => ({
    type: "message",
    id: id!,
    parentId,
    timestamp: "2026-01-01",
    message: { role: "user", content: id! },
  }));
  session.loading = false;
  session.applySnapshot({
    session: { id: "graph", path: "/project/graph.jsonl" },
    entries,
    projection: projectSession(entries, "child"),
    runtime: { available: true, model: null, thinkingLevel: "off" },
    graph: { id: "graph", epoch: "epoch", revision: 1, runs: [] },
  } as unknown as SessionSnapshot);
  const wrapper = mount(GraphPanel, { global: { plugins: [pinia, i18n], stubs: { VueFlow: true, MiniMap: true } } });
  await flushPromises();
  const inspect = () => canvas.execute({ action: "inspect", include: ["draft", "layout"] }) as Promise<any>;
  const initial = await inspect();
  const execute = (command: Omit<CanvasCommand, "canvasId">) =>
    canvas.execute({ ...command, canvasId: initial.canvasId }) as Promise<any>;
  return { session, layout, canvas, wrapper, inspect, execute, initial };
}

it("exposes the actual nodes and opens/edits the same draft used by the human", async () => {
  const { execute, inspect } = await setup();
  expect((await inspect()).nodes.map((node: any) => node.id)).toEqual(["turn:root", "turn:child"]);
  await execute({ action: "compose", nodeId: "turn:root", direction: "up", text: "plan a branch" });
  expect((await inspect()).draft).toMatchObject({ visible: true, parentId: "turn:root", text: "plan a branch" });
  expect((await inspect()).positions.some((node: any) => node.id === "draft:turn:root")).toBe(true);
  expect(window.pix!.invoke).not.toHaveBeenCalledWith("agent.control", expect.objectContaining({ action: "promptAt" }));
  await execute({ action: "draft", text: "revised branch" });
  expect((await inspect()).draft.text).toBe("revised branch");
  await execute({ action: "cancelDraft" });
  expect((await inspect()).draft.visible).toBe(false);
});

it("submits new sibling branches through promptAt and returns their real node IDs", async () => {
  const { session, execute, inspect } = await setup();
  let sequence = 0;
  vi.mocked(window.pix!.invoke).mockImplementation(async (route, input: any) => {
    if (route !== "agent.control" || input.action !== "promptAt") return [];
    // Electron rejects Vue proxies even when a reactive attachments array is empty.
    structuredClone(input);
    const id = `new${++sequence}`;
    const current = JSON.parse(JSON.stringify(session.current)) as SessionSnapshot;
    current.entries.push({
      type: "message",
      id,
      parentId: "root",
      timestamp: "2026-01-02",
      message: { role: "user", content: input.text },
    });
    current.projection = projectSession(current.entries, id);
    current.graph!.revision++;
    current.graph!.runs.push({
      branchId: id,
      runId: id,
      nodeId: `turn:${id}`,
      requestId: input.requestId,
      status: "running",
    });
    return current;
  });
  await execute({
    action: "compose",
    nodeId: "turn:root",
    direction: "up",
    text: "first branch",
    worktree: true,
    worktreeBranch: "feature/search",
  });
  expect((await inspect()).draft).toMatchObject({ worktree: true, worktreeBranch: "feature/search" });
  const first = await execute({ action: "submit" });
  expect(first.result).toEqual({ submitted: true, nodeId: "turn:new1" });
  const second = await execute({
    action: "send",
    nodeId: "turn:root",
    text: "second branch",
    images: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
  });
  expect(second.result).toEqual({ submitted: true, nodeId: "turn:new2" });
  expect((await inspect()).nodes.filter((node: any) => node.parentId === "turn:root")).toHaveLength(3);
  const calls = vi
    .mocked(window.pix!.invoke)
    .mock.calls.filter(([route, input]: any) => route === "agent.control" && input.action === "promptAt");
  expect(calls.map(([, input]: any) => input.nodeId)).toEqual(["turn:root", "turn:root"]);
  expect((calls[0]![1] as any).requestId).not.toBe((calls[1]![1] as any).requestId);
  expect(calls[0]![1]).toMatchObject({ worktree: true, worktreeBranch: "feature/search" });
  expect(calls[1]![1]).not.toHaveProperty("worktreeBranch");
  expect((calls[1]![1] as any).images).toEqual([{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }]);
});

it("does not act on stale sessions or invented nodes", async () => {
  const { session, execute } = await setup();
  await expect(execute({ action: "send", nodeId: "made-up", text: "wrong" })).rejects.toThrow("not found");
  session.current!.session.path = "/project/other.jsonl";
  session.current!.session.id = "other";
  await expect(execute({ action: "delete", nodeId: "turn:root" })).rejects.toThrow("session changed");
  expect(window.pix!.invoke).not.toHaveBeenCalledWith("agent.control", expect.anything());
});

it("refuses a stale edit even if navigation returns to the same canvasId during preview", async () => {
  const { session, layout, execute, initial, inspect } = await setup();
  layout.setMode("pixie");
  layout.setPixiePreviewOpen(false);
  const reveal = vi.spyOn(layout, "setPixiePreviewOpen").mockImplementation(() => {
    session.viewRequest += 2;
  });
  await expect(execute({ action: "send", nodeId: "turn:unknown", text: "wrong" })).rejects.toThrow("not found");
  expect(reveal).not.toHaveBeenCalled();
  await expect(execute({ action: "send", nodeId: "turn:root", text: "stale" })).rejects.toThrow("session changed");
  expect(reveal).toHaveBeenCalledOnce();
  expect((await inspect()).canvasId).toBe(initial.canvasId);
  expect(window.pix!.invoke).not.toHaveBeenCalledWith("agent.control", expect.anything());
});

it("never exposes queues or applies Pixie queue mutations directly in the renderer", async () => {
  const { session, execute, canvas } = await setup();
  session.current!.graph!.runs = [
    {
      branchId: "a",
      runId: "run-a",
      nodeId: "turn:root",
      status: "running",
      runtime: { queuedMessages: [{ id: "queued-a" }] } as SessionSnapshot["runtime"],
    },
    { branchId: "b", runId: "run-b", nodeId: "turn:child", status: "running" },
  ];
  const view = await canvas.execute({ action: "inspect", include: ["queue"] });
  expect(JSON.stringify(view)).not.toContain("queued-a");
  for (const action of ["editQueued", "steerQueued", "removeQueued", "clearQueue"] as const) {
    await expect(
      execute({
        action,
        nodeId: "turn:root",
        ...(action === "clearQueue" ? {} : { queueId: "queued-a" }),
        ...(action === "editQueued" ? { text: "changed" } : {}),
      }),
    ).rejects.toThrow("execution host");
  }
  expect(window.pix!.invoke).not.toHaveBeenCalledWith("agent.control", expect.anything());
});

it("keeps UI restrictions and reports failed mutations instead of claiming success", async () => {
  const { session, execute, inspect } = await setup();
  session.current!.runtime.available = false;
  await expect(execute({ action: "compose", nodeId: "turn:root" })).rejects.toThrow("read-only");
  await expect(execute({ action: "label", nodeId: "turn:root", text: "label" })).rejects.toThrow("read-only");
  session.current!.runtime.available = true;
  vi.mocked(window.pix!.invoke).mockImplementation(async (route) => {
    if (route === "agent.control") throw new Error("disk unavailable");
    return [];
  });
  await expect(execute({ action: "delete", nodeId: "turn:root" })).rejects.toThrow("disk unavailable");
  expect((await inspect()).totalNodes).toBe(2);
  await expect(execute({ action: "send", nodeId: "turn:root", text: "keep this draft" })).rejects.toThrow(
    "disk unavailable",
  );
  expect((await inspect()).draft).toMatchObject({ visible: true, text: "keep this draft", busy: false });
});

it("controls selection, panels, search, filters and manual layout through the live view", async () => {
  const { session, layout, execute, inspect } = await setup();
  await execute({ action: "highlight", nodeId: "turn:root" });
  expect(session.highlightedNode).toBe("turn:root");
  await execute({ action: "select", nodeId: "turn:child" });
  expect(session.focusedNode).toBe("turn:child");
  await execute({ action: "openPanel", nodeId: "turn:root" });
  expect(layout.chatColumns).toContain("turn:root");
  await execute({ action: "closePanel", nodeId: "turn:root" });
  expect(layout.chatColumns).not.toContain("turn:root");
  // Search runs main-side; mirror it locally so the canvas API behaves as in production.
  vi.mocked(window.pix!.invoke).mockImplementation(((route: string, input: { query?: string }) => {
    const current = route === "session.search" ? useSessionStore().current : null;
    return current ? { nodeIds: searchGraphNodeIds(current.projection, current.entries, String(input.query)) } : [];
  }) as unknown as NonNullable<typeof window.pix>["invoke"]);
  await execute({ action: "search", text: "child" });
  expect((await inspect()).search.hits).toContain("turn:child");
  await execute({ action: "filter", filter: "errors" });
  expect((await inspect()).filter).toBe("errors");
  await execute({ action: "move", nodeId: "turn:root", x: 1000, y: 600, branch: true });
  expect((await inspect()).positions.find((node: any) => node.id === "turn:root")).toMatchObject({ x: 1000, y: 600 });
  await execute({ action: "tidy" });
  expect((await inspect()).positions.find((node: any) => node.id === "turn:root").x).not.toBe(1000);
});

it("rejects overlapping tool operations and unregisters a destroyed canvas", async () => {
  const { execute, canvas, wrapper } = await setup();
  let finish!: (value: any) => void;
  vi.mocked(window.pix!.invoke).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = execute({ action: "label", nodeId: "turn:root", text: "label" });
  await flushPromises();
  await expect(execute({ action: "delete", nodeId: "turn:root" })).rejects.toThrow("in progress");
  finish({});
  await pending;
  wrapper.unmount();
  await expect(canvas.execute({ action: "inspect" })).rejects.toThrow("not available");
});

it("keeps mutation receipts small and loads catalogs only on request", async () => {
  const { canvas, execute, session, layout } = await setup();
  session.models = Array.from({ length: 54 }, (_, i) => ({
    provider: "fixture",
    id: `model-${i}`,
    name: `Model ${i}`,
  }));
  useSettingsStore().settings = { app: { personas: [{ name: "review", text: "private persona text" }] } } as any;
  const summary = (await canvas.execute({ action: "inspect" })) as any;
  expect(summary.models).toBeUndefined();
  expect(summary.draft).toBeUndefined();
  expect(summary.positions).toBeUndefined();
  expect(summary.nodes[0].rawEntryIds).toBeUndefined();
  const details = (await canvas.execute({
    action: "inspect",
    include: ["models", "personas", "draft", "layout"],
  })) as any;
  expect(details.models).toHaveLength(54);
  expect(details.personas).toEqual([{ name: "review" }]);
  expect(details.draft.visible).toBe(false);
  const reply = await execute({ action: "highlight", nodeId: "turn:root" });
  expect(reply).toMatchObject({ ok: true, selectedNodeId: "turn:root" });
  expect(reply.nodes).toBeUndefined();
  expect(reply.models).toBeUndefined();
  expect(JSON.stringify(reply).length).toBeLessThan(250);
});

it("rejects additional roots through compose and send without submitting work", async () => {
  const { execute } = await setup();
  for (const action of ["compose", "send"] as const) {
    await expect(execute({ action, text: "another root" })).rejects.toThrow("nodeId");
    await expect(execute({ action, nodeId: null, text: "another root" })).rejects.toThrow("already has a root");
  }
  expect(window.pix!.invoke).not.toHaveBeenCalledWith("agent.control", expect.objectContaining({ action: "promptAt" }));
});

it("allows the first root and sends the atomic empty-session guard to the host", async () => {
  const { session, execute } = await setup();
  session.current!.entries = [];
  session.current!.projection = projectSession([], null);
  await flushPromises();
  vi.mocked(window.pix!.invoke).mockImplementation(async (route, input: any) => {
    if (route !== "agent.control" || input.action !== "promptAt") return [];
    const current = JSON.parse(JSON.stringify(session.current)) as SessionSnapshot;
    current.entries.push({
      type: "message",
      id: "first",
      parentId: null,
      timestamp: "2026-01-02",
      message: { role: "user", content: input.text },
    });
    current.projection = projectSession(current.entries, "first");
    current.graph!.revision++;
    current.graph!.runs.push({
      branchId: "main",
      runId: "first",
      nodeId: "turn:first",
      requestId: input.requestId,
      status: "running",
    });
    return current;
  });
  const result = await execute({ action: "send", nodeId: null, text: "first root" });
  expect(result.result).toEqual({ submitted: true, nodeId: "turn:first" });
  expect(window.pix!.invoke).toHaveBeenCalledWith(
    "agent.control",
    expect.objectContaining({
      action: "promptAt",
      nodeId: null,
      requireEmptySession: true,
    }),
  );
});

it("rejects a root draft when another root starts before submission", async () => {
  const { session, execute } = await setup();
  session.current!.entries = [];
  session.current!.projection = projectSession([], null);
  await flushPromises();
  await execute({ action: "compose", nodeId: null, text: "root draft" });
  session.current!.graph!.runs.push({ branchId: "main", runId: "other", nodeId: null, status: "running" });
  await expect(execute({ action: "submit" })).rejects.toThrow("running prompt");
  expect(window.pix!.invoke).not.toHaveBeenCalledWith("agent.control", expect.objectContaining({ action: "promptAt" }));
});

it("opens a known session using the normal session flow", async () => {
  const { session, execute, inspect, canvas } = await setup();
  const path = "/project/older.jsonl";
  const open = (path: string) =>
    canvas.execute({ action: "openSession", canvasId: "older" }, { projectId: "local:/project", path }) as Promise<any>;
  vi.mocked(window.pix!.invoke).mockImplementation(async (route, input: any) => {
    if (route === "session.open" && input.path === "/outside" && input.projectOnly)
      throw new Error("Session does not belong to the selected project");
    if (route === "session.open")
      return {
        ...session.current!,
        session: { ...session.current!.session, id: "older", path: input.path },
        graph: { ...session.current!.graph!, id: input.path, epoch: "older-epoch" },
      };
    return [];
  });
  await expect(open("/outside")).rejects.toThrow("selected project");
  vi.mocked(window.pix!.invoke).mockClear();
  const opened = await open(path);
  expect(vi.mocked(window.pix!.invoke).mock.calls.some(([route]) => route === "session.list")).toBe(false);
  expect(opened.session.path).toBe(path);
  expect(opened.nodes).toBeUndefined();
  expect(opened.canvasId).toBe((await inspect()).canvasId);
  await expect(execute({ action: "highlight", nodeId: "turn:root" })).rejects.toThrow("session changed");
});

it("inspects without a prior canvasId and rejects a stale optional canvasId", async () => {
  const { canvas, initial } = await setup();
  await expect(canvas.execute({ action: "inspect" })).resolves.toMatchObject({ canvasId: initial.canvasId });
  await expect(canvas.execute({ action: "inspect", canvasId: "stale" })).rejects.toThrow("session changed");
});
