// Switching sessions resumes each session's remembered arrangement and pane
// position; only a session seen for the first time centers on its active node.
import { flushPromises, mount } from "@vue/test-utils";
import { VueFlow } from "@vue-flow/core";
import { nextTick } from "vue";
import { nextFrame } from "../../src/renderer/lib/frame";
import { ResizeObserverStub } from "./dom";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import GraphPanel from "../../src/renderer/features/graph/GraphPanel.vue";
import { useCanvasStore } from "../../src/renderer/stores/canvas";
import { useSessionStore } from "../../src/renderer/stores/session";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { i18n } from "../../src/renderer/i18n";
import { projectSession } from "../../src/shared/session";
import type { SessionSnapshot } from "../../src/shared/types";

// Gate whenVisible so a remounted pane's ready() can be released on demand.
// nextFrame keeps the real double-rAF cadence: dimensions arrive before the
// frame resolves, exactly like the app's ResizeObserver deliveries.
const { gates } = vi.hoisted(() => ({ gates: [] as Array<() => void> }));
vi.mock("../../src/renderer/lib/frame", () => ({
  nextFrame: () =>
    new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }),
  whenVisible: () =>
    new Promise<void>((resolve) => {
      gates.push(resolve);
    }),
  whenTransitionsSettle: async () => {},
}));
const releaseGates = () => {
  for (const release of gates.splice(0)) release();
};

function snapshot(name: string, spec?: Array<[string, string | null]>, leaf?: string): SessionSnapshot {
  const entries = (
    spec ?? [
      ["root", null],
      ["leaf", "root"],
    ]
  ).map(([id, parentId], i) => ({
    type: "message",
    id: `${name}-${id}`,
    parentId: parentId === null ? null : `${name}-${parentId}`,
    timestamp: String(i).padStart(2, "0"),
    message: { role: "user", content: `${name} ${id}` },
  }));
  return {
    session: {
      id: name,
      path: `${name}.jsonl`,
      cwd: ".",
      created: "",
      modified: "",
      messageCount: entries.length,
      firstMessage: `${name} root`,
    },
    entries,
    projection: projectSession(entries, `${name}-${leaf ?? "leaf"}`),
    runtime: { available: true, isStreaming: false },
    graph: { id: `${name}.jsonl`, epoch: name, revision: 1, runs: [] },
  } as unknown as SessionSnapshot;
}

function mountPanel() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const session = useSessionStore();
  session.loading = false;
  useLayoutStore().panelsSettled = true;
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
  return { session, wrapper };
}

function exposedFlow(wrapper: ReturnType<typeof mountPanel>["wrapper"]) {
  return (wrapper.findComponent(VueFlow).vm as unknown as { $: { exposed: Record<string, any> } }).$.exposed;
}

