import { refreshesSessionSnapshot } from "./session/agent-event-forwarder.js";
import { dirname, join } from "node:path";
import {
  projectId,
  type AgentControl,
  type DesktopEvent,
  type ProjectInfo,
  type PromptCustomization,
  type SessionHistoryWindow,
  type SessionSnapshot,
  type SessionSummary,
} from "../shared/types.js";
import { isSessionRunning, summarizeSession, unavailableRuntime } from "../shared/session.js";
import type { Platform } from "./platform.js";
import { ExtensionDialogs } from "./agent/extension-dialogs.js";
import { readOnlySnapshot } from "./graph/graph-snapshot.js";
import { taskOutput, checkCanvasParent, type PixieTaskTarget } from "./pixie/pixie-tasks.js";
import { PixieRuntime } from "./pixie/pixie-runtime.js";
import { GraphRuntime } from "./graph/graph-runtime.js";
import { GraphFiles } from "./graph/graph-files.js";
import { PromptAdmissionRejected } from "../shared/request-status.js";
import { projectCanvases, projectSessionFile } from "./pixie/project-memory.js";
import { configuredSessionDir, sessionReadDirs, SessionFiles } from "./session/session-files.js";
import { pixHome } from "./paths.js";
import { ProgressLedger } from "./session/progress-ledger.js";
import { ProviderBalanceService } from "./usage/provider-balances.js";
import { SettingsService } from "./settings.js";
import { SessionRegistry, SessionStore, type SessionEntry } from "./session/session-registry.js";
import { debugLog } from "./debug-log.js";

/** Process-lifetime state shared by every view, including periods with no clients. */
export class HostContext {
  readonly settings: SettingsService;
  readonly dialogs = new ExtensionDialogs((event) => this.emit(event));
  readonly gitSwitches = new Set<string>();
  readonly pendingAgentControls = new Map<string, number>();
  readonly pendingShellRuns = new Set<symbol>();
  readonly providerBalances = new ProviderBalanceService(join(pixHome(), ".pix", "provider-balances.json"));
  promptCustomization?: PromptCustomization;
  readonly pixie?: PixieRuntime;
  readonly registry: SessionRegistry;
  readonly progress = new ProgressLedger({
    isLiveSession: (id) => !!this.registry.entry(id),
    viewedGraphId: () => undefined,
  });
  private listeners = new Set<(event: DesktopEvent) => void>();
  private snapshots = new Set<(project: ProjectInfo, snapshot: SessionSnapshot) => void>();
  /** Each open session's summary as the host last confirmed it, for as long as its entry lives. */
  private readonly confirmed = new WeakMap<SessionEntry, SessionSummary>();
  private historyRefresh = new Map<SessionEntry, NodeJS.Timeout>();
  private historyRefreshed = new Set<(entry: SessionEntry) => void>();

  constructor(
    readonly platform: Platform,
    settings = new SettingsService(null),
    factory?: (entry: SessionEntry) => GraphRuntime,
    role: "local" | "remote-project" = "local",
  ) {
    this.settings = settings;
    const store = new SessionStore(factory ?? ((entry) => this.createSessionRuntime(entry)));
    this.registry = new SessionRegistry(store, (entry, event) => this.sessionEvent(entry, event));
    if (role === "remote-project") return;

    settings.applyInstallerLanguage();
    const pixie = (this.pixie = new PixieRuntime(
      (e) => this.emit(e),
      () => settings.bundle().app.pixie ?? {},
      {
        readProxy: () => settings.bundle().piGlobal.httpProxy,
        resolveProxy: (url) => platform.resolveProxy?.(url) ?? Promise.resolve("DIRECT"),
        openExternal: (url) => platform.openExternal(url),
      },
    ));
    // Pixie follows its delegated runs through the snapshots this host confirms.
    this.onSnapshot((project, snapshot) => pixie.tasks.observe(project, snapshot));
    pixie.registerTaskHost({
      available: (project) => !project.remote,
      canvases: (project) => projectCanvases(this.taskFiles(project)),
      snapshot: async (target) => this.taskRuntime(target.project, target.session)?.snapshot(),
      prepare: async (target, nodeId) => {
        const path = await projectSessionFile(this.taskFiles(target.project), target.session, target.canvasId);
        const entry = this.registry.entry(path);
        if (entry && projectId(entry.project) !== projectId(target.project))
          throw new Error("Session belongs to another project");
        if (!entry?.runtime) checkCanvasParent(this.persistedCanvas(target.project, path), target, nodeId ?? null);
        return this.registry.openBackground(target.project, dirname(path), path, nodeId);
      },
      requestStatus: (target) => (requestId, waitForNode) =>
        this.taskRequestStatus(target.project, target.session, requestId, target.canvasId, waitForNode),
      control: (target, input) => this.controlTask(target, input),
      read: async (target, leafId, selection = 40) =>
        taskOutput(
          leafId,
          selection,
          await this.taskHistoryPage(
            target.project,
            target.session,
            leafId,
            typeof selection === "number" ? selection : 1,
            target.canvasId,
          ),
        ),
    });
  }

