import { flushPromises } from "@vue/test-utils";
import { effectScope, nextTick, type EffectScope } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DelegationDestination, DesktopEvent, SessionSnapshot } from "../../src/shared/types";
import { desktop } from "../../src/renderer/api";
import { useDesktopEvents } from "../../src/renderer/composables/useDesktopEvents";
import { useCanvasStore } from "../../src/renderer/stores/canvas";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useNoticeStore } from "../../src/renderer/stores/notice";
import { usePixieStore } from "../../src/renderer/stores/pixie";
import { useSessionStore } from "../../src/renderer/stores/session";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";

const destination: DelegationDestination = {
  nodeId: "turn:one",
  canvasId: "B",
  projectId: "project-1",
  sessionPath: "/repo/session.jsonl",
  purpose: "Review the login flow",
};
const delegation = (projectId = destination.projectId): DesktopEvent => ({
  type: "pixie",
  payload: {
    type: "delegation",
    payload: { conversationId: "conversation-1", destination: { ...destination, projectId } },
  },
});
const conversation = (id: string) =>
  ({
    session: { id, path: "/repo/session.jsonl" },
    runtime: { available: false },
    projection: { nodes: [] },
  }) as unknown as SessionSnapshot;

let scope: EffectScope;
let events: ReturnType<typeof useDesktopEvents>;
let session: ReturnType<typeof useSessionStore>;
let workspace: ReturnType<typeof useWorkspaceStore>;
let layout: ReturnType<typeof useLayoutStore>;
let notice: ReturnType<typeof useNoticeStore>;
let pixie: ReturnType<typeof usePixieStore>;
let canvas: ReturnType<typeof useCanvasStore>;
const inProject = vi.fn();
const connectionEvent = vi.fn();

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(desktop.invoke).mockReset();
  inProject.mockReset();
  setActivePinia(createPinia());
  session = useSessionStore();
  workspace = useWorkspaceStore();
  layout = useLayoutStore();
  notice = useNoticeStore();
  pixie = usePixieStore();
  canvas = useCanvasStore();
  session.activeProjectId = destination.projectId;
  scope = effectScope();
  events = scope.run(() => useDesktopEvents({ inProject, connectionEvent }))!;
});

afterEach(() => {
  scope.stop();
  notice.dismissNotice();
});

