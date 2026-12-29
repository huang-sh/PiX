import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dom, ResizeObserverStub } from "./dom";
import { createPinia, setActivePinia } from "pinia";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import type { GraphNode, SettingsBundle } from "../../src/shared/types";
import { i18n } from "../../src/renderer/i18n";
import DraftNode, { type DraftNodeData } from "../../src/renderer/features/graph/DraftNode.vue";
import PromptNode, { type PromptNodeData } from "../../src/renderer/features/graph/PromptNode.vue";

beforeEach(() => {
  setActivePinia(createPinia());
  useSettingsStore().settings = { app: { nodeCardFields: ["branch", "context"] } } as SettingsBundle;
});

function nodeData(overrides: Partial<PromptNodeData> = {}): PromptNodeData {
  return {
    node: {
      id: "turn:1",
      parentId: null,
      title: "Prompt",
      timestamp: new Date().toISOString(),
      footer: {
        contextUsage: { tokens: 41_000, contextWindow: 128_000, percent: 32 },
        model: { provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true },
        thinkingLevel: "high",
      },
    } as GraphNode,
    active: true,
    current: true,
    runnable: true,
    blockedReason: "",
    content: () => ({ user: "Prompt", assistant: "Response" }),
    onCompose: vi.fn(),
    ...overrides,
  };
}

