import test from "node:test";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { GraphFiles, type BranchRecord } from "../src/core/graph/graph-files.js";
import { durableWrite } from "../src/core/durable-write.js";
import { encodeSession, parseStrict, readStrict, type SessionData } from "../src/core/session/session-codec.js";
import { PROMPT_DISPLAY_CUSTOM_TYPE } from "../src/shared/types.js";

const header = { type: "session", version: 3, id: "test", cwd: "/test", timestamp: "2026-01-01" };
const user = (id: string, parentId: string | null) => ({
  type: "message",
  id,
  parentId,
  timestamp: "2026-01-01",
  message: { role: "user", content: id, timestamp: 1 },
});
const initial: SessionData = { header, entries: [user("root", null)] };
function record(id: string, parent = "main", fork = "root"): BranchRecord {
  return {
    id,
    parentId: parent,
    forkEntryId: fork,
    requestId: id,
    request: { text: id },
    inherited: { root: "root" },
    header: { ...header, id },
    baseline: initial.entries,
    runId: id,
    status: "idle",
  };
}

test("permanent deletion prunes branch sources, checkpoints, requests and backups without changing siblings", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-delete-files-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    durableWrite(graph.main, encodeSession(initial));
    const a = record("A");
    const aData = {
      header: a.header,
      entries: [...initial.entries, user("keep", "root"), user("DELETE_SECRET", "keep")],
    };
    graph.create(a, aData);
    graph.save(a);
    const b = record("B", "A", "A:DELETE_SECRET");
    b.baseline = aData.entries;
    b.inherited = { root: "root", keep: "A:keep", DELETE_SECRET: "A:DELETE_SECRET" };
    graph.create(b, { header: b.header, entries: [...aData.entries, user("child", "DELETE_SECRET")] });
    const sibling = record("sibling");
    graph.create(sibling, { header: sibling.header, entries: [...initial.entries, user("other", "root")] });
    const siblingBefore = readFileSync(graph.path("sibling"), "utf8");
    durableWrite(
      join(graph.dir, "request-removed.json"),
      JSON.stringify({ branchId: "A", text: "DELETE_SECRET", state: "settled" }),
    );
    durableWrite(
      join(graph.dir, "request-queued.json"),
      JSON.stringify({
        requestId: "queued",
        branchId: "A",
        nodeId: "turn:A:keep",
        text: "still wanted",
        state: "queued",
      }),
    );
    durableWrite(
      join(graph.dir, "request-prepared.json"),
      JSON.stringify({
        requestId: "prepared",
        branchId: "A",
        nodeId: "turn:A:keep",
        text: "unfinished",
        state: "prepared",
      }),
    );
    durableWrite(
      join(graph.dir, "request-deleted-input.json"),
      JSON.stringify({
        requestId: "deleted-input",
        branchId: "A",
        nodeId: "turn:A:keep",
        text: "DELETE_SECRET",
        state: "prepared",
      }),
    );
    durableWrite(`${graph.path("A")}.recovered`, encodeSession(aData));
    graph.deleteNode("A:DELETE_SECRET", "root");
    graph.records.clear();
    graph.load();
    assert.equal(graph.records.has("B"), false);
    assert.deepEqual(
      graph.candidate(initial).entries.map((e) => e.id),
      ["root", "A:keep", "sibling:other"],
    );
    assert.equal(readFileSync(graph.path("sibling"), "utf8"), siblingBefore);
    for (const name of readdirSync(graph.dir))
      assert.ok(!readFileSync(join(graph.dir, name), "utf8").includes("DELETE_SECRET"), name);
    assert.equal(existsSync(join(graph.dir, "delete-pending.json")), false);
    assert.deepEqual(JSON.parse(readFileSync(join(graph.dir, "request-removed.json"), "utf8")), {
      requestId: "removed",
      state: "settled",
    });
    assert.deepEqual(JSON.parse(readFileSync(join(graph.dir, "request-deleted-input.json"), "utf8")), {
      requestId: "deleted-input",
      state: "cancelled",
    });
    assert.deepEqual(graph.recoveredInputs.map((input) => input.text).sort(), ["still wanted", "unfinished"].sort());
    graph.deleteNode("root", "root");
    graph.records.clear();
    graph.load();
    assert.equal(graph.records.size, 0);
    assert.equal(graph.leafId, null);
    assert.deepEqual(parseStrict(readFileSync(graph.main, "utf8")).entries, []);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting an image turn removes its parent display marker and sanitizes the original-input receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-delete-image-display-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  const image = { type: "image", mimeType: "image/png", data: "b3JpZ2luYWw=" };
  const normalizedImage = { ...image, data: "cmVzaXplZA==" };
  try {
    graph.acquire();
    durableWrite(
      graph.main,
      encodeSession({
        header,
        entries: [
          {
            type: "custom",
            id: "display",
            parentId: null,
            timestamp: "2026-01-01",
            customType: PROMPT_DISPLAY_CUSTOM_TYPE,
            data: { text: "检查截图", requestId: "image" },
          },
          {
            type: "message",
            id: "image",
            parentId: "display",
            timestamp: "2026-01-01",
            message: {
              role: "user",
              content: [{ type: "text", text: "model-only coordinate hint" }, normalizedImage],
              timestamp: 1,
            },
          },
          {
            type: "message",
            id: "assistant",
            parentId: "image",
            timestamp: "2026-01-01",
            message: fauxAssistantMessage("done"),
          },
        ],
      }),
    );
    durableWrite(
      join(graph.dir, "request-image.json"),
      JSON.stringify({ requestId: "image", state: "prepared", nodeId: null, text: "检查截图", images: [image] }),
    );

    assert.equal(graph.deleteNode("image", "assistant"), null);
    assert.deepEqual(readStrict(graph.main).entries, []);
    assert.deepEqual(JSON.parse(readFileSync(join(graph.dir, "request-image.json"), "utf8")), {
      requestId: "image",
      state: "cancelled",
    });
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an interrupted deletion finishes on load and rejects paths outside its graph", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-delete-recovery-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    durableWrite(graph.main, encodeSession(initial));
    graph.create(record("A"), { header, entries: [...initial.entries, user("child", "root")] });
    const writes = { main: encodeSession({ header, entries: [] }), "cursor.json": '{"leafId":null}\n' };
    const removes = readdirSync(graph.dir).filter((name) => name.startsWith("A.jsonl"));
    durableWrite(join(graph.dir, "delete-pending.json"), JSON.stringify({ writes, removes }));
    graph.records.clear();
    graph.load();
    assert.deepEqual(parseStrict(readFileSync(graph.main, "utf8")).entries, []);
    assert.equal(graph.records.size, 0);
    assert.equal(graph.leafId, null);
    durableWrite(
      join(graph.dir, "delete-pending.json"),
      JSON.stringify({ writes: { "../outside": "bad" }, removes: [] }),
    );
    assert.throws(() => graph.finishDeletion(), /Invalid node deletion journal/);
    assert.equal(existsSync(join(dir, "outside")), false);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting a main-tree fork removes dangling metadata while preserving the sibling conversation", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-delete-metadata-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    const data: SessionData = {
      header,
      entries: [
        ...initial.entries,
        user("remove", "root"),
        { type: "label", id: "label", parentId: "root", timestamp: "now", targetId: "remove", label: "deleted label" },
        {
          type: "branch_summary",
          id: "summary",
          parentId: "label",
          timestamp: "now",
          fromId: "remove",
          summary: "deleted summary",
        },
        {
          type: "context_edit",
          id: "edit",
          parentId: "summary",
          timestamp: "now",
          targetId: "remove",
          replacement: { content: "deleted replacement" },
        },
        user("keep", "edit"),
      ],
    };
    durableWrite(graph.main, encodeSession(data));
    graph.deleteNode("remove", "keep");
    const kept = parseStrict(readFileSync(graph.main, "utf8"));
    assert.deepEqual(
      kept.entries.map((e) => [e.id, e.parentId]),
      [
        ["root", null],
        ["keep", "root"],
      ],
    );
    const brokenReference: SessionData = {
      header,
      entries: [
        ...initial.entries,
        user("remove", "root"),
        {
          type: "compaction",
          id: "compact",
          parentId: "root",
          timestamp: "now",
          firstKeptEntryId: "remove",
          summary: "context",
        },
      ],
    };
    const original = encodeSession(brokenReference);
    durableWrite(graph.main, original);
    assert.throws(() => graph.deleteNode("remove", "compact"), /retained compaction/);
    assert.equal(readFileSync(graph.main, "utf8"), original);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("deleting a fork point reparents a surviving branch without breaking its parent links", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-fork-reparent-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    durableWrite(graph.main, encodeSession(initial));
    const a = record("A");
    const at = user("t1", "root");
    graph.create(a, { header: a.header, entries: [...initial.entries, at, user("t2", "t1")] });
    graph.save(a);
    // B forked from A at t1 and also holds a turn off the inherited root, so it
    // outlives the fork point.
    const b = {
      ...record("B", "A", "A:t1"),
      baseline: [...initial.entries, at],
      inherited: { root: "root", t1: "A:t1" },
    };
    graph.create(b, { header: b.header, entries: [...b.baseline, user("b1", "t1"), user("b2", "root")] });
    graph.save(b);
    graph.deleteNode("A:t1", "root");
    graph.records.clear();
    graph.load();
    assert.deepEqual(graph.recoveryMessages, [], "a rewritten record still satisfies the inherited invariants");
    assert.equal(graph.records.has("A"), false);
    assert.equal(graph.records.get("B")?.forkEntryId, "root", "the fork point reparented to the surviving ancestor");
    assert.deepEqual(graph.records.get("B")?.inherited, { root: "root" });
    // Every merged parent link resolves inside the merged graph, or names no parent.
    const entries = new Map(readStrict(graph.main).entries.map((entry) => [entry.id, entry]));
    for (const record of graph.records.values())
      for (const entry of graph.delta(record, readStrict(graph.path(record.id)))) entries.set(entry.id, entry);
    for (const entry of entries.values())
      assert.ok(!entry.parentId || entries.has(entry.parentId), `${entry.id} points at missing ${entry.parentId}`);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an origin that collapses two entries onto one id is refused instead of corrupting the graph", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-origin-alias-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    durableWrite(graph.main, encodeSession(initial));
    const a = record("A");
    const entries = [...initial.entries, user("t1", "root")];
    graph.create(a, { header: a.header, entries });
    graph.save({ ...a, baseline: entries, inherited: { root: "root", t1: "root" } });
    graph.records.clear();
    graph.load();
    assert.equal(graph.records.has("A"), false);
    assert.ok(graph.recoveryMessages.some((message) => message.includes("A.jsonl.origin.json")));
    assert.equal(readFileSync(graph.path("A"), "utf8"), encodeSession({ header: a.header, entries }));
    assert.equal(readFileSync(graph.main, "utf8"), encodeSession(initial));
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large branches reuse identical history without merging their own rows or accepting changed prefixes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pix-shared-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  mkdirSync(graph.dir);
  const shared = { ...user("root", null), message: { role: "user", content: "中文 🌳\n".repeat(30000) } };
  const state = {
    type: "custom",
    customType: "codemode-store",
    id: "state",
    parentId: "root",
    timestamp: "",
    data: { nested: [1, 2], status: "ready" },
  };
  for (const id of ["left", "right"]) {
    const branch = record(id);
    branch.baseline = [shared, state];
    branch.inherited.state = "state";
    graph.create(branch, { header: branch.header, entries: [shared, state, user("local", "state")] });
  }
  const reopened = new GraphFiles(graph.main);
  reopened.load({ readOnly: true });
  const left = reopened.records.get("left")!,
    right = reopened.records.get("right")!;
  assert.ok(left.baseline[0] === right.baseline[0], "the two snapshots should share the inherited row");
  const source = reopened.readBranch(left);
  assert.deepEqual(source, readStrict(graph.path("left")));
  for (const r of [left, right]) {
    const [own] = reopened.delta(r, reopened.readBranch(r), true);
    assert.equal(own?.id, r.id + ":local");
  }
  const changed = {
    header: left.header,
    entries: [shared, { ...state, data: { nested: [1, 3], status: "ready" } }, user("local", "state")],
  };
  durableWrite(graph.path("left"), encodeSession(changed));
  assert.throws(
    () => reopened.archiveData({ header, entries: [shared, state] }, (r) => reopened.readBranch(r)),
    /baseline changed/,
  );
  const fresh = new GraphFiles(graph.main);
  fresh.load({ readOnly: true });
  assert.throws(() => fresh.delta(fresh.records.get("left")!, changed), /baseline changed/);
  assert.deepEqual(reopened.readBranch(right), readStrict(graph.path("right")));
});

