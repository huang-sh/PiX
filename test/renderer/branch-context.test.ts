import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BranchContextPanel from "../../src/renderer/features/branch-context/BranchContextPanel.vue";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSessionStore } from "../../src/renderer/stores/session";
import { i18n } from "../../src/renderer/i18n";
import { projectSession } from "../../src/shared/session";
import type { RawSessionEntry, SessionSnapshot } from "../../src/shared/types";

it("shows localized context-status icons without changing history and clears them on branch switches", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useLayoutStore().layout.collapsed.chat = false;
  const session = useSessionStore();
  const entries: RawSessionEntry[] = [
    { id: "u", parentId: null, type: "message", timestamp: "1", message: { role: "user", content: "original prompt" } },
    {
      id: "a",
      parentId: "u",
      type: "message",
      timestamp: "2",
      message: { role: "assistant", content: "original answer" },
    },
    {
      id: "t",
      parentId: "a",
      type: "message",
      timestamp: "3",
      message: {
        role: "toolResult",
        toolName: "read",
        content: "original tool output",
        durationMs: 3100,
        nestedCalls: { complete: true, calls: [{ id: "child", name: "write", status: "ok", durationMs: 456 }] },
      },
    },
    { id: "A", parentId: "t", type: "message", timestamp: "4", message: { role: "user", content: "branch A" } },
    { id: "omit", parentId: "A", type: "context_edit", timestamp: "5", targetId: "u", replacement: null },
    {
      id: "edit",
      parentId: "omit",
      type: "context_edit",
      timestamp: "6",
      targetId: "a",
      replacement: { content: "changed input" },
    },
    { id: "tool", parentId: "edit", type: "context_edit", timestamp: "7", targetId: "t", replacement: null },
    { id: "B", parentId: "t", type: "message", timestamp: "8", message: { role: "user", content: "branch B" } },
  ];
  session.applySnapshot({
    session: { path: "s" },
    entries,
    projection: projectSession(entries, "tool"),
    runtime: { available: true, isStreaming: false },
  } as SessionSnapshot);
  session.focusedNode = "turn:A";
  const locale = i18n.global.locale.value;
  i18n.global.locale.value = "zh-CN";
  const wrapper = mount(BranchContextPanel, {
    global: { plugins: [pinia, i18n], stubs: { MarkdownRenderer: true, PromptComposer: true } },
  });
  try {
    expect(wrapper.get('[role="log"]').attributes("aria-label")).toBe("对话");
    expect(wrapper.get("[data-slot=message][data-align=end] [data-slot=bubble-content]").text()).toBe(
      "original prompt",
    );
    const excluded = wrapper.get('.branch-message.user [data-context-status="excluded"]');
    expect(excluded.attributes("aria-label")).toBe("已从模型上下文排除");
    expect(excluded.attributes("title")).toBeUndefined();
    expect(excluded.attributes("tabindex")).toBe("0");
    expect(wrapper.get('.final-response [data-context-status="modified"]').attributes("aria-label")).toBe(
      "模型接收内容已调整",
    );
    expect(wrapper.get(".final-response markdown-renderer-stub").attributes("content")).toBe("original answer");
    await wrapper.get(".branch-message.user .copy-button").trigger("click");
    expect(vi.mocked(window.pix!.copy!)).toHaveBeenLastCalledWith("original prompt");
    const process = wrapper.get(".agent-process");
    await process.get("[data-slot=collapsible-trigger]").trigger("click");
    expect(wrapper.get('.process-tool [data-context-status="excluded"]').attributes("aria-label")).toBe(
      "已从模型上下文排除",
    );
    expect(wrapper.get(".process-tool > [data-slot=trace-collapsible-trigger] .tool-duration").text()).toBe("3.1 秒");
    await wrapper.get(".process-tool > [data-slot=trace-collapsible-trigger]").trigger("click");
    expect(wrapper.get(".nested-tools .tool-duration").text()).toBe("456 毫秒");
    i18n.global.locale.value = "en";
    await flushPromises();
    expect(excluded.attributes("aria-label")).toBe("Excluded from model context");
    await session.selectNode("turn:B");
    await flushPromises();
    expect(wrapper.find(".context-status").exists()).toBe(false);
    await session.selectNode("turn:A");
    await flushPromises();
    expect(wrapper.find(".context-status").exists()).toBe(true);
  } finally {
    wrapper.unmount();
    i18n.global.locale.value = locale;
  }
});

