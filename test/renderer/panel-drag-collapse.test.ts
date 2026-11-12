import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Workbench from "../../src/renderer/features/workbench/Workbench.vue";
import { usePixieStore } from "../../src/renderer/stores/pixie";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { i18n } from "../../src/renderer/i18n";
import { desktop } from "../../src/renderer/api";
import * as frame from "../../src/renderer/lib/frame";
import type { PanelId } from "../../src/shared/types";
import type { SettingsBundle } from "../../src/shared/types";

const settings = {
  app: {
    language: "system",
    theme: "system",
    density: "comfortable",
    confirmDestructiveActions: true,
    browserHome: "https://pi.dev",
    openLastSessionOnStartup: false,
    enterToSend: true,
    openLinksInApp: true,
    closeToTray: true,
    canvasDotGrid: true,
    canvasDotGridSpacing: 24,
    canvasDotGridDotSize: 4,
  },
  piGlobal: {},
  piProject: {},
  effective: {},
  paths: { app: "", global: "", project: "" },
} satisfies SettingsBundle;

describe.each([
  { panel: "chat" as PanelId, elementId: "chat-panel" },
  { panel: "content" as PanelId, elementId: "content-panel" },
])("$panel drag-collapse glide", ({ panel, elementId }) => {
  let wrapper: ReturnType<typeof mountWorkbench> | undefined;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    setActivePinia(createPinia());
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    vi.useRealTimers();
  });

  async function mountWorkbench() {
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    layout.hydrate(settings);
    // Boot restore never reopens chat; the tests expand both pixel panels so a
    // collapse can land.
    layout.layout.collapsed.chat = false;
    layout.layout.collapsed.content = false;
    // SplitterPanel stubs declare the reka events and carry collapse/expand/
    // resize for store-driven syncs; the group stub mirrors reka's real DOM
    // contract (id becomes data-panel-group-id, never an id attribute).
    wrapper = mount(Workbench, {
      attachTo: document.body,
      global: {
        plugins: [pinia, i18n],
        stubs: {
          SplitterGroup: { props: ["id"], template: '<div :data-panel-group-id="id"><slot /></div>' },
          SplitterPanel: {
            emits: ["collapse", "expand", "resize"],
            template: "<div><slot /></div>",
            methods: { collapse() {}, expand() {}, resize() {} },
          },
          SplitterResizeHandle: { template: "<div />" },
          GraphPanel: true,
          ToolPanel: true,
          BranchContextPanel: true,
        },
      },
    });
    await flushPromises();
    return wrapper;
  }

  function panelComponent() {
    return wrapper!.findComponent(`#${elementId}`);
  }

  const panelElement = () => wrapper!.find(`#${elementId}`).element as HTMLElement;

  it("marks space-driven folds as temporary while keeping explicit drag folds", async () => {
    await mountWorkbench();
    usePixieStore().visible = true;
    const layout = useLayoutStore();
    panelComponent().vm.$emit("collapse");
    await nextTick();
    expect(layout.spaceCollapsed).toContain(panel);
    await layout.restoreSpacePanels();
    await nextTick();
    document.querySelector('[data-panel-group-id="pix-primary"] .resize-handle')!
      .setAttribute("data-resize-handle-active", "true");
    panelComponent().vm.$emit("collapse");
    await nextTick();
    expect(layout.spaceCollapsed).not.toContain(panel);
    expect(layout.layout.collapsed[panel]).toBe(true);
  });

  it("animates a collapse that lands mid-drag and clears the style afterwards", async () => {
    await mountWorkbench();
    vi.useFakeTimers();
    // Simulate an active handle drag, like reka marks it while the pointer is down.
    document.querySelector('[data-panel-group-id="pix-primary"] .resize-handle')!
      .setAttribute("data-resize-handle-active", "true");
    const layout = useLayoutStore();

    panelComponent().vm.$emit("collapse");
    await nextTick();

    expect(layout.layout.collapsed[panel]).toBe(true);
    expect(panelElement().style.flexBasis).toBe("0px");
    expect(panelElement().style.transition).toContain("260ms");

    vi.advanceTimersByTime(300);
    await nextTick();
    expect(panelElement().style.transition).toBe("");
  });

  it("does not animate a button-initiated collapse (no active handle)", async () => {
    await mountWorkbench();
    const layout = useLayoutStore();

    panelComponent().vm.$emit("collapse");
    await nextTick();

    expect(layout.layout.collapsed[panel]).toBe(true);
    expect(panelElement().style.transition).toBe("");
  });

  it("a reverse drag landing in the arm window disarms the glide immediately", async () => {
    await mountWorkbench();
    vi.useFakeTimers();
    document.querySelector('[data-panel-group-id="pix-primary"] .resize-handle')!
      .setAttribute("data-resize-handle-active", "true");
    const layout = useLayoutStore();

    panelComponent().vm.$emit("collapse");
    await nextTick();
    expect(panelElement().style.transition).toContain("260ms");

    panelComponent().vm.$emit("expand");
    await nextTick();
    expect(layout.layout.collapsed[panel]).toBe(false);
    expect(panelElement().style.transition).toBe("");
  });

  it("re-arming on repeated crossings reschedules instead of stacking timers", async () => {
    await mountWorkbench();
    vi.useFakeTimers();
    document.querySelector('[data-panel-group-id="pix-primary"] .resize-handle')!
      .setAttribute("data-resize-handle-active", "true");
    const layout = useLayoutStore();

    panelComponent().vm.$emit("collapse");
    await nextTick();
    vi.advanceTimersByTime(200);
    // A second crossing re-arms: the style must outlive the first deadline.
    panelComponent().vm.$emit("collapse");
    await nextTick();
    vi.advanceTimersByTime(100);
    expect(panelElement().style.transition).toContain("260ms");
    vi.advanceTimersByTime(200);
    await nextTick();
    expect(panelElement().style.transition).toBe("");
    expect(layout.layout.collapsed[panel]).toBe(true);
  });
});

