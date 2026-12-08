import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEditToolDefinition, SessionManager } from "@earendil-works/pi-coding-agent";
import { PiRuntime } from "../src/core/agent/pi-runtime.js";
import { sessionModifiedAt } from "../src/core/graph/graph-files.js";
import {
  projectSession,
  SNAPSHOT_TURN_LIMIT,
  SNAPSHOT_WINDOW_BYTES,
  summarizeSession,
  windowEntries,
} from "../src/shared/session.js";
import type { RawSessionEntry } from "../src/shared/types.js";
import { buildSession, writeSession } from "./perf-corpus.js";

for (const turns of [100, 1000, 4000])
  test(`SDK append and invalidation match a cold projection at ${turns} turns`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pix-append-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "session.jsonl");
    writeSession(file, buildSession(turns, dir, "judge"));
    const manager = SessionManager.open(file, dir);
    const session = { sessionManager: manager, sessionId: "judge", sessionFile: file };
    const runtime = new PiRuntime(
      dir,
      dir,
      () => {},
      async () => {},
    );
    runtime.runtime = { session };
    function check(step: string) {
      const snap = runtime.snapshot();
      // No object or weak-map caches shared between the reference and the subject.
      const entries = structuredClone(manager.getEntries()) as unknown as RawSessionEntry[];
      const leaf = manager.getLeafId();
      const full = projectSession(entries, leaf);
      const page = windowEntries(entries, leaf, SNAPSHOT_TURN_LIMIT, SNAPSHOT_WINDOW_BYTES);
      const ids = new Set(page.entries.map((e) => e.id));
      assert.deepStrictEqual(runtime["projectionCache"]!.history.projection, full, step + ": full");
      assert.deepStrictEqual(
        snap,
        {
          session: {
            ...summarizeSession(
              file,
              manager.getHeader() as unknown as Record<string, unknown>,
              entries,
              sessionModifiedAt(file, entries.at(-1)!.timestamp),
            ),
            id: session.sessionId,
            name: manager.getSessionName(),
            cwd: manager.getCwd(),
          },
          entries: [...page.entries, ...entries.filter((e) => e.type === "compaction" && !ids.has(e.id))],
          projection: {
            ...full,
            messages: full.messages.filter((m) => ids.has(m.entryId)),
            ...(page.hasEarlier ? { messagesHasEarlier: true } : {}),
          },
          runtime: runtime.state(),
        },
        step + ": snapshot",
      );
    }
    check("open");
    const prior = runtime.snapshot().projection;
    const priorLeaf = prior.leafId;
    const send = (text: string) => manager.appendMessage({ role: "user", content: text, timestamp: 1 });
    const prompt = send("append");
    check("user shifts the 40-turn window");
    assert.equal(prior.leafId, priorLeaf);
    assert.equal(prior.nodes.length, turns);
    manager.appendMessage({
      role: "toolResult",
      toolName: "bash",
      toolCallId: "call-00000",
      content: [{ type: "text", text: "result" }],
      timestamp: 2,
      isError: false,
    });
    check("tool result matches an old call");
    const mid = manager.getEntries()[Math.floor(turns / 2) * 3]!;
    assert.ok(mid.type === "message" && mid.message.role === "user" && Array.isArray(mid.message.content));
    const text = mid.message.content[0]!;
    assert.ok(text.type === "text");
    text.text = "edited in place; same id, entry and message objects";
    // Intentional SDK alias edits must be explicitly admitted; plain appends never import old edits.
    runtime.invalidateProjection();
    send("append after nested edit");
    check("old edit and append in the same snapshot");
    text.text = "another edit, same count and leaf";
    runtime.invalidateProjection();
    check("same shape edit");
    manager.branch(mid.id);
    check("select an older leaf");
    send("sibling branch");
    check("fork");
    manager.branch(prompt);
    check("switch back to original branch");
    manager.appendContextEdit(prompt, null);
    check("SDK context edit");
    manager.setSessionFile(file);
    check("reload changed objects from disk in the same manager");
  });

function attach(manager: SessionManager) {
  const runtime = new PiRuntime(
    manager.getCwd(),
    null,
    () => {},
    async () => {},
  );
  runtime.runtime = { session: { sessionManager: manager, sessionId: manager.getSessionId() } };
  return runtime;
}

function checkWire(runtime: PiRuntime, entries: RawSessionEntry[], leaf: string | null) {
  const snapshot = runtime.snapshot();
  const expected = projectSession(entries, leaf);
  assert.deepStrictEqual(runtime["projectionCache"]!.history.projection, expected);
  const window = windowEntries(entries, leaf, SNAPSHOT_TURN_LIMIT, SNAPSHOT_WINDOW_BYTES);
  const kept = new Set(window.entries.map((e) => e.id));
  assert.deepStrictEqual(snapshot.entries, window.entries);
  assert.deepStrictEqual(snapshot.projection, {
    ...expected,
    messages: expected.messages.filter((m) => kept.has(m.entryId)),
    ...(window.hasEarlier ? { messagesHasEarlier: true } : {}),
  });
}
const independent = (manager: SessionManager) => structuredClone(manager.getEntries()) as unknown as RawSessionEntry[];

