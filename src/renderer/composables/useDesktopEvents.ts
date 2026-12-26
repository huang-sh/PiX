import { nextTick, shallowRef, watch } from "vue";
import type { DelegationDestination, DesktopEvent, ProjectGroup } from "../../shared/types";
import { sessionEventDecoder } from "../../shared/session-updates";
import { i18n } from "../i18n";
import { useCanvasStore } from "../stores/canvas";
import { useLayoutStore } from "../stores/layout";
import { useNoticeStore } from "../stores/notice";
import { usePixieStore } from "../stores/pixie";
import { useSessionStore } from "../stores/session";
import { useWorkspaceStore } from "../stores/workspace";

// Routes the desktop event stream into the stores, and follows Pixie
// delegations for the conversation on screen.
export function useDesktopEvents(deps: {
  inProject(record: ProjectGroup, action: () => Promise<void>): Promise<void>;
  connectionEvent(event: DesktopEvent): void;
}) {
  const session = useSessionStore();
  const workspace = useWorkspaceStore();
  const layout = useLayoutStore();
  const notice = useNoticeStore();
  const pixie = usePixieStore();
  const canvas = useCanvasStore();
  const pendingDelegation = shallowRef<{ conversationId: string; destination: DelegationDestination }>();
  const updateNotice = shallowRef<{ version: string; url: string } | null>(null);

  async function openDelegation(destination: DelegationDestination, follow = false) {
    if (!follow) pendingDelegation.value = undefined;
    const conversationId = pixie.snapshot?.session.id;
    const stillOnConversation = () =>
      pixie.visible && layout.screen === "workbench" && pixie.snapshot?.session.id === conversationId;
    const onDestination = () =>
      !session.loading &&
      session.activeProjectId === destination.projectId &&
      session.current?.session.path === destination.sessionPath &&
      session.current.session.id === destination.canvasId;
    if (follow && !onDestination()) return;
    const record = session.projects.find((project) => project.id === destination.projectId);
    if (!record) return notice.showNotice(i18n.global.t("pixie.missingProject"), "warning");
    await deps.inProject(record, async () => {
      if (follow && (!stillOnConversation() || !onDestination())) return;
      if (session.loading || session.current?.session.path !== destination.sessionPath)
        await session.open(destination.sessionPath, undefined, true, destination.canvasId);
      await nextTick();
      if ((follow || pixie.visible) && !stillOnConversation()) return;
      if (
        session.activeProjectId !== record.id ||
        session.current?.session.path !== destination.sessionPath ||
        (destination.canvasId && session.current.session.id !== destination.canvasId)
      )
        return;
      const current = session.current;
      const run = current?.graph?.runs.find((run) => run.requestId === destination.taskId);
      const nodeId = destination.nodeId ?? (run?.requestNodeId !== undefined ? run.requestNodeId : run?.nodeId);
      const target =
        nodeId && current?.projection.nodes.some((node) => node.id === nodeId)
          ? nodeId
          : run?.status === "running" && run.pending
            ? `pending:${run.runId}`
            : undefined;
      if (pixie.visible) {
        if (!layout.chatCollapsed) void layout.setCollapsed("chat", true);
        layout.setPixiePreviewOpen(true);
      }
      if (canvas.revealNode && target) await canvas.revealNode(target, layout.mode === "canvas");
      else if (!follow && nodeId) notice.showNotice(i18n.global.t("pixie.missingNode"), "warning");
    });
  }

  // Follow admissions for the open conversation once. Later progress and
  // settlement update the canvas through its ordinary session event stream.
  watch(
    () => {
      const pending = pendingDelegation.value;
      if (
        layout.screen !== "workbench" ||
        !pixie.visible ||
        !pending ||
        pixie.snapshot?.session.id !== pending.conversationId ||
        session.activeProjectId !== pending.destination.projectId ||
        !session.projects.some((project) => project.id === pending.destination.projectId)
      )
        return;
      return pending;
    },
    (pending) => {
      if (!pending) return;
      pendingDelegation.value = undefined;
      void openDelegation(pending.destination, true);
    },
    { flush: "post" },
  );

  watch(
    () => pixie.snapshot?.session.id,
    (id, previous) => {
      if (previous && id !== previous && pendingDelegation.value?.conversationId === previous)
        pendingDelegation.value = undefined;
    },
  );
  watch(
    () => session.activeProjectId,
    (id) => {
      if (pendingDelegation.value && pendingDelegation.value.destination.projectId !== id)
        pendingDelegation.value = undefined;
    },
  );

  const visiblePixieConversation = () =>
    pixie.visible && layout.screen === "workbench" ? pixie.snapshot?.session.id : undefined;
  watch(visiblePixieConversation, (conversationId) => {
    if (conversationId) void pixie.loadTasks();
  });

  // The runtime flips available some time after the session opens (or reconnects);
  // loadCommands at open-time races that transition and would stick empty.
  watch(
    () => session.current?.runtime.available,
    (available, was) => {
      if (available && !was) void session.loadCommands();
    },
  );

  const decodeSessionEvent = sessionEventDecoder(() => session.fetchSnapshot());
  function onEvent(wireEvent: DesktopEvent) {
    if (wireEvent.type === "canvas.request") {
      void canvas.respond(wireEvent.payload).catch((error) => console.error("Canvas reply failed", error));
      return;
    }
    // Pixie events are already scoped to their own runtime; they must not
    // reach the graph session store's decoder.
    if (wireEvent.type === "pixie") {
      if (wireEvent.payload.type === "delegation") {
        const { destination } = wireEvent.payload.payload;
        if (
          !session.loading &&
          destination.projectId === session.activeProjectId &&
          destination.sessionPath === session.current?.session.path &&
          destination.canvasId === session.current.session.id
        )
          pendingDelegation.value = wireEvent.payload.payload;
      } else if (wireEvent.payload.type === "tasksChanged") {
        const conversationId = wireEvent.payload.payload.conversationId;
        if (conversationId === visiblePixieConversation()) void pixie.loadTasks();
        // Every conversation's row counts its own delegations.
        if (visiblePixieConversation()) void pixie.loadSessions();
      } else if (wireEvent.payload.type === "sessionsChanged") {
        if (visiblePixieConversation()) void pixie.loadSessions();
      } else pixie.onEvent(wireEvent.payload);
      return;
    }
    const event = decodeSessionEvent(wireEvent);
    if (!event) return;
    if (event.type === "host.connection" || event.type === "remote.progress" || event.type === "remote.connection") {
      deps.connectionEvent(event);
      return;
    }
    workspace.record(event);
    if (event.type === "agent") {
      session.onAgentEvent(event.payload);
    } else if (event.type === "notice") {
      const payload = event.payload;
      if (payload.message) notice.showNotice(payload.message, payload.level);
    } else if (event.type === "sessions") {
      const payload = event.payload;
      if (payload.deletedPath && payload.sessions) session.applyDeletion(payload.deletedPath, payload.sessions);
      else if (payload.current) session.applySnapshot(payload.current);
      else if (payload.projects) session.applyProjects(payload.projects);
    } else if (event.type === "update.available") {
      updateNotice.value = event.payload;
    } else {
      switch (event.type) {
        case "canvas.request":
        case "pixie": // Handled before session decoding.
        case "shell":
        case "terminal": // Workspace and terminal subscribers.
        case "ui.request":
        case "ui.dismiss": // ExtensionDialogHost.
        case "host.shutdown": // Desktop transport.
          return;
        default:
          event satisfies never;
      }
    }
  }

  return { onEvent, pendingDelegation, updateNotice, openDelegation };
}