test("large origins preserve strict parsing, backup recovery and older layouts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pix-history-format-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  mkdirSync(graph.dir);
  const r = record("branch");
  r.baseline = [{ ...user("root", null), extra: "x".repeat(300000) }];
  const data = { header: r.header, entries: [...r.baseline, user("next", "root")] };
  graph.create(r, data);
  const origin = graph.path(r.id) + ".origin.json";
  const valid = readFileSync(origin, "utf8");
  const open = () => {
    const loaded = new GraphFiles(graph.main);
    loaded.load({ readOnly: true });
    return loaded;
  };
  durableWrite(origin, JSON.stringify(r, null, 2));
  assert.deepEqual(open().records.get(r.id), r);
  durableWrite(origin + ".bak", valid);
  durableWrite(origin, valid.replace('],"runId":', ',],"runId":'));
  const recovered = open();
  assert.ok(recovered.recoveryMessages.length);
  assert.deepEqual(recovered.records.get(r.id), r);
  durableWrite(origin, valid);
  const loaded = open();
  durableWrite(graph.path(r.id), encodeSession(data) + "{broken\n");
  const rec = loaded.records.get(r.id)!;
  assert.deepEqual(loaded.readBranch(rec, { readOnly: true }), data);
  assert.match(readFileSync(graph.path(r.id), "utf8"), /broken/);
});

