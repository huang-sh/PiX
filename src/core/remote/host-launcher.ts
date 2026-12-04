import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, connect as netConnect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { PIX_REMOTE_PROTOCOL, type HostHandle, type HostMessage } from "../../shared/remote-protocol.js";
import { WebSocketPeer } from "../websocket-peer.js";

interface HostReady {
  protocol: number;
  port: number;
  token: string;
  pid: number;
}

const READY_MARKER = "PIX_AGENT_HOST_READY ";

/** Reattachment failed because the server itself cannot be reached; a lingering host there must be left alone. */
export class RemoteHostUnreachable extends Error {}

export class RemoteHostIncompatible extends Error {
  constructor(readonly protocol: number) {
    super(
      `Remote host protocol ${protocol} is incompatible with this PiX client (protocol ${PIX_REMOTE_PROTOCOL}). Use a matching PiX version to reconnect. After its tasks finish, quit the old remote host and try again.`,
    );
  }
}

/**
 * The host started and reported READY, but the link to it died before the
 * WebSocket handshake (e.g. an SSH reset between the two). The host is
 * alive and listening; carrying its handle lets the caller redial instead
 * of wasting it.
 */
export class HostStarted extends Error {
  constructor(
    message: string,
    readonly hostHandle: HostHandle,
  ) {
    super(message);
  }
}

/**
 * The launcher script that starts a host as a detached process and reports
 * readiness on stdout: the host survives the ssh/wsl session that launched
 * it, so unplanned disconnects leave its running work alive.
 */
export function launcherScript(v: {
  /** Shell expressions: callers quote literal paths and preserve intentional $HOME expansion. */
  exe: string;
  cwd: string;
  port: number;
  base: string;
  deployCredentials?: boolean;
  /** Keeps the SSH session carrying the local forward alive until stdin closes. */
  keepAlive?: boolean;
}) {
  const flags =
    `--cwd ${v.cwd} --port ${v.port} --ready-file "$F"` + (v.deployCredentials ? " --allow-credential-deploy" : "");
  return [
    `B=${v.base}; F=$B/host-${v.port}.ready; L=$B/host-${v.port}.log`,
    `set -- ${v.exe} serve ${flags}`,
    // Newlines, not semicolons: a ";" right after the backgrounding "&" is a
    // POSIX shell syntax error, and dash enforces it.
    '(command -v setsid >/dev/null 2>&1 && setsid "$@" || nohup "$@") </dev/null >>"$L" 2>&1 &',
    'i=0; while [ ! -s "$F" ] && [ "$i" -lt 140 ]; do sleep 0.2; i=$((i+1)); done',
    'if [ ! -s "$F" ]; then echo pix-agent-host failed to start; tail -n 5 "$L" 2>/dev/null; fi',
    // The host removes its own ready file shortly after; the wrapper must
    // not (a blocking rm on a network filesystem pins this shell, and a
    // backgrounded one dies with the session that spawned it).
    'cat "$F" 2>/dev/null || exit 1',
    ...(v.keepAlive ? ["exec cat >/dev/null"] : []),
  ].join("\n");
}

/** A loopback port free right now, for the local end of an SSH forward. */
export function availableLocalPort() {
  return new Promise<number>((accept, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : accept(port)));
    });
  });
}

/** True once something accepts connections on the port, as an ssh forward does once it has authenticated. */
export function acceptsConnections(port: number) {
  return new Promise<boolean>((accept) => {
    const probe = netConnect({ port, host: "127.0.0.1" });
    probe.once("connect", () => {
      probe.destroy();
      accept(true);
    });
    probe.once("error", () => accept(false));
  });
}

/** The host's READY line from its launcher's stdout, or the startup failure that replaced it. */
export function waitForReady(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<HostReady> {
  signal?.throwIfAborted();
  return new Promise((accept, reject) => {
    let stdout = "";
    let stderr = "";
    const onStderr = (chunk: string) => {
      stderr = (stderr + chunk).slice(-16_384);
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.stderr.off("data", onStderr);
      child.off("error", fail);
      child.off("exit", onExit);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => fail(new Error("Remote connection cancelled"));
    const onExit = (code: number | null) =>
      fail(new Error(`Remote host exited before startup (${code ?? "unknown"}): ${stderr.trim()}`));
    const timer = setTimeout(() => fail(new Error(`Timed out starting remote host: ${stderr.trim()}`)), timeoutMs);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", onStderr);
    child.stdout.setEncoding("utf8");
    const onData = (chunk: string) => {
      stdout += chunk;
      let newline: number;
      while ((newline = stdout.indexOf("\n")) >= 0) {
        const line = stdout.slice(0, newline).trimEnd();
        stdout = stdout.slice(newline + 1);
        if (!line.startsWith(READY_MARKER)) continue;
        try {
          const ready = JSON.parse(line.slice(READY_MARKER.length)) as HostReady;
          if (
            !Number.isSafeInteger(ready.protocol) ||
            ready.protocol <= 0 ||
            !Number.isInteger(ready.port) ||
            ready.port < 1 ||
            ready.port > 65_535 ||
            typeof ready.token !== "string" ||
            !ready.token
          )
            throw new Error("Invalid remote host startup response");
          cleanup();
          accept(ready);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
        return;
      }
      stdout = stdout.slice(-65_536);
    };
    child.stdout.on("data", onData);
    child.once("error", fail);
    child.once("exit", onExit);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Dials the loopback port and reads the hello; a forward that is not accepting yet is retried until the timeout. */
export async function openSocket(ready: Pick<HostReady, "port" | "token">, timeoutMs: number, signal?: AbortSignal) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  let refusedSince: number | undefined;
  while (Date.now() < deadline) {
    try {
      return await WebSocketPeer.open(ready.port, ready.token, {
        timeoutMs: Math.min(2_000, timeoutMs),
        timedOut: "Timed out waiting for remote host handshake",
        signal,
        greeting: (message: HostMessage) => {
          if (message?.type !== "hello" || !Number.isSafeInteger(message.protocol) || message.protocol <= 0)
            throw new Error("Invalid remote host handshake");
          if (message.protocol !== PIX_REMOTE_PROTOCOL) throw new RemoteHostIncompatible(message.protocol);
          return message;
        },
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof RemoteHostIncompatible) throw error;
      lastError = error;
      if (/ECONNREFUSED/u.test(String(error))) {
        // The SSH forward binds before READY, and the WSL relay appears
        // within moments: sustained instant refusals mean the tunnel is
        // gone, and the caller can redial far sooner than the full timeout.
        refusedSince ??= Date.now();
        if (Date.now() - refusedSince > 3_000) throw error;
      } else {
        refusedSince = undefined;
      }
      await delay(200, undefined, { signal });
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Unable to connect to remote host WebSocket");
}
