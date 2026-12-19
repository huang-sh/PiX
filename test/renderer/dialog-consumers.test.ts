import { ResizeObserverStub } from "./dom";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../../src/renderer/api";
import ExtensionDialogHost from "../../src/renderer/components/ExtensionDialogHost.vue";
import PersonasPanel from "../../src/renderer/features/settings/PersonasPanel.vue";
import { i18n } from "../../src/renderer/i18n";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import type { DesktopEvent, ExtensionDialog } from "../../src/shared/types";

function accessibleName(el: Element) {
  const labelledby = el.getAttribute("aria-labelledby");
  if (labelledby) return document.getElementById(labelledby)?.textContent?.trim() ?? null;
  return el.getAttribute("aria-label");
}

function describedBy(el: Element) {
  const ids = el.getAttribute("aria-describedby");
  if (!ids) return null;
  return ids
    .split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
    .join(" ")
    .trim();
}

function dialog() {
  const el = document.querySelector('[role="dialog"], [role="alertdialog"]');
  expect(el, "a modal is open").not.toBeNull();
  return el as HTMLElement;
}

function escape(target: Element) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
}

const text = (el: Element | null) => el?.textContent?.trim() ?? "";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.mocked(desktop.invoke).mockReset();
  i18n.global.locale.value = "en";
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ExtensionDialogHost modal", () => {
  async function mountHost() {
    let emit!: (event: DesktopEvent) => void;
    const request: ExtensionDialog = {
      id: "ext-1",
      kind: "input",
      title: "Enter verification code",
      source: "example-extension",
    };
    const reply = vi.fn(async (_route: string, _payload: unknown) => true);
    const spy = vi.spyOn(window.pix!, "invoke").mockImplementation(async (route: string, payload: unknown) => {
      if (route === "ui.pending") return [request] as never;
      reply(route, payload);
      return true as never;
    });
    const events = vi.spyOn(window.pix!, "onEvent").mockImplementation((listener) => {
      emit = listener;
      return () => {};
    });
    const wrapper = mount(ExtensionDialogHost, { attachTo: document.body, global: { plugins: [createPinia(), i18n] } });
    await flushPromises();
    emit({ type: "host.connection", payload: { connected: true } });
    await flushPromises();
    return { wrapper, reply, stop: () => (spy.mockRestore(), events.mockRestore(), wrapper.unmount()) };
  }

  it("names and describes the surface from the request", async () => {
    const host = await mountHost();
    try {
      const el = dialog();
      expect(accessibleName(el)).toBe("Enter verification code");
      expect(describedBy(el)).toBe("example-extension");
    } finally {
      host.stop();
    }
  });

  it("answers the extension with a cancel on Escape", async () => {
    const host = await mountHost();
    try {
      escape(dialog());
      await flushPromises();
      expect(host.reply).toHaveBeenCalledTimes(1);
      const [route, payload] = host.reply.mock.calls[0] as unknown as [string, { id: string; value?: unknown }];
      expect(route).toBe("ui.respond");
      expect(payload.id).toBe("ext-1");
      expect(payload.value).toBeUndefined();
    } finally {
      host.stop();
    }
  });

  it("closes on an outside press because this caller allows it", async () => {
    const host = await mountHost();
    try {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true, cancelable: true }));
      await flushPromises();
      expect(document.querySelector("[data-extension-dialog]")).toBeNull();
      expect(host.reply).toHaveBeenCalledTimes(1);
      const [, payload] = host.reply.mock.calls[0] as unknown as [string, { id: string; value?: unknown }];
      expect(payload.id).toBe("ext-1");
      expect(payload.value).toBeUndefined();
    } finally {
      host.stop();
    }
  });

  it("cancels from its own cancel control exactly once", async () => {
    const host = await mountHost();
    try {
      const cancel = [...document.querySelectorAll("button")].find((button) => text(button) === "Cancel");
      expect(cancel).toBeTruthy();
      cancel!.click();
      await flushPromises();
      expect(host.reply).toHaveBeenCalledTimes(1);
    } finally {
      host.stop();
    }
  });
});