it("preserves focus when switching modes, and focuses an explicitly reopened Canvas chat", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const layout = useLayoutStore();
  layout.layout.collapsed.chat = false;
  useSessionStore().applySnapshot({
    session: { path: "focus", id: "focus" },
    entries: [],
    projection: projectSession([], null),
    runtime: { available: true, isStreaming: false },
  } as SessionSnapshot);
  const wrapper = mount(BranchContextPanel, {
    attachTo: document.body,
    global: {
      plugins: [pinia, i18n],
      stubs: { MarkdownRenderer: true },
    },
  });
  const other = document.createElement("button");
  document.body.append(other);
  try {
    await wrapper.get(".composer-collapsed").trigger("click");
    await flushPromises();
    const editor = wrapper.get("textarea").element;
    expect(document.activeElement).toBe(editor);
    layout.mode = "pixie";
    await flushPromises();
    other.focus();
    layout.mode = "canvas";
    await flushPromises();
    expect(document.activeElement).toBe(other);
    expect(layout.layout.collapsed.chat).toBe(false);
    await layout.setCollapsed("chat", true);
    await flushPromises();
    await layout.setCollapsed("chat", false);
    await flushPromises();
    expect(document.activeElement).toBe(editor);
  } finally {
    wrapper.unmount();
    other.remove();
  }
});

