import test from "node:test";
import assert from "node:assert/strict";
import { layoutGraph, reserveManualPositions, type ManualPosition } from "../src/renderer/graph-layout.js";
import type { SessionProjection } from "../src/shared/types.js";

test("manual cards hold their coordinates and leave the settled branches alone", () => {
  const nodes = [{ id: "root", parentId: null as string | null, timestamp: "0", depth: 0 }];
  for (let i = 0; i < 5; i++) {
    nodes.push({ id: `branch${i}`, parentId: "root", timestamp: String(i), depth: 1 });
    nodes.push({ id: `leaf${i}`, parentId: `branch${i}`, timestamp: String(i), depth: 2 });
  }
  const manual = new Map([
    ["leaf1", { x: 800, y: 100 }],
    ["leaf3", { x: 790, y: 500 }],
  ]);
  const settled = layoutGraph({ nodes }).nodes;
  const placed = layoutGraph({ nodes }).nodes;
  reserveManualPositions(placed, manual);
  for (const node of placed) {
    const pin = manual.get(node.id);
    const before = settled.find((item) => item.id === node.id)!;
    if (pin) assert.deepEqual({ x: node.x, y: node.y }, pin);
    else
      assert.deepEqual(
        { x: node.x, y: node.y },
        { x: before.x, y: before.y },
        "a card that is already on screen keeps the position the layout gave it",
      );
  }
  for (const i of [0, 2, 4]) {
    const parent = placed.find((node) => node.id === `branch${i}`)!;
    const child = placed.find((node) => node.id === `leaf${i}`)!;
    assert.equal(child.x - parent.x, 372);
    assert.equal(child.y, parent.y);
  }
});
test("graph is laid out left to right with separated siblings", () => {
  const p: SessionProjection = {
      nodes: [
        {
          id: "a",
          userEntryId: "a",
          parentId: null,
          title: "a",
          preview: "",
          timestamp: "1",
          rawEntryIds: ["a"],
          leafEntryId: "a",
          toolCallCount: 0,
          hasError: false,
          depth: 0,
        },
        {
          id: "b",
          userEntryId: "b",
          parentId: "a",
          title: "b",
          preview: "",
          timestamp: "2",
          rawEntryIds: ["b"],
          leafEntryId: "b",
          toolCallCount: 0,
          hasError: false,
          depth: 1,
        },
        {
          id: "c",
          userEntryId: "c",
          parentId: "a",
          title: "c",
          preview: "",
          timestamp: "3",
          rawEntryIds: ["c"],
          leafEntryId: "c",
          toolCallCount: 0,
          hasError: false,
          depth: 1,
        },
      ],
      edges: [
        { id: "ab", source: "a", target: "b" },
        { id: "ac", source: "a", target: "c" },
      ],
      activeBranchNodeIds: ["a", "b"],
      activeBranchEntryIds: ["a", "b"],
      messages: [],
      leafId: "b",
      activeNodeId: "b",
    },
    l = layoutGraph(p),
    r = l.nodes.find((x) => x.id === "a")!,
    children = l.nodes.filter((x) => x.parentId === "a");
  assert.ok(children.every((x) => x.x > r.x));
  assert.notEqual(children[0]?.y, children[1]?.y);
});
test("a node whose parent is missing keeps its own subtree aligned", () => {
  const tree = {
    nodes: [
      { id: "root", parentId: null as string | null, timestamp: "0", depth: 0 },
      { id: "kept", parentId: "root", timestamp: "1", depth: 1 },
      // "orphan" forked from a node that is not part of this graph.
      { id: "orphan", parentId: "turn:absent", timestamp: "2", depth: 1 },
      { id: "child", parentId: "orphan", timestamp: "3", depth: 2 },
      { id: "grandchild", parentId: "child", timestamp: "4", depth: 3 },
    ],
  };
  const placed = layoutGraph(tree).nodes;
  const at = (id: string) => placed.find((node) => node.id === id)!;
  assert.equal(at("child").x - at("orphan").x, at("kept").x - at("root").x, "columns stay on the depth grid");
  assert.equal(at("child").y, at("orphan").y, "a single child stays on its parent's row");
  assert.equal(at("grandchild").y, at("child").y);
  assert.notEqual(at("orphan").y, at("kept").y, "the detached component gets its own rows");
});

