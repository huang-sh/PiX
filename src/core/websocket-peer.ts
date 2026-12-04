import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket, { type RawData, WebSocketServer } from "ws";
import type { HostEvent } from "../shared/host-protocol.js";
import type { DesktopEvent } from "../shared/types.js";
import { PendingRequests } from "./pending-requests.js";

// Session snapshots and broker contexts include base64 images from prior turns.
const MAX_PAYLOAD = 128 * 1024 * 1024;

/** The port answered HTTP instead of upgrading: another service, or a host refusing the token. */
export class PeerRejected extends Error {
  constructor(readonly status: number) {
    super(`Unexpected server response: ${status}`);
  }
}

/** A caller is admitted only with the host's token, and never from a web page: a malicious page must not use a stolen token. */
export function admits(request: IncomingMessage, token: string) {
  if (request.headers.origin) return false;
  const presented = Buffer.from(new URL(request.url ?? "/", "http://localhost").searchParams.get("token") ?? "");
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** Starts the loopback listener of a host link; only a caller that knows the returned token is admitted. */
export async function listen(port = 0) {
  const token = randomBytes(32).toString("base64url");
  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port,
    maxPayload: MAX_PAYLOAD,
    verifyClient: ({ req }, done) => done(admits(req, token), 401),
  });
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => reject(error);
    wss.once("error", failed);
    wss.once("listening", () => {
      wss.off("error", failed);
      resolve();
    });
  });
  return { wss, token, port: (wss.address() as AddressInfo).port };
}

/** Numbers a host's events with one counter, whichever of its links carries them. */
export function eventStream() {
  let sequence = 0;
  return (event: DesktopEvent): HostEvent => ({ type: "event", sequence: ++sequence, event });
}

/**
 * What a link keeps for itself. The transport correlates requests and
 * delivers the event envelope every host link shares; it never reads a
 * request or a reply.
 */
export interface PeerLink<Frame extends { type: string }> {
  /** Decodes a frame of this link: a reply settles its request through the peer, the rest is the link's own. */
  receive(frame: Exclude<Frame, HostEvent>, peer: WebSocketPeer<Frame>): void;
  /** The failure reported when the socket closes on its own. */
  closed(): Error;
  /** Names this link's requests on the wire. */
  ids?(sequence: number): string;
  /** What subscribers receive for an event, or nothing to withhold it. */
  event?(event: DesktopEvent): DesktopEvent | undefined;
}

/** Frames that reached a dialed socket before its peer took it over. */
const unsettled = new WeakMap<WebSocket, { frames: RawData[]; release: () => void }>();

/**
 * One end of a host link's WebSocket: framing, request correlation, the
 * shared event envelope and disconnects. Request and reply frames belong to
 * the link.
 */
export class WebSocketPeer<Frame extends { type: string }> {
  private readonly events = new Set<(event: DesktopEvent) => void>();
  private readonly disconnects = new Set<(error: Error) => void>();
  private readonly waiting: PendingRequests;
  private failure?: Error;

  constructor(
    readonly socket: WebSocket,
    private readonly link: PeerLink<Frame>,
  ) {
    this.waiting = new PendingRequests(link.ids);
    // ws emits 'error' right before 'close'; without a listener the event
    // throws and kills the process. The 'close' handler below does the cleanup.
    socket.on("error", () => {});
    const early = unsettled.get(socket);
    if (early) {
      unsettled.delete(socket);
      early.release();
      queueMicrotask(() => {
        for (const data of early.frames) this.receive(data);
      });
    }
    socket.on("message", this.receive);
    socket.on("close", () => this.disconnect(link.closed()));
  }

  get connected() {
    return !this.failure && this.socket.readyState === WebSocket.OPEN;
  }
  get failed() {
    return this.failure !== undefined;
  }

