import { refreshesSessionSnapshot } from "./session/agent-event-forwarder.js";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { debugLog } from "./debug-log.js";
import type {
  DesktopEvent,
  DesktopRoute,
  ProjectGroup,
  ProjectInfo,
  SessionSnapshot,
  SessionSummary,
} from "../shared/types.js";
import { projectId } from "../shared/types.js";
import { desktopRoutes, parseRoute, runsOnHost, shouldForward, type HostRoute, type RouteHandlers, type RouteRequest } from "../shared/contracts.js";
import type { BootstrapData } from "../shared/desktop-routes.js";
import { HostContext } from "./host-context.js";
import { isSessionRunning } from "../shared/session.js";
import { sessionEventEncoder } from "../shared/session-updates.js";
import { PiRuntime } from "./agent/pi-runtime.js";
import { createPixieRoutes, registerRemotePixieTasks, selectPixieProject } from "./pixie/pixie-routes.js";
import { createAppRoutes } from "./routes/app-routes.js";
import { createRemoteRoutes, forwardRemoteRoute } from "./routes/remote-routes.js";
import { createSessionRoutes } from "./routes/session-routes.js";
import { createSettingsRoutes } from "./routes/settings-routes.js";
import { createWorkspaceRoutes } from "./routes/workspace-routes.js";
import type { Platform } from "./platform.js";
import { GraphRuntime } from "./graph/graph-runtime.js";
import { ProgressLedger } from "./session/progress-ledger.js";
import { RemoteWorkspacePool } from "./remote/remote-pool.js";
import { SessionRegistry, type SessionEntry } from "./session/session-registry.js";
import { LibraryService } from "./session/library.js";
import { WslHostClient } from "./remote/wsl-host-client.js";
import { GitService } from "./git-service.js";
import { configuredSessionDir, projectHistoryFilter, sessionReadDirs, SessionFiles } from "./session/session-files.js";
import { SettingsService } from "./settings.js";
import { ShellService } from "./shell-service.js";
import { WorkspaceService } from "./workspace-service.js";

/** Work a host reports before a stop: this view's shell, and the remote workspaces it pools. */
export interface WorkActivity {
  commands: number;
  terminals: number;
  terminalUnknown: number;
  remoteRunning: number;
  remoteUnknown: number;
}
interface WorkSample {
  terminalRevision: number;
  remoteRevision: number | undefined;
  terminal: { commands: number; unknown: number };
  remote?: { running: number; commands: number; unknown: number };
}

