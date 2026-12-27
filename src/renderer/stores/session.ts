import { defineStore } from "pinia";
import { markRaw } from "vue";
import type {
  AgentActivity,
  BranchMessage,
  ProjectGroup,
  ProjectInfo,
  NodePromptOverride,
  RawSessionEntry,
  RuntimeCommand,
  RuntimeModel,
  SessionGraphLayout,
  SessionSnapshot,
  SessionSummary,
} from "../../shared/types";
import { projectId } from "../../shared/types";
import { reduceAgentActivity } from "../../shared/agent-stream";
import { deliversPendingTurn, isSessionRunning } from "../../shared/session";
import { desktop } from "../api";
import { filterProjects, projectMarks } from "../lib/project-groups";
import { reuseGraphProjection } from "../lib/session-view";
import { useLayoutStore } from "./layout";
import { catalogActions } from "./session-catalog";
import { clearBranchCache, historyActions, poolEntries, type ShownWindow } from "./session-history";
import { lifecycleActions } from "./session-lifecycle";
import { libraryActions } from "./session-library";
import { submissionActions, type PendingPrompt } from "./session-submission";

// Per-node lookups shared by the focus getters and per-panel bindings: the
// primary chat column resolves the focused node, pinned columns their own id.
function focusId(session: { focusedNode: string | null; current?: SessionSnapshot }) {
  return session.focusedNode ?? session.current?.projection.activeNodeId ?? null;
}
function restoredFocusNode(snapshot: SessionSnapshot, saved: SessionGraphLayout | null | undefined): string | null {
  if (saved?.sessionId && snapshot.session.id && saved.sessionId !== snapshot.session.id)
    return snapshot.projection.activeNodeId;
  const id = saved?.focusedNode;
  if (id && snapshot.projection.nodes.some((node) => node.id === id)) return id;
  return snapshot.projection.activeNodeId;
}
function runForId(current: SessionSnapshot | undefined, id: string | null) {
  return current?.graph?.runs.find((run) => run.nodeId === id || `pending:${run.runId}` === id);
}
function activityForId(
  session: {
    current?: SessionSnapshot;
    activity?: AgentActivity;
    branchActivities: Record<string, { runId: string; activity?: AgentActivity }>;
  },
  id: string | null,
): AgentActivity | undefined {
  if (!session.current?.graph) return session.activity;
  const run = runForId(session.current, id);
  const value = run && session.branchActivities[run.branchId];
  return value && value.runId === run?.runId && run.status === "running" ? value.activity : undefined;
}
function nodeForId(current: SessionSnapshot | undefined, id: string | null) {
  return current?.projection.nodes.find((node) => node.id === id);
}