describe("Pixie dock space coordination", () => {
  let wrapper: ReturnType<typeof mountWorkbench> | undefined;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    setActivePinia(createPinia());
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    vi.useRealTimers();
  });

  async function mountWorkbench(shellWidth: number) {
    // jsdom does no layout: feed the coordination the widths it would measure.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(shellWidth);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(7);
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    layout.hydrate(settings);
    layout.layout.navigatorPinned = true;
    layout.layout.collapsed.navigator = false;
    layout.layout.collapsed.chat = false;
    layout.layout.collapsed.content = false;
    layout.layout.widths.navigator = 248;
    layout.layout.widths.chat = 356;
    layout.layout.widths.content = 320;
    wrapper = mount(Workbench, {
      attachTo: document.body,
      global: {
        plugins: [pinia, i18n],
        stubs: {
          SplitterGroup: { props: ["id"], template: '<div :data-panel-group-id="id"><slot /></div>' },
          SplitterPanel: {
            emits: ["collapse", "expand", "resize"],
            template: "<div><slot /></div>",
            methods: { collapse() {}, expand() {}, resize() {} },
          },
          SplitterResizeHandle: { template: "<div />" },
          GraphPanel: true,
          ToolPanel: true,
          BranchContextPanel: true,
        },
      },
    });
    await flushPromises();
    return layout;
  }

  const dock = async () => {
    usePixieStore().visible = true;
    await nextTick();
    await flushPromises();
  };

  it("folds chat before tools and never touches saved widths", async () => {
    // A docked 1280px window: nav 248 + chat 356 + content 320 + handles in an
    // 864px shell leaves no canvas; folding chat alone restores one.
    const layout = await mountWorkbench(864);
    await dock();

    expect(layout.spaceCollapsed).toEqual(["chat"]);
    expect(layout.layout.collapsed.chat).toBe(true);
    expect(layout.layout.collapsed.content).toBe(false);
    expect(layout.layout.widths.chat).toBe(356);
    expect(layout.layout.widths.content).toBe(320);

    usePixieStore().visible = false;
    await layout.restoreSpacePanels();
    expect(layout.layout.collapsed.chat).toBe(false);
    expect(layout.spaceCollapsed).toEqual([]);
  });

  it("folds the tool panel too when the space truly runs out", async () => {
    // A docked 1080px shell cannot keep a node-card canvas with either panel.
    const layout = await mountWorkbench(664);
    await dock();

    expect(layout.spaceCollapsed).toEqual(["chat", "content"]);
    expect(layout.layout.widths.chat).toBe(356);

    usePixieStore().visible = false;
    await layout.restoreSpacePanels();
    expect(layout.layout.collapsed.chat).toBe(false);
    expect(layout.layout.collapsed.content).toBe(false);
  });

  function canvasWidth(layout: ReturnType<typeof useLayoutStore>, shellWidth: number) {
    return shellWidth - (layout.layout.navigatorPinned && !layout.layout.collapsed.navigator ? layout.layout.widths.navigator : 0)
      - (["chat", "content"] as const).reduce((sum, panel) =>
        sum + (layout.layout.collapsed[panel] ? 0 : layout.layout.widths[panel] + 7), 0);
  }

  it("restores temporary folds as space becomes available without hiding Pixie", async () => {
    const layout = await mountWorkbench(600);
    await dock();
    expect(layout.spaceCollapsed).toEqual(["chat", "content"]);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    layout.layout.widths.pixie = 350;
    await vi.waitFor(() => expect(layout.layout.collapsed.content).toBe(false));
    expect(layout.layout.collapsed.chat).toBe(true);
    expect(canvasWidth(layout, 1000)).toBeGreaterThanOrEqual(280);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1300);
    layout.layout.widths.pixie = 310;
    await vi.waitFor(() => expect(layout.spaceCollapsed).toEqual([]));
    expect(layout.layout.collapsed).toEqual({ navigator: false, chat: false, content: false });
    expect(layout.layout.widths).toMatchObject({ navigator: 248, chat: 356, content: 320 });
    expect(usePixieStore().visible).toBe(true);
  });

  it("does not restore a temporary fold that the user subsequently closed", async () => {
    const layout = await mountWorkbench(864);
    await dock();
    expect(layout.spaceCollapsed).toEqual(["chat"]);
    await layout.setCollapsed("chat", true);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1300);
    layout.layout.widths.pixie = 310;
    await flushPromises();
    expect(layout.layout.collapsed.chat).toBe(true);
    expect(layout.spaceCollapsed).toEqual([]);
  });

  it("keeps a reopened chat visible by folding other panels, even without a shell resize", async () => {
    const layout = await mountWorkbench(864);
    await dock();
    await layout.setCollapsed("chat", false);
    await flushPromises();

    expect(layout.layout.collapsed.chat).toBe(false);
    expect(canvasWidth(layout, 864)).toBeGreaterThanOrEqual(280);
    expect(layout.spaceCollapsed).toEqual(["content", "navigator"]);
    expect(layout.layout.widths).toMatchObject({ navigator: 248, chat: 356, content: 320 });

    usePixieStore().visible = false;
    await layout.restoreSpacePanels();
    await flushPromises();
    expect(layout.layout.collapsed).toEqual({ navigator: false, chat: false, content: false });
  });

  it("keeps newly opened tools rather than immediately folding them again", async () => {
    const layout = await mountWorkbench(864);
    await dock();
    await layout.setCollapsed("chat", false);
    await flushPromises();
    await layout.setCollapsed("content", false);
    await flushPromises();

    expect(layout.layout.collapsed.content).toBe(false);
    expect(layout.layout.collapsed.chat).toBe(true);
    expect(canvasWidth(layout, 864)).toBeGreaterThanOrEqual(280);
  });

  it("renegotiates when a floating navigator is pinned", async () => {
    const layout = await mountWorkbench(1000);
    layout.layout.navigatorPinned = false;
    await dock();
    expect(layout.spaceCollapsed).toEqual([]);
    await layout.toggleNavigatorPinned();
    await flushPromises();

    expect(layout.layout.collapsed.navigator).toBe(false);
    expect(layout.layout.collapsed.chat).toBe(true);
    expect(canvasWidth(layout, 1000)).toBeGreaterThanOrEqual(280);
  });

  it.each(["chat", "content", "navigator"] as const)("renegotiates %s width changes without losing preferred widths", async panel => {
    const layout = await mountWorkbench(1300);
    await dock();
    const width = panel === "navigator" ? 420 : layout.layout.widths[panel] + 200;
    await layout.setWidth(panel, width);
    await flushPromises();

    expect(layout.layout.collapsed[panel]).toBe(false);
    expect(layout.layout.widths[panel]).toBe(width);
    expect(canvasWidth(layout, 1300)).toBeGreaterThanOrEqual(280);
  });

  it("docks without folding when the canvas already fits", async () => {
    const layout = await mountWorkbench(1300);
    await dock();

    expect(layout.spaceCollapsed).toEqual([]);
    expect(layout.layout.collapsed.chat).toBe(false);
    expect(layout.layout.collapsed.content).toBe(false);
  });
});

