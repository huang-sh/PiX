import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent, onMounted, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import GraphPanel from "../../src/renderer/features/graph/GraphPanel.vue";
import { useCanvasStore } from "../../src/renderer/stores/canvas";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSessionStore } from "../../src/renderer/stores/session";
import { i18n } from "../../src/renderer/i18n";
import { projectSession } from "../../src/shared/session";
import { nextFrame } from "../../src/renderer/lib/frame";
import type { SessionSnapshot } from "../../src/shared/types";

vi.mock("../../src/renderer/lib/frame", () => ({
  nextFrame: vi.fn(async () => {}),
  whenVisible: async () => {},
  whenTransitionsSettle: async () => {},
}));
enableAutoUnmount(afterEach);

function setup() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const layout = useLayoutStore();
  layout.panelsSettled = true;
  const entries = [
    { type: "message", id: "a", parentId: null, timestamp: "2026-01-01", message: { role: "user", content: "A" } },
  ];
  useSessionStore().loading = false;
  useSessionStore().current = {
    session: {
      id: "controls",
      path: "C:/tmp/controls.jsonl",
      cwd: "C:/tmp",
      created: "",
      modified: "",
      messageCount: 1,
      firstMessage: "A",
    },
    entries,
    projection: projectSession(entries, "a"),
    runtime: {
      available: false,
      model: null,
      thinkingLevel: "off",
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      isRetrying: false,
      autoCompactionEnabled: true,
      autoRetryEnabled: true,
      steeringMode: "all",
      followUpMode: "all",
      pendingMessageCount: 0,
    },
  } satisfies SessionSnapshot;
  const viewport = { x: 0, y: 0, zoom: 0.4 };
  const setCenter = vi.fn(async () => true);
  const findNode = vi.fn<
    () => { dimensions: { width: number; height: number }; handleBounds: { source: []; target: [] } } | undefined
  >(() => undefined);
  const store = {
    getViewport: () => viewport,
    setViewport: vi.fn(async () => true),
    setCenter,
    findNode,
    dimensions: ref({ width: 800, height: 600 }),
  };
  const VueFlow = defineComponent({
    name: "VueFlow",
    emits: ["paneReady"],
    setup(_, { emit }) {
      onMounted(() => emit("paneReady", store));
    },
    template: "<div><slot /></div>",
  });
  const MiniMap = defineComponent({
    name: "MiniMap",
    emits: ["click"],
    props: ["nodeColor"],
    template: '<div class="test-minimap" />',
  });
  const wrapper = mount(GraphPanel, { global: { plugins: [pinia, i18n], stubs: { VueFlow, MiniMap } } });
  return { wrapper, layout, viewport, setCenter, findNode, MiniMap };
}