it("resumes the remembered viewport and manual card positions when a session is reopened", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const { session, wrapper } = mountPanel();
  try {
    session.applySnapshot(snapshot("alpha"));
    await flushPromises();
    const flow = exposedFlow(wrapper);
    const setCenter = vi.spyOn(flow, "setCenter").mockResolvedValue(true);
    const setViewport = vi.spyOn(flow, "setViewport").mockResolvedValue(true);
    flow.dimensions.value = { width: 1200, height: 600 };
    await flushPromises();
    const graph = (wrapper.vm as unknown as { $: { setupState: Record<string, any> } }).$.setupState;
    graph.rememberDrag({ node: { id: "turn:alpha-root", position: { x: 900, y: 700 } }, event: {} });
    flow.viewport.value = { x: 123, y: 45, zoom: 0.5 };
    await flushPromises();

    session.applySnapshot(snapshot("beta"));
    session.focusedNode = null;
    // A session seen for the first time still centers on its active node.
    await vi.waitFor(() => expect(setCenter).toHaveBeenCalled());
    expect(flow.findNode("turn:alpha-root")).toBeUndefined();
    expect(flow.findNode("turn:beta-root").position).toEqual({ x: 48, y: 48 });
    setCenter.mockClear();

    // Coming back restores the manual arrangement and the pane exactly.
    session.applySnapshot(snapshot("alpha"));
    session.focusedNode = null;
    await flushPromises();
    await vi.waitFor(() => expect(setViewport).toHaveBeenCalled());
    expect(setViewport).toHaveBeenCalledWith({ x: 123, y: 45, zoom: 0.5 }, { duration: 1 });
    expect(setCenter).not.toHaveBeenCalled();
    expect(flow.findNode("turn:alpha-root").position).toEqual({ x: 900, y: 700 });
  } finally {
    wrapper.unmount();
    gates.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps the Pixie preview closed during inspection and restores each visible viewport", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const { session, wrapper } = mountPanel();
  const layout = useLayoutStore();
  const canvas = useCanvasStore();
  try {
    session.applySnapshot(snapshot("alpha"));
    await flushPromises();
    const flow = exposedFlow(wrapper);
    const canvasViewport = { x: -2300, y: -1700, zoom: 1.1 };
    flow.dimensions.value = { width: 1100, height: 600 };
    const setCenter = vi.spyOn(flow, "setCenter").mockResolvedValue(true);
    const setViewport = vi.spyOn(flow, "setViewport").mockImplementation(async (viewport) => {
      flow.viewport.value = viewport;
      return true;
    });
    releaseGates();
    await vi.waitFor(() => expect(setCenter).toHaveBeenCalled());
    setCenter.mockClear();
    flow.viewport.value = canvasViewport;

    layout.mode = "pixie";
    flow.dimensions.value = { width: 260, height: 600 };
    await flushPromises();
    expect(layout.pixiePreviewOpen).toBe(false);
    expect(setCenter).not.toHaveBeenCalled();
    const { canvasId } = (await canvas.execute({ action: "inspect" })) as { canvasId: string };
    expect(layout.pixiePreviewOpen).toBe(false);
    await expect(canvas.execute({ action: "center", canvasId: "outdated" })).rejects.toThrow("canvas session changed");
    expect(layout.pixiePreviewOpen).toBe(false);
    await canvas.execute({ action: "center", canvasId });
    expect(layout.pixiePreviewOpen).toBe(true);
    await vi.waitFor(() => expect(setCenter).toHaveBeenCalled());
    expect(setCenter.mock.lastCall?.[2].zoom).toBeCloseTo((260 - 24) / 320);

    setCenter.mockClear();
    const previewViewport = { x: 20, y: 10, zoom: 0.7 };
    flow.viewport.value = previewViewport;
    layout.setPixiePreviewOpen(false);
    expect(flow.viewport.value).toEqual(previewViewport);
    layout.setPixiePreviewOpen(true);
    await vi.waitFor(() => expect(setViewport).toHaveBeenCalledWith(previewViewport, { duration: 1 }));
    expect(setCenter).not.toHaveBeenCalled();

    layout.mode = "canvas";
    flow.dimensions.value = { width: 1100, height: 600 };
    await vi.waitFor(() => expect(setViewport).toHaveBeenCalledWith(canvasViewport, { duration: 1 }));
    expect(setCenter).not.toHaveBeenCalled();
    expect(flow.viewport.value).toEqual(canvasViewport);
  } finally {
    wrapper.unmount();
    gates.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps a Pixie reveal in view when the saved viewport would hide the chosen node", async () => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  const { session, wrapper } = mountPanel();
  const layout = useLayoutStore();
  const canvas = useCanvasStore();
  try {
    layout.mode = "pixie";
    layout.setPixiePreviewOpen(true);
    session.applySnapshot(snapshot("alpha"));
    await flushPromises();
    const flow = exposedFlow(wrapper);
    flow.dimensions.value = { width: 400, height: 600 };
    await flushPromises();
    releaseGates();
    await vi.waitFor(() => expect(wrapper.get(".session-flow").classes()).not.toContain("booting"));

    // Leave alpha panned away from its root. The same root coordinates are
    // visible on beta, so checking against the outgoing viewport is incorrect.
    await flow.setViewport({ x: -600, y: 0, zoom: 1 });
    session.applySnapshot(snapshot("beta"));
    await nextTick();
    await flow.setViewport({ x: 0, y: 0, zoom: 1 });
    session.applySnapshot(snapshot("alpha"));
    session.focusedNode = "turn:alpha-leaf";
    // Let the session watcher start restoration, then reveal before the next paint.
    await nextTick();
    await nextTick();
    await canvas.revealNode!("turn:alpha-root", false);
    await nextFrame();

    expect(session.focusedNode).toBe("turn:alpha-root");
    const root = flow.findNode(session.focusedNode);
    const { x, zoom } = flow.getViewport();
    const left = x + root.computedPosition.x * zoom;
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left + root.dimensions.width * zoom).toBeLessThanOrEqual(flow.dimensions.value.width);
  } finally {
    wrapper.unmount();
    gates.length = 0;
    vi.unstubAllGlobals();
  }
});

