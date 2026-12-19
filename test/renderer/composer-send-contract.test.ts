import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../src/renderer/i18n";
import PromptComposer from "../../src/renderer/components/PromptComposer.vue";

enableAutoUnmount(afterEach);

// The composer's send/stop control is shared by the main chat and the Pixie
// panel, and both hosts plus the GUI tests reach it through
// `[data-action=composer-submit]`. These cases pin that contract and the
// interaction around it. Pixel sizes per host are measured on the real renderer
// by docs/ui-migration/evidence/drivers/phase1-composer-contract.mjs, because
// jsdom does not resolve the stylesheet.
const model = { provider: "openai", id: "gpt-5.6", name: "GPT", reasoning: true, input: ["text"] };

function mountComposer(props: Record<string, unknown> = {}) {
  return mount(PromptComposer, {
    attachTo: document.body,
    global: { plugins: [i18n] },
    props: {
      runnable: true,
      model,
      thinkingLevel: "off",
      models: [model],
      onModel: vi.fn(),
      onThinking: vi.fn(),
      onSubmit: vi.fn().mockResolvedValue(true),
      ...props,
    },
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = "en";
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("composer send control contract", () => {
  it("exposes the stable hook and reports send intent while idle", () => {
    const w = mountComposer();
    const send = w.get("[data-action=composer-submit]");
    expect(send.attributes("data-intent")).toBe("send");
    expect(send.attributes("type")).toBe("button");
  });

  it("reports stop intent while running with an empty draft", async () => {
    const w = mountComposer({ running: true, onStop: vi.fn(), onQueue: vi.fn().mockResolvedValue(true) });
    await flushPromises();
    expect(w.get("[data-action=composer-submit]").attributes("data-intent")).toBe("stop");
  });

  it("is disabled until the draft has content", async () => {
    const w = mountComposer();
    expect(w.get("[data-action=composer-submit]").attributes("disabled")).toBeDefined();
    await w.get("textarea").setValue("hello");
    expect(w.get("[data-action=composer-submit]").attributes("disabled")).toBeUndefined();
  });

  it("submits the typed text on click", async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    const w = mountComposer({ onSubmit });
    await w.get("textarea").setValue("run this");
    await w.get("[data-action=composer-submit]").trigger("click");
    await flushPromises();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0]).toBe("run this");
  });

  it("submits the typed text on Enter", async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    const w = mountComposer({ onSubmit });
    const editor = w.get("textarea");
    await editor.setValue("enter submits");
    await editor.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0]).toBe("enter submits");
  });

  it("does not submit from Space in a single-line draft", async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    const w = mountComposer({ onSubmit });
    const editor = w.get("textarea");
    await editor.setValue("space stays text");
    await editor.trigger("keydown", { key: " " });
    await flushPromises();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("aborts instead of submitting when the control is in stop intent", async () => {
    const onStop = vi.fn();
    const onSubmit = vi.fn().mockResolvedValue(true);
    const w = mountComposer({ running: true, onStop, onSubmit });
    await flushPromises();
    await w.get("[data-action=composer-submit]").trigger("click");
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
