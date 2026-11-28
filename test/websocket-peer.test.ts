import test from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { PeerRejected, WebSocketPeer, eventStream, listen } from "../src/core/websocket-peer.js";
import type { DesktopEvent } from "../src/shared/types.js";

async function host(t: { after: (run: () => Promise<void>) => void }) {
  const server = await listen();
  t.after(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of server.wss.clients) socket.terminate();
        server.wss.close(() => resolve());
      }),
  );
  return server;
}

test("a loopback host admits only its token, and never a browser", async (t) => {
  const server = await host(t);
  const admitted = await WebSocketPeer.open(server.port, server.token, { timeoutMs: 5000, timedOut: "timed out" });
  assert.equal(admitted.readyState, WebSocket.OPEN);
  admitted.close();
  for (const request of [{}, { token: "wrong" }, { token: server.token, origin: "https://evil.example" }]) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/?token=${request.token ?? ""}`, {
        origin: request.origin,
        handshakeTimeout: 5000,
      });
      socket.on("error", reject);
      socket.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode);
        socket.terminate();
      });
      socket.once("open", () => resolve(undefined));
    });
    assert.equal(status, 401, JSON.stringify(request));
  }
  await assert.rejects(
    WebSocketPeer.open(server.port, "wrong", { timeoutMs: 5000, timedOut: "timed out" }),
    (error: unknown) =>
      error instanceof PeerRejected && error.status === 401 && error.message === "Unexpected server response: 401",
  );
});

test("a peer receives the frames that arrived before it took its socket over", { timeout: 10_000 }, async (t) => {
  const server = await host(t);
  // The greeting and what follows it reach the client in one segment.
  server.wss.on("connection", (socket) => {
    const transport = Reflect.get(socket, "_socket") as { cork(): void; uncork(): void };
    transport.cork();
    socket.send(JSON.stringify({ type: "hello" }));
    socket.send(JSON.stringify(eventStream()({ type: "notice", payload: { message: "early" } })));
    socket.send(JSON.stringify({ type: "ping" }));
    transport.uncork();
  });
  const { socket, hello } = await WebSocketPeer.open<{ type: string }, string>(server.port, server.token, {
    timeoutMs: 5000,
    timedOut: "timed out",
    greeting: (frame) => frame.type,
  });
  assert.equal(hello, "hello");
  // The link exists only once its greeting has been read.
  await new Promise((resolve) => setImmediate(resolve));
  const events: DesktopEvent[] = [];
  const frames: string[] = [];
  new WebSocketPeer<{ type: string }>(socket, {
    closed: () => new Error("closed"),
    receive: (frame) => {
      frames.push(frame.type);
    },
  }).onEvent((event) => {
    events.push(event);
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    events.map((event) => (event.payload as { message: string }).message),
    ["early"],
  );
  assert.deepEqual(frames, ["ping"]);
});

test("a greeting the link refuses ends the handshake with its reason", { timeout: 10_000 }, async (t) => {
  const server = await host(t);
  server.wss.on("connection", (socket) => socket.send(JSON.stringify({ type: "hello", protocol: 1 })));
  const refused = new Error("Remote host protocol 1 is incompatible");
  await assert.rejects(
    WebSocketPeer.open(server.port, server.token, {
      timeoutMs: 5000,
      timedOut: "timed out",
      greeting: (frame: { protocol: number }) => {
        if (frame.protocol !== 2) throw refused;
        return frame;
      },
    }),
    (error) => error === refused,
  );
});

test("a host's events are numbered across every link that carries them", () => {
  const frame = eventStream();
  const event: DesktopEvent = { type: "notice", payload: { message: "once" } };
  assert.deepEqual(
    [frame(event), frame(event)].map((item) => item.sequence),
    [1, 2],
  );
});
