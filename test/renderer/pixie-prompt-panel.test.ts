import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import SettingsPage from "../../src/renderer/features/settings/SettingsPage.vue";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import { applyDiff } from "../../src/renderer/lib/settings-diff";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import type { SettingsBundle } from "../../src/shared/types";
import { composePixieSystemPrompt, PIXIE_DOCS, pixiePromptDefaults } from "../../src/shared/pixie-prompt";

// The generated switch is a button with role=switch: set it by desired state.
async function setSwitch(el: DOMWrapper<Element>, desired: boolean) {
  if ((el.attributes("aria-checked") === "true") !== desired) await el.trigger("click");
  await flushPromises();
}

enableAutoUnmount(afterEach);
afterEach(() => vi.restoreAllMocks());

const settle = () => new Promise((resolve) => setTimeout(resolve, 360));

async function openPixieSettings(stored: SettingsBundle) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (route, raw) => {
    const input = raw as Record<string, any>;
    if (route === "settings.update" && input.scope === "app") {
      applyDiff(stored.app as Record<string, unknown>, input.patch);
      // Mirror the main process's pixie normalization: only non-blank string
      // sections survive, and an emptied prompt object is removed.
      const pixie = stored.app.pixie as Record<string, any> | undefined;
      if (pixie?.prompt) {
        for (const key of ["identity", "rules", "docs", "full"])
          if (typeof pixie.prompt[key] !== "string" || !pixie.prompt[key].trim()) delete pixie.prompt[key];
        if (!Object.keys(pixie.prompt).length) delete pixie.prompt;
      }
      return structuredClone(stored);
    }
    if (route === "pixie.reload") return [];
    if (route === "pixie.previewPrompt")
      return {
        text: composePixieSystemPrompt(input, PIXIE_DOCS, stored.app.pixie?.skills?.enabled === true),
      };
    return [];
  });
  const layout = useLayoutStore();
  useSettingsStore().applySettings(structuredClone(stored));
  layout.settingsCategory = "pixie";
  const wrapper = mount(SettingsPage, { global: { plugins: [pinia, i18n] } });
  await flushPromises();
  return { wrapper, invoke, layout };
}

it("saves the customized prompt for new sessions without reloading the active session", async () => {
  i18n.global.locale.value = "en";
  const stored = {
    app: {
      language: "en",
      theme: "light",
      density: "comfortable",
      personas: [{ name: "reviewer", text: "Review carefully." }],
    },
    piGlobal: {},
    piProject: {},
    effective: {},
    paths: {},
  } as unknown as SettingsBundle;
  const { wrapper, invoke } = await openPixieSettings(stored);

  // The persona picker seeds the identity draft without saving anything.
  await wrapper.get("[data-pixie-prompt-persona]").setValue("reviewer");
  expect(wrapper.get("[data-pixie-prompt-identity]").element.value).toBe("Review carefully.");
  await wrapper.get("[data-pixie-prompt-identity]").setValue("My Pixie.");
  await wrapper.get("form.prompt-editor").trigger("submit");
  await flushPromises();
  await wrapper.get('[data-pixie-edit="rules"]').trigger("click");
  await wrapper.get("[data-pixie-prompt-rules]").setValue("Always cite files.");
  await wrapper.get("form.prompt-editor").trigger("submit");
  await flushPromises();

  expect(stored.app.pixie).toEqual({ prompt: { identity: "My Pixie.", rules: "Always cite files." } });
  expect(invoke).not.toHaveBeenCalledWith("pixie.reload");
  // The preview composes from the live draft and renders main-side.
  await wrapper.get('[data-pixie-edit="docs"]').trigger("click");
  await wrapper.get("[data-pixie-prompt-docs]").setValue("Notes.");
  await settle();
  expect(invoke).toHaveBeenCalledWith("pixie.previewPrompt", {
    identity: "My Pixie.",
    rules: "Always cite files.",
    docs: "Notes.",
    full: undefined,
  });
  expect(wrapper.get("[data-pixie-prompt-preview]").text()).toContain("Notes.");
});

