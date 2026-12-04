import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { debugLog } from "../debug-log.js";
import { HostModelRelay, type ModelBroker } from "./host-model-relay.js";
import {
  HostStarted,
  RemoteHostIncompatible,
  RemoteHostUnreachable,
  acceptsConnections,
  availableLocalPort,
  launcherScript,
  openSocket,
  waitForReady,
} from "./host-launcher.js";
import { remoteRequestTimeout } from "./remote-request-timeout.js";
import { WebSocketPeer } from "../websocket-peer.js";
import {
  PIX_REMOTE_PROTOCOL,
  type HostHandle,
  type HostHello,
  type HostMessage,
  type ProjectRoute,
  type HostActivity,
} from "../../shared/remote-protocol.js";
import type { HostEvent } from "../../shared/host-protocol.js";
import type { DesktopEvent, WslDistribution } from "../../shared/types.js";
import { PromptAdmissionRejected } from "../../shared/request-status.js";
import { sessionEventDecoder } from "../../shared/session-updates.js";
import {
  SSH_UNATTENDED_OPTIONS,
  ensureSshHostInstalled,
  ensureWslHostInstalled,
  quoteShellArgument,
  runSshCommand,
  sshProjectPath,
  validateSshHost,
  type RemoteConnectOptions,
} from "./ssh-host-installer.js";

export interface WslHostOptions extends RemoteConnectOptions {
  distro?: string;
  cwd: string;
  executable: string;
  connectTimeoutMs?: number;
}

/** The options of every ssh that carries a connection: the launcher's session and a reattach tunnel. */
const SSH_TRANSPORT_OPTIONS = [
  ...SSH_UNATTENDED_OPTIONS,
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=2",
  "-o",
  "ExitOnForwardFailure=yes",
] as const;

/** The desktop's link to one remote execution host: requests, events, liveness and teardown. */
export class RemoteHostClient {
  private readonly peer: WebSocketPeer<HostMessage>;
  private decodeSessionEvent = sessionEventDecoder(() => this.request("session.snapshot"));
  private readonly models: HostModelRelay;
  private intentionalDisconnect = false;
  private shutdownConfirmed = false;
  private shutdownPending?: Promise<boolean>;
  private stopping?: Promise<void>;
  private stderrTail = "";
  private readonly heartbeat: ReturnType<typeof setInterval>;

