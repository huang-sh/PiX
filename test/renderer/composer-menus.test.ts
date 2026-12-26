import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { reactive, toRaw } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dom, ResizeObserverStub } from "./dom";
import PromptComposer from "../../src/renderer/components/PromptComposer.vue";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import type { ComposerDraft } from "../../src/renderer/lib/composer-submission";
import type { RuntimeModel } from "../../src/shared/types";

const alpha: RuntimeModel = {
  provider: "openai",
  id: "same",
  name: "Alpha",
  input: ["text", "image"],
  reasoning: true,
  thinkingLevels: ["off", "low", "high"],
};
const beta: RuntimeModel = { provider: "other", id: "same", name: "Beta", reasoning: false };
const gamma: RuntimeModel = {
  provider: "openai",
  id: "gamma",
  name: "Gamma",
  reasoning: true,
  thinkingLevels: ["off", "low"],
};
const personas = [
  { name: "Reviewer", text: "Review only" },
  { name: "Writer", text: "Write only" },
];
const disposers: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  setActivePinia(createPinia());
  i18n.global.locale.value = "en";
  vi.clearAllMocks();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const dispose of disposers.splice(0)) dispose();
  await flushPromises();
  document.body.innerHTML = "";
});

async function act(selector: string, key?: string) {
  const element = document.querySelector(selector);
  if (!(element instanceof HTMLElement)) throw new Error(`Required element missing: ${selector}`);
  const target = new DOMWrapper(element);
  await target.trigger(key ? "keydown" : "click", key ? { key } : undefined);
  await flushPromises();
  return element;
}
function setup() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const state = reactive<ComposerDraft>({
    text: "Unsubmitted draft",
    images: [
      {
        type: "image",
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvNcAAAAASUVORK5CYII=",
      },
    ],
    files: [{ path: "memory.md", name: "memory.md" }],
    busy: false,
    readingImages: false,
    error: "",
  });
  const trace: unknown[][] = [];
  const onModel = vi.fn((model: RuntimeModel) => {
    trace.push(["model", model]);
  });
  const onThinking = vi.fn((level: string, explicit: boolean) => {
    trace.push(["thinking", level, explicit]);
  });
  const onSubmit = vi.fn(async () => false);
  const wrapper = mount(PromptComposer, {
    props: {
      draftState: state,
      runnable: true,
      model: alpha,
      models: [alpha, beta, gamma],
      thinkingLevel: "high",
      personas,
      onModel,
      onThinking,
      onSubmit,
    },
    global: { plugins: [pinia, i18n] },
    attachTo: document.body,
  });
  disposers.push(() => wrapper.unmount());
  const before = structuredClone(toRaw(state));

  return { wrapper, state, before, trace, onModel, onThinking, onSubmit };
}
async function provider(name: string) {
  await act('button[data-composer-menu-trigger="model"]');
  await act(`[data-model-provider="${name}"]`);
}
const values = (attribute: string) =>
  [...document.querySelectorAll(`[${attribute}]`)].map((element) => element.getAttribute(attribute));

