import type { BootstrapData } from "../shared/desktop-routes.js";
import { confirmDeletion, requireTerminalTrust, shellRefusal } from "./route-confirmation.js";
import { catalogPolicy, isCatalogControl } from "./catalog-control.js";
import type { ForwardRoute, RouteRequest } from "../shared/contracts.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { debugLog } from "./debug-log.js";
import { pixHome } from "./paths.js";
import type {
  DirectoryListing,
  BrokerModel,
  DesktopEvent,
  ExtensionDialog,
  ProjectGroup,
  ProjectInfo,
  RemoteConnectStage,
  RuntimeState,
  SessionSnapshot,
  SessionSummary,
  SettingsBundle,
  TerminalSession,
} from "../shared/types.js";
import { projectId } from "../shared/types.js";
import { hasHostWork, type HostHandle } from "../shared/remote-protocol.js";
import { WslHostClient, RemoteHostIncompatible, RemoteHostUnreachable, HostStarted } from "./wsl-host-client.js";
import { brokerModelKey, brokerOptions } from "./model-broker.js";
import { piSdkVersion, type PiRuntime } from "./pi-runtime.js";
import type { SettingsService } from "./settings.js";
import type { Platform } from "./controller.js";

type RemoteBootstrap = BootstrapData & { project: ProjectInfo };
type RemoteConnection = RemoteBootstrap | { project: ProjectInfo };

/** Session-scoped control actions whose runtime moves to a new session file. */
const SESSION_MIGRATING_ACTIONS = ["fork", "clone"];
export const migratesSession = (action: unknown) =>
  action === "newSession" || (SESSION_MIGRATING_ACTIONS as readonly unknown[]).includes(action);
export const unavailable = (): RuntimeState => ({
  available: false,
  model: null,
  thinkingLevel: "off",
  availableThinkingLevels: ["off"],
  isStreaming: false,
  isCompacting: false,
  isRetrying: false,
  autoCompactionEnabled: true,
  autoRetryEnabled: true,
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  pendingMessageCount: 0,
});
/** One pooled remote workspace: the host stays alive while another project is in view. */
export interface RemoteSlot {
  client: WslHostClient;
  project: ProjectInfo;
  settings: SettingsBundle;
  /** The session the desktop last viewed on this host, restored on reactivation. */
  activePath: string;
  stopEvents: () => void;
  stopDisconnect: () => void;
  lastActivity: number;
  activityRevision: number;
  activationRequest?: number;
  /** Selection waits for an already-admitted idle shutdown to settle. */
  closing?: Promise<boolean>;
}
/** A connect attempt between the client handshake and the committed slot. */
export interface PendingRemote {
  client: WslHostClient;
  project: ProjectInfo;
  abort: AbortController;
}
/**
 * The view state pooled workspaces drive: the project in view, its current
 * snapshot, and the request counter that invalidates stale flows. The
 * controller stays their only owner; the pool goes through this port.
 */
export interface RemoteView {
  /** Allocates the next request; every project or session switch takes one. */
  nextRequest(): number;
  /** The request an incoming route rides on without switching anything itself. */
  request(): number;
  /** Whether a request still owns the view. */
  isCurrent(request: number): boolean;
  project(): ProjectInfo | null;
  current(): SessionSnapshot | undefined;
  setCurrent(snapshot: SessionSnapshot | undefined): void;
  /** Adopts a committed workspace's project, restoring the registry's session for it. */
  enter(project: ProjectInfo): SessionSnapshot | undefined;
  /** Adopts a reactivated pooled project with no session; its own restore follows. */
  enterEmpty(project: ProjectInfo): void;
}
/** Controller-owned collaborators and bookkeeping the pooled workspaces use. */
export interface RemotePoolHost {
  emit(e: DesktopEvent): void;
  /** The desktop shell: destructive remote actions confirm through it. */
  platform: Platform;
  /** The view-independent runtime serving model actions and the broker stream. */
  projectRuntime: PiRuntime;
  settings: SettingsService;
  /** Decorated history rows for bootstrap and broadcast replies. */
  projectGroups(): ProjectGroup[];
  rememberProject(sessions: SessionSummary[], project: ProjectInfo | null): ProjectGroup[];
  rememberSnapshot(project: ProjectInfo | null, snapshot: SessionSnapshot): void;
  view: RemoteView;
}
/** Host workspace paths may differ from the slot's by a trailing slash. */
const sameHostPath = (a: string, b: string) => a.replace(/\/+$/u, "") === b.replace(/\/+$/u, "");
const sameHostHandle = (expected: HostHandle, candidate: HostHandle | undefined) =>
  candidate?.pid === expected.pid && candidate.token === expected.token && candidate.port === expected.port
  && candidate.kind === expected.kind && candidate.target === expected.target;

/** A persisted reattachment handle: lingering hosts outlive desktop sessions. */
export interface StoredHostHandle extends HostHandle {
  /** The host's canonical project path, so differently spelled lookups match. */
  path: string;
  /** Providers whose credentials this desktop deployed (removed on revoke). */
  pushedProviders?: string[];
}

export class RemoteWorkspacePool {
  private readonly remotePool = new Map<string, RemoteSlot>();
  activityRevision = 0;
  get hasConnections() { return this.remotePool.size > 0; }
  get hasConnectedClients() {
    return [...this.remotePool.values()].some(slot => slot.client.connected) || Boolean(this.pendingRemote?.client.connected);
  }
  private remoteRecycleTimer?: NodeJS.Timeout;
  private remoteAttempt?: AbortController;
  private pendingRemote?: PendingRemote;
  /** Project ids with an automatic reconnect loop in flight. */
  private readonly reconnecting = new Set<string>();
  private readonly brokerModels = new WeakMap<WslHostClient, Set<string>>();
  private readonly hostHandles = this.loadHandles();
  constructor(private readonly host: RemotePoolHost) {}

