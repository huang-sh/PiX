import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dom, ResizeObserverStub } from "./dom";
import { projectSession } from "../../src/shared/session";
import type {
  ProjectGroup,
  ProjectInfo,
  RawSessionEntry,
  SessionSnapshot,
  SettingsBundle,
} from "../../src/shared/types";
import { desktop } from "../../src/renderer/api";
import BranchContextPanel from "../../src/renderer/features/branch-context/BranchContextPanel.vue";
import { i18n } from "../../src/renderer/i18n";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import { useSessionStore } from "../../src/renderer/stores/session";

const first: RawSessionEntry[] = [
  {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp: "2026-09-02T10:00:00Z",
    message: { role: "user", content: "first" },
  },
  {
    type: "message",
    id: "a1",
    parentId: "u1",
    timestamp: "2026-09-02T10:00:01Z",
    message: { role: "assistant", content: "answer" },
  },
  {
    type: "message",
    id: "u2",
    parentId: "a1",
    timestamp: "2026-09-02T10:00:02Z",
    message: { role: "user", content: "second" },
  },
  {
    type: "message",
    id: "a2",
    parentId: "u2",
    timestamp: "2026-09-02T10:00:03Z",
    message: { role: "assistant", content: "answer two" },
  },
];
const project: ProjectInfo = { name: "PiX", path: "D:/dev/PiX" };

function snapshot(entries: RawSessionEntry[], leafId: string): SessionSnapshot {
  return {
    session: {
      id: "session",
      path: "session.jsonl",
      cwd: ".",
      created: "2026-09-02T10:00:00Z",
      modified: "2026-09-02T10:00:00Z",
      messageCount: entries.length,
      firstMessage: "first",
    },
    entries,
    projection: projectSession(entries, leafId),
    runtime: {
      isStreaming: false,
      available: true,
      model: { provider: "openai", id: "gpt-5.4", reasoning: true },
      thinkingLevel: "high",
    } as SessionSnapshot["runtime"],
  };
}

function hydrate(session: ReturnType<typeof useSessionStore>, current: SessionSnapshot) {
  const projects: ProjectGroup[] = [
    {
      id: `local:${project.path}`,
      project,
      sessions: [],
      lastOpened: "2026-09-03T00:00:00Z",
      connected: true,
    },
  ];
  session.hydrate(project, [], projects, current);
}

async function mountComposer(invoke: ReturnType<typeof vi.spyOn>) {
  const session = useSessionStore();
  const current = snapshot(first, "a1");
  hydrate(session, current);
  session.focusedNode = "turn:u1";
  const panel = mount(BranchContextPanel, { global: { plugins: [i18n], attachTo: document.body } });

  // Collapsed by default: only the slim toggle bar, no editor.
  expect(panel.find(".composer-collapsed").exists()).toBe(true);
  expect(panel.find(".prompt-composer").exists()).toBe(false);
  await panel.get(".composer-collapsed").trigger("click");
  expect(panel.find(".prompt-composer").exists()).toBe(true);

  return { session, panel, invoke };
}

function settingsBundle(): SettingsBundle {
  return { app: {}, piGlobal: {}, piProject: {}, effective: {}, paths: {} } as SettingsBundle;
}

function promptCalls(invoke: ReturnType<typeof vi.spyOn>) {
  return invoke.mock.calls
    .filter(([route, input]) => route === "agent.control" && (input as { action?: string }).action === "prompt")
    .map(([, input]) => input);
}

