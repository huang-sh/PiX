import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia, type Pinia } from "pinia";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import GraphPanel from "../../src/renderer/features/graph/GraphPanel.vue";
import { useSessionStore } from "../../src/renderer/stores/session";
import { i18n } from "../../src/renderer/i18n";
import type { SessionSnapshot } from "../../src/shared/types";

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const now = new Date().toISOString();

function snapshot(withTurn: boolean): SessionSnapshot {
  return {
    session: {
      id: "s1",
      path: "C:/tmp/s1.jsonl",
      name: "s1",
      cwd: "C:/tmp",
      created: now,
      modified: now,
      messageCount: withTurn ? 2 : 0,
      firstMessage: "hello",
    },
    entries: withTurn
      ? [
          { type: "user", id: "e1", parentId: null, timestamp: now, text: "hello" },
          { type: "assistant", id: "e2", parentId: "e1", timestamp: now, text: "world" },
        ]
      : [],
    projection: {
      nodes: withTurn
        ? [
            {
              id: "turn-1",
              userEntryId: "e1",
              parentId: null,
              title: "hello",
              preview: "world",
              timestamp: now,
              rawEntryIds: ["e1", "e2"],
              leafEntryId: "e2",
              toolCallCount: 0,
              hasError: false,
              depth: 0,
            },
          ]
        : [],
      edges: [],
      activeBranchNodeIds: withTurn ? ["turn-1"] : [],
      activeBranchEntryIds: withTurn ? ["e1", "e2"] : [],
      messages: [],
      leafId: withTurn ? "e2" : null,
      activeNodeId: withTurn ? "turn-1" : null,
    },
    runtime: {
      available: true,
      model: null,
      thinkingLevel: "off",
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      isRetrying: false,
      autoCompactionEnabled: true,
      autoRetryEnabled: true,
      steeringMode: "all",
      followUpMode: "all",
      pendingMessageCount: 0,
    },
  };
}

// Submitted-but-unprocessed prompts are keyed by their temporary entry id.
let pendingEntryId = `pending:${Date.now()}`;

function setPendingPrompt(targetNodeId: string | null) {
  const session = useSessionStore();
  pendingEntryId = `pending:${Date.now()}`;
  session.pendingPrompts[pendingEntryId] = {
    projectId: session.activeProjectId,
    sessionPath: session.current!.session.path,
    message: {
      entryId: pendingEntryId,
      turnId: pendingEntryId,
      role: "user",
      text: "Next step please",
      timestamp: new Date().toISOString(),
    },
    knownEntryIds: ["e1", "e2"],
    targetNodeId,
    model: { provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true },
    thinkingLevel: "high",
  };
}

function setup(withTurn: boolean): Pinia {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSessionStore().current = snapshot(withTurn);
  return pinia;
}

async function mountPanel(pinia: Pinia) {
  const wrapper = mount(GraphPanel, { global: { plugins: [pinia, i18n] } });
  await flushPromises();
  return wrapper;
}

