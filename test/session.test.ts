import test from "node:test";
import assert from "node:assert/strict";
import {
  deliversPendingTurn,
  projectSession,
  summarizeSession,
  sessionEntryDisplayText,
} from "../src/shared/session.js";
import { PROMPT_DISPLAY_CUSTOM_TYPE } from "../src/shared/types.js";
import type { RawSessionEntry } from "../src/shared/types.js";

const messages = (rows: Array<[string, string, string]>) =>
  rows.map(([entryId, role, text]) => ({ entryId, role, text }));

test("expanded skills display the original invocation in messages and session titles", () => {
  const entry: RawSessionEntry = {
    type: "message",
    id: "user",
    parentId: null,
    timestamp: "2026-12-06T00:00:00.000Z",
    message: {
      role: "user",
      content:
        '<skill name="poteto-mode" location="/skills/poteto-mode/SKILL.md">\nPrivate skill instructions\n</skill>\n\nFix the bug',
    },
  };
  const invocation = "/skill:poteto-mode Fix the bug";
  assert.equal(summarizeSession("session.jsonl", null, [entry], entry.timestamp).firstMessage, invocation);
  assert.equal(projectSession([entry], entry.id).messages[0]?.text, invocation);
  assert.equal(sessionEntryDisplayText(entry, new Map([[entry.id, "Explicit display text"]])), "Explicit display text");
});

test("delivers a pending turn only through an entry the send never saw", () => {
  const history = messages([
    ["u1", "user", "hi"],
    ["a1", "assistant", "hello"],
  ]);
  const known = ["u1", "a1"];

  assert.equal(deliversPendingTurn(history, "hi", known), false);
  assert.equal(deliversPendingTurn(history, "hello", known), false);
  assert.equal(deliversPendingTurn([...history, { entryId: "u2", role: "user", text: "hi" }], "hi", known), true);
});

test("never matches assistant entries carrying the sent text", () => {
  const history = messages([
    ["u1", "user", "echo"],
    ["a1", "assistant", "echo"],
  ]);
  assert.equal(deliversPendingTurn(history, "echo", ["u1"]), false);
});

test("accepts the set shape the assistant store keeps alongside the array shape", () => {
  assert.equal(deliversPendingTurn(messages([["u9", "user", "go"]]), "go", new Set(["u1"])), true);
  assert.equal(deliversPendingTurn(messages([["u9", "user", "go"]]), "go", new Set(["u9"])), false);
});

test("delegation labels belong only to their turn and native edits can replace or clear them", () => {
  const entry = (id: string, parentId: string | null, type: string, extra: object): RawSessionEntry => ({
    id,
    parentId,
    type,
    timestamp: "2026-12-11T00:00:00.000Z",
    ...extra,
  });
  const entries = [
    entry("marker", null, "custom", {
      customType: PROMPT_DISPLAY_CUSTOM_TYPE,
      data: { requestId: "task", label: "architect · Foundational Thinking" },
    }),
    entry("u1", "marker", "message", { message: { role: "user", content: "Design" } }),
    entry("a1", "u1", "message", { message: { role: "assistant", content: "Done" } }),
    entry("u2", "a1", "message", { message: { role: "user", content: "Continue" } }),
  ];
  let nodes = projectSession(entries, "u2").nodes;
  assert.equal(nodes[0]?.label, "architect · Foundational Thinking");
  assert.equal(nodes[1]?.label, undefined);
  entries.push(entry("edit", "u2", "label", { targetId: "u1", label: "自定义" }));
  assert.equal(projectSession(entries, "edit").nodes[0]?.label, "自定义");
  entries.push(entry("clear", "edit", "label", { targetId: "u1" }));
  nodes = projectSession(entries, "clear").nodes;
  assert.equal(nodes[0]?.label, undefined);
  assert.equal(nodes[1]?.label, undefined);
});
