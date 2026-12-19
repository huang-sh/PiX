import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Workbench from "../../src/renderer/features/workbench/Workbench.vue";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";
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
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    // Boot restore never reopens chat; the tests expand both pixel panels so a
    // collapse can land.
    layout.layout.collapsed.chat = false;
    layout.layout.collapsed.content = false;
    // ResizablePanel stubs declare the reka events and carry collapse/expand/
    // resize for store-driven syncs; the group stub mirrors reka's real DOM
    // contract (id becomes data-panel-group-id, never an id attribute).
    wrapper = mount(Workbench, {
      attachTo: document.body,
      global: {
        plugins: [pinia, i18n],
        stubs: {
          ResizablePanelGroup: { props: ["id"], template: '<div :data-panel-group-id="id"><slot /></div>' },
          ResizablePanel: {
            emits: ["collapse", "expand", "resize"],
            template: "<div><slot /></div>",
            methods: { collapse() {}, expand() {}, resize() {} },
          },
          ResizableHandle: { template: "<div />" },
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

  function activateHandle(input: "pointer" | "keyboard") {
    const group = panel === "chat" ? "pix-primary" : "pix-workbench";
    const handle = wrapper!.get(`[data-panel-group-id="${group}"] > .resize-handle`);
    handle.element.setAttribute("data-resize-handle-active", input);
    return handle;
  }

  const panelElement = () => wrapper!.find(`#${elementId}`).element as HTMLElement;

  it("animates a collapse that lands mid-drag and clears the style afterwards", async () => {
    await mountWorkbench();
    vi.useFakeTimers();
    // Simulate an active handle drag, like reka marks it while the pointer is down.
    activateHandle("pointer");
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

    await layout.setCollapsed(panel, true);
    panelComponent().vm.$emit("collapse");
    await nextTick();

    expect(panelElement().style.flexBasis).toBe("0px");
    expect(panelElement().style.transition).toBe("");
  });

  it("does not treat a focused keyboard handle as a pointer drag", async () => {
    await mountWorkbench();
    const handle = activateHandle("keyboard");
    // Focus alone is not a resize. Reka emits collapse during the key event.
    panelComponent().vm.$emit("collapse");
    await nextTick();
    expect(useLayoutStore().layout.collapsed[panel]).toBe(false);
    handle.element.addEventListener("keydown", () => panelComponent().vm.$emit("collapse"), { once: true });
    await handle.trigger("keydown", { key: "End" });
    expect(useLayoutStore().layout.collapsed[panel]).toBe(true);
    expect(panelElement().style.transition).toBe("");
  });

  it("a reverse drag landing in the arm window disarms the glide immediately", async () => {
    await mountWorkbench();
    vi.useFakeTimers();
    activateHandle("pointer");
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
    activateHandle("pointer");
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

describe("Canvas keyboard resizing with real Reka splitters", () => {
  let wrapper: ReturnType<typeof mount> | undefined;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1600);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      bottom: 800,
      right: 1600,
      width: 1600,
      height: 800,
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
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.layout.collapsed.chat = false;
    layout.layout.collapsed.content = false;
    wrapper = mount(
      {
        components: { Workbench },
        props: ["show"],
        template: '<KeepAlive><Workbench v-if="show" /></KeepAlive>',
      },
      {
        props: { show: true },
        attachTo: document.body,
        global: {
          plugins: [pinia, i18n],
          stubs: {
            GraphPanel: true,
            ToolPanel: true,
            BranchContextPanel: true,
            SessionNavigator: true,
            PixieSessionPanel: true,
          },
        },
      },
    );
    await flushPromises();
    return layout;
  }

  it.each(["chat", "content"] as const)(
    "saves deliberate %s arrow-key resizes while the handle is focused",
    async (panel) => {
      const layout = await mountRealSplitters();
      const group = panel === "chat" ? "pix-primary" : "pix-workbench";
      const handle = wrapper!.get(`[data-resize-handle][data-panel-group-id="${group}"]`);
      (handle.element as HTMLElement).focus();
      await nextTick();
      expect(document.activeElement).toBe(handle.element);
      const before = layout.layout.widths[panel];
      vi.useFakeTimers();
      await handle.trigger("keydown", { key: "ArrowLeft" });
      await nextTick();

      expect(layout.layout.widths[panel]).toBeGreaterThan(before);
      expect((wrapper!.get(`#${panel}-panel`).element as HTMLElement).style.flexBasis).toBe(
        `${layout.layout.widths[panel]}px`,
      );
      await vi.advanceTimersByTimeAsync(250);
      const saves = vi.mocked(desktop.invoke).mock.calls.filter(([route]) => route === "layout.save");
      expect(saves.at(-1)?.[1]).toMatchObject({ layout: { widths: { [panel]: layout.layout.widths[panel] } } });
    },
  );

  it("does not persist tools shrinking to fit the workbench", async () => {
    const layout = await mountRealSplitters();
    const before = layout.layout.widths.content;
    wrapper!.findComponent("#content-panel").vm.$emit("resize", 240);
    await nextTick();
    expect(layout.layout.widths.content).toBe(before);
    expect(wrapper!.get<HTMLElement>("#content-panel").element.style.flexBasis).toBe(`${before}px`);
    await layout.setCollapsed("content", true);
    wrapper!.findComponent("#content-panel").vm.$emit("expand");
    await nextTick();
    expect(layout.layout.collapsed.content).toBe(true);
  });

  it("keeps automatic chat constraints out of the pinned width preference", async () => {
    const layout = await mountRealSplitters();
    const before = layout.layout.widths.chat;
    await layout.openChatColumn("turn:pinned");
    const pinned = layout.layout.widths.chat;
    const chat = wrapper!.findComponent("#chat-panel");
    chat.vm.$emit("resize", 374);
    chat.vm.$emit("collapse");
    await nextTick();
    expect(layout.layout.widths.chat).toBe(pinned);
    expect(layout.layout.collapsed.chat).toBe(false);
    layout.closeChatColumn("turn:pinned");
    expect(layout.layout.widths.chat).toBe(before);
  });

  it("preserves the preferred tools width on automatic or focus-only resizes in Pixie", async () => {
    const layout = await mountRealSplitters();
    layout.mode = "pixie";
    await flushPromises();
    const handle = wrapper!.get('[data-resize-handle][data-panel-group-id="pix-workbench"]');
    const before = layout.layout.widths.content;
    const content = wrapper!.get<HTMLElement>("#content-panel");
    const preferred = content.element.style.flexBasis;
    (handle.element as HTMLElement).focus();
    await nextTick();
    expect(document.activeElement).toBe(handle.element);
    handle.element.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    wrapper!.findComponent("#content-panel").vm.$emit("resize", parseFloat(preferred) - 40);
    await nextTick();
    expect(layout.layout.widths.content).toBe(before);
    expect(content.element.style.flexBasis).toBe(preferred);
  });

  it("keeps preferred sizes through restore animations while accepting deliberate keyboard resizes", async () => {
    const layout = await mountRealSplitters();
    let finish!: () => void;
    const transition = new Promise<void>((resolve) => {
      finish = resolve;
    });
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
});
