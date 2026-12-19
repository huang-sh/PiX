import { ResizeObserverStub } from "./dom";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { computed } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeSkill, SettingsBundle } from "../../src/shared/types";
import { desktop } from "../../src/renderer/api";
import CustomModelForm from "../../src/renderer/features/settings/CustomModelForm.vue";
import SettingRow from "../../src/renderer/features/settings/SettingRow.vue";
import SettingsPage from "../../src/renderer/features/settings/SettingsPage.vue";
import { settingsDraftKey } from "../../src/renderer/features/settings/settings-context";
import type { Row } from "../../src/renderer/features/settings/use-settings-draft";
import { i18n } from "../../src/renderer/i18n";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";

enableAutoUnmount(afterEach);

// These cases mount the real settings page, so the switch, the segmented row and
// the skills panel under test are the ones the application renders.
function bundle(): SettingsBundle {
  return {
    app: {
      language: "system",
      theme: "system",
      density: "comfortable",
      confirmDestructiveActions: true,
      browserHome: "",
      openLastSessionOnStartup: false,
      enterToSend: true,
      openLinksInApp: true,
      closeToTray: true,
      preventSleepDuringTasks: true,
      keepScreenOnDuringTasks: false,
      canvasDotGrid: true,
      canvasDotGridSpacing: 24,
      canvasDotGridDotSize: 4,
      nodeCardFields: ["context"],
      personas: [],
      keyboardShortcuts: {},
      experimentalHistory: false,
    },
    piGlobal: {
      defaultModel: "faux/org/summary",
      defaultThinkingLevel: "off",
      defaultTools: ["read"],
      enabledModels: [],
      outputStyle: "",
      autoCompaction: true,
      autoRetry: true,
      steeringMode: "all",
      followUpMode: "all",
      retry: { maxRetries: 3, baseDelayMs: 500 },
    },
    effective: {},
    piProject: {},
    project: {},
  } as unknown as SettingsBundle;
}

const SKILLS: RuntimeSkill[] = [
  {
    name: "alpha-guide",
    description: "First skill",
    path: "/home/me/.pix/agent/skills/alpha-guide/SKILL.md",
    source: "local",
    scope: "user",
    disableModelInvocation: false,
    outputStyle: false,
    editable: true,
  },
  {
    name: "beta-guide",
    description: "Second skill",
    path: "/home/me/.pix/agent/skills/beta-guide/SKILL.md",
    source: "local",
    scope: "user",
    disableModelInvocation: false,
    outputStyle: false,
    editable: true,
  },
  {
    name: "shipped-guide",
    description: "Built in, read only",
    path: "/opt/pix/skills/shipped-guide/SKILL.md",
    source: "builtin",
    scope: "builtin",
    disableModelInvocation: false,
    outputStyle: false,
    editable: false,
  },
];

function mountPage(category: string, options: { skills?: RuntimeSkill[] } = {}) {
  const stored = bundle();
  const updates: Array<{ scope: string; patch: Record<string, unknown> }> = [];
  vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
    const input = payload as { action?: string };
    if (route === "settings.update") {
      const write = payload as { scope: string; patch: Record<string, unknown> };
      updates.push(write);
      // The real host persists the patch, so apply it to the fixture as well.
      const target = write.scope === "app" ? stored.app : stored.piGlobal;
      Object.assign(target as Record<string, unknown>, write.patch);
      return structuredClone(stored) as never;
    }
    if (route === "agent.control" && input?.action === "getSkills") return (options.skills ?? []) as never;
    if (route === "agent.control" && input?.action === "getSkill")
      return {
        path: "/opt/pix/skills/shipped-guide/SKILL.md",
        name: "shipped-guide",
        description: "Built in, read only",
        body: "# Shipped",
        disableModelInvocation: false,
      } as never;
    return structuredClone(stored) as never;
  });
  const pinia = createPinia();
  setActivePinia(pinia);
  const layout = useLayoutStore();
  useSettingsStore().applySettings(stored);
  layout.hydrate();
  layout.settingsCategory = category;
  const wrapper = mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
  return { wrapper, updates };
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.mocked(desktop.invoke).mockReset();
  i18n.global.locale.value = "en";
});