  private receive = (data: RawData) => {
    if (this.failure) return;
    let frame: Frame | HostEvent;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "event") {
      const event = (frame as HostEvent).event;
      if (!event) return;
      const delivered = this.link.event ? this.link.event(event) : event;
      if (delivered) for (const listener of this.events) listener(delivered);
    } else this.link.receive(frame as Exclude<Frame, HostEvent>, this);
  };

  send(frame: unknown, delivered?: (error?: Error) => void) {
    if (this.socket.readyState !== WebSocket.OPEN) {
      delivered?.(new Error("Socket is closed"));
      return;
    }
    this.socket.send(JSON.stringify(frame), (error) => {
      if (error) this.disconnect(error);
      delivered?.(error);
    });
  }

  /** Sends a request; the reply that settles it arrives through the link's decode. */
  request<T>(frame: (id: string) => unknown, timeout?: { ms: number; message: string }): Promise<T> {
    return this.waiting.request<T>((id) => this.send(frame(id)), timeout);
  }

  resolve(id: string, value: unknown) {
    return this.waiting.resolve(id, value);
  }
  reject(id: string, error: Error) {
    return this.waiting.reject(id, error);
  }

  onEvent(listener: (event: DesktopEvent) => void) {
    this.events.add(listener);
    return () => {
      this.events.delete(listener);
    };
  }
  onDisconnect(listener: (error: Error) => void) {
    this.disconnects.add(listener);
    if (this.failure) listener(this.failure);
    return () => {
      this.disconnects.delete(listener);
    };
  }

  /** Nothing more can arrive on this connection: every open request and subscriber learns why, once. */
  disconnect(error: Error) {
    if (this.failure) return;
    this.failure = error;
    this.waiting.fail(error);
    for (const listener of [...this.disconnects]) listener(error);
  }

  /** Closes gracefully, terminating a socket that has not closed within a second. */
  async close() {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.socket.terminate(), 1000);
      this.socket.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      this.socket.close();
    });
  }

  /**
   * Dials a loopback host. The handshake ends on `open`, or on the first frame
   * once `greeting` has read it. Frames that arrive before the caller's peer
   * takes the socket over are kept for that peer.
   */
  static open(
    port: number,
    token: string,
    options: { timeoutMs: number; timedOut: string; signal?: AbortSignal },
  ): Promise<WebSocket>;
  static open<Frame, Hello>(
    port: number,
    token: string,
    options: {
      timeoutMs: number;
      timedOut: string;
      signal?: AbortSignal;
      greeting: (frame: Frame) => Hello;
    },
  ): Promise<{ socket: WebSocket; hello: Hello }>;
  static async open(
    port: number,
    token: string,
    options: {
      timeoutMs: number;
      timedOut: string;
      signal?: AbortSignal;
      greeting?: (frame: unknown) => unknown;
    },
  ) {
    const { signal, greeting } = options;
    signal?.throwIfAborted();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`, {
      maxPayload: MAX_PAYLOAD,
    });
    const abort = () => socket.terminate();
    signal?.addEventListener("abort", abort, { once: true });
    const frames: RawData[] = [];
    try {
      const hello = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.terminate();
          reject(new Error(options.timedOut));
        }, options.timeoutMs);
        const settle = (outcome: () => void) => {
          clearTimeout(timer);
          outcome();
        };
        const onError = (error: Error) => settle(() => reject(error));
        const onRejected = (_request: ClientRequest, response: IncomingMessage) => {
          response.resume();
          socket.terminate();
          settle(() => reject(new PeerRejected(response.statusCode!)));
        };
        const onOpen = () => {
          if (!greeting) settle(() => resolve(undefined));
        };
        let greeted = false;
        const onMessage = (data: RawData) => {
          if (greeted || !greeting) {
            frames.push(data);
            return;
          }
          greeted = true;
          try {
            settle(() => resolve(greeting(JSON.parse(data.toString()))));
          } catch (error) {
            socket.terminate();
            settle(() => reject(error instanceof Error ? error : new Error(String(error))));
          }
        };
        socket.on("message", onMessage);
        socket.once("open", onOpen);
        socket.once("error", onError);
        socket.once("unexpected-response", onRejected);
        unsettled.set(socket, {
          frames,
          release: () => {
            socket.off("message", onMessage);
            socket.off("open", onOpen);
            socket.off("error", onError);
            socket.off("unexpected-response", onRejected);
          },
        });
      });
      signal?.throwIfAborted();
      return greeting ? { socket, hello } : socket;
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
}