export const useSessionStore = defineStore("session", {
  state: () => ({
    loading: true,
    creation: undefined as
      { request: number; status: "pending" | "ready" | "failed"; path?: string; error?: string } | undefined,
    viewRequest: 0,
    promptPreviewRevision: 0,
    sessions: [] as SessionSummary[],
    projects: [] as ProjectGroup[],
    activeProjectId: "",
    current: undefined as SessionSnapshot | undefined,
    focusedNode: null as string | null,
    // Card a plain graph click highlighted: presentation only, but it is the
    // node commands act on. The primary chat column follows focusedNode.
    highlightedNode: null as string | null,
    // Entries received from snapshots, patches, and window fetches. Snapshots
    // carry a bounded window, so the pool grows on demand as panels page back
    // through history; bumping poolRevision re-runs pool-derived computeds.
    entryPool: markRaw(new Map<string, RawSessionEntry>()),
    poolRevision: 0,
    poolGeneration: 0,
    windowAttempts: markRaw(new Set<string>()),
    windowInFlight: markRaw(new Map<string, Promise<void>>()),
    // What a chat column last showed for a node. A snapshot's entries cover
    // the active branch only; a column on another branch fetches its own
    // history and keeps this until that read returns.
    shownWindows: markRaw(new Map<string, ShownWindow>()),
    poolKey: "",
    searchResults: [] as string[],
    searchToken: 0,
    // Composer recall spans every branch; the pool only holds loaded windows.
    promptRecall: [] as string[],
    promptRecallKey: "",
    promptRecallRequest: 0,
    // Last explicit pick, used when a draft has no parent thinking setting.
    userThinking: undefined as string | undefined,
    query: "",
    // Library marks are display metadata: adopted from decorated project
    // payloads and applied when the lists are read, so surfaces that carry no
    // marks (remote replies, raw runtime snapshots) can never erase them.
    marks: { pinned: [] as string[], archivedSessions: [] as string[] },
    commands: [] as RuntimeCommand[],
    commandRequest: 0,
    models: [] as RuntimeModel[],
    activity: undefined as AgentActivity | undefined,
    branchActivities: {} as Record<string, { runId: string; activity?: AgentActivity }>,
    pendingPrompts: {} as Record<string, PendingPrompt>,
    deletingNode: false,
  }),
  getters: {
    currentPendingPrompts(state): PendingPrompt[] {
      return Object.values(state.pendingPrompts).filter(
        (pending) => pending.projectId === state.activeProjectId && pending.sessionPath === state.current?.session.path,
      );
    },
    // Navigation defaults follow the latest send; cards and messages use the full collection.
    pendingPrompt(): PendingPrompt | undefined {
      return this.currentPendingPrompts.at(-1);
    },
    creating: (state) => state.creation?.status === "pending",
    deleteBlockedReason(state): string | undefined {
      const current = state.current;
      if (!current?.graph || !current.runtime.available) return "graph.blockedReadonly";
      if (state.deletingNode) return "graph.deletingNode";
      if (
        this.currentPendingPrompts.length ||
        current.graph.runs.some((run) => run.status === "running") ||
        current.runtime.isStreaming ||
        current.runtime.isCompacting ||
        current.runtime.isRetrying ||
        current.runtime.pendingMessageCount
      )
        return "graph.deleteBlockedRunning";
      return undefined;
    },
    selectedRun(state) {
      return runForId(state.current, focusId(state));
    },
    selectedActivity(state): AgentActivity | undefined {
      return activityForId(state, focusId(state));
    },
    filteredProjects(state): ProjectGroup[] {
      return filterProjects(state.projects, state.query, state.marks);
    },
    selectedNode(state) {
      return nodeForId(state.current, state.highlightedNode ?? focusId(state));
    },
  },
  actions: {
    runFor(id: string | null) {
      return runForId(this.current, id);
    },
    activityFor(id: string | null): AgentActivity | undefined {
      return activityForId(this, id);
    },
    nodeFor(id: string | null) {
      return nodeForId(this.current, id);
    },
    adoptMarks(projects: ProjectGroup[]) {
      this.marks = projectMarks(projects);
    },
    hydrate(
      project: ProjectInfo | null,
      sessions: SessionSummary[],
      projects: ProjectGroup[],
      current?: SessionSnapshot,
      request?: number,
    ) {
      request ??= ++this.viewRequest;
      if (request !== this.viewRequest) return;
      const creation =
        project && this.activeProjectId === projectId(project) && (this.creating || this.creation?.status === "failed")
          ? this.creation
          : undefined;
      const savedLayout =
        project && current?.session.path
          ? useLayoutStore().cachedGraphLayout(projectId(project), current.session.path)
          : null;
      this.adoptMarks(projects);
      this.projects = projects;
      this.activeProjectId = project ? projectId(project) : "";
      this.sessions = sessions;
      this.focusedNode = current ? restoredFocusNode(current, savedLayout) : null;
      this.highlightedNode = null;
      this.activity = undefined;
      this.branchActivities = {};
      this.current = undefined;
      this.creation = creation;
      this.commands = [];
      this.commandRequest++;
      this.syncProject();
      if (current) this.applySnapshot(current);
    },
    syncProject() {
      const record = this.projects.find((item) => item.id === this.activeProjectId);
      if (record) {
        record.sessions = this.sessions;
        if (!record.project.remote) record.connected = true;
      }
    },
    disconnected(id: string) {
      const record = this.projects.find((item) => item.id === id);
      if (record) {
        record.connected = false;
        record.sessions = record.sessions.map((row) => ({ ...row, running: undefined }));
      }
      if (this.activeProjectId !== id) return;
      if (record) this.sessions = record.sessions;
      this.activity = undefined;
      this.branchActivities = {};
      if (this.current)
        this.current.runtime = {
          ...this.current.runtime,
          available: false,
          isStreaming: false,
          isCompacting: false,
          isRetrying: false,
        };
    },
    applySnapshot(snapshot: SessionSnapshot) {
      const previousProjection = this.current?.projection;
      const previousGraph = this.current?.graph;
      if (
        previousGraph &&
        snapshot.graph &&
        previousGraph.id === snapshot.graph.id &&
        previousGraph.epoch === snapshot.graph.epoch &&
        previousGraph.revision > snapshot.graph.revision
      )
        return;
      // The decoder owns the received snapshot as its next patch baseline.
      // Keep pooled history and projection reuse private to the view.
      snapshot = { ...snapshot, projection: { ...snapshot.projection } };
      const graphChanged = this.current?.session.path !== snapshot.session.path;
      // Queued input creates another turn in the same run. Follow that run only
      // while viewing its live node; selecting history must keep its position.
      if (!graphChanged && previousGraph?.epoch === snapshot.graph?.epoch) {
        for (const before of previousGraph?.runs ?? []) {
          const after = snapshot.graph?.runs.find(
            (run) => run.branchId === before.branchId && run.runId === before.runId,
          );
          if (before.status !== "running" || !before.nodeId || !after?.nodeId || before.nodeId === after.nodeId)
            continue;
          if (this.focusedNode === before.nodeId) this.focusedNode = after.nodeId;
          useLayoutStore().advanceChatColumn(before.nodeId, after.nodeId);
        }
      }
      if (
        !graphChanged &&
        this.focusedNode &&
        previousProjection?.nodes.some((node) => node.id === this.focusedNode) &&
        !snapshot.projection.nodes.some((node) => node.id === this.focusedNode)
      ) {
        const previous = new Map(previousProjection.nodes.map((node) => [node.id, node]));
        const retained = new Set(snapshot.projection.nodes.map((node) => node.id));
        let next: string | null = this.focusedNode;
        while (next && !retained.has(next)) next = previous.get(next)?.parentId ?? null;
        this.focusedNode = next ?? snapshot.projection.nodes[0]?.id ?? null;
      }
      if (graphChanged || previousGraph?.epoch !== snapshot.graph?.epoch) {
        this.branchActivities = {};
        clearBranchCache(this);
      } else if (previousProjection) reuseGraphProjection(previousProjection, snapshot.projection);
      if (this.current?.session.path !== snapshot.session.path) this.userThinking = undefined;
      // The entry pool resets per session and graph epoch; snapshots and
      // patches merge into it by id — the session log is append-only within
      // an epoch, so a sliding snapshot window never removes live history.
      const poolKey = `${this.activeProjectId}\0${snapshot.session.path}\0${snapshot.graph?.epoch ?? ""}`;
      // Full read-only snapshots replace history, including removals; they
      // have no runtime epoch to invalidate an append-only pool.
      if (this.poolKey !== poolKey || snapshot.entriesComplete) {
        this.poolKey = poolKey;
        this.poolGeneration++;
        this.entryPool.clear();
        this.windowAttempts.clear();
        this.windowInFlight.clear();
        this.shownWindows.clear();
        this.promptRecall = [];
        this.promptRecallKey = "";
        this.searchToken++;
        this.searchResults = [];
      }
      for (const entry of snapshot.entries) this.entryPool.set(entry.id, entry);
      // Session records/projections are immutable snapshots, replaced together.
      // Deep proxies on every historical entry make large-tree navigation costly.
      snapshot.entries = markRaw(poolEntries(this.entryPool));
      snapshot.projection = markRaw(snapshot.projection);
      this.current = snapshot;
      this.poolRevision++;
      if (snapshot.session.path)
        this.sessions = [
          { ...snapshot.session, running: isSessionRunning(snapshot) || undefined },
          ...this.sessions.filter((item) => item.path !== snapshot.session.path),
        ];
      this.syncProject();
      for (const pending of this.currentPendingPrompts) {
        const acceptedRun =
          pending.requestId && snapshot.graph?.runs.find((run) => run.requestId === pending.requestId);
        if (acceptedRun && acceptedRun.nodeId) pending.resolvedNodeId = acceptedRun.nodeId;
        if (acceptedRun && this.focusedNode === pending.message.entryId)
          this.focusedNode =
            acceptedRun.nodeId ??
            (acceptedRun.status === "running" ? `pending:${acceptedRun.runId}` : pending.targetNodeId);
        // A pending run changes the column's content, not its identity. Keep
        // the parent pinned until admission succeeds or a real turn exists.
        if (acceptedRun && acceptedRun.nodeId && pending.columnId) {
          const next = acceptedRun.nodeId;
          const layout = useLayoutStore();
          if (
            layout.chatColumns.includes(pending.columnId) &&
            layout.chatColumnComposers[pending.columnId]?.draft === pending.columnDraft
          ) {
            layout.advanceChatColumn(pending.columnId, next);
            pending.columnId = next;
          }
        }
        if (
          pending.requestId
            ? Boolean(acceptedRun && acceptedRun.nodeId)
            : deliversPendingTurn(snapshot.projection.messages, pending.message.text, pending.knownEntryIds)
        )
          delete this.pendingPrompts[pending.message.entryId];
      }
      // A column follows its pending run to the node the run creates. That
      // node's entries are outside the snapshot window once it forks away from
      // the active branch, so the column keeps the submitted turn on screen
      // until its own history is fetched.
      for (const run of snapshot.graph?.runs ?? []) {
        if (!run.nodeId || !snapshot.projection.nodes.some((node) => node.id === run.nodeId)) continue;
        const before = previousGraph?.runs.find((item) => item.runId === run.runId);
        if (before?.nodeId) continue;
        const submitted = Object.values(this.pendingPrompts).find((pending) => pending.requestId === run.requestId);
        const turn: BranchMessage | undefined =
          submitted?.message ??
          (before?.pending
            ? {
                entryId: `pending:${run.runId}`,
                turnId: `pending:${run.runId}`,
                role: "user",
                timestamp: "",
                text: before.pending.text,
                images: before.pending.images,
              }
            : undefined);
        if (turn && !this.shownWindows.has(run.nodeId))
          this.shownWindows.set(run.nodeId, {
            messages: [turn],
            hasEarlier: false,
            complete: false,
            missingParentId: null,
          });
      }
      if (snapshot.graph) {
        const run = snapshot.graph.runs.find((r) => this.focusedNode === `pending:${r.runId}`);
        if (run?.nodeId) this.focusedNode = run.nodeId;
        else if (run && run.status !== "running")
          this.focusedNode =
            previousGraph?.runs.find((r) => r.runId === run.runId)?.pending?.parentNodeId ??
            snapshot.projection.activeNodeId;
      } else if (this.activity) this.focusedNode = snapshot.projection.activeNodeId;
      if (!snapshot.runtime.isStreaming && this.activity && !this.activity.active) this.activity = undefined;
    },
    onAgentEvent(event: unknown) {
      const scoped = event as { graphId?: string; branchId?: string; runId?: string };
      if (scoped.graphId && scoped.branchId && scoped.runId) {
        if (scoped.graphId !== this.current?.graph?.id) return;
        const known = this.current.graph.runs.find((r) => r.branchId === scoped.branchId);
        if (known && known.runId !== scoped.runId) return;
        const old = this.branchActivities[scoped.branchId];
        this.branchActivities[scoped.branchId] = {
          runId: scoped.runId,
          activity: reduceAgentActivity(old?.runId === scoped.runId ? old.activity : undefined, event),
        };
        return;
      }
      this.activity = reduceAgentActivity(this.activity, event);
      if ((event as { type?: unknown } | null)?.type === "agent_start") this.focusedNode = null;
    },
    async refresh() {
      const project = this.activeProjectId,
        request = this.viewRequest;
      const sessions = await desktop.invoke("session.list");
      if (project !== this.activeProjectId || request !== this.viewRequest) return;
      this.sessions = sessions;
      this.syncProject();
    },
    // Decorated project groups arrive when a background session settles in any
    // project: rows, marks, and running markers all stay current out of view.
    applyProjects(projects: ProjectGroup[]) {
      this.adoptMarks(projects);
      this.projects = projects;
      this.sessions = projects.find((record) => record.id === this.activeProjectId)?.sessions ?? this.sessions;
    },
    promptOverrideAt(nodeId: string | null): NodePromptOverride | null {
      const projection = this.current?.projection;
      if (!nodeId || nodeId === projection?.activeNodeId) return projection?.activePromptOverride ?? null;
      return projection?.nodes.find((node) => node.id === nodeId)?.promptOverride ?? null;
    },
    fetchSnapshot() {
      return desktop.invoke("session.snapshot");
    },
    async open(path: string, request?: number, projectOnly = false, canvasId?: string) {
      request ??= ++this.viewRequest;
      if (request !== this.viewRequest) return;
      this.creation = undefined;
      this.loading = true;
      try {
        const snapshot = await desktop.invoke("session.open", {
          path,
          ...(projectOnly ? { projectOnly: true } : {}),
          ...(canvasId ? { canvasId } : {}),
        });
        if (request !== this.viewRequest) return;
        if (canvasId && (snapshot.session.id !== canvasId || snapshot.session.path !== path))
          throw new Error("Canvas identity changed while opening");
        const project = this.activeProjectId;
        const savedLayout = project
          ? await useLayoutStore()
              .loadGraphLayout(project, snapshot.session.path || path)
              .catch(() => null)
          : null;
        if (request !== this.viewRequest) return;
        this.applySnapshot(snapshot);
        this.focusedNode = restoredFocusNode(snapshot, savedLayout);
        if (snapshot.runtime.isStreaming || snapshot.graph?.runs.some((run) => run.status === "running")) {
          // Switching back mid-run: the snapshot resync replays the session's
          // live progress so partial text shows before the next token.
          void this.fetchSnapshot().catch(() => {});
        }
        await Promise.all([
          projectOnly ? undefined : this.refresh(),
          this.loadCommands(),
          this.loadModels().catch(() => {}),
        ]);
      } catch (error) {
        if (request === this.viewRequest) throw error;
      } finally {
        if (request === this.viewRequest) this.loading = false;
      }
    },
    messageWindow(limit: number) {
      return this.messageWindowFor(focusId(this), limit);
    },
    async selectNode(id: string | null) {
      this.focusedNode = id;
    },
    // Only explicit thinking-menu picks may update the sticky level; model-driven
    // clamps stay local to the composer so they never pollute it.
    setUserThinking(level: string) {
      this.userThinking = level;
    },
    applyDeletion(path: string, sessions: SessionSummary[]) {
      if (this.activeProjectId) useLayoutStore().dropGraphLayoutCache(this.activeProjectId, path);
      this.sessions = sessions;
      for (const pending of Object.values(this.pendingPrompts))
        if (pending.projectId === this.activeProjectId && pending.sessionPath === path)
          delete this.pendingPrompts[pending.message.entryId];
      if (this.current?.session.path === path) {
        this.current = undefined;
        this.focusedNode = null;
        this.highlightedNode = null;
        this.activity = undefined;
        this.userThinking = undefined;
        this.commands = [];
      }
      this.syncProject();
    },
    ...catalogActions,
    ...historyActions,
    ...submissionActions,
    ...lifecycleActions,
    ...libraryActions,
    // Library marks ride back on the invoke reply: the sessions list only
    // exists while a locally open project answers, and projects always come
    // back. Marks are adopted from the decorated project groups.
    applyLibrary(result: { sessions?: SessionSummary[]; projects: ProjectGroup[] }) {
      this.adoptMarks(result.projects);
      this.projects = result.projects;
      if (result.sessions) {
        this.sessions = result.sessions;
        this.syncProject();
      }
    },
  },
});