describe("Pixie dock keyboard resizing with real Reka splitters", () => {
  let wrapper: ReturnType<typeof mount> | undefined;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1600);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1600, width: 1600, height: 800,
      toJSON() {},
    });
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    vi.useRealTimers();
  });

  async function mountRealSplitters() {
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    layout.hydrate(settings);
    layout.layout.collapsed.chat = false;
    layout.layout.collapsed.content = false;
    wrapper = mount({
      components: { Workbench },
      props: ["show"],
      template: '<KeepAlive><Workbench v-if="show" /></KeepAlive>',
    }, {
      props: { show: true },
      attachTo: document.body,
      global: {
        plugins: [pinia, i18n],
        stubs: { GraphPanel: true, ToolPanel: true, BranchContextPanel: true, SessionNavigator: true },
      },
    });
    await flushPromises();
    usePixieStore().visible = true;
    await flushPromises();
    return layout;
  }

  it.each(["chat", "content"] as const)("saves %s arrow-key resizes without an active-handle attribute", async panel => {
    const layout = await mountRealSplitters();
    const group = panel === "chat" ? "pix-primary" : "pix-workbench";
    const handle = wrapper!.get(`[data-resize-handle][data-panel-group-id="${group}"]`);
    (handle.element as HTMLElement).focus();
    await nextTick();
    expect(handle.attributes("data-resize-handle-active")).toBeUndefined();
    const before = layout.layout.widths[panel];
    vi.useFakeTimers();
    await handle.trigger("keydown", { key: "ArrowLeft" });
    await nextTick();

    expect(layout.layout.widths[panel]).toBeGreaterThan(before);
    expect((wrapper!.get(`#${panel}-panel`).element as HTMLElement).style.flexBasis)
      .toBe(`${layout.layout.widths[panel]}px`);
    await vi.advanceTimersByTimeAsync(250);
    const saves = vi.mocked(desktop.invoke).mock.calls.filter(([route]) => route === "layout.save");
    expect(saves.at(-1)?.[1]).toMatchObject({ layout: { widths: { [panel]: layout.layout.widths[panel] } } });

    // Focus alone must not authorize automatic width echoes after the key.
    const saved = layout.layout.widths[panel];
    wrapper!.findComponent(`#${panel}-panel`).vm.$emit("resize", saved - 40);
    await nextTick();
    expect(layout.layout.widths[panel]).toBe(saved);
  });

  it("does not treat focus-navigation keys as resize intent", async () => {
    const layout = await mountRealSplitters();
    const handle = wrapper!.get('[data-resize-handle][data-panel-group-id="pix-primary"]');
    const before = layout.layout.widths.chat;
    handle.element.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    wrapper!.findComponent("#chat-panel").vm.$emit("resize", before - 40);
    await nextTick();
    expect(layout.layout.widths.chat).toBe(before);
  });

  it("keeps preferred sizes through restore animations while accepting deliberate keyboard resizes", async () => {
    const layout = await mountRealSplitters();
    usePixieStore().visible = false;
    await flushPromises();
    let finish!: () => void;
    const transition = new Promise<void>(resolve => { finish = resolve; });
    const settling = vi.spyOn(frame, "whenTransitionsSettle").mockReturnValue(transition);
    try {
      await wrapper!.setProps({ show: false });
      await wrapper!.setProps({ show: true });
      await flushPromises();
      expect(settling).toHaveBeenCalled();
      for (const panel of ["chat", "content"] as const) {
        const before = layout.layout.widths[panel];
        const component = wrapper!.findComponent(`#${panel}-panel`);
        component.vm.$emit("resize", 310);
        component.vm.$emit("collapse");
        await nextTick();
        expect(layout.layout.widths[panel]).toBe(before);
        expect(layout.layout.collapsed[panel]).toBe(false);
        const handle = wrapper!.get(`.resize-handle:has(+ #${panel}-panel)`);
        await handle.trigger("keydown", { key: "ArrowLeft" });
        expect(layout.layout.widths[panel]).toBeGreaterThan(before);
      }
      const resizedWidths = { ...layout.layout.widths };
      finish();
      await flushPromises();
      expect(layout.layout.widths).toEqual(resizedWidths);
    } finally {
      finish();
      await flushPromises();
    }
  });

  it("processes a new restoration request received while an earlier restoration is settling", async () => {
    const layout = await mountRealSplitters();
    let finish!: () => void;
    const transition = new Promise<void>(resolve => { finish = resolve; });
    const settling = vi.spyOn(frame, "whenTransitionsSettle").mockReturnValue(transition);
    try {
      // A temporary fold now starts restoration immediately when it fits.
      await layout.collapseForSpace("chat");
      await wrapper!.setProps({ show: false });
      await wrapper!.setProps({ show: true });
      await flushPromises();
      expect(settling).toHaveBeenCalledOnce();
      usePixieStore().hide();
      // A second return arrives before the first animation finished.
      await wrapper!.setProps({ show: false });
      await wrapper!.setProps({ show: true });
      await flushPromises();
      finish();
      await flushPromises();
      await flushPromises();
      expect(settling).toHaveBeenCalledTimes(2);
      expect(layout.spaceCollapsed).toEqual([]);
      expect(layout.layout.collapsed.chat).toBe(false);
    } finally {
      finish();
      await flushPromises();
    }
  });
});