  private loadHandles(): Map<string, StoredHostHandle> {
    try {
      const raw = JSON.parse(
        readFileSync(join(pixHome(), ".pix", "remote-hosts.json"), "utf8"),
      ) as Record<string, StoredHostHandle>;
      return new Map(Object.entries(raw));
    } catch {
      return new Map();
    }
  }
  private storeHandles() {
    try {
      const file = join(pixHome(), ".pix", "remote-hosts.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(Object.fromEntries(this.hostHandles), null, 2));
    } catch (error) {
      debugLog("remote-pool: store handles", error);
    }
  }
  /** Remembers a live host so later sessions reattach instead of racing it. */
  private rememberHandle(id: string, handle: HostHandle | undefined, path: string) {
    if (!handle) return;
    const previous = this.hostHandles.get(id);
    this.hostHandles.set(id, { ...handle, path, pushedProviders: previous?.pushedProviders });
    this.storeHandles();
  }
  private forgetHandle(id: string, expected?: HostHandle) {
    if (expected && !sameHostHandle(expected, this.hostHandles.get(id))) return;
    if (!this.hostHandles.delete(id)) return;
    this.storeHandles();
  }
  /** The handle of a lingering host that may own this project, by any spelling. */
  private handleFor(remote: NonNullable<ProjectInfo["remote"]>, cwd: string): { key: string; handle: StoredHostHandle } | undefined {
    const key = projectId({ name: "", path: cwd, remote });
    const direct = this.hostHandles.get(key);
    if (direct) return { key, handle: direct };
    const target = remote.kind === "ssh" ? remote.host : remote.distro;
    for (const [id, handle] of this.hostHandles)
      if (handle.kind === remote.kind && handle.target === target && sameHostPath(handle.path, cwd))
        return { key: id, handle };
    return undefined;
  }

  /** The slot of the remote workspace in view, pooled or freshly connected. */
  active(): RemoteSlot | undefined {
    const project = this.host.view.project();
    return project?.remote ? this.remotePool.get(projectId(project)) : undefined;
  }
  slot(id: string): RemoteSlot | undefined {
    return this.remotePool.get(id);
  }
  private touch(slot: RemoteSlot) {
    slot.lastActivity = Date.now();
    slot.activityRevision++;
    this.activityRevision++;
  }
  async activity() {
    const connections = () => new Map([...this.remotePool.values(), ...(this.pendingRemote ? [this.pendingRemote] : [])]
      .filter(connection => connection.client.connected).map(connection => [connection.client, connection] as const));
    const inspected = new Map(await Promise.all([...connections()].map(async ([client, connection]) => {
      const revision = "activityRevision" in connection ? connection.activityRevision : 0;
      const activity = await client.activity().catch(() => undefined);
      return [client, { connection, revision, activity }] as const;
    })));
    return [...connections()].reduce((counts, [client, connection]) => {
      const sample = inspected.get(client);
      const revision = "activityRevision" in connection ? connection.activityRevision : 0;
      const activity = sample?.connection === connection ? sample.activity : undefined;
      return { running: counts.running + (activity ? activity.running + Number(activity.pending) : 0),
        commands: counts.commands + (activity?.commands ?? 0),
        unknown: counts.unknown + (activity ? Math.max(activity.terminalUnknown, Number(sample?.revision !== revision)) : 1) };
    }, { running: 0, commands: 0, unknown: 0 });
  }
  async syncPromptCustomization(client?: WslHostClient) {
    const clients = client ? [client] : [...this.remotePool.values()].filter(slot => slot.client.connected).map(slot => slot.client);
    const customization = this.host.settings.bundle().app.promptCustomization ?? {};
    const results = await Promise.allSettled(clients.map(client => client.request("agent.control", {
      action: "setPromptCustomization", customization,
    })));
    const failed = results.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  async pendingDialogs(): Promise<ExtensionDialog[]> {
    const results = await Promise.allSettled([...this.remotePool.entries()].filter(([, slot]) => slot.client.connected)
      .map(async ([id, slot]) => (await slot.client.request<ExtensionDialog[]>("ui.pending"))
        .map(dialog => ({ ...dialog, projectId: id }))));
    return results.flatMap(result => result.status === "fulfilled" ? result.value : []);
  }
  brokerModelsFor(client: WslHostClient): Set<string> | undefined {
    return this.brokerModels.get(client);
  }
  remoteEvent(event: DesktopEvent, project: ProjectInfo | null = this.host.view.project()) {
    if (!project) return;
    const slot = this.remotePool.get(projectId(project));
    if (!slot) return;
    if (event.type === "ui.request" || event.type === "ui.dismiss") {
      const id = projectId(project);
      this.host.emit(event.type === "ui.request" ? { ...event, payload: { ...event.payload, projectId: id } }
        : { ...event, payload: { ...event.payload, projectId: id } });
      return;
    }
    const active = slot === this.active();
    if (event.type === "sessions") {
      const payload = event.payload;
      // A host's history uses host-local project ids; only this workspace's
      // rows belong to the slot, never to the project currently on screen.
      const sessions = payload.sessions ?? payload.projects?.find(record =>
        !record.project.remote && sameHostPath(record.project.path, project.path))?.sessions;
      if (sessions) this.host.rememberProject(sessions, project);
      if (payload.current) this.host.rememberSnapshot(project, payload.current);
      if (sessions || payload.current)
        this.host.emit({ type: "sessions", payload: { projects: this.host.projectGroups() } });
      if (!active) return;
      if (payload.deletedPath) {
        if (payload.deletedPath === slot.activePath) {
          slot.activePath = "";
          this.host.view.setCurrent(undefined);
        }
        // The deletion broadcast carries the surviving rows; without them it
        // would wipe the project's list in the renderer, so it is dropped.
        if (sessions) this.host.emit({ type: "sessions", payload: { deletedPath: payload.deletedPath, sessions } });
        return;
      }
      if (payload.current) {
        if (payload.current.session.path !== slot.activePath) return;
        this.host.view.setCurrent(payload.current);
      } else if (payload.projects || payload.sessions) return;
    }
    // Background hosts replay their own progress on session.snapshot. Keeping
    // it here by path would conflate identical paths on different machines,
    // and their notices are dropped too: an invisible workspace must not toast.
    if (!active) return;
    if (event.type === "agent") {
      const graphId = (event.payload as { graphId?: string } | null)?.graphId;
      if (graphId && graphId !== this.host.view.current()?.graph?.id) return;
    }
    this.host.emit(event);
  }
  private mergedWslSettings(remote: SettingsBundle) {
    const local = this.host.settings.bundle();
    return {
      ...remote,
      app: local.app,
      paths: { ...remote.paths, app: local.paths.app },
    };
  }
  viewedSettings() {
    const settings = this.active()?.settings;
    return settings && this.mergedWslSettings(settings);
  }
  async wslBootstrap() {
    const request = this.host.view.request();
    const slot = this.active();
    if (!slot) throw new Error("Remote host is not connected");
    if (!slot.client.connected && slot.settings) {
      const project = this.host.view.project();
      const record = this.host.projectGroups().find((record) => record.id === projectId(project!));
      const viewed = this.host.view.current();
      // A reload landing on a dead host recovers on its own like a live
      // disconnect would, instead of waiting for a manual reconnect.
      this.scheduleReconnect(slot);
      return {
        project,
        sessions: record?.sessions ?? [],
        projects: this.host.projectGroups(),
        settings: this.mergedWslSettings(slot.settings),
        layout: this.host.settings.layout(),
        current: viewed ? { ...viewed, runtime: unavailable() } : undefined,
      };
    }
    await this.syncPromptCustomization(slot.client);
    const [sessions, settings] = await Promise.all([
      slot.client.request<SessionSummary[]>("session.list"),
      slot.client.request<SettingsBundle>("settings.get"),
    ]);
    if (!this.host.view.isCurrent(request) || slot !== this.active()) throw new Error("Project selection changed");
    slot.settings = settings;
    this.touch(slot);
    const projects = this.host.rememberProject(sessions as SessionSummary[], slot.project);
    // A window reload lands here while the host may still be running the
    // session this workspace last showed; restore it like a reactivation.
    const current = await this.restoreSlotSession(slot, request);
    if (!this.host.view.isCurrent(request) || slot !== this.active()) throw new Error("Project selection changed");
    return {
      project: this.host.view.project(),
      sessions,
      projects,
      settings: {
        ...this.mergedWslSettings(settings),
        app: this.host.settings.bundle().app,
      },
      layout: this.host.settings.layout(),
      current,
    };
  }
  private async syncModelBroker(client: WslHostClient) {
    const models = await this.host.projectRuntime.control({ action: "getModels", broker: true }) as BrokerModel[];
    const allowed = new Set(
      models.map(brokerModelKey),
    );
    await client.request("agent.control", {
      action: "setBrokerProviders",
      providers: [...new Set(models.map((model) => model.provider))],
      models,
    });
    this.brokerModels.set(client, allowed);
  }
  private async attachModelBroker(client: WslHostClient) {
    client.setModelBroker(async (request, signal) => {
      const operation = request.operation ?? "streamSimple";
      if (!["stream", "streamSimple", "generateImages", "classify"].includes(operation)) throw new Error("Invalid model operation");
      const type = operation === "generateImages" ? "image" : operation === "classify" ? "classifier" : "chat";
      if (!this.brokerModels.get(client)?.has(brokerModelKey({ provider: request.provider, id: request.modelId, type })))
        throw new Error("The remote host requested a model that is not enabled locally");
      const runtime = await this.host.projectRuntime.modelRuntime();
      const model = type === "chat" ? runtime.getModel(request.provider, request.modelId) : runtime.getModelOfType(type, request.provider, request.modelId);
      if (!model) throw new Error("The requested desktop model was not found");
      return runtime[operation](model, request.context, {
        ...brokerOptions(request.options),
        signal,
      });
    });
    await this.syncModelBroker(client);
  }
  /** Whether the user opted in and this host was started to accept credentials. */
  private mayDeployCredentials(client: WslHostClient): boolean {
    return this.host.settings.bundle().app.deployModelCredentialsToRemote
      && client.hello.allowCredentialDeploy === true;
  }
  /**
   * Pushes this desktop's model API keys and custom model definitions to a
   * connected host so its work keeps running between desktop connections
   * (VS Code-style autonomy). OAuth credentials stay on this desktop, and
   * logins the host already had on its own are never overwritten away —
   * re-pushing a provider the desktop also uses is the user's opt-in.
   */
  private async deployCredentials(client: WslHostClient, id: string): Promise<void> {
    if (!this.mayDeployCredentials(client)) return;
    const keys = this.host.projectRuntime.listApiKeys();
    const pushed: string[] = [];
    for (const [provider, apiKey] of Object.entries(keys)) {
      try {
        await client.request("agent.control", { action: "loginApiKey", provider, apiKey });
        pushed.push(provider);
      } catch (error) {
        debugLog(`remote-pool: deploy credentials for ${provider}`, error);
      }
    }
    let customs: Record<string, unknown>[] = [];
    try {
      customs = await this.host.projectRuntime.control({ action: "getCustomModels" }) as Record<string, unknown>[];
    } catch (error) {
      debugLog("remote-pool: deploy custom models", error);
    }
    for (const model of customs) {
      for (const action of ["addCustomModel", "updateCustomModel"]) {
        try {
          await client.request("agent.control", { action, ...model });
          break;
        } catch (error) {
          debugLog(`remote-pool: deploy custom model ${String(model.provider)}/${String(model.modelId)}`, error);
        }
      }
    }
    this.rememberPushed(id, pushed);
    // The catalog push that ran before these keys landed left every session
    // routing through the broker; re-push so they re-evaluate and go direct.
    await this.syncModelBroker(client).catch(error =>
      debugLog("remote-pool: re-sync after deploy", error));
  }
  /** Forwards a desktop logout only for providers this desktop deployed. */
  private async forwardLogout(client: WslHostClient, id: string, provider: string): Promise<void> {
    if (!this.mayDeployCredentials(client)) return;
    const pushed = this.hostHandles.get(id)?.pushedProviders ?? [];
    if (!pushed.includes(provider)) return;
    try {
      await client.request("agent.control", { action: "logout", provider });
      this.rememberPushed(id, pushed.filter((known) => known !== provider));
      // Open sessions must hand the provider back to the desktop broker.
      await this.syncModelBroker(client).catch(() => {});
    } catch (error) {
      debugLog(`remote-pool: forward logout for ${provider}`, error);
    }
  }
  private rememberPushed(id: string, providers: string[]) {
    const handle = this.hostHandles.get(id);
    if (!handle) return;
    handle.pushedProviders = providers;
    this.storeHandles();
  }
  /** Removes the credentials this desktop deployed to a connected host. */
  async revokeDeployedCredentials(id: string): Promise<{ revoked: string[] }> {
    const slot = this.slot(id);
    if (!slot?.client.connected)
      throw new Error("Connect that workspace before revoking its deployed credentials");
    const pushed = this.hostHandles.get(id)?.pushedProviders ?? [];
    for (const provider of pushed) {
      try {
        await slot.client.request("agent.control", { action: "logout", provider });
      } catch (error) {
        debugLog(`remote-pool: revoke ${provider}`, error);
      }
    }
    this.rememberPushed(id, []);
    // Open sessions still treat these providers as local; re-push so they
    // hand them back to the desktop broker.
    await this.syncModelBroker(slot.client).catch(() => {});
    return { revoked: pushed };
  }
  /** Deployment state for the remote settings page, one row per remembered host. */
  deployedWorkspaces(): { id: string; kind: "ssh" | "wsl"; target: string; path: string; connected: boolean; pushedProviders: string[] }[] {
    return [...this.hostHandles.entries()].map(([id, handle]) => ({
      id,
      kind: handle.kind,
      target: handle.target,
      path: handle.path,
      connected: Boolean(this.slot(id)?.client.connected),
      pushedProviders: handle.pushedProviders ?? [],
    }));
  }
  /**
   * Subscribes a connected client as a pooled workspace. Switching projects
   * never disposes a slot; only explicit disconnect, recycling, or quitting
   * does. Also the seam through which tests adopt a pre-existing connection.
   */
  installSlot(client: WslHostClient, project: ProjectInfo, settings: SettingsBundle): RemoteSlot {
    const id = projectId(project);
    const previous = this.remotePool.get(id);
    // The replacement keeps the previous slot's handle entry (its deployed
    // credentials ride along) and its last viewed session.
    if (previous) void this.dropSlot(previous, previous.client !== client, true);
    const slot: RemoteSlot = { client, project, settings, activePath: previous?.activePath ?? "", lastActivity: Date.now(), activityRevision: 0, stopEvents: () => {}, stopDisconnect: () => {} };
    slot.stopEvents = client.onEvent(event => {
      this.touch(slot);
      if (this.remotePool.get(id) === slot) this.remoteEvent(event, slot.project);
    });
    slot.stopDisconnect = client.onDisconnect(error => {
      if (this.remotePool.get(id) !== slot) return;
      this.touch(slot);
      // The slot stays until replaced or recycled so a degraded bootstrap can
      // still present the project's remembered rows while recovery runs.
      const project = this.host.view.project();
      const current = this.host.view.current();
      const viewed = project != null && projectId(project) === id;
      if (viewed && current)
        this.host.view.setCurrent({ ...current, runtime: unavailable() });
      this.host.emit({ type: "remote.connection", payload: {
        projectId: id, connected: false, reconnecting: viewed, message: error.message,
      } });
      if (viewed) this.scheduleReconnect(slot);
    });
    this.remotePool.set(id, slot);
    this.activityRevision++;
    this.scheduleRemoteRecycle();
    return slot;
  }
  async dropSlot(slot: RemoteSlot, dispose: boolean, keepHandle = false) {
    slot.stopEvents();
    slot.stopDisconnect();
    const ids = [...this.remotePool]
      .filter(([, pooled]) => pooled === slot)
      .map(([id]) => id);
    for (const id of ids) this.remotePool.delete(id);
    if (ids.length) this.activityRevision++;
    if (dispose) {
      // Closing a link does not prove the host stopped. Retain its handle
      // unless cleanup was acknowledged, and never erase a replacement's handle.
      const stopped = await slot.client.dispose().catch(() => false);
      if (!keepHandle && stopped && slot.client.handle)
        for (const id of ids) this.forgetHandle(id, slot.client.handle);
      return stopped;
    }
    return false;
  }
  /** Drops a remembered host handle (a project removed from the list). */
  forgetHost(id: string) {
    this.forgetHandle(id);
  }
  /** Automatic reconnect backoff: 1s doubling, capped by PIX_REMOTE_RECONNECT_MAX_MS. */
  private reconnectDelayMs(step: number): number {
    const max = Math.max(1, Number.parseInt(process.env.PIX_REMOTE_RECONNECT_MAX_MS ?? "30000", 10) || 30_000);
    return Math.min(max, 1_000 * 2 ** (step - 1));
  }
  /**
   * Recovery for an unplanned disconnect of the workspace in view: the
   * connection is retried automatically (VS Code-style) until it comes back,
   * the user switches or closes the workspace, or the app quits. Background
   * hosts are not reconnected; the idle recycler reaps them as before.
   */
  private scheduleReconnect(slot: RemoteSlot) {
    const id = projectId(slot.project);
    if (this.reconnecting.has(id)) return;
    this.reconnecting.add(id);
    void this.reconnectLoop(id).catch(e => debugLog("remote-pool: reconnect", e))
      .finally(() => this.reconnecting.delete(id));
  }
  private async reconnectLoop(id: string): Promise<void> {
    let step = 0;
    for (;;) {
      if (step) await delay(this.reconnectDelayMs(step));
      // Re-resolve after every sleep: the wait may outlive the slot (closed,
      // recycled, replaced) or the view (user switched projects). Re-checking
      // before each attempt keeps a retry from stealing the view back.
      const slot = this.remotePool.get(id);
      if (!slot) return;
      if (slot.client.connected) {
        this.host.emit({ type: "remote.connection", payload: { projectId: id, connected: true } });
        return;
      }
      const viewed = this.host.view.project();
      if (!viewed || projectId(viewed) !== id) return;
      if (this.remoteAttempt) {
        // A user-driven connect flow owns the pipe; retrying now would cancel
        // their browse mid-flight.
        step = 1;
        continue;
      }
      const remote = slot.project.remote;
      if (!remote) return;
      step++;
      try {
        await (remote.kind === "ssh"
          ? this.connectSsh(remote.host, slot.project.path)
          : this.connectWsl(remote.distro, slot.project.path));
        this.host.emit({ type: "remote.connection", payload: { projectId: id, connected: true } });
        return;
      } catch (error) {
        const project = this.host.view.project();
        if (error instanceof RemoteHostIncompatible && this.remotePool.get(id) === slot
          && project && projectId(project) === id) {
          this.host.emit({ type: "remote.connection", payload: { projectId: id, connected: false, message: error.message } });
          return;
        }
        debugLog(`remote-pool: reconnect attempt ${step}`, error);
      }
    }
  }
  /** Detaches the active remote workspace; pooled hosts of other projects keep serving them. */
  async closeWsl() {
    await this.cancelRemote();
    const slot = this.active();
    if (slot) await this.dropSlot(slot, true);
  }
  async dropIdleSlot(slot: RemoteSlot) {
    if (slot.closing) return slot.closing;
    const closing = (async () => {
      if (slot.client.connected) {
        try {
          // Work can start after the idle sample. Keep its broker connected
          // unless the remote host atomically confirms it has stopped.
          if (!await slot.client.shutdownIfIdle()) return false;
        } catch (error) {
          debugLog("remote-pool: idle shutdown not confirmed", error);
          return false;
        }
      }
      return this.dropSlot(slot, true);
    })();
    slot.closing = closing;
    try { return await closing; }
    finally { if (slot.closing === closing) delete slot.closing; }
  }
  /** Release finished remote work while a desktop is absent, preserving its live model broker. */
  async closeIdleRemote(keepOpen = () => false): Promise<void> {
    for (const slot of [...this.remotePool.values()]) {
      if (keepOpen()) return;
      const revision = slot.activityRevision;
      if (slot.client.connected && await this.slotBusy(slot)) continue;
      if (keepOpen()) return;
      if (slot.activityRevision !== revision) continue;
      if (this.remotePool.get(projectId(slot.project)) === slot) await this.dropIdleSlot(slot);
    }
  }
  /** Quit-time teardown: idle hosts are stopped; live or unverified work lingers for a reattach. */
  async closeAllRemote(): Promise<void> {
    if (this.remoteRecycleTimer) {
      clearTimeout(this.remoteRecycleTimer);
      this.remoteRecycleTimer = undefined;
    }
    await this.cancelRemote();
    for (const slot of [...this.remotePool.values()]) {
      // Abandoning a host with live or unverified work lets the work finish
      // and the next session reattach, without sending a shutdown order.
      if (slot.client.connected && await this.slotBusy(slot)) await this.parkSlot(slot);
      else await this.dropSlot(slot, true);
    }
  }
  /** Drops a slot whose host keeps running; its handle stays for reattach. */
  private async parkSlot(slot: RemoteSlot) {
    slot.stopEvents();
    slot.stopDisconnect();
    for (const [id, pooled] of this.remotePool) if (pooled === slot) {
      this.remotePool.delete(id);
      this.activityRevision++;
    }
    await slot.client.abandon().catch(() => {});
  }
  private get maxRemoteConnections(): number {
    return Math.min(16, Math.max(1, Number.parseInt(process.env.PIX_MAX_REMOTE_CONNECTIONS ?? "2", 10) || 2));
  }
  private get remoteIdleMs(): number {
    return Math.max(1_000, Number.parseInt(process.env.PIX_REMOTE_IDLE_MS ?? "300000", 10) || 300_000);
  }
  private scheduleRemoteRecycle() {
    if (this.remoteRecycleTimer || !this.remotePool.size) return;
    const timer = setTimeout(() => {
      this.remoteRecycleTimer = undefined;
      void this.recycleRemote().catch(e => debugLog("remote-pool: recycle", e));
    }, Math.min(5_000, this.remoteIdleMs));
    timer.unref();
    this.remoteRecycleTimer = timer;
  }
  /**
   * Idle recycling: the workspace in view and hosts with running work are
   * never disposed, and liveness is confirmed by the host itself rather than
   * any cached flag.
   */
  private async recycleRemote(): Promise<void> {
    const project = this.host.view.project();
    const activeId = project ? projectId(project) : "";
    const idle = [...this.remotePool.values()]
      .filter(slot => projectId(slot.project) !== activeId)
      .sort((a, b) => b.lastActivity - a.lastActivity);
    const victims = idle.filter((slot, index) =>
      index >= this.maxRemoteConnections || !slot.client.connected
      || Date.now() - slot.lastActivity >= this.remoteIdleMs);
    for (const slot of victims) {
      const revision = slot.activityRevision;
      const busy = slot.client.connected && await this.slotBusy(slot);
      // Selection, replacement and new events can invalidate an idle sample.
      if (this.remotePool.get(projectId(slot.project)) !== slot || this.active() === slot
        || slot.activityRevision !== revision) continue;
      // Confirmed running work counts as activity: the next liveness probe
      // waits a full idle window instead of firing every tick.
      if (busy) {
        slot.lastActivity = Date.now();
        continue;
      }
      await this.dropIdleSlot(slot);
    }
    this.scheduleRemoteRecycle();
  }
  async slotBusy(slot: RemoteSlot): Promise<boolean> {
    if (slot.activationRequest !== undefined && this.host.view.isCurrent(slot.activationRequest)) return true;
    try {
      const activity = await slot.client.activity();
      return !activity || hasHostWork(activity);
    } catch {
      return true;   // cannot prove the host is idle
    }
  }
  connectWsl(distro: string, cwd: string, browse?: false): Promise<RemoteBootstrap>;
  connectWsl(distro: string, cwd: string, browse: boolean): Promise<RemoteConnection>;
  async connectWsl(distro: string, cwd: string, browse = false) {
    return this.connectRemote({ kind: "wsl", distro }, cwd, browse);
  }
  connectSsh(host: string, cwd: string, browse?: false): Promise<RemoteBootstrap>;
  connectSsh(host: string, cwd: string, browse: boolean): Promise<RemoteConnection>;
  async connectSsh(host: string, cwd: string, browse = false) {
    return this.connectRemote({ kind: "ssh", host }, cwd, browse);
  }
  /** Workspace browsing on a connected-but-uncommitted client. */
  browseDirectories(v: Record<string, unknown>) {
    if (!this.pendingRemote) throw new Error("Connect to a remote host first");
    return this.pendingRemote.client.request<DirectoryListing>("workspace.directories", v);
  }
  async cancelRemote() {
    const attempt = this.remoteAttempt;
    const pending = this.pendingRemote;
    this.remoteAttempt = undefined;
    this.pendingRemote = undefined;
    if (pending) this.activityRevision++;
    attempt?.abort(new Error("Remote connection cancelled"));
    if (!pending) return { cancelled: true };
    // A lingering host a candidate reattached to keeps running; only hosts
    // this flow spawned are shut down on cancellation.
    await (pending.client.reattached ? pending.client.abandon() : pending.client.dispose());
    return { cancelled: true };
  }
  private connectRemote(remote: NonNullable<ProjectInfo["remote"]>, cwd: string, browse: false): Promise<RemoteBootstrap>;
  private connectRemote(remote: NonNullable<ProjectInfo["remote"]>, cwd: string, browse: boolean): Promise<RemoteConnection>;
  private async connectRemote(remote: NonNullable<ProjectInfo["remote"]>, cwd: string, browse: boolean): Promise<RemoteConnection> {
    const request = browse ? undefined : this.host.view.nextRequest();
    // Install the new attempt synchronously, so overlapping requests cannot
    // finish out of order and replace a newer connection.
    const cancelled = this.cancelRemote();
    const abort = new AbortController();
    this.remoteAttempt = abort;
    let client: WslHostClient | undefined;
    try {
      await cancelled;
      abort.signal.throwIfAborted();
      // Pooled selection owns the same cancellation lifecycle as a new link.
      // Browsing still connects separately so the user can choose another folder.
      const pooled = this.remotePool.get(projectId({ name: "", path: cwd, remote }));
      if (!browse && pooled?.client.connected) {
        try { return await this.activatePooled(pooled, request!, abort); }
        finally { if (this.remoteAttempt === abort) this.remoteAttempt = undefined; }
      }
      const options = {
        signal: abort.signal,
        // The setting gates both the spawn-time authorization and the push.
        deployCredentials: this.host.settings.bundle().app.deployModelCredentialsToRemote,
        onProgress: (stage: RemoteConnectStage) => {
          if (!abort.signal.aborted) this.host.emit({ type: "remote.progress", payload: { stage } });
        },
      };
      // A lingering host from an earlier link may still be running this
      // project's work; attaching keeps it and its graph lock instead of
      // racing a second host against it.
      const remembered = browse ? undefined : this.handleFor(remote, cwd);
      if (remembered) {
        try {
          client = await WslHostClient.reattach(remembered.handle, options);
          abort.signal.throwIfAborted();
        } catch (error) {
          // Cancellation says nothing about the host's health. A late successful
          // attachment is released by the outer catch without stopping its host.
          abort.signal.throwIfAborted();
          client = undefined;
          if (error instanceof RemoteHostIncompatible || error instanceof RemoteHostUnreachable) throw error;
          const exited = await WslHostClient.hostExited(remembered.handle, abort.signal);
          abort.signal.throwIfAborted();
          if (!exited) throw new Error(`Could not confirm the previous remote host exited: ${String(error)}`, { cause: error });
          this.forgetHandle(remembered.key, remembered.handle);
        }
      }
      const piVersion = client ? await piSdkVersion() : undefined;
      if (remembered && client && client.hello.piVersion !== piVersion) {
        // The host must atomically admit shutdown and release its resources
        // before a replacement can start. An idle snapshot alone cannot do that.
        let stopped = false;
        try {
          stopped = await client.shutdownIfIdle();
        } catch (error) { debugLog("remote-pool: check host before upgrade", error); }
        abort.signal.throwIfAborted();
        if (stopped) {
          await client.dispose();
          client = undefined;
          this.forgetHandle(remembered.key, remembered.handle);
        } else {
          this.host.emit({ type: "notice", payload: { level: "warning",
            message: `The remote host is still running Pi ${client.hello.piVersion ?? "unknown"}. After its tasks finish, close and reopen the remote workspace to upgrade it to Pi ${piVersion}. If it cannot confirm a safe shutdown, quit the older remote host first.`,
          } });
        }
      }
      if (!client) {
        try {
          client = remote.kind === "ssh"
            ? await WslHostClient.connectSsh(remote.host, cwd, options)
            : await WslHostClient.installed({ distro: remote.distro, cwd, ...options });
        } catch (error) {
          if (!(error instanceof HostStarted)) throw error;
          abort.signal.throwIfAborted();
          // Redial a host that reported READY before its handshake failed.
          // Browsing has no selected project to persist yet.
          if (!browse) this.rememberHandle(projectId({ name: "", path: cwd, remote }), error.hostHandle, cwd);
          client = await WslHostClient.reattach(error.hostHandle, options);
        }
      }
      abort.signal.throwIfAborted();
      const connectedClient = client;
      // Aborting mid-attempt must not shut down a lingering host the
      // candidate reattached to; its work predates this attempt.
      abort.signal.addEventListener("abort", () => {
        void (connectedClient.reattached ? connectedClient.abandon() : connectedClient.dispose());
      }, { once: true });
      const path = client.hello.cwd;
      const candidate: PendingRemote = { client, abort, project: {
        name: posix.basename(path.replace(/\/+$/u, "")) || path,
        path,
        remote,
      } };
      this.pendingRemote = candidate;
      this.activityRevision++;
      if (browse) return { project: candidate.project };
      return await this.commitRemote(candidate, request!);
    } catch (error) {
      if (client) await (client.reattached ? client.abandon() : client.dispose());
      if (this.remoteAttempt === abort) {
        this.remoteAttempt = undefined;
        this.pendingRemote = undefined;
        this.activityRevision++;
      }
      throw error;
    }
  }
  /** Reopens the session this workspace last showed; empty when it is gone. */
  private async restoreSlotSession(slot: RemoteSlot, request: number, signal?: AbortSignal): Promise<SessionSnapshot | undefined> {
    if (!slot.activePath) return undefined;
    try {
      const current = await slot.client.request("session.open", { path: slot.activePath }) as SessionSnapshot;
      signal?.throwIfAborted();
      if (this.host.view.isCurrent(request)) this.host.view.setCurrent(current);
      return current;
    } catch (error) {
      debugLog("remote-pool: restore slot session", error);
      return undefined;
    }
  }
  /** Adopts a pooled workspace, reconnecting if an admitted shutdown stopped it. */
  private async activatePooled(slot: RemoteSlot, request: number, abort: AbortController) {
    abort.signal.throwIfAborted();
    if (!this.host.view.isCurrent(request)) throw new Error("Project selection changed");
    if (slot.closing) {
      // Once shutdown was requested it cannot be withdrawn. Resolve its
      // outcome before reusing the connection or starting a replacement.
      await slot.closing;
      abort.signal.throwIfAborted();
      if (!this.host.view.isCurrent(request)) throw new Error("Project selection changed");
      return this.connectRemote(slot.project.remote!, slot.project.path, false);
    }
    this.touch(slot);
    slot.activationRequest = request;
    try {
      await this.syncPromptCustomization(slot.client);
      abort.signal.throwIfAborted();
      const [sessions, settings] = await Promise.all([
        slot.client.request<SessionSummary[]>("session.list"),
        slot.client.request<SettingsBundle>("settings.get"),
      ]);
      abort.signal.throwIfAborted();
      if (!this.host.view.isCurrent(request)) throw new Error("Project selection changed");
      slot.settings = settings;
      this.host.settings.rememberProject(slot.project, sessions);
      slot.lastActivity = Date.now();
      this.host.view.enterEmpty(slot.project);
      // Restore the session this workspace last showed, mirroring the local
      // registry's per-project restore.
      const current = await this.restoreSlotSession(slot, request, abort.signal);
      abort.signal.throwIfAborted();
      if (!this.host.view.isCurrent(request)) throw new Error("Project selection changed");
      return {
        project: slot.project, sessions, projects: this.host.projectGroups(),
        settings: this.mergedWslSettings(slot.settings),
        layout: this.host.settings.layout(), current,
      };
    } finally {
      if (slot.activationRequest === request) delete slot.activationRequest;
    }
  }
  private async commitRemote(candidate: PendingRemote, request: number) {
    const { client, abort, project } = candidate;
    abort.signal.throwIfAborted();
    if (!this.host.view.isCurrent(request)) throw new Error("Project selection changed");
    // The request path may differ in spelling from the host's canonical cwd;
    // if the pool already holds this project, adopt it — a second host would
    // trip the graph ownership lock the pooled one still holds.
    const remote = project.remote!;
    const pooled = this.remotePool.get(projectId(project));
    if (pooled && pooled.client !== client && pooled.client.connected) {
      // Never shut a reattached host down here: the pooled client may be
      // talking to the very same process.
      await (client.reattached ? client.abandon() : client.dispose());
      abort.signal.throwIfAborted();
      if (!this.host.view.isCurrent(request)) throw new Error("Project selection changed");
      this.pendingRemote = undefined;
      this.activityRevision++;
      try { return await this.activatePooled(pooled, request, abort); }
      finally { if (this.remoteAttempt === abort) this.remoteAttempt = undefined; }
    }
    // A symlink or a browse result can reveal a remembered workspace only
    // after the host resolves its path. Apply the same replacement rules.
    const remembered = this.handleFor(remote, project.path);
    if (remembered && !sameHostHandle(remembered.handle, client.handle))
      return this.connectRemote(remote, project.path, false);
    this.host.emit({ type: "remote.progress", payload: { stage: "loading" } });
    await this.attachModelBroker(client);
    await this.syncPromptCustomization(client);
    const [sessions, settings] = await Promise.all([
      client.request<SessionSummary[]>("session.list"),
      client.request<SettingsBundle>("settings.get"),
    ]);
    abort.signal.throwIfAborted();
    if (!this.host.view.isCurrent(request)) throw new Error("Project selection changed");
    if (!client.connected) throw new Error("Remote host disconnected before the workspace was ready");
    this.host.settings.rememberProject(project, sessions);
    this.pendingRemote = undefined;
    this.activityRevision++;
    this.remoteAttempt = undefined;
    // The previously active client stays pooled: its host keeps serving its
    // project's background runs.
    this.installSlot(client, project, settings);
    // The committed host is the one to reattach to after any later drop.
    this.rememberHandle(projectId(project), client.handle, project.path);
    // Credential deployment follows the commit: a failed push must never
    // fail the connection itself.
    void this.deployCredentials(client, projectId(project))
      .catch(error => debugLog("remote-pool: deploy credentials", error));
    this.host.view.enter(project);
    return {
      project, sessions, projects: this.host.projectGroups(),
      settings: this.mergedWslSettings(settings),
      layout: this.host.settings.layout(), current: undefined,
    };
  }
  async openRemoteProject(path: string) {
    const candidate = this.pendingRemote;
    const remote = candidate?.project.remote ?? this.host.view.project()?.remote;
    if (!remote) throw new Error("Remote host is not connected");
    if (!candidate) return this.connectRemote(remote, path, false);
    candidate.abort.signal.throwIfAborted();
    const request = this.host.view.nextRequest();
    const selected = await candidate.client.request<DirectoryListing>("workspace.directories", { path });
    candidate.abort.signal.throwIfAborted();
    if (!this.host.view.isCurrent(request)) throw new Error("Project selection changed");
    // A host's hello always reports its startup directory. Start or reattach
    // in the selected directory so later reconnects identify the same project.
    if (!sameHostPath(selected.path, candidate.project.path))
      return this.connectRemote(remote, selected.path, false);
    return this.commitRemote(candidate, request);
  }
  async invokeWsl({ route, input: v }: RouteRequest<ForwardRoute>, request = this.host.view.request(), sessionPath?: string) {
    const slot = this.active();
    if (!slot) throw new Error("Remote host is not connected");
    const { client, project } = slot;
    this.touch(slot);
    const remoteSettings = async () => {
      const settings = await client.request<SettingsBundle>(route, v);
      slot.settings = settings;
      return this.mergedWslSettings(settings);
    };
    if (route === "agent.control" && isCatalogControl(v)) {
      const policy = catalogPolicy[v.action];
      if (policy !== "host") {
        const result = await this.host.projectRuntime.control(v);
        if (policy !== "local") await this.syncModelBroker(client);
        if (policy === "deploy") await this.deployCredentials(client, projectId(project)).catch(() => {});
        if (v.action === "logout") await this.forwardLogout(client, projectId(project), v.provider);
        return result;
      }
    }
    if (route === "session.delete") {
      if (!await confirmDeletion(this.host.platform, this.host.settings.bundle(), v.path, v.confirmed, true))
        return { cancelled: true, sessions: await client.request("session.list") };
    } else if (route === "shell.run") {
      const command = String(v.command);
      const refused = await shellRefusal(this.host.platform, slot.settings, command, true);
      if (refused) return refused;
    } else if (route === "terminal.create") {
      requireTerminalTrust(slot.settings, true);
      const session = await client.request<TerminalSession>(route, v);
      if (!session?.id)
        throw new Error(
          "Remote host returned an invalid terminal session. Disconnect and reconnect the remote workspace.",
        );
      return session;
    } else if (route === "settings.get") {
      return remoteSettings();
    } else if (route === "settings.update" || route === "settings.reset") {
      if (v.scope === "app") {
        const local =
          route === "settings.update"
            ? this.host.settings.update(v.patch)
            : this.host.settings.reset();
        return { ...this.mergedWslSettings(slot.settings), app: local.app };
      }
      return remoteSettings();
    }
    // The desktop collected every confirmation these routes need. A remote
    // host has nobody to ask and refuses what arrives without one.
    const approved = route === "session.delete" || route === "shell.run";
    const result = await client.request(route, approved ? { ...v, confirmed: true } : v, undefined, sessionPath);
    if (this.remotePool.get(projectId(project)) !== slot) return result;
    if (route === "session.list" && Array.isArray(result))
      this.host.rememberProject(result as SessionSummary[], project);
    else if (
      result &&
      typeof result === "object" &&
      "sessions" in result &&
      Array.isArray((result as { sessions: unknown }).sessions)
    )
      this.host.rememberProject((result as { sessions: SessionSummary[] }).sessions, project);
    else if (
      result &&
      typeof result === "object" &&
      "session" in result && "projection" in result && "runtime" in result
    ) {
      const snapshot = result as SessionSnapshot;
      // Selection replies and path-migrating actions move the slot's session; a
      // prompt reply can finish long after the desktop has moved elsewhere.
      if (snapshot.projection && snapshot.session?.path && slot === this.active()
        && this.host.view.isCurrent(request)) {
        if (route === "session.open" || (route === "agent.control" && migratesSession(v.action)))
          slot.activePath = snapshot.session.path;
        if (snapshot.session.path === slot.activePath) this.host.view.setCurrent(snapshot);
      }
      this.host.rememberSnapshot(project, snapshot);
    }
    return result;
  }
}