describe("BranchContextPanel streaming scroll", () => {
  it("keeps missing-stream runs visibly running and recovers output across node switches", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().layout.collapsed.chat = false;
    const session = useSessionStore();
    const entries: RawSessionEntry[] = [
      {
        id: "u",
        parentId: null,
        type: "message",
        timestamp: "2026-01-01",
        message: { role: "user", content: "running prompt" },
      },
      {
        id: "a",
        parentId: "u",
        type: "message",
        timestamp: "2026-01-01",
        message: { role: "assistant", content: [{ type: "text", text: "saved intermediate reply" }] },
      },
      {
        id: "t",
        parentId: "a",
        type: "message",
        timestamp: "2026-01-01",
        message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "saved tool output" }] },
      },
      {
        id: "other",
        parentId: null,
        type: "message",
        timestamp: "2026-01-01",
        message: { role: "user", content: "other branch" },
      },
    ];
    const snapshot = {
      session: { path: "s", id: "s" },
      entries,
      projection: projectSession(entries, "other"),
      runtime: { available: true, isStreaming: false },
      graph: {
        id: "s",
        epoch: "e",
        revision: 1,
        runs: [{ branchId: "A", runId: "a1", nodeId: "turn:u", status: "running" }],
      },
    } as SessionSnapshot;
    session.applySnapshot(snapshot);
    session.focusedNode = "turn:u";
    const wrapper = mount(BranchContextPanel, {
      global: { plugins: [pinia, i18n], stubs: { MarkdownRenderer: true, PromptComposer: true } },
    });
    const scope = { graphId: "s", branchId: "A", runId: "a1" };
    try {
      expect(wrapper.text()).not.toContain("Worked");
      expect(wrapper.find('.process-item.waiting[role="status"]').text()).toContain("Running");
      expect(wrapper.find(".final-response").exists()).toBe(false);
      await session.selectNode("turn:other");
      await flushPromises();
      session.onAgentEvent({
        ...scope,
        type: "message_update",
        message: { role: "assistant", content: [{ type: "text", text: "recovered live output" }] },
      });
      await session.selectNode("turn:u");
      await flushPromises();
      expect(wrapper.find(".agent-process.live").exists()).toBe(true);
      const contents = wrapper.findAllComponents({ name: "MarkdownRenderer" }).map((c) => c.props("content"));
      expect(contents).toContain("saved intermediate reply");
      expect(contents).toContain("recovered live output");
      const settled = {
        ...snapshot,
        graph: { ...snapshot.graph!, revision: 2, runs: [{ ...snapshot.graph!.runs[0]!, status: "idle" as const }] },
      };
      session.applySnapshot(settled);
      await flushPromises();
      expect(wrapper.find(".agent-process.live").exists()).toBe(false);
      expect(wrapper.find(".final-response").exists()).toBe(true);
      expect(wrapper.text()).toContain("Worked");
    } finally {
      wrapper.unmount();
    }
  });
  it("does not render hidden live output and shows the latest state when reopened", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const layout = useLayoutStore();
    const session = useSessionStore();
    session.onAgentEvent({ type: "agent_start" });
    session.onAgentEvent({
      type: "message_start",
      message: { role: "assistant", content: [{ type: "text", text: "first" }] },
    });
    const wrapper = mount(BranchContextPanel, {
      global: { plugins: [pinia, i18n], stubs: { MarkdownRenderer: true } },
    });
    expect(wrapper.find(".agent-process.live").exists()).toBe(false);
    session.onAgentEvent({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "latest" }] },
    });
    await flushPromises();
    expect(wrapper.find(".agent-process.live").exists()).toBe(false);
    layout.layout.collapsed.chat = false;
    await flushPromises();
    expect(wrapper.find(".agent-process.live").exists()).toBe(true);
    expect(wrapper.findComponent({ name: "MarkdownRenderer" }).props("content")).toBe("latest");
    layout.layout.collapsed.chat = true;
    await flushPromises();
    expect(wrapper.find(".agent-process.live").exists()).toBe(false);
    wrapper.unmount();
  });
  it("bounds the live DOM, expands on demand, and retains full activity and tool results", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().layout.collapsed.chat = false;
    const session = useSessionStore();
    session.onAgentEvent({ type: "agent_start" });
    session.onAgentEvent({ type: "tool_execution_start", toolCallId: "read", toolName: "read" });
    session.onAgentEvent({
      type: "tool_execution_end",
      toolCallId: "read",
      durationMs: 1337,
      result: { content: [{ text: "tool".repeat(20000) }] },
    });
    session.onAgentEvent({
      type: "message_start",
      message: { role: "assistant", content: [{ type: "text", text: "a".repeat(100000) }] },
    });
    const wrapper = mount(BranchContextPanel, {
      global: { plugins: [pinia, i18n], stubs: { MarkdownRenderer: true } },
    });
    expect(wrapper.find(".process-tool pre").exists()).toBe(false);
    expect(wrapper.get(".process-tool > [data-slot=trace-collapsible-trigger] .tool-duration").text()).toBe("1.3s");
    expect(wrapper.findComponent({ name: "MarkdownRenderer" }).props("content")).toHaveLength(32768);
    expect(session.activity!.items.at(-1)!.text).toHaveLength(100000);
    await wrapper.get(".agent-process.live .assistant .copy-button").trigger("click");
    expect(vi.mocked(window.pix!.copy!)).toHaveBeenLastCalledWith("a".repeat(100000));
    await wrapper.get(".agent-process.live .load-earlier-turns").trigger("click");
    expect(wrapper.findComponent({ name: "MarkdownRenderer" }).props("content")).toHaveLength(65536);
    const tool = wrapper.get(".process-tool");
    await tool.get("[data-slot=trace-collapsible-trigger]").trigger("click");
    expect(wrapper.get(".process-tool pre").text()).toHaveLength(80000);
    wrapper.unmount();
  });
  it("stops following output after the user scrolls up", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().layout.collapsed.chat = false;
    const session = useSessionStore();
    session.onAgentEvent({ type: "agent_start" });
    session.onAgentEvent({
      type: "message_start",
      message: { role: "assistant", content: [{ type: "text", text: "a" }] },
    });
    const wrapper = mount(BranchContextPanel, { global: { plugins: [pinia, i18n] } });
    const messages = wrapper.get(".branch-messages").element as HTMLElement;
    Object.defineProperties(messages, {
      scrollHeight: { value: 1000 },
      clientHeight: { value: 500 },
    });

    messages.scrollTop = 400;
    await wrapper.get(".branch-messages").trigger("scroll");
    session.onAgentEvent({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "ab" }] },
    });
    await flushPromises();

    expect(messages.scrollTop).toBe(400);
  });

  it("resumes following when a node submits a new prompt", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().layout.collapsed.chat = false;
    const session = useSessionStore();
    session.applySnapshot({
      session: { path: "scroll.jsonl" },
      entries: [],
      projection: projectSession([], null),
      runtime: { available: true },
    } as SessionSnapshot);
    const wrapper = mount(BranchContextPanel, { global: { plugins: [pinia, i18n] } });
    const messages = wrapper.get(".branch-messages").element as HTMLElement;
    Object.defineProperties(messages, {
      scrollHeight: { value: 1000 },
      clientHeight: { value: 500 },
    });

    messages.scrollTop = 100;
    await wrapper.get(".branch-messages").trigger("scroll");
    session.pendingPrompts["pending:1"] = {
      projectId: session.activeProjectId,
      sessionPath: session.current!.session.path,
      message: {
        entryId: "pending:1",
        turnId: "pending:1",
        role: "user",
        text: "new question",
        timestamp: new Date().toISOString(),
      },
      knownEntryIds: [],
      targetNodeId: null,
    };
    await flushPromises();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    expect(messages.scrollTop).toBe(1000);
  });
});

