import type { BootstrapData } from "../../shared/desktop-routes.js";
import { posix } from "node:path";
import { debugLog } from "../debug-log.js";
import { HostStarted, RemoteHostIncompatible, RemoteHostUnreachable } from "./host-launcher.js";
import { piSdkVersion } from "../agent/pi-sdk.js";
import type { PiRuntime } from "../agent/pi-runtime.js";
import { routeRemoteEvent } from "./remote-events.js";
import { RemoteHostHandles, sameHostHandle, sameHostPath } from "./remote-host-handles.js";
import { RemoteModelAccess } from "./remote-model-access.js";
import { RemoteReconnect } from "./remote-reconnect.js";
import { RemoteRecycler } from "./remote-recycler.js";
import { RemoteHostClient } from "./remote-host-client.js";
import type { SettingsService } from "../settings.js";
import type {
  DirectoryListing,
  DesktopEvent,
  ExtensionDialog,
  ProjectGroup,
  ProjectInfo,
  RemoteConnectStage,
  SessionSnapshot,
  SessionSummary,
  SettingsBundle,
} from "../../shared/types.js";
import { projectId } from "../../shared/types.js";
import { hasHostWork } from "../../shared/remote-protocol.js";
import { unavailableRuntime } from "../../shared/session.js";

type RemoteBootstrap = BootstrapData & { project: ProjectInfo };
type RemoteConnection = RemoteBootstrap | { project: ProjectInfo };

/** One pooled remote workspace: the host stays alive while another project is in view. */
export interface RemoteSlot {
  client: RemoteHostClient;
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
  client: RemoteHostClient;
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
  /** The view-independent runtime serving model actions and the broker stream. */
  projectRuntime: PiRuntime;
  settings: SettingsService;
  /** Decorated history rows for bootstrap and broadcast replies. */
  projectGroups(): ProjectGroup[];
  rememberProject(sessions: SessionSummary[], project: ProjectInfo | null): ProjectGroup[];
  rememberSnapshot(project: ProjectInfo | null, snapshot: SessionSnapshot): void;
  view: RemoteView;
}

/** The bundle a remote workspace views: the host's Pi settings under the desktop's app settings and app path. */
export function mergedRemoteSettings(remote: SettingsBundle, local: SettingsBundle): SettingsBundle {
  return {
    ...remote,
    app: local.app,
    paths: { ...remote.paths, app: local.paths.app },
  };
}

/** Pooled remote workspaces: their slots, the connections that fill them, and the bootstrap of the one in view. */
export class RemoteWorkspacePool {
  private readonly remotePool = new Map<string, RemoteSlot>();
  activityRevision = 0;
  get hasConnections() {
    return this.remotePool.size > 0;
  }
  get hasConnectedClients() {
    return (
      [...this.remotePool.values()].some((slot) => slot.client.connected) ||
      Boolean(this.pendingRemote?.client.connected)
    );
  }
  private remoteAttempt?: AbortController;
  private pendingRemote?: PendingRemote;
  private readonly recycle = new RemoteRecycler({
    slots: () => [...this.remotePool.values()],
    activeId: () => this.viewedId,
    busy: (slot) => this.slotBusy(slot),
    dropIdle: (slot) => this.dropIdleSlot(slot),
    holds: (slot) => this.remotePool.get(projectId(slot.project)) === slot,
  });
  private readonly reconnect = new RemoteReconnect({
    slot: (id) => this.remotePool.get(id),
    viewedId: () => this.viewedId,
    connecting: () => Boolean(this.remoteAttempt),
    connect: (slot) => {
      const remote = slot.project.remote!;
      return remote.kind === "ssh"
        ? this.connectSsh(remote.host, slot.project.path)
        : this.connectWsl(remote.distro, slot.project.path);
    },
    emit: (event) => this.host.emit(event),
  });
  /** The desktop's models as remote hosts use them: broker, catalog and deployed credentials. */
  readonly models: RemoteModelAccess;
  /** Lingering hosts of earlier desktop sessions, persisted for reattachment. */
  private readonly handles = new RemoteHostHandles();
  constructor(private readonly host: RemotePoolHost) {
    this.models = new RemoteModelAccess(
      host.projectRuntime,
      this.handles,
      () => this.host.settings.bundle().app.deployModelCredentialsToRemote,
    );
  }
  /** The pool key of the workspace in view; empty when none is. */
  private get viewedId(): string {
    const project = this.host.view.project();
    return project ? projectId(project) : "";
  }

