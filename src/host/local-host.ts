import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { HostContext } from "../core/host-context.js";
import { MainController } from "../core/controller.js";
import type { Platform } from "../core/platform.js";
import { pixHome, canonicalPath } from "../core/paths.js";
import { bootstrapPixProfile } from "../core/settings.js";
import { installHttpProxy } from "../core/http-proxy.js";
import { setConversationArchiveProxyResolver } from "../core/archive/conversation-archive-client.js";
import { eventStream, listen, WebSocketPeer } from "../core/websocket-peer.js";
import { PIX_HOST_VERSION } from "../shared/remote-protocol.js";
import {
  LOCAL_HOST_PROTOCOL,
  type HostAddress,
  type HostEvent,
  type LocalRequest,
  type PlatformReply,
} from "../shared/host-protocol.js";
import type { DesktopEvent } from "../shared/types.js";
import { sessionImageEncoder } from "./session-images.js";
import { sessionEventEncoder } from "../shared/session-updates.js";
import { debugLog, monitorLoopDelay } from "../core/debug-log.js";

export const hostRunDir = () => join(pixHome(), ".pix", "run");
export const hostAddressFile = () => join(hostRunDir(), "host.json");
/** A desktop or terminal client of this host. */
type HostPeer = WebSocketPeer<LocalRequest | PlatformReply | HostEvent>;

export const headlessPlatform: Platform = {
  async canvas() {
    throw new Error("This operation needs a desktop canvas");
  },
  async pickProject() {
    throw new Error("Specify a project path");
  },
  async pickSession() {
    throw new Error("Specify a session path");
  },
  async confirm() {
    return false;
  },
  async openExternal() {
    throw new Error("This operation needs a desktop client");
  },
  async resolveProxy() {
    return "DIRECT";
  },
  setKeepAwake() {},
  async openPath() {
    throw new Error("This operation needs a desktop client");
  },
  async openWith() {
    throw new Error("This operation needs a desktop client");
  },
  async openWithApps() {
    return [];
  },
  async openWithApp() {
    throw new Error("This operation needs a desktop client");
  },
  showItemInFolder() {
    throw new Error("This operation needs a desktop client");
  },
  quit() {},
};

