import { readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type WebSocket from "ws";
import { MainController } from "../core/controller.js";
import type { Platform } from "../core/platform.js";
import { setDebugLogEnabled } from "../core/debug-log.js";
import { pixHome } from "../core/paths.js";
import { bootstrapPixProfile } from "../core/settings.js";
import { enrichLoginPath } from "./login-env.js";
import { installHttpProxy } from "../core/http-proxy.js";
import { eventStream, listen, WebSocketPeer } from "../core/websocket-peer.js";
import {
  PIX_HOST_VERSION,
  PIX_REMOTE_PROTOCOL,
  isProjectRoute,
  hasHostWork,
  type ClientMessage,
  type HostRequest,
  type HostActivity,
} from "../shared/remote-protocol.js";
import type { HostEvent } from "../shared/host-protocol.js";
import { parseRoute } from "../shared/contracts.js";
import { PromptAdmissionRejected } from "../shared/request-status.js";
import { HostModelBridge } from "../core/remote/host-model-bridge.js";
import { piSdkVersion } from "../core/agent/pi-sdk.js";

const READY_MARKER = "PIX_AGENT_HOST_READY ";
/** The desktop at the other end of this host's link. */
type ClientPeer = WebSocketPeer<ClientMessage | HostEvent>;

function option(name: string) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

async function serve() {
  // Shared hosts keep their diagnostics on stderr; the desktop owns the log file.
  setDebugLogEnabled(false);
  const requestedCwd = option("--cwd");
  if (!requestedCwd) throw new Error("--cwd is required");
  // Match workspace.directories: both the controller and hello must use the
  // real directory, so a symlink alias cannot create a second pooled owner.
  // Let filesystem errors retain their code and path (e.g. EACCES or ELOOP).
  const cwd = realpathSync(resolve(requestedCwd)).split(sep).join("/");
  if (!statSync(cwd).isDirectory()) throw new Error(`Project path is not a directory: ${cwd}`);
  const readyFile = option("--ready-file");
  // Credential deployment is a desktop decision: the host accepts
  // loginApiKey/logout only when the desktop started it with this flag.
  const allowCredentialDeploy = process.argv.includes("--allow-credential-deploy");
  const requestedPort = Number(option("--port") ?? 0);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65_535)
    throw new Error("--port must be an integer between 0 and 65535");
  const platform: Platform = {
    async pickProject() {
      return undefined;
    },
    async pickSession() {
      return undefined;
    },
    async confirm() {
      // Nobody here can answer: a route that needs a confirmation is refused
      // unless the desktop confirmed it before forwarding.
      return false;
    },
    async openExternal() {
      throw new Error("Opening local URLs is unavailable on the remote host");
    },
    async openPath() {
      throw new Error("Opening files with local applications is unavailable on the remote host");
    },
    async openWith() {
      throw new Error("Opening files with local applications is unavailable on the remote host");
    },
    async openWithApps() {
      throw new Error("Opening files with local applications is unavailable on the remote host");
    },
    async openWithApp() {
      throw new Error("Opening files with local applications is unavailable on the remote host");
    },
    showItemInFolder() {
      throw new Error("Opening the file manager is unavailable on the remote host");
    },
    quit() {},
  };
  await enrichLoginPath();
  bootstrapPixProfile(pixHome());
  const controller = new MainController(cwd, platform, "remote-project");
  const closeHttpProxy = installHttpProxy(() => controller.settings.bundle().piGlobal.httpProxy);
  const { VERSION: piVersion } = await controller.projectRuntime.pi();
  const { wss, token, port } = await listen(requestedPort);
  const frame = eventStream();
  const peers = new Map<WebSocket, ClientPeer>();
  // Refreshed by connections and running work; a lingering host exits once
  // this stops advancing for the whole linger window.
  let lastLive = Date.now();
  // The connection whose broker the runtime currently uses. A dead socket's
  // close event can land after a replacement connected; only the owner's
  // close may clear the broker.
  let brokerOwner: WebSocket | undefined;
  const stopEvents = controller.onEvent((event) => {
    const message = frame(event);
    for (const peer of peers.values()) peer.send(message);
  }, true);
  let shuttingDown = false;
  const activity = async (): Promise<HostActivity> => {
    const work = await controller.workActivity(await controller.scanWork());
    return {
      running: controller.registry.runningPaths().size,
      pending: controller.hasPendingWork,
      commands: work.commands,
      terminals: work.terminals,
      terminalUnknown: work.terminalUnknown,
    };
  };
  const shutdown = async (acknowledge?: () => Promise<void>) => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopEvents();
    const timeout = setTimeout(() => process.exit(1), 5_000);
    timeout.unref();
    try {
      controller.shell.dispose();
      // An interrupted first turn may exist only in memory until its error
      // response is appended. Drain it before disposing or exiting.
      await controller.closeAll();
      await closeHttpProxy();
      await acknowledge?.();
    } catch (error) {
      process.stderr.write(`Remote shutdown failed: ${String(error)}\n`);
      process.exitCode = 1;
    } finally {
      controller.dispose();
      for (const socket of wss.clients) socket.close();
      wss.close(() => {
        clearTimeout(timeout);
        process.exit(process.exitCode ?? 0);
      });
    }
  };

  wss.on("connection", (socket) => {
    const peer = new WebSocketPeer<ClientMessage | HostEvent>(socket, {
      closed: () => new Error("Desktop client disconnected"),
      receive: (message) => void serve(message),
    });
    const models = new HostModelBridge(peer);
    if (shuttingDown) {
      socket.close();
      return;
    }
    lastLive = Date.now();
    peers.set(socket, peer);
    brokerOwner = socket;
    controller.projectRuntime.setModelBroker(models.broker);
    peer.send({
      type: "hello",
      protocol: PIX_REMOTE_PROTOCOL,
      hostVersion: PIX_HOST_VERSION,
      piVersion,
      platform: process.platform,
      arch: process.arch,
      cwd,
      allowCredentialDeploy,
      workActivity: true,
      shutdownAck: true,
      requestStatus: true,
    });
    peer.onDisconnect(() => {
      peers.delete(socket);
      // A superseded connection must not clear its replacement's broker.
      if (brokerOwner === socket) {
        brokerOwner = undefined;
        controller.projectRuntime.setModelBroker(undefined);
      }
      models.release();
      // The host lingers on: unplanned disconnects leave running work alive,
      // and the idle check below reaps it once nothing runs and nobody
      // reconnects within the linger window.
    });
    const serve = async (message: ClientMessage) => {
      let request: HostRequest | undefined;
      try {
        if (message.type === "model.event" || message.type === "model.failure") {
          models.receive(message);
          return;
        }
        if (message.type === "shutdown") {
          // Admission can race the desktop's idle probe. Keep live or unverified
          // work running even when the desktop has already decided to disconnect.
          socket.close();
          if (!hasHostWork(await activity())) void shutdown();
          return;
        }
        request = message;
        if (
          request.type !== "request" ||
          typeof request.id !== "string" ||
          !isProjectRoute(request.route) ||
          (request.sessionPath !== undefined && (typeof request.sessionPath !== "string" || !request.sessionPath))
        )
          throw new Error("Invalid remote request");
        if (
          request.route === "agent.control" &&
          ["loginApiKey", "logout"].includes(String((request.input as { action?: unknown } | undefined)?.action)) &&
          !allowCredentialDeploy
        )
          throw new Error("Model credentials are desktop-only");
        if (shuttingDown) throw new Error("Remote host is shutting down");
        if (request.route === "host.shutdown") {
          const work = await activity();
          if (shuttingDown) throw new Error("Remote host is shutting down");
          if (hasHostWork(work)) {
            peer.send({ type: "response", id: request.id, ok: true, result: { stopped: false } });
          } else {
            // Commit shutdown after the live check; acknowledge only after
            // locks and sessions have been released so replacement is safe.
            await shutdown(
              () =>
                new Promise<void>((resolve, reject) => {
                  peer.send({ type: "response", id: request!.id, ok: true, result: { stopped: true } }, (error) =>
                    error ? reject(error) : resolve(),
                  );
                }),
            );
          }
          return;
        }
        let result: unknown;
        if (request.route === "host.delegate") {
          const { input } = parseRoute("agent.control", request.input);
          const canvasId = (request.input as { canvasId?: unknown }).canvasId;
          if (
            !controller.project ||
            !request.sessionPath ||
            typeof canvasId !== "string" ||
            !canvasId ||
            input.action !== "promptAt"
          )
            throw new PromptAdmissionRejected("Invalid delegation target");
          result = await controller.host.controlTask(
            { project: controller.project, session: request.sessionPath, canvasId },
            input,
          );
        } else if (request.route === "host.activity") result = await activity();
        else result = await controller.invoke(request.route, request.input, request.sessionPath);
        peer.send({
          type: "response",
          id: request.id,
          ok: true,
          result,
        });
      } catch (error) {
        peer.send({
          type: "response",
          id: request?.id ?? "",
          ok: false,
          error: {
            code: error instanceof PromptAdmissionRejected ? error.code : "REMOTE_REQUEST_FAILED",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    };
  });
  wss.on("error", (error) => {
    process.stderr.write(`${error.stack ?? error.message}\n`);
  });
  // A lingering host outlives its desktop connection: an unplanned disconnect
  // leaves running work alive. It exits once nobody is connected and nothing
  // has run for the whole linger window.
  const lingerMs = Math.max(30_000, Number.parseInt(process.env.PIX_HOST_LINGER_MS ?? "600000", 10) || 600_000);
  const idleCheck = setInterval(() => {
    if (wss.clients.size > 0) {
      lastLive = Date.now();
      return;
    }
    void (async () => {
      try {
        if (hasHostWork(await activity()) || wss.clients.size > 0) lastLive = Date.now();
        else if (Date.now() - lastLive >= lingerMs) {
          clearInterval(idleCheck);
          await shutdown();
        }
      } catch {
        // A busy check that cannot run must not become a shutdown reason.
        lastLive = Date.now();
      }
    })();
  }, 30_000);
  idleCheck.unref();
  const readyLine = `${READY_MARKER}${JSON.stringify({
    protocol: PIX_REMOTE_PROTOCOL,
    port,
    token,
    pid: process.pid,
  })}\n`;
  process.stdout.write(readyLine);
  if (readyFile) {
    writeFileSync(readyFile, readyLine, { mode: 0o600 });
    // The launcher only reads this file; removing it here keeps the host in
    // charge of its own artifact even when the launching session dies first.
    const cleanup = setTimeout(() => {
      try {
        unlinkSync(readyFile);
      } catch {
        /* already gone */
      }
    }, 10_000);
    cleanup.unref();
    sweepStaleReadyFiles(readyFile);
  }
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

/**
 * A host that died before its own cleanup timer leaves its ready file behind
 * (its launcher is gone too). Each start sweeps the leftovers: a file older
 * than two minutes has no reader left under any timeline.
 */
function sweepStaleReadyFiles(current: string) {
  try {
    const dir = dirname(current);
    const cutoff = Date.now() - 120_000;
    for (const name of readdirSync(dir)) {
      if (!/^host-\d+\.ready$/u.test(name)) continue;
      const file = join(dir, name);
      try {
        if (file !== current && statSync(file).mtimeMs < cutoff) unlinkSync(file);
      } catch {
        /* raced with another sweep */
      }
    }
  } catch {
    /* best-effort housekeeping */
  }
}

const command = process.argv[2];
function report(error: unknown) {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
}
if (command === "version") {
  const piVersion = await piSdkVersion();
  process.stdout.write(`${JSON.stringify({ version: PIX_HOST_VERSION, protocol: PIX_REMOTE_PROTOCOL, piVersion })}\n`);
} else if (command === "serve") {
  // Node aborts the process on unhandled rejections and on stream 'error'
  // events with no listener (e.g. an extension writing to a dead helper
  // socket). A remote host runs third-party extension code, and its death
  // costs the user the whole workspace — the desktop (Electron) survives the
  // same faults, so the host logs and lives too. stderr is its diagnostics channel.
  process.on("unhandledRejection", report);
  process.on("uncaughtException", report);
  void serve().catch((error) => {
    report(error);
    process.exitCode = 1;
  });
} else {
  process.stderr.write("Usage: pix-agent-host <version|serve --cwd PATH>\n");
  process.exitCode = 2;
}