describe("BranchContextPanel content-growth follow", () => {
  // Typewriter/smooth-streaming markdown grows the DOM across several frames
  // after each store event; only content-height observation (not store events)
  // can keep the view pinned to the live output. Drive the observer directly.
  class ResizeObserverStub {
    static instances: ResizeObserverStub[] = [];
    callback: ResizeObserverCallback;
    targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      ResizeObserverStub.instances.push(this);
    }
    observe(target: Element) {
      this.targets.add(target);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }

  function grow(wrapper: ReturnType<typeof mount>) {
    const inner = wrapper.get(".branch-messages-inner").element;
    for (const observer of ResizeObserverStub.instances)
      if (observer.targets.has(inner)) observer.callback([], observer as unknown as ResizeObserver);
  }

  async function settle() {
    await flushPromises();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }

  beforeEach(() => {
    ResizeObserverStub.instances = [];
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function mountStreaming() {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().layout.collapsed.chat = false;
    const session = useSessionStore();
    session.onAgentEvent({ type: "agent_start" });
    session.onAgentEvent({
      type: "message_start",
      message: { role: "assistant", content: [{ type: "text", text: "stream" }] },
    });
    const wrapper = mount(BranchContextPanel, {
      global: { plugins: [pinia, i18n], stubs: { MarkdownRenderer: true } },
    });
    const messages = wrapper.get(".branch-messages").element as HTMLElement;
    let height = 1000;
    Object.defineProperties(messages, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, get: () => 500 },
    });
    return {
      wrapper,
      messages,
      growHeight: (value: number) => {
        height = value;
      },
    };
  }

  it("re-pins the bottom as streaming content grows the DOM", async () => {
    const { wrapper, messages, growHeight } = await mountStreaming();
    growHeight(1000);
    grow(wrapper);
    await settle();
    expect(messages.scrollTop).toBe(1000); // pinned at the old bottom after mount
    growHeight(1400);
    grow(wrapper);
    await settle();
    expect(messages.scrollTop).toBe(1400); // followed the growth to the new bottom
    wrapper.unmount();
  });

  it("stops following content growth after the user scrolls up", async () => {
    const { wrapper, messages, growHeight } = await mountStreaming();
    await settle();
    messages.scrollTop = 100;
    await wrapper.get(".branch-messages").trigger("scroll");
    growHeight(1600);
    grow(wrapper);
    await settle();
    expect(messages.scrollTop).toBe(100);
    wrapper.unmount();
  });

  it("keeps following when a programmatic scroll event arrives after more content", async () => {
    const { wrapper, messages, growHeight } = await mountStreaming();
    growHeight(1000);
    grow(wrapper);
    await settle();
    expect(messages.scrollTop).toBe(1000);
    growHeight(1400);
    await wrapper.get(".branch-messages").trigger("scroll");
    grow(wrapper);
    await settle();
    expect(messages.scrollTop).toBe(1400);
    wrapper.unmount();
  });
});

