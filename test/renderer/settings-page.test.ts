import { measureSplitter, mouse } from "./splitter";
import { flushPromises, mount, type DOMWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dom, inDocument, ResizeObserverStub } from "./dom";
import type {
  CustomModelInput,
  RuntimeExtension,
  RuntimeModel,
  RuntimeProvider,
  RuntimeSkill,
  SessionSnapshot,
  SettingsBundle,
} from "../../src/shared/types";
import { desktop } from "../../src/renderer/api";
import SettingsPage from "../../src/renderer/features/settings/SettingsPage.vue";
import { i18n } from "../../src/renderer/i18n";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import { useNoticeStore } from "../../src/renderer/stores/notice";
import { useSessionStore } from "../../src/renderer/stores/session";
import { SETTINGS_RELOAD_QUIET_MS } from "../../src/renderer/stores/session-submission";
import { version } from "../../package.json";
import { appendOutputStyle } from "../../src/core/agent/output-style";

// The generated switch is a button with role=switch, so a test sets it by
// desired state instead of assigning input.checked.
async function setSwitch(el: DOMWrapper<Element>, desired: boolean) {
  if ((el.attributes("aria-checked") === "true") !== desired) await el.trigger("click");
  await flushPromises();
}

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
    preventSleepDuringTasks: true,
    keepScreenOnDuringTasks: false,
    canvasDotGrid: true,
    nodeCardShowCommit: true,
    canvasDotGridSpacing: 24,
    canvasDotGridDotSize: 4,
  },
  piGlobal: {},
  piProject: {},
  effective: {},
  paths: { app: "", global: "", project: "" },
} satisfies SettingsBundle;

type UpdatePayload = { scope?: string; patch?: Record<string, unknown>; replace?: boolean };

function updateCalls(): UpdatePayload[] {
  return vi
    .mocked(desktop.invoke)
    .mock.calls.filter(([route]) => route === "settings.update")
    .map(([, payload]) => payload as UpdatePayload);
}

// jsdom ships no pointer capture; the sidebar drag only needs it not to throw.
HTMLElement.prototype.setPointerCapture = vi.fn();
HTMLElement.prototype.releasePointerCapture = vi.fn();

// The flush loop only reloads sessions it can see; a snapshot with just the
// runtime fields it reads is enough to steer it.
function openSession(streaming: boolean) {
  const session = useSessionStore();
  session.current = {
    session: { id: "s1", path: "/project" },
    runtime: { isStreaming: streaming, isCompacting: false },
  } as unknown as SessionSnapshot;
  return session;
}

function reloadCalls() {
  return vi
    .mocked(desktop.invoke)
    .mock.calls.filter(
      ([route, payload]) => route === "agent.control" && (payload as { action?: string }).action === "reload",
    );
}

