import { ResizeObserverStub } from "./dom";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent, h, nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AppTitlebar from "../../src/renderer/features/workbench/AppTitlebar.vue";
import App from "../../src/renderer/App.vue";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../src/renderer/components/ui/dropdown-menu";
import { desktop } from "../../src/renderer/api";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";
import { i18n } from "../../src/renderer/i18n";
import type { ProjectInfo, SettingsBundle } from "../../src/shared/types";

enableAutoUnmount(afterEach);
const settle = async () => {
  await nextTick();
  await flushPromises();
  await nextTick();
};
const fixtures: Array<{ name: string; project: ProjectInfo | undefined; badge: string }> = [
  { name: "none", project: undefined, badge: "" },
  { name: "local", project: { name: "Local project", path: "/fixture/local" }, badge: "" },
  {
    name: "wsl",
    project: { name: "WSL project", path: "/fixture/wsl", remote: { kind: "wsl", distro: "Fixture Linux" } },
    badge: "WSL · Fixture Linux",
  },
  {
    name: "ssh",
    project: { name: "SSH project", path: "/fixture/ssh", remote: { kind: "ssh", host: "fixture.invalid" } },
    badge: "SSH · fixture.invalid",
  },
];
const actions = ["open-local-project", "connect-wsl", "disconnect-wsl"] as const;
const events = ["pickProject", "connectRemote", "disconnectRemote"] as const;
function menu() {
  return document.querySelector<HTMLElement>("[data-workspace-picker]");
}
function required(selector: string) {
  const e = document.querySelector<HTMLElement>(selector);
  if (!e) throw new Error(`Missing ${selector}`);
  return e;
}
function setup(project?: ProjectInfo) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useWorkspaceStore().project = project;
  useLayoutStore().hydrated = true;
  return pinia;
}
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  i18n.global.locale.value = "en";
});
afterEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll("[data-mock-handoff]").forEach((element) => element.remove());
});
describe("workspace action identities on the real titlebar", () => {
  for (const fixture of fixtures)
    it(`preserves the complete ${fixture.name} action set and summary`, async () => {
      const pinia = setup(fixture.project);
      const w = mount(AppTitlebar, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
      expect(menu()).toBeNull();
      const trigger = w.get('[data-action="workspace-picker"]');
      expect(trigger.text()).toContain(fixture.project?.name ?? i18n.global.t("titlebar.chooseWorkspace"));
      if (fixture.project) {
        (trigger.element as HTMLButtonElement).focus();
        await vi.waitFor(() =>
          expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(fixture.project!.path),
        );
      }
      expect(w.find("em").exists() ? w.get("em").text() : "").toBe(fixture.badge);
      await trigger.trigger("click");
      await settle();
      expect(menu()).not.toBeNull();
      expect(menu()!.textContent).toContain(fixture.project?.name ?? i18n.global.t("titlebar.noWorkspace"));
      expect(menu()!.textContent).toContain(fixture.project?.path ?? i18n.global.t("titlebar.chooseHint"));
      expect([...menu()!.querySelectorAll("[data-action]")].map((e) => e.getAttribute("data-action"))).toEqual(
        fixture.project?.remote ? [...actions] : actions.slice(0, 2),
      );
      expect(menu()!.querySelectorAll('[role="menuitem"]')).toHaveLength(fixture.project?.remote ? 3 : 2);
      expect(menu()!.querySelector("button button")).toBeNull();
      await trigger.trigger("click");
      await settle();
      expect(menu()).toBeNull();
      for (const event of events) expect(w.emitted(event) ?? []).toHaveLength(0);
    });
  for (const [index, action] of actions.entries())
    it(`${action} requests close and hands off exactly once`, async () => {
      const pinia = setup(fixtures[3]!.project);
      const calls: string[] = [];
      const focus = document.createElement("input");
      focus.dataset.mockHandoff = action;
      document.body.append(focus);
      const requestedStates: boolean[] = [];
      const domAtEntry: boolean[] = [];
      const handoff = (name: string): void => {
        const state: unknown = Reflect.get(w.vm.$, "setupState");
        if (!state || typeof state !== "object") throw new Error("Missing component state");
        const requestedOpen: unknown = Reflect.get(state, "workspaceMenuOpen");
        if (typeof requestedOpen !== "boolean") throw new Error("Missing open request state");
        requestedStates.push(requestedOpen);
        domAtEntry.push(menu() !== null);
        calls.push(name);
        void nextTick().then(() => focus.focus());
      };
      const w = mount(AppTitlebar, {
        props: {
          onPickProject: () => handoff("pickProject"),
          onConnectRemote: () => handoff("connectRemote"),
          onDisconnectRemote: () => handoff("disconnectRemote"),
        },
        attachTo: document.body,
        global: { plugins: [pinia, i18n] },
      });
      await w.get('[data-action="workspace-picker"]').trigger("click");
      await settle();
      required(`[data-action="${action}"]`).click();
      await settle();
      expect(menu()).toBeNull();
      expect(calls).toEqual([events[index]]);
      expect(requestedStates).toEqual([false]);
      expect(domAtEntry).toEqual([true]);
      for (const [i, event] of events.entries()) expect(w.emitted(event) ?? []).toEqual(i === index ? [[]] : []);
      expect(document.activeElement).toBe(focus);
      await w.get('[data-action="workspace-picker"]').trigger("click");
      await settle();
      await w.get('[data-action="workspace-picker"]').trigger("click");
      await settle();
      expect(calls).toEqual([events[index]]);
    });
  it("keeps the exact English and Chinese action copy", async () => {
    const pinia = setup(fixtures[2]!.project);
    const w = mount(AppTitlebar, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    for (const locale of ["en", "zh-CN"] as const) {
      i18n.global.locale.value = locale;
      await settle();
      await w.get('[data-action="workspace-picker"]').trigger("click");
      await settle();
      expect(required('[data-action="open-local-project"]').textContent).toContain(
        i18n.global.t("titlebar.localFolder"),
      );
      expect(required('[data-action="connect-wsl"]').textContent).toContain(i18n.global.t("titlebar.changeRemote"));
      expect(required('[data-action="disconnect-wsl"]').textContent).toContain(
        i18n.global.t("titlebar.disconnect", { kind: "WSL" }),
      );
      await w.get('[data-action="workspace-picker"]').trigger("click");
      await settle();
    }
  });
  it("forwards disabled navigation through the real newly adopted menu parts", async () => {
    const pick = vi.fn<(target: string) => void>();
    const Demo = defineComponent({
      components: { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger },
      setup: () => ({ pick }),
      template: `<DropdownMenu :modal="false"><DropdownMenuTrigger>Open fixture</DropdownMenuTrigger><DropdownMenuContent><DropdownMenuGroup><DropdownMenuItem data-fixture-item="first" @select="pick('first')">First</DropdownMenuItem><DropdownMenuItem data-fixture-item="disabled" disabled @select="pick('disabled')">Disabled</DropdownMenuItem><DropdownMenuItem data-fixture-item="last" @select="pick('last')">Last</DropdownMenuItem></DropdownMenuGroup></DropdownMenuContent></DropdownMenu>`,
    });
    const w = mount(Demo, { attachTo: document.body });
    await w.get('[data-slot="dropdown-menu-trigger"]').trigger("keydown", { key: "Enter" });
    await settle();
    const first = required('[data-fixture-item="first"]');
    first.focus();
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(required('[data-fixture-item="last"]')));
    required('[data-fixture-item="disabled"]').click();
    await settle();
    expect(pick).not.toHaveBeenCalled();
    required('[data-fixture-item="last"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(pick.mock.calls).toEqual([["last"]]);
  });
  it("releases the parent inert boundary when an open titlebar unmounts", async () => {
    const pinia = setup();
    const opened = vi.fn<(open: boolean) => void>();
    const w = mount(AppTitlebar, {
      props: { onWorkspaceMenuOpenChange: opened },
      attachTo: document.body,
      global: { plugins: [pinia, i18n] },
    });
    await w.get('[data-action="workspace-picker"]').trigger("click");
    await settle();
    expect(opened.mock.calls).toEqual([[true]]);
    w.unmount();
    expect(opened.mock.calls).toEqual([[true], [false]]);
  });
  it("gives an open menu Escape priority over the actual App settings handler", async () => {
    const pinia = setup();
    const bundle: SettingsBundle = {
      app: {
        language: "en",
        theme: "light",
        density: "comfortable",
        confirmDestructiveActions: true,
        browserHome: "",
        openLastSessionOnStartup: false,
        enterToSend: true,
        openLinksInApp: true,
        closeToTray: true,
        preventSleepDuringTasks: true,
        keepScreenOnDuringTasks: false,
        deployModelCredentialsToRemote: false,
        experimentalHistory: false,
        canvasDotGrid: true,
        canvasDotGridSpacing: 24,
        canvasDotGridDotSize: 4,
        personas: [],
        keyboardShortcuts: {},
      },
      piGlobal: {},
      piProject: {},
      effective: {},
      paths: { app: "", global: "", project: "" },
    };
    vi.mocked(desktop.invoke).mockImplementation(async (route: string) =>
      route === "app.bootstrap"
        ? { project: null, projects: [], sessions: [], settings: structuredClone(bundle) }
        : structuredClone(bundle),
    );
    const layout = useLayoutStore();
    let closeCalls = 0;
    const Settings = defineComponent({
      setup(_props, { expose }) {
        expose({
          close: async () => {
            closeCalls++;
            layout.screen = "workbench";
            return true;
          },
        });
        return () => h("button", { id: "settings-background" }, "Settings fixture");
      },
    });
    const w = mount(App, {
      attachTo: document.body,
      global: {
        plugins: [pinia, i18n],
        stubs: {
          SettingsPage: Settings,
          Workbench: true,
          ActivityBar: true,
          HostRecovery: true,
          WelcomeScreen: true,
          CommandPalette: true,
          PixieSprite: true,
          ExtensionDialogHost: true,
          ImagePreview: true,
          WslConnectDialog: true,
        },
      },
    });
    await settle();
    layout.screen = "settings";
    await settle();
    expect(w.get(".app-body").attributes("inert")).toBeUndefined();
    await w.get('[data-action="workspace-picker"]').trigger("click");
    await settle();
    expect(w.get(".app-body").attributes("inert")).toBeDefined();
    required('[data-action="open-local-project"]').dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await settle();
    expect(menu()).toBeNull();
    expect(layout.screen).toBe("settings");
    expect(closeCalls).toBe(0);
    expect(w.get(".app-body").attributes("inert")).toBeUndefined();
    await w.get('[data-action="workspace-picker"]').trigger("keydown", { key: "Escape" });
    await settle();
    expect(closeCalls).toBe(1);
    expect(layout.screen).toBe("workbench");
  });

  it("shows hover tooltips on the top-right workbench panel toggles", async () => {
    const pinia = setup(fixtures[1]!.project);
    const layout = useLayoutStore();
    layout.screen = "workbench";
    layout.mode = "canvas";
    const w = mount(AppTitlebar, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    await settle();

    const chatButton = w.get('[data-action="chat-panel"]').element;
    chatButton.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    await vi.waitFor(() =>
      expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
        i18n.global.t("titlebar.toggleBranchContext"),
      ),
    );
    chatButton.dispatchEvent(new MouseEvent("pointerleave", { bubbles: true }));
  });
});
