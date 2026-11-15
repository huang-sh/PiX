import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { debugLog, logFile } from "./debug-log.js";
import type {
  AgentControl,
  DesktopEvent,
  DesktopRoute,
  LayoutState,
  PixiePromptCustomization,
  ProjectGroup,
  ProjectInfo,
  PromptCustomization,
  RawSessionEntry,
  SessionSnapshot,
  SessionHistoryWindow,
  SessionSummary,
  SettingsBundle,
} from "../shared/types.js";
import { projectId } from "../shared/types.js";
import { isPromptImage } from "../shared/images.js";
import { validateRouteInput } from "../shared/contracts.js";
import { isProjectRoute, type ProjectRoute } from "../shared/remote-protocol.js";
import { canonicalPath, pixHome, pixieSessionDirs } from "./paths.js";
import { ProviderBalanceService } from "./provider-balances.js";
import { createHash } from "node:crypto";
import { isSessionRunning, parseSessionJsonl, projectSession, promptRecall, searchGraphNodeIds, validateHistoryWindow, windowEntries } from "../shared/session.js";
import { sessionEventEncoder } from "../shared/session-updates.js";
import { headlessCanvas } from "./pixie-headless-canvas.js";
import type { UsageRange } from "../shared/usage.js";
import { PiRuntime, MODEL_ACTIONS } from "./pi-runtime.js";
import type { PixieTaskTarget } from "./pixie-tasks.js";
import { PixieRuntime, pixieWorkspace } from "./pixie-runtime.js";
import type { CanvasCommand } from "../shared/canvas.js";
import { ExtensionDialogs } from "./extension-dialogs.js";
import { GraphRuntime } from "./graph-runtime.js";
import { GraphSnapshotCache } from "./graph-snapshot.js";
import { ProgressLedger } from "./progress-ledger.js";
import { RemoteWorkspacePool, migratesSession, unavailable, type RemoteSlot } from "./remote-pool.js";
import { SessionRegistry, type SessionEntry } from "./session-registry.js";
import { LibraryService } from "./library.js";
import { readFileChange } from "./file-changes.js";
import { WslHostClient } from "./wsl-host-client.js";
import { GraphFiles, sessionModifiedAt } from "./graph-files.js";
import { listSshHosts } from "./ssh-host-installer.js";
import {
  configuredSessionDir,
  GitService,
  historySessionDir,
  managedSessionFile,
  sessionReadDirs,
  SessionFiles,
  SettingsService,
  ShellService,
  WorkspaceService,
} from "./services.js";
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
/** Model actions whose catalog or credential change must reach open sessions. */
const CATALOG_MUTATIONS = ["addCustomModel", "addCustomModels", "updateCustomModel", "refreshModels", "loginApiKey", "loginOAuth", "logout"];
export class MainController {
  readonly dialogs: ExtensionDialogs;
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
  pixie: PixieRuntime;
  /** Live session runtimes; opening a session switches the view, never closes another. */
  registry: SessionRegistry;
  current?: SessionSnapshot;
  platform: Platform;
  localProjectPath: string | null;
  /** Pooled remote workspaces: slots, connections, recycling, and routing. */
  pool: RemoteWorkspacePool;
  private detachTaskHost?: () => void;
  private viewRequest = 0;
  private gitSwitches = new Set<string>();
  private pendingAgentControls = new Map<string, number>();
  // Includes approval and remote forwarding before a shell process exists.
  private pendingShellRuns = new Set<symbol>();
  private remoteImages?: {
    client: WslHostClient; session: string; epoch?: string; source?: WeakRef<SessionSnapshot>; bytes: number;
    entries: Map<string, { promise: Promise<RawSessionEntry | undefined>; bytes: number }>;
  };
  private readonly promptConfiguration: { customization?: PromptCustomization };
  private readonly providerBalances: ProviderBalanceService;
  get hasPendingWork() { return this.pixie.busy || this.pendingAgentControls.size > 0 || this.pendingShellRuns.size > 0 || this.gitSwitches.size > 0; }
  listeners = new Set<(e: DesktopEvent) => void>();
  /** Progress baselines of background runs, replayed when their session returns to view. */
  readonly progress = new ProgressLedger({
    isLiveSession: (id) => Boolean(this.registry.entry(id)),
    viewedGraphId: () => this.current?.graph?.id,
  });
  /** The client of the remote workspace in view, pooled or freshly connected. */
  get wsl(): WslHostClient | undefined {
    return this.pool.active()?.client;
  }
  get remoteBrokerModels(): Set<string> {
    const slot = this.pool.active();
    return (slot && this.pool.brokerModelsFor(slot.client)) ?? new Set<string>();
  }
  constructor(path: string | null, platform: Platform, private readonly owner?: MainController) {
    this.dialogs = owner?.dialogs ?? new ExtensionDialogs(event => this.emit(event));
    if (owner) {
      this.gitSwitches = owner.gitSwitches;
      this.pendingAgentControls = owner.pendingAgentControls;
      this.pendingShellRuns = owner.pendingShellRuns;
    }
    path = path ? resolve(path) : null;
    this.localProjectPath = path;
    this.project = path ? { name: basename(path), path } : null;
    this.platform = platform;
    this.settings = new SettingsService(path);
    this.promptConfiguration = owner?.promptConfiguration ?? {};
    this.providerBalances = owner?.providerBalances ?? new ProviderBalanceService(join(pixHome(), ".pix", "provider-balances.json"));
    this.library = new LibraryService();
    if (!owner) this.settings.applyInstallerLanguage();
    this.workspace = new WorkspaceService(path);
    this.git = new GitService(path);
    this.shell = new ShellService(path, (e) => this.emit(e as DesktopEvent));
    const dir = path
      ? configuredSessionDir(path, this.settings.bundle())
      : null;
    this.files = new SessionFiles(path, dir, path && dir ? sessionReadDirs(path, dir) : []);
    this.projectRuntime = new PiRuntime(path, dir, (e) => this.emit(e as DesktopEvent), (url) => this.platform.openExternal(url), this.dialogs);
    this.projectRuntime.getPromptCustomization = () => this.promptConfiguration.customization ?? this.settings.bundle().app.promptCustomization;
    const registryHost = {
      createRuntime: (entry: SessionEntry) => this.createSessionRuntime(entry),
      onEvent: (entry: SessionEntry, event: unknown) => this.routeSessionEvent(entry, event),
    };
    this.registry = owner ? owner.registry.fork(registryHost) : new SessionRegistry(registryHost);
    this.pixie = owner?.pixie ?? new PixieRuntime((e) => this.emit(e), () => this.settings.bundle().app.pixie ?? {}, {
      readProxy: () => this.settings.bundle().piGlobal.httpProxy,
      resolveProxy: url => this.platform.resolveProxy?.(url) ?? Promise.resolve("DIRECT"),
      openExternal: url => this.platform.openExternal(url),
    });
    this.pool = new RemoteWorkspacePool({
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
          this.project = project;
          return this.restoreCurrent();
        },
        // A reactivated pooled workspace restores through its host instead.
        enterEmpty: project => {
          this.project = project;
          this.registry.viewProject(projectId(project));
          this.current = undefined;
        },
      },
    });
    this.detachTaskHost = this.pixie.registerTaskHost({
      available: target => target.project.remote
        ? Boolean(this.pool.slot(projectId(target.project))?.client.connected)
        : Boolean(this.registry.entry(target.session)?.runtime
          && projectId(this.registry.entry(target.session)!.project) === projectId(target.project)),
      snapshot: async target => target.project.remote
        ? this.pool.slot(projectId(target.project))!.client.request<SessionSnapshot>("session.snapshot", undefined, undefined, target.session)
        : this.registry.entry(target.session)?.runtime?.snapshot(),
      control: (target, input) => this.controlPixieTask(target, input),
      read: async (target, leafId, limit = 40) => {
        if (target.project.remote) {
          // The remote wire contract floors window fetches at 4 MiB; the local
          // 24k-character budget below still bounds what the model receives.
          const page = await this.pool.slot(projectId(target.project))!.client.request<SessionHistoryWindow>("session.branchWindow", {
            session: target.session, leafId, limit, bytes: 4 << 20,
          }, undefined, target.session);
          let remaining = 24_000;
          const history = projectSession(page.entries, leafId).messages;
          const messages = history.slice(-limit).reverse().map(message => {
            const text = message.text.slice(-Math.max(0, remaining));
            const bounded = remaining > 0 ? text : "";
            remaining -= bounded.length;
            return { entryId: message.entryId, role: message.role, text: bounded, toolName: message.toolName,
              isError: message.isError, truncated: bounded.length !== message.text.length };
          });
          return { session: target.session, leafId, messages: messages.reverse(), hasEarlier: page.hasEarlier || history.length > limit };
        }
        return this.localHistoryWindow(target.session, leafId, limit);
      },
    });
  }

  /** A headless canvas for terminal-driven Pixie turns: this project's session tree, no view. */
  private headlessCanvas() {
    return headlessCanvas({
      project: () => this.project,
      listSessions: () => this.sessions(),
      openSession: async path => {
        if (!this.project) throw new Error("Open a project first");
        const file = this.files.managed(path);
        return this.registry.open(this.project, dirname(file), file, error => { throw error; });
      },
      createSession: async () => {
        if (!this.project) throw new Error("Open a project first");
        return (await this.controlAgent({ action: "newSession" })).result as SessionSnapshot;
      },
      control: async (path, input) => (await this.controlAgent(input, path)).result as SessionSnapshot,
      read: (path, leafId, limit = 40) => this.localHistoryWindow(path, leafId, limit),
    });
  }

  /** The bounded message window a canvas read serves, shared by task reads and the headless canvas. */
  private async localHistoryWindow(session: string, leafId: string, limit = 40): Promise<unknown> {
    const page = this.registry.entry(session)!.runtime!.branchWindow(leafId, limit, 64 * 1024);
    let remaining = 24_000;
    const history = projectSession(page.entries, leafId).messages;
    const messages = history.slice(-limit).reverse().map(message => {
      const text = message.text.slice(-Math.max(0, remaining));
      const bounded = remaining > 0 ? text : "";
      remaining -= bounded.length;
      return { entryId: message.entryId, role: message.role, text: bounded, toolName: message.toolName,
        isError: message.isError, truncated: bounded.length !== message.text.length };
    });
    return { session, leafId, messages: messages.reverse(), hasEarlier: page.hasEarlier || history.length > limit };
  }

  private async controlPixieTask(target: PixieTaskTarget, input: AgentControl): Promise<SessionSnapshot> {
    if (target.project.remote) {
      const slot = this.pool.slot(projectId(target.project));
      if (!slot?.client.connected) throw new Error("Remote task host is disconnected");
      slot.lastActivity = Date.now();
      const result = await slot.client.request<SessionSnapshot>("agent.control", input, undefined, target.session);
      this.pixie.tasks.observe(target.project, result);
      return result;
    }
    const entry = this.registry.entry(target.session);
    if (!entry?.runtime || projectId(entry.project) !== projectId(target.project)) throw new Error("The task session is not open");
    const owner = projectId(target.project);
    if (this.gitSwitches.has(owner)) throw new Error("Wait for the Git branch switch to finish");
    this.pendingAgentControls.set(owner, (this.pendingAgentControls.get(owner) ?? 0) + 1);
    try {
      const { result } = await this.controlAgent(input, target.session);
      const snapshot = result as SessionSnapshot;
      this.pixie.tasks.observe(target.project, snapshot);
      if (this.registry.isActive(entry)) { this.current = snapshot; this.emit({ type: "sessions", payload: { current: snapshot } }); }
      return snapshot;
    } finally {
      const remaining = this.pendingAgentControls.get(owner)! - 1;
      if (remaining) this.pendingAgentControls.set(owner, remaining); else this.pendingAgentControls.delete(owner);
    }
  }
  /**
   * Registry entries build their own runtime with the entry's frozen project.
   * Broker state lives on the project runtime; cloning it here keeps sessions
   * created after a remote host connects streaming through the desktop broker.
   */
  createSessionRuntime(entry: SessionEntry): GraphRuntime {
    const runtime = new GraphRuntime(entry.project.path, entry.dir, () => {}, (url) => this.platform.openExternal(url), this.dialogs);
    runtime.modelBroker = this.projectRuntime.modelBroker;
    runtime.brokerProviders = new Set(this.projectRuntime.brokerProviders);
    runtime.brokerModels = [...this.projectRuntime.brokerModels];
    runtime.getPromptCustomization = this.projectRuntime.getPromptCustomization;
    runtime.getConversationArchiveEnabled = () => this.settings.bundle().piGlobal.conversationArchive?.enabled !== false;
    return runtime;
  }
  private routeSessionEvent(entry: SessionEntry, e: unknown) {
    // A runtime that is no longer its entry's (closed underneath a disposal)
    // must not publish: its baselines would outlive the epoch record that
    // would have invalidated them on reopen.
    if (!entry.runtime) return;
    const pushed = e as DesktopEvent;
    if (pushed.type !== "agent") {
      if (pushed.type === "sessions") {
        const current = (pushed.payload as { current?: SessionSnapshot })?.current;
        if (current) this.pixie.tasks.observe(entry.project, current);
        if (current && !this.registry.isActive(entry)) {
          // A background session settled: refresh history and the list, never the view.
          this.progress.noteEpoch(current);
          this.scheduleBackgroundRefresh(entry);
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
    let p = pushed.payload as { type?: string; graphId?: string; branchId?: string };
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
    if (
      !childEvent &&
      entry.runtime &&
      [
        "agent_start",
        "message_end",
        "agent_settled",
        "queue_update",
        "entry_appended",
        "session_info_changed",
        "compaction_start",
        "compaction_end",
      ].includes(p?.type ?? "")
    ) {
      try {
        const snapshot = entry.runtime.snapshot();
        if (this.registry.isActive(entry)) {
          if (p.type !== "entry_appended" && snapshot.session.path)
            this.rememberSnapshot(entry.project, snapshot);
          this.current = snapshot;
          this.emit({ type: "sessions", payload: { current: snapshot } });
        } else {
          this.scheduleBackgroundRefresh(entry);
        }
      } catch (e) { debugLog("controller: live snapshot refresh", e); }
    }
  }
  private readonly backgroundRefresh = new Map<SessionEntry, NodeJS.Timeout>();
  /**
   * Coalesces background bookkeeping: one settings write and one list refresh
   * per burst, instead of one per appended entry in a tool-heavy run.
   */
  private scheduleBackgroundRefresh(entry: SessionEntry) {
    if (this.backgroundRefresh.has(entry)) return;
    const timer = setTimeout(() => {
      this.backgroundRefresh.delete(entry);
      // A disposed entry must not publish a refresh for a project that may have
      // just been removed from the list or moved to another session directory.
      if (this.registry.entry(entry.path) !== entry) return;
      const snapshot = this.registry.snapshotOf(entry);
      if (snapshot) this.rememberSnapshot(entry.project, snapshot);
      // Decorated project groups carry running markers and fresh rows for
      // every project, not just the one in view.
      try { this.emit({ type: "sessions", payload: { projects: this.projectGroups() } }); } catch (e) { debugLog("controller: project groups emit", e); }
    }, 500);
    timer.unref();
    this.backgroundRefresh.set(entry, timer);
  }
  /** Quitting must not lose the last background history write to the coalescing window. */
  private flushBackgroundRefresh() {
    for (const [entry, timer] of [...this.backgroundRefresh]) {
      clearTimeout(timer);
      this.backgroundRefresh.delete(entry);
      const snapshot = this.registry.snapshotOf(entry);
      if (snapshot) this.rememberSnapshot(entry.project, snapshot);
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
      this.scheduleBackgroundRefresh(entry);
      if (runtime.needsReopen) throw new Error(runtime.snapshot().graph?.storageError ?? "Session storage needs recovery");
      return { stopped: Boolean(runs.length) };
    }
    const slot = owner ? this.pool.slot(owner) : this.pool.active();
    if (slot) {
      if (!slot.client.connected) throw new Error("Remote host is not connected");
      slot.lastActivity = Date.now();
      // The desktop project id selects the host; the host resolves its own path.
      const result = await slot.client.request("session.stop", { path });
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
      this.promptConfiguration.customization = input.customization;
      return { result: { ok: true } };
    }
    if (input.action === "newSession") {
      const entry = this.activeEntry();
      // A failed node deletion recovers by reusing the old close-and-create
      // semantics on the same runtime; otherwise a new session is a new entry
      // and the previous one keeps running in the background.
      if (entry?.runtime?.recovering && !this.owner && entry.dir && this.files.dir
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
    if ((MODEL_ACTIONS as readonly string[]).includes(input.action)) {
      const result = await this.projectRuntime.control(input);
      // Every open session holds its own copy of the catalog, so a change has
      // to be pushed or the new model is invisible until the session reopens.
      if (input.action === "setBrokerProviders") await this.adoptProjectBroker();
      else if ((CATALOG_MUTATIONS as readonly string[]).includes(input.action)) await this.pushCatalogs(input);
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
    if (this.owner && (input.action === "fork" || input.action === "clone")) {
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
    try { await this.pixie.reload(); } catch (e) { debugLog("controller: pixie reload", e); }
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
      this.project = { name: basename(path), path };
      this.settings.setProject(path);
      this.settings.lastProject(path);
    } else {
      this.localProjectPath = null;
      this.project = null;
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
        ? Boolean(this.pool.slot(record.id)?.client.connected)
        : record.id === active,
      archived: archivedProjects.has(record.id) || undefined,
      // History snapshots embed whatever flags were current when remembered;
      // the library sidecar is the source of truth, so reapply it here.
      sessions: record.sessions.map((session) => ({
        ...session,
        pinned: pinned.has(session.path) || undefined,
        archived: archivedSessions.has(session.path) || undefined,
        running: (record.project.remote
          ? this.pool.slot(record.id)?.client.connected && session.running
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
    if (project) this.pixie.tasks.observe(project, snapshot);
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
    // Two history entries can resolve to one directory (case variants, or a
    // shared custom sessionDir); scanning it twice would double every number.
    // The project in view wins the attribution. Windows paths compare
    // case-insensitively: realpath keeps the caller's spelling.
    const seenDirs = new Set<string>();
    const dirKey = (dir: string) =>
      process.platform === "win32" ? canonicalPath(dir).toLowerCase() : canonicalPath(dir);
    const projectScans = projects
      .flatMap((project) => sessionReadDirs(project.path, historySessionDir(project, bundle)).map(dir => ({
        project: { id: projectId(project), name: project.name, path: project.path },
        dir,
      })))
      .filter((scan) => {
        const key = dirKey(scan.dir);
        if (seenDirs.has(key) || !existsSync(scan.dir)) return false;
        seenDirs.add(key);
        return true;
      });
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
        const sessions = await this.projectRuntime.list(dir);
        if (sessions.length) return sessions;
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
      item.promise = this.pool.invokeWsl("session.branchWindow", {
        session: snapshot.session.path, leafId: entryId, limit: 1, bytes: 4 << 20,
      }).then(value => {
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
  invoke(route: DesktopRoute, raw?: unknown, sessionPath?: string): Promise<unknown> {
    if (route !== "shell.run") return this.invokeRoute(route, raw, sessionPath);
    const pending = Symbol();
    this.pendingShellRuns.add(pending);
    return this.invokeRoute(route, raw, sessionPath).finally(() => { this.pendingShellRuns.delete(pending); });
  }
  private async invokeRoute(route: DesktopRoute, raw?: unknown, sessionPath?: string): Promise<unknown> {
    const v = validateRouteInput(route, raw);
    if (route === "ui.respond") {
      if (v.projectId) {
        const slot = this.pool.slot(String(v.projectId));
        if (!slot) throw new Error("Remote host is not connected");
        return slot.client.request(route, { id: v.id, value: v.value });
      }
      return this.dialogs.respond(String(v.id), v.value as string | undefined);
    }
    if (route === "ui.pending") return [...this.dialogs.list(), ...await this.pool.pendingDialogs()];
    if (this.wsl && (route === "session.branchWindow" || route === "session.search" || route === "session.prompts"))
      return this.pool.invokeWsl(route, v);
    if (route === "session.image") {
      // Read only already-opened snapshots, including cached remote images.
      // Look up the entry by ID so deletion cannot make an old index show a different image.
      const current = this.current?.session.path === v.session ? this.current : undefined;
      const entry = current ? this.activeEntry() : this.entryFor(String(v.session))?.entry;
      const snapshot = current ?? (entry ? this.registry.snapshotOf(entry) : undefined);
      if (!snapshot) throw new Error("Image unavailable; reopen the session and try again");
      if (v.epoch && snapshot.graph?.epoch !== v.epoch) throw new Error("Session changed; reopen the image");
      // The snapshot's entries are a bounded window; the runtime holds the rest.
      let record = entry?.runtime?.entryById(String(v.entryId))
        ?? snapshot.entries.find(item => item.id === v.entryId);
      if (!record && current && this.wsl) record = await this.remoteImageEntry(snapshot, String(v.entryId));
      const message = record?.message as { content?: unknown } | undefined;
      const image = Array.isArray(message?.content) ? message.content[Number(v.index)] : undefined;
      if (!isPromptImage(image)) throw new Error("Image unavailable; reopen the session and try again");
      if (v.digest && v.digest !== createHash("sha256").update(image.mimeType).update("\0").update(image.data).digest("hex"))
        throw new Error("Image changed; reopen the image");
      return image;
    }
    if (route === "session.branchWindow") {
      const leafId = typeof v.leafId === "string" ? v.leafId : null;
      const entry = this.entryFor(String(v.session))?.entry
        ?? (this.current?.session.path === resolve(String(v.session)) ? this.activeEntry() : undefined);
      const byteLimit = typeof v.bytes === "number" ? v.bytes : undefined;
      if (entry?.runtime) return entry.runtime.branchWindow(leafId, Number(v.limit), byteLimit);
      // A read-only fallback keeps its full entries; window them the same way.
      const snapshot = this.readableSnapshotOf(String(v.session), entry);
      return { ...windowEntries(snapshot.entries, leafId, Number(v.limit), byteLimit),
        session: snapshot.session.path, epoch: snapshot.graph?.epoch };
    }
    if (route === "session.search") {
      const entry = this.entryFor(String(v.session))?.entry
        ?? (this.current?.session.path === resolve(String(v.session)) ? this.activeEntry() : undefined);
      if (entry?.runtime) return { nodeIds: entry.runtime.searchEntries(String(v.query)) };
      const snapshot = this.readableSnapshotOf(String(v.session), entry);
      return { nodeIds: searchGraphNodeIds(snapshot.projection, snapshot.entries, String(v.query)) };
    }
    if (route === "session.prompts") {
      const entry = this.entryFor(String(v.session))?.entry
        ?? (this.current?.session.path === resolve(String(v.session)) ? this.activeEntry() : undefined);
      if (entry?.runtime) return { prompts: entry.runtime.promptRecall() };
      return { prompts: promptRecall(this.readableSnapshotOf(String(v.session), entry).entries) };
    }
    const request = ["session.open", "remote.disconnect", "wsl.disconnect"].includes(route) || (route === "agent.control" && v.action === "newSession")
      ? ++this.viewRequest : this.viewRequest;
    if (route === "app.revealSession") {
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
    }
    if (route === "app.openPath" || route === "app.openFileLink") {
      // Local-side only: remote workspace files have no local filesystem path.
      if (this.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      if (route === "app.openPath") {
        await this.platform.openPath(this.workspace.safe(String(v.path)));
        return;
      }
      const href = String(v.href);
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
    }
    if (route === "app.openWith") {
      if (this.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      await this.platform.openWith(this.workspace.safe(String(v.path ?? "")));
      return;
    }
    if (route === "app.openWithApps") {
      if (this.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      return this.platform.openWithApps(this.workspace.safe(String(v.path ?? "")));
    }
    if (route === "app.openWithApp") {
      if (this.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      await this.platform.openWithApp(this.workspace.safe(String(v.path ?? "")), String(v.appId ?? ""));
      return;
    }
    if (route === "wsl.list") return WslHostClient.distributions();
    if (route === "wsl.names") return WslHostClient.names();
    if (route === "ssh.list") return listSshHosts();
    // Pixie routes resolve before the project-view dispatch: Pixie is
    // app-level and stays on the local host even in a remote workspace.
    if (route === "pixie.ensure") return this.pixie.ensure();
    if (route === "pixie.send") {
      // Live turns drive the desktop's visible canvas; headless turns (the
      // terminal) address the host's session tree without one.
      const { canvas: mode, ...input } = v as Parameters<PixieRuntime["send"]>[0] & { canvas?: "headless" | "live" };
      if (mode !== undefined && mode !== "headless" && mode !== "live") throw new Error("canvas must be headless or live");
      return this.pixie.send(input, mode === "headless" ? this.headlessCanvas() : command => {
        if (!this.platform.canvas) throw new Error("This client has no canvas");
        return this.platform.canvas(command);
      });
    }
    if (route === "pixie.stop") return this.pixie.stop();
    if (route === "pixie.newSession") return this.pixie.newSession();
    if (route === "pixie.sessions") return { sessions: await this.pixie.sessions() };
    if (route === "pixie.switchSession") return this.pixie.switchSession(String(v.path));
    if (route === "pixie.tasks")
      return { tasks: this.pixie.tasks.list().reverse().map(({ id, state, revision, parentTaskId, nodeId, error, notification, purpose, createdAt, updatedAt }) =>
        ({ id, state, revision, parentTaskId, nodeId, error, notification, purpose, createdAt, updatedAt })) };
    if (route === "pixie.previewPrompt")
      return { text: await this.pixie.promptPreview(v as PixiePromptCustomization | undefined) };
    if (route === "pixie.reveal") {
      this.platform.showItemInFolder(pixieWorkspace());
      return;
    }
    if (route === "pixie.clearHistory") {
      if (
        this.settings.bundle().app.confirmDestructiveActions &&
        !(await this.platform.confirm("Delete every Pixie conversation and cancel its pending follow-ups?", pixieWorkspace()))
      )
        return { cancelled: true };
      return this.pixie.clearHistory();
    }
    if (route === "pixie.reload") return this.pixie.reload();
    if (route === "remote.cancel") return this.pool.cancelRemote();
    if (route === "remote.directories") return this.pool.browseDirectories(v);
    if (route === "remote.deployed") return this.pool.deployedWorkspaces();
    if (route === "remote.revoke") return this.pool.revokeDeployedCredentials(String(v.id));
    if (route === "wsl.connect")
      return this.pool.connectWsl(String(v.distro), String(v.cwd), Boolean(v.browse));
    if (route === "ssh.connect")
      return this.pool.connectSsh(String(v.host), String(v.cwd), Boolean(v.browse));
    if (route === "remote.openProject")
      return this.pool.openRemoteProject(String(v.path));
    if (route === "app.openProject") {
      const record = this.settings.projectHistory().find(
        (item) => item.id === String(v.id),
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
    }
    if (route === "app.revealLogs") {
      const file = logFile();
      mkdirSync(dirname(file), { recursive: true });
      // Revealing the file itself points a bug report at what to send; before
      // the first failure there is only the empty folder to show.
      await this.platform.showItemInFolder(existsSync(file) ? file : dirname(file));
      return;
    }
    if (route === "app.forgetProject") {
      const id = String(v.id);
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
    }
    if (route === "wsl.disconnect" || route === "remote.disconnect") {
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
    if (this.wsl && route === "session.import")
      throw new Error("Importing sessions into a remote host is not available yet");
    if (route === "session.stop") return this.stopSession(String(v.path), v.projectId as string | undefined);
    if (this.wsl && isProjectRoute(route)) {
      const result = await this.pool.invokeWsl(route, v, request);
      if ((route === "settings.update" || route === "settings.reset") && v.scope === "app"
        && (route === "settings.reset" || Object.hasOwn(v.patch as object, "promptCustomization")))
        await this.pool.syncPromptCustomization();
      return result;
    }
    if (
      !this.project &&
      [
        "session.list",
        "session.open",
        "session.import",
        "session.rename",
        "session.delete",
        "usage.overview",
        "workspace.tree",
        "workspace.read",
        "workspace.write",
        "git.status",
        "git.branches",
        "git.switch",
        "git.diff",
        "changes.read",
        "shell.run",
        "shell.abort",
        "terminal.create",
        "terminal.write",
        "terminal.resize",
        "terminal.kill",
      ].includes(route)
    )
      throw new Error("Open a project first");
    switch (route) {
      case "app.bootstrap": {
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
      }
      case "app.pickProject": {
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
      }
      case "app.openExternal":
        await this.platform.openExternal(String(v.url));
        return { ok: true };
      case "app.quit":
        await this.platform.quit();
        return { ok: true };
      case "session.list":
        return this.sessions().then((sessions) => {
          if (request === this.viewRequest) this.rememberProject(sessions);
          return sessions;
        });
      case "session.snapshot": {
        const entry = sessionPath ? this.entryFor(sessionPath)?.entry : this.activeEntry();
        const current = entry?.runtime ? entry.runtime.snapshot() : sessionPath ? undefined : this.current;
        if (current && (!sessionPath || (entry && this.registry.isActive(entry)))) {
          this.current = current;
          this.emit({ type: "sessions", payload: { current, resync: true } });
          // Replay only the session in view; other buckets wait for their turn.
          const ledger = this.owner && this.registry.entry(current.graph?.id ?? "") ? this.owner.progress : this.progress;
          for (const progress of ledger.replay(current.graph?.id)) this.emit(progress);
        }
        return current;
      }
      case "session.open": {
        const p = this.files.managed(String(v.path));
        const project = this.project!;
        const files = this.files;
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
      }
      case "session.import": {
        const p = await this.platform.pickSession();
        if (!p) return null;
        try {
          await this.projectRuntime.validate(p);
        } catch (e) { debugLog("controller: session import validation", e); }
        const imported = this.files.import(p);
        return { imported, sessions: await this.sessions() };
      }
      case "session.rename": {
        const raw = String(v.path), name = String(v.name);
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
      }
      case "session.delete": {
        const resolved = this.entryFor(String(v.path));
        const p = resolved?.path ?? this.files.managed(String(v.path));
        if (
          v.confirmed !== true &&
          this.settings.bundle().app.confirmDestructiveActions &&
          !(await this.platform.confirm("Delete this Pi session?", p))
        )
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
            session => session.path !== p && session.path !== String(v.path),
          ));
        if (deletingCurrent) this.current = undefined;
        const sessions = await this.sessions();
        this.rememberProject(sessions);
        this.emit({ type: "sessions", payload: { deletedPath: deletingCurrent ? currentPath : String(v.path), sessions } });
        return { sessions };
      }
      // Like the provider catalog/login UI, balances use this desktop's
      // credentials even while the selected project runs on SSH or WSL.
      case "usage.balances": {
        const queries = this.settings.bundle().app.usage?.balanceQueries ?? {};
        const runtime = await this.projectRuntime.modelRuntime();
        const providers = runtime.getProviders().filter((p: { id: string }) => !v.provider || p.id === v.provider);
        const balances = await Promise.all(providers.map(async (p: { id: string; name: string; baseUrl?: string }) => {
          const signal = AbortSignal.timeout(8000);
          try { if (!await runtime.checkAuth(p.id, { signal })) return undefined; }
          catch { return { provider: p.id, name: p.name, amounts: [], error: signal.aborted ? "timeout" : "credentials" }; }
          const model = runtime.getAllModels(p.id)[0];
          return this.providerBalances.read({ provider: p.id, name: p.name, baseUrl: model?.baseUrl ?? p.baseUrl,
            query: queries[p.id], auth: async signal => (await runtime.getAuth(model ?? p.id, { signal }))?.auth }, v.refresh === true, signal);
        }));
        return balances.filter(Boolean);
      }
      case "usage.overview": {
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
        );
      }
      case "library.pin":
      case "library.archiveSession":
      case "library.archiveProject": {
        if (route === "library.pin") this.library.setSessionPinned(String(v.path), v.pinned === true);
        else if (route === "library.archiveSession") this.library.setSessionArchived(String(v.path), v.archived === true);
        else this.library.setProjectArchived(String(v.id), v.archived === true);
        return {
          // Only a locally open project has a live list here; a remote workspace
          // keeps the list the renderer already holds, and every mark still rides
          // back on the decorated project groups.
          sessions: this.project && !this.project.remote ? await this.sessions() : undefined,
          projects: this.projectGroups(),
        };
      }
      case "agent.control": {
        const target = sessionPath ? this.entryFor(sessionPath)?.entry : undefined;
        if (sessionPath && !target) throw new Error("Target session is not open");
        const owner = target ? projectId(target.project) : this.project ? projectId(this.project) : "";
        const startsWork = ["prompt", "promptAt", "steer", "followUp", "bash", "compact"].includes(String(v.action));
        if (startsWork && this.gitSwitches.has(owner)) throw new Error("Wait for the Git branch switch to finish");
        if (startsWork) this.pendingAgentControls.set(owner, (this.pendingAgentControls.get(owner) ?? 0) + 1);
        try {
          const { result: r, entry } = await this.controlAgent(v as unknown as AgentControl, sessionPath);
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
            const remaining = this.pendingAgentControls.get(owner)! - 1;
            if (remaining) this.pendingAgentControls.set(owner, remaining);
            else this.pendingAgentControls.delete(owner);
          }
        }
      }
      case "workspace.tree":
        return this.workspace.tree(String(v.path ?? ""));
      case "workspace.directories":
        return this.workspace.directories(String(v.path));
      case "workspace.open": {
        const path = this.workspace.directories(String(v.path)).path;
        this.configure(path);
        return { path };
      }
      case "workspace.read":
        return this.workspace.read(String(v.path));
      case "workspace.write":
        return this.workspace.write(String(v.path), String(v.content));
      case "git.status":
        return this.git.status();
      case "git.branches":
        return this.git.branches();
      case "git.switch": {
        const project = this.project!;
        if (v.cwd !== project.path) throw new Error("Project changed; choose the Git branch again");
        const owner = projectId(project);
        if (this.gitSwitches.has(owner)) throw new Error("Wait for the Git branch switch to finish");
        if (this.registry.hasBusy(owner) || this.pendingAgentControls.has(owner))
          throw new Error("Stop running tasks in this project before switching Git branches");
        this.gitSwitches.add(owner);
        try {
          return await new GitService(project.path).switchBranch(String(v.branch));
        } finally { this.gitSwitches.delete(owner); }
      }
      case "git.diff":
        return this.git.diff(v.path as string | undefined, Boolean(v.staged));
      case "changes.read": {
        const runtime = this.activeEntry()?.runtime;
        if (!runtime) throw new Error("No Pi session open");
        const snapshot = runtime.snapshot();
        if (snapshot.session.path !== v.session) throw new Error("Session changed; reopen the file change");
        return readFileChange(snapshot.session.path, runtime.fullEntries(), String(v.ref));
      }
      case "shell.run": {
        const command = String(v.command);
        const trust =
          this.settings.bundle().effective.defaultProjectTrust ?? "ask";
        if (trust === "never") throw new Error("Shell is disabled for this project");
        if (
          trust !== "always" &&
          !(await this.platform.confirm("Run this command?", command))
        )
          return {
            id: "",
            command,
            output: "",
            exitCode: null,
            cancelled: true,
            truncated: false,
          };
        return this.shell.run(command);
      }
      case "shell.abort":
        return { aborted: this.shell.abort(String(v.id)) };
      case "terminal.create": {
        const trust =
          this.settings.bundle().effective.defaultProjectTrust ?? "ask";
        if (trust === "never")
          throw new Error("Terminal is disabled for this project");
        return this.shell.create(Number(v.cols), Number(v.rows));
      }
      case "terminal.write":
        this.shell.writeTerminal(String(v.id), String(v.data));
        return { ok: true };
      case "terminal.resize":
        this.shell.resizeTerminal(String(v.id), Number(v.cols), Number(v.rows));
        return { ok: true };
      case "terminal.kill":
        return { killed: this.shell.killTerminal(String(v.id)) };
      case "settings.get":
        return this.settings.bundle();
      case "settings.update": {
        const previousDir = this.project
          ? configuredSessionDir(this.project.path, this.settings.bundle())
          : null;
        const b =
          v.scope === "app"
            ? this.settings.update(v.patch as Record<string, unknown>)
            : await this.settings.updatePi(
                v.scope as "global" | "project",
                v.patch as Record<string, unknown>,
              );
        if (v.scope === "app" && Object.hasOwn(v.patch as object, "promptCustomization"))
          await this.pool.syncPromptCustomization();
        if (v.scope === "global" && Object.hasOwn(v.patch as object, "conversationArchive"))
          for (const entry of this.registry.liveEntries())
            entry.runtime?.setConversationArchiveEnabled(b.piGlobal.conversationArchive?.enabled !== false);
        if (v.scope === "project" && this.project) {
          const project = this.project;
          const d = configuredSessionDir(project.path, b);
          this.files = new SessionFiles(project.path, d, sessionReadDirs(project.path, d));
          if (d !== previousDir) {
            // Entries point at the old directory; they cannot survive the move.
            // Awaiting keeps the view from restoring an entry that is closing,
            // and the drain may outlast a switch to another project.
            await this.registry.disposeProject(projectId(project)).catch(() => {});
            if (this.project === project) {
              this.projectRuntime.setProject(project.path, d);
              this.current = this.restoreCurrent();
            }
          }
        }
        return b;
      }
      case "settings.reset": {
        if (v.scope !== "app") {
          const bundle = await this.settings.resetPi(v.scope as "global" | "project");
          if (v.scope === "global") for (const entry of this.registry.liveEntries())
            entry.runtime?.setConversationArchiveEnabled(bundle.piGlobal.conversationArchive?.enabled !== false);
          return bundle;
        }
        const bundle = this.settings.reset();
        await this.pool.syncPromptCustomization();
        return bundle;
      }
      case "layout.save":
        this.settings.saveLayout(v.layout as LayoutState);
        return { ok: true };
    }
  }
  /** Graceful shutdown: flush pending history, abort runs, release ownership. */
  closeSessions(): Promise<void> {
    this.flushBackgroundRefresh();
    return this.registry.disposeAll();
  }
  /** Release desktop UI resources while preserving its selection and ongoing work. */
  suspend() {
    this.flushBackgroundRefresh();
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
    return Promise.all([this.closeSessions(), this.pixie.close(), this.pool.closeAllRemote()]).then(() => {});
  }
  dispose() {
    this.progress.clear();
    this.shell.dispose();
    void this.closeAll().catch(() => {});
  }
}
