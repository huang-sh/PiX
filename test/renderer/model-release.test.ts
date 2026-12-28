import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dom, ResizeObserverStub } from "./dom";
import PromptComposer from "../../src/renderer/components/PromptComposer.vue";
import { byReleaseDate, modelReleaseDate } from "../../src/renderer/components/model-release";
import { i18n } from "../../src/renderer/i18n";
import type { ComposerDraft } from "../../src/renderer/lib/composer-submission";
import type { RuntimeModel } from "../../src/shared/types";

const openai = (id: string): RuntimeModel => ({
  provider: "openai",
  id,
  reasoning: true,
  thinkingLevels: ["off", "low", "high"],
  input: ["text", "image"],
});
const azure = (id: string): RuntimeModel => ({ ...openai(id), provider: "azure" });
const ids = (models: RuntimeModel[]) => models.map(({ id }) => id);
const trigger = 'button[data-composer-menu-trigger="model"]';
const search = 'input[type="search"]';

const catalogOrder = [
  "chat-latest",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4o",
  "gpt-4o-2024-08-06",
  "gpt-4o-2024-11-20",
  "gpt-5.1",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.3-astra",
  "o3",
].map(openai);
const releaseOrder = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-5.1",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4o-2024-11-20",
  "gpt-4o-2024-08-06",
  "gpt-4o",
  "chat-latest",
  "o3",
];

const disposers: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  i18n.global.locale.value = "en";
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dispose of disposers.splice(0)) dispose();
  await flushPromises();
  document.body.innerHTML = "";
});

async function act(selector: string, key?: string) {
  const element = document.querySelector(selector);
  if (!(element instanceof HTMLElement)) throw new Error(`Required element missing: ${selector}`);
  await new DOMWrapper(element).trigger(key ? "keydown" : "click", key ? { key } : undefined);
  await flushPromises();
}
const values = (attribute: string) =>
  [...document.querySelectorAll(`[${attribute}]`)].map((element) => element.getAttribute(attribute));

function mountComposer(model: RuntimeModel, models: RuntimeModel[]) {
  const trace: unknown[][] = [];
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(PromptComposer, {
    props: {
      draftState: reactive<ComposerDraft>({ text: "", images: [], busy: false, readingImages: false, error: "" }),
      runnable: true,
      model,
      models,
      thinkingLevel: "high",
      onModel: (picked: RuntimeModel) => trace.push(["model", picked]),
      onThinking: (level: string, explicit: boolean) => trace.push(["thinking", level, explicit]),
      onSubmit: async () => false,
    },
    global: { plugins: [pinia, i18n] },
    attachTo: document.body,
  });
  disposers.push(() => wrapper.unmount());
  return { wrapper, trace };
}

