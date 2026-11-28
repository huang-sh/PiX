import test from "node:test";
import assert from "node:assert/strict";
import { GraphSnapshotCache } from "../src/core/graph/graph-snapshot.js";
import { GraphFiles, type BranchRecord } from "../src/core/graph/graph-files.js";
import { projectSession } from "../src/shared/session.js";
import type { RawSessionEntry, SessionSnapshot } from "../src/shared/types.js";

const entry = (id: string, parentId: string | null, role = "user"): RawSessionEntry => ({
  type: "message",
  id,
  parentId,
  timestamp: "2026-01-01",
  message: { role, content: [{ type: "text", text: id }] },
});
function snapshot(entries: RawSessionEntry[]): SessionSnapshot {
  return {
    session: { path: "main" },
    entries,
    projection: projectSession(entries, entries.at(-1)?.id ?? null),
    runtime: {},
  } as SessionSnapshot;
}

test("interrupted turns remain forkable while live turns are blocked", () => {
  const graph = new GraphFiles("main");
  for (const toolCall of [false, true]) {
    const entries = [entry("prompt", null)];
    if (toolCall)
      entries.push({
        ...entry("call", "prompt", "assistant"),
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "unfinished", name: "bash", arguments: { command: "echo test" } }],
        },
      });
    const main = snapshot(entries);
    const cache = new GraphSnapshotCache();
    cache.update(graph, main, new Map());
    const idle = cache.view(main, new Set(), new Set()).projection.nodes[0]!;
    assert.equal(idle.forkable, true, "a crash must not permanently disable an incomplete turn");
    const running = cache.view(main, new Set([idle.id]), new Set()).projection.nodes[0]!;
    assert.equal(running.running, true);
    assert.equal(running.forkable, false, "a live turn cannot be used as a branch point");
    assert.equal(cache.view(main, new Set(), new Set()).projection.nodes[0], idle);
  }
});

test("merged snapshots match full projection while unchanged branches never re-read their contents", () => {
  const graph = new GraphFiles("main");
  const main = snapshot([entry("root", null), entry("answer", "root", "assistant")]);
  const branches = new Map<string, { snapshot: SessionSnapshot }>();
  for (let i = 0; i < 8; i++) {
    const id = `branch${i}`;
    const record: BranchRecord = {
      id,
      parentId: "main",
      forkEntryId: "answer",
      inherited: { root: "root", answer: "answer" },
      baseline: main.entries,
      header: {},
      request: { text: id },
      requestId: id,
      runId: id,
      status: "idle",
    };
    graph.records.set(id, record);
    const entries = [...main.entries];
    for (let turn = 0; turn < 100; turn++)
      entries.push(entry(`u${turn}`, turn ? `a${turn - 1}` : "answer"), entry(`a${turn}`, `u${turn}`, "assistant"));
    branches.set(id, { snapshot: snapshot(entries) });
  }
  const cache = new GraphSnapshotCache();
  cache.update(graph, main, branches);
  const initial = cache.view(main, new Set(), new Set());
  // The wire carries the main line's window; the merged history the cache
  // keeps internally is what projections are verified against.
  const merged = [...cache.entriesById.values()];
  const branch0Answer = cache.entriesById.get("branch0:a0");
  const oracle = projectSession(merged, main.projection.leafId);
  const structural = (nodes: typeof oracle.nodes) =>
    nodes.map(({ id, parentId, depth, title, preview, toolCallCount, hasError }) => ({
      id,
      parentId,
      depth,
      title,
      preview,
      toolCallCount,
      hasError,
    }));
  assert.deepEqual(structural(initial.projection.nodes), structural(oracle.nodes));
  assert.deepEqual(initial.projection.edges, oracle.edges);
  assert.deepEqual(initial.projection.messages, oracle.messages);
  assert.equal(initial.projection.nodes[0]?.leafEntryId, "answer", "child metadata never moves the main fork point");
  const delta = graph.delta.bind(graph);
  const refreshed: string[] = [];
  graph.delta = (...args) => {
    refreshed.push(args[0].id);
    return delta(...args);
  };
  // No getters in another branch should be read on an unrelated update.
  Object.defineProperty(branches.get("branch7")!.snapshot.entries.at(-1)!, "message", {
    get() {
      throw Error("unrelated history was scanned");
    },
  });
  cache.update(graph, main, branches);
  assert.equal(
    cache.view(main, new Set(), new Set()).entries,
    main.entries,
    "the wire window passes the main line through",
  );
  assert.deepEqual(refreshed, []);
  const changed = branches.get("branch0")!;
  changed.snapshot = snapshot([...changed.snapshot.entries, entry("new", "a99", "assistant")]);
  cache.update(graph, main, branches);
  const next = cache.view(main, new Set(["turn:branch0:u99"]), new Set());
  assert.deepEqual(refreshed, ["branch0"]);
  assert.equal(cache.entriesById.get("branch0:a0"), branch0Answer, "unchanged merged entries keep their identity");
  assert.equal(
    next.projection.nodes.find((n) => n.id === "turn:branch7:u99"),
    initial.projection.nodes.find((n) => n.id === "turn:branch7:u99"),
  );
  assert.equal(next.projection.nodes.find((n) => n.id === "turn:branch0:u99")?.running, true);
  assert.equal(
    cache.view(main, new Set(), new Set()).projection.nodes.find((n) => n.id === "turn:branch0:u99")?.running,
    false,
  );
  branches.delete("branch1");
  graph.records.delete("branch1");
  cache.update(graph, main, branches);
  assert.ok(![...cache.entriesById.values()].some((e) => e.id.startsWith("branch1:")));
});

