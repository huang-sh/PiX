import test from "node:test";
import assert from "node:assert/strict";
import {
  deliversPendingTurn,
  projectSession,
  summarizeSession,
  sessionEntryDisplayText,
} from "../src/shared/session.js";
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