it("uses disabled built-ins for display, unchanged edits, saves, and the resulting new prompt", async () => {
  i18n.global.locale.value = "en";
  const stored = {
    app: { language: "en", theme: "light", density: "comfortable", pixie: { skills: { enabled: false } } },
    piGlobal: {},
    piProject: {},
    effective: {},
    paths: {},
  } as unknown as SettingsBundle;
  const { wrapper, invoke } = await openPixieSettings(stored);
  const defaults = pixiePromptDefaults(false);

  expect(wrapper.get('[data-pixie-prompt-block="identity"] pre').text()).toBe(defaults.identity);
  expect(wrapper.get('[data-pixie-prompt-block="rules"] pre').text()).toBe(defaults.rules);
  expect(defaults.identity).not.toContain("Use applicable skills");
  expect(defaults.rules).not.toContain("poteto-mode");

  for (const name of ["identity", "rules"] as const) {
    await wrapper.get(`[data-pixie-edit="${name}"]`).trigger("click");
    expect(wrapper.get(`[data-pixie-prompt-${name}]`).element.value).toBe(defaults[name]);
    await wrapper.get("form.prompt-editor").trigger("submit");
    await flushPromises();
  }

  expect(stored.app.pixie?.prompt).toBeUndefined();
  expect(invoke).not.toHaveBeenCalledWith("pixie.reload");
  const actual = composePixieSystemPrompt(stored.app.pixie?.prompt, PIXIE_DOCS, false);
  expect(actual).not.toContain("Use applicable skills");
  expect(actual).not.toContain("poteto-mode");
});

it("tracks the current policy when a built-in edit is open and saves enabled defaults as defaults", async () => {
  i18n.global.locale.value = "en";
  const stored = {
    app: { language: "en", theme: "light", density: "comfortable" },
    piGlobal: {},
    piProject: {},
    effective: {},
    paths: {},
  } as unknown as SettingsBundle;
  const { wrapper } = await openPixieSettings(stored);
  const toggle = wrapper.get<HTMLInputElement>('[data-setting-path="pixie.skills.enabled"] [role=switch]');

  await setSwitch(toggle, true);
  await flushPromises();
  const enabled = pixiePromptDefaults(true);
  expect(wrapper.get('[data-pixie-prompt-block="identity"] pre').text()).toBe(enabled.identity);
  expect(wrapper.get('[data-pixie-prompt-block="rules"] pre').text()).toBe(enabled.rules);

  await wrapper.get('[data-pixie-edit="identity"]').trigger("click");
  expect(wrapper.get("[data-pixie-prompt-identity]").element.value).toBe(enabled.identity);
  await setSwitch(toggle, false);
  await flushPromises();
  expect(wrapper.get("[data-pixie-prompt-identity]").element.value).toBe(pixiePromptDefaults(false).identity);
  await wrapper.get("form.prompt-editor").trigger("submit");
  await flushPromises();
  expect(stored.app.pixie?.prompt).toBeUndefined();

  await setSwitch(toggle, true);
  await flushPromises();
  await wrapper.get('[data-pixie-edit="rules"]').trigger("click");
  expect(wrapper.get("[data-pixie-prompt-rules]").element.value).toBe(enabled.rules);
  await wrapper.get("form.prompt-editor").trigger("submit");
  await flushPromises();
  expect(stored.app.pixie?.prompt).toBeUndefined();
  expect(composePixieSystemPrompt(stored.app.pixie?.prompt, PIXIE_DOCS, true)).toContain("poteto-mode");
});

it("preserves custom identity and rules across policy changes and resets to the active defaults", async () => {
  i18n.global.locale.value = "en";
  const stored = {
    app: {
      language: "en",
      theme: "light",
      density: "comfortable",
      pixie: { skills: { enabled: false }, prompt: { identity: "Custom identity.", rules: "Custom rules." } },
    },
    piGlobal: {},
    piProject: {},
    effective: {},
    paths: {},
  } as unknown as SettingsBundle;
  const { wrapper } = await openPixieSettings(stored);
  const toggle = wrapper.get<HTMLInputElement>('[data-setting-path="pixie.skills.enabled"] [role=switch]');

  await setSwitch(toggle, true);
  await flushPromises();
  expect(wrapper.get('[data-pixie-prompt-block="identity"] pre').text()).toBe("Custom identity.");
  expect(wrapper.get('[data-pixie-prompt-block="rules"] pre').text()).toBe("Custom rules.");

  await wrapper.get('[data-pixie-reset="identity"]').trigger("click");
  await flushPromises();
  expect(stored.app.pixie?.prompt).toEqual({ rules: "Custom rules." });
  expect(wrapper.get('[data-pixie-prompt-block="identity"] pre').text()).toBe(pixiePromptDefaults(true).identity);

  await setSwitch(toggle, false);
  await flushPromises();
  expect(wrapper.get('[data-pixie-prompt-block="identity"] pre').text()).toBe(pixiePromptDefaults(false).identity);
  expect(wrapper.get('[data-pixie-prompt-block="rules"] pre').text()).toBe("Custom rules.");
  await wrapper.get('[data-pixie-reset="rules"]').trigger("click");
  await flushPromises();
  expect(stored.app.pixie?.prompt).toBeUndefined();
  expect(wrapper.get('[data-pixie-prompt-block="rules"] pre').text()).toBe(pixiePromptDefaults(false).rules);
});