test("a node whose parent link no longer resolves attaches to the nearest surviving ancestor", () => {
  const graph = new GraphFiles("main");
  const main = snapshot([entry("root", null), entry("answer", "root", "assistant")]);
  const branch = (
    id: string,
    parentId: string,
    forkEntryId: string,
    inherited: Record<string, string>,
    baseline: RawSessionEntry[],
  ): BranchRecord => ({
    id,
    parentId,
    forkEntryId,
    inherited,
    baseline: structuredClone(baseline),
    header: {},
    request: { text: id },
    requestId: id,
    runId: id,
    status: "idle",
  });
  const first = [...main.entries, entry("u1", "answer"), entry("a1", "u1", "assistant")];
  const second = [...first, entry("u2", "a1"), entry("a2", "u2", "assistant")];
  graph.records.set("first", branch("first", "main", "answer", { root: "root", answer: "answer" }, main.entries));
  // "second" forked from "first", but its record disagrees about the entry the fork
  // point names, so the link it derives points at a node that does not exist.
  graph.records.set(
    "second",
    branch("second", "first", "first:a1", { root: "root", answer: "answer", u1: "first:gone", a1: "first:a1" }, first),
  );
  const cache = new GraphSnapshotCache();
  cache.update(
    graph,
    main,
    new Map([
      ["first", { snapshot: snapshot(first) }],
      ["second", { snapshot: snapshot(second) }],
    ]),
  );
  const projection = cache.view(main, new Set(), new Set()).projection;
  assert.equal(projection.nodes.find((node) => node.id === "turn:second:u2")?.parentId, "turn:first:u1");
  const ids = new Set(projection.nodes.map((node) => node.id));
  for (const edge of projection.edges)
    assert.ok(ids.has(edge.source) && ids.has(edge.target), `dangling edge ${edge.id}`);
});

test("only continuable tips keep the in-place continuation flag", () => {
  const graph = new GraphFiles("main");
  const main = snapshot([
    entry("root", null),
    entry("answer", "root", "assistant"),
    entry("u1", "answer"),
    entry("a1", "u1", "assistant"),
  ]);
  const cache = new GraphSnapshotCache();
  cache.update(graph, main, new Map());
  const tips = new Set(["turn:u1"]);
  const nodes = cache.view(main, new Set(), tips).projection.nodes;
  assert.equal(nodes.find((node) => node.id === "turn:root")?.continuable, false);
  assert.notEqual(nodes.find((node) => node.id === "turn:u1")?.continuable, false);
  assert.equal(
    cache.view(main, new Set(), tips).projection.nodes.find((node) => node.id === "turn:root"),
    nodes.find((node) => node.id === "turn:root"),
    "the overlay keeps node identity",
  );
  const running = cache.view(main, new Set(["turn:u1"]), tips).projection.nodes.find((node) => node.id === "turn:u1")!;
  assert.equal(running.running, true);
  assert.equal(running.continuable, false, "a running tip cannot continue in place");
});

test("a bounded wire window still indexes every source's full history", () => {
  const graph = new GraphFiles("main");
  const history = [
    entry("root", null),
    entry("a0", "root", "assistant"),
    entry("u1", "a0"),
    entry("a1", "u1", "assistant"),
  ];
  // The projection comes from the full history; only `entries` is bounded.
  const main = { ...snapshot(history), entries: history.slice(-2) } as SessionSnapshot;
  const cache = new GraphSnapshotCache();
  cache.update(graph, main, new Map(), () => history.map((value) => structuredClone(value)));
  assert.deepEqual(
    [...cache.entriesById.keys()],
    history.map((value) => value.id),
    "lookups must not read the wire window",
  );
  const view = cache.view(main, new Set(), new Set());
  assert.equal(view.entries, main.entries, "the wire still carries only the window");
  assert.deepEqual(
    view.projection.nodes.map((node) => node.id),
    ["turn:root", "turn:u1"],
  );
});