describe("PromptNode information", () => {
  it("uses the global priority, shows complete details, and honors subscription billing", async () => {
    vi.useFakeTimers();
    const layout = useLayoutStore();
    delete useSettingsStore().settings!.app.nodeCardFields;
    const data = nodeData();
    data.node.gitBranch = "main";
    data.node.metrics = {
      usage: { input: 1200, output: 300, cacheRead: 800, cacheWrite: 100, cost: 0.0123 },
      costs: { openai: 0.0123 },
      durationMs: 83_000,
    };
    const wrapper = mount(PromptNode, {
      props: { id: "turn:1", data },
      global: { plugins: [i18n], stubs: { Handle: true, MarkdownRenderer: true } },
      attachTo: document.body,
    });
    try {
      expect(wrapper.findAll("[data-node-info]").map((item) => item.attributes("data-node-info"))).toEqual([
        "branch",
        "context",
        "model",
        "thinking",
      ]);
      expect((wrapper.get(".node-footer").element as HTMLElement).style.gridTemplateColumns).toBe(
        "auto minmax(0,1fr) minmax(0,auto) auto",
      );
      expect(wrapper.get('[data-node-info="model"] .model-provider').attributes("style")).toContain(
        "provider-icons/openai.svg",
      );
      expect(wrapper.find(".node-info-more").exists()).toBe(false);
      useSettingsStore().settings!.app.nodeCardFields = ["duration", "cost"];
      await flushPromises();
      expect(wrapper.get('[data-node-info="duration"]').text()).toBe("1m 23s");
      expect(wrapper.get('[data-node-info="cost"]').text()).toBe("≈$0.0123");
      await wrapper.get(".node-footer").trigger("mouseenter", { buttons: 0 });
      await vi.advanceTimersByTimeAsync(280);
      const details = document.querySelector(".node-info-details")!;
      expect(details.textContent).toContain("Tokens2,400");
      expect(details.textContent).toContain("Input tokens1,200");
      expect(details.textContent).toContain("Cache read tokens800");
      expect(details.textContent).toContain("Context usage41,000 / 128,000 (32%)");
      expect(document.querySelector(".node-hover-card .agent-markdown")).toBeNull();

      useSettingsStore().settings!.app.nodeCardFields = ["cost", "tokens"];
      useSettingsStore().settings!.app.usage = { unbilledProviders: ["OpenAI"] };
      await flushPromises();
      expect(wrapper.findAll("[data-node-info]").map((item) => item.attributes("data-node-info"))).toEqual([
        "cost",
        "tokens",
        "model",
        "thinking",
      ]);
      expect(wrapper.get('[data-node-info="cost"]').text()).toBe("$0.0000");
      expect(wrapper.get('[data-node-info="tokens"]').text()).toBe("2.4K");

      await wrapper.setProps({
        data: { ...data, node: { ...data.node, metrics: { usage: data.node.metrics.usage, costs: { openai: null } } } },
      });
      delete useSettingsStore().settings!.app.usage;
      await flushPromises();
      expect(wrapper.get('[data-node-info="cost"]').text()).toBe("—");
      useSettingsStore().settings!.app.nodeCardFields = [];
      await flushPromises();
      expect(wrapper.findAll("[data-node-info]").map((item) => item.attributes("data-node-info"))).toEqual([
        "model",
        "thinking",
      ]);
      await wrapper.get(".node-footer").trigger("focus");
      expect(document.querySelector(".node-info-details")).not.toBeNull();
      await wrapper.get(".node-footer").trigger("keydown", { key: "Escape" });
      expect(document.querySelector(".node-hover-card")).toBeNull();
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it("uses the turn's provider even when the name suggests another brand, without inventing missing data", async () => {
    const data = nodeData();
    const wrapper = mount(PromptNode, {
      props: { id: data.node.id, data },
      global: { plugins: [i18n], stubs: { Handle: true, MarkdownRenderer: true } },
    });
    try {
      const footer = wrapper.get(".node-footer");
      const update = (footer?: GraphNode["footer"]) =>
        wrapper.setProps({ data: { ...data, node: { ...data.node, footer } } });
      await update({ model: { provider: "anthropic", id: "gpt-5.4" }, thinkingLevel: "low" });
      expect(footer.get(".model-provider").attributes("src")).toBe("provider-icons/claude.svg");
      expect(footer.get(".model-label").text()).toBe("gpt-5.4");
      expect(footer.get(".node-thinking-value").text()).toBe("low");
      expect(footer.text()).not.toContain("Anthropic");
      expect(footer.find("button, [role=button], [aria-haspopup]").exists()).toBe(false);
      await update({ model: { provider: "local-lab", id: "gpt-5.4" }, thinkingLevel: "off" });
      expect(footer.get(".model-provider").text()).toBe("L");
      expect(footer.attributes("aria-description")).toContain("Local-lab");
      await update({ model: { provider: "", id: "gpt-5.4" }, thinkingLevel: "high" });
      expect(footer.find(".model-provider").exists()).toBe(false);
      expect(footer.get(".model-label").text()).toBe("gpt-5.4");
      await update();
      expect(footer.find(".model-provider").exists()).toBe(false);
      expect(footer.get(".model-label").text()).toBe("—");
      expect(footer.get(".node-thinking-value").text()).toBe("—");
    } finally {
      wrapper.unmount();
    }
  });

  it("fits information in priority order and updates duration while running", async () => {
    vi.useFakeTimers();
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const layout = useLayoutStore();
    useSettingsStore().settings!.app.nodeCardFields = ["duration", "tokens", "model"];
    const data = nodeData({ running: true });
    const wrapper = mount(PromptNode, {
      props: { id: "turn:1", data },
      global: { plugins: [i18n], stubs: { Handle: true, MarkdownRenderer: true } },
      attachTo: document.body,
    });
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(180);
    const itemWidth = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(70);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(wrapper.get('[data-node-info="duration"]').text()).toBe("1s");
      expect(
        wrapper
          .findAll("[data-node-info]")
          .filter((item) => item.isVisible())
          .map((item) => item.attributes("data-node-info")),
      ).toEqual(["model", "thinking"]);
      width.mockReturnValue(260);
      observers.forEach((resize) => resize());
      await flushPromises();
      expect(
        wrapper
          .findAll("[data-node-info]")
          .filter((item) => item.isVisible())
          .map((item) => item.attributes("data-node-info")),
      ).toEqual(["duration", "model", "thinking"]);
      width.mockReturnValue(80);
      observers.forEach((resize) => resize());
      await flushPromises();
      expect(
        wrapper
          .findAll("[data-node-info]")
          .filter((item) => item.isVisible())
          .map((item) => item.attributes("data-node-info")),
      ).toEqual(["model", "thinking"]);
      await wrapper.setProps({
        data: { ...data, running: false, node: { ...data.node, metrics: { durationMs: 2300 } } },
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(wrapper.get('[data-node-info="duration"]').text()).toBe("2s");
    } finally {
      width.mockRestore();
      itemWidth.mockRestore();
      wrapper.unmount();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe("PromptNode branch action", () => {
  it("shows the recorded Git branch and commit, preserves legacy branches and hides missing history", async () => {
    const data = nodeData();
    useSettingsStore().settings!.app.nodeCardShowCommit = true;
    const branch = "feature/Case-Sensitive-Long-Branch-Name";
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const wrapper = mount(PromptNode, {
      props: { id: "turn:1", data: { ...data, node: { ...data.node, gitBranch: branch, gitCommit: commit } } },
      global: { plugins: [i18n], stubs: { Handle: true, Teleport: true, MarkdownRenderer: true } },
    });
    expect(wrapper.get('[data-node-info="branch"]').text()).toBe(`${branch} · ${commit.slice(0, 7)}`);
    expect(wrapper.get('[data-node-info="branch"]').attributes("aria-description")).toContain(commit);
    useSettingsStore().settings!.app.nodeCardShowCommit = false;
    await flushPromises();
    expect(wrapper.get('[data-node-info="branch"]').text()).toBe(branch);
    expect(wrapper.find(".node-git-commit").exists()).toBe(false);
    expect(wrapper.get('[data-node-info="branch"]').attributes("aria-description")).toContain(commit);
    useSettingsStore().settings!.app.nodeCardShowCommit = true;
    await flushPromises();
    expect(wrapper.get('[data-node-info="branch"]').text()).toBe(`${branch} · ${commit.slice(0, 7)}`);
    await wrapper.setProps({ data: { ...data, node: { ...data.node, gitBranch: branch } } });
    expect(wrapper.get('[data-node-info="branch"]').text()).toBe(branch);
    expect(wrapper.get('[data-node-info="branch"]').attributes("aria-description")).toContain(branch);
    await wrapper.setProps({ data: { ...data, node: { ...data.node } } });
    expect(wrapper.find('[data-node-info="branch"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("explains and blocks branching while the runtime is busy", async () => {
    const onCompose = vi.fn();
    const data: PromptNodeData = {
      node: {
        id: "turn:1",
        parentId: null,
        title: "Prompt",
        timestamp: new Date().toISOString(),
        footer: {
          contextUsage: { tokens: 41_000, contextWindow: 128_000, percent: 32 },
          model: { provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true },
          thinkingLevel: "high",
        },
      } as GraphNode,
      active: true,
      current: true,
      runnable: false,
      blockedReason: "等待完成或先停止当前任务",
      content: () => ({ user: "Prompt", assistant: "Response" }),
      onCompose,
    };
    const wrapper = mount(PromptNode, {
      props: { id: "turn:1", data, selected: true },
      global: { plugins: [i18n], stubs: { Handle: true, Teleport: true, MarkdownRenderer: true } },
    });
    const add = wrapper.get(".node-add");

    expect(wrapper.get(".prompt-node").classes()).toContain("selected");
    expect(wrapper.get(".prompt-node").classes()).not.toContain("running");
    await wrapper.setProps({
      data: { ...data, active: false, running: true, node: { ...data.node, preview: "Partial response" } },
    });
    expect(wrapper.get(".prompt-node").classes()).toContain("running");
    expect(wrapper.get(".prompt-node").classes()).not.toContain("active");
    expect(wrapper.find(".node-run-state").exists()).toBe(true);
    expect(wrapper.get(".turn-copy p").text()).toBe("Partial response");
    await wrapper.setProps({ selected: false });
    expect(wrapper.get(".prompt-node").classes()).toContain("running");
    expect(wrapper.get(".prompt-node").classes()).not.toContain("selected");
    await wrapper.setProps({ data: { ...data, running: true, node: { ...data.node, preview: "" } } });
    expect(wrapper.find(".node-run-state").exists()).toBe(true);
    await wrapper.setProps({ data });
    expect(wrapper.find(".node-run-state").exists()).toBe(false);
    expect(wrapper.get(".prompt-node").classes()).not.toContain("running");
    await wrapper.setProps({ selected: false });
    expect(wrapper.get(".prompt-node").classes()).not.toContain("selected");

    expect(add.attributes("aria-disabled")).toBe("true");
    expect(add.attributes("aria-description")).toBe("等待完成或先停止当前任务");
    expect(wrapper.get(".node-context-value").text()).toContain("32%128K");
    expect(wrapper.get(".node-model-value").text()).toBe("GPT-5.4");
    expect(wrapper.get(".node-thinking-value").text()).toContain("high");
    expect(wrapper.get(".node-footer").element.tagName).toBe("BUTTON");
    expect(wrapper.find(".node-footer select").exists()).toBe(false);
    await add.trigger("click");
    await wrapper.get('[data-direction="up"]').trigger("click");
    await wrapper.get('[data-direction="down"]').trigger("click");
    await wrapper.get('[data-direction="right"]').trigger("click");
    expect(onCompose).not.toHaveBeenCalled();
    await wrapper.setProps({ data: { ...data, runnable: true } });
    expect(wrapper.findAll(".node-add")).toHaveLength(1);
    expect(add.find(".lucide-plus").exists()).toBe(true);
    const controls = wrapper.get(".node-branch-controls");
    const up = wrapper.get('[data-direction="up"]');
    const down = wrapper.get('[data-direction="down"]');
    const box = vi
      .spyOn(controls.element, "getBoundingClientRect")
      .mockReturnValue({ top: 100, height: 82 } as DOMRect);
    await controls.trigger("mousemove", { clientY: 105 });
    expect(up.classes()).toContain("is-visible");
    expect(down.classes()).not.toContain("is-visible");
    expect(up.find(".lucide-arrow-up").exists()).toBe(true);
    expect(add.find(".lucide-plus").exists()).toBe(true);
    await up.trigger("click");
    await controls.trigger("mousemove", { clientY: 175 });
    expect(down.classes()).toContain("is-visible");
    expect(up.classes()).not.toContain("is-visible");
    expect(down.find(".lucide-arrow-down").exists()).toBe(true);
    expect(add.find(".lucide-plus").exists()).toBe(true);
    await down.trigger("click");
    await controls.trigger("mouseleave");
    expect(up.classes()).not.toContain("is-visible");
    expect(down.classes()).not.toContain("is-visible");
    expect(add.find(".lucide-plus").exists()).toBe(true);
    await add.trigger("click");
    expect(onCompose.mock.calls).toEqual([["up"], ["down"], [undefined]]);
    const right = wrapper.get('[data-direction="right"]');
    await controls.trigger("mousemove", { clientY: 141 });
    expect(right.classes()).toContain("is-visible");
    expect(right.find(".lucide-arrow-right").exists()).toBe(true);
    expect(up.classes()).not.toContain("is-visible");
    expect(down.classes()).not.toContain("is-visible");
    await right.trigger("click");
    expect(onCompose).toHaveBeenLastCalledWith(undefined);
    await add.trigger("keydown", { key: "ArrowRight" });
    expect(right.classes()).toContain("is-visible");
    await add.trigger("keydown", { key: "ArrowUp" });
    await up.trigger("click");
    expect(onCompose).toHaveBeenLastCalledWith("up");
    for (const zoom of [0.25, 0.5, 1, 2]) {
      box.mockReturnValue({ top: 100, height: 88 * zoom } as DOMRect);
      for (const [direction, y] of [
        ["up", 15],
        ["right", 44],
        ["down", 73],
      ] as const) {
        await controls.trigger("mousemove", { clientY: 100 + y * zoom });
        expect(
          wrapper.get(`[data-direction="${direction}"]`).classes(),
          `direction ${direction} at zoom ${zoom}`,
        ).toContain("is-visible");
        expect(wrapper.findAll(".node-branch-arrow.is-visible")).toHaveLength(1);
      }
    }
    box.mockRestore();
    wrapper.unmount();
  });

  it("offers only explicit branch arrows off the mainline", async () => {
    const onCompose = vi.fn();
    const data = nodeData({ current: false, onCompose });
    data.node.continuable = false;
    const wrapper = mount(PromptNode, {
      props: { id: "turn:1", data },
      global: { plugins: [i18n], stubs: { Handle: true, Teleport: true, MarkdownRenderer: true } },
    });
    const add = wrapper.get(".node-add");
    expect(add.attributes("aria-label")).toBe(i18n.global.t("graph.branchDown"));
    const controls = wrapper.get(".node-branch-controls");
    const up = wrapper.get('[data-direction="up"]');
    const down = wrapper.get('[data-direction="down"]');
    expect(wrapper.find('[data-direction="right"]').exists()).toBe(false);
    const box = vi
      .spyOn(controls.element, "getBoundingClientRect")
      .mockReturnValue({ top: 100, height: 90 } as DOMRect);
    // The three-way split collapses to halves: the middle points down, never right.
    await controls.trigger("mousemove", { clientY: 145 });
    expect(down.classes()).toContain("is-visible");
    expect(up.classes()).not.toContain("is-visible");
    expect(controls.classes()).not.toContain("direction-right");
    await wrapper.get(".node-add").trigger("click");
    expect(onCompose).toHaveBeenLastCalledWith("down");
    await wrapper.get(".node-add").trigger("keydown", { key: "ArrowRight" });
    expect(controls.classes()).not.toContain("direction-right");
    await up.trigger("click");
    expect(onCompose).toHaveBeenLastCalledWith("up");
    box.mockRestore();
    wrapper.unmount();
  });

  it("chooses model and thinking for the draft", async ({ onTestFinished }) => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    onTestFinished(() => vi.unstubAllGlobals());
    const onModel = vi.fn();
    const onThinking = vi.fn();
    const data: DraftNodeData = {
      parentId: "turn:1",
      runnable: true,
      model: {
        provider: "openai",
        id: "gpt-5.4",
        name: "GPT-5.4",
        reasoning: true,
        thinkingLevels: ["off", "low", "high"],
      },
      thinkingLevel: "high",
      models: [
        { provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true, thinkingLevels: ["off", "low", "high"] },
        {
          provider: "openai",
          id: "gpt-5.4-mini",
          name: "GPT-5.4 mini",
          reasoning: true,
          thinkingLevels: ["off", "low", "high"],
        },
        { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", reasoning: true },
      ],
      onModel,
      onThinking,
      onSubmit: vi.fn(),
    };

    const menu = mount(DraftNode, {
      props: { id: "draft:turn:1", data },
      global: { plugins: [i18n], stubs: { Handle: true, MarkdownRenderer: true } },
      attachTo: document.body,
    });
    expect(menu.get(".composer-settings").element.parentElement).toBe(menu.get(".prompt-composer > footer").element);
    expect(menu.get("[data-action=composer-submit]").text()).toBe("");
    expect(menu.get('[data-composer-menu-trigger="model"]').attributes("disabled")).toBeUndefined();
    await menu.get('[data-composer-menu-trigger="model"]').trigger("click");
    await flushPromises();

    expect(
      [...document.querySelectorAll("[data-model-provider]")].map((item) => item.getAttribute("aria-label")),
    ).toEqual(["OpenAI", "Anthropic"]);
    expect([...document.querySelectorAll("[data-model-id]")].map((item) => item.getAttribute("data-model-id"))).toEqual(
      ["gpt-5.4-mini", "gpt-5.4"],
    );
    (document.querySelector('[data-model-id="gpt-5.4-mini"]') as HTMLElement).click();
    await flushPromises();
    expect(onModel).toHaveBeenCalledWith(expect.objectContaining({ provider: "openai", id: "gpt-5.4-mini" }));
    expect(
      [...document.querySelectorAll("[data-thinking-level]")].map((item) => item.getAttribute("data-thinking-level")),
    ).toEqual(["off", "low", "high"]);
    await dom('[role="slider"]').trigger("keydown", { key: "ArrowLeft" });
    expect(onThinking).toHaveBeenCalledWith("low", true);
    menu.unmount();
  });
});

describe("PromptNode hover card", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("closes keyboard-opened details after focus leaves when the card is not hovered", async () => {
    vi.useFakeTimers();
    const wrapper = mount(PromptNode, {
      props: { id: "turn:1", data: nodeData() },
      global: { plugins: [i18n], stubs: { Handle: true, MarkdownRenderer: true } },
      attachTo: document.body,
    });
    try {
      const footer = wrapper.get(".node-footer").element as HTMLElement;
      footer.focus();
      await flushPromises();
      expect(document.querySelector(".node-info-details")).not.toBeNull();
      footer.blur();
      await vi.advanceTimersByTimeAsync(499);
      expect(document.querySelector(".node-info-details")).not.toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(document.querySelector(".node-hover-card")).toBeNull();
    } finally {
      wrapper.unmount();
    }
  });

  it("keeps footer details open after both footer and node leave events, then closes after leaving the card", async () => {
    vi.useFakeTimers();
    const wrapper = mount(PromptNode, {
      props: { id: "turn:1", data: nodeData() },
      global: { plugins: [i18n], stubs: { Handle: true, MarkdownRenderer: true } },
      attachTo: document.body,
    });
    try {
      const node = wrapper.get(".prompt-node");
      const footer = wrapper.get(".node-footer");
      await node.trigger("mouseenter", { buttons: 0 });
      await footer.trigger("mouseenter", { buttons: 0 });
      await vi.advanceTimersByTimeAsync(280);
      const card = document.querySelector(".node-hover-card")!;
      expect(card.querySelector(".node-info-details")).not.toBeNull();

      await footer.trigger("mouseleave", { relatedTarget: card });
      await node.trigger("mouseleave", { relatedTarget: card });
      await vi.advanceTimersByTimeAsync(20);
      card.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(document.querySelector(".node-hover-card")).toBe(card);

      card.dispatchEvent(new MouseEvent("mouseleave"));
      await vi.advanceTimersByTimeAsync(499);
      expect(document.querySelector(".node-hover-card")).toBe(card);
      await vi.advanceTimersByTimeAsync(1);
      expect(document.querySelector(".node-hover-card")).toBeNull();
    } finally {
      wrapper.unmount();
    }
  });

  it("stays closed while a mouse button is held and closes on press outside the card", async () => {
    vi.useFakeTimers();
    const wrapper = mount(PromptNode, {
      props: { id: "turn:1", data: nodeData(), selected: true },
      global: { plugins: [i18n], stubs: { Handle: true, MarkdownRenderer: true } },
      attachTo: document.body,
    });
    const node = wrapper.get(".prompt-node");

    // Hovering mid-drag (button held) must not open the card.
    await node.trigger("mouseenter", { buttons: 1 });
    await vi.advanceTimersByTimeAsync(280);
    expect(document.querySelector(".node-hover-card")).toBeNull();

    // A plain hover opens it.
    await node.trigger("mouseenter", { buttons: 0 });
    await vi.advanceTimersByTimeAsync(280);
    expect(document.querySelector(".node-hover-card")).not.toBeNull();

    // Pressing (and holding) outside the card closes it immediately.
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    await flushPromises();
    expect(document.querySelector(".node-hover-card")).toBeNull();

    // Pressing inside the card (links, text selection) keeps it open.
    await node.trigger("mouseenter", { buttons: 0 });
    await vi.advanceTimersByTimeAsync(280);
    document.querySelector(".node-hover-card")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(document.querySelector(".node-hover-card")).not.toBeNull();

    wrapper.unmount();
  });

  it("keeps the card open anywhere on the node and closes it 0.5s after leaving the node", async () => {
    vi.useFakeTimers();
    const wrapper = mount(PromptNode, {
      props: { id: "turn:1", data: nodeData(), selected: true },
      global: { plugins: [i18n], stubs: { Handle: true, MarkdownRenderer: true } },
      attachTo: document.body,
    });
    const node = wrapper.get(".prompt-node");

    await node.trigger("mouseenter", { buttons: 0 });
    await vi.advanceTimersByTimeAsync(280);
    expect(document.querySelector(".node-hover-card")).not.toBeNull();

    // Moving to the footer or branch controls (still on the node) keeps it open.
    await wrapper.get(".node-footer").trigger("mouseenter");
    await wrapper.get(".node-branch-controls").trigger("mousemove", { clientY: 105 });
    await vi.advanceTimersByTimeAsync(600);
    expect(document.querySelector(".node-hover-card")).not.toBeNull();

    // The 0.5s close delay starts only when the pointer leaves the node.
    await node.trigger("mouseleave");
    await vi.advanceTimersByTimeAsync(499);
    expect(document.querySelector(".node-hover-card")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(document.querySelector(".node-hover-card")).toBeNull();

    wrapper.unmount();
  });

  it("treats the branch pill as a control: landing on it never opens the card", async () => {
    vi.useFakeTimers();
    const wrapper = mount(PromptNode, {
      props: { id: "turn:1", data: nodeData(), selected: true },
      global: { plugins: [i18n], stubs: { Handle: true, MarkdownRenderer: true } },
      attachTo: document.body,
    });
    const node = wrapper.get(".prompt-node");
    const controls = wrapper.get(".node-branch-controls");

    // Entering the node straight onto the pill (article enter fires first,
    // then the pill's) cancels the pending open.
    await node.trigger("mouseenter", { buttons: 0 });
    await controls.trigger("mouseenter");
    await vi.advanceTimersByTimeAsync(280);
    expect(document.querySelector(".node-hover-card")).toBeNull();

    // Leaving the pill toward the node body re-arms the open.
    await controls.trigger("mouseleave");
    await vi.advanceTimersByTimeAsync(280);
    expect(document.querySelector(".node-hover-card")).not.toBeNull();

    // Reaching the pill from the node body keeps an open card open.
    await controls.trigger("mouseenter", { relatedTarget: node.element });
    await vi.advanceTimersByTimeAsync(600);
    expect(document.querySelector(".node-hover-card")).not.toBeNull();

    // Reaching the pill from the card (outside the node) counts as leaving:
    // the open card runs its 0.5s close delay.
    const card = document.querySelector(".node-hover-card")!;
    await controls.trigger("mouseenter", { relatedTarget: card });
    await vi.advanceTimersByTimeAsync(499);
    expect(document.querySelector(".node-hover-card")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(document.querySelector(".node-hover-card")).toBeNull();

    wrapper.unmount();
  });

  it("keeps the card on one side and clear of the pill at every viewport position and zoom", async () => {
    vi.useFakeTimers();
    class ObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", ObserverStub);
    const rect = (left: number, top: number, width: number, height: number): DOMRect =>
      ({
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    const popperTransform = () =>
      (document.querySelector("[data-reka-popper-content-wrapper]") as HTMLElement).style.transform;
    const card = () => document.querySelector(".node-hover-card") as HTMLElement;

    /**
     * Mounts a node at `left` on a `width`-wide viewport, scaled by `zoom`.
     * The real pill is 34px wide at 18px past the node's right edge; its
     * mainline arrow sits beside it and reaches 48px past the edge (all
     * measured on screen, so they shrink and grow with the canvas zoom).
     */
    async function openPage(width: number, left: number, zoom = 1) {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
      const wrapper = mount(PromptNode, {
        props: { id: "turn:1", data: nodeData(), selected: true },
        global: { plugins: [i18n], stubs: { Handle: true, MarkdownRenderer: true } },
        attachTo: document.body,
      });
      const node = wrapper.get(".prompt-node");
      const controls = wrapper.get(".node-branch-controls");
      const arrow = wrapper.get('[data-direction="right"]');
      const nodeRect = rect(left, 100, 320 * zoom, 150 * zoom);
      vi.spyOn(node.element, "getBoundingClientRect").mockReturnValue(nodeRect);
      vi.spyOn(controls.element, "getBoundingClientRect").mockReturnValue(
        rect(nodeRect.right - 16 * zoom, nodeRect.top, 34 * zoom, 88 * zoom),
      );
      vi.spyOn(arrow.element, "getBoundingClientRect").mockReturnValue(
        rect(nodeRect.right + 18 * zoom, nodeRect.top + 30 * zoom, 30 * zoom, 27 * zoom),
      );
      await node.trigger("mouseenter", { buttons: 0 });
      await vi.advanceTimersByTimeAsync(280);
      await flushPromises();
      return { wrapper, node, controls };
    }

    try {
      // 1440px wide, 100% zoom, node at x≈630: the card fits on the left with
      // room for the arrow, so it opens there and moving the pointer between
      // the pill's thirds never flips it.
      {
        const { wrapper, controls } = await openPage(1440, 630);
        expect(card().getAttribute("data-side")).toBe("left");
        const opened = popperTransform();
        await controls.trigger("mousemove", { clientY: 145 });
        await flushPromises();
        expect(controls.classes()).toContain("direction-right");
        expect(card().getAttribute("data-side")).toBe("left");
        expect(popperTransform()).toBe(opened);
        await controls.trigger("mousemove", { clientY: 110 });
        await flushPromises();
        expect(card().getAttribute("data-side")).toBe("left");
        expect(popperTransform()).toBe(opened);
        wrapper.unmount();
      }

      // 1250px wide, 100% zoom: near the right edge the card moves left and
      // stays inside the viewport, without reserving arrow room on the left.
      for (const left of [465, 475]) {
        const { wrapper } = await openPage(1250, left);
        expect(card().getAttribute("data-side")).toBe("left");
        expect(popperTransform()).toBe(`translate(${left - 12}px, 100px)`);
        wrapper.unmount();
      }

      // Wide room on the right: the card sits 12px past the pill's arrow.
      {
        const { wrapper } = await openPage(1600, 400);
        expect(card().getAttribute("data-side")).toBe("right");
        expect(popperTransform()).toBe("translate(780px, 100px)");
        wrapper.unmount();
      }

      // 160% zoom: the arrow's on-screen extent (48 × 1.6 = 76.8px) grows, and
      // the right-side gap follows it instead of staying at the 100% value.
      {
        const { wrapper } = await openPage(1600, 400, 1.6);
        expect(card().getAttribute("data-side")).toBe("right");
        expect(popperTransform()).toBe("translate(1001px, 100px)");
        wrapper.unmount();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
