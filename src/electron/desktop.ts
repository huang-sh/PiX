import { validateRouteInput } from "../shared/contracts.js";
import { pixAgentDir } from "../core/paths.js";
import { readAppSettings } from "../core/settings.js";
import { createHash, randomUUID } from "node:crypto";
import type { Platform } from "../core/platform.js";
import type { DesktopEvent, DesktopRoute, ProjectInfo, SessionSnapshot } from "../shared/types.js";
import type { SessionUpdate } from "../shared/session-updates.js";
import { PendingRequests } from "../core/pending-requests.js";
import { connectLocalHost, localHostStatus, restartLocalHost, type HostClient } from "../host/client.js";
import { debugLog, logFile } from "../core/debug-log.js";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canvasCommand, type CanvasCommand, type CanvasScope } from "../shared/pixie-tools.js";

/** Packaged clients keep their existing identity; dev worktrees own separate views. */
export function desktopClientId(userData: string, appPath: string, isPackaged: boolean) {
  const identity = isPackaged ? userData : JSON.stringify([userData, appPath]);
  return `desktop-${createHash("sha256").update(identity).digest("hex")}`;
}

/** Electron retains OS integration while the independent host owns execution. */
export class DesktopHostController {
  private projectPath: string | null;
  private listeners = new Set<(event: DesktopEvent) => void>();
  private sessionPath?: string;
  private disposed = false;
  private reconnecting?: Promise<void>;
  private restarting?: Promise<void>;
  private connectionAbort = new AbortController();
  private connectionError?: string;
  private quitting = false;
  private canvasReplies = new PendingRequests(() => randomUUID());
  hostShutdownRequested = false;
  private constructor(
    private client: HostClient | undefined,
    path: string | null,
    private platform: Platform,
    private readonly clientId: string,
    private legacyClientId?: string,
  ) {
    this.projectPath = path ? resolve(path) : null;
    this.platform = { ...platform, canvas: (command, scope) => this.requestCanvas(command, scope) };
    if (client) this.bind(client);
  }
  /** Create the window independently; a blocked host is recovered inside it. */
  static create(path: string | null, platform: Platform, clientId: string = randomUUID(), legacyClientId?: string) {
    return new DesktopHostController(undefined, path, platform, clientId, legacyClientId);
  }
  static async connect(
    path: string | null,
    platform: Platform,
    clientId: string = randomUUID(),
    legacyClientId?: string,
  ) {
    const desktop = new DesktopHostController(undefined, path, platform, clientId);
    desktop.client = await connectLocalHost(path, {
      platform: desktop.platform,
      clientId,
      imageReferences: true,
      legacyClientId,
    });
    desktop.bind(desktop.client);
    return desktop;
  }
  private rememberProject(project: ProjectInfo | null | undefined) {
    this.projectPath = project?.path && !project.remote ? resolve(project.path) : null;
  }
  private bind(client: HostClient) {
    // The host's deltas reach the window untouched and its renderer applies
    // them: no full diff and no patch application in the main process.
    client.onEvent((event) => {
      if (event.type === "host.shutdown") {
        this.prepareForInstallQuit();
        void Promise.resolve(this.platform.quit()).catch((error) => debugLog("desktop: host requested quit", error));
        return;
      }
      const update = event.type === "sessions" ? (event.payload as SessionUpdate) : undefined;
      const path = update?.current?.session.path ?? update?.patch?.session.path;
      if (path) this.sessionPath = path;
      this.emit(event);
    }, true);
    client.onDisconnect((error) => {
      if (this.client === client) this.cancelCanvasRequests();
      if (this.disposed || this.quitting || this.client !== client) return;
      void this.releaseKeepAwake();
      const recovery = this.reconnect();
      this.emit({ type: "host.connection", payload: { connected: false, reconnecting: true } });
      void recovery.catch((failure) => {
        if (this.disposed || this.quitting || this.hostShutdownRequested) return;
        this.emit({ type: "notice", payload: { level: "error", message: String(failure) } });
        this.emit({ type: "host.connection", payload: { connected: false } });
      });
    });
  }
  private requestCanvas(input: CanvasCommand, scope?: CanvasScope): Promise<unknown> {
    if (this.disposed || this.quitting) return Promise.reject(new Error("The canvas window is closing"));
    const command = canvasCommand(input);
    return this.canvasReplies.request((id) => this.emit({ type: "canvas.request", payload: { id, command, scope } }), {
      ms: 300_000,
      message: "Canvas request timed out; inspect before retrying an operation",
    });
  }
  private cancelCanvasRequests() {
    this.canvasReplies.fail(new Error("The canvas window disconnected; inspect before retrying an operation"));
  }
  private reconnect() {
    if (this.reconnecting) return this.reconnecting;
    if (this.disposed || this.quitting || this.hostShutdownRequested) return Promise.resolve();
    const abort = this.connectionAbort;
    return (this.reconnecting = (async () => {
      // Restore subscriptions and snapshots; never replay an execution command.
      const restore = Boolean(this.client);
      const client = await connectLocalHost(this.projectPath, {
        platform: this.platform,
        clientId: this.clientId,
        imageReferences: true,
        legacyClientId: this.legacyClientId,
        signal: abort.signal,
      });
      if (this.disposed || this.quitting) {
        await client.close();
        return;
      }
      this.client = client;
      this.legacyClientId = undefined;
      this.connectionError = undefined;
      this.bind(client);
      if (client.shutdownRequested) return;
      if (!restore) {
        this.emit({ type: "host.connection", payload: { connected: true } });
        return;
      }
      const path = this.sessionPath;
      const restored = await client.invoke<any>("app.bootstrap");
      abort.signal.throwIfAborted();
      this.rememberProject(restored.project);
      if (restored.current || path) {
        const current = restored.current ?? (await client.invoke<SessionSnapshot>("session.open", { path }));
        abort.signal.throwIfAborted();
        this.sessionPath = current.session.path;
        this.emit({ type: "sessions", payload: { current, resync: true } });
        await client.invoke("session.snapshot");
        abort.signal.throwIfAborted();
      }
      this.emit({ type: "host.connection", payload: { connected: true } });
    })()
      .catch((error) => {
        if (!abort.signal.aborted) this.connectionError = error instanceof Error ? error.message : String(error);
        throw error;
      })
      .finally(() => {
        this.reconnecting = undefined;
      }));
  }
  /** Warm the host's shared Pixie and model catalog without delaying the window. */
  prewarmPixie(): void {
    void this.invoke("pixie.ensure", { prewarm: true }).catch((error) => debugLog("prewarm: pixie", error));
    void this.invoke("agent.control", { action: "getModels" }).catch((error) => debugLog("prewarm: models", error));
  }
  async invoke(route: DesktopRoute, input?: unknown) {
    if (route === "canvas.respond") {
      const value = validateRouteInput(route, input);
      const settled =
        value.error !== undefined
          ? this.canvasReplies.reject(value.id, new Error(value.error))
          : this.canvasReplies.resolve(value.id, value.result);
      if (!settled) throw new Error("Canvas request expired");
      return { ok: true };
    }
    // These client routes use local OS integration and can answer while the host is down.
    if (route === "app.quit") {
      await this.platform.quit();
      return { ok: true };
    }
    if (route === "app.openConfigDirectory") {
      const directory = dirname(pixAgentDir());
      mkdirSync(directory, { recursive: true });
      await this.platform.openPath(directory);
      return { ok: true };
    }
    if (route === "app.revealLogs") {
      const file = logFile();
      mkdirSync(dirname(file), { recursive: true });
      // Revealing the file itself points a bug report at what to send; before
      // the first failure there is only the empty folder to show.
      await this.platform.showItemInFolder(existsSync(file) ? file : dirname(file));
      return { ok: true };
    }
    if (route === "app.hostStatus") {
      const state = await localHostStatus();
      return {
        ...state,
        connected: Boolean(this.client?.connected),
        language: readAppSettings().language,
        error: this.connectionError ?? state.error,
      };
    }
    if (this.disposed || this.quitting) throw new Error("PiX is quitting");
    if (route === "app.hostRestart") {
      const { id, force } = validateRouteInput(route, input);
      await (this.restarting ??= restartLocalHost(id, force, this.connectionAbort.signal)
        .then((replacement) => replacement.close())
        .finally(() => {
          this.restarting = undefined;
        }));
      return { stopped: true };
    }
    if (!this.client?.connected) await this.reconnect();
    if (this.disposed || this.quitting) throw new Error("PiX is quitting");
    const result = await this.client!.invoke<any>(route, input);
    if (result && "project" in Object(result)) {
      this.rememberProject(result.project);
      this.sessionPath = result.current?.session.path;
    } else if (result?.session?.path) this.sessionPath = result.session.path;
    return result;
  }
  /** Host events as the host encoded them; every window decodes its own deltas. */
  onEvent(listener: (event: DesktopEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: DesktopEvent) {
    for (const listener of this.listeners) listener(event);
  }
  private async releaseKeepAwake() {
    try {
      await this.platform.setKeepAwake?.(false);
    } catch (error) {
      debugLog("desktop: release keep awake", error);
    }
  }
  async detach() {
    this.cancelCanvasRequests();
    this.disposed = true;
    this.connectionAbort.abort(new Error("PiX is quitting"));
    await Promise.all([this.client?.close(), this.releaseKeepAwake()]);
  }
  prepareForInstallQuit() {
    if (this.hostShutdownRequested) return;
    this.hostShutdownRequested = true;
    this.cancelCanvasRequests();
    this.quitting = true;
    this.connectionAbort.abort(new Error("PiX is quitting"));
    this.emit({ type: "host.shutdown", payload: {} });
    void this.client?.close();
  }
  async disconnectForQuit() {
    this.cancelCanvasRequests();
    this.quitting = true;
    this.connectionAbort.abort(new Error("PiX is quitting"));
    // A spawned host must publish its address before Quit inspects it again.
    await Promise.all([
      this.client?.close(),
      this.releaseKeepAwake(),
      this.reconnecting?.catch(() => {}),
      this.restarting?.catch(() => {}),
    ]);
  }
  async resumeAfterCancelledQuit() {
    if (this.disposed || this.hostShutdownRequested) return;
    await Promise.all([this.reconnecting?.catch(() => {}), this.restarting?.catch(() => {})]);
    if (this.disposed || this.hostShutdownRequested) return;
    this.connectionAbort = new AbortController();
    this.quitting = false;
    try {
      await this.reconnect();
    } catch (error) {
      if (this.disposed || this.quitting || this.hostShutdownRequested) return;
      this.emit({ type: "host.connection", payload: { connected: false } });
      throw error;
    }
  }
  dispose() {
    this.cancelCanvasRequests();
    this.disposed = true;
    this.connectionAbort.abort(new Error("PiX is quitting"));
    this.client?.close();
    void this.releaseKeepAwake();
    this.listeners.clear();
  }
}
