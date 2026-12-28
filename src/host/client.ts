import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
  chownSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { uptime } from "node:os";
import { fileURLToPath } from "node:url";
import type WebSocket from "ws";
import { debugLog } from "../core/debug-log.js";
import { pixHome } from "../core/paths.js";
import { isNewerVersion } from "../core/update-check.js";
import { PeerRejected, WebSocketPeer } from "../core/websocket-peer.js";
import type { Platform } from "../core/platform.js";
import { PIX_HOST_VERSION } from "../shared/remote-protocol.js";
import {
  LOCAL_HOST_PROTOCOL,
  type HostAddress,
  type HostConnectionState,
  type LocalMessage,
  type LocalRequest,
  type PlatformCall,
} from "../shared/host-protocol.js";
import { sessionEventDecoder } from "../shared/session-updates.js";
import type { DesktopEvent, DesktopRoute } from "../shared/types.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const runDir = () => join(pixHome(), ".pix", "run");
const addressFile = () => join(runDir(), "host.json");
class StaleHostAddress extends Error {}
class OutdatedHost extends Error {}
class StoppingHost extends Error {}
function alive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** PID existence alone cannot identify an owner after a system restart. */
function startupOwnerAlive(lock: string, pid: number) {
  if (!alive(pid)) return false;
  const original = statSync(lock);
  try {
    if (Date.now() - original.mtimeMs <= (uptime() + 2) * 1000) return true;
    // A clock correction also moves the inferred boot time. Confirm PID reuse
    // against the OS process creation time before removing a live owner's lock.
    const windows = process.platform === "win32";
    const output = execFileSync(
      windows ? "powershell.exe" : "ps",
      windows
        ? [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
          ]
        : ["-p", String(pid), "-o", "lstart="],
      {
        encoding: "utf8",
        timeout: 1500,
        windowsHide: true,
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const started = Date.parse(output.trim() + (windows ? "" : " UTC"));
    if (!Number.isFinite(started) || started <= original.mtimeMs + 1000) return true;
    const current = statSync(lock);
    return (
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      current.mtimeMs !== original.mtimeMs ||
      Number(readFileSync(join(lock, "pid"), "utf8")) !== pid
    );
  } catch {
    return true;
  }
}
function readAddress(): HostAddress | undefined {
  try {
    const value = JSON.parse(readFileSync(addressFile(), "utf8")) as HostAddress;
    if (
      !Number.isInteger(value.pid) ||
      !Number.isInteger(value.port) ||
      typeof value.token !== "string" ||
      !alive(value.pid)
    )
      return;
    return value;
  } catch {
    return;
  }
}
export function localHostEntry() {
  const dir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.PIX_HOST_ENTRY,
    join(dir, "../host/index.js"),
    join(dir, "../../dist/host/index.js"),
    join(dir, "../../server/dist/host/index.js"),
  ].filter((path): path is string => Boolean(path));
  const entry = candidates.find((path) => existsSync(path));
  if (!entry) throw new Error("PiX host build is missing. Run npm run build:cli first.");
  return entry;
}

/**
 * A refused or reset port, or one that a normal HTTP page or missing endpoint
 * answers, has been reused by another service: no host is there, so its
 * address may be replaced. A 401 is a live host refusing this caller.
 */
function unreachable(address: HostAddress, error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  const stale =
    error instanceof PeerRejected
      ? error.status === 200 || error.status === 404
      : code === "ECONNREFUSED" || code === "ECONNRESET";
  // A reset may be a host restarting; a refusal or a foreign service proves
  // nothing serves this address, so recovery must stop calling a dead host live.
  if (stale && code !== "ECONNRESET") forgetAddress(address, error);
  return stale ? new StaleHostAddress(error instanceof Error ? error.message : String(error), { cause: error }) : error;
}

/** Drops an address nothing answers, unless a host already replaced it. */
function forgetAddress(address: HostAddress, error: unknown) {
  try {
    const current = JSON.parse(readFileSync(addressFile(), "utf8")) as HostAddress;
    if (current.pid !== address.pid || current.port !== address.port || current.token !== address.token) return;
    rmSync(addressFile(), { force: true });
    debugLog("host: forgot unreachable address", error);
  } catch {}
}

/** What a client brings when it attaches to the local host. */
export interface HostAttachment {
  /** A desktop forwards its native calls to the host under this platform. */
  platform?: Platform;
  /** Stable identity of the desktop view a reconnection takes over. */
  clientId?: string;
  /** Replace inline image bytes in history with references the desktop resolves. */
  imageReferences?: boolean;
  /** Adopt this previous identity only when its desktop is disconnected. */
  legacyClientId?: string;
  signal?: AbortSignal;
}

export class HostClient {
  /** Created by the first subscriber that renders full state; a relay never needs it. */
  private decode?: (event: DesktopEvent) => DesktopEvent | undefined;
  private shutdownEvent?: DesktopEvent;
  private peer: WebSocketPeer<LocalMessage>;
  readonly address: HostAddress;
  private constructor(
    socket: WebSocket,
    address: HostAddress,
    private platform?: Platform,
  ) {
    this.address = address;
    this.peer = new WebSocketPeer(socket, {
      ids: () => randomUUID(),
      closed: () => new Error("PiX host disconnected. Reconnect to inspect the saved session before retrying a task."),
      event: (event) => {
        // Quit is terminal: a repeated request must not start another quit flow.
        if (event.type !== "host.shutdown") return event;
        if (this.shutdownEvent) return;
        this.shutdownEvent = event;
        return event;
      },
      receive: (message, peer) => {
        if (message.type === "reply") {
          if (message.error) peer.reject(message.id, new Error(message.error));
          else peer.resolve(message.id, message.result);
        } else void this.callPlatform(message, peer);
      },
    });
  }
  /** Answers a desktop capability the host asked for with its result or failure. */
  private async callPlatform(call: PlatformCall, peer: WebSocketPeer<LocalMessage>) {
    try {
      const method = this.platform?.[call.method as keyof Platform];
      if (typeof method !== "function" || !Object.hasOwn(this.platform!, call.method))
        throw new Error("Desktop capability is unavailable");
      const result = await (method as (...args: unknown[]) => unknown)(...call.args);
      peer.send({ type: "platform.reply", id: call.id, result });
    } catch (error) {
      peer.send({ type: "platform.reply", id: call.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  get connected() {
    return this.peer.connected;
  }
  get shutdownRequested() {
    return Boolean(this.shutdownEvent);
  }
  private get socket() {
    return this.peer.socket;
  }
  /** Authenticated management connection; does not attach a desktop or project. */
  static async open(address: HostAddress, platform?: Platform, signal?: AbortSignal) {
    try {
      const socket = await WebSocketPeer.open(address.port, address.token, {
        timeoutMs: 5000,
        timedOut: "PiX host connection timed out",
        signal,
      });
      return new HostClient(socket, address, platform);
    } catch (error) {
      signal?.throwIfAborted();
      throw unreachable(address, error);
    }
  }
  static async stopOutdated(address: HostAddress, signal?: AbortSignal) {
    const client = await HostClient.open(address, undefined, signal);
    const abort = () => client.socket.terminate();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      const status = await client.request<{ clients: number }>({ method: "status" }, 5000);
      signal?.throwIfAborted();
      if (status?.clients !== 1)
        throw new Error("Close other PiX windows and terminal clients before upgrading the host");
      // Once committed, let the host acknowledge graceful shutdown.
      signal?.removeEventListener("abort", abort);
      const result = await client.request<{ stopped: boolean }>({ method: "shutdown" }, 5000);
      if (result?.stopped !== true) throw new Error("PiX host did not confirm shutdown");
    } catch (error) {
      if (signal?.aborted) {
        abort();
        signal.throwIfAborted();
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      await client.close();
    }
  }
  static async connect(
    address: HostAddress,
    cwd: string | null,
    { platform, clientId, imageReferences = false, legacyClientId, signal }: HostAttachment = {},
  ) {
    const client = await HostClient.open(address, platform, signal);
    const abort = () => client.socket.terminate();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      if (client.shutdownRequested) return client;
      if (address.protocol !== LOCAL_HOST_PROTOCOL)
        throw new Error(
          `The running PiX host uses a different version of the local protocol (host: ${address.protocol}, client: ${LOCAL_HOST_PROTOCOL}). Wait for its tasks to finish, close other clients, run pix host stop, then retry.`,
        );
      if (address.version !== PIX_HOST_VERSION) {
        const ErrorType = isNewerVersion(PIX_HOST_VERSION, address.version) ? OutdatedHost : Error;
        throw new ErrorType(
          "The running PiX host has a different version. Stop it after its tasks finish, then reconnect.",
        );
      }
      if (legacyClientId && address.desktopViewMigration !== true) {
        throw new Error(
          "The running PiX host cannot migrate the previous desktop view. Finish its tasks using the previous client, then stop the host and reopen PiX.",
        );
      }
      let attached: HostIdentity;
      try {
        attached = await client.request<HostIdentity>({
          method: "attach",
          protocol: LOCAL_HOST_PROTOCOL,
          version: PIX_HOST_VERSION,
          cwd,
          platform: Boolean(platform),
          keepAwake: typeof platform?.setKeepAwake === "function",
          clientId,
          imageReferences,
          legacyClientId,
        });
      } catch (error) {
        if (client.shutdownRequested) {
          signal?.throwIfAborted();
          return client;
        }
        let stopping = false;
        try {
          if (!signal?.aborted && client.connected) stopping = (await verifiedStatus(client)).stopping === true;
        } catch {
          /* Preserve the original attach failure if status is unavailable. */
        }
        if (stopping) throw new StoppingHost(error instanceof Error ? error.message : String(error), { cause: error });
        throw error;
      }
      signal?.throwIfAborted();
      verifyIdentity(address, attached);
      return client;
    } catch (error) {
      if (signal?.aborted) abort();
      await client.close();
      signal?.throwIfAborted();
      // A shutdown frame can arrive while the failed handshake is closing.
      if (client.shutdownRequested) return client;
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  request<T = unknown>(request: Omit<LocalRequest, "id" | "type">, timeoutMs = 300_000): Promise<T> {
    if (this.shutdownRequested && request.method !== "status" && request.method !== "shutdown")
      return Promise.reject(new Error("PiX host is shutting down"));
    if (!this.connected) return Promise.reject(new Error("PiX host is disconnected"));
    return this.peer.request<T>((id) => ({ type: "request", id, ...request }), {
      ms: timeoutMs,
      message: "PiX host request timed out; execution may still be running. Inspect the session before retrying.",
    });
  }
  invoke<T = unknown>(route: DesktopRoute, input?: unknown, sessionPath?: string) {
    if (route.startsWith("pixie.") && this.address.pixieRpc !== true)
      return Promise.reject(
        new Error(
          "The running PiX host does not support Pixie. Close older PiX clients and restart the host with this build, or use a separate PIX_HOME for this instance.",
        ),
      );
    return this.request<T>({ method: "invoke", route, input, sessionPath });
  }
  /**
   * Full snapshots and streamed text by default, like MainController.onEvent.
   * `patches` delivers the host's deltas untouched to a subscriber that only
   * forwards them: the desktop window decodes in its renderer, so the main
   * process never diffs or applies a patch.
   */
  onEvent(listener: (event: DesktopEvent) => void, patches = false) {
    if (!patches) {
      this.decode ??= sessionEventDecoder(() => this.invoke("session.snapshot"));
      const decode = this.decode,
        full = listener;
      listener = (wire) => {
        const event = decode(wire);
        if (event) full(event);
      };
    }
    const unsubscribe = this.peer.onEvent(listener);
    let subscribed = true;
    const shutdown = this.shutdownEvent;
    // Quit is terminal state: a client subscribing after attach must still see
    // it. Defer delivery until the caller has initialized its unsubscribe handle.
    if (shutdown)
      queueMicrotask(() => {
        if (subscribed) listener(shutdown);
      });
    return () => {
      subscribed = false;
      unsubscribe();
    };
  }
  onDisconnect(listener: (error: Error) => void) {
    return this.peer.onDisconnect(listener);
  }
  close() {
    return this.peer.close();
  }
}

const hostId = (address: HostAddress) => createHash("sha256").update(JSON.stringify(address)).digest("hex");
type HostIdentity = Pick<HostAddress, "pid" | "protocol" | "version">;
interface HostStatus extends HostIdentity {
  clients: number;
  running: string[];
  pending?: boolean;
  stopping?: boolean;
  remoteConnections?: number;
  remoteRunning?: number;
  commands?: number;
  terminals?: number;
  terminalUnknown?: number;
  remoteUnknown?: number;
  installGuard?: boolean;
  terminalActivity?: boolean;
  remoteActivity?: boolean;
}
function verifyIdentity(address: HostAddress, identity: HostIdentity) {
  if (identity?.pid !== address.pid || identity.version !== address.version || identity.protocol !== address.protocol)
    throw new Error("The PiX host identity changed. Retry the connection before restarting it.");
}
async function verifiedStatus(client: HostClient) {
  const status = await client.request<HostStatus>({ method: "status" }, 5000);
  verifyIdentity(client.address, status);
  return status;
}
export async function inspectLocalHost() {
  const address = readAddress();
  if (!address) return;
  const client = await HostClient.open(address);
  try {
    return { id: hostId(address), status: await verifiedStatus(client) };
  } finally {
    await client.close();
  }
}
export async function localHostStatus(): Promise<HostConnectionState> {
  const state: HostConnectionState = { connected: false, version: PIX_HOST_VERSION };
  const address = readAddress();
  if (!address) return state;
  state.host = { id: hostId(address), version: address.version, verified: false };
  try {
    const inspected = await inspectLocalHost();
    if (!inspected) {
      delete state.host;
      return state;
    }
    const { id, status } = inspected;
    state.host = {
      id,
      version: status.version,
      verified: true,
      clients: Math.max(0, status.clients - 1),
      running: status.running.length,
      pending: status.pending,
      stopping: status.stopping,
      remoteConnections: status.remoteConnections,
      remoteRunning: status.remoteRunning,
      remoteUnknown: status.remoteUnknown,
      commands: status.commands,
      terminals: status.terminals,
      terminalUnknown: status.terminalUnknown,
    };
  } catch (error) {
    if (!readAddress()) delete state.host;
    else state.error = error instanceof Error ? error.message : String(error);
  }
  return state;
}

/** Force is only used after an explicit user choice, against the inspected host. */
export async function stopLocalHost(expectedId: string, force = false, quitClients = false, install = false) {
  const address = readAddress();
  if (!address) return;
  if (hostId(address) !== expectedId)
    throw new Error("The PiX host changed. Review its current status before restarting it.");
  let client: HostClient | undefined;
  try {
    client = await HostClient.open(address);
    const status = await verifiedStatus(client);
    if (install && !force && status.terminals && !status.terminalActivity)
      throw new Error(
        "This older PiX host cannot verify commands in interactive terminals. Close its terminals, then retry installation.",
      );
    if (install && !force && status.remoteConnections && !status.remoteActivity)
      throw new Error(
        "This older PiX host cannot verify commands in remote workspaces. Disconnect its remote workspaces, then retry installation.",
      );
    if (
      install &&
      !force &&
      !status.installGuard &&
      (status.clients !== 1 || status.remoteConnections || status.terminals)
    )
      throw new Error(
        "This older PiX host cannot close idle connections during installation. Quit PiX completely, then retry installation.",
      );
    if (!force && !install && status.clients !== 1)
      throw new Error("Close other PiX windows and terminal clients before restarting the host");
    try {
      const result = await client.request<{ stopped: boolean }>(
        { method: "shutdown", force, quitClients, install },
        5000,
      );
      if (result?.stopped !== true) throw new Error("PiX host did not confirm shutdown");
    } catch (error) {
      if (!force) throw error;
      // Older hosts do not understand force. Their SIGTERM handler still
      // cancels work and saves sessions before releasing the profile.
      const current = readAddress();
      if (!current) return;
      if (hostId(current) !== expectedId) throw error;
      if (alive(address.pid)) process.kill(address.pid, "SIGTERM");
    }
    const deadline = Date.now() + 10_000;
    while (true) {
      const current = readAddress();
      if (!current || hostId(current) !== expectedId) break;
      if (Date.now() >= deadline) {
        if (!force) throw new Error("PiX host is still shutting down. Retry in a moment.");
        process.kill(address.pid, "SIGKILL");
        // Never remove an address published by a replacement host.
        const remaining = readAddress();
        if (!remaining || hostId(remaining) === expectedId) rmSync(addressFile(), { force: true });
        return;
      }
      await delay(50);
    }
  } catch (error) {
    // A concurrent graceful shutdown can finish while this connection opens
    // or waits for status. Its released profile is already safe to replace.
    if (readAddress()) throw error;
  } finally {
    await client?.close();
  }
}

/** Keep the startup lock until the replacement is ready, so older clients cannot respawn their host. */
export function restartLocalHost(id: string, force = false, signal?: AbortSignal) {
  return connectLocalHost(null, { restart: { id, force }, signal });
}

/** Keep every starter out while an installer replaces the executable. */
export function withStoppedLocalHost<T>(
  id: string | undefined,
  force: boolean,
  install: () => Promise<T>,
  quitClients = false,
  installer = false,
) {
  return withStartupLock(Date.now() + 35_000, async () => {
    if (id) await stopLocalHost(id, force, quitClients, installer);
    if (readAddress()) throw new Error("The PiX host changed. Review its current status before installing.");
    if (installer) writeFileSync(join(runDir(), "starting", "installer"), randomUUID(), { mode: 0o600 });
    return install();
  });
}

export interface InstallReservation {
  home: string;
  ownerPid: number;
  token: string;
}

/** This marker is published only after a verified host has stopped. */
export function localHostInstallInProgress() {
  const lock = join(runDir(), "starting");
  try {
    const pid = Number(readFileSync(join(lock, "pid"), "utf8"));
    const token = readFileSync(join(lock, "installer"), "utf8");
    return /^[\da-f-]{36}$/i.test(token) && startupOwnerAlive(lock, pid) && !readAddress();
  } catch {
    return false;
  }
}

/** The native installer owns the lock after this helper exits, freeing its executable for replacement. */
export async function reserveLocalHostForInstall(
  id: string | undefined,
  force: boolean,
  ownerPid: number,
): Promise<InstallReservation> {
  if (!Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid === process.pid || !alive(ownerPid))
    throw new Error("The installer is no longer running");
  const token = randomUUID();
  if (process.getuid?.() === 0) {
    const { uid, gid } = statSync(pixHome());
    for (const path of [join(pixHome(), ".pix"), runDir()]) {
      if (!existsSync(path)) {
        mkdirSync(path, { mode: 0o700 });
        chownSync(path, uid, gid);
      }
    }
  }
  return withStartupLock(
    Date.now() + 35_000,
    async () => {
      if (id) await stopLocalHost(id, force, true, true);
      if (readAddress()) throw new Error("The PiX host changed. Check again before installing.");
      return { home: pixHome(), ownerPid, token };
    },
    { ownerPid, token },
  );
}

export function releaseInstallReservation(reservation: InstallReservation) {
  const lock = join(reservation.home, ".pix", "run", "starting");
  try {
    if (
      readFileSync(join(lock, "pid"), "utf8") === String(reservation.ownerPid) &&
      readFileSync(join(lock, "installer"), "utf8") === reservation.token
    )
      rmSync(lock, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Attempt every profile before reporting failures; callers retain the receipt on failure. */
export function releaseInstallReservations(reservations: InstallReservation[], release = releaseInstallReservation) {
  const errors: Error[] = [];
  for (const reservation of reservations) {
    try {
      release(reservation);
    } catch (error) {
      errors.push(new Error(`${reservation.home}: ${String(error)}`, { cause: error }));
    }
  }
  if (errors.length)
    throw new AggregateError(
      errors,
      `Could not release PiX installation locks:\n${errors.map((error) => error.message).join("\n")}`,
    );
}

async function withStartupLock<T>(
  deadline: number,
  action: () => Promise<T>,
  transfer?: { ownerPid: number; token: string },
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  mkdirSync(runDir(), { recursive: true, mode: 0o700 });
  const lock = join(runDir(), "starting");
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      mkdirSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const pid = Number(readFileSync(join(lock, "pid"), "utf8"));
        if (!Number.isInteger(pid) || pid <= 0) throw new Error("PiX startup owner is not yet published");
        if (!startupOwnerAlive(lock, pid)) rmSync(lock, { recursive: true, force: true });
      } catch {
        try {
          if (Date.now() - statSync(lock).mtimeMs > 35_000) rmSync(lock, { recursive: true, force: true });
        } catch {}
      }
      await delay(50);
      continue;
    }
    let transferred = false;
    try {
      writeFileSync(join(lock, "pid"), String(process.pid));
      signal?.throwIfAborted();
      const result = await action();
      if (transfer) {
        if (!alive(transfer.ownerPid)) throw new Error("The installer is no longer running");
        writeFileSync(join(lock, "installer"), transfer.token, { mode: 0o600 });
        writeFileSync(join(lock, "pid"), String(transfer.ownerPid));
        if (process.getuid?.() === 0) {
          const { uid, gid } = statSync(runDir());
          for (const path of [lock, join(lock, "pid"), join(lock, "installer")]) chownSync(path, uid, gid);
        }
        transferred = true;
      }
      return result;
    } finally {
      if (!transferred) rmSync(lock, { recursive: true, force: true });
    }
  }
  throw new Error("Timed out waiting for another PiX host starter");
}

/** All entry points discover the same per-profile host; startup is serialized. */
export async function connectLocalHost(
  cwd: string | null,
  options: HostAttachment & {
    /** Start a host when none serves this profile; otherwise only attach to a running one. */
    start?: boolean;
    /** Stop this host first, and keep the startup lock until its replacement is ready. */
    restart?: { id: string; force: boolean };
  } = {},
): Promise<HostClient> {
  const { platform, clientId, imageReferences = false, legacyClientId, signal, start = true } = options;
  let restart = options.restart;
  signal?.throwIfAborted();
  let staleAddress: string | undefined;
  const deadline = Date.now() + 35_000;
  const waitForShutdown = async (address: HostAddress, cancellable: boolean) => {
    while (JSON.stringify(readAddress()) === JSON.stringify(address)) {
      if (cancellable) signal?.throwIfAborted();
      if (Date.now() >= deadline)
        throw new Error("Timed out waiting for the previous PiX host to finish shutting down");
      await delay(50);
    }
  };
  const connect = async (upgrade = false, cancellable = true): Promise<HostClient | undefined> => {
    if (cancellable) signal?.throwIfAborted();
    const address = readAddress();
    if (!address || JSON.stringify(address) === staleAddress) return;
    for (let attempt = 0; ; attempt++) {
      if (cancellable) signal?.throwIfAborted();
      try {
        const connected = await HostClient.connect(address, cwd, {
          platform,
          clientId,
          imageReferences,
          legacyClientId,
          signal: cancellable ? signal : undefined,
        });
        if (cancellable && signal?.aborted) {
          await connected.close();
          signal.throwIfAborted();
        }
        return connected;
      } catch (error) {
        if (cancellable) signal?.throwIfAborted();
        if (error instanceof StoppingHost && start) {
          await waitForShutdown(address, cancellable);
          return connect(upgrade, cancellable);
        }
        if (error instanceof OutdatedHost && start) {
          if (!upgrade) return;
          // Only the startup lock holder may stop an older host. The host's
          // shutdown guard preserves pending tasks and remote connections.
          try {
            await HostClient.stopOutdated(address, cancellable ? signal : undefined);
          } catch (cause) {
            if (cancellable) signal?.throwIfAborted();
            throw new Error(`${error.message} ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
          }
          await waitForShutdown(address, cancellable);
          return connect(false, cancellable);
        }
        if (!(error instanceof StaleHostAddress)) throw error;
        // Retry a transient handshake reset before replacing the host address.
        if (attempt === 0 && (error.cause as NodeJS.ErrnoException | undefined)?.code === "ECONNRESET") {
          await delay(50);
          continue;
        }
        staleAddress = JSON.stringify(address);
        return;
      }
    }
  };
  let client = restart ? undefined : await connect();
  if (client) return client;
  if (!start) throw new Error("PiX host is not running");
  return withStartupLock(
    deadline,
    async () => {
      if (restart) {
        await stopLocalHost(restart.id, restart.force);
        restart = undefined;
      }
      // Another starter may have published its address just before our mkdir.
      client = await connect(true);
      if (client) return client;
      signal?.throwIfAborted();
      const log = openSync(join(runDir(), "host.log"), "a", 0o600);
      const child = spawn(process.execPath, [localHostEntry()], {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", log, log],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      });
      closeSync(log);
      let spawnError: Error | undefined;
      child.once("error", (error) => {
        spawnError = error;
      });
      child.unref();
      while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        // Once spawned, retain the lock until the child is discoverable, even
        // if this caller quits; another starter must not race its initialization.
        client = await connect(false, false);
        if (client) {
          if (signal?.aborted) {
            await client.close();
            signal.throwIfAborted();
          }
          return client;
        }
        if (child.exitCode !== null) throw new Error(`PiX host failed to start. See ${join(runDir(), "host.log")}`);
        await delay(50);
      }
      child.kill();
      throw new Error(`PiX host startup timed out. See ${join(runDir(), "host.log")}`);
    },
    undefined,
    signal,
  );
}
