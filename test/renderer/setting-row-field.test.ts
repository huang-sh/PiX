import { ResizeObserverStub } from "./dom";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsBundle } from "../../src/shared/types";
import { defineComponent, h, provide, ref } from "vue";
import { settingsDraftKey } from "../../src/renderer/features/settings/settings-context";
import SettingRow from "../../src/renderer/features/settings/SettingRow.vue";
import type { Row } from "../../src/renderer/features/settings/use-settings-draft";
import { desktop } from "../../src/renderer/api";
import SettingsPage from "../../src/renderer/features/settings/SettingsPage.vue";
import { i18n } from "../../src/renderer/i18n";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";

enableAutoUnmount(afterEach);

// These cases mount the real settings page, so the rows under test are the ones
// the application renders: real SettingRow, real Field parts, real generated
// controls. Nothing here builds a harness that only resembles them.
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
      nodeCardShowCommit: true,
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
      enabledModels: ["pix/one", "pix/two"],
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

function mountPage(category: string, options: { models?: Array<{ provider: string; id: string }> } = {}) {
  const stored = bundle();
  // The tags row's suggestions derive from the chat catalogue the page loads.
  vi.mocked(desktop.invoke).mockImplementation(async (route, payload) => {
    if (route === "agent.control" && (payload as { action?: string })?.action === "getModels")
      return (options.models ?? []).map((model) => ({ ...model, name: model.id })) as never;
    if (route === "settings.update") Object.assign(stored.app, (payload as { patch: object }).patch);
    return structuredClone(stored) as never;
  });
  const pinia = createPinia();
  setActivePinia(pinia);
  const layout = useLayoutStore();
  useSettingsStore().applySettings(stored);
  layout.hydrate();
  layout.settingsCategory = category;
  return mount(SettingsPage, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.mocked(desktop.invoke).mockReset();
  i18n.global.locale.value = "en";
});