it("keeps unsaved prompt edits when an unrelated settings row saves", async () => {
  i18n.global.locale.value = "en";
  const stored = {
    app: {
      language: "en",
      theme: "light",
      density: "comfortable",
      pixie: { prompt: { identity: "Saved." }, sprite: true },
    },
    piGlobal: {},
    piProject: {},
    effective: {},
    paths: {},
  } as unknown as SettingsBundle;
  const { wrapper } = await openPixieSettings(stored);
  await wrapper.get('[data-pixie-edit="identity"]').trigger("click");
  const identity = wrapper.get("[data-pixie-prompt-identity]");
  expect(identity.element.value).toBe("Saved.");

  await identity.setValue("Unsaved edit.");
  await setSwitch(wrapper.get('[data-setting-path="pixie.sprite"] [role=switch]'), false);
  await flushPromises();

  // The sprite row saved; the prompt draft keeps the unsaved edit, and the
  // saved prompt itself was untouched by the row's patch.
  expect(stored.app.pixie).toEqual({ prompt: { identity: "Saved." }, sprite: false });
  expect(wrapper.get("[data-pixie-prompt-identity]").element.value).toBe("Unsaved edit.");
});

it("adopts a prompt changed by another writer", async () => {
  i18n.global.locale.value = "en";
  const stored = {
    app: { language: "en", theme: "light", density: "comfortable" },
    piGlobal: {},
    piProject: {},
    effective: {},
    paths: {},
  } as unknown as SettingsBundle;
  const { wrapper, layout } = await openPixieSettings(stored);
  expect(wrapper.find("textarea").exists()).toBe(false);
  expect(wrapper.get('[data-pixie-prompt-block="identity"] pre').text()).toContain("You are Pixie");

  stored.app.pixie = { prompt: { full: "External full prompt." } };
  useSettingsStore().applySettings(structuredClone(stored));
  await flushPromises();

  // Full mode takes over: the checkbox reflects it and the sections are gone.
  expect(wrapper.get("[data-pixie-prompt-full-mode]").attributes("aria-checked") === "true").toBe(true);
  expect(wrapper.find("[data-pixie-prompt-identity]").exists()).toBe(false);
  expect(wrapper.get('[data-pixie-prompt-block="full"] pre').text()).toBe("External full prompt.");
});

it("full replacement saves only the verbatim text and resets everything together", async () => {
  i18n.global.locale.value = "en";
  const stored = {
    app: {
      language: "en",
      theme: "light",
      density: "comfortable",
      pixie: { prompt: { identity: "Old identity.", rules: "Old rules." } },
    },
    piGlobal: {},
    piProject: {},
    effective: {},
    paths: {},
  } as unknown as SettingsBundle;
  const { wrapper } = await openPixieSettings(stored);
  expect(wrapper.get('[data-pixie-prompt-block="identity"] pre').text()).toBe("Old identity.");

  await setSwitch(wrapper.get("[data-pixie-prompt-full-mode]"), true);
  expect(wrapper.find("[data-pixie-prompt-full]").exists()).toBe(true);
  await wrapper.get("[data-pixie-prompt-full]").setValue("Verbatim prompt.");
  await wrapper.get("form.prompt-editor").trigger("submit");
  await flushPromises();
  // The section keys were explicitly removed, not left stale by the merge.
  expect(stored.app.pixie).toEqual({ prompt: { full: "Verbatim prompt." } });

  await wrapper.get('[data-action="pixie-prompt-reset"]').trigger("click");
  await flushPromises();
  expect(stored.app.pixie).toEqual({});
  expect(wrapper.get("[data-pixie-prompt-full-mode]").attributes("aria-checked") === "true").toBe(false);
});

it("edits one section at a time and cancels without changing saved settings", async () => {
  const stored = {
    app: { language: "en", pixie: { prompt: { rules: "Saved rules." } } },
    piGlobal: {},
    piProject: {},
    effective: {},
    paths: {},
  } as unknown as SettingsBundle;
  const { wrapper } = await openPixieSettings(stored);
  expect(wrapper.find("textarea").exists()).toBe(false);
  await wrapper.get('[data-pixie-edit="rules"]').trigger("click");
  await wrapper.get("[data-pixie-prompt-rules]").setValue("Unsaved rules.");
  expect(wrapper.findAll("textarea")).toHaveLength(1);
  await wrapper.get('[data-action="pixie-prompt-cancel"]').trigger("click");
  expect(wrapper.get('[data-pixie-prompt-block="rules"] pre').text()).toBe("Saved rules.");
  expect(stored.app.pixie?.prompt?.rules).toBe("Saved rules.");
  await setSwitch(wrapper.get("[data-pixie-prompt-full-mode]"), true);
  await wrapper.get('[data-action="pixie-prompt-cancel"]').trigger("click");
  expect(wrapper.find('[data-pixie-prompt-block="identity"]').exists()).toBe(true);
});