describe("graph viewport controls", () => {
  beforeEach(() => {
    vi.mocked(window.pix!.invoke).mockReset().mockResolvedValue({});
  });

  it("keeps Pixie input focus when restoring the viewport of an empty canvas", async () => {
    const { layout, setCenter } = setup();
    useSessionStore().current!.projection = projectSession([], null);
    await flushPromises();
    setCenter.mockClear();
    const surface = document.body.appendChild(document.createElement("div"));
    const pixieInput = surface.appendChild(document.createElement("textarea"));
    const draft = surface.appendChild(document.createElement("div"));
    draft.className = "draft-node";
    draft.appendChild(document.createElement("textarea"));
    try {
      pixieInput.focus();
      layout.mode = "pixie";
      await flushPromises();
      expect(setCenter).not.toHaveBeenCalled();
      layout.setPixiePreviewOpen(true);
      await flushPromises();
      expect(setCenter).toHaveBeenCalled();
      expect(document.activeElement).toBe(pixieInput);
    } finally {
      surface.remove();
    }
  });

  it("opens the Pixie branch overlay without pinning or closing Canvas columns", async () => {
    const { layout } = setup();
    const session = useSessionStore();
    const nodeId = session.current!.projection.nodes[0]!.id;
    session.current!.graph = { id: "C:/tmp/controls.jsonl", epoch: "test", revision: 1, branchCount: 0, runs: [] };
    layout.chatColumns = [nodeId];
    layout.layout.widths.chat = 640;
    layout.mode = "pixie";
    await flushPromises();
    const canvas = useCanvasStore();
    const { canvasId } = (await canvas.execute({ action: "inspect" })) as { canvasId: string };

    await expect(canvas.execute({ action: "openPanel", canvasId, nodeId })).resolves.toMatchObject({ chatColumns: [] });
    expect(layout.chatCollapsed).toBe(false);
    expect(session.focusedNode).toBe(nodeId);
    expect(layout.layout.collapsed.chat).toBe(true);
    await canvas.execute({ action: "closePanel", canvasId, nodeId });
    expect(layout.chatCollapsed).toBe(true);
    expect(layout.chatColumns).toEqual([nodeId]);
    expect(layout.layout.widths.chat).toBe(640);
  });

  it("generates an archive for the current graph from the toolbar", async () => {
    const { wrapper } = setup();
    const session = useSessionStore();
    session.current!.graph = { id: "C:/tmp/controls.jsonl", epoch: "test", revision: 1, branchCount: 0, runs: [] };
    session.current!.runtime.available = true;
    const control = vi
      .spyOn(session, "control")
      .mockResolvedValue({ path: "C:/tmp/summary/index.md", generated: 1, reused: 0, nodeCount: 1 });
    await flushPromises();
    const button = wrapper.get('[data-action="archive-conversation"]');
    expect(button.attributes("disabled")).toBeUndefined();
    await button.trigger("click");
    await flushPromises();
    expect(control).toHaveBeenCalledWith({ action: "archiveConversation", graphId: "C:/tmp/controls.jsonl" });
    expect(document.body.textContent).toContain("C:/tmp/summary/index.md");
    control.mockRestore();
  });

  it("keeps summary UI scoped to its session when a previous refresh completes late", async () => {
    const { wrapper } = setup();
    const session = useSessionStore();
    session.current!.graph = { id: "C:/tmp/controls.jsonl", epoch: "test", revision: 1, branchCount: 0, runs: [] };
    session.current!.runtime.available = true;
    let finishOld!: (value: unknown) => void, finishNew!: (value: unknown) => void;
    const control = vi
      .spyOn(session, "control")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishNew = resolve;
          }),
      );
    await flushPromises();
    await wrapper.get('[data-action="archive-conversation"]').trigger("click");
    await flushPromises();
    expect(control).toHaveBeenCalledWith({ action: "archiveConversation", graphId: "C:/tmp/controls.jsonl" });
    session.current = {
      ...session.current!,
      session: { ...session.current!.session, id: "other", path: "C:/tmp/other.jsonl" },
      graph: { ...session.current!.graph!, id: "C:/tmp/other.jsonl", epoch: "other" },
    };
    await flushPromises();
    expect(wrapper.get('[data-action="archive-conversation"]').attributes("disabled")).toBeUndefined();
    await wrapper.get('[data-action="archive-conversation"]').trigger("click");
    await flushPromises();
    finishOld({ path: "C:/tmp/old-summary/index.md", generated: 1, reused: 0, nodeCount: 1 });
    await flushPromises();
    expect(document.body.textContent).not.toContain("C:/tmp/old-summary/index.md");
    expect(wrapper.get('[data-action="archive-conversation"]').attributes("disabled")).toBeDefined();
    finishNew({ path: "C:/tmp/new-summary/index.md", generated: 1, reused: 0, nodeCount: 1 });
    await flushPromises();
    expect(document.body.textContent).toContain("C:/tmp/new-summary/index.md");
    control.mockRestore();
  });

  it("allows manual summary refresh while an agent is running", async () => {
    const { wrapper } = setup();
    const session = useSessionStore();
    session.current!.graph = { id: "C:/tmp/controls.jsonl", epoch: "test", revision: 1, branchCount: 0, runs: [] };
    session.current!.runtime.available = true;
    session.current!.runtime.isStreaming = true;
    const control = vi
      .spyOn(session, "control")
      .mockResolvedValue({ path: "summary.md", generated: 0, reused: 1, nodeCount: 1, pendingCount: 1 });
    await flushPromises();
    const button = wrapper.get('[data-action="archive-conversation"]');
    expect(button.attributes("disabled")).toBeUndefined();
    await button.trigger("click");
    await flushPromises();
    expect(control).toHaveBeenCalledExactlyOnceWith({
      action: "archiveConversation",
      graphId: "C:/tmp/controls.jsonl",
    });
    expect(session.current!.runtime.isStreaming).toBe(true);
    control.mockRestore();
  });

  it("toggles and persists the minimap through the actual toolbar button", async () => {
    const { wrapper, layout } = setup();
    await flushPromises();
    const button = wrapper.find(".graph-controls button[aria-pressed]");
    expect(wrapper.find(".test-minimap").exists()).toBe(false);
    await button.trigger("click");
    await flushPromises();
    expect(button.attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(".test-minimap").exists()).toBe(true);
    expect(window.pix!.invoke).toHaveBeenLastCalledWith("layout.save", {
      layout: expect.objectContaining({ minimap: true }),
    });
    await button.trigger("click");
    await flushPromises();
    expect(layout.layout.minimap).toBe(false);
    expect(wrapper.find(".test-minimap").exists()).toBe(false);
  });

  it.each([false, true])(
    "shows the compact minimap in Pixie without changing Canvas preference (%s)",
    async (canvasMinimap) => {
      const { wrapper, layout } = setup();
      layout.layout.minimap = canvasMinimap;
      layout.mode = "pixie";
      await flushPromises();
      const canvas = useCanvasStore();
      const { canvasId, minimap } = (await canvas.execute({ action: "inspect", include: ["layout"] })) as {
        canvasId: string;
        minimap: boolean;
      };
      expect(minimap).toBe(false);
      await expect(canvas.execute({ action: "minimap", canvasId, enabled: false })).resolves.toMatchObject({
        enabled: false,
      });
      expect(layout.pixiePreviewOpen).toBe(false);

      await expect(canvas.execute({ action: "minimap", canvasId, enabled: true })).resolves.toMatchObject({
        enabled: true,
      });
      expect(layout.pixiePreviewOpen).toBe(true);
      expect(wrapper.get(".test-minimap").attributes("width")).toBe("120");
      await expect(canvas.execute({ action: "inspect", include: ["layout"] })).resolves.toMatchObject({
        minimap: true,
      });
      await expect(canvas.execute({ action: "minimap", canvasId, enabled: false })).resolves.toMatchObject({
        enabled: false,
      });
      expect(wrapper.find(".test-minimap").exists()).toBe(false);

      await canvas.execute({ action: "minimap", canvasId, enabled: true });
      layout.setPixiePreviewOpen(false);
      await canvas.execute({ action: "inspect", include: ["layout"] });
      expect(layout.minimapEnabled).toBe(false);
      layout.mode = "canvas";
      await flushPromises();
      expect(wrapper.find(".test-minimap").exists()).toBe(canvasMinimap);
      expect(layout.layout.minimap).toBe(canvasMinimap);
      expect(window.pix!.invoke).not.toHaveBeenCalledWith("layout.save", expect.anything());
    },
  );

  it("colors running minimap nodes with the standalone running token, not an accent shade", async () => {
    const { wrapper, MiniMap } = setup();
    await flushPromises();
    await wrapper.find(".graph-controls button[aria-pressed]").trigger("click");
    await flushPromises();
    const nodeColor = wrapper.findComponent(MiniMap).props("nodeColor") as (node: {
      type?: string;
      data?: unknown;
    }) => string;
    expect(nodeColor).toBeTypeOf("function");
    expect(nodeColor({ type: "prompt", data: { running: true } })).toBe("var(--running)");
    expect(nodeColor({ type: "prompt", data: { running: false } })).toBe("var(--accent)");
    // Draft nodes never light up, even if their data someday grows a running flag.
    expect(nodeColor({ type: "draft", data: { running: true } })).toBe("var(--accent)");
  });

  it("navigates to the minimap's graph coordinates without changing zoom or selection", async () => {
    const { wrapper, setCenter, MiniMap } = setup();
    await flushPromises();
    await wrapper.find(".graph-controls button[aria-pressed]").trigger("click");
    await flushPromises();
    setCenter.mockClear();
    wrapper
      .findComponent(MiniMap)
      .vm.$emit("click", { position: { x: 1024, y: -800 }, event: new MouseEvent("click") });
    expect(setCenter).toHaveBeenCalledExactlyOnceWith(1024, -800, { zoom: 0.4 });
    expect(useSessionStore().focusedNode).toBeNull();
  });

  it("uses retained measurements when the current node has been removed by viewport filtering", async () => {
    const { wrapper, setCenter, findNode } = setup();
    await flushPromises();
    findNode.mockReturnValueOnce({ dimensions: { width: 280, height: 200 }, handleBounds: { source: [], target: [] } });
    wrapper
      .findComponent({ name: "VueFlow" })
      .vm.$emit("nodesChange", [{ type: "dimensions", id: "turn:a", dimensions: { width: 280, height: 200 } }]);
    setCenter.mockClear();
    await wrapper.find(".graph-controls button:last-child").trigger("click");
    await flushPromises();
    expect(setCenter).toHaveBeenCalledExactlyOnceWith(188, 148, { zoom: 0.9, duration: 280 });
  });

  it("retains event measurements without a mounted flow node, including after its content changes", async () => {
    const { wrapper, setCenter } = setup();
    await flushPromises();
    wrapper
      .findComponent({ name: "VueFlow" })
      .vm.$emit("nodesChange", [{ type: "dimensions", id: "turn:a", dimensions: { width: 280, height: 122 } }]);
    const session = useSessionStore();
    const current = session.current!;
    session.applySnapshot({
      ...current,
      projection: {
        ...current.projection,
        nodes: current.projection.nodes.map((node) => ({ ...node, running: true })),
      },
    });
    await flushPromises();
    setCenter.mockClear();
    await wrapper.find(".graph-controls button:last-child").trigger("click");
    await flushPromises();
    expect(setCenter).toHaveBeenCalledExactlyOnceWith(188, 109, { zoom: 0.9, duration: 280 });
  });

  it("recenters the current node at a readable zoom when its toolbar button is clicked", async () => {
    const { wrapper, viewport, setCenter } = setup();
    await flushPromises();
    viewport.x = -4000;
    viewport.y = 2000;
    setCenter.mockClear();
    await wrapper.find(".graph-controls button:last-child").trigger("click");
    await flushPromises();
    expect(setCenter).toHaveBeenCalledExactlyOnceWith(208, 121, { zoom: 0.9, duration: 0 });
  });

  it("discards delayed centering after a newer selection and leaves visible cards in place", async () => {
    const { wrapper, viewport, setCenter } = setup();
    await flushPromises();
    const session = useSessionStore();
    const current = session.current!;
    const entries = [
      ...current.entries,
      { type: "message", id: "b", parentId: null, timestamp: "2026-01-01", message: { role: "user", content: "B" } },
    ];
    session.applySnapshot({ ...current, entries, projection: projectSession(entries, "a") });
    await flushPromises();
    const graph = (wrapper.vm as any).$.setupState;
    viewport.x = -5000;
    let release!: () => void;
    vi.mocked(nextFrame).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    setCenter.mockClear();
    const first = graph.select("turn:a");
    await flushPromises();
    await graph.select("turn:b");
    expect(setCenter).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(setCenter).toHaveBeenCalledTimes(1);
    expect(session.focusedNode).toBe("turn:b");
    viewport.x = 0;
    viewport.y = 0;
    setCenter.mockClear();
    await graph.select("turn:a");
    expect(setCenter).not.toHaveBeenCalled();
  });
});