test("one SDK append reads neither the whole transcript nor the history-scanning name getter", (t) => {
  const manager = SessionManager.inMemory(process.cwd());
  manager.appendMessage({ role: "user", content: "start", timestamp: 0 });
  manager.appendSessionInfo("named transcript");
  const runtime = attach(manager);
  Object.defineProperty(runtime.runtime.session, "sessionName", { get: () => manager.getSessionName() });
  runtime.snapshot();
  t.mock.method(manager, "getEntries", () => {
    throw Error("append enumerated the SDK transcript");
  });
  t.mock.method(manager, "getSessionName", () => {
    throw Error("append scanned for session_info");
  });
  const leaf = manager.appendMessage({ role: "user", content: "next", timestamp: 1 });
  const snapshot = runtime.snapshot();
  assert.equal(snapshot.projection.leafId, leaf);
  assert.equal(snapshot.session.name, "named transcript");
  assert.equal(snapshot.runtime.sessionName, "named transcript");
});

test("SDK edit.prepareArguments mutates its appended call, not the admitted wire", () => {
  const manager = SessionManager.inMemory(process.cwd());
  manager.appendMessage({ role: "user", content: "edit", timestamp: 0 });
  const runtime = attach(manager);
  runtime.snapshot();
  const args = { path: "example", edits: '[{"oldText":"old","newText":"new"}]', nested: { tags: ["one"] } };
  const id = manager.appendMessage({
    role: "assistant",
    api: "anthropic-messages",
    provider: "test",
    model: "test",
    content: [{ type: "toolCall", id: "call", name: "edit", arguments: args }],
    timestamp: 1,
    stopReason: "toolUse",
    usage: {
      input: 1,
      output: 2,
      totalTokens: 3,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const pristine = independent(manager);
  const published = runtime.snapshot();
  createEditToolDefinition(process.cwd()).prepareArguments!(args);
  assert.ok(Array.isArray(args.edits), "real SDK writer ran");
  args.nested.tags.push("two");
  assert.deepStrictEqual(published.entries, pristine, "SDK normalization changed a previously published wire entry");
  const wire = published.entries.at(-1)!.message as { content: [{ arguments: typeof args }]; usage: { cost: object } };
  for (const value of [
    wire,
    wire.content,
    wire.content[0],
    wire.content[0].arguments,
    wire.content[0].arguments.nested.tags,
    wire.usage.cost,
  ])
    assert.ok(Object.isFrozen(value));
  checkWire(runtime, pristine, id);
  runtime.invalidateProjection();
  checkWire(runtime, independent(manager), id);
  assert.deepStrictEqual(published.entries, pristine);
  const part = { type: "text" as const, text: "tool result" };
  const tool = manager.appendMessage({
    role: "toolResult",
    toolName: "edit",
    toolCallId: "call",
    content: [part],
    timestamp: 2,
    isError: false,
  });
  const admitted = independent(manager);
  checkWire(runtime, admitted, tool);
  part.text = "modified result";
  checkWire(runtime, admitted, tool);
  runtime.invalidateProjection();
  checkWire(runtime, independent(manager), tool);
});

test("an old wire title changes only on explicit import, not on append or leaf switch", () => {
  const manager = SessionManager.inMemory(process.cwd());
  const first = manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "original title" }],
    timestamp: 0,
  });
  for (let i = 1; i <= 60; i++) manager.appendMessage({ role: "user", content: `turn ${i}`, timestamp: i });
  const original = independent(manager);
  const runtime = attach(manager);
  const old = runtime.snapshot();
  assert.ok(!old.entries.some((e) => e.id === first));
  const alias = manager.getEntry(first)!;
  assert.ok(
    alias.type === "message" &&
      alias.message.role === "user" &&
      Array.isArray(alias.message.content) &&
      alias.message.content[0]?.type === "text",
  );
  alias.message.content[0].text = "edited in the middle";
  const next = manager.appendMessage({ role: "user", content: "next", timestamp: 61 });
  original.push(independent(manager).at(-1)!);
  assert.equal(
    runtime.snapshot().projection.nodes[0]!.title,
    "original title",
    "ordinary append reimported an old SDK alias",
  );
  checkWire(runtime, original, next);
  // A retroactive record, a batched suffix and navigation before the read all
  // require a cold projector, but none authorizes importing the old SDK edit.
  manager.appendLabelChange(first, "root");
  manager.appendMessage({ role: "user", content: "sibling", timestamp: 62 });
  original.push(...independent(manager).slice(original.length));
  manager.branch(first);
  checkWire(runtime, original, first);
  runtime.invalidateProjection();
  checkWire(runtime, independent(manager), first);
  assert.equal(runtime.snapshot().projection.nodes[0]!.title, "edited in the middle");
  assert.equal(old.projection.nodes[0]!.title, "original title");
});