test("a card that appears later makes room for a pin", () => {
  const turn = (id: string, parentId: string | null, depth: number) => ({
    id,
    userEntryId: id,
    parentId,
    title: id,
    preview: "",
    timestamp: String(depth),
    rawEntryIds: [id],
    leafEntryId: id,
    toolCallCount: 0,
    hasError: false,
    depth,
  });
  const p: SessionProjection = {
    nodes: [turn("root", null, 0), turn("left", "root", 1)],
    edges: [],
    activeBranchNodeIds: ["root"],
    activeBranchEntryIds: ["root"],
    messages: [],
    leafId: "root",
    activeNodeId: "root",
  };
  const settled = layoutGraph(p).nodes;
  // The pin sits where the next child would land.
  const pin = { x: settled[1]!.x, y: settled[1]!.y + 174 };
  const tree = { nodes: [...p.nodes, turn("next", "root", 1)] };
  const placed = layoutGraph(tree).nodes;
  const moved = reserveManualPositions(placed, new Map([["left", pin]]), new Set(["next"]));
  const at = (id: string) => placed.find((node) => node.id === id)!;
  assert.equal(at("left").y, pin.y, "the pinned card keeps its coordinates");
  assert.ok(
    at("next").y + at("next").height + 28 <= pin.y || pin.y + at("left").height + 28 <= at("next").y,
    "the card that appeared clears the pin instead of sitting under it",
  );
  assert.ok(
    at("next").y > settled.find((node) => node.id === "left")!.y,
    "making room moves it to a later lane, never ahead of the cards before it",
  );
  assert.deepEqual(
    [...moved],
    [["next", { x: at("next").x, y: at("next").y, branch: true, yielded: true }]],
    "the position it made room for is handed back, flagged so the caller holds it and keeps its branch",
  );
});

test("a manual card drags its branch only when it was dropped with the modifier", () => {
  const nodes = [
    { id: "root", parentId: null as string | null, timestamp: "0", depth: 0 },
    { id: "parent", parentId: "root", timestamp: "1", depth: 1 },
    { id: "child", parentId: "parent", timestamp: "2", depth: 2 },
  ];
  const settled = layoutGraph({ nodes }).nodes;
  const drag = (pin: { x: number; y: number; branch?: boolean }) => {
    const placed = layoutGraph({ nodes }).nodes;
    reserveManualPositions(placed, new Map([["parent", pin]]), new Set());
    return placed;
  };
  const at = (placed: ReturnType<typeof drag>, id: string) => placed.find((node) => node.id === id)!;
  const plain = drag({ x: 900, y: 700 });
  assert.deepEqual({ x: at(plain, "parent").x, y: at(plain, "parent").y }, { x: 900, y: 700 });
  assert.deepEqual(
    { x: at(plain, "child").x, y: at(plain, "child").y },
    { x: settled[2]!.x, y: settled[2]!.y },
    "a plain drag leaves the cards after it where the layout put them",
  );
  const carried = drag({ x: 900, y: 700, branch: true });
  assert.deepEqual(
    { x: at(carried, "child").x - settled[2]!.x, y: at(carried, "child").y - settled[2]!.y },
    { x: 900 - settled[1]!.x, y: 700 - settled[1]!.y },
    "the modifier carries them by the delta the card itself moved",
  );
});

