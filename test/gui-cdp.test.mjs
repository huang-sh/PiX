import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocketServer } from "ws";
import { Cdp } from "./lib/gui-cdp.mjs";

test("CDP matches concurrent replies and rejects failures, timeouts, and disconnects", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  server.on("connection", (socket) => {
    let first;
    socket.on("message", (data) => {
      const { id, method, params } = JSON.parse(String(data));
      const reply = (message) => socket.send(JSON.stringify(message));
      switch (method) {
        case "First":
          first = id;
          break;
        case "Second":
          reply({ method: "Runtime.consoleAPICalled", params: { type: "log" } });
          reply({ id, result: 2 });
          reply({ id: first, result: 1 });
          break;
        case "Runtime.evaluate":
          reply({
            id,
            result:
              params.expression === "invalid"
                ? { exceptionDetails: { exception: { description: "evaluation failed" } } }
                : { result: { value: params.expression } },
          });
          break;
        case "Rejected":
          reply({ id, error: { message: "request failed" } });
          break;
        case "Disconnect":
          socket.close();
          break;
      }
    });
  });

  const cdp = new Cdp(`ws://127.0.0.1:${server.address().port}`, { timeoutMs: 250 });
  t.after(() => cdp.close());
  await cdp.open();
  const notification = once(cdp, "notification");
  assert.deepEqual(await Promise.all([cdp.send("First"), cdp.send("Second")]), [1, 2]);
  assert.deepEqual(await notification, [
    { method: "Runtime.consoleAPICalled", params: { type: "log" } },
  ]);
  assert.equal(await cdp.evaluate("value"), "value");
  await assert.rejects(cdp.evaluate("invalid"), /evaluation failed/);
  await assert.rejects(cdp.send("Rejected"), /request failed/);
  await assert.rejects(cdp.send("Ignored"), /CDP timeout: Ignored/);
  await assert.rejects(cdp.send("Disconnect"), /CDP connection closed/);
});
