import { DOMWrapper, enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { afterEach, expect, it } from "vitest";
import CommandPalette from "../../src/renderer/features/commands/CommandPalette.vue";
import { i18n } from "../../src/renderer/i18n";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSessionStore } from "../../src/renderer/stores/session";

enableAutoUnmount(afterEach);
it("filters before limiting results, runs a selected command once and resets on close", async () => {
  const wrapper = mount(CommandPalette, { attachTo: document.body, global: { plugins: [createPinia(), i18n] } });
  const layout = useLayoutStore();
  useSessionStore().commands = Array.from({ length: 21 }, (_, i) => ({
    name: "extension-" + i,
    description: "Choice " + i,
    source: "extension" as const,
  }));
  layout.commandOpen = true;
  await flushPromises();
  const page = new DOMWrapper(document.body);
  expect(page.findAll("[data-slot=command-item]")).toHaveLength(18);
  const search = page.get("[data-slot=command-input]");
  await search.setValue("no-hit");
  expect(page.get("[data-slot=command-empty]").text()).toBe(i18n.global.t("palette.empty"));
  await search.setValue("choice 20");
  await flushPromises();
  expect(page.findAll("[data-slot=command-item]")).toHaveLength(1);
  await page.get("[data-slot=command-item]").trigger("click");
  await flushPromises();
  expect(wrapper.emitted("run")).toEqual([["extension-20"]]);
  expect(layout.commandOpen).toBe(false);
  expect(layout.commandQuery).toBe("");
});