  async controlTask(target: PixieTaskTarget, input: AgentControl) {
    const entry = this.registry.entry(target.session);
    const AdmissionError = input.action === "promptAt" ? PromptAdmissionRejected : Error;
    if (
      !entry?.runtime ||
      projectId(entry.project) !== projectId(target.project) ||
      (target.canvasId && entry.runtime.snapshot().session.id !== target.canvasId)
    )
      throw new AdmissionError("The task session is not open");
    const key = projectId(entry.project);
    if (this.gitSwitches.has(key)) throw new AdmissionError("Wait for the Git branch switch to finish");
    this.pendingAgentControls.set(key, (this.pendingAgentControls.get(key) ?? 0) + 1);
    try {
      return (await entry.runtime.control(input, "delegation")) as SessionSnapshot;
    } finally {
      const remaining = this.pendingAgentControls.get(key)! - 1;
      if (remaining) this.pendingAgentControls.set(key, remaining);
      else this.pendingAgentControls.delete(key);
    }
  }

  createSessionRuntime(entry: SessionEntry) {
    const runtime = new GraphRuntime(
      entry.project.path,
      entry.dir,
      () => {},
      (url) => this.platform.openExternal(url),
      this.dialogs,
    );
    runtime.main.getPromptCustomization = () =>
      this.promptCustomization ?? this.settings.bundle().app.promptCustomization;
    runtime.getConversationArchiveEnabled = () =>
      this.settings.bundle().piGlobal.conversationArchive?.enabled !== false;
    return runtime;
  }

