import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { VueFlow } from "@vue-flow/core";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import GraphPanel from "../../src/renderer/features/graph/GraphPanel.vue";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSessionStore } from "../../src/renderer/stores/session";
import { i18n } from "../../src/renderer/i18n";
import { projectSession } from "../../src/shared/session";
import type { SessionGraphLayout, SessionSnapshot } from "../../src/shared/types";

vi.mock("../../src/renderer/lib/frame", () => ({
  nextFrame: async () => {},
  whenVisible: async () => {},
  whenTransitionsSettle: async () => {},
}));

enableAutoUnmount(afterEach);

function makeSnapshot(name: string, spec?: Array<[string, string | null]>, leaf?: string): SessionSnapshot {
  const entries = (
    spec ?? [
      ["root", null],
      ["a", "root"],
      ["a1", "a"],
      ["b", "root"],
    ]
  ).map(([id, parentId], index) => ({
    type: "message",
    id: `${name}-${id}`,
    parentId: parentId === null ? null : `${name}-${parentId}`,
    timestamp: String(index).padStart(2, "0"),
    message: { role: "user", content: `${name} ${id}` },
  }));
  return {
    session: {
      id: name,
      path: `/proj/${name}.jsonl`,
      cwd: "/proj",
      created: "",
      modified: "",
      messageCount: entries.length,
      firstMessage: `${name} root`,
    },
    entries,
    projection: projectSession(entries, `${name}-${leaf ?? "b"}`),
    runtime: { available: true, isStreaming: false },
    graph: { id: `/proj/${name}.jsonl`, epoch: name, revision: 1, runs: [] },
  } as unknown as SessionSnapshot;
}

