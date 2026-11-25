import { refreshesSessionSnapshot } from "./agent-event-forwarder.js";
import { confirmDeletion, requireTerminalTrust, shellRefusal } from "./route-confirmation.js";
import { projectMemoryIndexes, projectSessionFile, readProjectMemory } from "./project-memory.js";
import { pixieProjectMemory, type ProjectMemoryIndex } from "../shared/pixie-prompt.js";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, parse, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { debugLog, logFile } from "./debug-log.js";
import type {
  AgentControl,
  DesktopEvent,
  DesktopRoute,
  ProjectGroup,
  ProjectInfo,
  RawSessionEntry,
  SessionSnapshot,
  SessionHistoryWindow,
  SessionSummary,
  SettingsBundle,
} from "../shared/types.js";
import { projectId } from "../shared/types.js";
import { isPromptImage } from "../shared/images.js";
import { desktopRoutes, parseRoute, runsOnHost, shouldForward, type HostRoute, type RouteRequest, type ValidatedInput, type WireContract } from "../shared/contracts.js";
import { canonicalPath, pixieSessionDirs } from "./paths.js";
import { HostContext, taskHistoryWindow } from "./host-context.js";
import { createHash } from "node:crypto";
import { isSessionRunning, parseSessionJsonl, projectSession, promptRecall, searchGraphNodeIds, validateHistoryWindow, windowEntries } from "../shared/session.js";
import { sessionEventEncoder } from "../shared/session-updates.js";
import { headlessCanvas } from "./pixie-headless-canvas.js";
import type { UsageRange, UsageFilters } from "../shared/usage.js";
import { catalogPolicy, isCatalogControl } from "./catalog-control.js";
import { PiRuntime } from "./pi-runtime.js";
import { pixieWorkspace } from "./pixie-runtime.js";
import type { CanvasCommand } from "../shared/canvas.js";
import { GraphRuntime } from "./graph-runtime.js";
import { GraphSnapshotCache } from "./graph-snapshot.js";
import { ProgressLedger } from "./progress-ledger.js";
import { RemoteWorkspacePool, migratesSession, unavailable, type RemoteSlot } from "./remote-pool.js";
import { SessionRegistry, type SessionEntry } from "./session-registry.js";
import { LibraryService } from "./library.js";
import { readFileChange } from "./file-changes.js";
import { WslHostClient } from "./wsl-host-client.js";
import { durableWrite, GraphFiles, sessionModifiedAt } from "./graph-files.js";
import { listSshHosts } from "./ssh-host-installer.js";
import {
  configuredSessionDir,
  GitService,
  historySessionDir,
  managedSessionFile,
  sessionReadDirs,
  SessionFiles,
  ShellService,
  WorkspaceService,
} from "./services.js";
import { SettingsService } from "./settings.js";
export interface Platform {
  canvas?(command: CanvasCommand): Promise<unknown>;
  pickProject(): Promise<string | undefined>;
  pickSession(): Promise<string | undefined>;
  confirm(message: string, detail?: string): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  /** Chromium's system proxy/PAC decision for the independent execution host. */
  resolveProxy?(url: string): Promise<string>;
  /** Desktop power assertion; the execution host aggregates task activity. */
  setKeepAwake?(active: boolean, keepScreenOn?: boolean): void | Promise<void>;
  openPath(path: string): Promise<void>;
  /** Windows opens the system Open With dialog; macOS a native app picker. */
  openWith(path: string): Promise<void>;
  /** Linux lists .desktop applications registered for the file's MIME type. */
  openWithApps(path: string): Promise<{ id: string; name: string }[]>;
  /** Launches one of the openWithApps entries on Linux. */
  openWithApp(path: string, appId: string): Promise<void>;
  showItemInFolder(path: string): void | Promise<void>;
  quit(): void | Promise<void>;
}
type RouteHandlers = {
  [R in HostRoute]: (input: ValidatedInput<R>, request: number, sessionPath?: string) => Promise<WireContract<R>["output"]>
};