  /** The slot of the remote workspace in view, pooled or freshly connected. */
  active(): RemoteSlot | undefined {
    const project = this.host.view.project();
    return project?.remote ? this.remotePool.get(projectId(project)) : undefined;
  }
  slot(id: string): RemoteSlot | undefined {
    return this.remotePool.get(id);
  }
  touch(slot: RemoteSlot) {
    slot.lastActivity = Date.now();
    slot.activityRevision++;
    this.activityRevision++;
  }
  async activity() {
    const connections = () =>
      new Map(
        [...this.remotePool.values(), ...(this.pendingRemote ? [this.pendingRemote] : [])]
          .filter((connection) => connection.client.connected)
          .map((connection) => [connection.client, connection] as const),
      );
    const inspected = new Map(
      await Promise.all(
        [...connections()].map(async ([client, connection]) => {
          const revision = "activityRevision" in connection ? connection.activityRevision : 0;
          const activity = await client.activity().catch(() => undefined);
          return [client, { connection, revision, activity }] as const;
        }),
      ),
    );
    return [...connections()].reduce(
      (counts, [client, connection]) => {
        const sample = inspected.get(client);
        const revision = "activityRevision" in connection ? connection.activityRevision : 0;
        const activity = sample?.connection === connection ? sample.activity : undefined;
        return {
          running: counts.running + (activity ? activity.running + Number(activity.pending) : 0),
          commands: counts.commands + (activity?.commands ?? 0),
          unknown:
            counts.unknown + (activity ? Math.max(activity.terminalUnknown, Number(sample?.revision !== revision)) : 1),
        };
      },
      { running: 0, commands: 0, unknown: 0 },
    );
  }

