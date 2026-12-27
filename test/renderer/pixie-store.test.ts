import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectSession } from "../../src/shared/session";
import type { RawSessionEntry, RuntimeModel, SessionSnapshot, SettingsBundle } from "../../src/shared/types";
import { desktop } from "../../src/renderer/api";
import { usePixieStore } from "../../src/renderer/stores/pixie";
import { useSettingsStore } from "../../src/renderer/stores/settings";

const entries = (): RawSessionEntry[] => [
  {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp: "2026-09-18T10:00:00Z",
    message: { role: "user", content: "hello" },
  },
  {
    type: "message",
    id: "a1",
    parentId: "u1",
    timestamp: "2026-09-18T10:00:01Z",
    message: { role: "assistant", content: "hi" },
  },
];

// The settled reply carries the sent turn under its own new entry ids.
function snapshot(leafId: string, streaming = false, withSentTurn = false): SessionSnapshot {
  const list = [
    ...entries(),
    ...(withSentTurn
      ? ([
          {
            type: "message",
            id: "u2",
            parentId: "a1",
            timestamp: "2026-09-18T10:01:00Z",
            message: { role: "user", content: "hello again" },
          },
          {
            type: "message",
            id: "a2",
            parentId: "u2",
            timestamp: "2026-09-18T10:01:01Z",
            message: { role: "assistant", content: "answer" },
          },
        ] as RawSessionEntry[])
      : []),
  ];
  return {
    session: {
      id: "pixie",
      path: "pixie.jsonl",
      cwd: ".",
      created: "2026-09-18T10:00:00Z",
      modified: "2026-09-18T10:00:00Z",
      messageCount: list.length,
      firstMessage: "hello",
    },
    entries: list,
    projection: projectSession(list, leafId),
    runtime: { isStreaming: streaming } as SessionSnapshot["runtime"],
  };
}

const model: RuntimeModel = { provider: "test", id: "big", name: "Big" };

