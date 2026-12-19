import { flushPromises, mount } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import SearchField from "../../src/renderer/components/SearchField.vue";
import { i18n } from "../../src/renderer/i18n";

function mountField(modelValue = "alpha") {
  return mount(SearchField, {
    attachTo: document.body,
    props: { modelValue, "aria-label": "Search" },
    attrs: { "data-probe": "" },
    global: { plugins: [i18n] },
  });
}

it("puts attributes on its input and clears from its own button", async () => {
  const wrapper = mountField();
  const input = wrapper.get("input");
  expect(input.attributes("data-probe")).toBe("");
  expect(input.attributes("aria-label")).toBe("Search");
  await wrapper.get("[data-action=search-clear]").trigger("click");
  expect(wrapper.emitted("update:modelValue")).toEqual([[""]]);
  expect(document.activeElement).toBe(input.element);
  // Nothing to clear once the model is empty, so the button goes away.
  await wrapper.setProps({ modelValue: "" });
  expect(wrapper.find("[data-action=search-clear]").exists()).toBe(false);
  wrapper.unmount();
});

it("keeps Escape to itself only while there is something to clear", async () => {
  const wrapper = mountField();
  const onDocument = vi.fn();
  document.addEventListener("keydown", onDocument);
  try {
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("update:modelValue")).toEqual([[""]]);
    expect(onDocument).not.toHaveBeenCalled();
    // With an empty field the page still gets Escape: it closes settings.
    await wrapper.setProps({ modelValue: "" });
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("update:modelValue")).toHaveLength(1);
    expect(onDocument).toHaveBeenCalledTimes(1);
  } finally {
    document.removeEventListener("keydown", onDocument);
    wrapper.unmount();
    await flushPromises();
  }
});