test("a card that made room and the parent that followed it hold across renders", () => {
  const turn = (id: string, parentId: string | null, depth: number, timestamp: string) => ({
    id,
    userEntryId: id,
    parentId,
    title: id,
    preview: "",
    timestamp,
    rawEntryIds: [id],
    leafEntryId: id,
    toolCallCount: 0,
    hasError: false,
    depth,
  });
  const p: SessionProjection = {
    nodes: [
      turn("root", null, 0, "0"),
      turn("p1", "root", 1, "1"),
      turn("p2", "root", 1, "2"),
      turn("p3", "root", 1, "3"),
      turn("a1", "p1", 2, "4"),
      turn("a2", "p1", 2, "5"),
      turn("a2g", "a2", 3, "6"),
      turn("b1", "p2", 2, "7"),
    ],
    edges: [],
    activeBranchNodeIds: ["root"],
    activeBranchEntryIds: ["root"],
    messages: [],
    leafId: "root",
    activeNodeId: "root",
  };
  const layout = () => layoutGraph(p).nodes;
  const base = layout();
  const baseAt = new Map(base.map((node) => [node.id, node]));
  let slid = 0,
    followed = 0;
  for (const pin of base)
    for (const child of base) {
      if (pin.id === child.id || !child.parentId || pin.x !== child.x) continue;
      const manual = new Map<string, ManualPosition>([[pin.id, { x: child.x, y: child.y, branch: true }]]);
      const first = layout();
      const moved = reserveManualPositions(first, manual, new Set([child.id]));
      const at1 = new Map(first.map((node) => [node.id, node]));
      if (Math.abs(at1.get(child.id)!.y - baseAt.get(child.id)!.y) <= 60) continue;
      slid++;
      if (Math.abs(at1.get(child.parentId)!.y - baseAt.get(child.parentId)!.y) > 1) followed++;
      const kept = new Map(manual);
      for (const [id, position] of moved) kept.set(id, position);
      const second = layout();
      reserveManualPositions(second, kept, new Set());
      const at2 = new Map(second.map((node) => [node.id, node]));
      assert.equal(at2.get(child.id)!.y, at1.get(child.id)!.y, `${child.id} lost the room it made`);
      assert.equal(
        at2.get(child.parentId)!.y,
        at1.get(child.parentId)!.y,
        `${child.parentId} stopped following ${child.id} on the next render`,
      );
    }
  assert.ok(slid, "the fixture makes at least one card slide");
  assert.ok(followed, "the fixture makes at least one parent follow");
});
test("a cyclic parent chain cannot hang the manual layout", () => {
  const box = (id: string, parentId: string | null, x: number, y: number) => ({
    id,
    parentId,
    x,
    y,
    width: 280,
    height: 146,
  });
  const nodes = [
    box("root", null, 48, 48),
    box("pin", "root", 420, 48),
    // b -> a -> c -> b: corrupted links that no longer reach a root.
    box("b", "a", 792, 260),
    box("a", "c", 1164, 260),
    box("c", "b", 1546, 260),
    box("e", "b", 1928, 260),
  ];
  const manual = new Map<string, ManualPosition>([
    ["pin", { x: 900, y: 600, branch: true }],
    ["e", { x: 1928, y: 80, yielded: true }],
  ]);
  reserveManualPositions(nodes, manual, new Set(["b", "a", "c"]));
  for (const node of nodes)
    assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y), `${node.id} keeps a finite position`);
  assert.deepEqual({ x: nodes[1]!.x, y: nodes[1]!.y }, { x: 900, y: 600 });
  assert.deepEqual({ x: nodes[5]!.x, y: nodes[5]!.y }, { x: 1928, y: 80 });
});

test("explicit first branches reserve a continuation lane above or below the parent", () => {
  for (const direction of [-1, 1]) {
    const nodes = [
      { id: "root", parentId: null, timestamp: "0", depth: 0 },
      { id: "branch", parentId: "root", timestamp: "1", depth: 1 },
      { id: "branch-next", parentId: "branch", timestamp: "2", depth: 2 },
    ];
    const order = new Map([["branch", direction]]);
    const placed = layoutGraph({ nodes }, undefined, order).nodes;
    const [root, branch, next] = placed;
    assert.ok(direction * (branch!.y - root!.y) > 0);
    assert.equal(next!.y, branch!.y);
    const withMain = layoutGraph(
      { nodes: [...nodes, { id: "main", parentId: "root", timestamp: "3", depth: 1 }] },
      undefined,
      order,
    ).nodes;
    assert.equal(withMain[0]!.y, withMain[3]!.y);
    assert.ok(direction * (withMain[1]!.y - withMain[0]!.y) > 0);
  }
});

test("nested branches each keep their own horizontal continuation with unequal card heights", () => {
  for (const direction of [-1, 1]) {
    const nodes = [
      { id: "root", parentId: null, timestamp: "0", depth: 0 },
      { id: "main", parentId: "root", timestamp: "1", depth: 1 },
      { id: "branch", parentId: "root", timestamp: "2", depth: 1 },
      { id: "branch-next", parentId: "branch", timestamp: "3", depth: 2 },
      { id: "nested", parentId: "branch", timestamp: "4", depth: 2 },
      { id: "nested-next", parentId: "nested", timestamp: "5", depth: 3 },
    ];
    const sizes = new Map(nodes.map((node, i) => [node.id, { width: 320, height: 100 + i * 70 }]));
    const placed = layoutGraph(
      { nodes },
      sizes,
      new Map([
        ["branch", direction],
        ["nested", -direction],
      ]),
    ).nodes;
    const center = (id: string) => {
      const node = placed.find((n) => n.id === id)!;
      return node.y + node.height / 2;
    };
    for (const [parent, next] of [
      ["root", "main"],
      ["branch", "branch-next"],
      ["nested", "nested-next"],
    ])
      assert.equal(center(parent!), center(next!));
    assert.ok(direction * (center("branch") - center("root")) > 0);
    assert.ok(-direction * (center("nested") - center("branch")) > 0);
    for (const a of placed)
      for (const b of placed)
        if (a.id !== b.id && a.depth === b.depth)
          assert.ok(a.y + a.height + 28 <= b.y || b.y + b.height + 28 <= a.y, `${a.id} overlaps ${b.id}`);
  }
});