export async function serveLocalHost() {
  bootstrapPixProfile(pixHome());
  const platforms = new Map<WebSocket, Platform>();
  const desktopViews = new Map<string, { controller: MainController; socket: WebSocket }>();
  const desktopPlatform = () => [...platforms].find(([socket]) => socket.readyState === WebSocket.OPEN)?.[1];
  const proxyRoutes = new Map<string, string>();
  const owner = new HostContext({
    ...headlessPlatform,
    async openExternal(url) {
      return (desktopPlatform() ?? headlessPlatform).openExternal(url);
    },
  });
  owner.platform.resolveProxy = async (url) => {
    const origin = new URL(url).origin;
    const platform = desktopPlatform();
    if (!platform?.resolveProxy) return proxyRoutes.get(origin) ?? "DIRECT";
    const route = await platform.resolveProxy(url);
    proxyRoutes.delete(origin);
    proxyRoutes.set(origin, route);
    if (proxyRoutes.size > 64) proxyRoutes.delete(proxyRoutes.keys().next().value!);
    return route;
  };
  const closeProxy = installHttpProxy(
    () => owner.settings.bundle().piGlobal.httpProxy,
    undefined,
    process.env,
    (url) => owner.platform.resolveProxy!(url),
  );
  setConversationArchiveProxyResolver((url) => owner.platform.resolveProxy!(url));
  const { wss, token, port } = await listen();
  const controllers = new Set<MainController>();
  const attached = new Set<WebSocket>();
  const peers = new Map<WebSocket, (event: DesktopEvent) => void>();
  // Session, graph and settings work runs synchronously on this loop: while
  // messages flow, the sampled delay shows what a busy host postpones.
  const loop = monitorLoopDelay((line) => debugLog("host: event loop delay", line));
  const workActivity = async (includeRemote = true) => {
    const scanned = new Map(
      await Promise.all(
        [...controllers].map(async (controller) => [controller, await controller.scanWork(includeRemote)] as const),
      ),
    );
    return [...controllers].reduce(
      (total, controller) => {
        const work = controller.workActivity(scanned.get(controller), includeRemote);
        return {
          commands: total.commands + work.commands,
          terminals: total.terminals + work.terminals,
          terminalUnknown: total.terminalUnknown + work.terminalUnknown,
          remoteRunning: total.remoteRunning + work.remoteRunning,
          remoteUnknown: total.remoteUnknown + work.remoteUnknown,
        };
      },
      { commands: 0, terminals: 0, terminalUnknown: 0, remoteRunning: 0, remoteUnknown: 0 },
    );
  };
  const frame = eventStream();
  let lastLive = Date.now();
  let stopping = false;
  const keepAwake = new Map<WebSocket, "screen" | "system" | false>();
  const syncKeepAwake = () => {
    if (stopping || !platforms.size) return;
    try {
      const settings = owner.settings.bundle().app;
      const active =
        (settings.preventSleepDuringTasks || settings.keepScreenOnDuringTasks) &&
        (owner.hasPendingWork ||
          owner.registry.runningPaths().size > 0 ||
          [...controllers].some((controller) =>
            controller.settings
              .projectHistory()
              .some(
                (record) =>
                  record.project.remote &&
                  controller.pool.slot(record.id)?.client.connected &&
                  record.sessions.some((session) => session.running),
              ),
          ));
      const mode = active && (settings.keepScreenOnDuringTasks ? "screen" : "system");
      for (const [socket, platform] of platforms) {
        if (socket.readyState !== WebSocket.OPEN || keepAwake.get(socket) === mode) continue;
        keepAwake.set(socket, mode);
        void Promise.resolve(platform.setKeepAwake?.(Boolean(mode), mode === "screen")).catch(() =>
          keepAwake.delete(socket),
        );
      }
    } catch (error) {
      debugLog("host: power state sync", error);
    }
  };
  // Runtime events can precede their final state update; read after the burst.
  let powerSyncQueued = false;
  const scheduleKeepAwake = (event: DesktopEvent) => {
    if (event.type !== "sessions" && event.type !== "remote.connection") return;
    if (powerSyncQueued) return;
    powerSyncQueued = true;
    queueMicrotask(() => {
      powerSyncQueued = false;
      syncKeepAwake();
    });
  };
  const send = (peer: HostPeer, message: unknown) => {
    loop.work();
    peer.send(message);
  };
  const broadcast = (event: DesktopEvent) => {
    for (const publish of peers.values()) publish(event);
  };
  const stopOwnerEvents = owner.onEvent((event) => {
    scheduleKeepAwake(event);
    if (event.type === "ui.request" || event.type === "ui.dismiss" || event.type === "pixie") broadcast(event);
  });
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(idle);
    loop.stop();
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    stopOwnerEvents();
    for (const controller of controllers) {
      controller.detach();
      await controller.pool.closeAllRemote();
    }
    await owner.closeAll();
    await closeProxy();
    // Once cleanup releases the profile, stop advertising the host before
    // disconnecting probes that may be waiting for its final status.
    try {
      const current = JSON.parse(readFileSync(hostAddressFile(), "utf8")) as HostAddress;
      if (current.token === token) rmSync(hostAddressFile(), { force: true });
    } catch {
      /* Another host may already have replaced a stale address. */
    }
    for (const socket of wss.clients) socket.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  };
  wss.on("connection", (socket) => {
    lastLive = Date.now();
    let controller: MainController | undefined;
    let clientId: string | undefined;
    let imageReferences = false;
    const encodeImages = sessionImageEncoder();
    const encodePixie = sessionImageEncoder({ omitThinkingSignatures: true });
    let stopEvents: (() => void) | undefined;
    const peer = new WebSocketPeer<LocalRequest | PlatformReply | HostEvent>(socket, {
      ids: () => randomUUID(),
      closed: () => new Error("Desktop client disconnected"),
      receive: (message) => {
        loop.work();
        if (message.type === "platform.reply") {
          if (message.error) peer.reject(message.id, new Error(String(message.error)));
          else peer.resolve(message.id, message.result);
        } else void serve(message);
      },
    });
    peers.set(socket, (event) => {
      if (imageReferences && event.type === "pixie" && event.payload.type === "snapshot")
        event = { type: "pixie", payload: { type: "snapshot", payload: encodePixie(event.payload.payload) } };
      send(peer, frame(event));
    });
    const callPlatform = (method: string, args: unknown[]) =>
      !peer.connected
        ? Promise.reject(new Error("Desktop client disconnected"))
        : peer.request((id) => send(peer, { type: "platform", id, method, args }), {
            ms: 300_000,
            message: "Desktop interaction timed out",
          });
    peer.onDisconnect(() => {
      peers.delete(socket);
      attached.delete(socket);
      stopEvents?.();
      platforms.delete(socket);
      keepAwake.delete(socket);
      if (clientId && desktopViews.get(clientId)?.socket === socket) {
        // Keep the desktop's selection and remote pool so its next connection
        // takes over the same view, including tasks still running remotely.
        controller?.suspend();
      } else if (controller && ![...desktopViews.values()].some((view) => view.controller === controller)) {
        controller.detach();
        void controller.pool
          .closeAllRemote()
          .catch((error) => console.error("PiX host client cleanup", error))
          .finally(() => controllers.delete(controller!));
      }
      lastLive = Date.now();
    });
    const serve = async (request: LocalRequest) => {
      try {
        if (request.type !== "request" || typeof request.id !== "string") throw new Error("Invalid host request");
        if (stopping && request.method !== "status" && request.method !== "shutdown")
          throw new Error("PiX host is shutting down. Reconnect to start a new host.");
        let result: unknown;
        switch (request.method) {
          case "attach": {
            if (controller) throw new Error("Client is already attached");
            if (request.protocol !== LOCAL_HOST_PROTOCOL || request.version !== PIX_HOST_VERSION)
              throw new Error(
                "Incompatible PiX client protocol or version. Use the client matching this host, or wait for its tasks to finish, close other clients, run pix host stop, then retry.",
              );
            const platform = { ...headlessPlatform };
            if (request.platform) {
              for (const name of Object.keys(platform)) {
                if (name === "setKeepAwake" && request.keepAwake !== true) continue;
                (platform as any)[name] = (...args: unknown[]) => callPlatform(name, args);
              }
            }
            const cwd = request.cwd ? canonicalPath(request.cwd) : null;
            if (cwd && !statSync(cwd).isDirectory()) throw new Error("Project path is not a directory");
            if (
              request.clientId !== undefined &&
              (!request.platform || typeof request.clientId !== "string" || !/^[\w-]{1,100}$/.test(request.clientId))
            )
              throw new Error("Invalid desktop client identity");
            if (
              request.legacyClientId !== undefined &&
              (!request.clientId ||
                typeof request.legacyClientId !== "string" ||
                !/^[\w-]{1,100}$/.test(request.legacyClientId))
            )
              throw new Error("Invalid previous desktop client identity");
            clientId = request.clientId;
            let previous = clientId ? desktopViews.get(clientId) : undefined;
            if (!previous && request.legacyClientId) {
              const legacy = desktopViews.get(request.legacyClientId);
              // Never take over a live desktop. Move the retained view rather
              // than aliasing it, so its old identity can be used independently.
              if (legacy && legacy.socket.readyState >= WebSocket.CLOSING) {
                previous = legacy;
                desktopViews.delete(request.legacyClientId);
              }
            }
            controller = previous?.controller ?? new MainController(cwd, platform, owner);
            // Platform callbacks already captured by remote pools must follow
            // the live socket, too; preserve the object and replace its methods.
            Object.assign(controller.platform, platform);
            if (clientId) desktopViews.set(clientId, { controller, socket });
            if (request.platform) platforms.set(socket, controller.platform);
            previous?.socket.close();
            controllers.add(controller);
            attached.add(socket);
            imageReferences = request.imageReferences === true;
            const encodeEvent = sessionEventEncoder();
            stopEvents = controller.onEvent((event) => {
              scheduleKeepAwake(event);
              send(peer, frame(encodeEvent(imageReferences ? encodeImages(event) : event)));
            });
            result = { protocol: LOCAL_HOST_PROTOCOL, version: PIX_HOST_VERSION, pid: process.pid };
            break;
          }
          case "invoke": {
            if (!controller) throw new Error("Attach a client first");
            if (typeof request.route !== "string") throw new Error("Missing route");
            const invoked = controller.invoke(request.route, request.input, request.sessionPath);
            if (request.route === "agent.control") syncKeepAwake();
            result = await invoked;
            break;
          }
          case "status": {
            const work = await workActivity();
            result = {
              protocol: LOCAL_HOST_PROTOCOL,
              version: PIX_HOST_VERSION,
              pid: process.pid,
              installGuard: true,
              terminalActivity: true,
              remoteActivity: true,
              clients: [...wss.clients].filter(
                (client) => client.readyState === WebSocket.OPEN && (client === socket || attached.has(client)),
              ).length,
              sessions: owner.registry.liveEntries().length,
              running: [...owner.registry.runningPaths()],
              pending: owner.hasPendingWork,
              stopping,
              ...work,
              remoteConnections: [...controllers].filter((c) => c.pool.hasConnections || c.pool.hasConnectedClients)
                .length,
            };
            break;
          }
          case "shutdown": {
            const work = !stopping && request.force !== true ? await workActivity(request.install === true) : undefined;
            if (
              !stopping &&
              request.force !== true &&
              (owner.hasPendingWork ||
                owner.registry.runningPaths().size ||
                work?.remoteRunning ||
                (request.install !== true &&
                  [...controllers].some((c) => c.pool.hasConnections || c.pool.hasConnectedClients)))
            )
              throw new Error("Stop running tasks and disconnect remote workspaces before stopping the host");
            if (
              !stopping &&
              request.force !== true &&
              (work?.commands || (request.install !== true && work?.terminals))
            )
              throw new Error("Stop shell commands and close terminals before stopping the host");
            if (!stopping && request.force !== true && work?.remoteUnknown)
              throw new Error(
                "PiX cannot verify work in a remote workspace. Finish its commands and close unverified terminals, or disconnect the workspace before retrying installation. Older remote hosts must be upgraded before their work can be verified.",
              );
            if (!stopping && request.force !== true && request.install === true && work?.terminalUnknown)
              throw new Error(
                "PiX cannot check terminal child processes. Close its terminals, then retry installation.",
              );
            if (
              !stopping &&
              request.force !== true &&
              request.install !== true &&
              [...attached].some((client) => client !== socket && client.readyState === WebSocket.OPEN)
            )
              throw new Error("Close other PiX windows and terminal clients before stopping the host");
            result = { stopped: true };
            send(peer, { type: "reply", id: request.id, result });
            if (request.quitClients === true) broadcast({ type: "host.shutdown", payload: {} });
            void shutdown();
            return;
          }
          default:
            throw new Error("Unknown host method");
        }
        if (imageReferences && request.route !== "session.image")
          result = request.route?.startsWith("pixie.") ? encodePixie(result) : encodeImages(result);
        send(peer, { type: "reply", id: request.id, result });
      } catch (error) {
        send(peer, {
          type: "reply",
          id: request.id ?? "",
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (
          request.method === "attach" ||
          (request.method === "invoke" &&
            ["agent.control", "session.stop", "settings.update", "settings.reset"].includes(request.route ?? ""))
        )
          syncKeepAwake();
      }
    };
  });
  const address: HostAddress = {
    protocol: LOCAL_HOST_PROTOCOL,
    version: PIX_HOST_VERSION,
    pid: process.pid,
    port,
    token,
    desktopViewMigration: true,
    pixieRpc: true,
  };
  mkdirSync(hostRunDir(), { recursive: true, mode: 0o700 });
  writeFileSync(hostAddressFile(), JSON.stringify(address), { mode: 0o600 });
  let maintaining = false;
  const idle = setInterval(async () => {
    if (maintaining || stopping) return;
    maintaining = true;
    try {
      syncKeepAwake();
      for (const [id, view] of desktopViews) {
        if (view.socket.readyState !== WebSocket.OPEN && view.controller.pool.hasConnections)
          await view.controller.pool.closeIdleRemote(() => desktopViews.get(id)?.socket.readyState === WebSocket.OPEN);
      }
      if (
        wss.clients.size ||
        owner.hasPendingWork ||
        owner.registry.runningPaths().size ||
        [...controllers].some((c) => c.pool.hasConnections)
      )
        lastLive = Date.now();
      else if (Date.now() - lastLive >= Math.max(1000, Number(process.env.PIX_HOST_LINGER_MS) || 600_000))
        void shutdown();
    } catch (error) {
      console.error("PiX host idle maintenance", error);
    } finally {
      maintaining = false;
    }
  }, 1000);
  const stop = () => void shutdown();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return { address, shutdown, owner, controllers };
}