test("strict validation rejects malformed lines, duplicates, orphans and dangling references", () => {
  for (const raw of [
    encodeSession(initial) + "{broken\n",
    encodeSession({ header, entries: [user("x", "missing")] }),
    encodeSession({ header, entries: [user("root", null), user("root", null)] }),
    encodeSession({
      header,
      entries: [
        ...initial.entries,
        { type: "compaction", id: "c", parentId: "root", timestamp: "now", firstKeptEntryId: "absent" },
      ],
    }),
    encodeSession({
      header,
      entries: [
        ...initial.entries,
        { type: "context_edit", id: "edit", parentId: "root", timestamp: "now", targetId: "absent", replacement: null },
      ],
    }),
  ])
    assert.throws(() => parseStrict(raw));
});

test("SDK usage and context edits survive branch persistence and export without changing raw history", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-context-edits-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    durableWrite(graph.main, encodeSession(initial));
    const a = record("A");
    const manager = SessionManager.inMemory(dir, undefined, [a.header, ...a.baseline] as any);
    const question = manager.appendMessage({ role: "user", content: "original question", timestamp: 1 });
    const answer = manager.appendMessage(fauxAssistantMessage("original answer"));
    manager.appendContextEdit("root", { content: "branch root" });
    manager.appendContextEdit(question, { content: "edited question" });
    manager.appendContextEdit(answer, null);
    const usage = manager.appendUsage("cache_warm", "faux", "test", fauxAssistantMessage("").usage);
    const data = { header: a.header, entries: manager.getEntries().map((entry) => ({ ...entry })) };
    graph.create(a, data);
    assert.deepEqual(graph.seal(a, data), data);
    graph.records.clear();
    graph.load();
    assert.deepEqual(graph.recoveryMessages, []);
    const exported = graph.candidate(initial);
    const restored = SessionManager.inMemory(dir, undefined, [exported.header, ...exported.entries] as any);
    restored.branch(`A:${usage.id}`);
    assert.deepEqual(restored.buildSessionContext(), manager.buildSessionContext());
    assert.ok(JSON.stringify(restored.buildSessionContext()).includes("edited question"));
    assert.ok(!JSON.stringify(restored.buildSessionContext()).includes("original answer"));
    assert.ok(encodeSession(exported).includes("original answer"));
    restored.branch("root");
    const mainMessage = restored.buildSessionContext().messages[0];
    assert.equal(mainMessage?.role === "user" && mainMessage.content, "root", "branch edits stay off the main branch");
    const compact = manager.appendCompaction("summary only", null, 100);
    const compacted = { header: a.header, entries: manager.getEntries().map((entry) => ({ ...entry })) };
    assert.equal(parseStrict(encodeSession(compacted)).entries.at(-1)?.firstKeptEntryId, compact);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refused replacement leaves no temp file behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-durable-write-"));
  const file = join(dir, "value.json");
  try {
    durableWrite(file, "first\n");
    durableWrite(file, "second\n");
    assert.equal(readFileSync(file, "utf8"), "second\n");
    assert.deepEqual(readdirSync(dir), ["value.json"]);
    // A destination that cannot be replaced reports its own error, not litter.
    rmSync(file);
    mkdirSync(file);
    assert.throws(() => durableWrite(file, "third\n"));
    assert.deepEqual(readdirSync(dir), ["value.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a checkpoint that cannot be refreshed leaves the branch usable", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-checkpoint-locked-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    durableWrite(graph.main, encodeSession(initial));
    const a = record("A");
    const data = { header: a.header, entries: [...initial.entries, user("turn", "root")] };
    // A locked or otherwise unreplaceable checkpoint path must not fail the
    // write that actually carries the conversation.
    mkdirSync(graph.checkpointPath(a.id));
    graph.create(a, data);
    assert.deepEqual(graph.seal(a, data), data);
    assert.equal(readFileSync(graph.path(a.id), "utf8"), encodeSession(data));
    assert.deepEqual(readStrict(graph.path(a.id)), data);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persistence checks use Pi JSON semantics but still reject changed or missing data", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-json-equality-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    const memory: SessionData = {
      header: { ...header, parentSession: undefined },
      entries: [{ ...user("root", null), message: { role: "user", content: "root", optional: undefined } }],
    };
    durableWrite(graph.main, encodeSession(memory));
    graph.sealMain(memory);
    const a = { ...record("A"), header: memory.header, baseline: memory.entries };
    graph.create(a, memory);
    const disk = parseStrict(readFileSync(graph.path("A"), "utf8"));
    assert.deepEqual(graph.delta(a, disk), []);
    assert.deepEqual(graph.seal(a, memory), disk);
    const changed = structuredClone(memory);
    changed.entries[0]!.message = { role: "user", content: "changed" };
    assert.throws(() => graph.delta(a, changed), /baseline changed/);
    assert.throws(() => graph.delta(a, { ...disk, entries: [] }), /baseline changed/);
    assert.throws(() => graph.sealMain(changed), /differs from memory/);
    assert.throws(() => graph.seal(a, changed), /differs from memory/);
    assert.equal(readFileSync(graph.main, "utf8"), encodeSession(memory));
    assert.equal(readFileSync(graph.path("A"), "utf8"), encodeSession(memory));
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("prompt display metadata survives branch export with its target canonicalized", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-prompt-display-export-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    durableWrite(graph.main, encodeSession(initial));
    graph.acquire();
    const a = record("A");
    const data: SessionData = {
      header: a.header,
      entries: [
        ...initial.entries,
        {
          type: "custom",
          id: "display",
          parentId: "root",
          timestamp: "2026-01-01",
          customType: PROMPT_DISPLAY_CUSTOM_TYPE,
          data: { text: "检查截图" },
        },
        user("image", "display"),
        user("legacy-image", "image"),
        {
          type: "custom",
          id: "legacy-display",
          parentId: "legacy-image",
          timestamp: "2026-01-01",
          customType: PROMPT_DISPLAY_CUSTOM_TYPE,
          data: { targetId: "legacy-image", text: "旧版截图" },
        },
      ],
    };
    graph.create(a, data);
    const exported = graph.candidate(initial);
    const display = exported.entries.find((entry) => entry.id === "A:display");
    assert.equal(display?.parentId, "root");
    assert.equal(exported.entries.find((entry) => entry.id === "A:image")?.parentId, "A:display");
    const legacyDisplay = exported.entries.find((entry) => entry.id === "A:legacy-display");
    assert.equal((legacyDisplay?.data as { targetId?: string })?.targetId, "A:legacy-image");
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nested branches export in dependency order without modifying any source", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-archive-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    durableWrite(graph.main, encodeSession(initial));
    graph.acquire();
    const a = record("A");
    const aData = { header: a.header, entries: [...initial.entries, user("a", "root")] };
    const b = record("B", "A", "A:a");
    b.baseline = aData.entries;
    b.inherited = { root: "root", a: "A:a" };
    const bData = { header: b.header, entries: [...aData.entries, user("b", "a")] };
    graph.create(b, bData);
    graph.create(a, aData);
    const merged = graph.candidate(initial);
    assert.deepEqual(
      merged.entries.map((e) => [e.id, e.parentId]),
      [
        ["root", null],
        ["A:a", "root"],
        ["B:b", "A:a"],
      ],
    );
    assert.deepEqual(graph.candidate(merged), merged);
    assert.equal(readFileSync(graph.main, "utf8"), encodeSession(initial));
    assert.equal(
      SessionManager.inMemory(dir, undefined, [merged.header as any, ...(merged.entries as any)]).getTree().length,
      1,
    );
    assert.equal(readFileSync(graph.path("B"), "utf8"), encodeSession(bData));
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("corrupt checkpoint does not modify main or stop an independent branch", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-bad-branch-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    durableWrite(graph.main, encodeSession(initial));
    for (const id of ["bad", "good"])
      graph.create(record(id), { header, entries: [...initial.entries, user("child", "root")] });
    writeFileSync(graph.checkpointPath("bad"), "broken");
    assert.throws(() => graph.candidate(initial), /Cannot export branch bad/);
    assert.equal(readFileSync(graph.main, "utf8"), encodeSession(initial));
    durableWrite(
      graph.checkpointPath("bad"),
      encodeSession({ header, entries: [...initial.entries, user("child", "root")] }),
    );
    assert.ok(graph.candidate(initial).entries.some((e) => e.id === "bad:child"));
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("damaged origin metadata is restored from its backup without changing main", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-origin-recovery-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    durableWrite(graph.main, encodeSession(initial));
    const a = record("A");
    graph.create(a, { header: a.header, entries: initial.entries });
    graph.save(a);
    writeFileSync(`${graph.path("A")}.origin.json`, "broken");
    graph.load();
    assert.equal(graph.records.get("A")?.forkEntryId, "root");
    assert.ok(graph.recoveryMessages.length);
    assert.equal(readFileSync(graph.main, "utf8"), encodeSession(initial));
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restart restores prepared branches and unfinished inputs without replaying work", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-prepared-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    durableWrite(graph.main, encodeSession(initial));
    const a = { ...record("A"), status: "prepared" as const };
    graph.save(a); // Crash before creating the source file or invoking Pi.
    durableWrite(
      join(graph.dir, "request-A.json"),
      JSON.stringify({ requestId: "A", text: "saved input", state: "prepared" }),
    );
    graph.load();
    assert.ok(existsSync(graph.path("A")));
    assert.equal(graph.records.get("A")?.status, "interrupted");
    assert.equal(graph.recoveredInputs[0]?.text, "saved input");
    assert.deepEqual(parseStrict(readFileSync(graph.path("A"), "utf8")).entries, initial.entries);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing branch origins recover from backup or remain explicitly unavailable instead of disappearing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-missing-origin-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    durableWrite(graph.main, encodeSession(initial));
    const a = record("A");
    graph.create(a, { header: a.header, entries: [...initial.entries, user("child", "root")] });
    graph.save(a);
    const origin = `${graph.path("A")}.origin.json`;
    rmSync(origin);
    const recovered = new GraphFiles(graph.main);
    recovered.load();
    assert.equal(recovered.records.has("A"), true);
    assert.deepEqual(recovered.unavailableBranchMetadata, []);
    assert.ok(existsSync(origin));

    rmSync(origin);
    rmSync(`${origin}.bak`);
    for (const checkpointOnly of [false, true]) {
      if (checkpointOnly) rmSync(graph.path("A"));
      const unavailable = new GraphFiles(graph.main);
      unavailable.load({ readOnly: true });
      assert.equal(unavailable.records.has("A"), false);
      assert.deepEqual(unavailable.unavailableBranchMetadata, ["A.jsonl.origin.json"]);
      assert.ok(existsSync(graph.checkpointPath("A")));
    }
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main tail recovery and SDK legacy migration retain originals; structural damage is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-main-recovery-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  const migrate = (entries: unknown[]) => {
    const manager = SessionManager.inMemory(dir, undefined, entries as any);
    return { header: manager.getHeader() as any, entries: manager.getEntries() as any };
  };
  try {
    graph.acquire();
    const damaged = encodeSession(initial) + '{"type":"message"';
    durableWrite(graph.main, damaged);
    assert.deepEqual(graph.readMain(migrate), initial);
    assert.equal(
      readFileSync(
        join(
          graph.dir,
          readdirSync(graph.dir).find((n) => n.startsWith("main-damaged-"))!,
        ),
        "utf8",
      ),
      damaged,
    );
    durableWrite(graph.main, encodeSession({ header: { ...header, version: 2 }, entries: initial.entries }));
    assert.equal(graph.readMain(migrate).header.version, 3);
    const orphan = encodeSession({ header, entries: [...initial.entries, user("bad", "absent")] });
    durableWrite(graph.main, orphan);
    assert.throws(() => graph.readMain(migrate), /Missing/);
    assert.equal(readFileSync(graph.main, "utf8"), orphan);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recovering a damaged branch never rewrites its original", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-tail-recovery-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    const a = record("A");
    graph.create(a, initial);
    const damaged = encodeSession(initial) + '{"type":"message"';
    durableWrite(graph.path("A"), damaged);
    assert.deepEqual(graph.readBranch(a), initial);
    assert.equal(readFileSync(graph.path("A"), "utf8"), damaged);
    assert.ok(existsSync(`${graph.path("A")}.recovered`));
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tree ownership is exclusive and released sessions can reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-directory-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    graph.create(record("A"), initial);
    const original = readFileSync(graph.path("A"), "utf8");
    assert.throws(() => new GraphFiles(graph.main).acquire(), /already open/);
    graph.release();
    graph.acquire();
    graph.load();
    assert.ok(graph.dir.endsWith(".pix-tree"));
    assert.equal(readFileSync(graph.path("A"), "utf8"), original);
    assert.throws(() => new GraphFiles(graph.main).acquire(), /already open/);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a foreign-host lock explains recovery, stays intact, and an independent copy can reopen after removing it", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-lock-foreign-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    mkdirSync(graph.dir, { recursive: true });
    durableWrite(graph.main, encodeSession(initial));
    const file = join(graph.dir, "owner.json");
    const host = `${hostname()}-other`;
    const lock = JSON.stringify({ pid: process.pid, host });
    writeFileSync(file, lock);
    assert.throws(
      () => graph.acquire(),
      (error: Error) => {
        assert.ok(error.message.includes(host));
        assert.ok(error.message.includes(hostname()));
        assert.ok(error.message.includes(file));
        assert.match(error.message, /shared.*close.*owning computer/);
        assert.match(error.message, /independent copy.*remove only.*copied lock file/);
        return true;
      },
    );
    assert.equal(readFileSync(file, "utf8"), lock);
    rmSync(file);
    graph.acquire();
    assert.equal(JSON.parse(readFileSync(file, "utf8")).host, hostname());
    assert.deepEqual(readStrict(graph.main), initial);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stale lock whose pid was recycled by an unrelated process is taken over", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-lock-recycled-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    // A live process that is not Pi: whatever sleeper the platform gives us.
    const holder =
      process.platform === "win32"
        ? spawn("ping", ["-n", "30", "127.0.0.1"], { windowsHide: true })
        : spawn("sh", ["-c", "sleep 30"]);
    try {
      mkdirSync(graph.dir, { recursive: true });
      writeFileSync(join(graph.dir, "owner.json"), JSON.stringify({ pid: holder.pid, host: hostname() }));
      // The recycled holder must not keep the session hostage.
      graph.acquire();
    } finally {
      holder.kill();
    }
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a corrupt or shapeless lock guards nothing and is replaced", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-lock-corrupt-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    mkdirSync(graph.dir, { recursive: true });
    writeFileSync(join(graph.dir, "owner.json"), "{not json");
    graph.acquire();
    graph.release();
    writeFileSync(join(graph.dir, "owner.json"), JSON.stringify({ host: hostname() }));
    graph.acquire();
    graph.release();
    writeFileSync(join(graph.dir, "owner.json"), JSON.stringify({ pid: "not-a-pid", host: hostname() }));
    graph.acquire();
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive follows a fork at extension state without relaxing source validation or export", () => {
  const graph = new GraphFiles("/test/main.jsonl");
  const parent = record("A");
  const state = {
    type: "custom",
    customType: "codemode-store",
    id: "state",
    parentId: "root",
    timestamp: "",
    data: { key: 1 },
  };
  const branch = { header: parent.header, entries: [...initial.entries, state] };
  const child = record("B", "A", "A:state");
  child.baseline = branch.entries;
  child.inherited = { root: "root", state: "A:state" };
  graph.records.set(child.id, child);
  graph.records.set(parent.id, parent);
  const fork = { header: child.header, entries: [...branch.entries, user("next", "state")] };
  const result = graph.archiveData(initial, (record) => (record === parent ? branch : fork));
  assert.equal(result.entries.at(-1)?.id, "B:next");
  assert.equal(result.entries.at(-1)?.parentId, "A:state");
  assert.throws(
    () =>
      graph.candidate(
        initial,
        new Map([
          ["A", branch],
          ["B", fork],
        ]),
      ),
    /compatible export adapter/,
  );
  const changed = { ...fork, entries: [initial.entries[0]!, { ...state, data: { key: 2 } }] };
  assert.throws(
    () => graph.archiveData(initial, (record) => (record === parent ? branch : changed)),
    /baseline changed/,
  );
  graph.records.delete(parent.id);
  assert.throws(() => graph.archiveData(initial, () => fork), /Missing archive sources or parents/);
});

test("export rejects unresolved descendants instead of silently omitting them", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-missing-parent-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    graph.create(record("B", "A", "A:missing"), initial);
    assert.throws(() => graph.candidate(initial), /Missing export/);
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting a later task retains bookmarks on surviving ancestors", () => {
  const dir = mkdtempSync(join(tmpdir(), "pix-label-prune-"));
  const graph = new GraphFiles(join(dir, "main.jsonl"));
  try {
    graph.acquire();
    const data = {
      header: initial.header,
      entries: [
        user("root", null),
        user("later", "root"),
        {
          type: "label",
          id: "bookmark",
          parentId: "later",
          timestamp: "2026-10-25",
          targetId: "root",
          label: "keep me",
        },
      ],
    };
    durableWrite(graph.main, encodeSession(data));
    graph.deleteNode("later", "bookmark");
    const kept = parseStrict(readFileSync(graph.main, "utf8"));
    assert.equal(kept.entries.find((entry) => entry.id === "bookmark")?.parentId, "root");
    assert.equal(kept.entries.find((entry) => entry.id === "bookmark")?.label, "keep me");
  } finally {
    graph.release();
    rmSync(dir, { recursive: true, force: true });
  }
});