describe("check rows wire their label to the switch", () => {
  it("points label.for at the generated switch and label.control resolves to it", async () => {
    const { wrapper } = mountPage("general");
    await flushPromises();

    const row = wrapper.get('[data-setting-path="enterToSend"]');
    const label = row.get("label");
    const controlId = label.attributes("for");
    expect(controlId, "the check row names a control").toBeTruthy();

    const control = row.get(`#${CSS.escape(controlId!)}`);
    expect(control.attributes("data-slot")).toBe("switch");
    expect(control.element.tagName).toBe("BUTTON");
    expect(control.attributes("role")).toBe("switch");

    // The browser's own for/id resolution, which is what makes a label click
    // toggle the control in a real window.
    expect((label.element as HTMLLabelElement).control).toBe(control.element);
  });

  it("commits exactly one update when the switch is clicked", async () => {
    const { wrapper, updates } = mountPage("general");
    await flushPromises();

    const row = wrapper.get('[data-setting-path="enterToSend"]');
    const control = row.get("[role=switch]");
    expect(control.attributes("aria-checked")).toBe("true");

    await control.trigger("click");
    await flushPromises();

    expect(row.get("[role=switch]").attributes("aria-checked")).toBe("false");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.patch).toMatchObject({ enterToSend: false });
  });

  // A disabled switch is covered twice elsewhere and is not duplicated here:
  // component behaviour in toggle-families.test.ts ("does not toggle while
  // disabled"), and the read-only skill editor in the real renderer by
  // docs/ui-migration/evidence/drivers/phase3-toggles.mjs.
});

describe("segmented row", () => {
  it("keeps every option labelled, selected or not", async () => {
    const { wrapper } = mountPage("appearance");
    await flushPromises();

    const segments = wrapper.get("[data-variant=segmented]");
    const options = segments.findAll("[role=radio]");
    expect(options).toHaveLength(2);

    // The old component rendered each label next to its button; the generated
    // item must not hide the unselected ones behind a check-only indicator.
    for (const option of options) expect(option.text().length).toBeGreaterThan(0);
    expect(new Set(options.map((o) => o.text())).size).toBe(2);
    expect(options.map((o) => o.attributes("data-segment"))).toEqual(["comfortable", "compact"]);
    // The readable label belongs to its own option, so the selected one is not
    // the only text in the row.
    expect(options[1]!.text().toLowerCase()).toBe(options[1]!.attributes("data-segment"));

    const selected = options.filter((o) => o.attributes("aria-checked") === "true");
    expect(selected).toHaveLength(1);
  });
});

describe("custom model form switches", () => {
  // The switches sit inside a real <form> (the dialog is the form), so the three
  // names are what a submission carries.
  async function mountForm(model?: Record<string, unknown>) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const wrapper = mount(CustomModelForm, {
      attachTo: document.body,
      props: model ? { model: model as never } : {},
      global: { plugins: [pinia, i18n] },
    });
    await flushPromises();
    return wrapper;
  }

  it("submits the three option checkboxes under their names", async () => {
    const wrapper = await mountForm();
    // The dialog portals its content into the document, which is also where a
    // submission would look for the fields.
    const form = document.querySelector("form") as HTMLFormElement | null;
    expect(form, "the dialog renders a form").not.toBeNull();
    const click = async (selector: string) => {
      const target = document.querySelector(selector) as HTMLElement | null;
      expect(target, `${selector} is rendered`).not.toBeNull();
      target!.click();
      await flushPromises();
    };

    for (const name of ["keyless", "reasoning", "imageInput"]) {
      const field = form!.elements.namedItem(name);
      expect(field, `${name} is part of the form`).toBeTruthy();
      expect((field as HTMLInputElement).type).toBe("checkbox");
    }

    expect(new FormData(form!).has("reasoning")).toBe(false);

    await click("[data-custom-reasoning]");
    expect((form!.elements.namedItem("reasoning") as HTMLInputElement).checked).toBe(true);
    expect(new FormData(form!).get("reasoning")).toBe("on");

    await click("[data-custom-image-input]");
    expect(new FormData(form!).get("imageInput")).toBe("on");

    // The keyless switch changes what the form carries: no API key field.
    expect(form!.elements.namedItem("apiKey")).toBeTruthy();
    await click("[data-custom-keyless]");
    expect((form!.elements.namedItem("keyless") as HTMLInputElement).checked).toBe(true);
    expect(form!.elements.namedItem("apiKey")).toBeNull();
    wrapper.unmount();
  });

  it("drops the options from the submission while the form is busy", async () => {
    const wrapper = await mountForm({
      provider: "local",
      modelId: "org/model",
      name: "Model",
      baseUrl: "http://127.0.0.1:1",
      api: "openai-completions",
      apiKey: "",
      contextWindow: 128000,
      maxTokens: 16384,
      reasoning: true,
      imageInput: false,
    });
    const form = document.querySelector("form") as HTMLFormElement;
    const click = async (selector: string) => {
      (document.querySelector(selector) as HTMLElement).click();
      await flushPromises();
    };

    expect(new FormData(form).get("reasoning")).toBe("on");

    // A save that does not settle keeps the dialog busy, and the fieldset around
    // the switches is disabled by that state.
    let settle: (() => void) | undefined;
    vi.mocked(desktop.invoke).mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = () => resolve(structuredClone(bundle()) as never);
        }) as never,
    );
    await click("[data-custom-model-form] button[type=submit]");

    const fieldset = document.querySelector("fieldset") as HTMLFieldSetElement;
    expect(fieldset.disabled).toBe(true);
    // A disabled fieldset is not submitted, so the option values are not sent,
    // and the switch inside it cannot be activated.
    expect(new FormData(form).has("reasoning")).toBe(false);
    await click("[data-custom-reasoning]");
    expect((document.querySelector("[data-custom-reasoning]") as HTMLElement).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(new FormData(form).has("reasoning")).toBe(false);

    settle?.();
    await flushPromises();
    expect((document.querySelector("fieldset") as HTMLFieldSetElement).disabled).toBe(false);
    wrapper.unmount();
  });
});

