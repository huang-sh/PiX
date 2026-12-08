import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionJsonl } from "../src/core/session/read-jsonl.js";
import { validateRouteInput } from "../src/shared/contracts.js";

const timestamp = "2026-12-07T00:00:00.000Z";
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pix-read-jsonl-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "session.jsonl");
  const write = (entries: unknown[], target = path) => {
    writeFileSync(
      target,
      [{ type: "session", id: "session", version: 3 }, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
  };
  return { home, path, write };
}
const message = (id: string, role: string, content: unknown, extra = {}) => ({
  type: "message",
  id,
  parentId: null,
  timestamp,
  message: { role, content, ...extra },
});

test("JSONL reads preserve original message text while removing thinking and runtime noise", async (t) => {
  const f = fixture(t);
  const original = "原始句子：只删除了行内的“已归档”标签。\n下一段保持原样。";
  f.write([
    { type: "usage", id: "usage", cost: 123, raw: "RUNTIME-NOISE".repeat(10000) },
    message("system", "system", "PRIVATE-SYSTEM-PROMPT"),
    message("question", "user", "实际删除了什么？"),
    message(
      "answer",
      "assistant",
      [
        { type: "thinking", thinking: "HIDDEN-THINKING".repeat(20000), thinkingSignature: "SIGNATURE" },
        { type: "text", text: original },
      ],
      { usage: { totalTokens: 100000 }, provider: "provider", responseId: "RAW-RESPONSE-ID" },
    ),
  ]);
  const result = await readSessionJsonl(f.path, { path: f.path });
  assert.deepEqual(
    result.details.records.map((r) => [r.entry_id, r.role, r.text]),
    [
      ["question", "user", "实际删除了什么？"],
      ["answer", "assistant", original],
    ],
  );
  assert.equal(result.details.complete, true);
  assert.doesNotMatch(
    JSON.stringify(result),
    /RUNTIME-NOISE|PRIVATE-SYSTEM|HIDDEN-THINKING|SIGNATURE|RAW-RESPONSE-ID|totalTokens/,
  );
  assert.equal(result.details.records[1]!.source, "main");
});

test("branch reads omit inherited history by default and exact lookups retain authoritative ownership", async (t) => {
  const f = fixture(t),
    branch = join(f.home, "session.jsonl.pix-tree");
  mkdirSync(branch);
  const path = join(branch, "review.jsonl");
  const inherited = message("earlier", "assistant", "原调查的旧答复");
  f.write([message("target", "assistant", "主文件中的另一版本")]);
  f.write(
    [
      inherited,
      message("prior-review", "assistant", "另一分支的历史"),
      message("target", "assistant", "独立复核的完整原句"),
    ],
    path,
  );
  writeFileSync(
    `${path}.origin.json`,
    JSON.stringify({ id: "review", inherited: { earlier: "earlier", "prior-review": "older:prior-review" } }),
  );
  const own = (await readSessionJsonl(path, { path })).details;
  assert.deepEqual(
    own.records.map((r) => [r.entry_id, r.source, r.inherited, r.text]),
    [["target", "branch:review", false, "独立复核的完整原句"]],
  );
  const exact = (await readSessionJsonl(path, { path, entryId: "earlier" })).details;
  assert.equal(exact.entryFound, true);
  assert.equal(exact.records[0]!.source, "main");
  assert.equal(exact.records[0]!.inherited, true);
  const all = (await readSessionJsonl(path, { path, includeInherited: true })).details;
  assert.deepEqual(
    all.records.map((r) => r.source),
    ["main", "branch:older", "branch:review"],
  );
  assert.equal(
    (await readSessionJsonl(path, { path, entryId: "target" })).details.records[0]!.text,
    "独立复核的完整原句",
  );
});

test("record cursors and text search reach later messages without returning skipped payloads", async (t) => {
  const f = fixture(t);
  f.write([
    message("first", "user", "first message"),
    message("hidden", "assistant", [{ type: "thinking", thinking: "NOISE".repeat(10000) }]),
    message("second", "assistant", "second message: Exact Citation"),
  ]);
  const first = (await readSessionJsonl(f.path, { path: f.path, limit: 1 })).details;
  assert.deepEqual(
    first.records.map((r) => r.entry_id),
    ["first"],
  );
  assert.equal(first.complete, false);
  const next = (await readSessionJsonl(f.path, { path: f.path, cursor: first.nextCursor, limit: 1 })).details;
  assert.deepEqual(
    next.records.map((r) => r.entry_id),
    ["second"],
  );
  assert.equal(next.complete, true);
  const search = (await readSessionJsonl(f.path, { path: f.path, query: "exact citation" })).details;
  assert.deepEqual(
    search.records.map((r) => r.entry_id),
    ["second"],
  );
  const missing = (await readSessionJsonl(f.path, { path: f.path, entryId: "absent" })).details;
  assert.equal(missing.entryFound, false);
  assert.deepEqual(missing.records, []);
});

test("oversized message chunks reconstruct verbatim Unicode text and always expose continuation", async (t) => {
  const f = fixture(t);
  const text = '原文😀\n"quoted"\\'.repeat(15000);
  f.write([message("large", "assistant", [{ type: "text", text }])]);
  let cursor: string | undefined,
    collected = "",
    calls = 0;
  do {
    const result = await readSessionJsonl(f.path, { path: f.path, entryId: "large", cursor });
    const page = result.details,
      record = page.records[0]!;
    assert.equal(record.textOffset, collected.length);
    collected += record.text;
    assert.equal(record.textComplete, page.complete);
    assert.equal(record.entry_id, "large");
    assert.ok(JSON.stringify(result).length < 75000, "each result stays bounded");
    cursor = page.nextCursor;
    calls++;
    assert.ok(calls < 100, "the cursor must make progress");
  } while (cursor);
  assert.ok(calls > 1);
  assert.equal(collected, text);
});

test("tool evidence is opt-in while exact tool-result lookups retain command identity and errors", async (t) => {
  const f = fixture(t);
  f.write([
    message("call", "assistant", [
      { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "node verify.mjs" } },
    ]),
    message("receipt", "toolResult", [{ type: "text", text: "VERIFIED\nexit code 0" }], {
      toolName: "bash",
      toolCallId: "call-1",
      isError: false,
    }),
    message("final", "assistant", [{ type: "text", text: "验收通过" }]),
  ]);
  assert.deepEqual(
    (await readSessionJsonl(f.path, { path: f.path })).details.records.map((r) => r.entry_id),
    ["final"],
  );
  const tools = (await readSessionJsonl(f.path, { path: f.path, includeTools: true })).details;
  assert.deepEqual(
    tools.records.map((r) => r.entry_id),
    ["call", "receipt", "final"],
  );
  assert.match(tools.records[0]!.text, /node verify.mjs/);
  const exact = (await readSessionJsonl(f.path, { path: f.path, entryId: "receipt" })).details.records[0]!;
  assert.equal(exact.text, "VERIFIED\nexit code 0");
  assert.equal(exact.toolName, "bash");
  assert.equal(exact.toolCallId, "call-1");
  assert.equal(exact.isError, false);
});

