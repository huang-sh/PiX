import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSession, writeSession } from "./perf-corpus.js";
import { stubSessionRuntime } from "./perf-runtime.js";
import {
  assertSameProjection,
  bundleSize,
  firstDifference,
  oracleBundle,
  projectionCase,
  wireProjection,
} from "./session-oracle.js";
import { SNAPSHOT_TURN_LIMIT, SNAPSHOT_WINDOW_BYTES, windowEntries } from "../src/shared/session.js";
import type { RawSessionEntry } from "../src/shared/types.js";

const CWD = join(tmpdir(), "pix-perf-oracle");

/** The corpus generator's session, plus a fork: the last turn gets a second
 * assistant reply and a follow-up turn, and the leaf moves onto that branch. */
function forkedSession(turns: number) {
  const session = buildSession(turns, CWD, `oracle-fork-${turns}`);
  const forkAt = Math.floor(turns / 2);
  const branchParent = `r${String(forkAt).padStart(5, "0")}`;
  const keep = session.entries.findIndex((entry) => entry.id === branchParent) + 1;
  const forked: RawSessionEntry[] = session.entries.slice(0, keep);
  forked.push({
    type: "message",
    id: "fork-user",
    parentId: branchParent,
    timestamp: "2026-01-02T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "fork: what did that check change?" }] },
  });
  forked.push({
    type: "message",
    id: "fork-assistant",
    parentId: "fork-user",
    timestamp: "2026-01-02T00:00:01.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "It changed the cache key only." }] },
  });
  return { header: session.header, entries: forked, leaf: "fork-assistant" };
}

test("the oracle passes on identical inputs", () => {
  for (const turns of [100, 1000]) {
    const baseline = buildSession(turns, CWD, `oracle-${turns}`);
    const leaf = baseline.entries.at(-1)!.id;
    const left = projectionCase("baseline", baseline.entries, leaf);
    const right = projectionCase("generated again", baseline.entries, leaf);
    assert.doesNotThrow(() => assertSameProjection(left, right));
    const size = bundleSize(oracleBundle(left));
    assert.equal(size.nodes, turns, "one node per turn");
    assert.equal(size.messages, turns * 3, "prompt, reply and tool result per turn");
    assert.ok(size.payloadBytes > 0, "the wire payload is not empty");
  }
  const forked = forkedSession(60);
  const left = projectionCase("forked", forked.entries, forked.leaf);
  assert.doesNotThrow(() => assertSameProjection(left, projectionCase("forked again", forked.entries, forked.leaf)));
  const size = bundleSize(oracleBundle(left));
  assert.equal(size.nodes, 32, "the fork adds one node beside the trunk's 31");
  assert.equal(size.messages, 31 * 3 + 2, "only the active branch's messages cross the wire");
});

test("the oracle fails on one mutated field and prints its path", () => {
  const turns = 100;
  const session = buildSession(turns, CWD, `oracle-mutation-${turns}`);
  const leaf = session.entries.at(-1)!.id;
  const baseline = projectionCase("baseline", session.entries, leaf);
  // Inside the last 40 turns, so the mutation also reaches the wire window.
  const turn = 90;
  const mutate = (rewrite: (text: string) => string) => {
    const mutated = structuredClone(session.entries) as RawSessionEntry[];
    const reply = mutated[turn * 3 + 1]!.message as { content: Array<{ type: string; text?: string }> };
    const part = reply.content[0]!;
    assert.equal(part.type, "text");
    part.text = rewrite(part.text!);
    return projectionCase("one reply field mutated", mutated, leaf);
  };
  const failureOf = (candidate: ReturnType<typeof mutate>) => {
    try {
      assertSameProjection(baseline, candidate);
    } catch (error) {
      return error as Error;
    }
    throw new Error("a single mutated field passed the oracle");
  };
  // A change at the head of the reply reaches the node's preview.
  const preview = failureOf(mutate((text) => `MUTATED ${text}`));
  console.log(`negative control (node preview): ${preview.message}`);
  assert.match(preview.message, /differ at \$\.nodes\[90\]\.preview:/, "the path names the turn and field");
  assert.match(preview.message, /MUTATED/, "the diff prints the mutated value");
  // A change at the tail is invisible to the 150-character preview but must
  // still fail on the message text, which is what the chat renders.
  const candidate = mutate((text) => `${text} (mutated)`);
  const message = failureOf(candidate);
  console.log(`negative control (message text): ${message.message}`);
  assert.match(message.message, /differ at \$\.messages\[\d+\]\.text:/);
  assert.match(message.message, /\(mutated\)/);
  // The payload comparison alone catches it too: the wire would have shipped the change.
  const difference = firstDifference(oracleBundle(baseline).payload, oracleBundle(candidate).payload, "$.payload");
  assert.ok(difference, "the outgoing payload differs");
  assert.match(difference.path, /^\$\.payload\.messages\[\d+\]\.text$/);
});