describe("desktop event routing", () => {
  it("answers a canvas request under the same id without navigating for inspection", async () => {
    const handler = vi.fn().mockResolvedValue({ nodeId: "node-1" });
    canvas.register(handler);
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue(undefined as never);
    layout.screen = "settings";

    events.onEvent({ type: "canvas.request", payload: { id: "request-1", command: { action: "inspect" } } });
    await flushPromises();

    expect(layout.screen).toBe("settings");
    expect(handler).toHaveBeenCalledWith({ action: "inspect" }, undefined);
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith("canvas.respond", { id: "request-1", result: { nodeId: "node-1" } });
  });

  it("reports a failed canvas request as the reply's error", async () => {
    canvas.register(vi.fn().mockRejectedValue(new Error("canvas unavailable")));
    const invoke = vi.spyOn(desktop, "invoke").mockResolvedValue(undefined as never);

    events.onEvent({ type: "canvas.request", payload: { id: "request-2", command: { action: "tasks" } } });
    await flushPromises();

    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith("canvas.respond", { id: "request-2", error: "canvas unavailable" });
  });

  it("ignores admissions on a background canvas even in the visible conversation", async () => {
    layout.setMode("pixie");
    pixie.snapshot = conversation("conversation-1");
    session.current = { session: { id: "A", path: "/repo/a.jsonl" }, runtime: { available: false } } as SessionSnapshot;
    session.loading = false;
    const open = vi.spyOn(session, "open");
    events.onEvent(delegation());
    await flushPromises();
    expect(events.pendingDelegation.value).toBeUndefined();
    expect(inProject).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(session.current.session.id).toBe("A");
  });

  it("queues a delegation only while its project is the active one", () => {
    session.current = conversation("B");
    session.loading = false;
    events.onEvent(delegation("another-project"));
    expect(events.pendingDelegation.value).toBeUndefined();

    events.onEvent(delegation());
    expect(events.pendingDelegation.value).toEqual({ conversationId: "conversation-1", destination });
  });

  it("drops a queued delegation when the conversation or the active project moves on", async () => {
    session.current = conversation("B");
    session.loading = false;
    events.onEvent(delegation());
    pixie.snapshot = conversation("conversation-1");
    await nextTick();
    expect(events.pendingDelegation.value).toBeDefined();

    pixie.snapshot = conversation("conversation-2");
    await nextTick();
    expect(events.pendingDelegation.value).toBeUndefined();

    events.onEvent(delegation());
    session.activeProjectId = "another-project";
    await nextTick();
    expect(events.pendingDelegation.value).toBeUndefined();
  });

  it("follows a queued delegation once its conversation is on screen", async () => {
    session.current = conversation("B");
    session.loading = false;
    const record = { id: destination.projectId, project: { path: "/repo" }, sessions: [], connected: true };
    session.projects = [record] as never;
    const open = vi.spyOn(session, "open").mockResolvedValue(undefined);
    inProject.mockImplementation(async (_record, action) => {
      await action();
    });
    events.onEvent(delegation());
    await nextTick();
    // Canvas mode: nothing follows until the delegated conversation is visible.
    expect(inProject).not.toHaveBeenCalled();

    layout.setMode("pixie");
    pixie.snapshot = conversation("conversation-1");
    await flushPromises();

    expect(inProject).toHaveBeenCalledOnce();
    expect(inProject.mock.calls[0]![0]).toMatchObject({ id: destination.projectId });
    expect(events.pendingDelegation.value).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  it("reload Pixie tasks when the visible conversation changes", async () => {
    const loadTasks = vi.spyOn(pixie, "loadTasks").mockResolvedValue(undefined);
    layout.setMode("pixie");
    pixie.snapshot = conversation("conversation-1");
    await nextTick();
    expect(loadTasks).toHaveBeenCalledOnce();

    layout.screen = "settings";
    pixie.snapshot = conversation("conversation-2");
    await nextTick();
    expect(loadTasks).toHaveBeenCalledOnce();

    layout.screen = "workbench";
    await nextTick();
    expect(loadTasks).toHaveBeenCalledTimes(2);
  });

  it("reload tasks for a visible conversation when Pixie reports a change", async () => {
    const loadTasks = vi.spyOn(pixie, "loadTasks").mockResolvedValue(undefined);
    const loadSessions = vi.spyOn(pixie, "loadSessions").mockResolvedValue(undefined);
    layout.setMode("pixie");
    pixie.snapshot = conversation("conversation-1");
    await nextTick();
    loadTasks.mockClear();

    const changed = (conversationId: string) =>
      events.onEvent({ type: "pixie", payload: { type: "tasksChanged", payload: { conversationId } } });
    changed("conversation-2");
    changed("conversation-1");

    expect(loadTasks).toHaveBeenCalledOnce();
    // Every row counts its own delegations, whichever conversation changed.
    expect(loadSessions).toHaveBeenCalledTimes(2);

    layout.screen = "settings";
    changed("conversation-1");
    expect(loadSessions).toHaveBeenCalledTimes(2);
  });

  it("passes Pixie runtime events to the Pixie store and no further", () => {
    const onEvent = vi.spyOn(pixie, "onEvent");
    const record = vi.spyOn(workspace, "record");
    const payload = { type: "agent", payload: { type: "agent_start" } };

    events.onEvent({ type: "pixie", payload });

    expect(onEvent).toHaveBeenCalledWith(payload);
    expect(record).not.toHaveBeenCalled();
  });

  it("hands connection events to the connection owner without recording them", () => {
    const record = vi.spyOn(workspace, "record");
    for (const type of ["host.connection", "remote.progress", "remote.connection"] as const) {
      const event = { type, payload: { connected: true } } as DesktopEvent;
      events.onEvent(event);
      expect(connectionEvent).toHaveBeenLastCalledWith(event);
    }
    expect(record).not.toHaveBeenCalled();
  });

  it("records every other session event and fans it out by kind", () => {
    const record = vi.spyOn(workspace, "record");
    // The store actions are covered by their own suites; only the routing matters here.
    const applyDeletion = vi.spyOn(session, "applyDeletion").mockImplementation(() => {});
    const applySnapshot = vi.spyOn(session, "applySnapshot").mockImplementation(() => {});
    const applyProjects = vi.spyOn(session, "applyProjects").mockImplementation(() => {});
    const onAgentEvent = vi.spyOn(session, "onAgentEvent").mockImplementation(() => {});
    const showNotice = vi.spyOn(notice, "showNotice");
    const list = [{ id: "s", path: "/repo/s.jsonl" }] as never;
    const current = { session: { path: "/repo/s.jsonl" }, projection: { nodes: [] } } as never;

    events.onEvent({ type: "shell", payload: { id: "shell-1", chunk: "$ ls\n" } });
    events.onEvent({ type: "agent", payload: { type: "agent_start" } });
    events.onEvent({ type: "notice", payload: { level: "warning", message: "Context is almost full" } });
    events.onEvent({ type: "sessions", payload: { deletedPath: "/repo/gone.jsonl", sessions: list } });
    events.onEvent({ type: "sessions", payload: { current } });
    events.onEvent({ type: "sessions", payload: { projects: list } });

    expect(record).toHaveBeenCalledTimes(6);
    expect(onAgentEvent).toHaveBeenCalledWith({ type: "agent_start" });
    expect(showNotice).toHaveBeenCalledWith("Context is almost full", "warning");
    expect(applyDeletion).toHaveBeenCalledWith("/repo/gone.jsonl", list);
    expect(applySnapshot).toHaveBeenCalledWith(current);
    expect(applyProjects).toHaveBeenCalledWith(list);
  });

  it("shows the update banner when the desktop announces a release", () => {
    expect(events.updateNotice.value).toBeNull();

    events.onEvent({
      type: "update.available",
      payload: { version: "1.2.0", url: "https://example.com/releases/1.2.0" },
    });

    expect(events.updateNotice.value).toEqual({ version: "1.2.0", url: "https://example.com/releases/1.2.0" });
  });

  it("loads the commands once the runtime becomes available", async () => {
    const loadCommands = vi.spyOn(session, "loadCommands").mockResolvedValue(undefined);
    session.current = { session: { path: "/repo/s.jsonl" }, runtime: { available: false } } as never;
    await nextTick();
    expect(loadCommands).not.toHaveBeenCalled();

    session.current = { session: { path: "/repo/s.jsonl" }, runtime: { available: true } } as never;
    await nextTick();
    expect(loadCommands).toHaveBeenCalledOnce();

    session.current = { session: { path: "/repo/s.jsonl" }, runtime: { available: true } } as never;
    await nextTick();
    expect(loadCommands).toHaveBeenCalledOnce();
  });
});