describe("form modal", () => {
  function mountPanel() {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().hydrate();
    useSettingsStore().settings = { app: { personas: [] } } as never;
    return mount(PersonasPanel, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
  }

  it("is the form element, so the footer button submits it", async () => {
    const wrapper = mountPanel();
    const update = vi.spyOn(useSettingsStore(), "update").mockResolvedValue(undefined as never);
    try {
      await wrapper.get("[data-persona-new]").trigger("click");
      await flushPromises();
      const form = document.querySelector("form[data-persona-form]") as HTMLFormElement;
      expect(form, "the modal content is the form").not.toBeNull();
      expect(dialog()).toBe(form);
      expect(accessibleName(form)).toBe(i18n.global.t("settings.personaNew"));
      expect(form.getAttribute("aria-describedby")).toBeNull();
      const input = form.querySelector("input") as HTMLInputElement;
      input.value = "Reviewer";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const area = form.querySelector("textarea") as HTMLTextAreaElement;
      area.value = "Review code";
      area.dispatchEvent(new Event("input", { bubbles: true }));
      form.requestSubmit();
      await flushPromises();
      expect(update).toHaveBeenCalledWith(
        "app",
        expect.objectContaining({ personas: [{ name: "Reviewer", text: "Review code" }] }),
      );
    } finally {
      wrapper.unmount();
    }
  });

  it("keeps the draft when the press lands outside it", async () => {
    const wrapper = mountPanel();
    try {
      await wrapper.get("[data-persona-new]").trigger("click");
      await flushPromises();
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true, cancelable: true }));
      await flushPromises();
      expect(
        document.querySelector("form[data-persona-form]"),
        "a draft dialog ignores outside presses",
      ).not.toBeNull();
    } finally {
      wrapper.unmount();
    }
  });

  it("closes from its own close control without submitting the form", async () => {
    const wrapper = mountPanel();
    const update = vi.spyOn(useSettingsStore(), "update").mockResolvedValue(undefined as never);
    try {
      await wrapper.get("[data-persona-new]").trigger("click");
      await flushPromises();
      const input = document.querySelector("form[data-persona-form] input") as HTMLInputElement;
      input.value = "Half typed";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const close = document.querySelector("[data-slot=dialog-close]") as HTMLButtonElement;
      expect(close, "the dialog exposes a close control").not.toBeNull();
      expect(close.getAttribute("type")).toBe("button");
      close.click();
      await flushPromises();
      expect(update, "closing never submits the draft").not.toHaveBeenCalled();
      expect(document.querySelector("form[data-persona-form]")).toBeNull();
    } finally {
      wrapper.unmount();
    }
  });

  it("stays open while the save is pending and refuses a second submit", async () => {
    const wrapper = mountPanel();
    let finish!: () => void;
    const update = vi
      .spyOn(useSettingsStore(), "update")
      .mockReturnValue(new Promise<void>((resolve) => (finish = resolve)) as never);
    try {
      await wrapper.get("[data-persona-new]").trigger("click");
      await flushPromises();
      const form = document.querySelector("form[data-persona-form]") as HTMLFormElement;
      for (const [selector, value] of [
        ["input", "Reviewer"],
        ["textarea", "Review code"],
      ] as const) {
        const field = form.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
        field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
      form.requestSubmit();
      await flushPromises();
      expect(update).toHaveBeenCalledTimes(1);

      escape(dialog());
      await flushPromises();
      expect(document.querySelector("form[data-persona-form]"), "busy keeps the dialog open").not.toBeNull();

      form.requestSubmit();
      await flushPromises();
      expect(update).toHaveBeenCalledTimes(1);
      finish();
      await flushPromises();
    } finally {
      wrapper.unmount();
    }
  });
});

describe("destructive action", () => {
  function mountPanel() {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().hydrate();
    useSettingsStore().settings = {
      app: {
        personas: [
          { name: "keep", text: "A" },
          { name: "drop", text: "B" },
        ],
      },
    } as never;
    return mount(PersonasPanel, { attachTo: document.body, global: { plugins: [pinia, i18n] } });
  }

  const action = () => document.querySelector("[data-slot=alert-dialog-action]") as HTMLButtonElement | null;
  const cancel = () => document.querySelector("[data-slot=alert-dialog-cancel]") as HTMLButtonElement | null;

  it("never deletes on the first activation and deletes once after confirming", async () => {
    const wrapper = mountPanel();
    const update = vi.spyOn(useSettingsStore(), "update").mockResolvedValue(undefined as never);
    try {
      await wrapper.get('[data-persona-delete="drop"]').trigger("click");
      await flushPromises();
      expect(update, "the row control only opens the confirmation").not.toHaveBeenCalled();

      const surface = dialog();
      expect(surface.getAttribute("role")).toBe("alertdialog");
      expect(accessibleName(surface)).toBe(i18n.global.t("settings.deletePersona"));
      expect(describedBy(surface)).toBe(i18n.global.t("settings.confirmDeleteNamed", { name: "drop" }));

      action()!.click();
      await flushPromises();
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith("app", {
        personas: [{ name: "keep", text: "A" }],
      });
    } finally {
      wrapper.unmount();
    }
  });

  it("leaves the list untouched when the confirmation is cancelled or escaped", async () => {
    const wrapper = mountPanel();
    const update = vi.spyOn(useSettingsStore(), "update").mockResolvedValue(undefined as never);
    try {
      await wrapper.get('[data-persona-delete="drop"]').trigger("click");
      await flushPromises();
      cancel()!.click();
      await flushPromises();
      expect(update).not.toHaveBeenCalled();
      expect(document.querySelector("[data-slot=alert-dialog-content]")).toBeNull();

      await wrapper.get('[data-persona-delete="drop"]').trigger("click");
      await flushPromises();
      escape(dialog());
      await flushPromises();
      expect(update).not.toHaveBeenCalled();
      expect(useSettingsStore().settings!.app.personas).toHaveLength(2);
    } finally {
      wrapper.unmount();
    }
  });
});