  async syncPromptCustomization(client?: RemoteHostClient) {
    const clients = client
      ? [client]
      : [...this.remotePool.values()].filter((slot) => slot.client.connected).map((slot) => slot.client);
    const customization = this.host.settings.bundle().app.promptCustomization ?? {};
    const results = await Promise.allSettled(
      clients.map((client) =>
        client.request("agent.control", {
          action: "setPromptCustomization",
          customization,
        }),
      ),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  async pendingDialogs(): Promise<ExtensionDialog[]> {
    const results = await Promise.allSettled(
      [...this.remotePool.entries()]
        .filter(([, slot]) => slot.client.connected)
        .map(async ([id, slot]) =>
          (await slot.client.request<ExtensionDialog[]>("ui.pending")).map((dialog) => ({ ...dialog, projectId: id })),
        ),
    );
    return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  }

  remoteEvent(event: DesktopEvent, project: ProjectInfo | null = this.host.view.project()) {
    if (!project) return;
    const slot = this.remotePool.get(projectId(project));
    if (slot) routeRemoteEvent(event, slot, this.host);
  }

  viewedSettings() {
    const settings = this.active()?.settings;
    return settings && mergedRemoteSettings(settings, this.host.settings.bundle());
  }
  /** Bootstrap data for the remote workspace in view; a disconnected host answers from its remembered rows. */
  async activeBootstrap() {
    const request = this.host.view.request();
    const slot = this.active();
    if (!slot) throw new Error("Remote host is not connected");
    if (!slot.client.connected && slot.settings) {
      const project = this.host.view.project();
      const record = this.host.projectGroups().find((record) => record.id === projectId(project!));
      const viewed = this.host.view.current();
      // A reload landing on a dead host recovers on its own like a live
      // disconnect would, instead of waiting for a manual reconnect.
      this.reconnect.schedule(projectId(slot.project));
      return {
        project,
        sessions: record?.sessions ?? [],
        projects: this.host.projectGroups(),
        settings: mergedRemoteSettings(slot.settings, this.host.settings.bundle()),
        layout: this.host.settings.layout(),
        current: viewed ? { ...viewed, runtime: unavailableRuntime() } : undefined,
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
        ...mergedRemoteSettings(settings, this.host.settings.bundle()),
        app: this.host.settings.bundle().app,
      },
      layout: this.host.settings.layout(),
      current,
    };
  }

  /** Removes the credentials this desktop deployed to a connected host. */
  async revokeDeployedCredentials(id: string): Promise<{ revoked: string[] }> {
    const client = this.slot(id)?.client;
    if (!client?.connected) throw new Error("Connect that workspace before revoking its deployed credentials");
    return this.models.revoke(client, id);
  }
  /** Deployment state for the remote settings page, one row per remembered host. */
  deployedWorkspaces(): {
    id: string;
    kind: "ssh" | "wsl";
    target: string;
    path: string;
    connected: boolean;
    pushedProviders: string[];
  }[] {
    return this.handles.entries().map(([id, handle]) => ({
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
  installSlot(client: RemoteHostClient, project: ProjectInfo, settings: SettingsBundle): RemoteSlot {
    const id = projectId(project);
    const previous = this.remotePool.get(id);
    // The replacement keeps the previous slot's handle entry (its deployed
    // credentials ride along) and its last viewed session.
    if (previous) void this.dropSlot(previous, previous.client !== client, true);
    const slot: RemoteSlot = {
      client,
      project,
      settings,
      activePath: previous?.activePath ?? "",
      lastActivity: Date.now(),
      activityRevision: 0,
      stopEvents: () => {},
      stopDisconnect: () => {},
    };
    slot.stopEvents = client.onEvent((event) => {
      this.touch(slot);
      if (this.remotePool.get(id) === slot) this.remoteEvent(event, slot.project);
    });
    slot.stopDisconnect = client.onDisconnect((error) => {
      if (this.remotePool.get(id) !== slot) return;
      this.touch(slot);
      // The slot stays until replaced or recycled so a degraded bootstrap can
      // still present the project's remembered rows while recovery runs.
      const project = this.host.view.project();
      const current = this.host.view.current();
      const viewed = project != null && projectId(project) === id;
      if (viewed && current) this.host.view.setCurrent({ ...current, runtime: unavailableRuntime() });
      this.host.emit({
        type: "remote.connection",
        payload: {
          projectId: id,
          connected: false,
          reconnecting: viewed,
          message: error.message,
        },
      });
      if (viewed) this.reconnect.schedule(id);
    });
    this.remotePool.set(id, slot);
    this.activityRevision++;
    this.recycle.schedule();
    return slot;
  }
  async dropSlot(slot: RemoteSlot, dispose: boolean, keepHandle = false) {
    slot.stopEvents();
    slot.stopDisconnect();
    const ids = [...this.remotePool].filter(([, pooled]) => pooled === slot).map(([id]) => id);
    for (const id of ids) this.remotePool.delete(id);
    if (ids.length) this.activityRevision++;
    if (dispose) {
      // Closing a link does not prove the host stopped. Retain its handle
      // unless cleanup was acknowledged, and never erase a replacement's handle.
      const stopped = await slot.client.dispose().catch(() => false);
      if (!keepHandle && stopped && slot.client.handle)
        for (const id of ids) this.handles.forget(id, slot.client.handle);
      return stopped;
    }
    return false;
  }
  /** Drops a remembered host handle (a project removed from the list). */
  forgetHost(id: string) {
    this.handles.forget(id);
  }

  /** Detaches the active remote workspace; pooled hosts of other projects keep serving them. */
  async closeActive() {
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
          if (!(await slot.client.shutdownIfIdle())) return false;
        } catch (error) {
          debugLog("remote-pool: idle shutdown not confirmed", error);
          return false;
        }
      }
      return this.dropSlot(slot, true);
    })();
    slot.closing = closing;
    try {
      return await closing;
    } finally {
      if (slot.closing === closing) delete slot.closing;
    }
  }

  /** Release finished remote work while a desktop is absent, preserving its live model broker. */
  closeIdleRemote(keepOpen = () => false): Promise<void> {
    return this.recycle.closeIdle(keepOpen);
  }

  /** Quit-time teardown: idle hosts are stopped; live or unverified work lingers for a reattach. */
  async closeAllRemote(): Promise<void> {
    this.recycle.stop();
    await this.cancelRemote();
    for (const slot of [...this.remotePool.values()]) {
      // Abandoning a host with live or unverified work lets the work finish
      // and the next session reattach, without sending a shutdown order.
      if (slot.client.connected && (await this.slotBusy(slot))) await this.parkSlot(slot);
      else await this.dropSlot(slot, true);
    }
  }
  /** Drops a slot whose host keeps running; its handle stays for reattach. */
  private async parkSlot(slot: RemoteSlot) {
    slot.stopEvents();
    slot.stopDisconnect();
    for (const [id, pooled] of this.remotePool)
      if (pooled === slot) {
        this.remotePool.delete(id);
        this.activityRevision++;
      }
    await slot.client.abandon().catch(() => {});
  }

  async slotBusy(slot: RemoteSlot): Promise<boolean> {
    if (slot.activationRequest !== undefined && this.host.view.isCurrent(slot.activationRequest)) return true;
    try {
      const activity = await slot.client.activity();
      return !activity || hasHostWork(activity);
    } catch {
      return true; // cannot prove the host is idle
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

  private connectRemote(
    remote: NonNullable<ProjectInfo["remote"]>,
    cwd: string,
    browse: false,
  ): Promise<RemoteBootstrap>;
  private connectRemote(
    remote: NonNullable<ProjectInfo["remote"]>,
    cwd: string,
    browse: boolean,
  ): Promise<RemoteConnection>;
  private async connectRemote(
    remote: NonNullable<ProjectInfo["remote"]>,
    cwd: string,
    browse: boolean,
  ): Promise<RemoteConnection> {
    const request = browse ? undefined : this.host.view.nextRequest();
    // Install the new attempt synchronously, so overlapping requests cannot
    // finish out of order and replace a newer connection.
    const cancelled = this.cancelRemote();
    const abort = new AbortController();
    this.remoteAttempt = abort;
    let client: RemoteHostClient | undefined;
    try {
      await cancelled;
      abort.signal.throwIfAborted();
      // Pooled selection owns the same cancellation lifecycle as a new link.
      // Browsing still connects separately so the user can choose another folder.
      const pooled = this.remotePool.get(projectId({ name: "", path: cwd, remote }));
      if (!browse && pooled?.client.connected) {
        try {
          return await this.activatePooled(pooled, request!, abort);
        } finally {
          if (this.remoteAttempt === abort) this.remoteAttempt = undefined;
        }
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
      const remembered = browse ? undefined : this.handles.find(remote, cwd);
      if (remembered) {
        try {
          client = await RemoteHostClient.reattach(remembered.handle, options);
          abort.signal.throwIfAborted();
        } catch (error) {
          // Cancellation says nothing about the host's health. A late successful
          // attachment is released by the outer catch without stopping its host.
          abort.signal.throwIfAborted();
          client = undefined;
          if (error instanceof RemoteHostIncompatible || error instanceof RemoteHostUnreachable) throw error;
          const exited = await RemoteHostClient.hostExited(remembered.handle, abort.signal);
          abort.signal.throwIfAborted();
          if (!exited)
            throw new Error(`Could not confirm the previous remote host exited: ${String(error)}`, { cause: error });
          this.handles.forget(remembered.key, remembered.handle);
        }
      }
      const piVersion = client ? await piSdkVersion() : undefined;
      if (remembered && client && client.hello.piVersion !== piVersion) {
        // The host must atomically admit shutdown and release its resources
        // before a replacement can start. An idle snapshot alone cannot do that.
        let stopped = false;
        try {
          stopped = await client.shutdownIfIdle();
        } catch (error) {
          debugLog("remote-pool: check host before upgrade", error);
        }
        abort.signal.throwIfAborted();
        if (stopped) {
          await client.dispose();
          client = undefined;
          this.handles.forget(remembered.key, remembered.handle);
        } else {
          this.host.emit({
            type: "notice",
            payload: {
              level: "warning",
              message: `The remote host is still running Pi ${client.hello.piVersion ?? "unknown"}. After its tasks finish, close and reopen the remote workspace to upgrade it to Pi ${piVersion}. If it cannot confirm a safe shutdown, quit the older remote host first.`,
            },
          });
        }
      }
      if (!client) {
        try {
          client =
            remote.kind === "ssh"
              ? await RemoteHostClient.connectSsh(remote.host, cwd, options)
              : await RemoteHostClient.installed({ distro: remote.distro, cwd, ...options });
        } catch (error) {
          if (!(error instanceof HostStarted)) throw error;
          abort.signal.throwIfAborted();
          // Redial a host that reported READY before its handshake failed.
          // Browsing has no selected project to persist yet.
          if (!browse) this.handles.remember(projectId({ name: "", path: cwd, remote }), error.hostHandle, cwd);
          client = await RemoteHostClient.reattach(error.hostHandle, options);
        }
      }
      abort.signal.throwIfAborted();
      const connectedClient = client;
      // Aborting mid-attempt must not shut down a lingering host the
      // candidate reattached to; its work predates this attempt.
      abort.signal.addEventListener(
        "abort",
        () => {
          void (connectedClient.reattached ? connectedClient.abandon() : connectedClient.dispose());
        },
        { once: true },
      );
      const path = client.hello.cwd;
      const candidate: PendingRemote = {
        client,
        abort,
        project: {
          name: posix.basename(path.replace(/\/+$/u, "")) || path,
          path,
          remote,
        },
      };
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
  private async restoreSlotSession(
    slot: RemoteSlot,
    request: number,
    signal?: AbortSignal,
  ): Promise<SessionSnapshot | undefined> {
    if (!slot.activePath) return undefined;
    try {
      const current = (await slot.client.request("session.open", { path: slot.activePath })) as SessionSnapshot;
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
        project: slot.project,
        sessions,
        projects: this.host.projectGroups(),
        settings: mergedRemoteSettings(slot.settings, this.host.settings.bundle()),
        layout: this.host.settings.layout(),
        current,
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
      try {
        return await this.activatePooled(pooled, request, abort);
      } finally {
        if (this.remoteAttempt === abort) this.remoteAttempt = undefined;
      }
    }
    // A symlink or a browse result can reveal a remembered workspace only
    // after the host resolves its path. Apply the same replacement rules.
    const remembered = this.handles.find(remote, project.path);
    if (remembered && !sameHostHandle(remembered.handle, client.handle))
      return this.connectRemote(remote, project.path, false);
    this.host.emit({ type: "remote.progress", payload: { stage: "loading" } });
    await this.models.attach(client);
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
    this.handles.remember(projectId(project), client.handle, project.path);
    // Credential deployment follows the commit: a failed push must never
    // fail the connection itself.
    void this.models
      .deploy(client, projectId(project))
      .catch((error) => debugLog("remote-pool: deploy credentials", error));
    this.host.view.enter(project);
    return {
      project,
      sessions,
      projects: this.host.projectGroups(),
      settings: mergedRemoteSettings(settings, this.host.settings.bundle()),
      layout: this.host.settings.layout(),
      current: undefined,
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
    if (!sameHostPath(selected.path, candidate.project.path)) return this.connectRemote(remote, selected.path, false);
    return this.commitRemote(candidate, request);
  }
}