describe("model release dates", () => {
  it("reads the catalog's own date and a verified endpoint mirror's, and never guesses", () => {
    expect(modelReleaseDate(openai("gpt-6.3-astra"))).toBe("2026-12-11");
    expect(modelReleaseDate({ provider: "zai-coding-cn", id: "glm-5.4" })).toBe("2026-11-23");
    expect(modelReleaseDate(openai("chat-latest"))).toBeUndefined();
    expect(modelReleaseDate({ provider: "custom", id: "gpt-6.3-astra" })).toBeUndefined();
    expect(modelReleaseDate({ provider: "openai-codex", id: "gpt-6.3-astra" })).toBeUndefined();
  });

  it("orders a provider newest first by real release dates", () => {
    expect(ids(byReleaseDate(catalogOrder))).toEqual(releaseOrder);
  });

  it("keeps catalog order among models released the same day", () => {
    const sameDay = [openai("gpt-6.2-sol"), openai("gpt-6.2-astra"), openai("gpt-4.1-mini"), openai("gpt-4.1")];
    expect(ids(byReleaseDate(sameDay))).toEqual(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-4.1-mini", "gpt-4.1"]);
  });

  it("places undated models after dated ones in catalog order", () => {
    const mixed = ["chat-latest", "gpt-6-cyber", "gpt-5", "gpt-5.1", "o3"].map(openai);
    expect(ids(byReleaseDate(mixed))).toEqual(["gpt-5.1", "chat-latest", "gpt-6-cyber", "gpt-5", "o3"]);
  });

  it("returns a new array and leaves the input untouched", () => {
    const before = [...catalogOrder];
    const sorted = byReleaseDate(catalogOrder);
    expect(sorted).not.toBe(catalogOrder);
    expect(catalogOrder).toEqual(before);
    expect(sorted.every((model) => catalogOrder.includes(model))).toBe(true);
  });

  it("sorts same-named models by their own provider's date", () => {
    expect(byReleaseDate([openai("gpt-5.1"), azure("gpt-5.1")]).map(({ provider }) => provider)).toEqual([
      "azure",
      "openai",
    ]);
  });
});

describe("composer model picker release order", () => {
  it("lists each provider's models newest first", async () => {
    mountComposer(openai("gpt-6.3-astra"), catalogOrder);
    await act(trigger);
    expect(values("data-model-id")).toEqual(releaseOrder);
  });

  it("keeps the selected model active, checked and scrolled into view wherever it lands", async () => {
    const scrolled: Element[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      scrolled.push(this);
    });
    mountComposer(openai("gpt-4o-2024-11-20"), catalogOrder);
    await act(trigger);
    const row = document.querySelector('[data-model-id="gpt-4o-2024-11-20"]');
    expect(values("data-model-id").indexOf("gpt-4o-2024-11-20")).toBe(6);
    expect(document.querySelector("[data-model-id][data-active]")).toBe(row);
    expect(row?.getAttribute("aria-pressed")).toBe("true");
    expect(row?.querySelector("svg")).not.toBeNull();
    expect(scrolled).toContain(row);
  });

  it("sorts every provider group on its own and emits the picked group's model", async () => {
    const models = [
      openai("chat-latest"),
      openai("gpt-4.1"),
      azure("chat-latest"),
      azure("gpt-4.1"),
      azure("gpt-4o"),
      azure("gpt-6.3-astra"),
    ];
    const { wrapper, trace } = mountComposer(models[1], models);
    await act(trigger);
    expect(values("data-model-id")).toEqual(["gpt-4.1", "chat-latest"]);
    await act('[data-model-provider="azure"]');
    expect(values("data-model-id")).toEqual(["gpt-6.3-astra", "gpt-4.1", "gpt-4o", "chat-latest"]);
    expect(document.querySelector('[data-model-id="gpt-4.1"]')?.getAttribute("aria-pressed")).toBe("false");
    await act('[data-model-id="gpt-4.1"]');
    expect(trace).toEqual([["model", models[3]]]);
    await wrapper.setProps({ model: models[3] });
    expect(document.querySelector('[data-model-id="gpt-4.1"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector('[data-model-id="gpt-4.1"]')?.querySelector("svg")).not.toBeNull();
    expect(document.querySelector('[data-model-provider="openai"]')?.getAttribute("aria-pressed")).toBe("false");
  });

  it("makes the newest match active and reveals it before Enter commits it", async () => {
    const { trace } = mountComposer(openai("gpt-6.3-astra"), catalogOrder);
    await act(trigger);
    await dom(search).setValue("GPT-4o");
    const row = document.querySelector<HTMLButtonElement>('[data-model-id="gpt-4o-2024-11-20"]');
    expect(values("data-model-id")).toEqual(["gpt-4o-2024-11-20", "gpt-4o-2024-08-06", "gpt-4o"]);
    expect(document.querySelector("[data-model-id][data-active]")).toBe(row);
    const scroll = vi.spyOn(row!, "scrollIntoView");
    vi.spyOn(row!, "getBoundingClientRect").mockReturnValueOnce(new DOMRect(0, -100, 150, 30));
    await dom(search).trigger("keydown", { key: "Enter" });
    expect(trace).toEqual([]);
    expect(scroll).toHaveBeenCalled();
    expect(row?.hasAttribute("data-active")).toBe(true);
    expect(row?.getAttribute("aria-pressed")).toBe("false");
    await dom(search).trigger("keydown", { key: "Enter" });
    expect(trace).toEqual([["model", catalogOrder[5]]]);
  });
});