  private sessionEvent(entry: SessionEntry, event: DesktopEvent) {
    if (!entry.runtime) return;
    if (event.type === "agent") {
      this.progress.record({ ...event, payload: { ...event.payload, graphId: event.payload.graphId || entry.path } });
      if (!refreshesSessionSnapshot(event.payload.type)) return;
    } else if (event.type === "sessions") {
      this.progress.noteEpoch(event.payload.current);
      if (event.payload.current) this.publishSnapshot(entry.project, event.payload.current);
      this.emit(event);
    } else return;
    this.scheduleHistoryRefresh(entry);
  }
  /**
   * Coalesces history bookkeeping to one settings write per burst: a tool-heavy
   * run settles many lifecycle events a second, and every write resends the
   * whole file. The queue follows the host's sessions across client connections.
   */
  scheduleHistoryRefresh(entry: SessionEntry) {
    if (this.historyRefresh.has(entry)) return;
    const timer = setTimeout(() => this.refreshHistory(entry), 500);
    timer.unref();
    this.historyRefresh.set(entry, timer);
  }
  /** A stop must not lose the last history write to the coalescing window. */
  flushHistoryRefresh() {
    for (const [entry, timer] of [...this.historyRefresh]) {
      clearTimeout(timer);
      this.refreshHistory(entry);
    }
  }
  private refreshHistory(entry: SessionEntry) {
    this.historyRefresh.delete(entry);
    // A disposed entry must not publish a refresh for a project that may have
    // just been removed from the list or moved to another session directory.
    if (this.registry.entry(entry.path) !== entry) return;
    try {
      const snapshot = this.registry.snapshotOf(entry);
      if (!snapshot?.session.path) return;
      this.rememberSnapshot(entry.project, snapshot);
    } catch (error) {
      debugLog("host: session history", error);
      return;
    }
    for (const listener of this.historyRefreshed) listener(entry);
  }
  /** Records a session's latest row in its project's history and confirms the snapshot to the host. */
  rememberSnapshot(project: ProjectInfo | null, snapshot: SessionSnapshot) {
    if (!project) return;
    this.publishSnapshot(project, snapshot);
    const sessions = this.settings.projectHistory().find((record) => record.id === projectId(project))?.sessions ?? [];
    this.settings.rememberProject(project, [
      { ...snapshot.session, running: isSessionRunning(snapshot) || undefined },
      ...sessions.filter((session) => session.path !== snapshot.session.path),
    ]);
  }
  get hasPendingWork() {
    return !!(
      this.pixie?.hasPendingWork ||
      this.pendingAgentControls.size ||
      this.pendingShellRuns.size ||
      this.gitSwitches.size
    );
  }
  onEvent(listener: (event: DesktopEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: DesktopEvent) {
    for (const listener of this.listeners) listener(event);
  }
  /** Session snapshots as the host confirms them: runtime updates, history refreshes and remote replies. */
  onSnapshot(listener: (project: ProjectInfo, snapshot: SessionSnapshot) => void) {
    this.snapshots.add(listener);
  }
  publishSnapshot(project: ProjectInfo, snapshot: SessionSnapshot) {
    const entry = this.registry.entry(snapshot.session.path);
    if (entry) this.confirmed.set(entry, snapshot.session);
    for (const listener of this.snapshots) listener(project, snapshot);
  }
  /**
   * An open session's row as the host last confirmed it. History is written
   * behind a burst, so a list published meanwhile would otherwise show the
   * session as it was remembered before the burst. An entry that moved to
   * another file has confirmed nothing at that path yet.
   */
  confirmedRow(path: string): SessionSummary | undefined {
    const entry = this.registry.entry(path);
    const confirmed = entry && this.confirmed.get(entry);
    return confirmed?.path === path ? confirmed : undefined;
  }
  /** A scheduled history write landed for a session. */
  onHistoryRefreshed(listener: (entry: SessionEntry) => void) {
    this.historyRefreshed.add(listener);
    return () => {
      this.historyRefreshed.delete(listener);
    };
  }
  async closeAll() {
    this.dialogs.cancel();
    this.flushHistoryRefresh();
    await Promise.all([this.registry.disposeAll(), this.pixie?.close()]);
  }
  private taskRuntime(project: ProjectInfo, session: string, canvasId?: string) {
    const entry = this.registry.entry(session);
    if (!entry || projectId(entry.project) !== projectId(project)) return;
    if (canvasId && entry.runtime && entry.runtime.snapshot().session.id !== canvasId)
      throw new Error("Canvas session identity changed");
    return entry.runtime;
  }

  private taskFiles(project: ProjectInfo) {
    if (project.remote) throw new Error("Use the owning host to read the task session");
    const dir = configuredSessionDir(project.path, this.settings.bundle(project.path));
    // A read-only task lookup never creates a session directory or opens a runtime.
    return new SessionFiles(project.path, null, sessionReadDirs(project.path, dir));
  }
  private taskSessionPath(project: ProjectInfo, session: string, canvasId?: string) {
    return projectSessionFile(this.taskFiles(project), session, canvasId);
  }

  private persistedCanvas(project: ProjectInfo, path: string) {
    const { header, entries } = this.taskFiles(project).read(path);
    return readOnlySnapshot({
      session: summarizeSession(path, header, entries, String(header?.timestamp ?? "")),
      entries,
      runtime: unavailableRuntime(),
    });
  }

  async canvasSnapshot(project: ProjectInfo, session: string, nodeId?: string) {
    const path = await this.taskSessionPath(project, session);
    return this.taskRuntime(project, path)?.snapshot(nodeId) ?? this.persistedCanvas(project, path);
  }

  async taskRequestStatus(
    project: ProjectInfo,
    session: string,
    requestId: string,
    canvasId?: string,
    waitForNode = false,
  ) {
    const live = this.taskRuntime(project, session, canvasId);
    const path = live ? session : await this.taskSessionPath(project, session, canvasId);
    const runtime = live ?? this.taskRuntime(project, path, canvasId);
    if (!runtime) return new GraphFiles(path).requestStatus(requestId);
    return waitForNode ? runtime.waitForRequestNode(requestId) : runtime.requestStatus(requestId);
  }

  async taskHistoryPage(
    project: ProjectInfo,
    session: string,
    leafId: string,
    limit: number,
    canvasId?: string,
  ): Promise<SessionHistoryWindow> {
    const runtime = this.taskRuntime(project, session, canvasId);
    if (runtime?.entryById(leafId)) return runtime.branchWindow(leafId, limit, 64 * 1024);
    const path = await this.taskSessionPath(project, session, canvasId);
    return { ...new GraphFiles(path).readRequestWindow(leafId, limit, 64 * 1024), session: path };
  }
}
