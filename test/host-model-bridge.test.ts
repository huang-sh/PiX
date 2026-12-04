import test from "node:test";
import assert from "node:assert/strict";
import { HostModelBridge } from "../src/core/remote/host-model-bridge.js";
import { brokerEvent, BrokerModelStream } from "../src/core/agent/model-broker.js";

/** The desktop's end of the link as the bridge sees it: whether it is still there, and what it was asked. */
function link(connected = true) {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent,
    peer: {
      connected,
      send(frame: Record<string, unknown>) {
        sent.push(frame);
      },
    },
  };
}

const model = { type: "chat", api: "test", provider: "test", id: "test-model" };
const source = {
  role: "assistant",
  content: [{ type: "text", text: "hello" }],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
  stopReason: "stop",
  timestamp: 1,
};
async function drained(stream: BrokerModelStream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

test("a brokered call crosses the link as one request, and the desktop's events rebuild its reply", async () => {
  const { sent, peer } = link();
  const bridge = new HostModelBridge(peer);
  const context = { messages: [{ role: "user", content: "hello" }] };
  const stream = bridge.broker(
    model,
    context,
    { maxTokens: 5, apiKey: "must-not-cross" },
    "stream",
  ) as BrokerModelStream;
  const request = sent[0]!;
  assert.deepEqual(Object.keys(request).sort(), [
    "context",
    "id",
    "modelId",
    "operation",
    "options",
    "provider",
    "type",
  ]);
  assert.equal(request.type, "model.request");
  assert.equal(request.provider, "test");
  assert.equal(request.modelId, "test-model");
  assert.equal(request.operation, "stream");
  assert.deepEqual(request.context, context);
  assert.deepEqual(request.options, { maxTokens: 5 });
  // Two calls of the same model never share a request.
  const other = bridge.broker(model, context, {}) as BrokerModelStream;
  assert.notEqual(sent[1]!.id, request.id);
  for (const event of [
    { type: "start", partial: source },
    { type: "text_start", contentIndex: 0, partial: source },
    { type: "text_delta", contentIndex: 0, delta: "hello", partial: source },
    { type: "text_end", contentIndex: 0, content: "hello", partial: source },
    { type: "done", reason: "stop", message: source },
  ])
    bridge.receive({ type: "model.event", id: request.id as string, event: brokerEvent(event) });
  // An unfinished call stays open while a finished one is forgotten.
  assert.equal((await drained(stream)).map((event) => event.type).join(), "start,text_start,text_delta,text_end,done");
  assert.equal((await stream.result()).content[0].text, "hello");
  // Only the call still open learns of a lost desktop.
  bridge.release();
  const orphan = await drained(other);
  assert.equal(orphan[0]!.error.errorMessage, "Desktop model broker disconnected");
});

test("a failure from the desktop ends its call with that reason", async () => {
  const { sent, peer } = link();
  const bridge = new HostModelBridge(peer);
  const stream = bridge.broker(model, {}, {}) as BrokerModelStream;
  bridge.receive({ type: "model.failure", id: sent[0]!.id as string, error: "Desktop model broker is unavailable" });
  const events = await drained(stream);
  assert.deepEqual(
    events.map((event) => [event.type, event.reason, event.error.errorMessage]),
    [["error", "error", "Desktop model broker is unavailable"]],
  );
});

test("an aborted call is cancelled on the desktop and ends as aborted", async () => {
  const { sent, peer } = link();
  const bridge = new HostModelBridge(peer);
  const abort = new AbortController();
  const stream = bridge.broker(model, {}, { signal: abort.signal }) as BrokerModelStream;
  abort.abort();
  assert.deepEqual(
    sent.map((frame) => frame.type),
    ["model.request", "model.cancel"],
  );
  assert.equal(sent[1]!.id, sent[0]!.id);
  const events = await drained(stream);
  assert.deepEqual(
    events.map((event) => [event.type, event.reason, event.error.errorMessage]),
    [["error", "aborted", "Model request aborted"]],
  );
  // The settled call is forgotten: a late event finds nothing to settle.
  bridge.receive({
    type: "model.event",
    id: sent[0]!.id as string,
    event: brokerEvent({ type: "done", reason: "stop", message: source }),
  });
  assert.equal(events.length, 1);
});

test("a call whose signal is already aborted is cancelled as soon as it is sent", async () => {
  const { sent, peer } = link();
  const bridge = new HostModelBridge(peer);
  const abort = new AbortController();
  abort.abort();
  const stream = bridge.broker(model, {}, { signal: abort.signal }) as BrokerModelStream;
  assert.deepEqual(
    sent.map((frame) => frame.type),
    ["model.request", "model.cancel"],
  );
  const events = await drained(stream);
  assert.deepEqual(
    events.map((event) => [event.reason, event.error.errorMessage]),
    [["aborted", "Model request aborted"]],
  );
});

test("a call with no live desktop fails fast instead of waiting for one", async () => {
  const { sent, peer } = link(false);
  const bridge = new HostModelBridge(peer);
  const events = await drained(bridge.broker(model, {}, {}) as BrokerModelStream);
  assert.deepEqual(
    events.map((event) => event.error.errorMessage),
    ["Desktop model broker is not connected"],
  );
  const vision = { type: "classifier", api: "test", provider: "test", id: "test-vision" };
  const result = (await bridge.broker(vision, {}, undefined, "classify")) as {
    stopReason: string;
    errorMessage: string;
    answers: unknown;
  };
  assert.deepEqual(
    [result.stopReason, result.errorMessage, result.answers],
    ["error", "Desktop model broker is not connected", {}],
  );
  assert.deepEqual(sent, []);
});