test("missing branch metadata stays explicit, malformed data and mixed read parameters are rejected", async (t) => {
  const f = fixture(t),
    directory = join(f.home, "session.jsonl.pix-tree");
  mkdirSync(directory);
  const path = join(directory, "unknown.jsonl");
  f.write([message("answer", "assistant", "不可猜测来源")], path);
  const page = (await readSessionJsonl(path, { path })).details;
  assert.equal(page.records[0]!.source, "unknown");
  assert.equal(page.records[0]!.inherited, null);
  assert.ok(page.warnings?.length);
  writeFileSync(`${path}.origin.json`, JSON.stringify({ id: "other", inherited: {} }));
  await assert.rejects(readSessionJsonl(path, { path }), /origin metadata/);
  writeFileSync(f.path, '{"type":"session","id":"s"}\nnot JSON\n');
  await assert.rejects(readSessionJsonl(f.path, { path: f.path }), /line 2/);
  assert.throws(() => validateRouteInput("memory.read", { format: "jsonl", path, offset: 2 }));
  assert.throws(() => validateRouteInput("memory.read", { format: "jsonl", path, cursor: "1:-1" }));
  assert.throws(() => validateRouteInput("memory.read", { path, entryId: "answer" }));
  assert.deepEqual(
    validateRouteInput("memory.read", { format: "jsonl", path, entryId: "answer", includeTools: true }),
    { format: "jsonl", path, entryId: "answer", includeTools: true },
  );
  await assert.rejects(readSessionJsonl(f.path, { path: f.path }, AbortSignal.abort()));
});