it("resumes the measured card arrangement when a session is reopened", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const { session, wrapper } = mountPanel();
  try {
    const spec: Array<[string, string | null]> = [
      ["root", null],
      ["a", "root"],
      ["a1", "a"],
      ["a2", "a1"],
      ["b", "root"],
      ["b1", "b"],
    ];
    const heights: Record<string, number> = {
      root: 176,
      a: 238,
      a1: 204,
      a2: 222,
      b: 190,
      b1: 246,
    };
    const graph = (wrapper.vm as unknown as { $: { setupState: Record<string, any> } }).$.setupState;
    const positions = () =>
      Object.fromEntries(
        graph.nodes.filter((node: any) => node.type === "prompt").map((node: any) => [node.id, { ...node.position }]),
      );
    session.applySnapshot(snapshot("alpha", spec, "a2"));
    await flushPromises();
    // Real cards measure taller than the 146 estimate; the lanes settle on
    // the measured pitch, not the estimate pitch.
    graph.syncNodeDimensions(
      Object.entries(heights).map(([id, height]) => ({
        type: "dimensions",
        id: `turn:alpha-${id}`,
        dimensions: { width: 320, height },
      })),
    );
    await flushPromises();
    const before = positions();
    expect(Object.keys(before)).toHaveLength(6);

    session.applySnapshot(snapshot("beta"));
    session.focusedNode = null;
    await flushPromises();
    // Coming back must re-enter the measured arrangement exactly: offscreen
    // cards never re-measure, so sizes have to come back with the session.
    session.applySnapshot(snapshot("alpha", spec, "a2"));
    session.focusedNode = null;
    await flushPromises();
    expect(positions()).toEqual(before);
  } finally {
    wrapper.unmount();
    gates.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps the measured arrangement when a switch passes through an empty workspace", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const { session, wrapper } = mountPanel();
  try {
    const spec: Array<[string, string | null]> = [
      ["root", null],
      ["a", "root"],
      ["a1", "a"],
      ["b", "root"],
    ];
    const heights: Record<string, number> = { root: 176, a: 238, a1: 204, b: 190 };
    const graph = (wrapper.vm as unknown as { $: { setupState: Record<string, any> } }).$.setupState;
    const positions = () =>
      Object.fromEntries(
        graph.nodes.filter((node: any) => node.type === "prompt").map((node: any) => [node.id, { ...node.position }]),
      );
    session.applySnapshot(snapshot("alpha", spec, "a1"));
    await flushPromises();
    graph.syncNodeDimensions(
      Object.entries(heights).map(([id, height]) => ({
        type: "dimensions",
        id: `turn:alpha-${id}`,
        dimensions: { width: 320, height },
      })),
    );
    await flushPromises();
    const before = positions();

    // Removing the open session tears the pane down without adopting another;
    // the teardown must not erase what the session left behind.
    session.current = undefined;
    await flushPromises();
    expect(wrapper.findComponent(VueFlow).exists()).toBe(false);
    session.applySnapshot(snapshot("beta"));
    session.focusedNode = null;
    await flushPromises();
    session.applySnapshot(snapshot("alpha", spec, "a1"));
    session.focusedNode = null;
    await flushPromises();
    expect(positions()).toEqual(before);
  } finally {
    wrapper.unmount();
    gates.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("re-enters the remembered viewport after the pane remounts for a session", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const { session, wrapper } = mountPanel();
  try {
    session.applySnapshot(snapshot("alpha"));
    await flushPromises();
    let flow = exposedFlow(wrapper);
    flow.viewport.value = { x: 123, y: 45, zoom: 0.5 };
    await flushPromises();

    session.applySnapshot(snapshot("beta"));
    session.focusedNode = null;
    await flushPromises();
    flow.viewport.value = { x: 200, y: 10, zoom: 0.3 };
    await flushPromises();

    // Leaving the workspace clears the session, unmounting the pane.
    session.current = undefined;
    await flushPromises();
    expect(wrapper.findComponent(VueFlow).exists()).toBe(false);

    // Returning remounts the pane; ready() must re-enter the remembered
    // viewport instead of resetting to the active node.
    session.applySnapshot(snapshot("alpha"));
    session.focusedNode = null;
    await flushPromises();
    flow = exposedFlow(wrapper);
    releaseGates();
    await flushPromises();
    expect(flow.viewport.value).toEqual({ x: 123, y: 45, zoom: 0.5 });
  } finally {
    wrapper.unmount();
    gates.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