describe("pixie store", () => {
  it("publishes background completion history without a pending user send", () => {
    const pixie = usePixieStore();
    pixie.applySnapshot(snapshot("a1"));
    pixie.onEvent({ type: "agent", payload: { type: "agent_start" } });
    pixie.onEvent({ type: "agent", payload: { type: "agent_settled" } });
    pixie.onEvent({ type: "snapshot", payload: snapshot("a2", false, true) });
    expect(pixie.snapshot?.projection.messages.at(-1)?.text).toBe("answer");
    expect(pixie.running).toBe(false);
    expect(pixie.pending).toBeUndefined();
  });

  it("routes an invalid snapshot event to the error strip instead of throwing out of the event pipeline", () => {
    const pixie = usePixieStore();
    expect(() =>
      pixie.onEvent({ type: "snapshot", payload: { nope: true } as unknown as SessionSnapshot }),
    ).not.toThrow();
    expect(pixie.error).toMatch(/invalid session snapshot/i);
  });

  it("ignores a late task list from the previous Pixie conversation", async () => {
    const pixie = usePixieStore();
    const first = snapshot("a1");
    pixie.applySnapshot(first);
    const row = {
      nodeId: "task",
      purpose: "Run checks",
      state: "running",
      revision: 1,
      createdAt: first.session.created,
      updatedAt: first.session.modified,
      destination: {
        canvasId: "B",
        nodeId: "task",
        projectId: "local:/work",
        sessionPath: "/work/task.jsonl",
        purpose: "Run checks",
      },
    } as const;
    let finishEarlier!: () => void;
    const invoke = vi
      .spyOn(desktop, "invoke")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishEarlier = () => resolve({ tasks: [{ ...row, nodeId: "old-task" }] });
          }),
      )
      .mockResolvedValueOnce({ tasks: [row, { ...row, nodeId: "unscoped", destination: undefined }] });
    const earlier = pixie.loadTasks();

    const second = snapshot("b1");
    second.session.id = "another-conversation";
    pixie.applySnapshot(second);
    expect(pixie.tasks).toEqual([]);
    await pixie.loadTasks();
    finishEarlier();
    await earlier;

    expect(invoke).toHaveBeenNthCalledWith(1, "pixie.tasks", { conversationId: first.session.id });
    expect(invoke).toHaveBeenNthCalledWith(2, "pixie.tasks", { conversationId: second.session.id });
    expect(pixie.tasks).toEqual([row]);
    expect(pixie.tasksLoading).toBe(false);
  });

  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => vi.restoreAllMocks());

  it("initializes through pixie.ensure once and retries after a failure", async () => {
    const pixie = usePixieStore();
    let ensureCalls = 0;
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "pixie.ensure" && ++ensureCalls === 1) throw new Error("no pi today");
      return route === "agent.control" ? [model] : snapshot("a1");
    });

    await pixie.ensure();
    expect(pixie.error).toBe("no pi today");
    expect(pixie.snapshot).toBeUndefined();

    await pixie.ensure();
    expect(pixie.error).toBe("");
    expect(pixie.snapshot?.session.path).toBe("pixie.jsonl");
    expect(invoke.mock.calls.filter(([route]) => route === "pixie.ensure")).toHaveLength(2);
  });

  it("initializes without the model catalog; a catalog failure never blocks input", async () => {
    const pixie = usePixieStore();
    vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "agent.control") throw new Error("catalog down");
      return snapshot("a1");
    });

    await pixie.ensure();
    expect(pixie.error).toBe("");
    expect(pixie.snapshot?.session.path).toBe("pixie.jsonl");
    expect(pixie.models).toEqual([]);
  });

  it("sends with Pixie's model and thinking choices and clears the pending turn", async () => {
    const pixie = usePixieStore();
    let settleSend!: (value: SessionSnapshot) => void;
    vi.spyOn(desktop, "invoke").mockImplementation(async (route, input) => {
      if (route === "agent.control") return [model];
      if (route === "pixie.send") {
        expect(input).toEqual({
          text: "hello again",
          expectedSessionId: "pixie",
          provider: "test",
          modelId: "big",
          thinkingLevel: "high",
        });
        return new Promise((resolve) => {
          settleSend = resolve;
        });
      }
      return snapshot("a1");
    });
    await pixie.ensure();
    pixie.model = model;
    pixie.thinking = "high";

    const delivered = pixie.send("hello again");
    await vi.waitFor(() => expect(pixie.pending?.text).toBe("hello again"));
    settleSend(snapshot("a2", false, true));
    expect(await delivered).toBe(true);
    expect(pixie.pending).toBeUndefined();
  });

  it("keeps an earlier conversation's send from clearing the conversation switched into", async () => {
    const pixie = usePixieStore();
    const a = snapshot("a1");
    a.session.id = "a";
    a.session.path = "a.jsonl";
    const b = snapshot("a1");
    b.session.id = "b";
    b.session.path = "b.jsonl";
    let finishA!: (value: SessionSnapshot) => void;
    vi.spyOn(desktop, "invoke").mockImplementation(async (route, input) => {
      if (route === "agent.control") return [model];
      if (route === "pixie.send" && (input as { expectedSessionId?: string }).expectedSessionId === "a")
        return new Promise((resolve) => {
          finishA = resolve;
        });
      if (route === "pixie.switchSession") return b;
      return a;
    });
    await pixie.ensure();

    const sendingA = pixie.send("A is slow");
    await vi.waitFor(() => expect(pixie.pending?.text).toBe("A is slow"));
    await pixie.switchSession("b.jsonl");
    expect(pixie.snapshot?.session.id).toBe("b");
    expect(pixie.pending).toBeUndefined();

    const bPending = {
      text: "B is also running",
      timestamp: new Date().toISOString(),
      knownEntryIds: new Set<string>(),
    };
    pixie.pending = bPending;
    finishA(a);
    expect(await sendingA).toBe(true);
    expect(pixie.snapshot?.session.id).toBe("b");
    expect(pixie.pending?.text).toBe(bPending.text);
  });

  it("checks the foreground on a lost switch reply before allowing another send", async () => {
    const pixie = usePixieStore();
    pixie.applySnapshot(snapshot("a1"));
    const live = snapshot("a1");
    live.session = { ...live.session, id: "b", path: "b.jsonl" };
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "pixie.switchSession") throw new Error("reply lost");
      return live;
    });
    await pixie.switchSession(live.session.path);
    expect(pixie.snapshot?.session.id).toBe("b");
    await pixie.send("here");
    expect(invoke).toHaveBeenCalledWith("pixie.send", { text: "here", expectedSessionId: "b" });
  });

  it("keeps the completed answer when a same-millisecond switch reply repeats the opening broadcast", async () => {
    const pixie = usePixieStore();
    const opening = snapshot("a1", true);
    const answered = snapshot("a2", false, true);
    const reply = Promise.withResolvers<SessionSnapshot>();
    vi.spyOn(desktop, "invoke").mockReturnValueOnce(reply.promise);
    const switching = pixie.switchSession(opening.session.path);
    pixie.onEvent({ type: "snapshot", payload: opening });
    pixie.onEvent({ type: "agent", payload: { type: "agent_settled" } });
    pixie.onEvent({ type: "snapshot", payload: answered });
    reply.resolve(opening);
    await switching;
    expect(pixie.snapshot?.projection.messages.at(-1)?.text).toBe("answer");
    expect(pixie.running).toBe(false);
  });

  it("orders same-tick reads across replies and broadcasts, including a later external switch", async () => {
    const pixie = usePixieStore();
    const read = (id: string, sequence: number, answered = false) => {
      const value = snapshot(answered ? "a2" : "a1", !answered, answered);
      return { ...value, session: { ...value.session, id, path: id }, pixieOrder: { source: "host", sequence } };
    };
    const emit = (value: SessionSnapshot) => pixie.onEvent({ type: "snapshot", payload: value });
    const reply = Promise.withResolvers<SessionSnapshot>();
    const reading = Promise.withResolvers<void>();
    vi.spyOn(desktop, "invoke")
      .mockResolvedValueOnce(read("b", 1))
      .mockImplementationOnce(() => {
        reading.resolve();
        return reply.promise;
      });
    const switches = [pixie.switchSession("b"), pixie.switchSession("c")];
    await reading.promise;
    emit(read("c", 2));
    reply.resolve(read("c", 3, true));
    await Promise.all(switches);
    expect(pixie.running).toBe(false);
    emit(read("c", 2));
    expect(pixie.snapshot?.projection.messages.at(-1)?.text).toBe("answer");
    emit(read("b", 4));
    expect(pixie.snapshot?.session.id).toBe("b");
  });

  it.each(["finished", "streaming", "restarted"])(
    "reconciles a %s answer on the second visit during one switch",
    async (turn) => {
      const pixie = usePixieStore();
      const live = snapshot("a1", true);
      const other = (id: string) => ({ ...snapshot("a1"), session: { ...live.session, id, path: id } });
      pixie.applySnapshot(other("b"));
      const final = turn === "streaming" ? live : snapshot("a2", false, true);
      const emit = (payload: unknown) => pixie.onEvent({ type: "agent", conversationId: live.session.id, payload });
      const message = (type: string, text: string) =>
        emit({ type, message: { role: "assistant", content: [{ type: "text", text }] } });
      const open = (payload: SessionSnapshot) => {
        pixie.onEvent({ type: "snapshot", payload });
        return payload;
      };
      const invoke = vi
        .spyOn(desktop, "invoke")
        .mockReset()
        .mockResolvedValue(final)
        .mockImplementationOnce(async () => {
          message("message_update", "ans");
          void pixie.switchSession("c");
          return open(live);
        })
        .mockImplementationOnce(async () => {
          void pixie.switchSession(live.session.path);
          return open(other("c"));
        })
        .mockImplementationOnce(async () => {
          if (turn === "restarted") {
            emit({ type: "agent_start" });
            message("message_start", "new");
          }
          return open(final);
        });
      await pixie.switchSession(live.session.path);
      expect(invoke.mock.calls.map(([, input]) => input)).toEqual([
        { path: live.session.path },
        { path: "c" },
        { path: live.session.path },
      ]);
      expect(pixie.snapshot?.session.id).toBe(live.session.id);
      if (turn !== "streaming") expect(pixie.snapshot?.projection.messages.at(-1)?.text).toBe("answer");
      if (turn === "finished") {
        expect(pixie.running).toBe(false);
        expect(pixie.activity).toBeUndefined();
        expect(await pixie.send("second")).toBe(true);
        expect(invoke).toHaveBeenLastCalledWith("pixie.send", { expectedSessionId: live.session.id, text: "second" });
      } else {
        expect(pixie.running).toBe(true);
        expect(pixie.activity?.items.map((item) => item.text)).toEqual([turn === "streaming" ? "ans" : "new"]);
        expect(await pixie.send("too soon")).toBe(false);
      }
    },
  );

  it.each(["continued", "review", "early review"])(
    "restores only the current turn when revisiting a live chat: %s",
    async (mode) => {
      const pixie = usePixieStore();
      const a = { ...snapshot("a1", true), pixieTurnId: "first" };
      const b = { ...snapshot("a1"), session: { ...a.session, id: "b", path: "b" } };
      const returning = mode === "continued" ? a : { ...snapshot("a2", true, true), pixieTurnId: "review" };
      const agent = (pixieTurnId: string, type: string, text = "") =>
        pixie.onEvent({
          type: "agent",
          conversationId: a.session.id,
          pixieTurnId,
          payload: { type, message: { role: "assistant", content: [{ type: "text", text }] } },
        });
      pixie.applySnapshot(b);
      vi.spyOn(desktop, "invoke")
        .mockReset()
        .mockImplementationOnce(async () => {
          agent("first", "message_update", "original");
          void pixie.switchSession("b");
          return a;
        })
        .mockImplementationOnce(async () => {
          void pixie.switchSession(a.session.path);
          return b;
        })
        .mockImplementationOnce(async () => {
          if (mode === "early review") agent("review", "message_start", "new");
          if (mode === "continued") agent("first", "agent_start");
          return returning;
        });
      await pixie.switchSession(a.session.path);
      const texts = () => pixie.activity?.items.map((item) => item.text) ?? [];
      expect(pixie.running).toBe(true);
      expect(texts()).toEqual(mode === "continued" ? ["original"] : mode === "early review" ? ["new"] : []);
      if (mode !== "early review") agent(returning.pixieTurnId, "message_start", "new");
      expect(texts()).toEqual(mode === "continued" ? ["original", "new"] : ["new"]);
      expect(await pixie.send("premature")).toBe(false);
      agent(returning.pixieTurnId, "agent_settled");
      pixie.applySnapshot(snapshot("a2", false, true));
      expect(pixie.running).toBe(false);
    },
  );

  it.each(["on return", "after return"])("hands a tool request to history only when projected %s", async (when) => {
    const pixie = usePixieStore();
    const a = { ...snapshot("a1"), pixieTurnId: "run" };
    const b = { ...snapshot("a1"), session: { ...a.session, id: "b", path: "b" } };
    const emit = (payload: unknown) =>
      pixie.onEvent({ type: "agent", conversationId: a.session.id, pixieTurnId: "run", payload });
    const reply = (text: string, call?: string) => ({
      role: "assistant",
      content: [{ type: "text", text }, ...(call ? [{ type: "toolCall", id: call, name: "read" }] : [])],
    });
    const first = reply("same", "first");
    const list = snapshot("a2", true, true).entries;
    list.at(-1)!.message = first;
    const history = (leaf: string) => ({
      ...a,
      entries: list,
      projection: projectSession(list, leaf),
      runtime: { ...a.runtime, isStreaming: true },
    });
    const live = () => pixie.activity?.items.filter((item) => item.kind === "assistant").map((item) => item.text);
    pixie.applySnapshot(a);
    emit({ type: "message_start", message: reply("") });
    emit({ type: "message_end", message: first });
    emit({ type: "tool_execution_end", toolCallId: "first", toolName: "read", result: "ok" });
    expect(live()).toEqual(["same"]);
    vi.spyOn(desktop, "invoke")
      .mockReset()
      .mockResolvedValueOnce(b)
      .mockImplementationOnce(async () => {
        emit({ type: "message_update", message: reply("same") });
        return history(when === "on return" ? "a2" : "u2");
      });
    const opening = pixie.switchSession("b");
    void pixie.switchSession(a.session.path);
    await opening;
    if (when === "after return") {
      expect(live()).toEqual(["same", "same"]);
      emit({ type: "message_end", message: reply("same", "second") });
      emit({ type: "tool_execution_start", toolCallId: "second", toolName: "read" });
      pixie.onEvent({ type: "snapshot", payload: history("a2") });
      expect(pixie.activity?.items.at(-1)).toMatchObject({ kind: "tool", status: "running" });
    }
    expect(pixie.snapshot?.projection.messages.at(-1)).toMatchObject({ entryId: "a2", text: "same" });
    expect(live()).toEqual(["same"]);
    expect(pixie.activity?.items[0]).toMatchObject({ kind: "tool", text: "ok", status: "complete" });
    emit({ type: "message_update", message: reply("same more") });
    expect(live()).toEqual(when === "on return" ? ["same more"] : ["same", "same more"]);
    expect(pixie.running).toBe(true);
  });

  it("preserves a live turn arriving between the target broadcast and its reply", async () => {
    const pixie = usePixieStore();
    pixie.applySnapshot(snapshot("a1"));
    const b = snapshot("a1");
    b.session = { ...b.session, id: "b", path: "b.jsonl" };
    const opening = Promise.withResolvers<SessionSnapshot>();
    vi.spyOn(desktop, "invoke").mockReturnValueOnce(opening.promise);
    const pending = pixie.switchSession(b.session.path);
    pixie.onEvent({ type: "snapshot", payload: b });
    pixie.onEvent({ type: "agent", payload: { type: "agent_start" } });
    opening.resolve(b);
    await pending;
    expect(pixie.snapshot?.session.id).toBe("b");
    expect(pixie.running).toBe(true);
  });

  it("persists explicit composer choices before creating a conversation", async () => {
    const pixie = usePixieStore();
    useSettingsStore().settings = { app: {} } as SettingsBundle;
    const saved = { app: { pixie: {} } } as SettingsBundle;
    const writes: Array<{ patch: unknown; release: () => void }> = [];
    const next = snapshot("a1");
    next.session.id = "next";
    next.runtime.model = model;
    next.runtime.thinkingLevel = "high";
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (route, input) => {
      if (route === "settings.update")
        return new Promise((resolve) =>
          writes.push({
            patch: input,
            release: () => resolve(saved),
          }),
        );
      if (route === "pixie.newSession") return next;
      return snapshot("a1");
    });

    pixie.selectModel(model);
    pixie.selectThinking("high");
    const creating = pixie.newSession();
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(invoke.mock.calls.some(([route]) => route === "pixie.newSession")).toBe(false);
    writes[0]!.release();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    writes[1]!.release();
    await creating;

    expect(writes.map(({ patch }) => patch)).toEqual([
      { scope: "app", patch: { pixie: { lastModel: { provider: "test", id: "big" } } } },
      { scope: "app", patch: { pixie: { lastThinkingLevel: "high" } } },
    ]);
    expect(invoke).toHaveBeenCalledWith("pixie.newSession");
    expect(pixie.model).toBeUndefined();
    expect(pixie.thinking).toBeUndefined();
    expect(pixie.snapshot?.runtime.model).toEqual(model);
    expect(pixie.snapshot?.runtime.thinkingLevel).toBe("high");
  });

  it("clears local overrides when opening another conversation so its saved configuration wins", async () => {
    const pixie = usePixieStore();
    const replacement = snapshot("a1");
    replacement.session.id = "next";
    replacement.runtime.model = { provider: "saved", id: "small", name: "Small" };
    replacement.runtime.thinkingLevel = "low";
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "agent.control") return [model];
      if (route === "pixie.send") return replacement;
      return snapshot("a1");
    });
    await pixie.ensure();
    pixie.model = model;
    pixie.thinking = "high";
    pixie.onEvent({ type: "snapshot", payload: replacement });
    await pixie.send("hello");
    expect(invoke).toHaveBeenCalledWith("pixie.send", { text: "hello", expectedSessionId: "next" });
    expect(pixie.snapshot?.runtime.model?.id).toBe("small");
    expect(pixie.snapshot?.runtime.thinkingLevel).toBe("low");
  });

  it("keeps the draft verdict false and the pending turn gone when the send fails", async () => {
    const pixie = usePixieStore();
    vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "agent.control") return [model];
      if (route === "pixie.send") throw new Error("401");
      return snapshot("a1");
    });
    await pixie.ensure();

    await expect(pixie.send("hello")).resolves.toBe(false);
    expect(pixie.pending).toBeUndefined();
    expect(pixie.error).toBe("401");
  });

  it("tracks activity until a background reply settles while the card is hidden", () => {
    const pixie = usePixieStore();
    pixie.onEvent({ type: "agent", payload: { type: "agent_start" } });
    pixie.onEvent({
      type: "agent",
      payload: {
        type: "message_update",
        message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
      },
    });
    expect(pixie.activity?.active).toBe(true);

    pixie.onEvent({ type: "agent", payload: { type: "agent_settled" } });

    expect(pixie.activity?.active).toBe(false);
  });

  it("refuses a second send while the first is still in flight", async () => {
    const pixie = usePixieStore();
    let settleSend!: (value: SessionSnapshot) => void;
    vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "agent.control") return [model];
      if (route === "pixie.send")
        return new Promise((resolve) => {
          settleSend = resolve;
        });
      return snapshot("a1");
    });
    await pixie.ensure();

    const first = pixie.send("one");
    await vi.waitFor(() => expect(pixie.running).toBe(true));
    await expect(pixie.send("two")).resolves.toBe(false);

    settleSend(snapshot("a1"));
    expect(await first).toBe(true);
  });

  it("retires the working section whichever way the settle/reply race lands", async () => {
    const pixie = usePixieStore();
    vi.spyOn(desktop, "invoke").mockImplementation(async (route) =>
      route === "agent.control" ? [model] : snapshot("a1"),
    );
    await pixie.ensure();
    // A run in flight whose snapshot (from ensure) is not streaming.
    pixie.onEvent({ type: "agent", payload: { type: "agent_start" } });
    pixie.pending = {
      text: "hello again",
      timestamp: "2026-09-18T10:01:00Z",
      knownEntryIds: new Set(["u1", "a1"]),
    };

    // Order 1: the turn's reply snapshot lands before agent_settled.
    pixie.applySnapshot(snapshot("a2", false, true));
    expect(pixie.pending).toBeUndefined();
    expect(pixie.activity?.active).toBe(true); // settle has not landed yet
    pixie.onEvent({ type: "agent", payload: { type: "agent_settled" } });
    expect(pixie.activity).toBeUndefined();
    expect(pixie.running).toBe(false);

    // Order 2: agent_settled lands while the reply is still in flight.
    pixie.onEvent({ type: "agent", payload: { type: "agent_start" } });
    pixie.pending = {
      text: "hello again",
      timestamp: "2026-09-18T10:02:00Z",
      knownEntryIds: new Set(["u1", "a1"]),
    };
    pixie.onEvent({ type: "agent", payload: { type: "agent_settled" } });
    expect(pixie.activity).toBeDefined(); // kept until the turn is in history
    pixie.applySnapshot(snapshot("a2", false, true));
    pixie.pending = undefined;
    pixie.retireSettledActivity();
    expect(pixie.activity).toBeUndefined();
    expect(pixie.running).toBe(false);
  });

  it("refuses a new conversation while a reply is still streaming", async () => {
    const pixie = usePixieStore();
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "agent.control") return [model];
      if (route === "pixie.newSession") return snapshot("a1", false);
      return snapshot("a1", true);
    });
    await pixie.ensure();
    expect(pixie.running).toBe(true);
    invoke.mockClear();

    await pixie.newSession();

    expect(invoke.mock.calls.some(([route]) => route === "pixie.newSession")).toBe(false);
  });

  it("reports a snapshot-less reply as an invalid snapshot, not a TypeError", async () => {
    const pixie = usePixieStore();
    vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "agent.control") return [model];
      // A stale host or substrate mismatch can resolve without a payload.
      return undefined;
    });

    await pixie.ensure();

    expect(pixie.error).toBe("Pixie returned an invalid session snapshot");
    expect(pixie.snapshot).toBeUndefined();
  });

  it("keeps a listing failure inside the sidebar and clears it on the next load", async () => {
    const pixie = usePixieStore();
    vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "pixie.sessions") throw new Error("listing down");
      return route === "agent.control" ? [model] : snapshot("a1");
    });

    await pixie.loadSessions();

    // The conversation itself stays usable: the chat error strip is untouched.
    expect(pixie.sessionsError).toBe("listing down");
    expect(pixie.error).toBe("");

    vi.spyOn(desktop, "invoke").mockImplementation(async (route) =>
      route === "agent.control"
        ? [model]
        : route === "pixie.sessions"
          ? { sessions: [{ ...snapshot("a1").session, active: true }] }
          : snapshot("a1"),
    );
    await pixie.loadSessions();

    expect(pixie.sessionsError).toBe("");
    expect(pixie.sessions).toHaveLength(1);
    expect(pixie.sessions[0]!.active).toBe(true);
  });

  it("keeps the latest sidebar list when an earlier refresh finishes late", async () => {
    const pixie = usePixieStore();
    const row = { ...snapshot("a1").session, active: true };
    let finishEarlier!: () => void;
    vi.spyOn(desktop, "invoke")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishEarlier = () => resolve({ sessions: [] });
          }),
      )
      .mockResolvedValueOnce({ sessions: [row] });

    const earlier = pixie.loadSessions();
    expect(pixie.sessionsLoading).toBe(true);
    await pixie.loadSessions();
    expect(pixie.sessionsLoading).toBe(false);
    finishEarlier();
    await earlier;

    expect(pixie.sessions).toEqual([row]);
  });

  it("renames the live conversation, follows its new name and refreshes the list", async () => {
    const pixie = usePixieStore();
    const live = snapshot("a1");
    pixie.applySnapshot(live);
    const renamed = { ...live, session: { ...live.session, name: "Plans" } };
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "pixie.rename") return renamed;
      expect(route).toBe("pixie.sessions");
      return { sessions: [{ ...renamed.session, tasks: { total: 2, running: 0, attention: 1 } }] };
    });

    await pixie.renameSession(live.session.path, "Plans");

    expect(invoke).toHaveBeenCalledWith("pixie.rename", { path: "pixie.jsonl", name: "Plans" });
    expect(pixie.snapshot?.session.name).toBe("Plans");
    expect(pixie.sessions[0]).toMatchObject({ name: "Plans", tasks: { total: 2, running: 0, attention: 1 } });
  });

  it("renaming an idle conversation only refreshes the list, and a refusal reaches the caller", async () => {
    const pixie = usePixieStore();
    pixie.applySnapshot(snapshot("a1"));
    vi.spyOn(desktop, "invoke").mockImplementation(async (route) =>
      route === "pixie.rename" ? null : { sessions: [{ ...snapshot("a1").session, name: "Idle" }] },
    );

    await pixie.renameSession("/idle.jsonl", "Idle");

    expect(pixie.snapshot?.session.name).toBeUndefined();
    expect(pixie.sessions[0]?.name).toBe("Idle");

    vi.spyOn(desktop, "invoke").mockRejectedValue(new Error("Pixie is changing conversations"));
    await expect(pixie.renameSession("/idle.jsonl", "Again")).rejects.toThrow("changing conversations");
  });

  it("deleting a conversation follows the worker to the fresh one it starts", async () => {
    const pixie = usePixieStore();
    pixie.applySnapshot(snapshot("a1"));
    const fresh = snapshot("a1");
    fresh.session.id = "fresh-conversation";
    const invoke = vi
      .spyOn(desktop, "invoke")
      .mockImplementation(async (route) => (route === "pixie.delete" ? { snapshot: fresh } : { sessions: [] }));

    await pixie.deleteSession("pixie.jsonl", "listed");

    expect(invoke).toHaveBeenCalledWith("pixie.delete", {
      path: "pixie.jsonl",
      confirmed: true,
      deleteToken: "listed",
    });
    expect(pixie.snapshot?.session.id).toBe("fresh-conversation");
    expect(pixie.sessions).toEqual([]);

    // A confirmation the host declined leaves the open conversation as it is.
    vi.spyOn(desktop, "invoke").mockResolvedValue({ cancelled: true });
    await pixie.deleteSession("pixie.jsonl", "listed");
    expect(pixie.snapshot?.session.id).toBe("fresh-conversation");
  });

  it("does not apply a late deletion reply over a newer conversation", async () => {
    const pixie = usePixieStore();
    pixie.applySnapshot(snapshot("old"));
    const next = snapshot("next");
    next.session.id = "selected";
    vi.spyOn(desktop, "invoke").mockImplementation(async (route) =>
      route === "pixie.delete" ? { snapshot: snapshot("stale") } : { sessions: [] },
    );
    const deleting = pixie.deleteSession("pixie.jsonl", "listed");
    pixie.applySnapshot(next);
    await deleting;
    expect(pixie.snapshot?.session.id).toBe("selected");
  });

  it("pins and archives through the library and shows the marks on the refreshed list", async () => {
    const pixie = usePixieStore();
    const row = snapshot("a1").session;
    const marks: { pinned?: boolean; archived?: boolean } = {};
    const invoke = vi.spyOn(desktop, "invoke").mockImplementation(async (route) => {
      if (route === "library.pin") marks.pinned = true;
      if (route === "library.archiveSession") marks.archived = true;
      return { sessions: [{ ...row, ...marks }] };
    });
    invoke.mockClear();

    await pixie.pinSession("pixie.jsonl", true);
    // Each mark is confirmed by a fresh list.
    expect(invoke.mock.calls).toEqual([["library.pin", { path: "pixie.jsonl", pinned: true }], ["pixie.sessions"]]);
    expect(pixie.sessions[0]).toMatchObject({ pinned: true });
    expect(pixie.sessions[0]).not.toHaveProperty("archived");

    await pixie.archiveSession("pixie.jsonl", true);
    expect(invoke.mock.calls.slice(2)).toEqual([
      ["library.archiveSession", { path: "pixie.jsonl", archived: true }],
      ["pixie.sessions"],
    ]);
    expect(pixie.sessions[0]).toMatchObject({ pinned: true, archived: true });
  });
});