describe("composer action-menu existing behavior", () => {
  it("groups exact provider/id pairs in insertion order and emits the exact catalogue object once", async () => {
    const { onModel, onThinking, trace, state, before, onSubmit } = setup();
    await act('button[data-composer-menu-trigger="model"]');
    expect(values("data-model-provider")).toEqual(["openai", "other"]);
    expect(values("data-model-id")).toEqual(["same", "gamma"]);
    expect(document.querySelector('[data-model-id="same"]')?.getAttribute("aria-pressed")).toBe("true");
    await act('[data-model-provider="other"]');
    expect(values("data-model-id")).toEqual(["same"]);
    expect(document.querySelector('[data-model-id="same"]')?.getAttribute("aria-pressed")).toBe("false");
    expect(trace).toEqual([]);
    await act('[data-model-id="same"]');
    expect(onModel.mock.calls).toEqual([[beta]]);
    expect(onThinking.mock.calls).toEqual([["off", false]]);
    expect(trace).toEqual([
      ["model", beta],
      ["thinking", "off", false],
    ]);
    expect(state).toEqual(before);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(desktop.invoke).not.toHaveBeenCalled();
  });

  it("only changes the inline brand on confirmation, even for identical model IDs and labels", async () => {
    const { wrapper } = setup();
    const other = { ...alpha, provider: "anthropic" };
    await wrapper.setProps({ models: [alpha, other] });
    const button = wrapper.get('[data-composer-menu-trigger="model"]');
    await provider("anthropic");
    expect(button.get(".model-provider").attributes("title")).toBe("OpenAI");
    await act('[data-model-id="same"]');
    expect(button.get(".model-provider").attributes("title")).toBe("OpenAI");
    await wrapper.setProps({ model: other });
    expect(button.get(".model-provider").attributes("src")).toBe("provider-icons/claude.svg");
    expect(button.get(".model-provider").attributes("aria-hidden")).toBe("true");
    expect(button.text()).not.toContain("Anthropic");
    expect(button.get(".model-label").text()).toBe("Alpha");
    expect(button.get(".model-level").text()).toBe("high");
    expect(button.find("svg").exists()).toBe(true);
    await wrapper.setProps({ model: beta });
    expect(button.get(".model-provider").text()).toBe("O");
    expect(button.get(".model-level").text()).toBe("off");
    await wrapper.setProps({ model: null });
    expect(button.find(".model-provider").exists()).toBe(false);
    expect(button.get(".model-label").text()).toBe("—");
  });

  it("keeps providers with a shared logo and model ID separately selectable", async () => {
    const { wrapper, trace } = setup();
    const codex = { ...alpha, provider: "openai-codex" };
    await wrapper.setProps({ models: [alpha, codex] });
    await act('[data-composer-menu-trigger="model"]');
    expect(values("data-model-provider")).toEqual(["openai", "openai-codex"]);
    for (const [provider, name] of [
      ["openai", "OpenAI"],
      ["openai-codex", "OpenAI Codex"],
    ]) {
      const button = dom(`[data-model-provider="${provider}"]`);
      expect(button.attributes("aria-label")).toBe(name);
      expect(button.attributes("title")).toBe(name);
      expect(button.text()).toBe("");
      expect(button.get('[aria-hidden="true"]').attributes("style")).toContain("provider-icons/openai.svg");
    }
    await act('[data-model-provider="openai-codex"]');
    expect(dom('[data-model-id="same"]').attributes("aria-pressed")).toBe("false");
    expect(trace).toEqual([]);
    await act('[data-model-id="same"]');
    expect(trace).toEqual([["model", codex]]);
  });

  it("uses local brand assets for exact provider IDs, never model names, prefixes or agent IDs", async () => {
    const { wrapper, trace } = setup();
    const ids = [
      "anthropic",
      "google",
      "deepseek",
      "github-copilot",
      "xai",
      "zai",
      "openrouter",
      "openai-lab",
      "codex",
      "grok",
    ];
    await wrapper.setProps({ models: ids.map((provider) => ({ provider, id: "gpt-5.4", name: "GPT-5.4" })) });
    await act('[data-composer-menu-trigger="model"]');
    for (const [id, file] of [
      ["anthropic", "claude"],
      ["google", "gemini-color"],
      ["deepseek", "deepseek-color"],
    ]) {
      expect(dom(`[data-model-provider="${id}"]`).get("img").attributes("src")).toBe(`provider-icons/${file}.svg`);
    }
    for (const [id, file] of [
      ["github-copilot", "copilot"],
      ["xai", "grok"],
      ["zai", "zai"],
      ["openrouter", "openrouter"],
    ]) {
      expect(dom(`[data-model-provider="${id}"]`).get("span").attributes("style")).toContain(
        `provider-icons/${file}.svg`,
      );
    }
    for (const id of ["openai-lab", "codex", "grok"]) {
      const button = dom(`[data-model-provider="${id}"]`);
      expect(button.text()).toBe(id.charAt(0).toUpperCase());
      expect(button.attributes("title")).toBe(button.attributes("aria-label"));
      expect(button.attributes("aria-label")?.toLowerCase()).toBe(id);
      expect(button.find("img, [style]").exists()).toBe(false);
    }
    expect(trace).toEqual([]);
  });

  it("searches across providers without committing and resets browsing on reopen", async () => {
    const { wrapper, trace, onSubmit } = setup();
    const trigger = 'button[data-composer-menu-trigger="model"]';
    expect(
      wrapper
        .get(trigger)
        .findAll(".model-label, .model-level")
        .map((span) => span.text()),
    ).toEqual(["Alpha", "high"]);
    expect(wrapper.get(trigger).text()).not.toContain("OpenAI");
    expect(wrapper.get(trigger).get(".model-provider").attributes("style")).toContain("provider-icons/openai.svg");
    expect(wrapper.get(trigger).attributes("aria-description")).toBe("OpenAI");
    expect(wrapper.find('[data-composer-menu-trigger="thinking"]').exists()).toBe(false);
    await act(trigger, "ArrowDown");
    const search = dom('input[type="search"]');
    await search.setValue("no match");
    expect(values("data-model-id")).toEqual([]);
    expect(document.querySelector('[role="status"]')?.textContent).toContain("No matching");
    await search.setValue(" BeTa ");
    expect(values("data-model-provider")).toEqual(["other"]);
    expect(wrapper.get(trigger).get(".model-provider").attributes("style")).toContain("provider-icons/openai.svg");
    expect(wrapper.get(trigger).get(".model-label").text()).toBe("Alpha");
    expect(trace).toEqual([]);
    await search.trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("data-model-id")).toBe("same");
    await act('[data-model-id="same"]', "Escape");
    await act(trigger);
    expect(document.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("");
    expect(values("data-model-id")).toEqual(["same", "gamma"]);
    await dom('input[type="search"]').setValue("gamma");
    await act('input[type="search"]', "Enter");
    expect(trace).toEqual([
      ["model", gamma],
      ["thinking", "low", false],
    ]);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps the current match active for scrolling, Enter and ArrowDown in a broad search", async () => {
    const { wrapper, trace } = setup();
    const first = { ...beta, provider: "openai", id: "gpt-4.1", name: "GPT-4.1" };
    const mini = { ...alpha, id: "gpt-5.4-mini", name: "GPT-5.4 mini" };
    await wrapper.setProps({ model: mini, models: [first, mini] });
    await act('[data-composer-menu-trigger="model"]');
    const row = dom('[data-model-id="gpt-5.4-mini"]').element;
    const scroll = vi.spyOn(row, "scrollIntoView");
    const search = dom('input[type="search"]');
    await search.setValue("GPT");
    expect(scroll).toHaveBeenCalled();
    expect(document.querySelector("[data-model-id][data-active]")).toBe(row);
    await search.trigger("keydown", { key: "Enter" });
    expect(trace).toEqual([["model", mini]]);
    await search.trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(row);
  });

  it("reveals a scrolled-away search target before allowing Enter to commit it", async () => {
    const { trace } = setup();
    await act('[data-composer-menu-trigger="model"]');
    const search = dom('input[type="search"]');
    await search.setValue("gamma");
    const row = dom('[data-model-id="gamma"]').element;
    const scroll = vi.spyOn(row, "scrollIntoView");
    vi.spyOn(row, "getBoundingClientRect").mockReturnValueOnce(new DOMRect(0, -100, 150, 30));
    await search.trigger("keydown", { key: "Enter" });
    expect(trace).toEqual([]);
    expect(scroll).toHaveBeenCalled();
    expect(row.hasAttribute("data-active")).toBe(true);
    expect(row.getAttribute("aria-pressed")).toBe("false");
    await search.trigger("keydown", { key: "Enter" });
    expect(trace).toEqual([
      ["model", gamma],
      ["thinking", "low", false],
    ]);
  });

  it.each(["click", "Enter"])("follows a cross-provider %s pick when search clears", async (action) => {
    const { wrapper, trace } = setup();
    await provider("other");
    const search = dom('input[type="search"]');
    await search.setValue("gamma");
    if (action === "click") await act('[data-model-id="gamma"]');
    else await search.trigger("keydown", { key: "Enter" });
    expect(trace).toEqual([
      ["model", gamma],
      ["thinking", "low", false],
    ]);
    await wrapper.setProps({ model: gamma, thinkingLevel: "low" });
    await search.setValue("");
    expect(dom('[data-model-provider="openai"]').attributes("aria-pressed")).toBe("true");
    expect(dom('[data-model-id="gamma"]').attributes("aria-pressed")).toBe("true");
    expect(dom('[data-model-id="gamma"]').find("svg").exists()).toBe(true);
    expect(trace).toHaveLength(2);
  });

  it("follows the actual selection and disables a single level without writing preferences", async () => {
    const { wrapper, trace } = setup();
    await provider("other");
    expect(values("data-thinking-level")).toEqual(["off", "low", "high"]);
    await wrapper.setProps({ model: beta, thinkingLevel: "off" });
    expect(values("data-thinking-level")).toEqual(["off"]);
    expect(document.querySelector('[role="slider"]')?.getAttribute("aria-disabled")).toBe("true");
    await act('[role="slider"]', "ArrowRight");
    await act('[role="slider"]', "Enter");
    expect(trace).toEqual([]);
  });

  it.each([
    { levels: ["off", "low"], current: "high", expected: "low" },
    { levels: ["high", "low"], current: "medium", expected: "high" },
    { levels: [], current: "high", expected: "off" },
    { levels: ["future"], current: "high", expected: "future" },
    { levels: ["low", "high"], current: "unknown", expected: "low" },
  ])("clamps with the existing ordered level list: $levels/$current", async ({ levels, current, expected }) => {
    const { wrapper, trace } = setup();
    const target: RuntimeModel = {
      provider: "other",
      id: "target",
      name: "Target",
      reasoning: true,
      thinkingLevels: levels,
    };
    await wrapper.setProps({ thinkingLevel: current, models: [target] });
    await provider("other");
    await act('[data-model-id="target"]');
    expect(trace).toEqual([
      ["model", target],
      ["thinking", expected, false],
    ]);
  });

  it("retains explicit thinking callbacks on every same-value reselect", async () => {
    const { onThinking, onModel } = setup();
    await act('button[data-composer-menu-trigger="model"]');
    expect(values("data-thinking-level")).toEqual(["off", "low", "high"]);
    await act('[role="slider"]', "Enter");
    await act('[role="slider"]', "Enter");
    expect(onThinking.mock.calls).toEqual([
      ["high", true],
      ["high", true],
    ]);
    expect(onModel).not.toHaveBeenCalled();
  });

  it("does not suppress a refused or same-model pick or invent a clamp", async () => {
    const { onModel, onThinking, wrapper } = setup();
    await provider("openai");
    for (let i = 0; i < 2; i++) {
      await act('[data-model-id="same"]');
    }
    expect(onModel.mock.calls).toEqual([[alpha], [alpha]]);
    expect(onThinking).not.toHaveBeenCalled();
    expect(wrapper.get('button[data-composer-menu-trigger="model"]').text()).toContain("Alpha");
  });

  it("prepends an absent current model but takes matching catalogue capabilities without replacing the prop label", async () => {
    const { wrapper } = setup();
    await wrapper.setProps({ models: [beta] });
    await act('button[data-composer-menu-trigger="model"]');
    expect(values("data-model-provider")).toEqual(["openai", "other"]);
    await act('[data-model-provider="openai"]');
    expect(values("data-model-id")).toEqual(["same"]);
    await act('[data-model-id="same"]');
    await wrapper.setProps({ models: [{ ...alpha, name: "New catalogue label", thinkingLevels: ["off"] }] });
    expect(wrapper.get('button[data-composer-menu-trigger="model"]').text()).toContain("Alpha");
    expect(values("data-thinking-level")).toEqual(["off"]);
    expect(wrapper.get('[data-composer-menu-trigger="model"]').text()).toContain("off");
  });

  it("updates open options from props without selecting anything", async () => {
    const { wrapper, trace } = setup();
    await provider("openai");
    expect(values("data-model-id")).toEqual(["same", "gamma"]);
    await wrapper.setProps({ models: [alpha] });
    await flushPromises();
    expect(values("data-model-id")).toEqual(["same"]);
    expect(values("data-model-provider")).toEqual(["openai"]);
    expect(trace).toEqual([]);
  });

  it.each(["not-runnable", "busy", "queueing"])("disables both triggers while %s", async (mode) => {
    const { wrapper, state, trace } = setup();
    if (mode === "not-runnable") await wrapper.setProps({ runnable: false });
    if (mode === "busy") {
      state.busy = true;
      await flushPromises();
    }
    if (mode === "queueing") await wrapper.setProps({ running: true, onQueue: async () => false });
    for (const label of ["model", "persona"]) {
      expect(wrapper.get(`button[data-composer-menu-trigger="${label}"]`).attributes("disabled")).toBeDefined();
      await act(`button[data-composer-menu-trigger="${label}"]`);
    }
    expect(document.querySelector("[data-composer-menu-content]")).toBeNull();
    expect(trace).toEqual([]);
  });

  it("leaves menus enabled for running-without-queue and reading-images, and thinking/persona enabled without models", async () => {
    const { wrapper, state } = setup();
    state.readingImages = true;
    await wrapper.setProps({ running: true });
    for (const label of ["model", "persona"])
      expect(wrapper.get(`button[data-composer-menu-trigger="${label}"]`).attributes("disabled")).toBeUndefined();
    await wrapper.setProps({ model: null, models: [] });
    await act('button[data-composer-menu-trigger="model"]');
    expect(values("data-model-provider")).toEqual([]);
    expect(values("data-thinking-level")).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  });

  it("characterizes an already-open model item as still selectable after runnable becomes false", async () => {
    const { wrapper, onModel } = setup();
    await provider("other");
    await wrapper.setProps({ runnable: false });
    await act('[data-model-id="same"]');
    expect(onModel.mock.calls).toEqual([[beta]]);
  });

  it("distinguishes absent personas from empty/off and never submits a menu edit", async () => {
    const { wrapper, state, before, onSubmit } = setup();
    await wrapper.setProps({ personas: undefined });
    expect(wrapper.find('button[data-composer-menu-trigger="persona"]').exists()).toBe(false);
    await wrapper.setProps({ personas: [] });
    await act('button[data-composer-menu-trigger="persona"]');
    expect(document.querySelectorAll('[role="menuitem"][data-disabled]')).toHaveLength(1);
    expect(values("data-persona-option")).toEqual([]);
    const off = [...document.querySelectorAll('[role="menuitem"]')].find(
      (item) => item.textContent?.trim() === "Default (pi prompt)",
    );
    expect(off).toBeInstanceOf(HTMLElement);
    if (!(off instanceof HTMLElement)) throw new Error("Required Off item missing");
    await new DOMWrapper(off).trigger("click");
    await flushPromises();
    expect(state.promptOverride).toBeNull();
    expect({ ...state, promptOverride: undefined }).toEqual({ ...before, promptOverride: undefined });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(["replace", "append", "strict"] as const)(
    "edits only the draft persona in %s mode and retains mode through off",
    async (mode) => {
      const { wrapper, state, before, onSubmit, trace } = setup();
      await wrapper.setProps({ promptOverride: { mode, name: "Inherited" } });
      await act('button[data-composer-menu-trigger="persona"]');
      expect(values("data-persona-option")).toEqual(["Reviewer", "Writer"]);
      await act('[data-persona-option="Reviewer"]');
      expect(state.promptOverride).toEqual({ mode, name: "Reviewer" });
      await act('button[data-composer-menu-trigger="persona"]');
      const off = [...document.querySelectorAll('[role="menuitem"]')].find(
        (item) => item.textContent?.trim() === "Default (pi prompt)",
      );
      if (!(off instanceof HTMLElement)) throw new Error("Required Off item missing");
      await new DOMWrapper(off).trigger("click");
      await flushPromises();
      expect(state.promptOverride).toBeNull();
      await act('button[data-composer-menu-trigger="persona"]');
      await act('[data-persona-option="Writer"]');
      expect(state.promptOverride).toEqual({ mode, name: "Writer" });
      expect({ ...state, promptOverride: undefined }).toEqual({ ...before, promptOverride: undefined });
      expect(trace).toEqual([]);
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  it("selects all three actual submenu modes while off without creating an override", async () => {
    const { state } = setup();
    for (const [name, value] of [
      ["Replace: swap the persona, keep other pi sections", "replace"],
      ["Append: persona prepended, pi prompt kept", "append"],
      ["Strict: persona + working directory only", "strict"],
    ]) {
      await act('button[data-composer-menu-trigger="persona"]');
      const mode = [...document.querySelectorAll('[role="menuitem"][aria-haspopup="menu"]')].find(
        (item) => item.textContent?.trim() === "Composition mode",
      );
      if (!(mode instanceof HTMLElement)) throw new Error("Required Mode submenu missing");
      await new DOMWrapper(mode).trigger("click");
      await flushPromises();
      const option = [...document.querySelectorAll('[role="menuitem"]')].find(
        (item) => item.textContent?.trim() === name,
      );
      if (!(option instanceof HTMLElement)) throw new Error(`Required mode missing: ${name}`);
      await new DOMWrapper(option).trigger("click");
      await flushPromises();
      expect(state.promptOverride).toBeUndefined();
      await act('button[data-composer-menu-trigger="persona"]');
      await act('[data-persona-option="Reviewer"]');
      expect(state.promptOverride?.mode).toBe(value);
      await act('button[data-composer-menu-trigger="persona"]');
      const off = [...document.querySelectorAll('[role="menuitem"]')].find(
        (item) => item.textContent?.trim() === "Default (pi prompt)",
      );
      if (!(off instanceof HTMLElement)) throw new Error("Required Off item missing");
      await new DOMWrapper(off).trigger("click");
      await flushPromises();
      delete state.promptOverride;
    }
  });

  it("updates the accessible menu names when the draft language changes", async () => {
    const { wrapper } = setup();
    const names = () =>
      ["model", "persona"].map((menu) =>
        wrapper.get(`[data-composer-menu-trigger="${menu}"]`).attributes("aria-label"),
      );
    expect(names()).toEqual(["Draft model: Alpha, Draft thinking level: high", "Draft persona"]);
    i18n.global.locale.value = "zh-CN";
    await flushPromises();
    expect(names()).toEqual(["草稿模型: Alpha, 草稿思考级别: high", "草稿人设"]);
  });

  it.each(["model", "persona"])(
    "keeps nonmodal locks clear, returns Escape focus to the same %s trigger and removes portals on owner unmount",
    async (label) => {
      const { wrapper } = setup();
      const trigger = wrapper.get(`button[data-composer-menu-trigger="${label}"]`).element;
      if (!(trigger instanceof HTMLButtonElement)) throw new Error("Required trigger is not Button");
      trigger.focus();
      await act(`button[data-composer-menu-trigger="${label}"]`);
      expect(document.body.style.pointerEvents).not.toBe("none");
      expect(document.body.style.overflow).not.toBe("hidden");
      const selector = `[data-composer-menu-content="${label}"]`;
      const menu = document.querySelector(selector);
      if (!(menu instanceof HTMLElement)) throw new Error("Required menu missing");
      await new DOMWrapper(menu).trigger("keydown", { key: "Escape" });
      await flushPromises();
      await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
      await act(`button[data-composer-menu-trigger="${label}"]`);
      wrapper.unmount();
      await flushPromises();
      expect(document.querySelector(selector)).toBeNull();
      expect(document.body.style.pointerEvents).not.toBe("none");
    },
  );
});