  private constructor(
    readonly child: ChildProcessWithoutNullStreams | undefined,
    readonly socket: WebSocket,
    readonly hello: HostHello,
    readonly handle: HostHandle,
    /** An SSH child carries the tunnel: its exit ends the link. */
    childIsTransport = false,
    /** True when this client attached to a host an earlier link started. */
    readonly reattached = false,
  ) {
    this.peer = new WebSocketPeer(socket, {
      closed: () => new Error("Remote host disconnected"),
      event: (event) => this.decodeSessionEvent(event),
      receive: (frame, peer) => this.receive(frame, peer),
    });
    this.models = new HostModelRelay(socket, this.peer);
    // First subscriber: the transport and its child are released before anybody else learns of the loss.
    this.peer.onDisconnect(() => this.release());
    socket.on("error", (error) => this.peer.disconnect(error));
    if (child) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-4_096);
      });
      if (childIsTransport) {
        child.on("exit", (code) =>
          this.peer.disconnect(new Error(`SSH transport exited with code ${code ?? "unknown"}`)),
        );
      } else {
        // The launcher wrapper exits once the detached host is running; its
        // death says nothing about the host. The socket and heartbeat own
        // liveness from here on.
        child.once("close", (code, signal) => {
          debugLog(
            "remote-host-client: launcher closed",
            `requested=${this.intentionalDisconnect} code=${code ?? "none"} signal=${signal ?? "none"}`,
          );
          if (this.stderrTail.trim()) debugLog("remote-host-client: stderr tail", this.stderrTail.trim().slice(-1_024));
        });
      }
      child.on("error", (error) => this.peer.disconnect(error));
    }
    // Two missed pongs (~30s) match the SSH tunnel's ServerAliveCountMax=2:
    // the host legitimately blocks its event loop on synchronous session
    // creation (fsync), which is not a dead transport.
    let missedPongs = 0;
    socket.on("pong", () => {
      missedPongs = 0;
    });
    this.heartbeat = setInterval(() => {
      if (missedPongs >= 2 || socket.readyState !== WebSocket.OPEN) {
        this.peer.disconnect(new Error("Remote host heartbeat timed out"));
        return;
      }
      missedPongs++;
      socket.ping(undefined, undefined, (error) => {
        if (error) this.peer.disconnect(error);
      });
    }, 15_000);
    this.heartbeat.unref();
  }

  private static runWsl(args: string[], timeoutMs = 15_000, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return new Promise<Buffer>((accept, reject) => {
      const child = spawn("wsl.exe", args, { windowsHide: true, signal });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("Timed out querying WSL"));
      }, timeoutMs);
      child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
      child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) accept(Buffer.concat(stdout));
        else
          reject(
            new Error(
              Buffer.concat(stderr).toString("utf8").replaceAll("\0", "").trim() ||
                `WSL exited with code ${code ?? "unknown"}`,
            ),
          );
      });
    });
  }

  private static text(buffer: Buffer) {
    return buffer.includes(0) ? buffer.toString("utf16le").replaceAll("\0", "").trim() : buffer.toString("utf8").trim();
  }

  static async names(): Promise<string[]> {
    if (process.platform !== "win32") return [];
    const output = this.text(await this.runWsl(["--list", "--quiet"]));
    return output
      .split(/\r?\n/)
      .map((name) => name.trim())
      .filter(Boolean);
  }

  static async home(name: string, signal?: AbortSignal): Promise<string> {
    return this.text(await this.runWsl(["-d", name, "--exec", "sh", "-lc", 'printf %s "$HOME"'], 15_000, signal));
  }

  static async distributions(): Promise<WslDistribution[]> {
    const names = await this.names();
    return Promise.all(names.map(async (name) => ({ name, home: await this.home(name) })));
  }

  static async installed(options: Omit<WslHostOptions, "executable">) {
    options.onProgress?.("checking");
    const distro = options.distro;
    if (!distro) throw new Error("Select a WSL distribution");
    await ensureWslHostInstalled(distro, false, options);
    const home = await this.home(distro, options.signal);
    return this.connectWsl({
      ...options,
      distro,
      cwd: options.cwd || home,
      executable: `${home}/.pix/server/current/bin/pix-agent-host`,
    });
  }

  static async connectWsl(options: WslHostOptions) {
    options.signal?.throwIfAborted();
    options.onProgress?.("starting");
    const distro = options.distro ?? "";
    const base = options.executable.replace(/\/server\/current\/bin\/pix-agent-host$/u, "");
    const port = randomInt(30_000, 60_000);
    const script = launcherScript({
      exe: quoteShellArgument(options.executable),
      cwd: quoteShellArgument(options.cwd),
      port,
      base: quoteShellArgument(base),
      deployCredentials: options.deployCredentials,
    });
    const child = spawn("wsl.exe", [...(options.distro ? ["-d", options.distro] : []), "--exec", "sh", "-c", script], {
      windowsHide: true,
    });
    const timeout = options.connectTimeoutMs ?? 30_000;
    let handle: HostHandle | undefined;
    try {
      const ready = await waitForReady(child, timeout, options.signal);
      if (ready.port !== port) throw new Error("WSL host listened on an unexpected port");
      handle = { kind: "wsl", target: distro, port: ready.port, token: ready.token, pid: ready.pid };
      if (ready.protocol !== PIX_REMOTE_PROTOCOL)
        throw new HostStarted(new RemoteHostIncompatible(ready.protocol).message, handle);
      options.onProgress?.("handshake");
      try {
        const { socket, hello } = await openSocket(ready, timeout, options.signal);
        return new RemoteHostClient(child, socket, hello, handle);
      } catch (error) {
        // The host is up and listening; only the link to it died.
        throw new HostStarted(error instanceof Error ? error.message : String(error), handle);
      }
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  static async connectSsh(hostInput: string, cwd: string, options: RemoteConnectOptions = {}) {
    const host = validateSshHost(hostInput);
    await ensureSshHostInstalled(host, false, options);
    const remoteCwd = sshProjectPath(cwd);
    const timeout = 30_000;
    const localPort = await availableLocalPort();
    const start = async () => {
      options.signal?.throwIfAborted();
      options.onProgress?.("starting");
      const remotePort = randomInt(30_000, 60_000);
      const script = launcherScript({
        exe: '"$HOME/.pix/server/current/bin/pix-agent-host"',
        cwd: remoteCwd,
        port: remotePort,
        base: '"$HOME/.pix"',
        deployCredentials: options.deployCredentials,
        keepAlive: true,
      });
      const child = spawn(
        "ssh",
        [
          "-T",
          ...SSH_TRANSPORT_OPTIONS,
          "-L",
          `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
          host,
          `sh -c ${quoteShellArgument(script)}`,
        ],
        { windowsHide: true },
      );
      try {
        return {
          child,
          remotePort,
          ready: await waitForReady(child, timeout, options.signal),
        };
      } catch (error) {
        child.kill();
        throw error;
      }
    };
    let started: Awaited<ReturnType<typeof start>>;
    try {
      started = await start();
    } catch (error) {
      options.signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      if (
        !/(?:pix-agent-host[^\r\n]*(?:not found|no such file)|(?:not found|no such file)[^\r\n]*pix-agent-host|cannot find module)/iu.test(
          message,
        )
      )
        throw error;
      await ensureSshHostInstalled(host, true, options);
      started = await start();
    }
    const { child, ready } = started;
    const handle: HostHandle = { kind: "ssh", target: host, port: ready.port, token: ready.token, pid: ready.pid };
    try {
      if (ready.port !== started.remotePort) throw new Error("SSH host listened on an unexpected port");
      if (ready.protocol !== PIX_REMOTE_PROTOCOL)
        throw new HostStarted(new RemoteHostIncompatible(ready.protocol).message, handle);
      options.onProgress?.("handshake");
      try {
        const { socket, hello } = await openSocket({ ...ready, port: localPort }, timeout, options.signal);
        return new RemoteHostClient(child, socket, hello, handle, true);
      } catch (error) {
        // The host is up and listening; only the tunnel to it died.
        throw new HostStarted(error instanceof Error ? error.message : String(error), handle);
      }
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  /** Attaches to a lingering host from an earlier session; its work survives. */
  static async reattach(handle: HostHandle, options: RemoteConnectOptions & { connectTimeoutMs?: number } = {}) {
    options.onProgress?.("handshake");
    const timeout = options.connectTimeoutMs ?? 15_000;
    if (handle.kind === "wsl") {
      const { socket, hello } = await openSocket(handle, timeout, options.signal);
      return new RemoteHostClient(undefined, socket, hello, handle, false, true);
    }
    const localPort = await availableLocalPort();
    const child = spawn(
      "ssh",
      ["-N", "-T", ...SSH_TRANSPORT_OPTIONS, "-L", `127.0.0.1:${localPort}:127.0.0.1:${handle.port}`, handle.target],
      { windowsHide: true },
    );
    let transportError: Error | undefined;
    const onError = (error: Error) => {
      transportError = error;
    };
    child.on("error", onError);
    const gone = () => Boolean(transportError) || child.exitCode != null || child.signalCode != null;
    try {
      // A fresh tunnel listens only once ssh has authenticated. Through a
      // proxy that outlasts the dial's patience for refused connections, so
      // the listener is awaited instead of raced.
      const deadline = Date.now() + timeout;
      while (!(await acceptsConnections(localPort))) {
        if (gone()) throw new Error(`SSH transport exited with code ${child.exitCode ?? "unknown"}`);
        if (Date.now() >= deadline) throw new Error(`SSH tunnel to ${handle.target} did not open within ${timeout} ms`);
        await delay(200, undefined, { signal: options.signal });
      }
      const { socket, hello } = await openSocket(
        { ...handle, port: localPort },
        Math.max(deadline - Date.now(), 1_000),
        options.signal,
      );
      return new RemoteHostClient(child, socket, hello, handle, true, true);
    } catch (error) {
      if (error instanceof RemoteHostIncompatible || options.signal?.aborted) {
        child.kill();
        throw error;
      }
      // The tunnel dying means the server is unreachable: the host there may
      // still be running work, so callers must not treat it as stale. ssh's
      // own ConnectTimeout can expire just after ours, so give it a moment
      // to report the exit itself — and our kill below must not count.
      let dead = gone();
      if (!dead && !options.signal?.aborted) {
        await delay(1_500, undefined, { signal: options.signal }).catch(() => {});
        dead = gone();
      }
      child.kill();
      if (dead && !options.signal?.aborted)
        throw new RemoteHostUnreachable(
          transportError?.message ?? (error instanceof Error ? error.message : String(error)),
        );
      throw error;
    } finally {
      child.off("error", onError);
    }
  }

  /** Only an explicit ESRCH on the owning machine proves the old process is gone. */
  static async hostExited(handle: HostHandle, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const { pid, kind, target } = handle;
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
    const marker = `PIX_AGENT_HOST_EXITED ${pid}`;
    const script = [
      'runtime="$HOME/.pix/server/current/node/bin/node"',
      'if [ ! -x "$runtime" ]; then runtime=node; fi',
      `exec "$runtime" -e 'try { process.kill(${pid}, 0); } catch (error) { if (error.code !== "ESRCH") throw error; console.log("${marker}"); }'`,
    ].join("\n");
    try {
      const output =
        kind === "wsl"
          ? this.text(await this.runWsl(["-d", target, "--exec", "sh", "-c", script], 15_000, signal))
          : await runSshCommand(target, script, 20_000, signal);
      signal?.throwIfAborted();
      return output.split(/\r?\n/u).at(-1) === marker;
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }

  private receive(frame: Exclude<HostMessage, HostEvent>, peer: WebSocketPeer<HostMessage>) {
    if (frame.type === "model.request") this.models.serve(frame);
    else if (frame.type === "model.cancel") this.models.cancel(frame.id);
    else if (frame.type === "response") {
      if (frame.ok) peer.resolve(frame.id, frame.result);
      else
        peer.reject(
          frame.id,
          frame.error.code === PromptAdmissionRejected.code
            ? new PromptAdmissionRejected(frame.error.message)
            : new Error(frame.error.message),
        );
    }
  }

  request<T = unknown>(route: ProjectRoute, input?: unknown, timeoutMs?: number, sessionPath?: string): Promise<T> {
    if (!this.connected) return Promise.reject(new Error("Remote host is not connected"));
    timeoutMs ??= remoteRequestTimeout(route, input);
    return this.peer.request<T>(
      (id) => ({ type: "request", id, route, input, ...(sessionPath ? { sessionPath } : {}) }),
      timeoutMs
        ? {
            ms: timeoutMs,
            message: `Remote request timed out (${route}). The operation may still be running; check its state before retrying.`,
          }
        : undefined,
    );
  }

  get connected() {
    return this.peer.connected;
  }

  async activity(): Promise<HostActivity | undefined> {
    if (!this.hello.workActivity) return;
    const activity = await this.request<HostActivity>("host.activity", undefined, 2000);
    if (
      !activity ||
      typeof activity.pending !== "boolean" ||
      ![activity.running, activity.commands, activity.terminals, activity.terminalUnknown].every(
        (value) => Number.isSafeInteger(value) && value >= 0,
      )
    )
      throw new Error("Remote host returned invalid work activity");
    return activity;
  }

  /** False leaves a busy or unsupported host connected for a later retry. */
  async shutdownIfIdle(): Promise<boolean> {
    if (this.shutdownConfirmed) return true;
    if (this.shutdownPending) return this.shutdownPending;
    if (!this.hello.shutdownAck || !this.connected) return false;
    // Cancellation and pool cleanup can overlap. Keep the link alive until
    // their shared shutdown decision has been acknowledged.
    this.shutdownPending = this.request<{ stopped: boolean }>("host.shutdown", undefined, 10_000).then((result) => {
      if (typeof result?.stopped !== "boolean")
        throw new Error("Remote host returned an invalid shutdown confirmation");
      this.shutdownConfirmed = result.stopped;
      return this.shutdownConfirmed;
    });
    try {
      return await this.shutdownPending;
    } finally {
      this.shutdownPending = undefined;
    }
  }

  onDisconnect(listener: (error: Error) => void) {
    return this.peer.onDisconnect(listener);
  }

  /** The link is gone. It is the peer's first subscriber, so the transport and its child are released before anybody else is told. */
  private release() {
    clearInterval(this.heartbeat);
    this.models.release();
    // An intentional close lets a queued shutdown message flush before the
    // close frame; anything else tears the transport down right away.
    if (this.intentionalDisconnect && this.socket.readyState === WebSocket.OPEN) this.socket.close();
    else this.socket.terminate();
    // The host runs detached from its launcher; only a transport child (a
    // reattach tunnel) still needs teardown here.
    const child = this.child;
    this.stopping = new Promise<void>((accept) => {
      if (!child || child.exitCode != null || child.signalCode != null) {
        accept();
        return;
      }
      // Intentional teardown drops the local child at once: the host is
      // detached, and an ssh -N tunnel would never exit on its own.
      if (this.intentionalDisconnect) {
        if (!child.killed) child.kill();
        accept();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        child.off("exit", finish);
        accept();
      };
      const timer = setTimeout(() => {
        if (!child.killed) child.kill();
        finish();
      }, 5_000);
      timer.unref();
      child.once("exit", finish);
    });
  }

  onEvent(listener: (event: DesktopEvent) => void) {
    return this.peer.onEvent(listener);
  }

  setModelBroker(broker: ModelBroker) {
    this.models.setBroker(broker);
  }

  /** Closes the connection; true confirms the host released its workspace resources. */
  async dispose() {
    // Cleanup after a failure must not relabel that failure as a requested exit.
    if (!this.peer.failed) this.intentionalDisconnect = true;
    try {
      if (this.connected) {
        if (this.hello.shutdownAck) await this.shutdownIfIdle();
        else {
          // Legacy shutdown has no acknowledgement. Its handle must survive
          // even when the frame was sent successfully.
          await new Promise<void>((resolve) => {
            try {
              this.socket.send(JSON.stringify({ type: "shutdown" }), () => resolve());
            } catch {
              resolve();
            }
          });
        }
      }
    } catch (error) {
      debugLog("remote client: shutdown not confirmed", error);
    }
    this.peer.disconnect(new Error("Remote host client disposed"));
    await this.stopping;
    return this.shutdownConfirmed;
  }

  /** Ends the link but leaves a lingering host running for a later reattach. */
  async abandon() {
    this.peer.disconnect(new Error("Remote connection abandoned"));
    await this.stopping;
  }
}