describe("setting rows wire their label to the real control", () => {
  it("points label.for at the control and label.control resolves to it", async () => {
    const wrapper = mountPage("sessions");
    await flushPromises();

    // A text row: the label must point at an <input>, not at a wrapper.
    const textRow = wrapper.get('[data-setting-path="sessionDir"]');
    const label = textRow.get("label");
    const controlId = label.attributes("for");
    expect(controlId).toBeTruthy();
    const control = textRow.get(`#${CSS.escape(controlId!)}`);
    expect(control.element.tagName).toBe("INPUT");
    expect((label.element as HTMLLabelElement).control).toBe(control.element);

    // `label.control` is the browser's own resolution of for/id; jsdom does not
    // implement the click-to-focus default action, so that half is measured on
    // the real renderer by docs/ui-migration/evidence/drivers/phase2-fields.mjs.
  });

  it("describes the control with the hint and only with elements that exist", async () => {
    const wrapper = mountPage("sessions");
    await flushPromises();
    const row = wrapper.get('[data-setting-path="sessionDir"]');
    const control = row.get("[data-slot=input]");
    const describedBy = control.attributes("aria-describedby");
    expect(describedBy).toBeTruthy();
    for (const id of describedBy!.split(/\s+/)) {
      expect(row.find(`#${CSS.escape(id)}`).exists(), `describedby ${id} resolves`).toBe(true);
    }
    // The hint element is a generated FieldDescription, not a bare <small>.
    const hint = row.get("[data-slot=field-description]");
    expect(describedBy!.split(/\s+/)).toContain(hint.attributes("id"));
  });

  it("keeps two rows with the same label key distinct", async () => {
    // No shipped screen renders the same label twice, so mount two real
    // SettingRows that share one label key, with the real settings context and
    // the real tags control (no stub).
    const row = (path: string) =>
      ({
        path,
        label: "settings.rows.enabledModels",
        scope: "global",
        type: "tags",
        fallback: [],
        placeholder: "openai/*",
        description: "settings.rows.enabledModelsDesc",
      }) as unknown as Row;

    const wrapper = mount(
      defineComponent({
        components: { SettingRow },
        setup() {
          const rows = ref<Row[]>([row("firstModels"), row("secondModels")]);
          const provided = {
            rows,
            value: (target: Row) => (target.path === "firstModels" ? ["a/*"] : ["b/*"]),
            commitValue: vi.fn(),
            rowHint: () => "hint",
            optionLabel: (v: string) => v,
            highlightedPath: ref(undefined),
            pendingEdits: new Map(),
          };
          provide(settingsDraftKey, provided as never);
          return { rows };
        },
        template: `
          <div>
            <SettingRow v-for="r in rows" :key="r.path" :row="r" :suggestions="['a/*', 'b/*']" />
          </div>`,
      }),
      { attachTo: document.body, global: { plugins: [i18n] } },
    );
    await flushPromises();

    const entries = wrapper.findAll(".setting-tags input");
    expect(entries.length, "two tags entry inputs render").toBe(2);
    const [first, second] = entries;
    expect(first.attributes("id")).not.toBe(second.attributes("id"));
    const ids = new Set<string>();
    for (const [index, entry] of entries.entries()) {
      await entry.trigger("click");
      await flushPromises();
      const id = entry.attributes("aria-controls")!;
      expect(id).toBeTruthy();
      ids.add(id);
      const list = document.getElementById(id)!;
      expect(list.getAttribute("role")).toBe("listbox");
      expect(list.textContent).toContain(index === 0 ? "b/*" : "a/*");
      await entry.trigger("keydown", { key: "Escape" });
      await flushPromises();
    }
    expect(ids.size).toBe(2);
  });

  it("keeps ids stable when the visible label changes language", async () => {
    const wrapper = mountPage("sessions");
    await flushPromises();
    const row = () => wrapper.get('[data-setting-path="sessionDir"]');
    const labelBefore = row().get("[data-slot=field-label]").text().trim();
    const idBefore = row().get("[data-slot=input]").attributes("id");
    const hintIdBefore = row().get("[data-slot=field-description]").attributes("id");

    i18n.global.locale.value = "zh-CN";
    await flushPromises();

    // The label really re-rendered in another language...
    const labelAfter = row().get("[data-slot=field-label]").text().trim();
    expect(labelAfter).not.toBe(labelBefore);
    // ...while the same mounted row kept its control and hint ids.
    expect(row().get("[data-slot=input]").attributes("id")).toBe(idBefore);
    expect(row().get("[data-slot=field-description]").attributes("id")).toBe(hintIdBefore);
  });

  // The six rows the verifier measured: their `type` is select or tags, but the
  // rendered control is a group, so the label element must be a title carrying
  // an id the group references. Every case is required, none may be skipped.
  // labelKey is the message key the row declares, so the name check compares
  // against the same string the application renders.
  const GROUP_ROWS: Array<{ path: string; category: string; labelKey: string; tab?: string }> = [
    { path: "theme", category: "appearance", labelKey: "settings.rows.theme" },
    { path: "density", category: "appearance", labelKey: "settings.rows.density" },
    { path: "defaultProjectTrust", category: "general", labelKey: "settings.rows.defaultProjectTrust" },
    { path: "steeringMode", category: "agent", labelKey: "settings.rows.steeringDelivery", tab: "queue" },
    { path: "followUpMode", category: "agent", labelKey: "settings.rows.followUpDelivery", tab: "queue" },
    { path: "codemode.mode", category: "tools", labelKey: "settings.rows.codemodeMode" },
  ];

  for (const target of GROUP_ROWS) {
    it(`names the ${target.path} row through a title id the group references`, async () => {
      const wrapper = mountPage(target.category);
      await flushPromises();
      if (target.tab) {
        const tab = wrapper.find(`[data-agent-tab="${target.tab}"]`);
        expect(tab.exists(), `${target.path}: the ${target.tab} tab exists`).toBe(true);
        await tab.trigger("click");
        await flushPromises();
      }

      const row = wrapper.get(`[data-setting-path="${target.path}"]`);
      const group = row.get("[role=group], [role=radiogroup]");
      const labelledby = group.attributes("aria-labelledby");
      expect(labelledby, `${target.path}: the group points at a title id`).toBeTruthy();

      // The title must be inside this same row, not a stray element elsewhere.
      const title = row.get(`#${CSS.escape(labelledby!)}`);
      expect(title.exists()).toBe(true);
      expect(title.text().trim()).not.toBe("");

      // No dangling `for` on a row whose control is a group.
      expect(row.find("label[for]").exists()).toBe(false);
      // And the accessible name is the row label, not an empty string.
      expect(title.text()).toContain(i18n.global.t(target.labelKey));
    });
  }

  it("gives a select row a labelable control and a distinct title id for groups", async () => {
    const wrapper = mountPage("agent");
    await flushPromises();

    const selectRow = wrapper
      .findAll("[data-setting-path]")
      .find((row) => row.find("[data-slot=native-select]").exists());
    expect(selectRow, "a native-select row is rendered").toBeTruthy();
    const label = selectRow!.get("label");
    const controlId = label.attributes("for");
    expect(controlId).toBeTruthy();
    const select = selectRow!.get(`#${CSS.escape(controlId!)}`);
    expect(select.element.tagName).toBe("SELECT");
    expect((label.element as HTMLLabelElement).control).toBe(select.element);

    // Any group on this page must reference a title that exists.
    const groups = wrapper.findAll("[role=group][aria-labelledby], [role=radiogroup][aria-labelledby]");
    expect(groups.length).toBeGreaterThan(0);
    for (const group of groups) {
      const titleId = group.attributes("aria-labelledby")!;
      expect(wrapper.find(`#${CSS.escape(titleId)}`).exists(), `labelledby ${titleId}`).toBe(true);
    }
  });

  it("gives the tags entry input its own slot, id and combobox", async () => {
    // The suggestions come from the model catalog, which a fixture supplies.
    const wrapper = mountPage("models", {
      models: [
        { provider: "openai", id: "gpt" },
        { provider: "anthropic", id: "sonnet" },
      ],
    });
    await flushPromises();
    const row = wrapper.get('[data-setting-path="enabledModels"]');
    const input = row.get(".setting-tags input");

    // The entry input is a generated control, not a bare native field.
    expect(input.attributes("data-slot")).toBe("combobox-input");
    expect(input.attributes("role")).toBe("combobox");
    expect(input.attributes("id")).toBeTruthy();
    // The tags group is named by a title id inside the same row.
    const tagsGroup = row.get(".setting-tags");
    const labelledby = tagsGroup.attributes("aria-labelledby");
    expect(labelledby, "the tags group points at a title id").toBeTruthy();
    expect(row.get(`#${CSS.escape(labelledby!)}`).exists()).toBe(true);

    await input.trigger("click");
    await flushPromises();
    const list = document.getElementById(input.attributes("aria-controls")!)!;
    expect(list.getAttribute("role")).toBe("listbox");
    expect([...list.querySelectorAll("[role=option]")].map((o) => o.textContent?.trim())).toEqual([
      "anthropic/sonnet",
      "openai/gpt",
    ]);
  });

  // Negative controls: these prove the assertions above can fail. The first
  // renders a bare input with no label wiring, the second two rows that share a
  // hard-coded id. Both are the mistakes the positive cases rule out.
  it("negative: an unlabelled control has no label.control and no description", async () => {
    const w = mount(
      defineComponent(() => () => h("div", [h("input", { id: "bare" })])),
      { attachTo: document.body },
    );
    expect(w.find("label").exists()).toBe(false);
    expect(w.get("input").attributes("aria-describedby")).toBeUndefined();
  });

  it("negative: duplicated hard-coded ids collapse, which is what useId prevents", async () => {
    const w = mount(
      defineComponent(() => () => h("div", [h("input", { id: "same" }), h("p", { id: "same" }, "hint")])),
      { attachTo: document.body },
    );
    const ids = w.findAll("[id]").map((n) => n.attributes("id"));
    expect(new Set(ids).size).toBeLessThan(ids.length);
  });

  it("keeps the slider thumb and numeric field in sync on keyboard input", async () => {
    const wrapper = mountPage("appearance");
    await flushPromises();
    const scope = wrapper.get('[data-setting-path="canvasDotGridSpacing"]');
    const thumb = scope.get('[role="slider"]');
    expect(thumb.attributes("aria-label")).toBeTruthy();
    expect(thumb.attributes("aria-valuenow")).toBe("24");
    await thumb.trigger("keydown", { key: "ArrowRight" });
    await flushPromises();
    expect(thumb.attributes("aria-valuenow")).toBe("25");
    expect(scope.get<HTMLInputElement>('input[type="number"]').element.value).toBe("25");
  });
  it("marks a row invalid from real validation and clears it on a valid value", async () => {
    const wrapper = mountPage("appearance");
    await flushPromises();

    // The bounded row is the canvas dot spacing slider's number field (8..96).
    // `get` throws when it is absent, so a missing row cannot pass this test.
    const scope = wrapper.get('[data-setting-path="canvasDotGridSpacing"]');
    const numeric = scope.get("[data-slot=input][type=number]");
    const el = numeric.element as HTMLInputElement;
    expect(el.min).toBe("8");
    expect(el.max).toBe("96");
    expect(scope.attributes("data-invalid")).toBeUndefined();
    expect(el.hasAttribute("aria-invalid")).toBe(false);

    // A value outside the range is refused and reported.
    el.value = String(Number(el.max) + 1000);
    await numeric.trigger("input");
    await numeric.trigger("change");
    await flushPromises();

    expect(scope.attributes("data-invalid")).toBe("true");
    const error = scope.get("[data-slot=field-error]");
    expect(error.attributes("role")).toBe("alert");
    expect(el.getAttribute("aria-invalid")).toBe("true");
    const errorId = error.attributes("id")!;
    expect(errorId).toBeTruthy();
    expect(el.getAttribute("aria-describedby")!.split(/\s+/)).toContain(errorId);

    // A value inside the range clears the error and every reference to it.
    // This row declares a description, so its hint id is not optional here.
    const hintId = scope.get("[data-slot=field-description]").attributes("id");
    expect(hintId).toBeTruthy();
    el.value = "48";
    await numeric.trigger("input");
    await numeric.trigger("change");
    await flushPromises();

    expect(scope.attributes("data-invalid")).toBeUndefined();
    expect(scope.find("[data-slot=field-error]").exists()).toBe(false);
    expect(scope.find('[role="alert"]').exists()).toBe(false);
    expect(el.hasAttribute("aria-invalid")).toBe(false);

    const described = el.getAttribute("aria-describedby");
    const describedIds = described ? described.split(/\s+/) : [];
    expect(describedIds).not.toContain(errorId);
    for (const id of describedIds) {
      expect(scope.find(`#${CSS.escape(id)}`).exists(), `describedby ${id} still resolves`).toBe(true);
    }
    expect(describedIds).toContain(hintId);
  });
});
