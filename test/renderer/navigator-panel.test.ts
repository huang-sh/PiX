import { measureSplitter, mouse } from "./splitter";
import { mount, shallowMount, type VueWrapper } from "@vue/test-utils";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AppTitlebar from "../../src/renderer/features/workbench/AppTitlebar.vue";
import Workbench from "../../src/renderer/features/workbench/Workbench.vue";
import SessionNavigator from "../../src/renderer/features/navigator/SessionNavigator.vue";
import NavigatorMenu from "../../src/renderer/features/navigator/NavigatorMenu.vue";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";
import { useSessionStore } from "../../src/renderer/stores/session";
import { i18n } from "../../src/renderer/i18n";
import { projectSession } from "../../src/shared/session";
import type { SessionSnapshot } from "../../src/shared/types";

vi.mock("../../src/renderer/features/graph/GraphPanel.vue", () => ({
  default: { template: '<div class="graph-test" tabindex="0" />' },
}));
vi.mock("../../src/renderer/features/branch-context/BranchContextPanel.vue", () => ({
  default: { template: "<div />" },
}));
vi.mock("../../src/renderer/features/tools/ToolPanel.vue", () => ({ default: { template: "<div />" } }));

describe("session panel controls", () => {
  let wrapper: VueWrapper;
  let layout: ReturnType<typeof useLayoutStore>;
  const button = () => wrapper.get('[data-action="navigator-panel"]');
  const panel = () => wrapper.get("#navigator-panel");
  const pin = () => wrapper.get('[data-action="navigator-pin"]');
  const clickEvent = async (detail: number, type = "click") => {
    button().element.dispatchEvent(new MouseEvent(type, { bubbles: true, detail }));
    await nextTick();
  };
  const singleClick = () => clickEvent(1);

  beforeEach(() => {
    vi.useFakeTimers();
    measureSplitter(248);
    const pinia = createPinia();
    setActivePinia(pinia);
    useWorkspaceStore().hydrate({ name: "project", path: "/project" });
    useSessionStore().activeProjectId = "local:/project";
    layout = useLayoutStore();
    layout.hydrated = true;
    wrapper = mount(
      { components: { AppTitlebar, Workbench }, template: "<AppTitlebar /><Workbench />" },
      {
        attachTo: document.body,
        global: {
          plugins: [pinia, i18n],
          stubs: {
            GraphPanel: { template: '<div class="graph-test" tabindex="0" />' },
            GitBranchPicker: true,
            PixieSessionPanel: true,
            BranchContextPanel: true,
            ToolPanel: true,
          },
        },
      },
    );
  });
  afterEach(() => {
    wrapper.unmount();
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("keeps saved sessions and panel controls accessible on the welcome screen", async () => {
    const graph = wrapper.get(".graph-test").element;
    useWorkspaceStore().hydrate(null);
    useSessionStore().activeProjectId = "";
    const record = {
      id: "local:/saved",
      project: { name: "saved", path: "/saved" },
      sessions: [
        {
          id: "saved-session",
          path: "/saved/session.jsonl",
          name: "saved session",
          cwd: "/saved",
          created: "2026-10-27T00:00:00Z",
          modified: "2026-10-27T00:00:00Z",
          messageCount: 1,
          firstMessage: "hello",
        },
      ],
      lastOpened: "",
      connected: false,
    };
    useSessionStore().projects = [record];
    await nextTick();
    expect(wrapper.get("#graph-panel [data-welcome]").exists()).toBe(true);
    expect(wrapper.get(".graph-test").isVisible()).toBe(false);

    await singleClick();
    expect(panel().isVisible()).toBe(true);
    await wrapper.get(".project-main").trigger("click");
    await wrapper.get(".session-item").trigger("click");
    expect(wrapper.getComponent(Workbench).emitted("openProjectSession")?.[0]).toEqual([
      record,
      record.sessions[0]!.path,
    ]);
    await pin().trigger("click");
    expect(layout.layout.navigatorPinned).toBe(true);
    await wrapper.get('[data-action="welcome-open-project"]').trigger("click");
    expect(wrapper.getComponent(Workbench).emitted("pickProject")).toHaveLength(1);

    useWorkspaceStore().hydrate(record.project);
    await nextTick();
    expect(wrapper.find("[data-welcome]").exists()).toBe(false);
    expect(wrapper.get(".graph-test").isVisible()).toBe(true);
    expect(wrapper.get(".graph-test").element).toBe(graph);
  });

  it("disables project-scoped import and refresh until a project is selected", async () => {
    const session = useSessionStore();
    const importSession = vi.spyOn(session, "importSession").mockResolvedValue();
    const refresh = vi.spyOn(session, "refresh").mockResolvedValue();
    useWorkspaceStore().hydrate(null);
    session.activeProjectId = "";
    await singleClick();
    const actions = wrapper.findAll(".navigator-actions button").slice(1);
    for (const action of actions) {
      expect(action.attributes("disabled")).toBeDefined();
      await action.trigger("click");
    }
    expect(importSession).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();

    useWorkspaceStore().hydrate({ name: "project", path: "/project" });
    session.activeProjectId = "local:/project";
    await nextTick();
    for (const action of actions) {
      expect(action.attributes("disabled")).toBeUndefined();
      await action.trigger("click");
    }
    expect(importSession).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("keeps the canvas session toggle on the left and names the next action", async () => {
    expect(wrapper.get(".app-titlebar-left [data-action=navigator-panel]").element).toBe(button().element);
    expect(
      wrapper
        .get(".app-titlebar-right")
        .findAll("button")
        .map((item) => item.attributes("data-action")),
    ).toEqual(["chat-panel", "tool-panel"]);
    expect(button().attributes("aria-label")).toBe(i18n.global.t("titlebar.expandNavigator"));
    await singleClick();
    expect(button().attributes("aria-label")).toBe(i18n.global.t("titlebar.collapseNavigator"));
    expect(button().attributes("aria-expanded")).toBe("true");
    layout.screen = "settings";
    await nextTick();
    expect(wrapper.find("[data-action=navigator-panel]").exists()).toBe(false);
  });

  it("toggles immediately and changes pinning only through the header pin button", async () => {
    await singleClick();
    expect(layout.layout.collapsed.navigator).toBe(false);
    expect(panel().classes()).toContain("floating");
    expect(layout.layout.navigatorPinned).toBe(false);

    const save = vi.spyOn(layout, "save");
    await pin().trigger("click");
    expect(save).toHaveBeenCalledTimes(1);
    expect(layout.layout.navigatorPinned).toBe(true);
    expect(layout.layout.collapsed.navigator).toBe(false);
    expect(pin().attributes("aria-pressed")).toBe("true");
    expect(panel().classes()).not.toContain("floating");

    await singleClick();
    expect(layout.layout.collapsed.navigator).toBe(true);
    expect(layout.layout.navigatorPinned).toBe(true);
    await singleClick();
    await wrapper.get(".graph-test").trigger("pointerdown");
    await vi.advanceTimersByTimeAsync(5000);
    expect(layout.layout.collapsed.navigator).toBe(false);
    expect(layout.layout.navigatorPinned).toBe(true);

    await pin().trigger("click");
    expect(layout.layout.navigatorPinned).toBe(false);
    expect(layout.layout.collapsed.navigator).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(layout.layout.collapsed.navigator).toBe(true);
  });

  it.each([false, true])("double clicks only toggle visibility when pinned=%s", async (pinned) => {
    layout.layout.navigatorPinned = pinned;
    const save = vi.spyOn(layout, "save");
    await clickEvent(1);
    expect(layout.layout.collapsed.navigator).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    await clickEvent(2);
    await clickEvent(2, "dblclick");
    expect(layout.layout.collapsed.navigator).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(layout.layout.collapsed.navigator).toBe(true);
    expect(layout.layout.navigatorPinned).toBe(pinned);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("resumes auto-hide when an open menu is unmounted by a list update", async () => {
    await singleClick();
    const navigator = wrapper.getComponent(SessionNavigator);
    const menu = shallowMount(NavigatorMenu, {
      props: { onOpenChange: (open: boolean) => navigator.vm.$emit("menuOpenChange", open) },
    });
    menu.getComponent(DropdownMenu).vm.$emit("update:open", true);
    await nextTick();
    await vi.advanceTimersByTimeAsync(3000);
    expect(layout.layout.collapsed.navigator).toBe(false);
    menu.unmount();
    await nextTick();
    await vi.advanceTimersByTimeAsync(1000);
    expect(layout.layout.collapsed.navigator).toBe(true);
  });

  it("protects a newly opened panel, reading, search focus, menus and resizing", async () => {
    await singleClick();
    await vi.advanceTimersByTimeAsync(1900);
    expect(layout.layout.collapsed.navigator).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(layout.layout.collapsed.navigator).toBe(true);

    await singleClick();
    await panel().trigger("mouseenter");
    await vi.advanceTimersByTimeAsync(3000);
    expect(layout.layout.collapsed.navigator).toBe(false);
    const search = wrapper.get<HTMLInputElement>(".session-search input");
    search.element.focus();
    await panel().trigger("mouseleave");
    await vi.advanceTimersByTimeAsync(3000);
    expect(layout.layout.collapsed.navigator).toBe(false);
    search.element.blur();
    await nextTick();

    const navigator = wrapper.getComponent(SessionNavigator);
    navigator.vm.$emit("menuOpenChange", true);
    await nextTick();
    await vi.advanceTimersByTimeAsync(3000);
    expect(layout.layout.collapsed.navigator).toBe(false);
    navigator.vm.$emit("menuOpenChange", false);
    await nextTick();

    const resize = wrapper.get<HTMLElement>(".navigator-resize");
    mouse(resize.element, "mousedown", 248);
    mouse(resize.element, "mousemove", 312);
    await vi.advanceTimersByTimeAsync(3000);
    expect(layout.layout.collapsed.navigator).toBe(false);
    expect(layout.layout.widths.navigator).toBe(312);
    mouse(resize.element, "mouseup", 312);
    await vi.advanceTimersByTimeAsync(1000);
    expect(layout.layout.collapsed.navigator).toBe(true);
  });

  it("outside clicks close only auto-hide, and keyboard activation preserves the mode", async () => {
    await clickEvent(0);
    expect(layout.layout.collapsed.navigator).toBe(false);
    await wrapper.get(".graph-test").trigger("pointerdown");
    expect(layout.layout.collapsed.navigator).toBe(true);
    expect(layout.layout.navigatorPinned).toBe(false);
    await singleClick();
    await pin().trigger("click");
    await clickEvent(0);
    expect(layout.layout.collapsed.navigator).toBe(true);
    expect(layout.layout.navigatorPinned).toBe(true);
  });

  it("cleans up hide timers on unmount", async () => {
    await clickEvent(1);
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(5000);
    expect(layout.layout.collapsed.navigator).toBe(false);
  });

  it("floats Pixie's task list inside chat without showing or changing the Canvas navigator", async () => {
    const graph = wrapper.get(".graph-test").element;
    const card = () => wrapper.find("#pixie-chat-panel [data-pixie-tasks]");
    const cardVisible = () => card().exists() && card().isVisible();
    expect(layout.layout.collapsed.navigator).toBe(true);
    layout.mode = "pixie";
    await nextTick();

    expect(wrapper.find('[data-action="navigator-panel"]').exists()).toBe(false);
    expect(panel().isVisible()).toBe(false);
    expect(cardVisible()).toBe(false);
    const tasks = wrapper.get('[data-action="pixie-tasks"]');
    await tasks.trigger("click");
    await vi.advanceTimersByTimeAsync(30);
    expect(cardVisible()).toBe(true);
    expect(panel().isVisible()).toBe(false);
    expect(tasks.attributes("aria-expanded")).toBe("true");
    expect(wrapper.get(".graph-test").element).toBe(graph);
    await card().trigger("keydown", { key: "Escape" });
    expect(cardVisible()).toBe(false);
    expect(layout.mode).toBe("pixie");
    expect(document.activeElement).toBe(tasks.element);
    await tasks.trigger("click");
    await vi.advanceTimersByTimeAsync(30);
    expect(cardVisible()).toBe(true);
    await tasks.trigger("click");
    await vi.advanceTimersByTimeAsync(30);
    expect(cardVisible()).toBe(false);
    expect(tasks.attributes("aria-expanded")).toBe("false");

    layout.mode = "canvas";
    await nextTick();
    expect(wrapper.findComponent(SessionNavigator).exists()).toBe(true);
    expect(button().attributes("aria-expanded")).toBe("false");
    expect(panel().isVisible()).toBe(false);
    expect(wrapper.get(".graph-test").element).toBe(graph);
  });

  it("keeps Canvas pinned branches mounted and out of the Pixie overlay", async () => {
    const entries = ["a", "b"].map((id) => ({
      type: "message",
      id,
      parentId: null,
      timestamp: "2026-10-27T00:00:00Z",
      message: { role: "user", content: id },
    }));
    useSessionStore().current = {
      session: {
        id: "pinned-branches",
        path: "/project/pinned.jsonl",
        cwd: "/project",
        created: "",
        modified: "",
        messageCount: entries.length,
        firstMessage: "a",
      },
      entries,
      projection: projectSession(entries, "a"),
      runtime: { available: true },
    } as SessionSnapshot;
    await nextTick();
    layout.chatColumns = ["turn:a", "turn:b"];
    await layout.setCollapsed("chat", false);
    await nextTick();
    const columns = wrapper.findAll("#chat-panel .chat");
    expect(columns).toHaveLength(3);

    layout.mode = "pixie";
    await layout.setCollapsed("chat", false);
    await nextTick();
    expect(columns.map((column) => column.isVisible())).toEqual([true, false, false]);

    layout.mode = "canvas";
    await nextTick();
    expect(wrapper.findAll("#chat-panel .chat").map((column) => column.element)).toEqual(
      columns.map((column) => column.element),
    );
    expect(columns.every((column) => column.isVisible())).toBe(true);
  });
});
