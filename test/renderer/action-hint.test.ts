import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { h } from "vue";
import ActionHint from "../../src/renderer/components/ActionHint.vue";
import { Button } from "../../src/renderer/components/ui/button";
import { ResizeObserverStub } from "./dom";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
});
afterEach(() => {
  vi.unstubAllGlobals();
});
enableAutoUnmount(afterEach);

it("names an icon button and shows a dismissible hint on keyboard focus", async () => {
  const wrapper = mount(ActionHint, {
    attachTo: document.body,
    props: { label: "Close preview" },
    slots: { default: () => h(Button) },
  });
  const button = wrapper.get("button");
  expect(button.attributes("aria-label")).toBe("Close preview");
  expect(button.attributes("title")).toBeUndefined();
  button.element.focus();
  await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Close preview"));
  await button.trigger("keydown", { key: "Escape" });
  await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')).toBeNull());
  expect(document.activeElement).toBe(button.element);
});

it("keeps the button name when the hint describes a shortcut", () => {
  const wrapper = mount(ActionHint, {
    props: { description: "Cmd+Enter" },
    slots: { default: () => h(Button, { "aria-label": "Send" }) },
  });
  expect(wrapper.get("button").attributes()).toMatchObject({ "aria-label": "Send", "aria-description": "Cmd+Enter" });
});
