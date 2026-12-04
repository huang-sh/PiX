import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PendingRequests } from "../src/core/pending-requests.js";

test("a request settles with the reply to the id it was sent with, and only once", async () => {
  const replies = new PendingRequests((sequence) => `pix-${sequence}`);
  const sent: string[] = [];
  const first = replies.request<string>((id) => sent.push(id));
  const second = replies.request<number>((id) => sent.push(id));
  assert.deepEqual(sent, ["pix-1", "pix-2"], "ids are unique per connection and follow their protocol's naming");
  assert.equal(replies.resolve("pix-2", 7), true);
  assert.equal(replies.reject("pix-2", new Error("late")), false, "a request settles only once");
  assert.equal(replies.reject("pix-1", new Error("failed")), true);
  assert.equal(replies.resolve("unknown", 1), false, "a reply nobody waits for is dropped");
  const outcome = (promise: Promise<unknown>) =>
    promise.then(
      (value) => ({ value }),
      (error) => ({ error: error.message }),
    );
  assert.deepEqual(await Promise.all([first, second].map(outcome)), [{ error: "failed" }, { value: 7 }]);
});

test("a timeout rejects only its own request and a late reply finds it closed", async () => {
  const replies = new PendingRequests();
  let timedOut = "";
  const request = replies.request<void>(
    (id) => {
      timedOut = id;
    },
    { ms: 10, message: "Pixie command timed out" },
  );
  const other = replies.request((id) => assert.notEqual(id, timedOut));
  await assert.rejects(request, /^Error: Pixie command timed out$/u);
  assert.equal(replies.resolve(timedOut, undefined), false, "the timed-out request is already closed");
  assert.equal(replies.resolve("2", undefined), true);
  await other;
});

test("a send that throws fails its request at once instead of leaving it to time out", async () => {
  const replies = new PendingRequests();
  await assert.rejects(
    replies.request(
      () => {
        throw new Error("channel closed");
      },
      { ms: 60_000, message: "timed out" },
    ),
    /^Error: channel closed$/u,
  );
  await assert.rejects(
    replies.request(() => {
      throw "plain text";
    }),
    /^Error: plain text$/u,
  );
});

test("a disconnect fails every open request with the same error and closes them", async () => {
  const replies = new PendingRequests();
  const requests = [1, 2, 3].map(() => replies.request(() => {}, { ms: 60_000, message: "timed out" }));
  replies.fail(new Error("Desktop client disconnected"));
  for (const request of requests) await assert.rejects(request, /^Error: Desktop client disconnected$/u);
  assert.equal(replies.resolve("2", undefined), false, "failed requests are closed, not left for a late reply");
});

test("a settled request leaves no timer behind to keep its process alive", async () => {
  // A surviving 60 s timer would hold this child open long past its last line.
  const module = new URL("../src/core/pending-requests.js", import.meta.url).href;
  const script = `
    const { PendingRequests } = await import(process.argv[1]);
    const replies = new PendingRequests();
    const slow = replies.request(() => {}, { ms: 60000, message: "timed out" });
    const other = replies.request(() => {}, { ms: 60000, message: "timed out" });
    replies.resolve("2", undefined);
    replies.fail(new Error("closed"));
    await Promise.allSettled([slow, other]);
    console.log("settled");`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, module], {
    timeout: 10_000,
  });
  assert.equal(stdout.trim(), "settled");
});