test("the oracle fails on one rewired parent, not only on text", () => {
  const session = buildSession(40, CWD, "oracle-structure-40");
  const leaf = session.entries.at(-1)!.id;
  const mutated = structuredClone(session.entries) as RawSessionEntry[];
  // Re-parent one reply onto the previous turn: the branch shape changes while
  // every message body stays byte-identical.
  const moved = mutated[3 * 10 + 1]!;
  assert.equal(moved.type, "message");
  assert.equal(moved.parentId, "u00010");
  moved.parentId = "u00009";
  let failure: Error | undefined;
  try {
    assertSameProjection(
      projectionCase("baseline", session.entries, leaf),
      projectionCase("parent mutated", mutated, leaf),
    );
  } catch (error) {
    failure = error as Error;
  }
  assert.ok(failure, "a rewired entry must fail the oracle");
  console.log(`negative control (structure): ${failure.message}`);
  assert.match(failure.message, /differ at \$\./);
});

test("the oracle's payload is the snapshot the runtime actually sends", () => {
  for (const turns of [100, 1000]) {
    const session = buildSession(turns, CWD, `oracle-wire-${turns}`);
    const leaf = session.entries.at(-1)!.id;
    const stub = stubSessionRuntime(session.entries, session.header, CWD);
    const snapshot = stub.snapshot();
    const oracle = oracleBundle(projectionCase("corpus", session.entries, leaf));
    // Live objects first: the wire projection the oracle builds must be the
    // object the runtime caches, key for key and undefined value for undefined.
    assert.equal(
      firstDifference(wireProjection(session.entries, leaf), snapshot.projection, "$.payload"),
      undefined,
      "the oracle's wire projection must equal PiRuntime.snapshot().projection",
    );
    // Then the serialized form the desktop receives.
    assert.equal(
      firstDifference(JSON.parse(JSON.stringify(snapshot.projection)), oracle.payload, "$.payload"),
      undefined,
      "the serialized payload must match the oracle's",
    );
    assert.equal(firstDifference(oracle.nodes, snapshot.projection.nodes, "$.nodes"), undefined);
    assert.equal(firstDifference(oracle.edges, snapshot.projection.edges, "$.edges"), undefined);
    // The window is the same list of entries the snapshot ships.
    assert.deepEqual(
      snapshot.entries.map((entry) => entry.id),
      windowEntries(session.entries, leaf, SNAPSHOT_TURN_LIMIT, SNAPSHOT_WINDOW_BYTES).entries.map((entry) => entry.id),
      "the snapshot's entry window is the projection's window",
    );
  }
});

test("a written corpus file projects exactly like the entries that wrote it", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-perf-corpus-"));
  try {
    const session = buildSession(60, CWD, "oracle-file-60");
    const written = writeSession(join(dir, "session.jsonl"), session);
    const leaf = written.entries.at(-1)!.id;
    assert.doesNotThrow(() =>
      assertSameProjection(
        projectionCase("in memory", session.entries, leaf),
        projectionCase("read back from disk", written.entries, leaf),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