describe("GraphPanel pending prompt", () => {
  beforeAll(() => {
    globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
  });

  beforeEach(() => {
    i18n.global.locale.value = "en";
  });

  it("replaces the root draft with a running node for a submitted prompt", async () => {
    const pinia = setup(false);
    const wrapper = await mountPanel(pinia);
    expect(wrapper.find(".draft-node").exists()).toBe(true);

    setPendingPrompt(null);
    await flushPromises();

    expect(wrapper.get(".draft-node").isVisible()).toBe(false);
    const running = wrapper.find(`[data-id="${pendingEntryId}"] .prompt-node`);
    expect(running.exists()).toBe(true);
    expect(running.get("strong").text()).toBe("Next step please");
    expect(running.get(".node-running").text()).toContain("Pi is working…");
    expect(running.get(".node-model-value").text()).toBe("GPT-5.4");
    expect(running.get(".model-provider").attributes("style")).toContain("provider-icons/openai.svg");
    expect(running.get(".node-thinking-value").text()).toContain("high");
    // The node cannot be branched from while its own run is in flight.
    expect(running.get(".node-add").attributes("aria-disabled")).toBe("true");
    wrapper.unmount();
  });

  it("does not borrow the current selection for a submission without recorded model settings", async () => {
    const pinia = setup(false);
    const session = useSessionStore();
    session.current!.runtime.model = { provider: "openai", id: "current" };
    session.current!.runtime.thinkingLevel = "high";
    setPendingPrompt(null);
    delete session.pendingPrompts[pendingEntryId]!.model;
    delete session.pendingPrompts[pendingEntryId]!.thinkingLevel;
    const wrapper = await mountPanel(pinia);
    const footer = wrapper.get(".prompt-node .node-footer");
    expect(footer.find(".model-provider").exists()).toBe(false);
    expect(footer.get(".model-label").text()).toBe("—");
    expect(footer.get(".node-thinking-value").text()).toBe("—");
    wrapper.unmount();
  });

  it("replaces an open child draft and blocks branching while pending", async () => {
    const pinia = setup(true);
    const wrapper = await mountPanel(pinia);
    expect(wrapper.find(".draft-node").exists()).toBe(false);

    // Opening the branch composer attaches the draft to the existing node.
    await wrapper.get(`[data-id="turn-1"] .node-add`).trigger("click");
    await flushPromises();
    expect(wrapper.find(".draft-node").exists()).toBe(true);
    expect(wrapper.get(`[data-id="turn-1"] .node-add`).attributes("aria-disabled")).toBe("false");

    setPendingPrompt("turn-1");
    await flushPromises();

    expect(wrapper.get(".draft-node").isVisible()).toBe(false);
    expect(wrapper.find(`[data-id="${pendingEntryId}"] .prompt-node`).exists()).toBe(true);
    expect(wrapper.get(`[data-id="turn-1"] .node-add`).attributes("aria-disabled")).toBe("true");
    wrapper.unmount();
  });

  it("sends graph images through the shared branch path and restores attachments on failure", async () => {
    const pinia = setup(false);
    const session = useSessionStore();
    session.current!.runtime.model = { provider: "local", id: "vision", input: ["text", "image"] };
    let rejectSend!: (error: Error) => void;
    const submit = vi.spyOn(session, "promptAt").mockImplementation(async () => {
      setPendingPrompt(null);
      try {
        await new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        });
      } finally {
        delete session.pendingPrompts[pendingEntryId];
      }
    });
    const wrapper = await mountPanel(pinia);
    const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "graph.png", { type: "image/png" });
    await wrapper.get(".draft-node textarea").trigger("paste", { clipboardData: { files: [file] } });
    await vi.waitFor(() => expect(wrapper.findAll(".composer-images img")).toHaveLength(1));
    await wrapper.get(".draft-node [data-action=composer-submit]").trigger("click");
    await vi.waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0]?.[4]).toEqual([{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }]);
    expect(wrapper.get(".draft-node").isVisible()).toBe(false);
    rejectSend(new Error("retry"));
    await vi.waitFor(() => expect(wrapper.findAll(".composer-images img")).toHaveLength(1));
    expect(wrapper.get(".draft-node").isVisible()).toBe(true);
    wrapper.unmount();
  });

  it("restores the draft when the pending prompt fails to deliver", async () => {
    const pinia = setup(false);
    const session = useSessionStore();
    const wrapper = await mountPanel(pinia);

    await wrapper.get(".draft-node textarea").setValue("Keep this draft");

    setPendingPrompt(null);
    await flushPromises();
    expect(wrapper.get(".draft-node").isVisible()).toBe(false);

    delete session.pendingPrompts[pendingEntryId];
    await flushPromises();
    expect(wrapper.find(".draft-node").exists()).toBe(true);
    expect(wrapper.get<HTMLTextAreaElement>(".draft-node textarea").element.value).toBe("Keep this draft");
    expect(wrapper.find(`[data-id="${pendingEntryId}"]`).exists()).toBe(false);
    wrapper.unmount();
  });
});