describe("canvas layout persistence (Plan B)", () => {
  let disk: Map<string, SessionGraphLayout>;
  let savedCalls: Array<{ route: string; input: any }>;
  let flushedCalls: Array<{ projectId: string; sessionPath: string; layout: SessionGraphLayout }>;
  let originalFlush: typeof window.pix.flushGraphLayout;

  const diskKey = (projectId: string, sessionPath: string) => JSON.stringify([projectId, sessionPath]);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    disk = new Map();
    savedCalls = [];
    flushedCalls = [];
    originalFlush = window.pix!.flushGraphLayout;
    const applyDiskSave = (projectId: string, sessionPath: string, layout: SessionGraphLayout) => {
      const key = diskKey(projectId, sessionPath);
      const cloned = structuredClone(layout);
      const hasData =
        Boolean(cloned.nodes && Object.keys(cloned.nodes).length) ||
        Boolean(cloned.viewports?.canvas || cloned.viewports?.pixie) ||
        Boolean(cloned.focusedNode);
      if (hasData) disk.set(key, cloned);
      else disk.delete(key);
    };
    window.pix!.flushGraphLayout = vi.fn((payload) => {
      flushedCalls.push(structuredClone(payload));
      applyDiskSave(payload.projectId, payload.sessionPath, payload.layout);
    });
    vi.mocked(window.pix!.invoke).mockImplementation(async (route: string, input?: any) => {
      if (route === "graphLayout.get") {
        const stored = disk.get(diskKey(input.projectId, input.sessionPath));
        return stored ? structuredClone(stored) : null;
      }
      if (route === "graphLayout.save") {
        savedCalls.push({ route, input: structuredClone(input) });
        applyDiskSave(input.projectId, input.sessionPath, input.layout);
        return { ok: true };
      }
      if (route === "graphLayout.delete") {
        savedCalls.push({ route, input: structuredClone(input) });
        disk.delete(diskKey(input.projectId, input.sessionPath));
        return { ok: true };
      }
      if (route === "session.open") return makeSnapshot(input.path.includes("beta") ? "beta" : "alpha");
      if (route === "session.list") return [];
      if (route === "app.forgetProject") return [];
      if (route === "agent.control") return [];
      return {};
    });
  });

  afterEach(() => {
    window.pix!.flushGraphLayout = originalFlush;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function mountSession(snap: SessionSnapshot, projectId = "local:/proj") {
    const pinia = createPinia();
    setActivePinia(pinia);
    const session = useSessionStore();
    const layout = useLayoutStore();
    layout.panelsSettled = true;
    session.activeProjectId = projectId;
    await layout.loadGraphLayout(projectId, snap.session.path);
    session.applySnapshot(snap);
    const saved = layout.cachedGraphLayout(projectId, snap.session.path);
    if (saved?.focusedNode && snap.projection.nodes.some((n) => n.id === saved.focusedNode))
      session.focusedNode = saved.focusedNode;
    else session.focusedNode = snap.projection.activeNodeId;
    const wrapper = mount(GraphPanel, {
      global: {
        plugins: [pinia, i18n],
        config: {
          warnHandler(message) {
            if (!message.startsWith("Extraneous non-")) console.warn(message);
          },
        },
      },
    });
    const flow = (wrapper.findComponent(VueFlow).vm as any).$.exposed;
    const setCenter = vi.spyOn(flow, "setCenter").mockResolvedValue(true);
    const setViewport = vi.spyOn(flow, "setViewport").mockImplementation(async (vp: any) => {
      flow.viewport.value = { ...vp };
      return true;
    });
    flow.dimensions.value = { width: 1200, height: 700 };
    await vi.advanceTimersByTimeAsync(50);
    await flushPromises();
    return { wrapper, flow, session, layout, setCenter, setViewport, graph: (wrapper.vm as any).$.setupState };
  }

  it("performs zero disk writes when opening a session without user changes", async () => {
    const { wrapper, flow } = await mountSession(makeSnapshot("alpha"));
    // Programmatic moveEnd (sourceEvent: null) must not count as user interaction.
    flow.emits.moveEnd({ event: { sourceEvent: null }, flowTransform: { x: 10, y: 20, zoom: 1 } });
    await vi.advanceTimersByTimeAsync(1000);
    await flushPromises();
    expect(savedCalls).toEqual([]);
    expect(flushedCalls).toEqual([]);
    window.dispatchEvent(new Event("pagehide"));
    expect(flushedCalls).toEqual([]);
    wrapper.unmount();
  });

  it("debounces manual node drags (including Shift branch carry), excludes yielded/transient nodes, and restores on remount", async () => {
    const snap = makeSnapshot("alpha");
    const first = await mountSession(snap);
    const nodeA = first.flow.findNode("turn:alpha-a");
    const nodeA1 = first.flow.findNode("turn:alpha-a1");
    const beforeA1 = { ...nodeA1.position };
    const shifted = { x: nodeA.position.x + 120, y: nodeA.position.y + 90 };

    // Drag turn:alpha-a with Shift held (carries turn:alpha-a1)
    first.graph.rememberDrag({
      node: { id: "turn:alpha-a", position: shifted },
      event: { shiftKey: true },
    });
    // Also inject a synthetic yielded entry and a draft entry to verify neither is persisted.
    first.graph.dragged.set("turn:alpha-b", { x: 50, y: 999, branch: true, yielded: true });
    first.graph.dragged.set("draft:turn:alpha-root", { x: 77, y: 88 });

    // Before debounce expires, nothing is written yet.
    expect(savedCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(450);
    await flushPromises();

    expect(savedCalls).toHaveLength(1);
    const persisted = disk.get(diskKey("local:/proj", "/proj/alpha.jsonl"));
    expect(persisted?.nodes).toEqual({
      "turn:alpha-a": { x: shifted.x, y: shifted.y, branch: true },
    });
    first.wrapper.unmount();

    // Cold remount with a fresh Pinia instance restores the manual pin and branch carry.
    const second = await mountSession(makeSnapshot("alpha"));
    expect(second.flow.findNode("turn:alpha-a").position).toEqual(shifted);
    expect(second.flow.findNode("turn:alpha-a1").position).toEqual({
      x: beforeA1.x + 120,
      y: beforeA1.y + 90,
    });
    second.wrapper.unmount();
  });

  it("persists Canvas and Pixie viewports independently on user pan/zoom", async () => {
    const first = await mountSession(makeSnapshot("alpha"));
    const canvasVp = { x: -240, y: 110, zoom: 0.75 };
    const pixieVp = { x: 45, y: -30, zoom: 0.55 };

    first.flow.viewport.value = canvasVp;
    first.flow.emits.moveEnd({ event: { sourceEvent: new MouseEvent("mouseup") }, flowTransform: canvasVp });
    await vi.advanceTimersByTimeAsync(450);
    await flushPromises();

    first.layout.mode = "pixie";
    first.layout.setPixiePreviewOpen(true);
    await flushPromises();
    first.flow.viewport.value = pixieVp;
    first.flow.emits.moveEnd({ event: new WheelEvent("wheel"), flowTransform: pixieVp });
    await vi.advanceTimersByTimeAsync(450);
    await flushPromises();

    expect(disk.get(diskKey("local:/proj", "/proj/alpha.jsonl"))?.viewports).toEqual({
      canvas: canvasVp,
      pixie: pixieVp,
    });
    first.wrapper.unmount();

    // Cold remount restores Canvas viewport first, then Pixie viewport on mode switch.
    const second = await mountSession(makeSnapshot("alpha"));
    expect(second.setViewport).toHaveBeenCalledWith(canvasVp);
    second.setViewport.mockClear();

    second.layout.mode = "pixie";
    second.layout.setPixiePreviewOpen(true);
    await flushPromises();
    expect(second.setViewport).toHaveBeenCalledWith(pixieVp, { duration: 1 });
    second.wrapper.unmount();
  });

  it("restores focusedNode without changing execution branch and falls back if deleted", async () => {
    const snap = makeSnapshot("alpha");
    expect(snap.projection.activeNodeId).toBe("turn:alpha-b");
    const first = await mountSession(snap);

    await first.session.selectNode("turn:alpha-a");
    await flushPromises();
    await vi.advanceTimersByTimeAsync(450);
    await flushPromises();

    expect(disk.get(diskKey("local:/proj", "/proj/alpha.jsonl"))?.focusedNode).toBe("turn:alpha-a");
    first.wrapper.unmount();

    // Cold reopen via session.open restores focusedNode while activeNodeId stays turn:alpha-b.
    const pinia = createPinia();
    setActivePinia(pinia);
    const session = useSessionStore();
    session.activeProjectId = "local:/proj";
    await session.open("/proj/alpha.jsonl");
    expect(session.focusedNode).toBe("turn:alpha-a");
    expect(session.current?.projection.activeNodeId).toBe("turn:alpha-b");

    // If saved focusedNode no longer exists, falls back to activeNodeId.
    disk.set(diskKey("local:/proj", "/proj/alpha.jsonl"), { version: 1, focusedNode: "turn:deleted-node" });
    useLayoutStore().dropGraphLayoutCache("local:/proj", "/proj/alpha.jsonl");
    await session.open("/proj/alpha.jsonl");
    expect(session.focusedNode).toBe("turn:alpha-b");
  });

  it("tidy clears manual positions and current viewport while preserving branchOrders", async () => {
    const first = await mountSession(makeSnapshot("alpha"));
    first.graph.rememberBranchOrder("turn:alpha-a", -1);
    first.graph.rememberDrag({ node: { id: "turn:alpha-a", position: { x: 600, y: 400 } }, event: {} });
    await vi.advanceTimersByTimeAsync(450);
    await flushPromises();
    expect(disk.has(diskKey("local:/proj", "/proj/alpha.jsonl"))).toBe(true);

    await first.graph.tidy();
    await vi.advanceTimersByTimeAsync(450);
    await flushPromises();

    // Layout entry was deleted since nothing remained, while branchOrders stays intact.
    expect(disk.has(diskKey("local:/proj", "/proj/alpha.jsonl"))).toBe(false);
    expect(Object.values(first.layout.layout.branchOrders ?? {}).flat()).toContainEqual(["turn:alpha-a", -1]);
    first.wrapper.unmount();
  });

  it("flushes pending debounced changes on session switch and pagehide unload", async () => {
    const first = await mountSession(makeSnapshot("alpha"));
    await first.session.selectNode("turn:alpha-a");
    first.graph.rememberDrag({ node: { id: "turn:alpha-a", position: { x: 777, y: 333 } }, event: {} });
    // Debounce has NOT fired yet.
    expect(savedCalls).toHaveLength(0);

    // Switch immediately to beta: alpha's layout and alpha's focusedNode flush before beta adopts focus.
    first.session.applySnapshot(makeSnapshot("beta"));
    first.session.focusedNode = "turn:beta-b";
    await flushPromises();

    const alphaSaved = disk.get(diskKey("local:/proj", "/proj/alpha.jsonl"));
    expect(alphaSaved?.nodes?.["turn:alpha-a"]).toEqual({ x: 777, y: 333 });
    expect(alphaSaved?.focusedNode).toBe("turn:alpha-a");

    // Drag a node on beta, then immediately fire pagehide before debounce completes.
    first.graph.rememberDrag({ node: { id: "turn:beta-a", position: { x: 512, y: 256 } }, event: {} });
    window.dispatchEvent(new Event("pagehide"));
    expect(flushedCalls).toHaveLength(1);
    expect(flushedCalls[0]?.sessionPath).toBe("/proj/beta.jsonl");
    expect(flushedCalls[0]?.layout.nodes?.["turn:beta-a"]).toEqual({ x: 512, y: 256 });

    // Firing pagehide again with no new changes does not flush again.
    window.dispatchEvent(new Event("pagehide"));
    expect(flushedCalls).toHaveLength(1);
    first.wrapper.unmount();
  });

  it("does not resurrect a deleted open session's layout file and clears in-memory state on forgetProject", async () => {
    const first = await mountSession(makeSnapshot("alpha"));
    first.graph.rememberDrag({ node: { id: "turn:alpha-a", position: { x: 650, y: 310 } }, event: {} });
    await vi.advanceTimersByTimeAsync(450);
    await flushPromises();
    expect(disk.has(diskKey("local:/proj", "/proj/alpha.jsonl"))).toBe(true);

    // Backend deletes file, then renderer runs applyDeletion on the open session.
    disk.delete(diskKey("local:/proj", "/proj/alpha.jsonl"));
    savedCalls.length = 0;
    first.session.applyDeletion("/proj/alpha.jsonl", []);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();

    expect(savedCalls).toEqual([]);
    expect(disk.has(diskKey("local:/proj", "/proj/alpha.jsonl"))).toBe(false);

    // Reopen alpha, save a layout, switch to beta, forgetProject("local:/proj"), and verify reopening alpha starts fresh.
    first.session.applySnapshot(makeSnapshot("alpha"));
    await flushPromises();
    const defaultPos = { ...first.flow.findNode("turn:alpha-a").position };
    first.graph.rememberDrag({ node: { id: "turn:alpha-a", position: { x: 888, y: 444 } }, event: {} });
    await vi.advanceTimersByTimeAsync(450);
    await flushPromises();
    first.session.applySnapshot(makeSnapshot("beta"));
    await flushPromises();

    disk.delete(diskKey("local:/proj", "/proj/alpha.jsonl"));
    await first.session.forgetProject("local:/proj");
    await flushPromises();
    first.session.applySnapshot(makeSnapshot("alpha"));
    await flushPromises();
    expect(first.flow.findNode("turn:alpha-a").position).toEqual(defaultPos);
    first.wrapper.unmount();
  });

  it("does not clobber persisted viewports while booting before panels settle", async () => {
    const savedCanvas = { x: -300, y: 120, zoom: 0.8 };
    disk.set(diskKey("local:/proj", "/proj/alpha.jsonl"), {
      version: 1,
      nodes: { "turn:deleted-node": { x: 100, y: 200 } },
      viewports: { canvas: savedCanvas },
    });

    const pinia = createPinia();
    setActivePinia(pinia);
    const session = useSessionStore();
    const layout = useLayoutStore();
    layout.panelsSettled = false; // keep ready() suspended so booted stays false
    session.activeProjectId = "local:/proj";
    await layout.loadGraphLayout("local:/proj", "/proj/alpha.jsonl");
    session.applySnapshot(makeSnapshot("alpha"));

    const wrapper = mount(GraphPanel, {
      global: {
        plugins: [pinia, i18n],
        config: {
          warnHandler(message) {
            if (!message.startsWith("Extraneous non-")) console.warn(message);
          },
        },
      },
    });
    const flow = (wrapper.findComponent(VueFlow).vm as any).$.exposed;
    vi.spyOn(flow, "setCenter").mockResolvedValue(true);
    vi.spyOn(flow, "setViewport").mockResolvedValue(true);
    flow.viewport.value = { x: 0, y: 0, zoom: 1 };
    flow.dimensions.value = { width: 1200, height: 700 };

    // Stale node pruning triggers a 400ms save while booted is still false:
    // saved canvas viewport must NOT be overwritten with { x: 0, y: 0, zoom: 1 }.
    await vi.advanceTimersByTimeAsync(450);
    await flushPromises();
    expect(disk.get(diskKey("local:/proj", "/proj/alpha.jsonl"))?.viewports?.canvas).toEqual(savedCanvas);
    wrapper.unmount();
  });

  it("retries via pagehide unload flush when an earlier graphLayout.save IPC fails", async () => {
    const first = await mountSession(makeSnapshot("alpha"));
    const baseImpl = vi.mocked(window.pix!.invoke).getMockImplementation()!;
    vi.mocked(window.pix!.invoke).mockImplementation(async (route: string, input?: any) => {
      if (route === "graphLayout.save") throw new Error("Host reconnecting");
      return baseImpl(route as any, input);
    });

    first.graph.rememberDrag({ node: { id: "turn:alpha-a", position: { x: 432, y: 123 } }, event: {} });
    await vi.advanceTimersByTimeAsync(450);
    await flushPromises();
    expect(disk.has(diskKey("local:/proj", "/proj/alpha.jsonl"))).toBe(false);

    // Unload flush must still fire because the failed save did not poison graphLayoutSavedJson.
    window.dispatchEvent(new Event("pagehide"));
    expect(flushedCalls).toHaveLength(1);
    expect(disk.get(diskKey("local:/proj", "/proj/alpha.jsonl"))?.nodes?.["turn:alpha-a"]).toEqual({ x: 432, y: 123 });
    first.wrapper.unmount();
  });

  it("does not skip Tidy unload flush while an earlier drag save IPC is still in flight", async () => {
    const first = await mountSession(makeSnapshot("alpha"));
    const baseImpl = vi.mocked(window.pix!.invoke).getMockImplementation()!;
    let releaseFirstSave!: () => void;
    vi.mocked(window.pix!.invoke).mockImplementation(async (route: string, input?: any) => {
      if (route === "graphLayout.save") {
        await new Promise<void>((resolve) => {
          releaseFirstSave = resolve;
        });
      }
      return baseImpl(route as any, input);
    });

    // Trigger a drag save and let the debounce start the IPC (still in flight).
    first.graph.rememberDrag({ node: { id: "turn:alpha-a", position: { x: 700, y: 350 } }, event: {} });
    await vi.advanceTimersByTimeAsync(450);
    expect(typeof releaseFirstSave).toBe("function");

    // Before the first save settles, user clicks Tidy and closes the window.
    // Because a save is pending, flushGraphLayoutUnload must NOT short-circuit.
    await first.graph.tidy();
    window.dispatchEvent(new Event("pagehide"));
    expect(flushedCalls).toHaveLength(1);
    expect(flushedCalls[0]?.layout.nodes).toBeUndefined();

    releaseFirstSave();
    await flushPromises();
    first.wrapper.unmount();
  });

  it("does not overwrite the incoming session's saved viewport before restoreView settles", async () => {
    const alphaVp = { x: -111, y: 222, zoom: 0.7 };
    const betaVp = { x: 333, y: -444, zoom: 1.2 };
    disk.set(diskKey("local:/proj", "/proj/alpha.jsonl"), { version: 1, viewports: { canvas: alphaVp } });
    disk.set(diskKey("local:/proj", "/proj/beta.jsonl"), { version: 1, viewports: { canvas: betaVp } });

    const first = await mountSession(makeSnapshot("alpha"));
    await first.layout.loadGraphLayout("local:/proj", "/proj/beta.jsonl");
    expect(first.flow.viewport.value).toEqual(alphaVp);

    // Hide the graph (Pixie mode without preview) so switching to beta cannot run restoreView yet,
    // leaving flow.viewport still at alphaVp. Unloading must NOT overwrite beta's saved viewport.
    first.layout.mode = "pixie";
    first.layout.setPixiePreviewOpen(false);
    await flushPromises();

    first.session.applySnapshot(makeSnapshot("beta"));
    await flushPromises();
    expect(first.flow.viewport.value).toEqual(alphaVp);

    // Trigger a manual drag on beta while hidden/unrestored, then unload.
    first.graph.rememberDrag({ node: { id: "turn:beta-a", position: { x: 500, y: 250 } }, event: {} });
    window.dispatchEvent(new Event("pagehide"));

    expect(disk.get(diskKey("local:/proj", "/proj/beta.jsonl"))?.viewports?.canvas).toEqual(betaVp);
    first.wrapper.unmount();
  });

  it("ignores a stale layout load from session A when switching to session B mid-open", async () => {
    disk.set(diskKey("local:/proj", "/proj/alpha.jsonl"), {
      version: 1,
      focusedNode: "turn:alpha-a",
      nodes: { "turn:alpha-a": { x: 400, y: 200 } },
    });
    disk.set(diskKey("local:/proj", "/proj/beta.jsonl"), {
      version: 1,
      focusedNode: "turn:beta-a",
      nodes: { "turn:beta-a": { x: 600, y: 300 } },
    });

    const pinia = createPinia();
    setActivePinia(pinia);
    const session = useSessionStore();
    session.activeProjectId = "local:/proj";

    let releaseAlphaLayout!: () => void;
    const baseImpl = vi.mocked(window.pix!.invoke).getMockImplementation()!;
    vi.mocked(window.pix!.invoke).mockImplementation(async (route: string, input?: any) => {
      if (route === "graphLayout.get" && input?.sessionPath === "/proj/alpha.jsonl") {
        await new Promise<void>((resolve) => {
          releaseAlphaLayout = resolve;
        });
      }
      return baseImpl(route as any, input);
    });

    const openAlpha = session.open("/proj/alpha.jsonl");
    await flushPromises();
    expect(typeof releaseAlphaLayout).toBe("function");

    // Switch to session B before session A's layout finishes loading.
    await session.open("/proj/beta.jsonl");
    expect(session.current?.session.path).toBe("/proj/beta.jsonl");
    expect(session.focusedNode).toBe("turn:beta-a");

    // Now session A's stale layout load resolves: it must not overwrite B's snapshot or focus.
    releaseAlphaLayout();
    await openAlpha;
    await flushPromises();
    expect(session.current?.session.path).toBe("/proj/beta.jsonl");
    expect(session.focusedNode).toBe("turn:beta-a");
  });

  it("ignores a saved layout whose sessionId does not match a replaced session at the same path", async () => {
    const key = diskKey("local:/proj", "/proj/alpha.jsonl");
    disk.set(key, {
      version: 1,
      sessionId: "old-session-id",
      nodes: { "turn:alpha-a": { x: 888, y: 777 } },
      viewports: { canvas: { x: -321, y: 654, zoom: 1.3 } },
      focusedNode: "turn:alpha-a",
    });

    // makeSnapshot("alpha") has session.id === "sess-alpha" !== "old-session-id".
    const pinia = createPinia();
    setActivePinia(pinia);
    const session = useSessionStore();
    const layout = useLayoutStore();
    layout.panelsSettled = true;
    session.activeProjectId = "local:/proj";
    await session.open("/proj/alpha.jsonl");
    expect(session.focusedNode).toBe("turn:alpha-b");

    const wrapper = mount(GraphPanel, {
      global: {
        plugins: [pinia, i18n],
        config: {
          warnHandler(message) {
            if (!message.startsWith("Extraneous non-")) console.warn(message);
          },
        },
      },
    });
    const flow = (wrapper.findComponent(VueFlow).vm as any).$.exposed;
    const setViewport = vi.spyOn(flow, "setViewport").mockResolvedValue(true);
    flow.dimensions.value = { width: 1200, height: 700 };
    await vi.advanceTimersByTimeAsync(50);
    await flushPromises();

    const graph = (wrapper.vm as any).$.setupState;
    const nodeA = graph.nodes.find((n: { id: string }) => n.id === "turn:alpha-a");
    expect(nodeA.position).not.toEqual({ x: 888, y: 777 });
    expect(setViewport).not.toHaveBeenCalledWith({ x: -321, y: 654, zoom: 1.3 });
    wrapper.unmount();
  });
});