describe("BranchContextPanel model failures", () => {
  const failure =
    '401: {"message":"Authentication Fails, Your api key: ****20e8 is invalid","type":"authentication_error"}';

  it("renders a saved failed reply as an error bubble", () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().layout.collapsed.chat = false;
    const session = useSessionStore();
    const entries: RawSessionEntry[] = [
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-09-03T17:31:08Z",
        message: { role: "user", content: "hello" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-09-03T17:31:09Z",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: failure },
      },
    ];
    session.current = {
      session: { id: "s", path: "s.jsonl", cwd: ".", created: "", modified: "", messageCount: 2, firstMessage: "" },
      entries,
      projection: projectSession(entries, "a1"),
      runtime: { isStreaming: false },
    } as unknown as SessionSnapshot;

    const wrapper = mount(BranchContextPanel, { global: { plugins: [pinia, i18n] } });

    expect(wrapper.get(".error-response [role=alert]").text()).toBe(
      "401: Authentication Fails, Your api key: ****20e8 is invalid",
    );
    expect(wrapper.find(".final-response").exists()).toBe(false);
  });

  it("surfaces live failures while the agent is streaming", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().layout.collapsed.chat = false;
    const session = useSessionStore();
    session.onAgentEvent({ type: "agent_start" });
    session.onAgentEvent({ type: "message_start", message: { role: "assistant", content: [] } });
    session.onAgentEvent({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "error", errorMessage: failure },
    });
    const wrapper = mount(BranchContextPanel, { global: { plugins: [pinia, i18n] } });
    await flushPromises();

    expect(wrapper.get("[data-slot=alert]").text()).toBe(
      "401: Authentication Fails, Your api key: ****20e8 is invalid",
    );
  });

  it("renders a failed final reply even when earlier replies had text", () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().layout.collapsed.chat = false;
    const session = useSessionStore();
    const entries: RawSessionEntry[] = [
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-09-03T17:31:08Z",
        message: { role: "user", content: "finish it" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-09-03T17:31:09Z",
        message: { role: "assistant", content: [{ type: "text", text: "Let me add an end-to-end check" }] },
      },
      {
        type: "message",
        id: "a2",
        parentId: "a1",
        timestamp: "2026-09-03T17:31:11Z",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: failure },
      },
    ];
    session.current = {
      session: { id: "s", path: "s.jsonl", cwd: ".", created: "", modified: "", messageCount: 3, firstMessage: "" },
      entries,
      projection: projectSession(entries, "a2"),
      runtime: { isStreaming: false },
    } as unknown as SessionSnapshot;

    const wrapper = mount(BranchContextPanel, {
      global: { plugins: [pinia, i18n], stubs: { MarkdownRenderer: true } },
    });

    // Earlier text in the turn belongs to the process, never to the answer.
    expect(wrapper.get(".error-response [role=alert]").text()).toBe(
      "401: Authentication Fails, Your api key: ****20e8 is invalid",
    );
    expect(wrapper.find(".final-response").exists()).toBe(false);
    wrapper.unmount();
  });

  it("shows a reply cut off mid-stream together with its failure", () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().layout.collapsed.chat = false;
    const session = useSessionStore();
    const entries: RawSessionEntry[] = [
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-09-03T17:31:08Z",
        message: { role: "user", content: "finish it" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-09-03T17:31:09Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "half an answer" }],
          stopReason: "error",
          errorMessage: "Connection closed by proxy server before the response completed",
        },
      },
    ];
    session.current = {
      session: { id: "s", path: "s.jsonl", cwd: ".", created: "", modified: "", messageCount: 2, firstMessage: "" },
      entries,
      projection: projectSession(entries, "a1"),
      runtime: { isStreaming: false },
    } as unknown as SessionSnapshot;

    const wrapper = mount(BranchContextPanel, {
      global: { plugins: [pinia, i18n], stubs: { MarkdownRenderer: true } },
    });

    // A truncated partial is progress, not the turn's answer.
    expect(wrapper.get(".error-response [role=alert]").text()).toBe(
      "Connection closed by proxy server before the response completed",
    );
    expect(wrapper.get(".progress-response").findComponent({ name: "MarkdownRenderer" }).props("content")).toBe(
      "half an answer",
    );
    expect(wrapper.find(".final-response").exists()).toBe(false);
    wrapper.unmount();
  });
});
describe("BranchContextPanel process summary", () => {
  it.each([
    { calls: 11, text: "", thinking: "", steps: 11 },
    { calls: 1, text: "", thinking: "", steps: 1 },
    { calls: 1, text: "checking", thinking: "considering", steps: 3 },
  ])("counts $steps visible process rows for $calls tool calls", async ({ calls, text, thinking, steps }) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useLayoutStore().layout.collapsed.chat = false;
    const session = useSessionStore();
    const timestamp = "2026-09-03T17:31:08Z";
    const entries: RawSessionEntry[] = [
      { type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "run it" } },
    ];
    for (let i = 0; i < calls; i++) {
      entries.push({
        type: "message",
        id: `call-${i}`,
        parentId: entries.at(-1)!.id,
        timestamp,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: text + "\nTool: read" },
            { type: "thinking", thinking },
            { type: "toolCall", id: `tool-${i}`, name: "read", arguments: { path: "README.md" } },
          ],
        },
      });
      entries.push({
        type: "message",
        id: `result-${i}`,
        parentId: `call-${i}`,
        timestamp,
        message: { role: "toolResult", toolCallId: `tool-${i}`, toolName: "read", content: "ok" },
      });
    }
    entries.push({
      type: "message",
      id: "a2",
      parentId: entries.at(-1)!.id,
      timestamp,
      message: { role: "assistant", content: [{ type: "text", text: "all good" }] },
    });
    session.current = {
      session: { id: "s", path: "s.jsonl", cwd: ".", created: "", modified: "", messageCount: 4, firstMessage: "" },
      entries,
      projection: projectSession(entries, "a2"),
      runtime: { isStreaming: false },
    } as unknown as SessionSnapshot;

    const wrapper = mount(BranchContextPanel, { global: { plugins: [pinia, i18n] } });

    const summary = wrapper.get(".agent-process:not(.live) > [data-slot=collapsible-trigger]");
    expect(summary.find(".lucide-brain").exists()).toBe(false);
    expect(summary.find(".lucide-chevron-right").exists()).toBe(true);
    expect(summary.text()).toMatch(steps === 1 ? /1 step$/ : new RegExp(`${steps} steps$`));
    const disclosure = wrapper.get(".agent-process");
    await disclosure.get("[data-slot=collapsible-trigger]").trigger("click");
    expect(disclosure.findAll(".process-items > .process-item")).toHaveLength(steps);
  });
});