describe("segmented row commit boundary", () => {
  const row: Row = {
    path: "density",
    label: "settings.rows.density",
    scope: "app",
    group: "interface",
    type: "select",
    control: "segmented",
    options: ["comfortable", "compact"],
  };

  function mountRow(current: string) {
    const commitValue = vi.fn();
    const context = {
      rows: computed(() => [row]),
      value: () => current,
      commitValue,
      rowHint: () => "",
      optionLabel: (option: string) => option.charAt(0).toUpperCase() + option.slice(1),
      highlightedPath: computed(() => undefined),
      pendingEdits: new Map<string, () => void>(),
    };
    const wrapper = mount(SettingRow, {
      attachTo: document.body,
      props: { row },
      global: { plugins: [i18n], provide: { [settingsDraftKey as unknown as string]: context } },
    });
    return { wrapper, commitValue };
  }

  it("commits once for a real change and not at all for the accepted value", async () => {
    const { wrapper, commitValue } = mountRow("comfortable");
    await flushPromises();
    const items = wrapper.findAll("[role=radio]");
    expect(items).toHaveLength(2);
    expect(items.map((item) => item.text())).toEqual(["Comfortable", "Compact"]);

    // Activating the option the row already holds is not a change.
    await items[0]!.trigger("click");
    await flushPromises();
    expect(commitValue).toHaveBeenCalledTimes(0);
    expect(items[0]!.attributes("aria-checked")).toBe("true");

    await items[1]!.trigger("click");
    await flushPromises();
    expect(commitValue).toHaveBeenCalledTimes(1);
    expect(commitValue).toHaveBeenCalledWith(row, "compact");
    wrapper.unmount();
  });
});

describe("skills empty state action", () => {
  it("clears the query and brings the rows back", async () => {
    const { wrapper } = mountPage("skills", { skills: SKILLS });
    await flushPromises();

    // Before: two editable rows and the built-in one, no empty panel.
    expect(wrapper.findAll("[data-skill]").length).toBe(3);
    expect(wrapper.find("[data-slot=empty-title]").exists()).toBe(false);

    // A query that matches nothing shows the panel with its description and action.
    const search = wrapper.get("[data-skill-search]");
    await search.setValue("zzz-no-such-skill");
    await flushPromises();

    expect(wrapper.findAll("[data-skill]").length).toBe(0);
    const empty = wrapper.get("[data-slot=empty]");
    expect(empty.get("[data-slot=empty-title]").text()).toBe(i18n.global.t("settings.noMatchingSkills"));
    expect(empty.get("[data-slot=empty-description]").text()).toBe(i18n.global.t("settings.skillNoMatchHint"));
    const action = empty.get("[data-slot=empty-content] button");

    // After: the action clears the query and the rows come back.
    await action.trigger("click");
    await flushPromises();
    expect((search.element as HTMLInputElement).value).toBe("");
    expect(wrapper.find("[data-slot=empty-title]").exists()).toBe(false);
    expect(wrapper.findAll("[data-skill]").length).toBe(3);
  });
});