export class MainController {
  readonly host: HostContext;
  readonly sharedView: boolean;
  get dialogs() { return this.host.dialogs; }
  project: ProjectInfo | null;
  settings: SettingsService;
  library: LibraryService;
  workspace: WorkspaceService;
  git: GitService;
  shell: ShellService;
  files: SessionFiles;
  /** View-independent runtime: model catalog, skills, login — never opens a session. */
  projectRuntime: PiRuntime;
  /** Pixie, the app assistant: app-level, local-only, one session in its own workspace. */
  get pixie() {
    if (!this.host.pixie) throw new Error("Pixie requires the local host");
    return this.host.pixie;
  }
  /** Live session runtimes; opening a session switches the view, never closes another. */
  registry: SessionRegistry;
  current?: SessionSnapshot;
  platform: Platform;
  localProjectPath: string | null;
  /** Pooled remote workspaces: slots, connections, recycling, and routing. */
  readonly remotePool?: RemoteWorkspacePool;
  get pool() {
    if (!this.remotePool) throw new Error("Remote connections require the local host");
    return this.remotePool;
  }
  private detachTaskHost?: () => void;
  viewRequest = 0;
  get hasPendingWork() { return this.host.hasPendingWork; }
  listeners = new Set<(e: DesktopEvent) => void>();
  /**
   * Starts the scans that decide whether this view may stop: its shell's child
   * processes and those of its connected remote workspaces. A remote project
   * host has no pool of its own. Settle the scans with workActivity.
   */
  scanWork(includeRemote = true) {
    const terminalRevision = this.shell.terminalRevision;
    const remoteRevision = this.remotePool?.activityRevision;
    return Promise.all([this.shell.terminalWork(), includeRemote ? this.remotePool?.activity() : undefined])
      .then(([terminal, remote]) => ({ terminalRevision, remoteRevision, terminal, remote }));
  }
  /**
   * Every scan yields, so a terminal or remote workspace another frame created
   * or touched while the caller waited on more scans counts as unverified
   * rather than idle. A view without a sample was not scanned at all.
   */
  workActivity(sample: WorkSample | undefined, includeRemote = true): WorkActivity {
    const terminal = sample?.terminalRevision === this.shell.terminalRevision
      ? sample.terminal : { commands: 0, unknown: this.shell.terminals.size };
    const pooled = Boolean(includeRemote && this.remotePool?.hasConnectedClients);
    const remote = pooled
      ? sample?.remote ?? { running: 0, commands: 0, unknown: 0 }
      : { running: 0, commands: 0, unknown: 0 };
    return {
      commands: this.shell.running.size + terminal.commands + remote.commands,
      terminals: this.shell.terminals.size,
      terminalUnknown: terminal.unknown,
      remoteRunning: remote.running,
      remoteUnknown: pooled && sample?.remoteRevision !== this.remotePool?.activityRevision
        ? Math.max(remote.unknown, 1) : remote.unknown,
    };
  }
  /** Progress baselines of background runs, replayed when their session returns to view. */
  readonly progress = new ProgressLedger({
    isLiveSession: (id) => Boolean(this.registry.entry(id)),
    viewedGraphId: () => this.current?.graph?.id,
  });
  /** The client of the remote workspace in view, pooled or freshly connected. */
  get wsl(): WslHostClient | undefined {
    return this.remotePool?.active()?.client;
  }
  constructor(path: string | null, platform: Platform, host: HostContext | "remote-project") {
    path = path ? resolve(path) : null;
    this.localProjectPath = path;
    this.project = path ? { name: basename(path), path } : null;
    this.platform = platform;
    this.settings = new SettingsService(path);
    this.sharedView = host !== "remote-project";
    // A remote project host owns a host of its own: its entries stream through
    // the broker the desktop installs on the project runtime once connected.
    this.host = host === "remote-project"
      ? new HostContext(platform, this.settings, entry => this.createSessionRuntime(entry), "remote-project")
      : host;
    // A remote project host has no client of its own: its extension dialogs
    // reach the desktop as events. Its registry's "sessions" events stay here,
    // where the view's own routing republishes them.
    if (host === "remote-project") this.host.onEvent(event => {
      if (event.type !== "sessions") this.emit(event);
    });
    this.library = new LibraryService();
    this.workspace = new WorkspaceService(path);
    this.git = new GitService(path);
    this.shell = new ShellService(path, (e) => this.emit(e));
    const dir = path
      ? configuredSessionDir(path, this.settings.bundle())
      : null;
    this.files = new SessionFiles(path, dir, path && dir ? sessionReadDirs(path, dir) : []);
    this.projectRuntime = new PiRuntime(path, dir, (e) => this.emit(e), (url) => this.platform.openExternal(url), this.dialogs);
    this.projectRuntime.getPromptCustomization = () => this.host.promptCustomization ?? this.settings.bundle().app.promptCustomization;
    this.registry = new SessionRegistry(this.host.registry.store, (entry, event) => this.routeSessionEvent(entry, event));
    if (host === "remote-project") return;

    this.remotePool = new RemoteWorkspacePool({
      emit: e => this.emit(e),
      projectRuntime: this.projectRuntime,
      settings: this.settings,
      projectGroups: () => this.projectGroups(),
      rememberProject: (sessions, project) => this.rememberProject(sessions, project),
      rememberSnapshot: (project, snapshot) => this.rememberSnapshot(project, snapshot),
      view: {
        nextRequest: () => ++this.viewRequest,
        request: () => this.viewRequest,
        isCurrent: request => request === this.viewRequest,
        project: () => this.project,
        current: () => this.current,
        setCurrent: snapshot => { this.current = snapshot; },
        // A committed workspace adopts the registry's own restore, like configure().
        enter: project => {
          this.setViewedProject(project);
          return this.restoreCurrent();
        },
        // A reactivated pooled workspace restores through its host instead.
        enterEmpty: project => {
          this.setViewedProject(project);
          this.registry.viewProject(projectId(project));
          this.current = undefined;
        },
      },
    });
    this.detachTaskHost = registerRemotePixieTasks(this);
  }