describe("chat panel composer", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("copies user and assistant messages without adding a copy button to the composer", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const copy = vi.spyOn(desktop, "copy");
    const { panel } = await mountComposer(invoke);
    try {
      await panel.get(".branch-message.user .copy-button").trigger("click");
      await flushPromises();
      expect(copy).toHaveBeenLastCalledWith("first");
      expect(panel.get(".branch-message.user .copy-button").attributes("aria-label")).toBe("Copied");
      await panel.get(".final-response .copy-button").trigger("click");
      expect(copy).toHaveBeenLastCalledWith("answer");
      expect(panel.find(".prompt-composer .copy-button").exists()).toBe(false);
      const text = "  草稿 **Markdown**\nsecond line  ";
      await panel.get("textarea").setValue(text);
      expect(panel.find(".prompt-composer .copy-button").exists()).toBe(false);
      expect(panel.get<HTMLTextAreaElement>("textarea").element.value).toBe(text);
      expect(promptCalls(invoke)).toHaveLength(0);
    } finally {
      panel.unmount();
    }
  });

  it("recalls past prompts with the arrow keys", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { panel } = await mountComposer(invoke);
    try {
      const editor = panel.get<HTMLTextAreaElement>(".prompt-composer textarea");
      // Empty box: Up recalls the newest prompt, then walks older.
      await editor.trigger("keydown", { key: "ArrowUp" });
      expect(editor.element.value).toBe("second");
      await editor.trigger("keydown", { key: "ArrowUp" });
      expect(editor.element.value).toBe("first");
      // Oldest reached: Up stays on it.
      await editor.trigger("keydown", { key: "ArrowUp" });
      expect(editor.element.value).toBe("first");
      // Down walks back toward the newest, then past it restores the draft.
      await editor.trigger("keydown", { key: "ArrowDown" });
      expect(editor.element.value).toBe("second");
      await editor.trigger("keydown", { key: "ArrowDown" });
      expect(editor.element.value).toBe("");
      // A non-empty box keeps native arrows — no hijacking caret movement.
      await editor.setValue("draft");
      await editor.trigger("keydown", { key: "ArrowUp" });
      expect(editor.element.value).toBe("draft");
      // Editing a recalled prompt returns to live editing.
      await editor.setValue("");
      await editor.trigger("keydown", { key: "ArrowUp" });
      expect(editor.element.value).toBe("second");
      await editor.setValue("second!");
      await editor.trigger("keydown", { key: "ArrowDown" });
      expect(editor.element.value).toBe("second!");
      expect(promptCalls(invoke)).toHaveLength(0);
    } finally {
      panel.unmount();
    }
  });

  it("recalls the newest prompt first even after a window fetch appends older entries to the pool", async () => {
    // A windowed snapshot carries only the newest turns; a later "show
    // earlier" fetch merges older entries into the entry pool, whose array
    // order then no longer matches the session log. Recall order must come
    // from the main-served history, not from that pool order.
    const turn = (id: string, parent: string | null, role: string, content: string): RawSessionEntry =>
      ({
        type: "message",
        id,
        parentId: parent,
        timestamp: `2026-09-02T10:00:0${id.at(-1)}Z`,
        message: { role, content },
      }) as RawSessionEntry;
    const windowed: RawSessionEntry[] = [
      turn("u1", null, "user", "second"),
      turn("a1", "u1", "assistant", "answer"),
      turn("u2", "a1", "user", "third"),
      turn("a2", "u2", "assistant", "answer two"),
    ];
    const fetched: RawSessionEntry[] = [
      turn("u0", null, "user", "early one"),
      turn("a0", "u0", "assistant", "answer zero"),
    ];
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation((async (route: string) => {
      if (route === "session.prompts") return { prompts: ["third", "second", "early one"] };
      if (route === "session.branchWindow") return { entries: fetched, hasEarlier: false };
      return {} as never;
    }) as never);
    const session = useSessionStore();
    const current = {
      ...snapshot(windowed, "a2"),
      projection: { ...snapshot(windowed, "a2").projection, messagesHasEarlier: true },
    };
    hydrate(session, current);
    session.focusedNode = "turn:u2";
    const panel = mount(BranchContextPanel, { global: { plugins: [i18n], attachTo: document.body } });
    try {
      await panel.get(".composer-collapsed").trigger("click");
      await flushPromises();
      // The paging fetch appends the older page after the window entries.
      await session.fetchWindow("a2", 80, 8 << 20);
      const editor = panel.get<HTMLTextAreaElement>(".prompt-composer textarea");
      await editor.trigger("keydown", { key: "ArrowUp" });
      expect(editor.element.value).toBe("third");
      await editor.trigger("keydown", { key: "ArrowUp" });
      expect(editor.element.value).toBe("second");
      await editor.trigger("keydown", { key: "ArrowUp" });
      expect(editor.element.value).toBe("early one");
    } finally {
      panel.unmount();
    }
  });

  it("keeps the editor usable while streaming and aborts from its separate stop control", async () => {
    // Pi's abort() waits for the agent to go idle before returning, so the
    // control response already carries isStreaming=false — the composer must
    // unlock from that snapshot instead of staying stuck on "Pi is working".
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (_route, input) => {
      if ((input as { action?: string }).action === "abort") {
        const settled = snapshot(first, "a1");
        settled.runtime.isStreaming = false;
        return settled as never;
      }
      return {} as never;
    });
    const { session, panel } = await mountComposer(invoke);
    invoke.mockClear();
    const submit = () => panel.get<HTMLButtonElement>("[data-action=composer-submit]");
    expect(submit().attributes("aria-label")).toContain("Enter to send");

    session.current!.runtime.isStreaming = true;
    await flushPromises();
    expect(panel.find("header .panel-header button").exists()).toBe(false);
    expect(submit().attributes("disabled")).toBeUndefined();
    expect(submit().attributes("aria-label")).toBe("Stop generating");
    expect(panel.get(".prompt-composer textarea").attributes("disabled")).toBeUndefined();

    await submit().trigger("click");
    expect(invoke.mock.calls.filter(([route]) => route === "agent.control").map(([, input]) => input)).toContainEqual({
      action: "abort",
    });
    await flushPromises();
    expect(panel.get(".prompt-composer textarea").attributes("disabled")).toBeUndefined();
    expect(submit().attributes("aria-label")).toContain("Enter to send");
    panel.unmount();
  });

  it("stops the selected branch run from the composer button in graph sessions", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { session, panel } = await mountComposer(invoke);
    invoke.mockClear();
    session.current!.graph = {
      id: "g1",
      revision: 1,
      runs: [{ branchId: "b1", runId: "r1", nodeId: "turn:u1", status: "running" }],
    };
    await flushPromises();

    const stop = panel.get<HTMLButtonElement>("[data-action=composer-submit][data-intent=stop]");
    expect(stop.attributes("aria-label")).toBe("Stop generating");
    await stop.trigger("click");
    expect(invoke.mock.calls.filter(([route]) => route === "agent.control").map(([, input]) => input)).toContainEqual({
      action: "branchAbort",
      branchId: "b1",
      runId: "r1",
    });
    panel.unmount();
  });

  it("stops from the collapsed composer while the branch runs", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const session = useSessionStore();
    hydrate(session, snapshot(first, "a1"));
    session.focusedNode = "turn:u1";
    session.current!.graph = {
      id: "g1",
      revision: 1,
      runs: [{ branchId: "b1", runId: "r1", nodeId: "turn:u1", status: "running" }],
    };
    const panel = mount(BranchContextPanel, { global: { plugins: [i18n], attachTo: document.body } });
    await flushPromises();

    // Collapsed by default: the stop control rides the collapsed composer bar.
    const stop = panel.get("[data-action=composer-stop][data-collapsed]");
    expect(stop.attributes("aria-label")).toBe("Stop generating");
    await stop.trigger("click");
    expect(invoke.mock.calls.filter(([route]) => route === "agent.control").map(([, input]) => input)).toContainEqual({
      action: "branchAbort",
      branchId: "b1",
      runId: "r1",
    });

    // The expand affordance keeps opening the composer.
    await panel.get(".composer-collapsed").trigger("click");
    expect(panel.find(".prompt-composer").exists()).toBe(true);
    panel.unmount();
  });

  it("defaults to Follow-up while generating without a mode selector, then sends normal prompts when idle", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { session, panel } = await mountComposer(invoke);
    invoke.mockClear();
    session.current!.graph = {
      id: "g1",
      revision: 1,
      runs: [{ branchId: "b1", runId: "r1", nodeId: "turn:u1", status: "running" }],
    };
    await flushPromises();
    const textarea = panel.get<HTMLTextAreaElement>(".prompt-composer textarea");

    await textarea.setValue("adjust while running");
    await textarea.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(invoke.mock.calls.filter(([route]) => route === "agent.control").map(([, input]) => input)).toEqual([
      { action: "followUp", text: "adjust while running", graphId: "g1", branchId: "b1", runId: "r1" },
    ]);
    expect(textarea.element.value).toBe("");
    expect(panel.find(".composer-delivery").exists()).toBe(false);
    await textarea.setValue("after this task");
    await panel.get("[data-action=composer-submit]").trigger("click");
    await flushPromises();
    expect(invoke).toHaveBeenLastCalledWith("agent.control", {
      action: "followUp",
      text: "after this task",
      graphId: "g1",
      branchId: "b1",
      runId: "r1",
    });

    session.current!.graph!.runs[0]!.status = "idle";
    session.current!.graph!.runs.push({ branchId: "b2", runId: "r2", nodeId: "turn:u2", status: "running" });
    session.current!.runtime.isStreaming = true;
    await flushPromises();
    await textarea.setValue("continue after finishing");
    await textarea.trigger("keydown", { key: "Enter" });
    await vi.waitFor(() => expect(textarea.element.value).toBe(""));
    expect(invoke.mock.calls.filter(([route]) => route === "agent.control").map(([, input]) => input)).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: "promptAt", text: "continue after finishing" })]),
    );
    panel.unmount();
  });

  it("shows queued messages above the editor and targets Steer and remove at the selected branch", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { session, panel } = await mountComposer(invoke);
    session.current!.graph = {
      id: "g1",
      revision: 1,
      runs: [
        {
          branchId: "b1",
          runId: "r1",
          nodeId: "turn:u1",
          status: "running",
          runtime: {
            ...session.current!.runtime,
            queuedMessages: [
              { id: "q1", kind: "followUp", text: "first pending", imageCount: 1 },
              { id: "q2", kind: "followUp", text: "second pending", imageCount: 0 },
            ],
          },
        },
        {
          branchId: "b2",
          runId: "r2",
          nodeId: "turn:u2",
          status: "running",
          runtime: {
            ...session.current!.runtime,
            queuedMessages: [{ id: "other", kind: "followUp", text: "other branch pending", imageCount: 0 }],
          },
        },
      ],
    };
    await flushPromises();
    try {
      expect(panel.findAll(".composer-queue li")).toHaveLength(2);
      expect(panel.get(".composer-queue").text()).toContain("first pending");
      expect(panel.get(".composer-queue").text()).toContain("1 attached images");
      expect(panel.get(".composer-queue").text()).not.toContain("other branch pending");
      expect(panel.get(".composer-queue").element.nextElementSibling).toBe(panel.get(".prompt-composer").element);
      await panel.get('[data-queued-message="q1"] .composer-queue-steer').trigger("click");
      await flushPromises();
      expect(invoke).toHaveBeenLastCalledWith("agent.control", {
        action: "updateQueuedMessage",
        id: "q1",
        operation: "steer",
        graphId: "g1",
        branchId: "b1",
        runId: "r1",
      });
      await panel.get('[data-queued-message="q2"] .composer-queue-remove').trigger("click");
      await flushPromises();
      expect(invoke).toHaveBeenLastCalledWith("agent.control", {
        action: "updateQueuedMessage",
        id: "q2",
        operation: "remove",
        graphId: "g1",
        branchId: "b1",
        runId: "r1",
      });
    } finally {
      panel.unmount();
    }
  });

  it("restores a rejected Follow-up and keeps the stop control available while submitting", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { session, panel } = await mountComposer(invoke);
    session.current!.runtime.isStreaming = true;
    let reject!: (error: Error) => void;
    invoke.mockImplementation(async (_route, input) => {
      if ((input as { action?: string }).action === "followUp")
        return new Promise((_resolve, fail) => {
          reject = fail;
        });
      return {} as never;
    });
    try {
      await panel.get("textarea").setValue("keep this question");
      expect(panel.find("[data-action=composer-stop],[data-intent=stop]").exists()).toBe(true);
      await panel.get("[data-action=composer-submit]").trigger("click");
      await flushPromises();
      expect(panel.get("[data-action=composer-stop],[data-intent=stop]").attributes("disabled")).toBeUndefined();
      reject(new Error("This task has finished"));
      await flushPromises();
      expect(panel.get<HTMLTextAreaElement>("textarea").element.value).toBe("keep this question");
      expect(panel.get('[role="alert"]').text()).toContain("This task has finished");
    } finally {
      panel.unmount();
    }
  });

  it("starts collapsed, expands, and submits through the same pipeline as typing in a node", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { panel } = await mountComposer(invoke);

    await panel.get(".prompt-composer textarea").setValue("continue from chat");
    const submit = panel.get<HTMLButtonElement>("[data-action=composer-submit]");
    expect(submit.attributes("disabled")).toBeUndefined();
    await submit.trigger("click");
    await vi.waitFor(() => expect(panel.get<HTMLTextAreaElement>(".prompt-composer textarea").element.value).toBe(""));

    expect(invoke.mock.calls.filter(([route]) => route === "agent.control").map(([, input]) => input)).toContainEqual({
      action: "prompt",
      text: "continue from chat",
    });
    panel.unmount();
  });

  it("sends an image-only prompt from the chat panel and shows persisted images", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { panel, session } = await mountComposer(invoke);
    session.models = [{ ...session.current!.runtime.model!, input: ["text", "image"] }];
    await flushPromises();
    invoke.mockClear();
    const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "paste.png", { type: "image/png" });
    await panel.get(".prompt-composer textarea").trigger("paste", { clipboardData: { files: [file] } });
    await vi.waitFor(() => expect(panel.findAll(".composer-images img")).toHaveLength(1));
    await panel.get("[data-action=composer-submit]").trigger("click");
    await flushPromises();
    const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
    expect(promptCalls(invoke)).toContainEqual({ action: "prompt", text: "", images: [image] });
    session.current = snapshot([{ ...first[0], message: { role: "user", content: [image] } }], "u1");
    session.focusedNode = "turn:u1";
    await flushPromises();
    expect(panel.get(".branch-message.user .message-images img").attributes("src")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    panel.unmount();
  });

  it("sends on Enter and reserves Shift+Enter for newlines", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { panel } = await mountComposer(invoke);
    // desktop.invoke is the preloaded window.pix mock, so spy history survives
    // restoreAllMocks between tests; reset it so call counts stay per-test.
    invoke.mockClear();
    const textarea = panel.get<HTMLTextAreaElement>(".prompt-composer textarea");

    await textarea.setValue("via enter");
    await textarea.trigger("keydown", { key: "Enter" });
    await vi.waitFor(() => expect(textarea.element.value).toBe(""));
    expect(promptCalls(invoke)).toContainEqual({ action: "prompt", text: "via enter" });
    await flushPromises();

    await textarea.setValue("line one");
    await textarea.trigger("keydown", { key: "Enter", shiftKey: true });
    await flushPromises();
    expect(textarea.element.value).toBe("line one");
    expect(promptCalls(invoke)).toHaveLength(1);
    panel.unmount();
  });

  it("does not send when Enter confirms an IME composition", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { panel } = await mountComposer(invoke);
    invoke.mockClear();
    const textarea = panel.get<HTMLTextAreaElement>(".prompt-composer textarea");

    await textarea.setValue("中文输入");
    await textarea.trigger("keydown", { key: "Enter", isComposing: true });
    await flushPromises();
    expect(textarea.element.value).toBe("中文输入");
    expect(promptCalls(invoke)).toHaveLength(0);
    panel.unmount();
  });

  it("moves sending to Ctrl+Enter when the enterToSend setting is off", async () => {
    useSettingsStore().settings = { app: { enterToSend: false } } as unknown as SettingsBundle;
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { panel } = await mountComposer(invoke);
    invoke.mockClear();
    const textarea = panel.get<HTMLTextAreaElement>(".prompt-composer textarea");

    await textarea.setValue("controlled");
    await textarea.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(textarea.element.value).toBe("controlled");
    expect(promptCalls(invoke)).toHaveLength(0);

    await textarea.trigger("keydown", { key: "Enter", ctrlKey: true });
    await vi.waitFor(() => expect(textarea.element.value).toBe(""));
    expect(promptCalls(invoke)).toContainEqual({ action: "prompt", text: "controlled" });
    panel.unmount();
  });

  it("clears the editor as soon as delivery starts", async () => {
    let finishDelivery!: () => void;
    const delivery = new Promise<void>((resolve) => {
      finishDelivery = resolve;
    });
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (_route, input) => {
      if ((input as { action?: string }).action === "prompt") await delivery;
      return {} as never;
    });
    const { panel } = await mountComposer(invoke);

    const textarea = panel.get<HTMLTextAreaElement>(".prompt-composer textarea");
    await textarea.setValue("send now");
    void panel.get("[data-action=composer-submit]").trigger("click");
    await vi.waitFor(() => expect(textarea.element.value).toBe(""));

    finishDelivery();
    panel.unmount();
  });

  it("keeps the typed text when delivery fails", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (_route, input) => {
      if ((input as { action?: string }).action === "prompt") throw new Error("send failed");
      return {} as never;
    });
    const { panel } = await mountComposer(invoke);

    const textarea = panel.get<HTMLTextAreaElement>(".prompt-composer textarea");
    await textarea.setValue("retry me");
    await panel.get("[data-action=composer-submit]").trigger("click");
    await vi.waitFor(() => expect(textarea.element.value).toBe("retry me"));
    panel.unmount();
  });

  it("keeps an explicitly picked thinking level across target changes", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { session, panel } = await mountComposer(invoke);
    session.models = [{ provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true }];

    await panel.get('button[data-composer-menu-trigger="model"]').trigger("click");
    await flushPromises();
    const slider = dom('[role="slider"]');
    await slider.trigger("keydown", { key: "ArrowLeft" });
    await slider.trigger("keydown", { key: "ArrowLeft" });
    await flushPromises();
    expect(session.userThinking).toBe("low");
    expect(panel.get('button[data-composer-menu-trigger="model"]').text()).toContain("low");

    // Switching the branch target must not drop the user's pick.
    session.focusedNode = "turn:u2";
    await flushPromises();
    expect(session.userThinking).toBe("low");
    expect(panel.get('button[data-composer-menu-trigger="model"]').text()).toContain("low");
    panel.unmount();
  });

  it("resets the sticky thinking level when the session changes", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { session, panel } = await mountComposer(invoke);
    session.setUserThinking("low");
    expect(session.userThinking).toBe("low");

    const other = snapshot(first, "a2");
    other.session.path = "another.jsonl";
    session.applySnapshot(other);
    expect(session.userThinking).toBeUndefined();
    panel.unmount();
  });

  it("inherits the target thinking level while allowing a local explicit override", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    const { session, panel } = await mountComposer(invoke);
    const current = snapshot(first, "a1");
    current.projection.nodes[0]!.footer = { model: current.runtime.model, thinkingLevel: "low" };
    current.projection.nodes[1]!.footer = { model: current.runtime.model, thinkingLevel: "off" };
    session.applySnapshot(current);
    session.setUserThinking("high");
    session.models = [{ ...current.runtime.model!, thinkingLevels: ["off", "low", "high"] }];
    await flushPromises();
    const thinking = () => panel.get('button[data-composer-menu-trigger="model"]');
    expect(thinking().text()).toContain("low");

    await thinking().trigger("click");
    await flushPromises();
    await dom('[role="slider"]').trigger("keydown", { key: "ArrowRight" });
    await flushPromises();
    expect(thinking().text()).toContain("high");
    const promptAt = vi.spyOn(session, "promptAt").mockResolvedValue(undefined);
    await panel.get(".prompt-composer textarea").setValue("local override");
    await panel.get("[data-action=composer-submit]").trigger("click");
    await flushPromises();
    expect(promptAt).toHaveBeenLastCalledWith(
      "turn:u1",
      "local override",
      current.runtime.model,
      "high",
      undefined,
      undefined,
    );

    session.focusedNode = "turn:u2";
    await flushPromises();
    expect(thinking().text()).toContain("off");
    panel.unmount();
  });

  it("model-driven clamps show locally without polluting the sticky level", async () => {
    const invoke = vi
      .spyOn(desktop, "invoke")
      .mockImplementation(async (route) => (route === "settings.update" ? settingsBundle() : {}) as never);
    const { session, panel } = await mountComposer(invoke);
    session.setUserThinking("high");
    session.models = [
      { provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true },
      { provider: "xai", id: "grok-fast", name: "Grok Fast", reasoning: false },
    ];

    await panel.get('[data-composer-menu-trigger="model"]').trigger("click");
    await flushPromises();
    (document.querySelector('[data-model-provider="xai"]') as HTMLElement).click();
    await flushPromises();
    (document.querySelector('[data-model-id="grok-fast"]') as HTMLElement).click();
    await flushPromises();

    expect(panel.get('button[data-composer-menu-trigger="model"]').text()).toContain("off");
    expect(session.userThinking).toBe("high");
    panel.unmount();
  });

  it("submits with the inherited provider and ID, not the partial model reported in history", async () => {
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
    invoke.mockClear();
    const { session, panel } = await mountComposer(invoke);
    const current = snapshot(
      [
        first[0]!,
        { ...first[1]!, message: { role: "assistant", provider: "openai", model: "gpt-5.4-mini" } },
        first[2]!,
        { ...first[3]!, message: { role: "assistant", model: "other-model" } },
        {
          type: "custom",
          customType: "pix.node-footer",
          id: "footer",
          parentId: "a2",
          timestamp: "5",
          data: { model: { id: "other-model", name: "Other Model" }, thinkingLevel: "high" },
        },
      ],
      "footer",
    );
    session.applySnapshot(current);
    session.focusedNode = "turn:u2";
    await flushPromises();
    const promptAt = vi.spyOn(session, "promptAt").mockResolvedValue(undefined);
    await panel.get(".prompt-composer textarea").setValue("continue");
    await panel.get("[data-action=composer-submit]").trigger("click");
    await flushPromises();
    expect(promptAt).toHaveBeenCalledWith(
      "turn:u2",
      "continue",
      { provider: "openai", id: "gpt-5.4-mini" },
      "high",
      undefined,
      undefined,
    );
    expect(invoke).not.toHaveBeenCalledWith("settings.update", expect.anything());
    panel.unmount();
  });

  it("leaves the default alone while only inheriting a model", async () => {
    const invoke = vi
      .spyOn(desktop, "invoke")
      .mockImplementation(async (route) => (route === "settings.update" ? settingsBundle() : {}) as never);
    invoke.mockClear();
    const { session, panel } = await mountComposer(invoke);
    // The composer shows the model inherited from the target node; nothing is
    // written until the user actually picks one.
    session.models = [
      { provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true },
      { provider: "xai", id: "grok-fast", name: "Grok Fast", reasoning: false },
    ];
    await flushPromises();

    expect(panel.get('[data-composer-menu-trigger="model"]').text()).toContain("gpt-5.4");
    expect(invoke).not.toHaveBeenCalledWith("settings.update", expect.anything());
    panel.unmount();
  });

  it("writes an explicit pick as the profile default new sessions start from", async () => {
    const invoke = vi
      .spyOn(desktop, "invoke")
      .mockImplementation(async (route) => (route === "settings.update" ? settingsBundle() : {}) as never);
    invoke.mockClear();
    const { session, panel } = await mountComposer(invoke);
    session.focusedNode = "turn:u2";
    session.models = [
      { provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true },
      { provider: "xai", id: "grok-fast", name: "Grok Fast", reasoning: false },
    ];

    await panel.get('[data-composer-menu-trigger="model"]').trigger("click");
    await flushPromises();
    (document.querySelector('[data-model-provider="xai"]') as HTMLElement).click();
    await flushPromises();
    (document.querySelector('[data-model-id="grok-fast"]') as HTMLElement).click();
    await flushPromises();

    expect(invoke).toHaveBeenCalledWith("settings.update", {
      scope: "global",
      patch: { defaultProvider: "xai", defaultModel: "grok-fast" },
    });
    panel.unmount();
  });
});