describe("SettingsPage auto-save", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    vi.mocked(desktop.invoke).mockReset();
    vi.mocked(desktop.invoke).mockImplementation(async () => settings);
  });

  // Electron serializes arguments with the structured clone algorithm, which
  // rejects Vue reactive proxies. Checking every payload the mocks recorded
  // holds the whole file to that contract instead of one assertion at a time.
  afterEach(() => {
    for (const [route, payload] of vi.mocked(desktop.invoke).mock.calls)
      expect(() => structuredClone(payload), `${route} payload`).not.toThrow();
  });

  it("shares skill files while keeping Pixie and Canvas invocation preferences separate", async () => {
    const manual = { canvas: false, pixie: false };
    const changes: Array<{ owner: string; action: string }> = [];
    const skill: RuntimeSkill = {
      name: "shared-guide",
      description: "Shared instructions",
      path: "/home/me/.pix/agent/skills/shared-guide/SKILL.md",
      source: "local",
      scope: "user",
      disableModelInvocation: false,
      outputStyle: false,
      editable: true,
    };
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route !== "agent.control" && route !== "pixie.skills") return settings;
      const input = payload as { action: string; manualOnly?: boolean; body?: string };
      const owner = route === "pixie.skills" ? "pixie" : "canvas";
      changes.push({ owner, action: input.action });
      if (input.action === "getSkills") return [{ ...skill, disableModelInvocation: manual[owner] }];
      if (input.action === "setSkillManualOnly") {
        manual[owner] = input.manualOnly === true;
        return { ok: true };
      }
      if (input.action === "getSkill")
        return {
          path: skill.path,
          name: skill.name,
          description: skill.description,
          body: "Shared body",
          disableModelInvocation: manual[owner],
        };
      if (input.action === "updateSkill") return { path: skill.path };
      return [];
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "skills";
    const wrapper = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    try {
      await flushPromises();
      await wrapper.get('[data-skill-owner="pixie"]').trigger("click");
      await flushPromises();
      await setSwitch(wrapper.get('[data-skill="shared-guide"] [data-skill-manual]'), false);
      await flushPromises();
      expect(manual).toEqual({ canvas: false, pixie: true });
      await wrapper.get('[data-skill="shared-guide"] .skill-action').trigger("click");
      await flushPromises();
      await dom("[data-skill-body]").setValue("Updated shared body");
      await dom("form[data-skill-form]").trigger("submit");
      await flushPromises();
      expect(changes).toContainEqual({ owner: "pixie", action: "updateSkill" });
      await wrapper.get('[data-skill-owner="canvas"]').trigger("click");
      await flushPromises();
      expect(
        wrapper.get<HTMLInputElement>('[data-skill="shared-guide"] [data-skill-manual]').attributes("aria-checked") ===
          "true",
      ).toBe(true);
      await wrapper.get('[data-skill-owner="pixie"]').trigger("click");
      await flushPromises();
      expect(
        wrapper.get<HTMLInputElement>('[data-skill="shared-guide"] [data-skill-manual]').attributes("aria-checked") ===
          "true",
      ).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([true, false])("clears Pixie history with confirmation enabled=%s", async (enabled) => {
    const stored = structuredClone(settings);
    stored.app.confirmDestructiveActions = enabled;
    const clears: unknown[] = [];
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "pixie.clearHistory") {
        clears.push(payload);
        return { cancelled: true };
      }
      if (route === "pixie.outputStyles") return { styles: [] };
      if (route === "pixie.previewPrompt") return { text: "" };
      return stored;
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(stored);
    layout.hydrate();
    layout.settingsCategory = "pixie";
    const wrapper = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    try {
      await flushPromises();
      const clear = wrapper.get('[data-action="pixie-clear"]');
      await clear.trigger("click");
      await flushPromises();
      if (enabled) {
        expect(clears).toEqual([]);
        expect(document.activeElement).toBe(dom('[data-action="pixie-clear-cancel"]').element);
        await dom('[data-action="pixie-clear-cancel"]').trigger("click");
        await flushPromises();
        expect(clears).toEqual([]);
        await clear.trigger("click");
        await flushPromises();
        await dom('[data-action="pixie-clear-confirm"]').trigger("click");
      }
      await flushPromises();
      expect(clears).toEqual([{ confirmed: enabled }]);
      expect(inDocument('[role="alertdialog"]')).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it("saves Pixie's opt-in skills and independent output style without reloading the current conversation", async () => {
    const stored: SettingsBundle = structuredClone(settings);
    stored.app.pixie = { skills: { enabled: false, outputStyle: "missing-style" } };
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "pixie.outputStyles")
        return {
          styles: [
            { name: "eli5", description: "Simple words" },
            { name: "i-have-adhd", description: "Focused steps" },
          ],
        };
      if (route === "agent.control") return [];
      if (route === "settings.update") {
        const patch = (payload as UpdatePayload).patch?.pixie as
          { skills?: { enabled?: boolean; outputStyle?: string } } | undefined;
        if (patch?.skills)
          stored.app.pixie = {
            ...stored.app.pixie,
            skills: { ...stored.app.pixie?.skills, ...patch.skills },
          };
      }
      return structuredClone(stored);
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(stored);
    layout.hydrate();
    layout.settingsCategory = "pixie";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    try {
      await flushPromises();
      const enabled = wrapper.get<HTMLInputElement>('[data-setting-path="pixie.skills.enabled"] [role=switch]');
      const style = wrapper.get<HTMLSelectElement>('[data-setting-path="pixie.skills.outputStyle"] select');
      expect(enabled.attributes("aria-checked") === "true").toBe(false);
      expect(style.element.disabled).toBe(true);
      expect([...style.element.options].map((option) => option.value)).toEqual([
        "",
        "missing-style",
        "eli5",
        "i-have-adhd",
      ]);

      await setSwitch(enabled, true);
      await flushPromises();
      expect(style.element.disabled).toBe(false);
      await style.setValue("eli5");
      await flushPromises();

      expect(stored.app.pixie?.skills).toEqual({ enabled: true, outputStyle: "eli5" });
      expect(updateCalls()).toEqual(
        expect.arrayContaining([
          { scope: "app", patch: { pixie: { skills: { enabled: true } } } },
          { scope: "app", patch: { pixie: { skills: { outputStyle: "eli5" } } } },
        ]),
      );
      expect(reloadCalls()).toHaveLength(0);
      expect(vi.mocked(desktop.invoke).mock.calls.some(([route]) => route === "pixie.reload")).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it("toggles built-in conversation summaries without scheduling an agent reload", async () => {
    const stored: SettingsBundle = structuredClone(settings);
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "settings.update") Object.assign(stored.piGlobal, (payload as UpdatePayload).patch);
      return structuredClone(stored);
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(stored);
    layout.hydrate();
    layout.settingsCategory = "sessions";
    const session = openSession(true);
    const reload = vi.spyOn(session, "scheduleSettingsReload");
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    try {
      const input = wrapper.get<HTMLInputElement>('[data-setting-path="conversationArchive.enabled"] [role=switch]');
      expect(input.attributes("aria-checked") === "true").toBe(true);
      await setSwitch(input, false);
      await flushPromises();
      expect(updateCalls().at(-1)).toEqual({ scope: "global", patch: { conversationArchive: { enabled: false } } });
      expect(stored.piGlobal.conversationArchive?.enabled).toBe(false);
      await setSwitch(input, true);
      await flushPromises();
      expect(stored.piGlobal.conversationArchive?.enabled).toBe(true);
      expect(reload).not.toHaveBeenCalled();
      expect(reloadCalls()).toHaveLength(0);
      expect(session.current!.runtime.isStreaming).toBe(true);
    } finally {
      wrapper.unmount();
      reload.mockRestore();
    }
  });

  it("saves an independent summary model and restores session following without reloading the agent", async () => {
    const stored: SettingsBundle = structuredClone(settings);
    const models: RuntimeModel[] = [
      { provider: "faux", id: "org/summary" },
      { provider: "faux", id: "image", type: "image" },
    ];
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "settings.update") Object.assign(stored.piGlobal, (payload as UpdatePayload).patch);
      return structuredClone(stored);
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(stored);
    layout.hydrate();
    layout.settingsCategory = "sessions";
    const session = openSession(true);
    session.models = models;
    const reload = vi.spyOn(session, "scheduleSettingsReload");
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    try {
      const select = wrapper.get<HTMLSelectElement>('[data-setting-path="conversationArchive.model"] select');
      expect(select.element.value).toBe("session");
      expect(select.findAll("option").map((option) => option.attributes("value"))).toEqual([
        "session",
        "faux/org/summary",
      ]);
      await select.setValue("faux/org/summary");
      await flushPromises();
      expect(updateCalls().at(-1)).toEqual({
        scope: "global",
        patch: { conversationArchive: { model: "faux/org/summary" } },
      });
      await select.setValue("session");
      await flushPromises();
      expect(stored.piGlobal.conversationArchive?.model).toBe("session");
      expect(reload).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
      reload.mockRestore();
    }
  });

  it("saves both power preferences independently and shows the Windows limit only when allowing screen-off", async () => {
    const stored: SettingsBundle = structuredClone(settings);
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "settings.update") Object.assign(stored.app, (payload as UpdatePayload).patch);
      return structuredClone(stored);
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(stored);
    layout.hydrate();
    layout.settingsCategory = "general";
    openSession(true);
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    try {
      const paths = wrapper.findAll("[data-setting-path]").map((row) => row.attributes("data-setting-path"));
      expect(paths[paths.indexOf("closeToTray") + 1]).toBe("preventSleepDuringTasks");
      expect(paths[paths.indexOf("preventSleepDuringTasks") + 1]).toBe("keepScreenOnDuringTasks");
      const row = wrapper.get('[data-setting-path="preventSleepDuringTasks"]');
      expect(row.text()).toContain("allowing the screen to turn off");
      expect(row.text()).toContain("Windows limitation:");
      expect(row.get("[role=switch]").attributes("aria-checked")).toBe("true");
      await setSwitch(row.get("[role=switch]"), false);
      await flushPromises();
      expect(updateCalls().at(-1)).toMatchObject({ scope: "app", patch: { preventSleepDuringTasks: false } });
      expect(useSettingsStore().settings?.app.preventSleepDuringTasks).toBe(false);
      const screen = wrapper.get('[data-setting-path="keepScreenOnDuringTasks"] [role=switch]');
      expect(screen.attributes("aria-checked")).toBe("false");
      await setSwitch(screen, true);
      await flushPromises();
      expect(updateCalls().at(-1)).toMatchObject({ scope: "app", patch: { keepScreenOnDuringTasks: true } });
      expect(useSettingsStore().settings?.app.keepScreenOnDuringTasks).toBe(true);
      expect(row.text()).not.toContain("Windows limitation:");
      expect(reloadCalls()).toHaveLength(0);
    } finally {
      wrapper.unmount();
      platform.mockRestore();
    }
  });

  it("groups appearance settings and persists node information selection and priority", async () => {
    const stored: SettingsBundle = structuredClone(settings);
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "settings.update") Object.assign(stored.app, (payload as UpdatePayload).patch);
      return structuredClone(stored);
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(stored);
    layout.hydrate();
    layout.settingsCategory = "appearance";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    try {
      expect(
        wrapper.findAll("[data-appearance-group]").map((group) => group.attributes("data-appearance-group")),
      ).toEqual(["interface", "canvas", "nodeCard"]);
      expect(wrapper.get('[data-appearance-group="interface"] [data-setting-path="theme"]').exists()).toBe(true);
      expect(wrapper.get('[data-appearance-group="canvas"] [data-setting-path="canvasDotGrid"]').exists()).toBe(true);
      expect(wrapper.find('[data-settings-category="nodeCard"]').exists()).toBe(false);
      expect(wrapper.find('[data-node-card-field="model"]').exists()).toBe(false);
      expect(wrapper.find('[data-node-card-field="thinking"]').exists()).toBe(false);
      expect(wrapper.get('[data-appearance-group="nodeCard"]').text()).toContain(
        "Model and thinking level always stay visible.",
      );
      expect(
        wrapper
          .findAll("[data-node-card-field]")
          .filter((item) => item.get("[role=switch]").attributes("aria-checked") === "true")
          .map((item) => item.attributes("data-node-card-field")),
      ).toEqual(["branch", "context"]);
      const commitToggle = wrapper.get("[data-node-card-show-commit] [role=switch]");
      expect(commitToggle.attributes("aria-checked")).toBe("true");
      await setSwitch(commitToggle, false);
      await flushPromises();
      expect(updateCalls().at(-1)?.patch).toEqual({ nodeCardShowCommit: false });
      expect(useSettingsStore().settings?.app.nodeCardShowCommit).toBe(false);
      await setSwitch(wrapper.get('[data-node-card-field="tokens"] [role=switch]'), true);
      await flushPromises();
      expect(updateCalls().at(-1)?.patch).toEqual({ nodeCardFields: ["branch", "context", "tokens"] });
      await wrapper.get('[data-node-card-field="tokens"] [data-move="up"]').trigger("click");
      await flushPromises();
      expect(useSettingsStore().settings?.app.nodeCardFields).toEqual(["branch", "tokens", "context"]);
      await setSwitch(wrapper.get('[data-node-card-field="branch"] [role=switch]'), false);
      await flushPromises();
      expect(useSettingsStore().settings?.app.nodeCardFields).toEqual(["tokens", "context"]);
      await wrapper.get("[data-node-card-reset]").trigger("click");
      await flushPromises();
      expect(useSettingsStore().settings?.app.nodeCardFields).toEqual(["branch", "context"]);
      expect(useSettingsStore().settings?.app.nodeCardShowCommit).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it("resizes the settings sidebar by drag and keyboard, persisting the width", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    measureSplitter(260);
    const wrapper = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    await flushPromises();
    const handle = wrapper.get(".settings-resize");
    expect(handle.attributes("role")).toBe("separator");
    expect(handle.attributes("aria-label")).toBe("Resize settings sidebar");
    expect(handle.attributes("aria-valuemin")).toBe("21");
    expect(handle.attributes("aria-valuemax")).toBe("42");
    expect(handle.attributes("aria-valuetext")).toBe("260px");
    expect(wrapper.get(".settings-page").attributes("style")).toContain("--settings-sidebar-width: 260px");

    vi.mocked(desktop.invoke).mockClear();
    mouse(handle.element, "mousedown", 260);
    mouse(handle.element, "mousemove", 340);
    expect(layout.layout.widths.settings).toBe(340);
    // The drag cannot push the column past its cap.
    mouse(handle.element, "mousemove", 4000);
    expect(layout.layout.widths.settings).toBe(420);
    mouse(handle.element, "mouseup", 4000);
    await flushPromises();
    expect(desktop.invoke).toHaveBeenCalledWith("layout.save", {
      layout: expect.objectContaining({ widths: expect.objectContaining({ settings: 420 }) }),
    });
    expect(handle.attributes("aria-valuetext")).toBe("420px");
    expect(wrapper.get(".settings-page").attributes("style")).toContain("--settings-sidebar-width: 420px");

    // A stray move after the drag ended moves nothing.
    mouse(handle.element, "mousemove", 100);
    expect(layout.layout.widths.settings).toBe(420);

    // Arrow keys nudge the width in steps and save each one.
    vi.mocked(desktop.invoke).mockClear();
    await handle.trigger("keydown", { key: "ArrowLeft" });
    expect(layout.layout.widths.settings).toBe(410);
    await handle.trigger("keydown", { key: "ArrowRight" });
    expect(layout.layout.widths.settings).toBe(420);
    expect(vi.mocked(desktop.invoke)).toHaveBeenCalledWith("layout.save", expect.anything());
    wrapper.unmount();
  });

  it("opens About from settings and links to releases and source, with localized errors", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    const previousLocale = i18n.global.locale.value;
    try {
      i18n.global.locale.value = "en";
      await wrapper.get('nav .settings-nav-group [data-settings-category="about"]').trigger("click");
      expect(wrapper.get("main").attributes("aria-label")).toBe("About");
      expect(wrapper.get("main h1").text()).toBe("PiX");
      expect(wrapper.find("main > header").exists()).toBe(false);
      expect(wrapper.get(".about-version").text()).toBe(`Version ${version}`);
      expect(wrapper.get(".about-logo").attributes("src")).toBe("icon.png");
      expect(wrapper.findAll("[data-slot=card]").filter((card) => card.isVisible())).toHaveLength(0);
      expect(wrapper.findAll(".about-page button").map((button) => button.text())).toEqual([
        "Check for updates",
        "GitHub",
      ]);
      await wrapper.get("[data-about-updates]").trigger("click");
      await flushPromises();
      expect(desktop.invoke).toHaveBeenCalledWith("app.openExternal", {
        url: "https://github.com/huang-sh/PiX/releases",
      });
      await wrapper.get("[data-about-source]").trigger("click");
      await flushPromises();
      expect(desktop.invoke).toHaveBeenCalledWith("app.openExternal", { url: "https://github.com/huang-sh/PiX" });
      i18n.global.locale.value = "zh-CN";
      vi.mocked(desktop.invoke).mockRejectedValueOnce(new Error("Browser unavailable"));
      await wrapper.get("[data-about-source]").trigger("click");
      await flushPromises();
      expect(wrapper.get("main").attributes("aria-label")).toBe("关于");
      expect(wrapper.get(".about-version").text()).toBe(`版本 ${version}`);
      expect(wrapper.get("[data-about-updates]").text()).toBe("检查更新");
      expect(wrapper.get('[role="alert"]').text()).toBe("无法打开链接，请重试。");
      await wrapper.get("[data-about-source]").trigger("click");
      await flushPromises();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      await wrapper.get('[data-settings-category="general"]').trigger("click");
      expect(wrapper.find(".about-page").exists()).toBe(false);
    } finally {
      i18n.global.locale.value = previousLocale;
      wrapper.unmount();
    }
  });

  it("sends IPC payloads that survive structured clone when switching language", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });

    await wrapper.get('[data-setting-path="language"] select').setValue("zh-CN");
    await flushPromises();

    // The clone-safety of every recorded payload is the afterEach sweep's
    // job; this test pins the payload itself.
    expect(updateCalls().at(-1)).toMatchObject({ scope: "app", patch: { language: "zh-CN" } });
  });

  it("saves each committed change immediately and reverts a failed write to the persisted state", async () => {
    vi.mocked(desktop.invoke).mockImplementation(async (_route, payload) => {
      const bundle = structuredClone(settings);
      Object.assign(bundle.app, (payload as UpdatePayload).patch);
      return bundle;
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });

    // A committed change writes its own diff — there is no save button.
    await setSwitch(wrapper.get('[data-setting-path="enterToSend"] [role=switch]'), false);
    await flushPromises();
    expect(updateCalls().at(-1)).toMatchObject({ scope: "app", patch: { enterToSend: false } });
    expect(useSettingsStore().settings?.app.enterToSend).toBe(false);

    // A failed write puts the control back to what is on disk and says why.
    // applyTheme's overlay sync must not soak up the rejection meant for the
    // settings.write.
    vi.mocked(desktop.invoke).mockImplementation(async (route) => {
      if (route === "theme.syncOverlay") return null;
      throw new Error("disk full");
    });
    await setSwitch(wrapper.get('[data-setting-path="closeToTray"] [role=switch]'), false);
    await flushPromises();
    expect(wrapper.get('[data-setting-path="closeToTray"] [role=switch]').attributes("aria-checked")).toBe("true");
    expect(useNoticeStore().notice?.level).toBe("error");
    expect(useNoticeStore().notice?.message).toBe("disk full");
    wrapper.unmount();
  });

  it("keeps an edit made while a write is in flight instead of dropping it", async () => {
    const persisted = structuredClone(settings);
    let first = true;
    let releaseFirst!: () => void;
    vi.mocked(desktop.invoke).mockImplementation(async (_route, payload) => {
      // The reply mirrors the disk this write produced, snapshotted at write
      // time — later edits never leak into an older write's response.
      const bundle = structuredClone(persisted);
      Object.assign(bundle.app, (payload as UpdatePayload).patch);
      Object.assign(persisted.app, bundle.app);
      if (first) {
        first = false;
        return await new Promise<SettingsBundle>((resolve) => {
          releaseFirst = () => resolve(bundle);
        });
      }
      return bundle;
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });

    // The first write hangs; the second edit lands while it is in flight.
    await setSwitch(wrapper.get('[data-setting-path="enterToSend"] [role=switch]'), false);
    await setSwitch(wrapper.get('[data-setting-path="closeToTray"] [role=switch]'), false);
    releaseFirst();
    await flushPromises();

    expect(updateCalls()).toEqual([
      { scope: "app", patch: { enterToSend: false } },
      { scope: "app", patch: { closeToTray: false } },
    ]);
    expect(useSettingsStore().settings?.app).toMatchObject({ enterToSend: false, closeToTray: false });
    wrapper.unmount();
  });

  it("keeps an array-valued row's mid-write edit clone-safe", async () => {
    const persisted = structuredClone(settings);
    let first = true;
    let releaseFirst!: () => void;
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route !== "settings.update") return route === "agent.control" ? [] : structuredClone(persisted);
      const bundle = structuredClone(persisted);
      Object.assign(bundle.piGlobal, (payload as UpdatePayload).patch);
      Object.assign(persisted.piGlobal, bundle.piGlobal);
      if (first) {
        first = false;
        return await new Promise<SettingsBundle>((resolve) => {
          releaseFirst = () => resolve(bundle);
        });
      }
      return bundle;
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "shell";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });

    // shellPath's write hangs; npmCommand — an array-valued row — commits while
    // it is in flight. Folding that edit into the draft must not hand the next
    // patch a reactive array: IPC cannot clone it, and the section snapshot
    // that write takes would throw before the write is even sent.
    const shellPath = wrapper.get('[data-setting-path="shellPath"] input');
    await shellPath.setValue("/a");
    await shellPath.trigger("change");
    await flushPromises();
    const packages = wrapper.get('[data-setting-path="npmCommand"] input');
    for (const argument of ["pnpm", "dlx"]) {
      await packages.setValue(argument);
      await packages.trigger("keydown", { key: "Enter" });
    }
    releaseFirst();
    await flushPromises();

    expect(updateCalls()).toEqual([
      { scope: "global", patch: { shellPath: "/a" } },
      { scope: "global", patch: { npmCommand: ["pnpm", "dlx"] } },
    ]);
    expect(useSettingsStore().settings?.piGlobal.npmCommand).toEqual(["pnpm", "dlx"]);
    wrapper.unmount();
  });

  it("keeps the edit queued behind a failed write and persists it on the next round", async () => {
    const persisted = structuredClone(settings);
    // The first settings.write rejects; hydrate's overlay sync (and any later
    // write) must not soak up that rejection.
    let failedWrite = false;
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "theme.syncOverlay") return null;
      if (route === "settings.update" && !failedWrite) {
        failedWrite = true;
        throw new Error("disk full");
      }
      Object.assign(persisted.app, (payload as UpdatePayload).patch);
      return structuredClone(persisted);
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });

    // enterToSend's write fails while closeToTray is edited behind it: the
    // failed key returns to disk state, the queued edit still writes.
    await setSwitch(wrapper.get('[data-setting-path="enterToSend"] [role=switch]'), false);
    await setSwitch(wrapper.get('[data-setting-path="closeToTray"] [role=switch]'), false);
    await flushPromises();

    expect(updateCalls()).toEqual([
      { scope: "app", patch: { enterToSend: false } },
      { scope: "app", patch: { closeToTray: false } },
    ]);
    expect(wrapper.get('[data-setting-path="enterToSend"] [role=switch]').attributes("aria-checked")).toBe("true");
    expect(wrapper.get('[data-setting-path="closeToTray"] [role=switch]').attributes("aria-checked")).toBe("false");
    expect(useNoticeStore().notice?.message).toBe("disk full");
    wrapper.unmount();
  });

  it("adopts a value the write side drops and keeps the edit queued behind it", async () => {
    const persisted = structuredClone(settings);
    let first = true;
    let releaseFirst!: () => void;
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route !== "settings.update") return route === "agent.control" ? [] : structuredClone(persisted);
      const bundle = structuredClone(persisted);
      const patch = { ...(payload as UpdatePayload).patch } as Record<string, unknown>;
      // Model a writer that drops this field from the returned bundle.
      delete patch.canvasDotGridSpacing;
      Object.assign(bundle.app, patch);
      Object.assign(persisted.app, bundle.app);
      if (first) {
        first = false;
        return await new Promise<SettingsBundle>((resolve) => {
          releaseFirst = () => resolve(bundle);
        });
      }
      return bundle;
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "appearance";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });

    // A second edit queues while the spacing write is outstanding.
    const spacing = wrapper.get('[data-setting-path="canvasDotGridSpacing"] input[type="number"]');
    await spacing.setValue("72");
    await setSwitch(wrapper.get('[data-setting-path="canvasDotGrid"] [role=switch]'), false);
    releaseFirst();
    await flushPromises();

    const updates = updateCalls();
    expect(updates[0]?.patch).toEqual({ canvasDotGridSpacing: 72 });
    expect(updates.at(-1)?.patch).toEqual({ canvasDotGrid: false });
    expect((spacing.element as HTMLInputElement).value).toBe("24");
    wrapper.unmount();
  });

  it("saves the current content-style choice and reloads it once the session is idle", async () => {
    vi.useFakeTimers();
    let wrapper: ReturnType<typeof mount> | undefined;
    try {
      const stored: SettingsBundle = structuredClone(settings);
      const skills: RuntimeSkill[] = ["sample-style", "other-style", "manual-style", "ordinary"].map((name) => ({
        name,
        description: name,
        path: `/skills/${name}/SKILL.md`,
        source: "local",
        scope: "user",
        editable: true,
        outputStyle: name !== "ordinary",
        disableModelInvocation: name === "manual-style",
      }));
      vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
        if (route === "agent.control")
          return (payload as { action: string }).action === "getSkills" ? skills : { ok: true };
        if (route === "settings.update") {
          const { patch } = payload as { patch: Record<string, unknown> };
          if (patch.outputStyle === null) delete stored.piGlobal.outputStyle;
          else stored.piGlobal.outputStyle = patch.outputStyle;
          stored.effective = { ...stored.piGlobal };
        }
        return structuredClone(stored);
      });
      const pinia = createPinia();
      setActivePinia(pinia);
      const layout = useLayoutStore();
      useSettingsStore().applySettings(stored);
      layout.hydrate();
      const session = openSession(true);
      layout.settingsCategory = "agent";
      wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
      await flushPromises();
      const select = wrapper.get('[data-setting-path="outputStyle"] select');
      expect(select.findAll("option").map((option) => option.attributes("value"))).toEqual([
        "",
        "sample-style",
        "other-style",
      ]);
      for (const name of ["sample-style", "other-style"]) {
        await select.setValue(name);
        await flushPromises();
        expect(updateCalls().at(-1)).toMatchObject({ scope: "global", patch: { outputStyle: name } });
        expect((select.element as HTMLSelectElement).value).toBe(name);
      }
      await vi.advanceTimersByTimeAsync(SETTINGS_RELOAD_QUIET_MS);
      expect(reloadCalls()).toHaveLength(0);
      session.current!.runtime.isStreaming = false;
      await vi.advanceTimersByTimeAsync(SETTINGS_RELOAD_QUIET_MS);
      expect(reloadCalls()).toHaveLength(1);
      expect(stored.piGlobal.outputStyle).toBe("other-style");

      await select.setValue("");
      await flushPromises();
      expect(updateCalls().at(-1)).toMatchObject({ scope: "global", patch: { outputStyle: null } });
      expect(stored.piGlobal.outputStyle).toBeUndefined();
      await vi.advanceTimersByTimeAsync(SETTINGS_RELOAD_QUIET_MS);
      expect(reloadCalls()).toHaveLength(2);
    } finally {
      wrapper?.unmount();
      vi.useRealTimers();
    }
  });

  it.each([
    { scope: "global", failFirst: false },
    { scope: "global", failFirst: true },
    { scope: "project", failFirst: false },
    { scope: "project", failFirst: true },
  ])(
    "preserves a queued model-default choice during a $scope style save (failure: $failFirst)",
    async ({ scope, failFirst }) => {
      const stored: SettingsBundle = {
        ...structuredClone(settings),
        piGlobal: { outputStyle: "sample-style" },
        piProject: scope === "project" ? { outputStyle: "sample-style" } : {},
      };
      const skills: RuntimeSkill[] = ["sample-style", "other-style"].map((name) => ({
        name,
        description: name,
        path: `/skills/${name}/SKILL.md`,
        source: "local",
        scope: "user",
        outputStyle: true,
        disableModelInvocation: false,
        editable: true,
      }));
      let releaseFirst!: () => void;
      let first = true;
      vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
        if (route === "agent.control")
          return (payload as { action: string }).action === "getSkills" ? skills : { ok: true };
        if (route === "settings.update") {
          const { scope: savedScope, patch } = payload as UpdatePayload;
          if (first) {
            first = false;
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
            if (failFirst) throw new Error("disk full");
          }
          const target = savedScope === "project" ? stored.piProject : stored.piGlobal;
          if (patch!.outputStyle === null) delete target.outputStyle;
          else target.outputStyle = patch!.outputStyle;
        }
        return structuredClone(stored);
      });
      const pinia = createPinia();
      setActivePinia(pinia);
      const layout = useLayoutStore();
      useSettingsStore().applySettings(stored);
      layout.hydrate();
      layout.settingsCategory = "agent";
      const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
      try {
        await flushPromises();
        const select = () => wrapper.get('[data-setting-path="outputStyle"] select');
        await select().setValue("other-style");
        await select().setValue("");
        releaseFirst();
        await flushPromises();
        expect(updateCalls()).toEqual([
          { scope, patch: { outputStyle: "other-style" } },
          { scope, patch: { outputStyle: scope === "project" ? "" : null } },
        ]);
        expect((select().element as HTMLSelectElement).value).toBe("");
        expect(stored.piProject.outputStyle).toBe(scope === "project" ? "" : undefined);
        expect(stored.piGlobal.outputStyle).toBe(scope === "project" ? "sample-style" : undefined);
        if (failFirst) expect(useNoticeStore().notice?.message).toBe("disk full");
        await select().setValue("other-style");
        await flushPromises();
        expect(updateCalls().at(-1)).toEqual({ scope, patch: { outputStyle: "other-style" } });
      } finally {
        wrapper.unmount();
      }
    },
  );

  it.each([
    { projectStyle: "i-have-adhd", selected: "i-have-adhd", scope: "project" },
    { projectStyle: "", selected: "", scope: "project" },
    { projectStyle: "   ", selected: "", scope: "project" },
    { projectStyle: " i-have-adhd ", selected: "i-have-adhd", scope: "project" },
    { projectStyle: "missing-style", selected: "missing-style", scope: "project" },
    { projectStyle: undefined, selected: "eli5", scope: "global" },
    { projectStyle: null, selected: "eli5", scope: "global" },
  ])(
    "keeps the selected content style aligned with its effective scope: $scope / $projectStyle",
    async ({ projectStyle, selected, scope }) => {
      const stored: SettingsBundle = {
        ...structuredClone(settings),
        piGlobal: { outputStyle: "eli5" },
        piProject: { outputStyle: projectStyle },
      };
      const skills: RuntimeSkill[] = ["eli5", "i-have-adhd", "other-style"].map((name) => ({
        name,
        description: name,
        path: `/skills/${name}/SKILL.md`,
        source: "local",
        scope: "user",
        outputStyle: true,
        disableModelInvocation: false,
        editable: true,
      }));
      vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
        if (route === "agent.control")
          return (payload as { action: string }).action === "getSkills" ? skills : { ok: true };
        if (route === "settings.update") {
          const { scope: savedScope, patch } = payload as { scope: string; patch: Record<string, unknown> };
          const target = savedScope === "project" ? stored.piProject : stored.piGlobal;
          if (patch.outputStyle === null) delete target.outputStyle;
          else target.outputStyle = patch.outputStyle;
          stored.effective = { ...stored.piGlobal, ...stored.piProject };
        }
        return structuredClone(stored);
      });
      const prompt = () =>
        appendOutputStyle([], skills, {
          getGlobalSettings: () => stored.piGlobal,
          getProjectSettings: () => stored.piProject,
        }).join("\n");
      const pinia = createPinia();
      setActivePinia(pinia);
      const layout = useLayoutStore();
      useSettingsStore().applySettings(stored);
      layout.hydrate();
      layout.settingsCategory = "agent";
      const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
      try {
        await flushPromises();
        const row = wrapper.get('[data-setting-path="outputStyle"]');
        const select = row.get("select");
        expect((select.element as HTMLSelectElement).value).toBe(selected);
        expect(row.text()).toContain(
          i18n.global.t(`settings.rows.outputStyle${scope === "project" ? "Project" : "Global"}Scope`),
        );

        await select.setValue("other-style");
        await flushPromises();
        expect(updateCalls().at(-1)).toMatchObject({ scope, patch: { outputStyle: "other-style" } });
        expect(prompt()).toContain("Use the other-style skill");
        expect(scope === "project" ? stored.piGlobal.outputStyle : stored.piProject.outputStyle).toBe(
          scope === "project" ? "eli5" : projectStyle,
        );

        await select.setValue("");
        await flushPromises();
        expect(updateCalls().at(-1)).toMatchObject({ scope, patch: { outputStyle: scope === "project" ? "" : null } });
        expect((select.element as HTMLSelectElement).value).toBe("");
        expect(prompt()).not.toContain("<content_style>");
        expect(prompt()).toContain("<format_rules>");

        await select.setValue("other-style");
        await flushPromises();
        expect(updateCalls().at(-1)?.scope).toBe(scope);
        expect(prompt()).toContain("Use the other-style skill");
      } finally {
        wrapper.unmount();
      }
    },
  );

  it.each(["manual-only", "missing"])(
    "preserves an unavailable saved content style (%s) and updates it when restored",
    async (state) => {
      const stored: SettingsBundle = {
        ...structuredClone(settings),
        piGlobal: { outputStyle: "eli5" },
        effective: { outputStyle: "eli5" },
      };
      const available: RuntimeSkill[] = ["eli5", "other-style"].map((name) => ({
        name,
        description: name,
        path: `/skills/${name}/SKILL.md`,
        source: "local",
        scope: "user",
        outputStyle: true,
        disableModelInvocation: false,
        editable: true,
      }));
      let skills =
        state === "missing"
          ? available.slice(1)
          : available.map((skill) => ({ ...skill, disableModelInvocation: skill.name === "eli5" }));
      vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
        if (route === "agent.control")
          return (payload as { action: string }).action === "getSkills" ? structuredClone(skills) : { ok: true };
        if (route === "settings.update") {
          stored.piGlobal.outputStyle = (payload as { patch: Record<string, unknown> }).patch.outputStyle;
          stored.effective = { ...stored.piGlobal };
        }
        return structuredClone(stored);
      });
      const pinia = createPinia();
      setActivePinia(pinia);
      const layout = useLayoutStore();
      useSettingsStore().applySettings(stored);
      layout.hydrate();
      layout.settingsCategory = "agent";
      const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
      try {
        await flushPromises();
        let select = wrapper.get('[data-setting-path="outputStyle"] select');
        let selected = (select.element as HTMLSelectElement).selectedOptions[0]!;
        expect(selected.value).toBe("eli5");
        expect(selected.disabled).toBe(true);
        expect(selected.textContent?.trim()).toBe(i18n.global.t("settings.unavailableOption", { name: "eli5" }));
        expect(stored.piGlobal.outputStyle).toBe("eli5");
        expect(updateCalls()).toHaveLength(0);

        skills = available;
        layout.settingsCategory = "skills";
        await flushPromises();
        layout.settingsCategory = "agent";
        await flushPromises();
        select = wrapper.get('[data-setting-path="outputStyle"] select');
        selected = (select.element as HTMLSelectElement).selectedOptions[0]!;
        expect(selected.value).toBe("eli5");
        expect(selected.disabled).toBe(false);
        expect(selected.textContent?.trim()).toBe(i18n.global.t("options.eli5"));
        expect(select.findAll('option[value="eli5"]')).toHaveLength(1);
        expect(updateCalls()).toHaveLength(0);

        await select.setValue("other-style");
        await flushPromises();
        expect(updateCalls().at(-1)).toMatchObject({ scope: "global", patch: { outputStyle: "other-style" } });
        expect((select.element as HTMLSelectElement).value).toBe("other-style");
      } finally {
        wrapper.unmount();
      }
    },
  );

  it("can clear an unavailable saved content style to model default", async () => {
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) =>
      route === "agent.control" && (payload as { action: string }).action === "getSkills" ? [] : settings,
    );
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings({ ...structuredClone(settings), piGlobal: { outputStyle: "missing-style" } });
    layout.hydrate();
    layout.settingsCategory = "agent";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    try {
      await flushPromises();
      const select = wrapper.get('[data-setting-path="outputStyle"] select');
      expect((select.element as HTMLSelectElement).value).toBe("missing-style");
      await select.setValue("");
      await flushPromises();
      expect(updateCalls().at(-1)).toMatchObject({ scope: "global", patch: { outputStyle: null } });
      const selected = (select.element as HTMLSelectElement).selectedOptions[0]!;
      expect(selected.value).toBe("");
      expect(selected.disabled).toBe(false);
      expect(selected.textContent).toBe(i18n.global.t("options.modelDefault"));
    } finally {
      wrapper.unmount();
    }
  });

  it("coalesces a burst of non-app saves into one session reload", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(desktop.invoke).mockImplementation(async (_route, payload) =>
        (payload as { action?: string }).action === "getSkills" ? [] : settings,
      );
      const pinia = createPinia();
      setActivePinia(pinia);
      const layout = useLayoutStore();
      useSettingsStore().applySettings(settings);
      layout.hydrate();
      openSession(false);
      layout.settingsCategory = "agent";
      const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });

      await wrapper.get('[data-setting-path="transport"] select').setValue("sse");
      await wrapper.get('[data-setting-path="retry.maxRetries"] input').setValue("5");
      await wrapper.get('[data-setting-path="retry.maxRetries"] input').trigger("change");
      await flushPromises();
      expect(reloadCalls()).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(SETTINGS_RELOAD_QUIET_MS);
      expect(reloadCalls()).toHaveLength(1);
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a reload that lands mid-stream until the session goes idle", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(desktop.invoke).mockImplementation(async (_route, payload) =>
        (payload as { action?: string }).action === "getSkills" ? [] : settings,
      );
      const pinia = createPinia();
      setActivePinia(pinia);
      const layout = useLayoutStore();
      useSettingsStore().applySettings(settings);
      layout.hydrate();
      const session = openSession(true);
      layout.settingsCategory = "agent";
      const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });

      await wrapper.get('[data-setting-path="transport"] select').setValue("sse");
      await flushPromises();
      await vi.advanceTimersByTimeAsync(SETTINGS_RELOAD_QUIET_MS);
      // The write landed; the running session must not be reloaded mid-stream.
      expect(updateCalls().at(-1)).toMatchObject({ scope: "global", patch: { transport: "sse" } });
      expect(reloadCalls()).toHaveLength(0);

      session.current!.runtime.isStreaming = false;
      await vi.advanceTimersByTimeAsync(SETTINGS_RELOAD_QUIET_MS);
      expect(reloadCalls()).toHaveLength(1);
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a reload that came due mid-stream after the settings page closes", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(desktop.invoke).mockImplementation(async (_route, payload) =>
        (payload as { action?: string }).action === "getSkills" ? [] : settings,
      );
      const pinia = createPinia();
      setActivePinia(pinia);
      const layout = useLayoutStore();
      useSettingsStore().applySettings(settings);
      layout.hydrate();
      const session = openSession(true);
      layout.settingsCategory = "agent";
      const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });

      await wrapper.get('[data-setting-path="transport"] select').setValue("sse");
      await flushPromises();
      await vi.advanceTimersByTimeAsync(SETTINGS_RELOAD_QUIET_MS);
      expect(reloadCalls()).toHaveLength(0);

      // The page closes while the stream is still running: the pending reload
      // belongs to the session, so it must outlive the page that asked for it
      // and fire once the session settles.
      wrapper.unmount();
      session.current!.runtime.isStreaming = false;
      await vi.advanceTimersByTimeAsync(SETTINGS_RELOAD_QUIET_MS);
      expect(reloadCalls()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clearing defaultTools removes the key instead of saving a no-tools list", async () => {
    const withTools = {
      ...structuredClone(settings),
      piProject: { defaultTools: ["read", "bash", "edit", "write"] },
    } satisfies SettingsBundle;
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "settings.update") {
        const patch = (payload as UpdatePayload).patch as { defaultTools?: string[] | null };
        if (patch.defaultTools) withTools.piProject.defaultTools = patch.defaultTools;
      }
      return structuredClone(withTools);
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(withTools);
    layout.hydrate();
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    layout.settingsCategory = "tools";
    await flushPromises();

    for (const tool of ["read", "bash", "edit", "write"]) {
      const chip = wrapper
        .findAll('[data-setting-path="defaultTools"] button')
        .find((button) => button.text() === tool)!;
      await chip.trigger("click");
      await flushPromises();
    }

    const updates = updateCalls();
    expect(updates.filter((payload) => payload.scope === "project").at(-1)?.patch).toMatchObject({
      defaultTools: null,
    });
    wrapper.unmount();
  });

  it("shows a pending edit and commits it on exit even if another write lands first", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "shell";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });

    // Typing (no change event yet) must survive the draft being replaced by
    // another row's auto-save folding the server bundle back in.
    const typing = wrapper.get('[data-setting-path="shellPath"] input');
    (typing.element as HTMLInputElement).value = "/usr/bin/zs";
    await typing.trigger("input");
    expect(wrapper.get(".settings-save-pill").text()).toContain("Editing");
    const number = wrapper.get('[data-setting-path="websocketConnectTimeoutMs"] input');
    await number.setValue("30000");
    await number.trigger("change");
    await flushPromises();
    expect(updateCalls().at(-1)).toMatchObject({ scope: "global", patch: { websocketConnectTimeoutMs: 30000 } });
    expect((typing.element as HTMLInputElement).value).toBe("/usr/bin/zs");
    await wrapper.vm.close();
    await flushPromises();
    expect(updateCalls().at(-1)).toMatchObject({ scope: "global", patch: { shellPath: "/usr/bin/zs" } });
    wrapper.unmount();
  });

  it.each(["all", "image", "classifier"])(
    "reveals and selects a custom chat model added from the %s category",
    async (type) => {
      const available: RuntimeModel[] = [
        { provider: "existing", id: "old-chat", type: "chat" },
        { provider: "existing", id: "paint", type: "image" },
        { provider: "existing", id: "judge", type: "classifier" },
      ];
      const providers: RuntimeProvider[] = [
        { id: "existing", name: "Existing", authTypes: ["api_key"], status: { type: "api_key" } },
      ];
      vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
        if (route !== "agent.control") return settings;
        const v = payload as Record<string, unknown>;
        if (v.action === "getModels") return [...available];
        if (v.action === "getProviders") return [...providers];
        if (v.action === "addCustomModel") {
          expect(() => structuredClone(payload)).not.toThrow();
          expect(v).toMatchObject({
            provider: "local-llm",
            modelId: "custom-model",
            api: "openai-completions",
            apiKey: "pix-local",
            contextWindow: 64000,
            maxTokens: 16384,
          });
          available.push({ provider: "local-llm", id: "custom-model", contextWindow: 64000 });
          providers.push({ id: "local-llm", name: "local-llm", authTypes: ["api_key"], status: { type: "api_key" } });
          return { ok: true };
        }
      });
      const pinia = createPinia();
      setActivePinia(pinia);
      const layout = useLayoutStore();
      useSettingsStore().applySettings(settings);
      layout.hydrate();
      layout.settingsCategory = "models";
      const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
      await flushPromises();
      await wrapper.get(`[data-model-type-filter="${type}"]`).trigger("click");
      await wrapper.get('[data-provider="existing"] .provider-model-toggle').trigger("click");
      await wrapper.get("[data-model-search]").setValue("existing");
      await wrapper.get('[data-provider-filter="other"]').trigger("click");
      await wrapper.get("[data-add-custom-model]").trigger("click");
      await dom('[name="provider"]').setValue("local-llm");
      await dom('[name="modelId"]').setValue("custom-model");
      await dom('[name="baseUrl"]').setValue("http://localhost:11434/v1");
      await dom('[name="contextWindow"]').setValue("64000");
      await setSwitch(dom("[data-custom-keyless]"), true);
      expect(inDocument('[name="apiKey"]')).toBe(false);
      await dom("[data-custom-model-form]").trigger("submit");
      await flushPromises();
      expect(inDocument("[data-custom-model-form]")).toBe(false);
      expect(useSessionStore().models).toEqual(available.filter((model) => !model.type || model.type === "chat"));
      expect(wrapper.get('[data-model-type-filter="chat"]').attributes("aria-checked")).toBe("true");
      expect(wrapper.get('[data-provider-filter="all"]').attributes("aria-checked")).toBe("true");
      expect((wrapper.get("[data-model-search]").element as HTMLInputElement).value).toBe("");
      expect(wrapper.find('[data-provider="local-llm"]').exists()).toBe(true);
      expect(wrapper.get('[data-model="local-llm/custom-model"] .model-select').attributes("aria-checked")).toBe(
        "true",
      );
      expect(wrapper.get(".model-actions strong").text()).toBe("custom-model");
      expect(wrapper.find('[data-model-action="default"]').exists()).toBe(true);
      wrapper.unmount();
    },
  );

  it("edits an unavailable custom model, preserves blank credentials and reloads saved settings", async () => {
    let model: CustomModelInput = {
      provider: "custom",
      modelId: "vision",
      name: "Vision",
      baseUrl: "https://example.com/v1",
      api: "openai-completions",
      contextWindow: 64000,
      maxTokens: 4096,
      reasoning: false,
      imageInput: false,
    };
    let fail = true;
    vi.mocked(desktop.invoke).mockImplementation(async (_route, payload) => {
      const v = payload as Record<string, unknown>;
      if (v?.action === "getCustomModels") return [{ ...model }];
      if (v?.action === "updateCustomModel") {
        expect(() => structuredClone(payload)).not.toThrow();
        expect(v).toMatchObject({
          provider: "custom",
          modelId: "vision",
          apiKey: "",
          imageInput: true,
          reasoning: true,
          baseUrl: "https://new.example.com/v1",
          maxTokens: 8192,
        });
        if (fail) throw new Error("Save failed");
        const { action, apiKey, ...saved } = v;
        model = saved as unknown as CustomModelInput;
        return { ok: true };
      }
      return [];
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();
    await wrapper.get('[data-provider-configure="custom"]').trigger("click");
    await wrapper.get('[data-edit-custom-model="custom/vision"]').trigger("click");
    expect((dom('[name="baseUrl"]').element as HTMLInputElement).value).toBe(model.baseUrl);
    expect(dom('[name="modelId"]').attributes("readonly")).toBeDefined();
    expect((dom('[name="apiKey"]').element as HTMLInputElement).value).toBe("");
    await dom('[name="baseUrl"]').setValue("https://new.example.com/v1");
    await setSwitch(dom("[data-custom-image-input]"), true);
    await setSwitch(dom("[data-custom-reasoning]"), true);
    await dom('[name="maxTokens"]').setValue(8192);
    await dom("form[data-custom-model-form]").trigger("submit");
    await flushPromises();
    expect(dom('[data-custom-model-form] [role="alert"]').text()).toBe("Save failed");
    fail = false;
    await dom("form[data-custom-model-form]").trigger("submit");
    await flushPromises();
    expect(inDocument("[data-custom-model-form]")).toBe(false);
    await wrapper.get('[data-edit-custom-model="custom/vision"]').trigger("click");
    expect(dom("[data-custom-image-input]").attributes("aria-checked")).toBe("true");
    expect((dom('[name="maxTokens"]').element as HTMLInputElement).value).toBe("8192");
    wrapper.unmount();
  });

  it("keeps provider management, default and cycling controls alongside custom model editing", async () => {
    const custom: CustomModelInput = {
      provider: "custom",
      modelId: "vision",
      baseUrl: "https://example.com/v1",
      api: "openai-completions",
      contextWindow: 64000,
      maxTokens: 4096,
      reasoning: true,
      imageInput: true,
    };
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route !== "agent.control") return settings;
      const v = payload as Record<string, unknown>;
      if (v.action === "getCustomModels") return [{ ...custom }];
      if (v.action === "getModels") return [{ provider: "custom", id: "vision" }];
      if (v.action === "getProviders")
        return [
          { id: "custom", name: "Custom", authTypes: ["api_key"], status: { type: "api_key" } },
          { id: "other", name: "Other", authTypes: ["oauth"] },
        ];
      if (v.action === "updateCustomModel") return { ok: true };
      return [];
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();
    expect(wrapper.find("[data-custom-model-list]").exists()).toBe(false);
    await wrapper.get('[data-provider-configure="custom"]').trigger("click");
    expect(wrapper.find('[data-provider-api-key="custom"]').exists()).toBe(true);
    expect(wrapper.find(".provider-remove").exists()).toBe(true);
    expect(wrapper.find('[data-edit-custom-model="custom/vision"]').exists()).toBe(true);
    await wrapper.get('[data-provider="custom"] .provider-model-toggle').trigger("click");
    expect(wrapper.find('[data-model-action="default"]').exists()).toBe(true);
    expect(wrapper.find('[data-setting-path="enabledModels"] input').exists()).toBe(true);
    await wrapper.get('[data-edit-custom-model="custom/vision"]').trigger("click");
    expect(inDocument('[data-custom-model-form][role="dialog"]')).toBe(true);
    await dom("[data-custom-model-form]").trigger("submit");
    await flushPromises();
    expect(inDocument("[data-custom-model-form]")).toBe(false);
    expect(wrapper.find('[data-model-action="default"]').exists()).toBe(true);
    expect(wrapper.find('[data-setting-path="enabledModels"] input').exists()).toBe(true);
    expect(wrapper.find('[data-provider-configure="custom"]').exists()).toBe(true);
    expect(wrapper.find('[data-provider="other"]').exists()).toBe(true);
    expect((wrapper.get("[data-model-search]").element as HTMLInputElement).value).toBe("");
    wrapper.unmount();
  });

  it("keeps provider management available when custom model loading fails", async () => {
    vi.mocked(desktop.invoke).mockImplementation(async (_route, payload) => {
      const v = payload as Record<string, unknown>;
      if (v?.action === "getCustomModels") throw new Error("Invalid models.json");
      if (v?.action === "getProviders") return [{ id: "custom", name: "Custom", authTypes: ["api_key"] }];
      return [];
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();
    expect(wrapper.text()).toContain("Invalid models.json");
    await wrapper.get('[data-provider-configure="custom"]').trigger("click");
    expect(wrapper.find('[data-provider-api-key="custom"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("retains custom model input and shows save errors", async () => {
    vi.mocked(desktop.invoke).mockImplementation(async (_route, payload) => {
      if ((payload as { action?: string })?.action === "addCustomModel") throw new Error("Invalid model endpoint");
      return [];
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();
    await wrapper.get("[data-add-custom-model]").trigger("click");
    await dom('[name="provider"]').setValue("my-provider");
    await dom('[name="modelId"]').setValue("my-model");
    await dom("[data-custom-model-form]").trigger("submit");
    await flushPromises();
    expect(dom('[data-custom-model-form] [role="alert"]').text()).toContain("Invalid model endpoint");
    expect((dom('[name="provider"]').element as HTMLInputElement).value).toBe("my-provider");
    expect(dom('[data-custom-model-form] [type="submit"]').attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  it("keeps provider credentials hidden until configuration is requested", async () => {
    const models: RuntimeModel[] = [{ provider: "openai", id: "gpt-test" }];
    const providers: RuntimeProvider[] = [
      { id: "openai", name: "OpenAI", authTypes: ["api_key"] },
      {
        id: "deepseek",
        name: "DeepSeek",
        authTypes: ["api_key"],
        status: { type: "api_key", source: "stored credential" },
      },
    ];
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "agent.control") {
        const action = (payload as { action?: string })?.action;
        if (action === "getModels") return models;
        if (action === "getProviders") return providers;
      }
      return settings;
    });

    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();

    expect(wrapper.find("[data-provider-api-key=openai]").exists()).toBe(false);
    expect(wrapper.get("[data-provider=deepseek] .provider-status").text()).toContain("Connected");

    await wrapper.get("[data-provider-configure=openai]").trigger("click");
    expect(wrapper.get("[data-provider-api-key=openai]").isVisible()).toBe(true);
  });

  it("filters providers, selects a default model, and retains providers after refresh fails", async () => {
    const models: RuntimeModel[] = [
      { provider: "openai", id: "gpt-base", name: "Base", contextWindow: 128000, reasoning: true },
      { provider: "openai", id: "gpt-fast", name: "Fast" },
    ];
    const providers: RuntimeProvider[] = [
      { id: "openai", name: "OpenAI", authTypes: ["api_key"], status: { type: "api_key" } },
      { id: "other", name: "Other", authTypes: ["oauth"] },
    ];
    const initial = { ...settings, effective: { defaultProvider: "openai", defaultModel: "gpt-base" } };
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "agent.control") {
        const action = (payload as { action: string }).action;
        return action === "getCustomModels" ? [] : action === "getModels" ? models : providers;
      }
      if (route === "settings.update")
        return { ...initial, effective: { ...initial.effective, ...(payload as UpdatePayload).patch } };
      return initial;
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(initial);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    await flushPromises();

    expect(wrapper.get("[data-default-model]").text()).toBe("gpt-base");
    await wrapper.get('[data-provider-filter="configured"]').trigger("click");
    expect(wrapper.find('[data-provider="other"]').exists()).toBe(false);
    expect(wrapper.get('[data-provider-filter="configured"]').attributes("aria-checked")).toBe("true");
    await wrapper.get('[data-provider-filter="all"]').trigger("click");
    await wrapper.get("[data-model-search]").setValue("Fast");
    expect(wrapper.findAll("[data-provider]")).toHaveLength(1);
    await wrapper.get("[data-model-search]").setValue("missing-model");
    expect(wrapper.get(".model-empty").text()).toContain("No matching providers or models");
    await wrapper.get(".model-empty button").trigger("click");
    expect(wrapper.findAll("[data-provider]")).toHaveLength(2);

    const modelToggle = wrapper.get('[data-provider="openai"] .provider-model-toggle');
    await modelToggle.trigger("click");
    await flushPromises();
    expect(wrapper.get("#model-details-title").text()).toBe("OpenAI");
    expect(wrapper.find('[data-provider="openai"] [data-provider-models]').exists()).toBe(false);
    expect(wrapper.get(".model-inspector > .model-actions").exists()).toBe(true);
    expect(document.activeElement).toBe(wrapper.get(".settings-inspector-close").element);
    await wrapper.get(".model-inspector").trigger("keydown", { key: "Escape" });
    expect(wrapper.find(".model-inspector").exists()).toBe(false);
    expect(document.activeElement).toBe(modelToggle.element);
    await modelToggle.trigger("click");
    expect(wrapper.get('[data-model="openai/gpt-base"]').text()).toContain("128,000 token context");
    expect(wrapper.get('[data-model-action="default"]').attributes("disabled")).toBeDefined();
    await wrapper.get('[data-model="openai/gpt-fast"] .model-select').trigger("click");
    expect(wrapper.get('[data-model="openai/gpt-fast"] .model-select').attributes("aria-checked")).toBe("true");
    expect(wrapper.get(".model-actions").text()).toContain("gpt-fast");
    await wrapper.get('[data-model-action="default"]').trigger("click");
    await flushPromises();
    expect(updateCalls().at(-1)?.patch).toEqual({ defaultProvider: "openai", defaultModel: "gpt-fast" });
    expect(wrapper.get("[data-default-model]").text()).toBe("gpt-fast");

    vi.mocked(desktop.invoke).mockRejectedValueOnce(new Error("Connection lost"));
    await wrapper.get("[data-model-refresh]").trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("Connection lost");
    expect(wrapper.findAll("[data-provider]")).toHaveLength(2);
    await wrapper.get("[data-model-refresh]").trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);

    await wrapper.get('[data-provider-configure="other"]').trigger("click");
    expect(wrapper.find("[data-provider-models]").exists()).toBe(false);
    expect(wrapper.get("#model-details-title").text()).toBe("Other");
    expect(wrapper.find('[data-provider="other"] .provider-setup').exists()).toBe(false);
    expect(wrapper.get('.model-inspector [data-provider-setup="other"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-provider-oauth="other"]')).toHaveLength(2);
    await wrapper.get(".settings-inspector-close").trigger("click");
    expect(wrapper.find(".model-inspector").exists()).toBe(false);
    expect(wrapper.classes()).not.toContain("has-details-panel");
    wrapper.unmount();
  });

  it("keeps unconfigured providers in category filters even without available models", async () => {
    const providers: RuntimeProvider[] = [
      { id: "ready", name: "Ready", modelTypes: ["classifier"], authTypes: ["api_key"], status: { type: "api_key" } },
      { id: "pending", name: "Pending", modelTypes: ["image", "classifier"], authTypes: ["api_key"] },
      { id: "chat-only", name: "Chat only", modelTypes: ["chat"], authTypes: ["api_key"] },
    ];
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route !== "agent.control") return settings;
      const action = (payload as { action: string }).action;
      if (action === "getModels") return [{ provider: "ready", id: "judge", type: "classifier" }];
      if (action === "getProviders") return providers;
      return [];
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    try {
      await flushPromises();
      await wrapper.get('[data-model-type-filter="classifier"]').trigger("click");
      expect(wrapper.get('[data-model-type-filter="classifier"] span').text()).toBe("1");
      expect(wrapper.get('[data-provider-filter="all"] span').text()).toBe("2");
      expect(wrapper.get('[data-provider-filter="configured"] span').text()).toBe("1");
      expect(wrapper.get('[data-provider-filter="other"] span').text()).toBe("1");
      await wrapper.get('[data-provider-filter="other"]').trigger("click");
      expect(wrapper.findAll("[data-provider]").map((provider) => provider.attributes("data-provider"))).toEqual([
        "pending",
      ]);
      await wrapper.get('[data-provider="pending"] .provider-model-toggle').trigger("click");
      expect(wrapper.find('[data-provider-api-key="pending"]').exists()).toBe(true);
      await wrapper.get('[data-model-type-filter="image"]').trigger("click");
      expect(wrapper.get('[data-model-type-filter="image"] span').text()).toBe("0");
      expect(wrapper.get('[data-provider-filter="other"] span').text()).toBe("1");
      expect(wrapper.find('[data-provider="pending"]').exists()).toBe(true);
      await wrapper.get("[data-model-search]").setValue("Pending");
      expect(wrapper.find('[data-provider="pending"]').exists()).toBe(true);
      await wrapper.get("[data-model-search]").setValue("missing");
      expect(wrapper.findAll("[data-provider]")).toHaveLength(0);
    } finally {
      wrapper.unmount();
    }
  });

  it("groups model types and keeps default, cycling and thinking settings chat-only", async () => {
    const catalog: RuntimeModel[] = [
      { provider: "mixed", id: "shared", name: "Chat model" },
      { provider: "mixed", id: "shared", name: "Painter", type: "image" },
      { provider: "mixed", id: "judge", name: "Classifier", type: "classifier" },
      { provider: "chat-only", id: "other", type: "chat" },
    ];
    const providers: RuntimeProvider[] = ["mixed", "chat-only"].map((id) => ({
      id,
      name: id,
      authTypes: ["api_key"],
      status: { type: "api_key" },
    }));
    const persisted: SettingsBundle = structuredClone(settings);
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "settings.update") {
        for (const [key, value] of Object.entries((payload as UpdatePayload).patch ?? {})) {
          if (value === null) delete persisted.piGlobal[key];
          else persisted.piGlobal[key] = value;
        }
        return structuredClone(persisted);
      }
      if (route !== "agent.control") return settings;
      const action = (payload as { action: string }).action;
      if (action === "getModels") return catalog;
      if (action === "getProviders") return providers;
      return [];
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    const previousLocale = i18n.global.locale.value;
    try {
      await flushPromises();
      expect(desktop.invoke).toHaveBeenCalledWith("agent.control", { action: "getModels", allTypes: true });
      expect(useSessionStore().models.map((model) => model.id)).toEqual(["shared", "other"]);
      expect(wrapper.get('[data-model-type-filter="chat"]').text()).toContain("2");
      expect(wrapper.get('[data-model-type-filter="image"]').text()).toContain("1");
      expect(wrapper.get('[data-model-type-filter="classifier"]').text()).toContain("1");
      await wrapper.get('[data-provider="mixed"] .provider-model-toggle').trigger("click");
      expect(wrapper.findAll("[data-model-group]").map((group) => group.attributes("data-model-group"))).toEqual([
        "chat",
        "image",
        "classifier",
      ]);
      const image = wrapper.get('[data-model-group="image"] [data-model="mixed/shared"]');
      const chat = wrapper.get('[data-model-group="chat"] [data-model="mixed/shared"]');
      await image.get(".model-select").trigger("click");
      expect(image.get(".model-select").attributes("aria-checked")).toBe("true");
      expect(chat.get(".model-select").attributes("aria-checked")).toBe("false");
      expect(wrapper.find(".model-inspector input[type=checkbox]").exists()).toBe(false);
      expect(wrapper.find('[data-model-action="default"]').exists()).toBe(false);
      expect(wrapper.find('[data-setting-path="modelThinkingLevels"]').exists()).toBe(false);
      expect(wrapper.get(".model-actions").text()).toContain("+codemode");
      await chat.get(".model-select").trigger("click");
      expect(wrapper.find('[data-model-action="default"]').exists()).toBe(true);
      expect(wrapper.find('[data-setting-path="modelThinkingLevels"]').exists()).toBe(true);
      const cycling = wrapper.get('[data-setting-path="enabledModels"]');
      const input = cycling.get("input");
      await input.trigger("click");
      await flushPromises();
      const choices = document.getElementById(input.attributes("aria-controls")!)!;
      expect([...choices.querySelectorAll("[role=option]")].map((item) => item.textContent?.trim())).toEqual([
        "chat-only/other",
        "mixed/shared",
      ]);
      await input.trigger("keydown", { key: "Escape" });
      await flushPromises();
      for (const pattern of ["chat-only/*", "mixed/shared"]) {
        await input.setValue(pattern);
        await input.trigger("keydown", { key: "Enter" });
        await flushPromises();
      }
      expect(updateCalls().at(-1)?.patch?.enabledModels).toEqual(["chat-only/*", "mixed/shared"]);
      await cycling.get('[aria-label="Remove mixed/shared"]').trigger("click");
      await flushPromises();
      expect(updateCalls().at(-1)?.patch?.enabledModels).toEqual(["chat-only/*"]);
      await wrapper.get(".model-cycle-actions button:first-child").trigger("click");
      await flushPromises();
      expect(updateCalls().at(-1)?.patch?.enabledModels).toBeNull();
      const imageFilter = wrapper.get('[data-model-type-filter="image"]');
      (imageFilter.element as HTMLButtonElement).focus();
      await imageFilter.trigger("click");
      expect(document.activeElement).toBe(imageFilter.element);
      expect(wrapper.find(".model-inspector").exists()).toBe(false);
      expect(wrapper.findAll("[data-provider]").map((provider) => provider.attributes("data-provider"))).toEqual([
        "mixed",
      ]);
      expect(wrapper.get('[data-provider-filter="all"] span').text()).toBe("1");
      expect(wrapper.get('[data-provider-filter="configured"] span').text()).toBe("1");
      expect(wrapper.get('[data-provider-filter="other"] span').text()).toBe("0");
      await wrapper.get('[data-provider="mixed"] .provider-model-toggle').trigger("click");
      expect(wrapper.findAll("[data-model-group]").map((group) => group.attributes("data-model-group"))).toEqual([
        "image",
      ]);
      await wrapper.get("[data-model-search]").setValue("judge");
      expect(wrapper.findAll("[data-provider]")).toHaveLength(0);
      await wrapper.get(".model-empty button").trigger("click");
      expect(wrapper.get('[data-model-type-filter="all"]').attributes("aria-checked")).toBe("true");
      expect(wrapper.findAll("[data-provider]")).toHaveLength(2);
      i18n.global.locale.value = "zh-CN";
      await flushPromises();
      expect(wrapper.get('[data-model-type-filter="image"]').text()).toContain("图像生成");
      expect(wrapper.get('[data-model-type-filter="classifier"]').text()).toContain("分类器");
    } finally {
      i18n.global.locale.value = previousLocale;
      wrapper.unmount();
    }
  });

  it("forces a catalog refresh only on click and updates the composer after it completes", async () => {
    let finishRefresh!: () => void;
    const refresh = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const available: RuntimeModel[] = [{ provider: "openai", id: "existing-model" }];
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route !== "agent.control") return settings;
      const action = (payload as { action: string }).action;
      if (action === "getModels") return [...available];
      if (action === "getCustomModels") return [];
      if (action === "refreshModels") {
        await refresh;
        available.push({ provider: "openai", id: "new-model" });
        return { ok: true };
      }
      return [{ id: "openai", name: "OpenAI", authTypes: ["api_key"], status: { type: "api_key" } }];
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();
    expect(vi.mocked(desktop.invoke)).not.toHaveBeenCalledWith("agent.control", { action: "refreshModels" });
    vi.mocked(desktop.invoke).mockClear();
    await wrapper.get("[data-model-refresh]").trigger("click");
    expect(wrapper.get("[data-model-refresh]").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-model-refresh]").text()).toContain("Refreshing");
    await wrapper.get("[data-model-refresh]").trigger("click");
    expect(vi.mocked(desktop.invoke).mock.calls).toEqual([["agent.control", { action: "refreshModels" }]]);
    expect(wrapper.find('[data-provider="openai"]').exists()).toBe(true);
    finishRefresh();
    await flushPromises();
    expect(vi.mocked(desktop.invoke).mock.calls.slice(1)).toEqual([
      ["agent.control", { action: "getCustomModels" }],
      ["agent.control", { action: "getModels", allTypes: true }],
      ["agent.control", { action: "getProviders" }],
    ]);
    expect(useSessionStore().models.map((model) => model.id)).toContain("new-model");
    expect(useNoticeStore().notice?.message).toContain("Model catalogs refreshed");
    expect(wrapper.get("[data-model-refresh]").attributes("disabled")).toBeUndefined();
    await wrapper.get('[data-provider="openai"] .provider-model-toggle').trigger("click");
    expect(wrapper.find('[data-model="openai/new-model"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("updates the shared model list used by the graph after saving an API key", async () => {
    const available: RuntimeModel[] = [{ provider: "openai", id: "existing-model" }];
    const providers: RuntimeProvider[] = [{ id: "openai", name: "OpenAI", authTypes: ["api_key"] }];
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route !== "agent.control") return settings;
      const action = (payload as { action?: string }).action;
      if (action === "getModels") return [...available];
      if (action === "getProviders") return providers;
      if (action === "loginApiKey") {
        available.push({ provider: "openai", id: "new-model" });
        return { ok: true };
      }
      return {};
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();

    const store = useSessionStore();
    expect(store.models.map((model) => model.id)).toEqual(["existing-model"]);

    await wrapper.get('[data-provider-configure="openai"]').trigger("click");
    await wrapper.get('[data-provider-api-key="openai"]').setValue("sk-test");
    await wrapper.get("form.provider-auth").trigger("submit");
    await flushPromises();

    // The store list — what the graph and branch-context pickers read — must
    // pick up the model the new credential unlocked without a restart, session
    // reopen, or manual catalog refresh.
    expect(store.models.map((model) => model.id)).toEqual(["existing-model", "new-model"]);
    wrapper.unmount();
  });

  it.each(["api_key", "oauth"] as const)(
    "keeps a visible retry warning after a saved %s credential cannot refresh its catalog",
    async (type) => {
      const providers: RuntimeProvider[] = [{ id: "openrouter", name: "OpenRouter", authTypes: [type] }];
      const available: RuntimeModel[] = [{ provider: "openrouter", id: "cached-model" }];
      vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
        if (route !== "agent.control") return settings;
        const action = (payload as { action?: string }).action;
        if (action === "getModels") return available;
        if (action === "getProviders") return providers;
        if (action === "loginApiKey" || action === "loginOAuth") {
          providers[0].status = { type };
          return { ok: true, catalogError: "Network unavailable" };
        }
        return {};
      });
      const pinia = createPinia();
      setActivePinia(pinia);
      const layout = useLayoutStore();
      useSettingsStore().applySettings(settings);
      layout.hydrate();
      layout.settingsCategory = "models";
      const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
      try {
        await flushPromises();
        await wrapper.get('[data-provider-configure="openrouter"]').trigger("click");
        if (type === "api_key") {
          await wrapper.get('[data-provider-api-key="openrouter"]').setValue("test-key");
          await wrapper.get("form.provider-auth").trigger("submit");
        } else await wrapper.get('[data-provider-oauth="openrouter"][data-oauth-method="browser"]').trigger("click");
        await flushPromises();
        expect(useNoticeStore().notice?.level).toBe("warning");
        expect(useNoticeStore().notice?.message).toContain("Credentials saved");
        expect(useNoticeStore().notice?.message).toContain("Refresh models");
        expect(useNoticeStore().notice?.message).toContain("Network unavailable");
        expect(wrapper.find("form.provider-auth").exists()).toBe(false);
        expect(useSessionStore().models.map((model) => model.id)).toEqual(["cached-model"]);
      } finally {
        wrapper.unmount();
      }
    },
  );

  it("re-points the settings selection when logout removes the selected model", async () => {
    let available: RuntimeModel[] = [
      { provider: "openai", id: "gpt-base" },
      { provider: "openai", id: "gpt-fast" },
    ];
    const providers: RuntimeProvider[] = [
      { id: "openai", name: "OpenAI", authTypes: ["api_key"], status: { type: "api_key" } },
    ];
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route !== "agent.control") return settings;
      const action = (payload as { action?: string }).action;
      if (action === "getModels") return [...available];
      if (action === "getProviders") return providers;
      if (action === "logout") {
        available = [available[0]];
        return { ok: true };
      }
      return {};
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "models";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();

    await wrapper.get('[data-provider="openai"] .provider-model-toggle').trigger("click");
    await wrapper.get('[data-model="openai/gpt-fast"] .model-select').trigger("click");
    expect(wrapper.get(".model-actions").text()).toContain("gpt-fast");

    await wrapper.get('[data-provider-configure="openai"]').trigger("click");
    await wrapper.get('[data-provider-setup="openai"] .provider-remove').trigger("click");
    await flushPromises();

    // The selected model disappeared with the credential; the selection must
    // fall back to a real model instead of dangling on a missing one.
    await wrapper.get('[data-provider="openai"] .provider-model-toggle').trigger("click");
    expect(wrapper.get(".model-actions").text()).toContain("gpt-base");
    wrapper.unmount();
  });

  it("shows, filters, and refreshes skills detected by Pi", async () => {
    const skills: RuntimeSkill[] = [
      {
        name: "docx",
        description: "Create Word documents",
        path: "/home/me/.pi/agent/skills/docx/SKILL.md",
        source: "local",
        scope: "user",
        disableModelInvocation: false,
        outputStyle: false,
        editable: true,
      },
      {
        name: "project-review",
        description: "Review this project",
        path: "/project/.pi/skills/review/SKILL.md",
        source: "local",
        scope: "project",
        disableModelInvocation: true,
        outputStyle: false,
        editable: true,
      },
    ];
    vi.mocked(desktop.invoke).mockImplementation(async (route) => (route === "agent.control" ? skills : settings));

    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "skills";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();

    expect(wrapper.get('[data-skill="docx"]').text()).toContain("Create Word documents");
    // The switch states auto-invocation: ON means the skill stays in the
    // model prompt, OFF means manual only.
    expect(wrapper.get('[data-skill="docx"] [data-skill-manual]').attributes("aria-checked")).toBe("true");
    expect(wrapper.get('[data-skill="project-review"] [data-skill-manual]').attributes("aria-checked")).toBe("false");
    // The switch is the only place an editable skill states this, so no chip
    // repeats it next to it.
    expect(wrapper.get('[data-skill="project-review"]').text()).not.toContain("manual only");
    await wrapper.get("[data-skill-search]").setValue("Word");
    expect(wrapper.find('[data-skill="project-review"]').exists()).toBe(false);

    await wrapper.get('.skill-card button[aria-label="Refresh skills"]').trigger("click");
    await flushPromises();
    expect(vi.mocked(desktop.invoke)).toHaveBeenCalledWith("agent.control", { action: "getSkills", reload: true });
  });

  it("creates, edits, toggles, and deletes editable skills", async () => {
    const skills: RuntimeSkill[] = [
      {
        name: "docx",
        description: "Create Word documents",
        path: "/home/me/.pi/agent/skills/docx/SKILL.md",
        source: "local",
        scope: "user",
        disableModelInvocation: false,
        outputStyle: false,
        editable: true,
        shadowsBuiltin: "/app/resources/skills/docx/SKILL.md",
      },
      {
        name: "bundled",
        description: "Ships with a package",
        path: "/app/pkg/skills/bundled/SKILL.md",
        source: "cli",
        scope: "temporary",
        disableModelInvocation: false,
        outputStyle: false,
        editable: false,
      },
      {
        name: "zotero-cli",
        description: "Read and write a Zotero library",
        path: "/app/resources/skills/zotero-cli/SKILL.md",
        source: "local",
        scope: "builtin",
        disableModelInvocation: false,
        outputStyle: false,
        editable: false,
      },
    ];
    const calls: Record<string, unknown>[] = [];
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route !== "agent.control") return settings;
      const input = payload as Record<string, unknown>;
      calls.push(input);
      if (input.action === "getSkills") return skills;
      if (input.action === "getSkill")
        return {
          path: input.path,
          name: "docx",
          description: "Create Word documents",
          body: "# docx",
          disableModelInvocation: false,
        };
      if (input.action === "createSkill") return { path: "/home/me/.pi/agent/skills/new-skill/SKILL.md" };
      if (input.action === "updateSkill") return { path: input.path };
      return { ok: true };
    });

    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "skills";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();

    // A skill outside the editable folders offers a read-only viewer, never
    // an edit or delete; a packaged (temporary) one has no manual switch.
    const bundled = wrapper.get('[data-skill="bundled"]');
    expect(bundled.find(".skill-action-delete").exists()).toBe(false);
    expect(bundled.find("[data-skill-manual]").exists()).toBe(true);
    expect(bundled.text()).toContain("Read-only");
    // A row shadowing a same-named bundled skill says so, path on hover.
    expect(wrapper.get('[data-skill="docx"]').text()).toContain("Shadows built-in");
    // A builtin skill is read-only but its manual-only switch works.
    const builtin = wrapper.get('[data-skill="zotero-cli"]');
    expect(builtin.find("[data-skill-manual]").exists()).toBe(true);
    await setSwitch(builtin.get("[data-skill-manual]"), false);
    await flushPromises();
    expect(calls.find((call) => call.action === "setSkillManualOnly")).toMatchObject({
      path: "/app/resources/skills/zotero-cli/SKILL.md",
      manualOnly: true,
    });
    // The viewer opens the shared sheet without a save control.
    await bundled.get("[data-skill-view]").trigger("click");
    await flushPromises();
    expect(inDocument("[data-skill-form]")).toBe(true);
    expect(inDocument("[data-skill-save]")).toBe(false);
    await dom("[data-skill-form] [data-slot=dialog-close]").trigger("click");
    await flushPromises();
    expect(inDocument("[data-skill-form]")).toBe(false);

    await setSwitch(wrapper.get('[data-skill="docx"] [data-skill-manual]'), false);
    await flushPromises();
    expect(calls.filter((call) => call.action === "setSkillManualOnly").at(-1)).toMatchObject({
      path: "/home/me/.pi/agent/skills/docx/SKILL.md",
      manualOnly: true,
    });

    const remove = wrapper.get('[data-skill="docx"] [data-slot=item-actions] button:last-child');
    await remove.trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.action === "deleteSkill")).toBe(false);
    (document.querySelector("[data-slot=alert-dialog-action]") as HTMLButtonElement).click();
    await flushPromises();
    expect(calls.find((call) => call.action === "deleteSkill")).toMatchObject({
      path: "/home/me/.pi/agent/skills/docx/SKILL.md",
    });

    await wrapper.get("[data-skill-new]").trigger("click");
    // Typing a name must not nag about the description the user has not
    // reached yet; the form only speaks once a field is left behind empty.
    await dom("[data-skill-name]").setValue("PDF Tools");
    expect(inDocument(".skill-sheet-error")).toBe(false);
    expect((dom("[data-skill-save]").element as HTMLButtonElement).disabled).toBe(true);
    // Leaving a field for a button keeps the form quiet: a message would grow
    // the centred dialog and pull that button from under the pointer. Leaving
    // it for another field is what makes an empty one speak.
    await dom("[data-skill-description]").trigger("blur", { relatedTarget: dom("[data-slot=dialog-close]").element });
    expect(inDocument(".skill-sheet-error")).toBe(false);
    await dom("[data-skill-description]").trigger("blur", { relatedTarget: dom("[data-skill-body]").element });
    expect(dom(".skill-sheet-error").text()).toContain("Description is required");
    // A readable name is accepted and stored as its slug.
    await dom("[data-skill-description]").setValue("A new skill");
    await dom("form[data-skill-form]").trigger("submit");
    await flushPromises();
    expect(calls.find((call) => call.action === "createSkill")).toMatchObject({
      scope: "user",
      name: "pdf-tools",
      description: "A new skill",
      disableModelInvocation: false,
    });
    expect(inDocument("form[data-skill-form]")).toBe(false);

    await wrapper.get('[data-skill="docx"] [data-slot=item-actions] .skill-action').trigger("click");
    await flushPromises();
    expect(calls.some((call) => call.action === "getSkill")).toBe(true);
    expect((dom("[data-skill-name]").element as HTMLInputElement).value).toBe("docx");
    // The open sheet traps focus for as long as it stays mounted.
    wrapper.unmount();
  });

  it("shows, filters, and refreshes extensions detected by Pi", async () => {
    const extensions: RuntimeExtension[] = [
      {
        path: "/project/.pi/extensions/reviewer/index.ts",
        resolvedPath: "/project/.pi/extensions/reviewer/index.ts",
        source: "local",
        scope: "project",
        tools: [{ name: "review", description: "Review changed files" }, { name: "summarize" }],
        commands: [{ name: "review", description: "Start a review" }],
      },
      {
        path: "/home/me/.pi/agent/extensions/status.ts",
        resolvedPath: "/home/me/.pi/agent/extensions/status.ts",
        source: "local",
        scope: "user",
        tools: [],
        commands: [{ name: "status" }],
      },
      {
        path: "/app/pi-builtin/node_modules/@injaneity/pi-computer-use/extensions/computer-use.ts",
        resolvedPath: "/app/pi-builtin/node_modules/@injaneity/pi-computer-use/extensions/computer-use.ts",
        source: "cli",
        scope: "temporary",
        bundled: true,
        tools: [{ name: "observe_ui" }],
        commands: [{ name: "computer-use" }],
      },
      {
        path: "<inline:file-changes>",
        resolvedPath: "<inline:file-changes>",
        source: "sdk",
        scope: "temporary",
        tools: [],
        commands: [],
      },
    ];
    vi.mocked(desktop.invoke).mockImplementation(async (route) => (route === "agent.control" ? extensions : settings));

    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "extensions";
    const wrapper = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    await flushPromises();

    // Inline extensions show their bare name and their own description copy,
    // never the generic no-description fallback.
    expect(wrapper.get('[data-extension="file-changes"] h3').text()).toBe("file-changes");
    expect(wrapper.get('[data-extension="file-changes"]').text()).toContain("PiX machinery");
    expect(wrapper.get('[data-extension="file-changes"]').text()).not.toContain("Adds custom behavior");

    expect(wrapper.get('[data-extension="reviewer"]').text()).toContain("2 tools");
    expect(wrapper.get('[data-extension="reviewer"]').text()).toContain("Review changed files");
    expect(wrapper.find(".extension-inspector").exists()).toBe(false);
    expect(wrapper.find(".extension-grid details").exists()).toBe(false);
    expect(wrapper.get('[data-extension="status"]').text()).toContain("1 commands");
    expect(wrapper.find(".extension-stats").exists()).toBe(false);
    expect(wrapper.get('[data-extension-scope="temporary"]').text()).toContain("Built-in");
    expect(wrapper.get('[data-extension="@injaneity/pi-computer-use"] [data-slot=badge]').text()).toBe("Built-in");
    expect(wrapper.get('[data-extension="@injaneity/pi-computer-use"]').text()).toContain(
      "Built into PiX. Loaded as a pi extension.",
    );
    expect(wrapper.get('[data-extension="reviewer"]').text()).not.toContain("Built into PiX");
    expect(wrapper.find('[data-extension-scope="bundled"]').exists()).toBe(false);
    await wrapper.get('[data-extension-scope="temporary"]').trigger("click");
    expect(wrapper.findAll("[data-extension]")).toHaveLength(2);
    expect(wrapper.get('[data-extension="@injaneity/pi-computer-use"] .extension-identity').text()).toContain("cli");
    await wrapper.get('[data-extension-scope="all"]').trigger("click");
    const reviewerDetails = wrapper.get('[data-extension="reviewer"] .extension-details');
    await reviewerDetails.trigger("click");
    await flushPromises();
    expect(wrapper.classes()).toContain("has-details-panel");
    expect(wrapper.get(".extension-inspector").text()).toContain("/review");
    expect(wrapper.get(".extension-inspector").text()).toContain(extensions[0]!.resolvedPath);
    expect(wrapper.find(".extension-grid .extension-detail-body").exists()).toBe(false);
    expect(reviewerDetails.attributes("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(wrapper.get(".settings-inspector-close").element);
    await wrapper.get(".extension-inspector").trigger("keydown", { key: "Escape" });
    expect(wrapper.find(".extension-inspector").exists()).toBe(false);
    expect(document.activeElement).toBe(reviewerDetails.element);
    await reviewerDetails.trigger("click");
    await wrapper.get('[data-extension="@injaneity/pi-computer-use"] .extension-details').trigger("click");
    expect(wrapper.get("#extension-details-title").text()).toBe("@injaneity/pi-computer-use");
    expect(wrapper.get(".extension-inspector").text()).toContain("observe_ui");
    expect(wrapper.get(".extension-inspector").text()).not.toContain("/review");
    await wrapper.get(".settings-inspector-close").trigger("click");
    expect(wrapper.find(".extension-inspector").exists()).toBe(false);
    expect(wrapper.classes()).not.toContain("has-details-panel");
    await wrapper.get('[data-extension-scope="user"]').trigger("click");
    expect(wrapper.find('[data-extension="reviewer"]').exists()).toBe(false);
    expect(wrapper.get('[data-extension-scope="user"]').attributes("aria-checked")).toBe("true");
    await wrapper.get('[data-extension-scope="all"]').trigger("click");
    await wrapper.get("[data-extension-search]").setValue("changed files");
    expect(wrapper.find('[data-extension="reviewer"]').exists()).toBe(true);
    expect(wrapper.find('[data-extension="status"]').exists()).toBe(false);
    await wrapper.get("[data-extension-search]").setValue("does-not-exist");
    expect(wrapper.get(".extension-empty").text()).toContain("No matching extensions");
    await wrapper.get(".extension-empty button").trigger("click");
    expect(wrapper.findAll("[data-extension]")).toHaveLength(4);
    await wrapper.get("[data-extension-search]").setValue("status");
    expect(wrapper.find('[data-extension="reviewer"]').exists()).toBe(false);

    await wrapper.get('[data-extension="status"] .extension-details').trigger("click");
    await wrapper.get('.extension-card button[aria-label="Refresh extensions"]').trigger("click");
    await flushPromises();
    expect(vi.mocked(desktop.invoke)).toHaveBeenCalledWith("agent.control", { action: "getExtensions", reload: true });

    vi.mocked(desktop.invoke).mockRejectedValueOnce(new Error("Connection lost"));
    await wrapper.get('.extension-card button[aria-label="Refresh extensions"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("Connection lost");
    expect(wrapper.find('[data-extension="status"]').exists()).toBe(true);

    vi.mocked(desktop.invoke).mockResolvedValueOnce([]);
    await wrapper.get('.extension-card button[aria-label="Refresh extensions"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.get(".extension-empty").text()).toContain("No extensions detected");
    expect(wrapper.find(".extension-inspector").exists()).toBe(false);
    wrapper.unmount();
  });

  it("installs and removes recommended extensions, reflecting the installed state", async () => {
    const extensions: RuntimeExtension[] = [];
    const webAccess = (): RuntimeExtension => ({
      path: "/home/me/.pix/agent/npm/node_modules/pi-web-access/index.ts",
      resolvedPath: "/home/me/.pix/agent/npm/node_modules/pi-web-access/index.ts",
      source: "npm:pi-web-access",
      scope: "user",
      tools: [{ name: "web_search", description: "Search the web" }],
      commands: [],
    });
    vi.mocked(desktop.invoke).mockImplementation(async (route) => (route === "agent.control" ? extensions : settings));

    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(settings);
    layout.hydrate();
    layout.settingsCategory = "extensions";
    const wrapper = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
    await flushPromises();

    const card = () => wrapper.get('[data-recommended="pi-web-access"]');
    // The package name stays untranslated; only the blurb is localized.
    expect(card().get("h3").text()).toBe("pi-web-access");
    expect(card().text()).toContain("npm:pi-web-access");
    expect(card().text()).toContain("Install");

    // A failed install reports on the card and keeps the install button.
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "agent.control" && (payload as { action?: string }).action === "installExtension")
        throw new Error("npm registry unreachable");
      return route === "agent.control" ? extensions : settings;
    });
    await card().get("button").trigger("click");
    await flushPromises();
    expect(card().text()).toContain("npm registry unreachable");
    expect(card().text()).toContain("Install");

    // A successful install refreshes the list and swaps the card to Remove.
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      const action = (payload as { action?: string }).action;
      if (route === "agent.control" && action === "installExtension") {
        extensions.push(webAccess());
        return { ok: true };
      }
      if (route === "agent.control" && action === "removeExtension") {
        extensions.length = 0;
        return { ok: true };
      }
      return route === "agent.control" ? extensions : settings;
    });
    await card().get("button").trigger("click");
    await flushPromises();
    expect(vi.mocked(desktop.invoke)).toHaveBeenCalledWith("agent.control", {
      action: "installExtension",
      source: "npm:pi-web-access",
    });
    expect(vi.mocked(desktop.invoke)).toHaveBeenCalledWith("agent.control", { action: "getExtensions", reload: true });
    expect(card().text()).toContain("Remove");

    await card().get("button").trigger("click");
    await flushPromises();
    expect(vi.mocked(desktop.invoke)).not.toHaveBeenCalledWith(
      "agent.control",
      expect.objectContaining({ action: "removeExtension" }),
    );
    (document.querySelector("[data-slot=alert-dialog-action]") as HTMLButtonElement).click();
    await flushPromises();
    expect(vi.mocked(desktop.invoke)).toHaveBeenCalledWith("agent.control", {
      action: "removeExtension",
      source: "npm:pi-web-access",
    });
    expect(card().text()).toContain("Install");
    expect(card().text()).not.toContain("Remove");
    wrapper.unmount();
  });

  it("supports global settings search, visual theme swatches, tool chips, and save status indicator", async () => {
    const stored: SettingsBundle = structuredClone(settings);
    vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
      if (route === "settings.update") {
        const { scope, patch } = payload as UpdatePayload;
        const target = scope === "app" ? stored.app : scope === "project" ? stored.piProject : stored.piGlobal;
        Object.assign(target, patch);
      }
      return route === "agent.control" ? [] : structuredClone(stored);
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    useSettingsStore().applySettings(stored);
    layout.hydrate();
    layout.settingsCategory = "general";
    const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
    await flushPromises();

    // Grouped nav preserves all categories inside nav groups.
    expect(wrapper.findAll(".settings-nav-group")).toHaveLength(4);

    // Search finds settings across categories and jumps to the target row.
    const search = wrapper.get(".settings-nav-search input");
    await search.setValue("httpProxy");
    const items = wrapper.findAll(".settings-search-item");
    expect(items.length).toBeGreaterThan(0);
    await items[0]!.trigger("click");
    await flushPromises();
    expect(layout.settingsCategory).toBe("shell");
    expect(wrapper.get('[data-setting-path="httpProxy"]').classes()).toContain("is-highlighted");

    await search.setValue("retry.baseDelayMs");
    await wrapper.get(".settings-search-item").trigger("click");
    await flushPromises();
    const retry = wrapper.get('[data-setting-path="retry.baseDelayMs"]');
    expect(retry.classes()).toContain("is-highlighted");
    expect(retry.element.closest('[data-agent-panel="connection"]')?.hasAttribute("hidden")).toBe(false);

    // Visual theme swatch uses the concise Chinese label and updates the same theme ID directly.
    layout.settingsCategory = "appearance";
    const locale = i18n.global.locale.value;
    try {
      i18n.global.locale.value = "zh-CN";
      await flushPromises();
      const tealOption = wrapper.get('[data-theme-option="teal"]');
      expect(tealOption.get(".theme-swatch-name").text()).toBe("青色");
      expect(wrapper.text()).not.toContain("经典青色");
      await tealOption.trigger("click");
      await flushPromises();
      expect(stored.app.theme).toBe("teal");
    } finally {
      i18n.global.locale.value = locale;
    }

    // Interactive tool chips toggle built-in tools and persist defaultTools.
    layout.settingsCategory = "tools";
    await flushPromises();
    await wrapper.get('[data-slot="toggle-group-item"]:last-child').trigger("click");
    await flushPromises();
    expect(stored.piProject.defaultTools).toContain("+codemode");
    expect(wrapper.find(".settings-save-pill.is-saved").exists()).toBe(true);
    wrapper.unmount();
  });
});
