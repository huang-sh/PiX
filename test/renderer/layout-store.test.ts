import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { toRaw } from "vue";
import type { LayoutState } from "../../src/shared/types";
import { useLayoutStore } from "../../src/renderer/stores/layout";

describe("layout store", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("restores activity bar mode and defaults older layouts to pinned", async () => {
    const layout = useLayoutStore();
    const saved = structuredClone(toRaw(layout.layout));
    delete saved.activityBarPinned;
    layout.hydrate(saved);
    expect(layout.layout.activityBarPinned).toBe(true);
    await layout.setActivityBarPinned(false);
    layout.hydrate(structuredClone(toRaw(layout.layout)));
    expect(layout.layout.activityBarPinned).toBe(false);
  });

  it("opens Pixie branch context in the preview and closes both without changing Canvas panels", async () => {
    const layout = useLayoutStore();
    await layout.setCollapsed("chat", false);
    expect(layout.chatCollapsed).toBe(false);
    layout.mode = "pixie";
    expect(layout.pixiePreviewOpen).toBe(false);
    expect(layout.chatCollapsed).toBe(true);

    await layout.toggle("chat");
    expect(layout.pixiePreviewOpen).toBe(true);
    expect(layout.chatCollapsed).toBe(false);
    layout.setPixiePreviewOpen(false);
    expect(layout.chatCollapsed).toBe(true);
    expect(layout.pixiePreviewOpen).toBe(false);

    layout.mode = "canvas";
    expect(layout.chatCollapsed).toBe(false);
    expect(layout.layout.collapsed.chat).toBe(false);
  });

  it("leaves Pixie mode together with its canvas preview", () => {
    const layout = useLayoutStore();
    layout.setMode("pixie");
    layout.setPixiePreviewOpen(true);
    expect(layout.pixiePreviewOpen).toBe(true);

    layout.setMode("canvas");

    expect(layout.mode).toBe("canvas");
    expect(layout.pixiePreviewOpen).toBe(false);
  });

  it("keeps graph outside the collapsible panel state", async () => {
    const layout = useLayoutStore();
    await layout.setCollapsed("chat", false);
    await layout.openTool("files");

    expect(layout.layout.collapsed).toEqual({
      navigator: true,
      chat: false,
      content: false,
    });
    expect(layout.contentSection).toBe("files");
    expect(layout.contentTabs).toEqual(["files"]);
    expect("graph" in layout.layout.collapsed).toBe(false);
  });

  it("defaults the session navigator to auto-hide and persists its pinned mode", async () => {
    const layout = useLayoutStore();
    expect(layout.layout.navigatorPinned).toBe(false);

    await layout.toggleNavigatorPinned();
    expect(layout.layout.navigatorPinned).toBe(true);
    expect(layout.layout.collapsed.navigator).toBe(false);
    await layout.toggle("navigator");
    expect(layout.layout.navigatorPinned).toBe(true);
    expect(layout.layout.collapsed.navigator).toBe(true);
    await layout.toggleNavigatorPinned();
    expect(layout.layout.navigatorPinned).toBe(false);
    expect(layout.layout.collapsed.navigator).toBe(false);
  });

  it("restores fixed open/closed states and widths, but starts auto-hide closed", () => {
    const layout = useLayoutStore();
    for (const pinned of [true, false]) {
      for (const collapsed of [true, false]) {
        const saved = structuredClone({
          ...toRaw(layout.layout),
          navigatorPinned: pinned,
          widths: { navigator: 312, chat: 356, content: 320 },
          collapsed: { navigator: collapsed, chat: true, content: true },
        });
        layout.hydrate(saved);
        expect(layout.layout.navigatorPinned).toBe(pinned);
        expect(layout.layout.collapsed.navigator).toBe(pinned ? collapsed : true);
        expect(layout.layout.widths.navigator).toBe(312);
      }
    }
  });

  it("starts with the tool panel closed when no tabs exist", () => {
    const layout = useLayoutStore();
    const savedLayout: LayoutState = {
      widths: { navigator: 248, chat: 356, content: 620 },
      collapsed: { navigator: false, chat: false, content: false },
      minimap: false,
      utility: { open: false, collapsed: false, height: 250, activeTab: "terminal" },
    };

    layout.hydrate(savedLayout);

    expect(layout.contentTabs).toEqual([]);
    expect(layout.layout.collapsed.content).toBe(true);
    expect(savedLayout.collapsed.content).toBe(false);
  });

  it("drops the legacy global composer flag from saved layouts", () => {
    const layout = useLayoutStore();
    const savedLayout = {
      widths: { navigator: 248, chat: 356, content: 620 },
      collapsed: { navigator: false, chat: false, content: false },
      minimap: false,
      utility: { open: false, collapsed: false, height: 250, activeTab: "terminal" },
      composer: { open: true },
    } as LayoutState;

    layout.hydrate(savedLayout);

    // Composer expansion is per-column ephemeral state; a saved flag must not
    // survive hydration only to be written back forever.
    expect(layout.layout).not.toHaveProperty("composer");
  });

  it("migrates inflated legacy side-panel widths once", () => {
    const layout = useLayoutStore();
    layout.hydrate({
      widths: { navigator: 390, chat: 547, content: 320 },
      collapsed: { navigator: false, chat: false, content: true },
      minimap: false,
      utility: { open: false, collapsed: false, height: 250, activeTab: "terminal" },
    } as LayoutState);

    expect(layout.layout.version).toBe(5);
    expect(layout.layout.widths).toEqual({ navigator: 248, chat: 356, content: 320, settings: 260 });
    expect(layout.layout.collapsed.chat).toBe(true);
  });

  it.each([
    [380, undefined],
    [562, 562],
  ])("migrates the old Pixie width %s without losing custom widths", (pixie, expected) => {
    const layout = useLayoutStore();
    const saved = structuredClone(toRaw(layout.layout));
    saved.version = 4;
    saved.widths.pixie = pixie;

    layout.hydrate(saved);

    expect(layout.layout.version).toBe(5);
    expect(layout.layout.widths.pixie).toBe(expected);
  });

  it.each([
    [312, 312],
    [Number.NaN, undefined],
    [0, undefined],
    [-1, undefined],
  ])("restores the conversation sidebar width %s only when usable", (pixieSession, expected) => {
    const layout = useLayoutStore();
    const saved = structuredClone(toRaw(layout.layout));
    saved.widths.pixieSession = pixieSession;

    layout.hydrate(saved);

    expect(layout.layout.widths.pixieSession).toBe(expected);
  });

  it("collapses the chat panel on hydrate even when it was saved expanded", () => {
    const layout = useLayoutStore();
    layout.hydrate({
      version: 3,
      widths: { navigator: 248, chat: 356, content: 320 },
      collapsed: { navigator: false, chat: false, content: true },
      minimap: false,
      utility: { open: false, collapsed: false, height: 250, activeTab: "terminal" },
    } as LayoutState);

    expect(layout.layout.collapsed.chat).toBe(true);
  });

  it("keeps the minimap off by default and persists its toggle", async () => {
    const layout = useLayoutStore();
    expect(layout.layout.minimap).toBe(false);
    await layout.toggleMinimap();
    expect(layout.layout.minimap).toBe(true);
  });

  it("keeps multiple tool tabs and selects an adjacent tab when closing", async () => {
    const layout = useLayoutStore();
    await layout.openTool("files");
    await layout.openTool("terminal");
    await layout.openTool("browser");
    await layout.openTool("terminal");

    expect(layout.contentTabs).toEqual(["files", "terminal", "browser"]);
    expect(layout.contentSection).toBe("terminal");

    await layout.closeTool("terminal");
    expect(layout.contentTabs).toEqual(["files", "browser"]);
    expect(layout.contentSection).toBe("browser");

    await layout.closeTool("files");
    await layout.closeTool("browser");
    expect(layout.contentSection).toBe("home");
    expect(layout.layout.collapsed.content).toBe(true);
  });
});