export class MainController {
  readonly host: HostContext;
  private readonly sharedView: boolean;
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
  private readonly remotePool?: RemoteWorkspacePool;
  get pool() {
    if (!this.remotePool) throw new Error("Remote connections require the local host");
    return this.remotePool;
  }
  private detachTaskHost?: () => void;
  private viewRequest = 0;
  private remoteImages?: {
    client: WslHostClient; session: string; epoch?: string; source?: WeakRef<SessionSnapshot>; bytes: number;
    entries: Map<string, { promise: Promise<RawSessionEntry | undefined>; bytes: number }>;
  };
  get hasPendingWork() { return this.host.hasPendingWork; }
  listeners = new Set<(e: DesktopEvent) => void>();
  /** Progress baselines of background runs, replayed when their session returns to view. */
  readonly progress = new ProgressLedger({
    isLiveSession: (id) => Boolean(this.registry.entry(id)),
    viewedGraphId: () => this.current?.graph?.id,
  });
  /** The client of the remote workspace in view, pooled or freshly connected. */
  get wsl(): WslHostClient | undefined {
    return this.remotePool?.active()?.client;
  }
  get remoteBrokerModels(): Set<string> {
    const slot = this.remotePool?.active();
    return (slot && this.remotePool?.brokerModelsFor(slot.client)) ?? new Set<string>();
  }
  constructor(path: string | null, platform: Platform, host?: HostContext | "remote-project") {
    path = path ? resolve(path) : null;
    this.localProjectPath = path;
    this.project = path ? { name: basename(path), path } : null;
    this.platform = platform;
    this.settings = new SettingsService(path);
    const sharedHost = host === "remote-project" ? undefined : host;
    this.sharedView = !!sharedHost;
    this.host = sharedHost ?? new HostContext(platform, this.settings, entry => this.createSessionRuntime(entry), host === "remote-project" ? host : "local");
    if (!sharedHost) this.host.onEvent(event => {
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
      platform,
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
    this.detachTaskHost = this.pixie.registerTaskHost({
      available: target => !!target.project.remote && Boolean(this.pool.slot(projectId(target.project))?.client.connected),
      snapshot: target => this.pool.slot(projectId(target.project))!.client.request<SessionSnapshot>("session.snapshot", undefined, undefined, target.session),
      control: async (target, input) => {
        const slot = this.pool.slot(projectId(target.project));
        if (!slot?.client.connected) throw new Error("Remote task host is disconnected");
        slot.lastActivity = Date.now();
        const result = await slot.client.request<SessionSnapshot>("agent.control", input, undefined, target.session);
        this.pixie.tasks.observe(target.project, result);
        return result;
      },
      read: async (target, leafId, limit = 40) => {
        const page = await this.pool.slot(projectId(target.project))!.client.request<SessionHistoryWindow>("session.branchWindow", {
          session: target.session, leafId, limit, bytes: 4 << 20,
        }, undefined, target.session);
        return taskHistoryWindow(target.session, leafId, limit, page);
      },
    });
  }

  /** A headless canvas for terminal-driven Pixie turns: this project's session tree, no view. */
  private headlessCanvas(conversation: SessionSnapshot) {
    const stateFile = conversation.session.path + ".canvas";
    const project = this.project && projectId(this.project);
    let path: string | undefined;
    try {
      const saved = JSON.parse(readFileSync(stateFile, "utf8"));
      if (saved?.project === project && typeof saved.path === "string") path = saved.path;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return headlessCanvas({
      project: () => this.project,
      listSessions: () => this.project ? this.invoke("session.list") as Promise<SessionSummary[]> : Promise.resolve([]),
      openSession: path => this.invoke("session.open", { path, projectOnly: true }) as Promise<SessionSnapshot>,
      createSession: () => this.invoke("agent.control", { action: "newSession" }) as Promise<SessionSnapshot>,
      control: (path, input) => this.invoke("agent.control", input, path) as Promise<SessionSnapshot>,
    }, path, selected => durableWrite(stateFile, JSON.stringify({ project, path: selected })));
  }

  /**
   * Registry entries build their own runtime with the entry's frozen project.
   * Broker state lives on the project runtime; cloning it here keeps sessions
   * created after a remote host connects streaming through the desktop broker.
   */
  createSessionRuntime(entry: SessionEntry): GraphRuntime {
    const runtime = this.host.createSessionRuntime(entry);
    runtime.main.modelBroker = this.projectRuntime.modelBroker;
    runtime.main.brokerProviders = new Set(this.projectRuntime.brokerProviders);
    runtime.main.brokerModels = [...this.projectRuntime.brokerModels];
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
        if (current) this.host.pixie?.tasks.observe(entry.project, current);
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
          if (p.type !== "entry_appended") this.host.pixie?.tasks.observe(entry.project, snapshot);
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
  private scheduleHistoryRefresh(entry: SessionEntry) {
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
  private activeEntry(): SessionEntry | undefined {
    return this.project ? this.registry.activeOf(projectId(this.project)) : undefined;
  }
  /** Keeps a background project's own history in step with what happened to one of its sessions. */
  private rememberOwnerProject(entry: SessionEntry, update: (sessions: SessionSummary[]) => SessionSummary[]) {
    if (!this.project || projectId(entry.project) === projectId(this.project)) return;
    const record = this.settings.projectHistory().find(item => item.id === projectId(entry.project));
    if (record) this.settings.rememberProject(entry.project, update(record.sessions));
  }
  /**
   * Resolves a session path to a live entry even when another project is in
   * view; unopened sessions still have to pass the active project's check.
   */
  private entryFor(raw: string): { entry: SessionEntry; path: string } | undefined {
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
  private async stopSession(path: string, owner?: string) {
    const entry = this.entryFor(path)?.entry;
    if (entry?.runtime && (!owner || projectId(entry.project) === owner)) {
      const runtime = entry.runtime;
      const runs = this.registry.snapshotOf(entry)?.graph?.runs.filter(run => run.status === "running") ?? [];
      // Aborts are best-effort per run: one refusal must not fail the stop
      // while the other runs' aborts are already in flight.
      await Promise.allSettled(runs.map(run => runtime.control({ action: "branchAbort", branchId: run.branchId, runId: run.runId })));
      this.scheduleHistoryRefresh(entry);
      if (runtime.needsReopen) throw new Error(runtime.snapshot().graph?.storageError ?? "Session storage needs recovery");
      return { stopped: Boolean(runs.length) };
    }
    const slot = owner ? this.remotePool?.slot(owner) : this.remotePool?.active();
    if (slot) {
      if (!slot.client.connected) throw new Error("Remote host is not connected");
      slot.lastActivity = Date.now();
      // The desktop project id selects the host; the host resolves its own path.
      const result = await slot.client.request<{ stopped: boolean }>("session.stop", { path });
      const sessions = await slot.client.request<SessionSummary[]>("session.list");
      this.rememberProject(sessions, slot.project);
      this.emit({ type: "sessions", payload: { projects: this.projectGroups() } });
      return result;
    }
    if (owner && /^(?:ssh|wsl):/u.test(owner)) throw new Error("Remote host is not connected");
    return { stopped: false };
  }
  /** Routes project defaults and catalogs independently of the selected session. */
  private async controlAgent(input: AgentControl, sessionPath?: string): Promise<{ result: unknown; entry?: SessionEntry }> {
    if (input.action === "setPromptCustomization") {
      // Remote desktops sync a host-wide default, including future sessions.
      // Existing runtimes and workers read this same source before each run.
      this.host.promptCustomization = input.customization;
      return { result: { ok: true } };
    }
    if (input.action === "newSession") {
      const entry = this.activeEntry();
      // A failed node deletion recovers by reusing the old close-and-create
      // semantics on the same runtime; otherwise a new session is a new entry
      // and the previous one keeps running in the background.
      if (entry?.runtime?.recovering && !this.sharedView && entry.dir && this.files.dir
        && canonicalPath(entry.dir) === canonicalPath(this.files.dir)) {
        const result = await entry.runtime.control(input);
        this.followRuntimeFile(entry);
        return { result, entry };
      }
      if (!this.project) throw new Error("Open a project first");
      const project = this.project;
      const files = this.files;
      const result = await this.registry.create(
        project,
        files.dir,
        // Canonicalize through the session files service so junctioned and
        // symlinked projects key and look up the same entry.
        async () => files.managed(await this.projectRuntime.createSessionFile()),
      );
      return { result, entry: this.registry.entry((result as SessionSnapshot).session.path) };
    }
    if (isCatalogControl(input)) {
      const result = await this.projectRuntime.control(input);
      // Every open session holds its own copy of the catalog, so a change has
      // to be pushed or the new model is invisible until the session reopens.
      if (input.action === "setBrokerProviders") await this.adoptProjectBroker();
      else if (["deploy", "sync", "revoke"].includes(catalogPolicy[input.action])) await this.pushCatalogs(input);
      return { result };
    }
    // The prompt preview works with or without an open session: an open one
    // answers with its live rendering, otherwise the project runtime builds a
    // throwaway in-memory session so the settings page never goes blank.
    if (input.action === "systemPromptPreview") {
      const entry = sessionPath ? this.entryFor(sessionPath)?.entry : this.activeEntry();
      const result = await (entry?.runtime ?? this.projectRuntime).control(input);
      return { result, entry };
    }
    const entry = sessionPath ? this.entryFor(sessionPath)?.entry : this.activeEntry();
    if (!entry?.runtime) throw new Error("Open a session first");
    if (this.sharedView && (input.action === "fork" || input.action === "clone")) {
      const runtime = entry.runtime;
      const result = await this.registry.create(entry.project, entry.dir,
        () => runtime.copySession(input.action === "fork" ? input.entryId : undefined));
      return { result, entry: this.registry.entry(result.session.path) };
    }
    const result = await entry.runtime.control(input);
    // Fork and clone move this runtime to the new session file they created;
    // the entry's key must follow it or the old row would serve the new file.
    if (migratesSession(input.action)) this.followRuntimeFile(entry);
    return { result, entry };
  }
  /** Points every open session runtime at the project runtime's broker catalog. */
  private async adoptProjectBroker() {
    for (const entry of this.registry.liveEntries())
      await entry.runtime?.adoptBroker(this.projectRuntime);
  }
  /** Re-reads the project runtime's catalog change into every open session. */
  private async pushCatalogs(input: AgentControl) {
    for (const entry of this.registry.liveEntries())
      // Best-effort per session: one stale runtime must not fail the settings reply.
      try { await entry.runtime?.adoptCatalog(input); } catch (e) { debugLog("controller: adoptCatalog", e); }
    try { await this.host.pixie?.reload(); } catch (e) { debugLog("controller: pixie reload", e); }
  }
  /**
   * Re-binds an entry whose runtime moved to another session file (fork,
   * clone, deletion recovery). The key keeps the canonical realpath spelling
   * the registry compares; a miss falls back to the runtime's own spelling.
   */
  private followRuntimeFile(entry: SessionEntry) {
    let file = "";
    try { file = entry.runtime?.state().sessionFile ?? ""; } catch { /* closed underneath us */ }
    if (!file || file === entry.path) return;
    try { file = managedSessionFile(entry.dir, file); } catch { /* keep the runtime's spelling */ }
    this.registry.rekey(entry, file);
  }
  private restoreCurrent(): SessionSnapshot | undefined {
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
  remoteEvent(event: DesktopEvent, project?: ProjectInfo | null) {
    this.pool.remoteEvent(event, project);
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
  /** Test seam: subscribes a pre-existing connection as a pooled workspace. */
  installSlot(client: WslHostClient, project: ProjectInfo, settings: SettingsBundle): RemoteSlot {
    return this.pool.installSlot(client, project, settings);
  }
  /** Detaches the active remote workspace; pooled hosts of other projects keep serving them. */
  closeWsl() {
    return this.pool.closeWsl();
  }
  async connectWsl(distro: string, cwd: string, browse = false) {
    return this.pool.connectWsl(distro, cwd, browse);
  }
  async connectSsh(host: string, cwd: string, browse = false) {
    return this.pool.connectSsh(host, cwd, browse);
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
    if (project) this.host.pixie?.tasks.observe(project, snapshot);
    if (!project) return;
    const old = this.settings.projectHistory().find(
      (record) => record.id === projectId(project),
    )?.sessions ?? [];
    this.settings.rememberProject(project, [
      { ...snapshot.session, running: isSessionRunning(snapshot) || undefined },
      ...old.filter((session) => session.path !== snapshot.session.path),
    ]);
  }
  /**
   * Pixie's own session directories, appended to every usage scan: the
   * coordinator's usage is counted as its own agent category in both scopes,
   * separate from the canvas execution sessions of any project.
   */
  private pixieUsageScans(): Array<{ dir: string }> {
    if (!this.host.pixie) return [];
    return pixieSessionDirs()
      .map(dir => canonicalPath(dir))
      .filter(dir => existsSync(dir))
      .map(dir => ({ dir }));
  }
  /**
   * Session directories behind the usage panel's all-projects scope: every
   * local project in the history, the project in view first, plus Pixie's own
   * workspace. Remote projects stay on their hosts, which answer the same
   * route with their own scans.
   */
  private usageScans(bundle: SettingsBundle): Array<{ project?: { id: string; name: string; path: string }; dir: string }> {
    const current = this.project && !this.project.remote ? this.project : null;
    const projects = [
      ...(current ? [current] : []),
      ...this.settings
        .projectHistory()
        .filter((record) => !record.project.remote && record.project.path !== current?.path)
        .map((record) => record.project),
    ];
    // Keep every project for its summary ledger, even if its session directory
    // is missing or shared. The runtime deduplicates session-directory scans.
    const projectScans = projects
      .flatMap((project) => sessionReadDirs(project.path, historySessionDir(project, bundle)).map(dir => ({
        project: { id: projectId(project), name: project.name, path: project.path },
        dir,
      })));
    return [...projectScans, ...this.pixieUsageScans()];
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
        return await this.projectRuntime.list(dir);
      } catch { /* Fall back per directory so one failure does not hide other history. */ }
      return files.listDirectory(dir);
    }));
    const sessions = [...new Map(lists.flat().map(session => [session.path, session])).values()];
    return decorate(sessions.sort((a, b) => b.modified.localeCompare(a.modified)));
  }
  /** The snapshot a full-history read (paging, search, recall) falls back to
   * when no runtime serves the session: the view's own snapshot or a session
   * entry's read-only one. A live window whose runtime is gone cannot answer
   * those reads — serving it would fabricate the end of history — so it counts
   * as not open and the caller keeps its state and retries. */
  private readableSnapshotOf(session: string, entry?: SessionEntry): SessionSnapshot {
    const snapshot = this.current?.session.path === resolve(session) ? this.current
      : entry ? this.registry.snapshotOf(entry) : undefined;
    if (snapshot?.entriesComplete) return snapshot;
    throw new Error("Session is not open");
  }
  fallback(path: string, files = this.files, warn?: (message: string) => void): SessionSnapshot {
    const x = files.read(path),
      summary = files.list().find((s) => s.path === resolve(path)) ?? {
        id: String(x.header?.id ?? path),
        path: resolve(path),
        cwd: String(x.header?.cwd ?? files.cwd ?? path),
        created: String(x.header?.timestamp ?? new Date().toISOString()),
        modified: sessionModifiedAt(resolve(path), new Date().toISOString()),
        messageCount: x.entries.filter((e) => e.type === "message").length,
        firstMessage: "",
      },
      leaf = x.entries.at(-1)?.id ?? null;
    // An owned graph can still be viewed in full. Read its sidecar without
    // acquiring ownership or running recovery against another process's files.
    const graph = new GraphFiles(summary.path);
    try { graph.load({ readOnly: true }); }
    catch (error) {
      debugLog("controller: read-only graph metadata", error);
      graph.recoveryMessages.push(`Branch metadata unavailable: ${String(error)}`);
    }
    const selectedLeaf = graph.hasSavedLeaf && (graph.leafId === null || x.entries.some(entry => entry.id === graph.leafId))
      ? graph.leafId : leaf;
    const snapshot: SessionSnapshot = {
      session: summary,
      entries: x.entries,
      projection: projectSession(x.entries, selectedLeaf),
      runtime: unavailable(),
    };
    const branches = new Map<string, { snapshot: SessionSnapshot }>();
    for (const record of graph.records.values()) {
      try {
        const data = graph.readBranch(record, { readOnly: true });
        branches.set(record.id, { snapshot: { ...snapshot, entries: data.entries,
          projection: projectSession(data.entries, data.entries.at(-1)?.id ?? null) } });
      } catch (error) {
        debugLog(`controller: read-only branch ${record.id}`, error);
        graph.recoveryMessages.push(`Branch ${record.id} unavailable: ${String(error)}`);
      }
    }
    const cache = new GraphSnapshotCache();
    cache.update(graph, snapshot, branches);
    for (const record of graph.records.values()) {
      const error = cache.error(record.id);
      if (error) graph.recoveryMessages.push(`Branch ${record.id} unavailable: ${error}`);
    }
    if (graph.recoveryMessages.length) warn?.(`Read-only graph: ${graph.recoveryMessages.join("; ")}`);
    // A read-only view has no runtime to serve subsequent history reads. Keep
    // every canonical branch entry, not the live view's main-line wire window.
    return { ...snapshot, ...cache.view(snapshot, new Set(), new Set()), entries: cache.fullHistory(), entriesComplete: true };
  }
  /** Older hosts expose image bytes through history pages. Share that read
   * across thumbnails/full-size views and all images in the same message. */
  private async remoteImageEntry(snapshot: SessionSnapshot, entryId: string) {
    const client = this.wsl!;
    const sameHistory = (other?: SessionSnapshot) => other?.session.path === snapshot.session.path
      && (snapshot.graph?.epoch ? other.graph?.epoch === snapshot.graph.epoch : other === snapshot);
    let cache = this.remoteImages;
    const epoch = snapshot.graph?.epoch;
    if (!cache || cache.client !== client || cache.session !== snapshot.session.path || cache.epoch !== epoch
      || (!epoch && cache.source?.deref() !== snapshot))
      this.remoteImages = cache = { client, session: snapshot.session.path, epoch,
        source: epoch ? undefined : new WeakRef(snapshot), bytes: 0, entries: new Map() };
    const valid = () => this.wsl === client && sameHistory(this.current);
    let item = cache.entries.get(entryId);
    if (item) { cache.entries.delete(entryId); cache.entries.set(entryId, item); }
    else {
      const target = cache;
      const trim = () => {
        while (target.bytes > 48 * 1024 * 1024 || target.entries.size > 128) {
          const key = target.entries.keys().next().value!;
          target.bytes -= target.entries.get(key)!.bytes;
          target.entries.delete(key);
        }
      };
      item = { bytes: 0, promise: Promise.resolve(undefined) };
      const pending = item;
      item.promise = this.pool.invokeWsl({ route: "session.branchWindow", input: {
        session: snapshot.session.path, leafId: entryId, limit: 1, bytes: 4 << 20,
      } }).then(value => {
        const page = value as SessionHistoryWindow;
        validateHistoryWindow(page, snapshot.session.path, snapshot.graph?.epoch);
        if (!valid())
          throw new Error("Session changed; reopen the image");
        const record = page.entries.find(entry => entry.id === entryId);
        if (target.entries.get(entryId) === pending) {
          pending.bytes = record ? JSON.stringify(record).length * 2 : 0;
          target.bytes += pending.bytes;
          // Evict settled data as well as bounding the number of pending reads.
          trim();
          if (!record) target.entries.delete(entryId);
        }
        return record;
      }).catch(error => {
        if (target.entries.get(entryId) === pending) target.entries.delete(entryId);
        throw error;
      });
      cache.entries.set(entryId, item);
      trim();
    }
    const record = await item.promise;
    if (!valid()) throw new Error("Session changed; reopen the image");
    return record;
  }
  private setViewedProject(project: ProjectInfo | null) {
    const previous = this.project;
    this.project = project;
    if ((previous && projectId(previous)) !== (project && projectId(project))) {
      this.selectPixieProject(previous !== null, true);
    }
  }

  private selectPixieProject(switched = false, viewChange = false) {
    const project = this.project;
    this.host.pixie?.selectProject(project, async () => {
      if (project && (!this.project || projectId(this.project) !== projectId(project))) throw new Error("Project changed");
      const indexes = project ? await this.invoke("memory.indexes") as ProjectMemoryIndex[] : [];
      return pixieProjectMemory(indexes, Boolean(project?.remote));
    }, switched, async input => {
      if (!project || !this.project || projectId(project) !== projectId(this.project)) throw new Error("Project changed");
      return this.invoke("memory.read", input) as Promise<string>;
    }, this, viewChange, async path => {
      if (!project || project !== this.project) throw new Error("Project changed");
      const prepared = await this.invoke("session.prepare", { path }) as { path: string };
      if (project !== this.project) throw new Error("Project changed");
      return { project, session: prepared.path };
    });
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
    const request = route === "session.open" || route === "remote.disconnect" || route === "wsl.disconnect"
      || (parsed.route === "agent.control" && parsed.input.action === "newSession") ? ++this.viewRequest : this.viewRequest;
    if (this.wsl && route === "session.import") throw new Error("Importing sessions into a remote host is not available yet");
    if (this.wsl && shouldForward(parsed)) {
      const result = await this.pool.invokeWsl(parsed, request, sessionPath);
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
  private async disconnectWorkspace(request: number) {
    await this.pool.closeWsl();
    if (request !== this.viewRequest) throw new Error("Project selection changed");
    this.configure(this.localProjectPath);
    const selected = this.viewRequest;
    const sessions = await this.sessions();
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
  private async libraryResult() {
    return {
      // Only a locally open project has a live list here; a remote workspace
      // keeps the list the renderer already holds, and every mark still rides
      // back on the decorated project groups.
      sessions: this.project && !this.project.remote ? await this.sessions() : undefined,
      projects: this.projectGroups(),
    };
  }

  private async changePiSettings(scope: "global" | "project", patch?: Record<string, unknown>) {
    const project = this.project;
    if (project?.remote) throw new Error("Remote host is not connected");
    const path = project?.path ?? null;
    const previousDir = scope === "project" && path ? configuredSessionDir(path, this.settings.bundle(path)) : null;
    const bundle = patch ? await this.settings.updatePi(scope, patch, path) : await this.settings.resetPi(scope, path);
    if (scope === "global") {
      if (!patch || Object.hasOwn(patch, "conversationArchive"))
        for (const entry of this.registry.liveEntries())
          entry.runtime?.setConversationArchiveEnabled(bundle.piGlobal.conversationArchive?.enabled !== false);
    } else if (project && configuredSessionDir(project.path, bundle) !== previousDir) {
      const id = projectId(project);
      // Drain the original project's old session directory even if the view moved on.
      await this.registry.disposeProject(id).catch(error => debugLog("controller: close sessions after settings change", error));
      if (this.project && projectId(this.project) === id) {
        const dir = configuredSessionDir(project.path, this.settings.bundle(project.path));
        this.files = new SessionFiles(project.path, dir, sessionReadDirs(project.path, dir));
        this.projectRuntime.setProject(project.path, dir);
        this.current = this.restoreCurrent();
      }
    }
    // The client applies the reply to its current view, which may have moved during the write.
    return this.project === project ? bundle : this.remotePool?.viewedSettings() ?? this.settings.bundle();
  }

  private readonly appRoutes = {
    "ui.respond": async (v) => {
      if (v.projectId) {
        const slot = this.remotePool?.slot(v.projectId);
        if (!slot) throw new Error("Remote host is not connected");
        return slot.client.request("ui.respond", { id: v.id, value: v.value });
      }
      return this.dialogs.respond(v.id, v.value);
    },
    "ui.pending": async () => {
      return [...this.dialogs.list(), ...(await this.remotePool?.pendingDialogs() ?? [])];
    },
    "app.revealSession": async (v) => {
      const record = this.projectGroups().find((record) => record.id === v.id);
      const session = record?.sessions.find((session) => session.path === v.path);
      if (!record || !session) throw new Error("Session is not in the project history");
      const remote = record.project.remote;
      if (remote?.kind === "ssh") throw new Error("SSH sessions cannot be shown in the local file manager");
      let path = session.path;
      if (remote?.kind === "wsl") {
        if (process.platform !== "win32" || !remote.distro || /[\\/\x00]/.test(remote.distro) || !posix.isAbsolute(path) || /[\\\x00]/.test(path))
          throw new Error("Invalid WSL session path");
        path = `\\\\wsl.localhost\\${remote.distro}${posix.normalize(path).replaceAll("/", "\\")}`;
      } else {
        path = resolve(path);
      }
      await this.platform.showItemInFolder(path);
      return;
    },
    "app.openPath": async (v) => {
      // Local-side only: remote workspace files have no local filesystem path.
      if (this.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      await this.platform.openPath(this.workspace.safe(v.path));
    },
    "app.openFileLink": async (v) => {
      // Local-side only: remote workspace files have no local filesystem path.
      if (this.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      const href = v.href;
      let decoded: string;
      try { decoded = decodeURIComponent(href); } catch { decoded = href; }
      let url: URL | undefined;
      if (!/^[a-zA-Z]:[\\/]/.test(decoded)) {
        try { url = new URL(href); } catch { /* A relative or absolute filesystem path. */ }
      }
      if (url && url.protocol !== "file:") throw new Error("Expected a file link or filesystem path");
      let path = url ? fileURLToPath(url) : decoded;
      const resolvePath = (input: string) => {
        if (!isAbsolute(input)) return this.workspace.safe(input);
        const path = resolve(input);
        // file: URLs are explicitly absolute, including when their file is
        // missing. Never substitute a project file with the same name.
        if (url || existsSync(path) || (dirname(path) !== parse(path).root && existsSync(dirname(path)))) return path;
        // Preserve chat's /README.md project shorthand when no absolute target
        // exists; a real absolute target always takes precedence.
        try {
          const relative = this.workspace.safe(input.replace(/^[/\\]+/, ""));
          if (existsSync(relative)) return relative;
        } catch { /* No project-relative alternative; keep the absolute path. */ }
        return path;
      };
      // Parse before decoding so an encoded colon remains a filename character.
      const suffix = /:([1-9]\d*)$/.exec(url?.pathname ?? href);
      if (suffix && Number.isSafeInteger(Number(suffix[1]))) {
        // Markdown line references are not OS paths. POSIX also allows literal
        // :digits filenames; Windows must never probe alternate data streams.
        if (process.platform === "win32") path = path.slice(0, -suffix[0].length);
        else {
          try { statSync(resolvePath(path)); }
          catch (error) {
            if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            path = path.slice(0, -suffix[0].length);
          }
        }
      }
      await this.platform.openPath(resolvePath(path));
      return;
    },
    "app.openWith": async (v) => {
      if (this.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      await this.platform.openWith(this.workspace.safe(v.path));
      return;
    },
    "app.openWithApps": async (v) => {
      if (this.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      return this.platform.openWithApps(this.workspace.safe(v.path));
    },
    "app.openWithApp": async (v) => {
      if (this.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      await this.platform.openWithApp(this.workspace.safe(v.path), v.appId);
      return;
    },
    "app.openProject": async (v) => {
      const record = this.settings.projectHistory().find(
        (item) => item.id === v.id,
      );
      if (!record || record.project.remote)
        throw new Error("Local project is not in the project history");
      // The remote workspace stays pooled; its host keeps serving it.
      this.configure(record.project.path);
      const selected = this.viewRequest;
      const sessions = await this.sessions();
      if (selected !== this.viewRequest) throw new Error("Project selection changed");
      return {
        project: this.project,
        sessions,
        projects: this.rememberProject(sessions),
        settings: this.settings.bundle(),
        layout: this.settings.layout(),
        current: this.current,
      };
    },
    "app.revealLogs": async () => {
      const file = logFile();
      mkdirSync(dirname(file), { recursive: true });
      // Revealing the file itself points a bug report at what to send; before
      // the first failure there is only the empty folder to show.
      await this.platform.showItemInFolder(existsSync(file) ? file : dirname(file));
      return;
    },
    "app.forgetProject": async (v, request) => {
      const id = v.id;
      if (this.project && id === projectId(this.project))
        throw new Error("The open project cannot be removed from the list");
      const slot = this.pool.slot(id);
      const revision = slot?.activityRevision;
      if (slot && slot.client.connected && await this.pool.slotBusy(slot))
        throw new Error("Stop the running sessions and shell commands or disconnect the remote workspace before removing this project");
      if (request !== this.viewRequest || this.pool.slot(id) !== slot || slot?.activityRevision !== revision)
        throw new Error("Remote workspace activity changed. Retry removing this project.");
      if (this.registry.hasBusy(id))
        throw new Error("Stop the running sessions before removing this project");
      // Pooled hosts and live entries would write the forgotten project back
      // into the history through their events; they go with the entry.
      if (slot) {
        const connected = slot.client.connected;
        const stopped = await this.pool.dropIdleSlot(slot);
        if (connected && !stopped)
          throw new Error("The remote workspace did not confirm shutdown. Reconnect or disconnect it before removing this project.");
      }
      if (request !== this.viewRequest || this.pool.slot(id))
        throw new Error("Remote workspace changed. Retry removing this project.");
      await this.registry.disposeProject(id);
      if (request !== this.viewRequest || this.pool.slot(id))
        throw new Error("Remote workspace changed. Retry removing this project.");
      // Explicit removal also gives up on any previously disconnected host.
      this.pool.forgetHost(id);
      this.settings.forgetProject(id);
      return this.projectGroups();
    },
    "app.bootstrap": async () => {
      if (this.project?.remote && !this.wsl) {
        const { path, remote } = this.project;
        return remote.kind === "ssh" ? this.pool.connectSsh(remote.host, path) : this.pool.connectWsl(remote.distro, path);
      }
      if (this.wsl) return this.pool.wslBootstrap();
      const last = this.settings.bundle().app.lastProject;
      if (last && existsSync(last) && resolve(last) !== this.project?.path)
        this.configure(last);
      const selected = this.viewRequest;
      const sessions = this.project ? await this.sessions() : [];
      if (selected !== this.viewRequest) throw new Error("Project selection changed");
      return {
        project: this.project,
        sessions,
        projects: this.project
          ? this.rememberProject(sessions)
          : this.projectGroups(),
        settings: this.settings.bundle(),
        layout: this.settings.layout(),
        current: this.current,
      };
    },
    "app.pickProject": async () => {
      const p = await this.platform.pickProject();
      if (!p) return null;
      // The remote workspace stays pooled; its host keeps serving it.
      this.configure(p);
      const selected = this.viewRequest;
      const sessions = await this.sessions();
      if (selected !== this.viewRequest) throw new Error("Project selection changed");
      return {
        project: this.project,
        sessions,
        projects: this.rememberProject(sessions),
        settings: this.settings.bundle(),
        layout: this.settings.layout(),
      };
    },
    "app.openExternal": async (v) => {
      await this.platform.openExternal(v.url);
      return { ok: true };
    },
    "app.quit": async () => {
      await this.platform.quit();
      return { ok: true };
    },
  } satisfies Partial<RouteHandlers>;

  private readonly sessionRoutes = {
    "session.image": async (v) => {
      // Read only already-opened snapshots, including cached remote images.
      // Look up the entry by ID so deletion cannot make an old index show a different image.
      const current = this.current?.session.path === v.session ? this.current : undefined;
      const entry = current ? this.activeEntry() : this.entryFor(v.session)?.entry;
      const snapshot = current ?? (entry ? this.registry.snapshotOf(entry) : undefined);
      if (!snapshot) throw new Error("Image unavailable; reopen the session and try again");
      if (v.epoch && snapshot.graph?.epoch !== v.epoch) throw new Error("Session changed; reopen the image");
      // The snapshot's entries are a bounded window; the runtime holds the rest.
      let record = entry?.runtime?.entryById(v.entryId)
        ?? snapshot.entries.find(item => item.id === v.entryId);
      if (!record && current && this.wsl) record = await this.remoteImageEntry(snapshot, v.entryId);
      const message = record?.message as { content?: unknown } | undefined;
      const image = Array.isArray(message?.content) ? message.content[v.index] : undefined;
      if (!isPromptImage(image)) throw new Error("Image unavailable; reopen the session and try again");
      if (v.digest && v.digest !== createHash("sha256").update(image.mimeType).update("\0").update(image.data).digest("hex"))
        throw new Error("Image changed; reopen the image");
      return image;
    },
    "session.branchWindow": async (v) => {
      const leafId = v.leafId ?? null;
      const entry = this.entryFor(v.session)?.entry
        ?? (this.current?.session.path === resolve(v.session) ? this.activeEntry() : undefined);
      const byteLimit = v.bytes;
      if (entry?.runtime) return entry.runtime.branchWindow(leafId, v.limit, byteLimit);
      // A read-only fallback keeps its full entries; window them the same way.
      const snapshot = this.readableSnapshotOf(v.session, entry);
      return { ...windowEntries(snapshot.entries, leafId, v.limit, byteLimit),
        session: snapshot.session.path, epoch: snapshot.graph?.epoch };
    },
    "memory.read": async (v) => {
      return readProjectMemory(this.project!.path, this.files, v);
    },
    "memory.indexes": async () => {
      return projectMemoryIndexes(this.project!.path);
    },
    "session.search": async (v) => {
      const entry = this.entryFor(v.session)?.entry
        ?? (this.current?.session.path === resolve(v.session) ? this.activeEntry() : undefined);
      if (entry?.runtime) return { nodeIds: entry.runtime.searchEntries(v.query) };
      const snapshot = this.readableSnapshotOf(v.session, entry);
      return { nodeIds: searchGraphNodeIds(snapshot.projection, snapshot.entries, v.query) };
    },
    "session.prompts": async (v) => {
      const entry = this.entryFor(v.session)?.entry
        ?? (this.current?.session.path === resolve(v.session) ? this.activeEntry() : undefined);
      if (entry?.runtime) return { prompts: entry.runtime.promptRecall() };
      return { prompts: promptRecall(this.readableSnapshotOf(v.session, entry).entries) };
    },
    "session.stop": async (v) => {
      return this.stopSession(v.path, v.projectId);
    },
    "session.list": async (_v, request) => {
      return this.sessions().then((sessions) => {
        if (request === this.viewRequest) this.rememberProject(sessions);
        return sessions;
      });
    },
    "session.snapshot": async (_v, _request, sessionPath) => {
      const entry = sessionPath ? this.entryFor(sessionPath)?.entry : this.activeEntry();
      const current = entry?.runtime ? entry.runtime.snapshot() : sessionPath ? undefined : this.current;
      if (current && (!sessionPath || (entry && this.registry.isActive(entry)))) {
        this.current = current;
        this.emit({ type: "sessions", payload: { current, resync: true } });
        // Replay only the session in view; other buckets wait for their turn.
        const ledger = this.sharedView && this.registry.entry(current.graph?.id ?? "") ? this.host.progress : this.progress;
        for (const progress of ledger.replay(current.graph?.id)) this.emit(progress);
      }
      return current;
    },
    "session.prepare": async (v) => {
      const project = this.project!;
      const path = await projectSessionFile(this.files, v.path);
      if (this.project !== project) throw new Error("Project selection changed");
      await this.registry.openBackground(project, dirname(path), path);
      return { path };
    },
    "session.open": async (v, request) => {
      const project = this.project!;
      const files = this.files;
      const p = v.projectOnly ? await projectSessionFile(files, v.path) : files.managed(v.path);
      if (request !== this.viewRequest) throw new Error("Project selection changed");
      const snapshot = await this.registry.open(
        project,
        dirname(p),
        p,
        error => {
          const warn = (message: string) => {
            if (request === this.viewRequest) this.emit({ type: "notice", payload: { level: "warning", message } });
          };
          warn(`Read-only session: ${error instanceof Error ? error.message : String(error)}`);
          return this.fallback(p, files, warn);
        },
      );
      // The registry refuses a snapshot for an entry it no longer owns, and a
      // concurrent delete or project removal can dispose this one between the
      // two steps; publishing then would resurrect what was just removed.
      if (!this.registry.entry(p)) throw new Error("Session was closed while opening");
      if (request === this.viewRequest && this.registry.isActive(this.registry.entry(p)!))
        this.current = snapshot;
      this.rememberSnapshot(project, snapshot);
      return snapshot;
    },
    "session.import": async () => {
      const p = await this.platform.pickSession();
      if (!p) return null;
      try {
        await this.projectRuntime.validate(p);
      } catch (e) { debugLog("controller: session import validation", e); }
      const imported = this.files.import(p);
      return { imported, sessions: await this.sessions() };
    },
    "session.rename": async (v) => {
      const raw = v.path, name = v.name;
      const resolved = this.entryFor(raw);
      let renamed: SessionSnapshot | undefined;
      if (resolved?.entry.runtime) {
        // Renames go through the owning runtime; a static append would race
        // the background session's own writes.
        renamed = await resolved.entry.runtime.control({ action: "setName", name }) as SessionSnapshot;
        if (this.registry.isActive(resolved.entry)) this.current = renamed;
      }
      else {
        // Unopened or read-only sessions append the rename on disk; the
        // path is either entry-validated or checked against the project in view.
        const p = resolved?.path ?? this.files.managed(raw);
        try {
          await this.projectRuntime.rename(p, name);
        } catch {
          this.files.renameAt(p, name);
        }
      }
      if (resolved)
        this.rememberOwnerProject(resolved.entry, sessions => sessions.map(session =>
          session.path === resolved.path || session.path === raw
            ? renamed?.session ?? { ...session, name } : session));
      const sessions = await this.sessions();
      this.rememberProject(sessions);
      return { sessions, current: this.current };
    },
    "session.delete": async (v) => {
      const resolved = this.entryFor(v.path);
      const p = resolved?.path ?? this.files.managed(v.path);
      if (!await confirmDeletion(this.platform, this.settings.bundle(), p, v.confirmed))
        return { cancelled: true, sessions: await this.sessions() };
      if (resolved?.entry && this.registry.busy(resolved.entry))
        throw new Error("Stop the running session before deleting it");
      if (v.pristineOnly === true) {
        // Undo of "create session" must never destroy a file that grew
        // content behind the journal's back: only a message-free file may
        // be unlinked, and anything unreadable counts as grown.
        let pristine = false;
        try {
          pristine = !parseSessionJsonl(readFileSync(p, "utf8")).entries.some(e => e.type === "message");
        } catch {}
        if (!pristine) return { skipped: true, sessions: await this.sessions() };
      }
      // Disposal drains an open still in flight for this file — its late
      // settlement would otherwise resurrect the deleted session — and the
      // unlink runs inside the blocked window so no new open can build a
      // runtime between the close and the missing file.
      await this.registry.dispose(p, () => this.files.deleteAt(p));
      // A racing open can have settled the view during the drain; capture
      // the viewed path only now so that view still clears.
      const currentPath = this.current?.session.path;
      const deletingCurrent = Boolean(currentPath && canonicalPath(currentPath) === p);
      if (resolved)
        this.rememberOwnerProject(resolved.entry, sessions => sessions.filter(
          session => session.path !== p && session.path !== v.path,
        ));
      if (deletingCurrent) this.current = undefined;
      const sessions = await this.sessions();
      this.rememberProject(sessions);
      this.emit({ type: "sessions", payload: { deletedPath: deletingCurrent ? currentPath : v.path, sessions } });
      return { sessions };
    },
    "agent.control": async (v, request, sessionPath) => {
      const target = sessionPath ? this.entryFor(sessionPath)?.entry : undefined;
      if (sessionPath && !target) throw new Error("Target session is not open");
      const owner = target ? projectId(target.project) : this.project ? projectId(this.project) : "";
      const startsWork = ["prompt", "promptAt", "steer", "followUp", "bash", "compact"].includes(v.action);
      if (startsWork && this.host.gitSwitches.has(owner)) throw new Error("Wait for the Git branch switch to finish");
      if (startsWork) this.host.pendingAgentControls.set(owner, (this.host.pendingAgentControls.get(owner) ?? 0) + 1);
      try {
        const { result: r, entry } = await this.controlAgent(v, sessionPath);
        if (request === this.viewRequest && r && typeof r === "object" && "projection" in r && entry && this.registry.isActive(entry)) {
          this.current = r as SessionSnapshot;
          // Mutating actions append entries after the last agent event (e.g.
          // the node-footer usage record written when a prompt settles), and
          // the invoke reply only reaches the page that started the action —
          // a page reloaded mid-run loses it. Broadcast so every attached
          // renderer converges on the settled state. A background run's reply
          // carries its own snapshot and never drives the view.
          this.emit({ type: "sessions", payload: { current: this.current } });
        }
        return r;
      } finally {
        if (startsWork) {
          const remaining = this.host.pendingAgentControls.get(owner)! - 1;
          if (remaining) this.host.pendingAgentControls.set(owner, remaining);
          else this.host.pendingAgentControls.delete(owner);
        }
      }
    },
  } satisfies Partial<RouteHandlers>;

  private readonly remoteRoutes = {
    "wsl.list": async () => {
      return WslHostClient.distributions();
    },
    "wsl.names": async () => {
      return WslHostClient.names();
    },
    "ssh.list": async () => {
      return listSshHosts();
    },
    "remote.cancel": async () => {
      return this.pool.cancelRemote();
    },
    "remote.directories": async (v) => {
      return this.pool.browseDirectories(v);
    },
    "remote.deployed": async () => {
      return this.pool.deployedWorkspaces();
    },
    "remote.revoke": async (v) => {
      return this.pool.revokeDeployedCredentials(v.id);
    },
    "wsl.connect": async (v) => {
      return this.pool.connectWsl(v.distro, v.cwd, v.browse === true);
    },
    "ssh.connect": async (v) => {
      return this.pool.connectSsh(v.host, v.cwd, v.browse === true);
    },
    "remote.openProject": async (v) => {
      return this.pool.openRemoteProject(v.path);
    },
    "wsl.disconnect": async (_v, request) => {
      return this.disconnectWorkspace(request);
    },
    "remote.disconnect": async (_v, request) => {
      return this.disconnectWorkspace(request);
    },
  } satisfies Partial<RouteHandlers>;

  private readonly pixieRoutes = {
    "pixie.ensure": async (v) => {
      return this.pixie.ensureForProject(this.project, () => this.selectPixieProject(), v.prewarm === true);
    },
    "pixie.send": async (v) => {
      // Live turns drive the desktop's visible canvas; headless turns (the
      // terminal) address the host's session tree without one.
      const { canvas: mode, ...input } = v;
      return this.pixie.send(input, mode === "headless" ? { forSession: snapshot => this.headlessCanvas(snapshot) } : command => {
        if (!this.platform.canvas) throw new Error("This client has no canvas");
        return this.platform.canvas(command);
      }, () => this.selectPixieProject());
    },
    "pixie.stop": async () => {
      return this.pixie.stop();
    },
    "pixie.newSession": async () => {
      return this.pixie.newSession(() => this.selectPixieProject());
    },
    "pixie.sessions": async () => {
      return { sessions: await this.pixie.sessions() };
    },
    "pixie.switchSession": async (v) => {
      return this.pixie.switchSession(v.path, () => this.selectPixieProject());
    },
    "pixie.tasks": async () => {
      return { tasks: this.pixie.tasks.list().reverse().map(({ id, state, revision, parentTaskId, nodeId, error, notification, purpose, createdAt, updatedAt }) =>
      ({ id, state, revision, parentTaskId, nodeId, error, notification, purpose, createdAt, updatedAt })) };
    },
    "pixie.previewPrompt": async (v) => {
      return { text: await this.pixie.promptPreview(v) };
    },
    "pixie.reveal": async () => {
      this.platform.showItemInFolder(pixieWorkspace());
      return;
    },
    "pixie.clearHistory": async () => {
      if (
        this.settings.bundle().app.confirmDestructiveActions &&
        !(await this.platform.confirm("Delete every Pixie conversation and cancel its pending follow-ups?", pixieWorkspace()))
      )
        return { cancelled: true };
      return this.pixie.clearHistory(() => this.selectPixieProject());
    },
    "pixie.reload": async () => {
      return this.pixie.reload();
    },
  } satisfies Partial<RouteHandlers>;

  private readonly settingsRoutes = {
    "usage.balances": async (v) => {
      const queries = this.settings.bundle().app.usage?.balanceQueries ?? {};
      const runtime = await this.projectRuntime.modelRuntime();
      const providers = runtime.getProviders().filter((p: { id: string }) => !v.provider || p.id === v.provider);
      const balances = await Promise.all(providers.map(async (p: { id: string; name: string; baseUrl?: string }) => {
        const signal = AbortSignal.timeout(8000);
        try { if (!await runtime.checkAuth(p.id, { signal })) return undefined; }
        catch { return { provider: p.id, name: p.name, amounts: [], error: signal.aborted ? "timeout" : "credentials" }; }
        const model = runtime.getAllModels(p.id)[0];
        return this.host.providerBalances.read({ provider: p.id, name: p.name, baseUrl: model?.baseUrl ?? p.baseUrl,
          query: queries[p.id], auth: async signal => (await runtime.getAuth(model ?? p.id, { signal }))?.auth }, v.refresh === true, signal);
      }));
      return balances.filter(Boolean);
    },
    "usage.overview": async (v) => {
      const bundle = this.settings.bundle();
      const project = this.project;
      const scans =
        v.scope === "all"
          ? this.usageScans(bundle)
          : project && !project.remote && this.files.dir
            ? [...this.files.dirs.map(dir => ({
                project: {
                  id: projectId(project),
                  name: project.name,
                  path: project.path,
                },
                dir,
              })), ...this.pixieUsageScans()]
            : undefined;
      return this.projectRuntime.usageOverview(
        v.range as UsageRange,
        bundle.app.usage?.unbilledProviders ?? [],
        scans,
        v as UsageFilters,
      );
    },
    "library.pin": async (v) => {
      this.library.setSessionPinned(v.path, v.pinned);
      return this.libraryResult();
    },
    "library.archiveSession": async (v) => {
      this.library.setSessionArchived(v.path, v.archived);
      return this.libraryResult();
    },
    "library.archiveProject": async (v) => {
      this.library.setProjectArchived(v.id, v.archived);
      return this.libraryResult();
    },
    "settings.get": async () => {
      return this.settings.bundle();
    },
    "settings.update": async (v) => {
      if (v.scope !== "app") return this.changePiSettings(v.scope, v.patch);
      const bundle = this.settings.update(v.patch);
      if (Object.hasOwn(v.patch, "promptCustomization"))
        await this.pool.syncPromptCustomization();
      return bundle;
    },
    "settings.reset": async (v) => {
      if (v.scope !== "app") return this.changePiSettings(v.scope);
      const bundle = this.settings.reset();
      await this.pool.syncPromptCustomization();
      return bundle;
    },
    "layout.save": async (v) => {
      this.settings.saveLayout(v.layout);
      return { ok: true };
    },
  } satisfies Partial<RouteHandlers>;

  private readonly workspaceRoutes = {
    "workspace.tree": async (v) => {
      return this.workspace.tree(v.path);
    },
    "workspace.directories": async (v) => {
      return this.workspace.directories(v.path);
    },
    "workspace.open": async (v) => {
      const path = this.workspace.directories(v.path).path;
      this.configure(path);
      return { path };
    },
    "workspace.read": async (v) => {
      return this.workspace.read(v.path);
    },
    "workspace.write": async (v) => {
      return this.workspace.write(v.path, v.content);
    },
    "git.status": async () => {
      return this.git.status();
    },
    "git.branches": async () => {
      return this.git.branches();
    },
    "git.switch": async (v) => {
      const project = this.project!;
      if (v.cwd !== project.path) throw new Error("Project changed; choose the Git branch again");
      const owner = projectId(project);
      if (this.host.gitSwitches.has(owner)) throw new Error("Wait for the Git branch switch to finish");
      if (this.registry.hasBusy(owner) || this.host.pendingAgentControls.has(owner))
        throw new Error("Stop running tasks in this project before switching Git branches");
      this.host.gitSwitches.add(owner);
      try {
        return await new GitService(project.path).switchBranch(v.branch);
      } finally { this.host.gitSwitches.delete(owner); }
    },
    "git.diff": async (v) => {
      return this.git.diff(v.path, v.staged);
    },
    "changes.read": async (v) => {
      const runtime = this.activeEntry()?.runtime;
      if (!runtime) throw new Error("No Pi session open");
      const snapshot = runtime.snapshot();
      if (snapshot.session.path !== v.session) throw new Error("Session changed; reopen the file change");
      return readFileChange(snapshot.session.path, runtime.fullEntries(), v.ref);
    },
    "shell.run": async (v) => {
      const command = v.command;
      const refused = await shellRefusal(this.platform, this.settings.bundle(), command);
      if (refused) return refused;
      return this.shell.run(command);
    },
    "shell.abort": async (v) => {
      return { aborted: this.shell.abort(v.id) };
    },
    "terminal.create": async (v) => {
      requireTerminalTrust(this.settings.bundle());
      return this.shell.create(v.cols, v.rows);
    },
    "terminal.write": async (v) => {
      this.shell.writeTerminal(v.id, v.data);
      return { ok: true };
    },
    "terminal.resize": async (v) => {
      this.shell.resizeTerminal(v.id, v.cols, v.rows);
      return { ok: true };
    },
    "terminal.kill": async (v) => {
      return { killed: this.shell.killTerminal(v.id) };
    },
  } satisfies Partial<RouteHandlers>;

  private readonly handlers: RouteHandlers = {
    ...this.appRoutes,
    ...this.sessionRoutes,
    ...this.remoteRoutes,
    ...this.pixieRoutes,
    ...this.settingsRoutes,
    ...this.workspaceRoutes,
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