test("continuations reject replaced, rewritten and appended transcripts instead of combining snapshots", async (t) => {
  const f = fixture(t);
  const entries = [message("first", "assistant", "old text"), message("second", "assistant", "next text")];
  const page = async () => {
    f.write(entries);
    return (await readSessionJsonl(f.path, { path: f.path, limit: 1 })).details;
  };
  const initial = await page();
  const before = statSync(f.path);
  f.write([message("first", "assistant", "new text"), entries[1]]);
  utimesSync(f.path, before.atime, before.mtime);
  await assert.rejects(readSessionJsonl(f.path, { path: f.path, cursor: initial.nextCursor }), /changed.*restart/i);

  const appended = await page();
  appendFileSync(f.path, JSON.stringify(message("third", "assistant", "appended")) + "\n");
  await assert.rejects(readSessionJsonl(f.path, { path: f.path, cursor: appended.nextCursor }), /changed.*restart/i);

  const replaced = await page();
  const replacement = join(f.home, "replacement.jsonl");
  writeFileSync(replacement, readFileSync(f.path));
  renameSync(replacement, f.path);
  await assert.rejects(readSessionJsonl(f.path, { path: f.path, cursor: replaced.nextCursor }), /changed.*restart/i);
});

test("oversized text cursors bind their source and filters while permitting a different page limit", async (t) => {
  const f = fixture(t);
  f.write([message("long", "assistant", "A".repeat(90000))]);
  const first = (await readSessionJsonl(f.path, { path: f.path, entryId: "long" })).details;
  const request = { format: "jsonl", path: f.path, entryId: "long", cursor: first.nextCursor };
  assert.deepEqual(validateRouteInput("memory.read", request), request, "the host route preserves the opaque cursor");
  const next = (await readSessionJsonl(f.path, { path: f.path, entryId: "long", cursor: first.nextCursor, limit: 1 }))
    .details;
  assert.equal(next.records[0]!.textOffset, first.records[0]!.text.length);
  await assert.rejects(readSessionJsonl(f.path, { path: f.path, cursor: first.nextCursor }), /cursor.*request/i);
  const other = join(f.home, "other.jsonl");
  writeFileSync(other, readFileSync(f.path));
  await assert.rejects(
    readSessionJsonl(other, { path: other, entryId: "long", cursor: first.nextCursor }),
    /changed.*restart/i,
  );
  f.write([message("long", "assistant", "B".repeat(90000))]);
  await assert.rejects(
    readSessionJsonl(f.path, { path: f.path, entryId: "long", cursor: first.nextCursor }),
    /changed.*restart/i,
  );
});

test("continuations reject changed branch ownership metadata", async (t) => {
  const f = fixture(t),
    directory = join(f.home, "session.jsonl.pix-tree");
  mkdirSync(directory);
  const path = join(directory, "review.jsonl");
  f.write([message("first", "assistant", "one"), message("second", "assistant", "two")], path);
  writeFileSync(`${path}.origin.json`, JSON.stringify({ id: "review", inherited: {} }));
  const first = (await readSessionJsonl(path, { path, limit: 1, includeInherited: true })).details;
  writeFileSync(`${path}.origin.json`, JSON.stringify({ id: "review", inherited: { second: "second" } }));
  await assert.rejects(
    readSessionJsonl(path, { path, includeInherited: true, cursor: first.nextCursor }),
    /changed.*restart/i,
  );
});

test("exact lookups distinguish absence, non-text content, unsupported formats and filtered messages", async (t) => {
  const f = fixture(t);
  f.write([
    message("text", "assistant", "verbatim answer"),
    message("image", "user", [{ type: "image", mimeType: "image/png", data: "not-returned" }]),
    message("thinking", "assistant", [{ type: "thinking", thinking: "not-returned" }]),
    message("empty", "assistant", ""),
    message("system", "system", "not-returned"),
    {
      type: "message",
      id: "unsupported",
      parentId: null,
      message: { role: "assistant", content: "missing timestamp" },
    },
  ]);
  for (const [entryId, status] of [
    ["text", "found"],
    ["absent", "not_found"],
    ["image", "no_text"],
    ["thinking", "no_text"],
    ["empty", "no_text"],
    ["system", "filtered"],
    ["unsupported", "unsupported_format"],
  ]) {
    const result = (await readSessionJsonl(f.path, { path: f.path, entryId })).details;
    assert.equal(result.lookup?.status, status, entryId);
    assert.equal(result.entryFound, status !== "not_found", entryId);
    assert.equal(result.records.length, status === "found" ? 1 : 0, entryId);
    if (result.lookup && "reason" in result.lookup) assert.ok(result.lookup.reason.length);
  }
  const mismatch = (await readSessionJsonl(f.path, { path: f.path, entryId: "text", query: "no match" })).details;
  assert.equal(mismatch.lookup?.status, "filtered");
  const listing = (await readSessionJsonl(f.path, { path: f.path })).details;
  assert.match(listing.warnings?.join("\n") ?? "", /unsupported.*line 7/i);
  assert.doesNotMatch(JSON.stringify(listing), /not-returned/);
});
