import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContextMenuRadioGroup, ContextMenuRoot } from "reka-ui";
import ActivityBar from "../../src/renderer/features/workbench/ActivityBar.vue";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { usePixieStore } from "../../src/renderer/stores/pixie";
import { revealWorkbenchKey } from "../../src/renderer/lib/workbench-navigation";
import { i18n } from "../../src/renderer/i18n";
import { desktop } from "../../src/renderer/api";
import { validateRouteInput } from "../../src/shared/contracts";

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});
afterEach(() => {
  document.body.innerHTML = "";
});

it("selects mutually exclusive Pixie and Canvas modes even on repeated clicks", async () => {
  const layout = useLayoutStore();
  layout.hydrated = true;
  const pixie = usePixieStore();
  vi.spyOn(pixie, "ensure").mockResolvedValue();
  const wrapper = mount(ActivityBar, { global: { plugins: [i18n] } });
  try {
    const canvas = wrapper.get('[data-action="activity-canvas"]');
    const chat = wrapper.get('[data-action="activity-pixie"]');
    expect(canvas.attributes("aria-pressed")).toBe("true");
    expect(chat.attributes("aria-pressed")).toBe("false");

    await chat.trigger("click");
    await chat.trigger("click");
    expect(layout.mode).toBe("pixie");
    expect(chat.attributes("aria-pressed")).toBe("true");
    expect(canvas.attributes("aria-pressed")).toBe("false");

    await canvas.trigger("click");
    await canvas.trigger("click");
    expect(layout.mode).toBe("canvas");
    expect(canvas.attributes("aria-pressed")).toBe("true");
    expect(chat.attributes("aria-pressed")).toBe("false");
  } finally {
    wrapper.unmount();
  }
});

it("respects cancelled Settings exits before selecting a workbench mode", async () => {
  const layout = useLayoutStore();
  layout.hydrated = true;
  layout.screen = "settings";
  const pixie = usePixieStore();
  vi.spyOn(pixie, "ensure").mockResolvedValue();
  const reveal = vi.fn(async () => false);
  const wrapper = mount(ActivityBar, {
    global: {
      plugins: [i18n],
      provide: { [revealWorkbenchKey as symbol]: reveal },
    },
  });
  try {
    const chat = wrapper.get('[data-action="activity-pixie"]');
    await chat.trigger("click");
    await flushPromises();
    expect(reveal).toHaveBeenCalledOnce();
    expect(layout.mode).toBe("canvas");
    expect(chat.attributes("aria-pressed")).toBe("false");

    reveal.mockImplementation(async () => {
      layout.screen = "workbench";
      return true;
    });
    await chat.trigger("click");
    await flushPromises();
    expect(layout.mode).toBe("pixie");
    expect(chat.attributes("aria-pressed")).toBe("true");
  } finally {
    wrapper.unmount();
  }
});

it("toggles settings through the guarded close path, respecting cancelled exits", async () => {
  const layout = useLayoutStore();
  layout.hydrated = true;
  const reveal = vi.fn(async () => false);
  const wrapper = mount(ActivityBar, {
    global: {
      plugins: [i18n],
      provide: { [revealWorkbenchKey as symbol]: reveal },
    },
  });
  try {
    const settings = wrapper.get('[data-action="activity-settings"]');
    await settings.trigger("click");
    expect(layout.screen).toBe("settings");
    await settings.trigger("click");
    expect(reveal).toHaveBeenCalledOnce();
    expect(layout.screen).toBe("settings");
    reveal.mockImplementation(async () => {
      layout.screen = "workbench";
      return true;
    });
    await settings.trigger("click");
    await flushPromises();
    expect(layout.screen).toBe("workbench");
    expect(settings.attributes("aria-pressed")).toBe("false");
  } finally {
    wrapper.unmount();
  }
});

it("offers pinned and auto-hide activity bars and persists the choice through layout validation", async () => {
  const layout = useLayoutStore();
  layout.hydrated = true;
  const wrapper = mount(ActivityBar, { attachTo: document.body, global: { plugins: [i18n] } });
  try {
    expect(wrapper.get(".activity-bar-shell").classes()).not.toContain("auto-hide");
    await wrapper.get(".activity-bar-shell").trigger("contextmenu", { button: 2, clientX: 20, clientY: 30 });
    await flushPromises();
    expect(document.querySelectorAll('[data-activity-menu] [role="menuitemradio"]')).toHaveLength(2);
    wrapper.findComponent(ContextMenuRadioGroup).vm.$emit("update:modelValue", "auto-hide");
    await flushPromises();
    expect(wrapper.get(".activity-bar-shell").classes()).toContain("auto-hide");
    expect(wrapper.get(".activity-bar-shell").classes()).toContain("menu-open");
    const payload = vi
      .mocked(desktop.invoke)
      .mock.calls.filter(([route]) => route === "layout.save")
      .at(-1)![1];
    expect(validateRouteInput("layout.save", payload)).toEqual(payload);
    expect(layout.layout.activityBarPinned).toBe(false);
    wrapper.findComponent(ContextMenuRoot).vm.$emit("update:open", false);
    await flushPromises();
    expect(wrapper.get(".activity-bar-shell").classes()).not.toContain("menu-open");
    await layout.setActivityBarPinned(true);
    await flushPromises();
    expect(wrapper.get(".activity-bar-shell").classes()).not.toContain("auto-hide");
  } finally {
    wrapper.unmount();
  }
});
