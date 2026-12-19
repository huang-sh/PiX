import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../../src/renderer/App.vue";
import SettingsPage from "../../src/renderer/features/settings/SettingsPage.vue";
import PersonasPanel from "../../src/renderer/features/settings/PersonasPanel.vue";
import CustomModelForm from "../../src/renderer/features/settings/CustomModelForm.vue";
import SkillEditorForm from "../../src/renderer/features/settings/SkillEditorForm.vue";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import { usePixieStore } from "../../src/renderer/stores/pixie";
import type { SettingsBundle } from "../../src/shared/types";
enableAutoUnmount(afterEach);
afterEach(() => vi.restoreAllMocks());
const settle = async () => {
  await nextTick();
  await flushPromises();
  await nextTick();
};
const outside = () =>
  document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true, cancelable: true }));
function setup() {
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
  vi.mocked(desktop.invoke).mockImplementation(async (route: string) => {
    if (route === "app.bootstrap")
      return { project: null, sessions: [], projects: [], settings: structuredClone(bundle) };
    return structuredClone(bundle);
  });
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().applySettings(bundle);
  useLayoutStore().hydrate();
  i18n.global.locale.value = "en";
  return pinia;
}
const isSettingsUpdate = ([route]: readonly [string, ...unknown[]]) => route === "settings.update";
beforeEach(() => vi.mocked(desktop.invoke).mockReset());
describe("old outside-dismiss behavior on real KeyboardShortcuts owner", () => {
  it("outside dismisses the idle recorder without changing bindings", async () => {
    const pinia = setup();
    useLayoutStore().screen = "settings";
    useLayoutStore().settingsCategory = "shortcuts";
    const w = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    await settle();
    await w.get('[data-shortcut="commands"] [data-shortcut-edit]').trigger("click");
    await settle();
    expect(document.querySelector("[data-shortcut-recording]")).not.toBeNull();
    outside();
    await settle();
    expect(document.querySelector("[data-shortcut-recording]"), "old caller allowed outside dismissal").toBeNull();
    expect(vi.mocked(desktop.invoke).mock.calls.filter(isSettingsUpdate)).toHaveLength(0);
  });
  it("outside cancels pending leave navigation and keeps unsaved edits", async () => {
    const pinia = setup();
    useLayoutStore().screen = "settings";
    useLayoutStore().settingsCategory = "shortcuts";
    const w = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    await settle();
    await w.get('[data-shortcut="navigator"] [data-shortcut-remove]').trigger("click");
    let result: unknown = "pending";
    void w.vm.close().then((v: boolean) => {
      result = v;
    });
    await settle();
    expect(document.querySelector("[role=dialog]")).not.toBeNull();
    outside();
    await settle();
    expect(document.querySelector("[role=dialog]"), "old leave dialog cancels on outside").toBeNull();
    expect(result).toBe(false);
    expect(useLayoutStore().screen).toBe("settings");
    expect(w.get('[data-shortcut="navigator"]').text()).toContain("No shortcut assigned");
    expect(vi.mocked(desktop.invoke).mock.calls.filter(isSettingsUpdate)).toHaveLength(0);
  });
});
describe("busy outside boundary", () => {
  it("keeps the leave dialog and edits while saving, then recovers on error", async () => {
    const pinia = setup();
    useLayoutStore().screen = "settings";
    useLayoutStore().settingsCategory = "shortcuts";
    const w = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    await settle();
    await w.get('[data-shortcut="navigator"] [data-shortcut-remove]').trigger("click");
    void w.vm.close();
    await settle();
    let fail!: (error: Error) => void;
    const update = vi.spyOn(useSettingsStore(), "update").mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const save = document.querySelector<HTMLButtonElement>("[data-shortcut-save-leave]");
    if (!save) throw new Error("Missing save-and-leave");
    save.click();
    await settle();
    outside();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    const close = document.querySelector<HTMLButtonElement>("[data-slot=dialog-close]");
    if (!close) throw new Error("Missing close control");
    expect(close.disabled).toBe(true);
    close.click();
    await settle();
    expect(document.querySelector("[data-shortcut-save-leave]")).not.toBeNull();
    expect(update).toHaveBeenCalledTimes(1);
    expect(useLayoutStore().screen).toBe("settings");
    fail(new Error("Local controlled save failure"));
    await settle();
    expect(w.text()).toContain("Local controlled save failure");
    expect(save.disabled).toBe(false);
    outside();
    await settle();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(w.get('[data-shortcut="navigator"]').text()).toContain("No shortcut assigned");
    expect(update).toHaveBeenCalledTimes(1);
  });
});

describe("actual App rename owner", () => {
  it("dismisses on outside without invoking the rename business action", async () => {
    const pinia = setup();
    const w = mount(App, {
      attachTo: document.body,
      global: {
        plugins: [pinia, i18n],
        stubs: {
          Workbench: true,
          AppTitlebar: true,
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
    const rename = vi.spyOn(usePixieStore(), "renameSession");
    const workbench = w.getComponent({ name: "Workbench" });
    workbench.vm.$emit("rename-conversation", "/fixture/conversation.jsonl", "Keep this name");
    await settle();
    expect(document.querySelector("[data-rename-dialog]")).not.toBeNull();
    outside();
    await settle();
    expect(document.querySelector("[data-rename-dialog]")).toBeNull();
    expect(rename).not.toHaveBeenCalled();
  });
});

describe("genuine draft protection must remain", () => {
  it("Personas retains the draft on outside", async () => {
    const pinia = setup();
    const w = mount(PersonasPanel, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    await w.get("[data-persona-new]").trigger("click");
    await settle();
    outside();
    await settle();
    expect(document.querySelector("form[data-persona-form]")).not.toBeNull();
    expect(vi.mocked(desktop.invoke).mock.calls.filter(isSettingsUpdate)).toHaveLength(0);
  });
  for (const [name, component, selector, props] of [
    ["CustomModelForm", CustomModelForm, "form[data-custom-model-form]", {}],
    ["SkillEditorForm", SkillEditorForm, "form[data-skill-form]", { scope: "user" as const }],
  ] as const) {
    it(`${name} does not emit cancel on outside`, async () => {
      const pinia = setup();
      const w = mount(component, { props, attachTo: document.body, global: { plugins: [pinia, i18n] } });
      await settle();
      expect(document.querySelector(selector)).not.toBeNull();
      outside();
      await settle();
      expect(document.querySelector(selector)).not.toBeNull();
      expect(w.emitted("cancel")).toBeUndefined();
    });
  }
});