  /**
   * A remote project host's registry builds each entry's runtime with the
   * entry's frozen project. Broker state lives on the project runtime; cloning
   * it here keeps sessions created after the desktop connects streaming
   * through its broker.
   */
  createSessionRuntime(entry: SessionEntry): GraphRuntime {
    const runtime = this.host.createSessionRuntime(entry);
    runtime.main.broker.adopt(this.projectRuntime.broker);
    runtime.main.getPromptCustomization = this.projectRuntime.getPromptCustomization;
    return runtime;
  }
  private routeSessionEvent(entry: SessionEntry, pushed: DesktopEvent) {
    // A runtime that is no longer its entry's (closed underneath a disposal)
    // must not publish: its baselines would outlive the epoch record that
    // would have invalidated them on reopen.
    if (!entry.runtime) return;
    if (pushed.type !== "agent") {
      if (pushed.type === "sessions") {
        const current = pushed.payload.current;
        if (current && !this.registry.isActive(entry)) {
          // A background session settled: refresh history and the list, never the view.
          this.progress.noteEpoch(current);
          this.scheduleHistoryRefresh(entry);
          return;
        }
        if (current) this.current = current;
      }
      // A parked session's notices are dropped like a pooled host's — an
      // invisible workspace must not toast; its failed run settles onto the
      // row and the session's own error state instead.
      if (!this.registry.isActive(entry)) return;
      this.emit(pushed);
      return;
    }
    // Main-line events outside a scoped run still identify their session, so
    // progress baselines stay per-session across view switches.
    let p = pushed.payload;
    let routed = pushed;
    if (!p.graphId) {
      p = { ...p, graphId: entry.path };
      routed = { ...pushed, payload: p };
    }
    if (this.registry.isActive(entry)) this.emit(routed);
    else this.progress.record(routed);   // token streams of background runs are recorded for their return, never forwarded
    // GraphRuntime publishes child snapshots after updating its worker. Taking
    // one here would broadcast the old worker state, then the new state again.
    const childEvent = Boolean(p?.graphId && p.branchId && p.branchId !== "main");
    if (!childEvent && refreshesSessionSnapshot(p.type)) {
      try {
        const snapshot = entry.runtime.snapshot();
        if (this.registry.isActive(entry)) {
          // Task state follows lifecycle events at once; only its history write waits.
          if (p.type !== "entry_appended") this.host.publishSnapshot(entry.project, snapshot);
          this.current = snapshot;
          this.emit({ type: "sessions", payload: { current: snapshot } });
        }
        this.scheduleHistoryRefresh(entry);
      } catch (e) { debugLog("controller: live snapshot refresh", e); }
    }
  }
  private readonly historyRefresh = new Map<SessionEntry, NodeJS.Timeout>();
  /**
   * Coalesces history bookkeeping to one settings write per burst, for the
   * session in view and background ones alike: a tool-heavy run settles many
   * lifecycle events per second, and every write resends the whole file.
   */
  scheduleHistoryRefresh(entry: SessionEntry) {
    if (this.historyRefresh.has(entry)) return;
    const timer = setTimeout(() => {
      this.historyRefresh.delete(entry);
      // A disposed entry must not publish a refresh for a project that may have
      // just been removed from the list or moved to another session directory.
      if (this.registry.entry(entry.path) !== entry) return;
      const snapshot = this.registry.snapshotOf(entry);
      if (snapshot?.session.path) this.rememberSnapshot(entry.project, snapshot);
      // The session in view drives its own row through its snapshots.
      if (this.registry.isActive(entry)) return;
      // Decorated project groups carry running markers and fresh rows for
      // every project, not just the one in view.
      try { this.emit({ type: "sessions", payload: { projects: this.projectGroups() } }); } catch (e) { debugLog("controller: project groups emit", e); }
    }, 500);
    timer.unref();
    this.historyRefresh.set(entry, timer);
  }
  /** Quitting must not lose the last history write to the coalescing window. */
  private flushHistoryRefresh() {
    for (const [entry, timer] of [...this.historyRefresh]) {
      clearTimeout(timer);
      this.historyRefresh.delete(entry);
      const snapshot = this.registry.snapshotOf(entry);
      if (snapshot?.session.path) this.rememberSnapshot(entry.project, snapshot);
    }
  }
  /** The entry the view is showing in the active project, if any. */
  activeEntry(): SessionEntry | undefined {
    return this.project ? this.registry.activeOf(projectId(this.project)) : undefined;
  }
  /**
   * Resolves a session path to a live entry even when another project is in
   * view; unopened sessions still have to pass the active project's check.
   */
  entryFor(raw: string): { entry: SessionEntry; path: string } | undefined {
    const resolved = this.registry.resolve(raw);
    if (resolved) return resolved;
    try {
      const path = this.files.managed(raw);
      const entry = this.registry.entry(path);
      return entry ? { entry, path } : undefined;
    } catch {
      return undefined;
    }
  }
  restoreCurrent(): SessionSnapshot | undefined {
    const entry = this.registry.viewProject(this.project ? projectId(this.project) : "");
    return entry ? this.registry.snapshotOf(entry) : undefined;
  }
  onEvent(f: (e: DesktopEvent) => void, patches = false) {
    const encode = patches ? sessionEventEncoder() : undefined;
    const listener = encode ? (event: DesktopEvent) => f(encode(event)) : f;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(e: DesktopEvent) {
    this.progress.ingest(e);
    this.listeners.forEach((f) => f(e));
  }
  configure(path: string | null) {
    ++this.viewRequest;
    if (path) {
      path = resolve(path);
      if (!existsSync(path)) throw new Error("Project not found");
      this.localProjectPath = path;
      this.setViewedProject({ name: basename(path), path });
      this.settings.setProject(path);
      this.settings.lastProject(path);
    } else {
      this.localProjectPath = null;
      this.setViewedProject(null);
      this.settings.setProject(null);
    }
    this.workspace.setRoot(path);
    this.git.setRoot(path);
    this.shell.setRoot(path);
    const dir = path
      ? configuredSessionDir(path, this.settings.bundle())
      : null;
    this.files = new SessionFiles(path, dir, path && dir ? sessionReadDirs(path, dir) : []);
    this.projectRuntime.setProject(path, dir);
    // Session entries survive project switches; the view restores whatever was
    // last active in the project being entered.
    this.current = this.restoreCurrent();
  }
  projectGroups(): ProjectGroup[] {
    const active = this.project ? projectId(this.project) : "";
    const marks = this.library.marks();
    const running = this.registry.runningPaths();
    const pinned = new Set(marks.pinned),
      archivedSessions = new Set(marks.archivedSessions),
      archivedProjects = new Set(marks.archivedProjects);
    return this.settings.projectHistory().map((record) => ({
      ...record,
      connected: record.project.remote
        ? Boolean(this.remotePool?.slot(record.id)?.client.connected)
        : record.id === active,
      archived: archivedProjects.has(record.id) || undefined,
      // History snapshots embed whatever flags were current when remembered;
      // the library sidecar is the source of truth, so reapply it here.
      sessions: record.sessions.map((session) => ({
        ...session,
        pinned: pinned.has(session.path) || undefined,
        archived: archivedSessions.has(session.path) || undefined,
        running: (record.project.remote
          ? this.remotePool?.slot(record.id)?.client.connected && session.running
          : running.has(session.path)) || undefined,
      })),
    }));
  }
  rememberProject(sessions: SessionSummary[], project: ProjectInfo | null = this.project) {
    if (!project) return this.projectGroups();
    this.settings.rememberProject(project, sessions);
    return this.projectGroups();
  }
  rememberSnapshot(project: ProjectInfo | null, snapshot: SessionSnapshot) {
    if (!project) return;
    this.host.publishSnapshot(project, snapshot);
    const old = this.settings.projectHistory().find(
      (record) => record.id === projectId(project),
    )?.sessions ?? [];
    this.settings.rememberProject(project, [
      { ...snapshot.session, running: isSessionRunning(snapshot) || undefined },
      ...old.filter((session) => session.path !== snapshot.session.path),
    ]);
  }
  /** The view's bundle after a project selection; a selection that moved on while reading fails the call. */
  async projectBundle(): Promise<BootstrapData> {
    const selected = this.viewRequest;
    const sessions = this.project ? await this.sessions() : [];
    if (selected !== this.viewRequest) throw new Error("Project selection changed");
    return {
      project: this.project,
      sessions,
      projects: this.rememberProject(sessions),
      settings: this.settings.bundle(),
      layout: this.settings.layout(),
      current: this.current,
    };
  }
  async sessions() {
    const files = this.files;
    const running = this.registry.runningPaths();
    const decorate = (list: SessionSummary[]) => {
      const marks = this.library.marks();
      const pinned = new Set(marks.pinned),
        archivedSessions = new Set(marks.archivedSessions);
      return list.map((x) => ({
        ...x,
        running: running.has(x.path) || undefined,
        pinned: pinned.has(x.path) || undefined,
        archived: archivedSessions.has(x.path) || undefined,
      }));
    };
    const lists = await Promise.all(files.dirs.filter(dir => existsSync(dir)).map(async dir => {
      try {
        const inHistory = projectHistoryFilter(dir);
        return (await this.projectRuntime.list(dir)).filter(session => inHistory(session.path));
      } catch { /* Fall back per directory so one failure does not hide other history. */ }
      return files.listDirectory(dir);
    }));
    const sessions = [...new Map(lists.flat().map(session => [session.path, session])).values()];
    return decorate(sessions.sort((a, b) => b.modified.localeCompare(a.modified)));
  }
  private setViewedProject(project: ProjectInfo | null) {
    const previous = this.project;
    this.project = project;
    if ((previous && projectId(previous)) !== (project && projectId(project))) {
      selectPixieProject(this, previous !== null, true);
    }
  }

  invoke(route: DesktopRoute, raw?: unknown, sessionPath?: string): Promise<unknown> {
    if (route !== "shell.run") return this.invokeRoute(route, raw, sessionPath);
    const pending = Symbol();
    this.host.pendingShellRuns.add(pending);
    return this.invokeRoute(route, raw, sessionPath).finally(() => { this.host.pendingShellRuns.delete(pending); });
  }
  private async invokeRoute(route: DesktopRoute, raw?: unknown, sessionPath?: string): Promise<unknown> {
    const parsed = parseRoute(route, raw);
    if (!this.remotePool) {
      if (!desktopRoutes[route].remote) throw new Error("This route requires the local host");
      if ((parsed.route === "settings.update" || parsed.route === "settings.reset") && parsed.input.scope === "app")
        throw new Error("App settings are local-only");
    }
    const request = route === "session.open" || route === "remote.disconnect"
      || (parsed.route === "agent.control" && parsed.input.action === "newSession") ? ++this.viewRequest : this.viewRequest;
    if (this.wsl && route === "session.import") throw new Error("Importing sessions into a remote host is not available yet");
    if (this.wsl && shouldForward(parsed)) {
      const result = await forwardRemoteRoute(this, parsed, request, sessionPath);
      if ((parsed.route === "settings.update" || parsed.route === "settings.reset") && parsed.input.scope === "app"
        && (parsed.route === "settings.reset" || Object.hasOwn(parsed.input.patch, "promptCustomization")))
        await this.pool.syncPromptCustomization();
      return result;
    }
    const scope = desktopRoutes[route].scope;
    if (scope === "localProject" && (!this.project || this.project.remote)) throw new Error("The project session host is unavailable");
    if (scope === "project" && !this.project) throw new Error("Open a project first");
    if (!runsOnHost(parsed)) throw new Error("This route requires the desktop client");
    return this.dispatchLocal(parsed, request, sessionPath);
  }
  private dispatchLocal<R extends HostRoute>(parsed: RouteRequest<R>, request: number, sessionPath?: string) {
    return this.handlers[parsed.route](parsed.input, request, sessionPath);
  }
  private readonly pixieRoutes = createPixieRoutes(this);
  private readonly handlers: RouteHandlers = {
    ...createAppRoutes(this),
    ...createSessionRoutes(this),
    ...createRemoteRoutes(this),
    ...this.pixieRoutes,
    ...createSettingsRoutes(this),
    ...createWorkspaceRoutes(this),
  };

  /** Graceful shutdown: flush pending history, abort runs, release ownership. */
  closeSessions(): Promise<void> {
    this.flushHistoryRefresh();
    return this.registry.disposeAll();
  }
  /** Release desktop UI resources while preserving its selection and ongoing work. */
  suspend() {
    this.flushHistoryRefresh();
    this.listeners.clear();
    this.shell.dispose();
  }
  /** Permanently removes a client view from the shared registry. */
  detach() {
    this.detachTaskHost?.();
    this.suspend();
    this.registry.detach();
    this.progress.clear();
  }
  /** Full shutdown: local sessions, Pixie, and every pooled host, awaited together. */
  closeAll(): Promise<void> {
    this.dialogs.cancel();
    return Promise.all([this.closeSessions(), this.host.pixie?.close(), this.remotePool?.closeAllRemote()]).then(() => {});
  }
  dispose() {
    this.progress.clear();
    this.shell.dispose();
    void this.closeAll().catch(() => {});
  }
}
