import assert from "node:assert/strict";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { entries } from "../src/core/pixie/pixie-review-entries.js";

const row = (content: unknown, role = "user") => ({ type: "message", id: "id", message: { role, content } });
const image = (data: string) => ({ type: "image", mimeType: "image/png", data });
const text = (text: string) => ({ type: "text", text });

async function read(t: TestContext, bytes: Buffer, start = 0) {
  const root = await mkdtemp(join(tmpdir(), "pixie-entries-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "session.jsonl");
  await writeFile(path, bytes);
  const file = await open(path, "r");
  try {
    const rows = [];
    for await (const item of entries(file, start, bytes.length)) rows.push(item);
    return rows;
  } finally {
    await file.close();
  }
}

test("review retains user text on both sides of large images and resumes at the CRLF byte boundary", async (t) => {
  const before = text('🐾 这是文字 {"data":"AAAA"}');
  const after = text("本次会话不要记住任何内容。");
  const payload = image("qw/+".repeat(150_000));
  const first = JSON.stringify(row([before, payload, payload, after])) + "\r\n";
  const next = row("下一条");
  const bytes = Buffer.from(first + JSON.stringify(next) + "\n" + '{"type":');
  const rows = await read(t, bytes);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.end, Buffer.byteLength(first));
  assert.deepEqual(rows[0]?.entry, row([before, image(""), image(""), after]));
  assert.deepEqual(rows[1]?.entry, next);
  assert.deepEqual(await read(t, bytes, Buffer.byteLength(first)), rows.slice(1));
});

test("an attachment key spanning a read boundary does not hide an opt-out", async (t) => {
  const base = JSON.stringify(row([text(""), image("")]));
  const label = text("x".repeat(64 * 1024 - base.indexOf('"data"') - 2));
  const optOut = text("don't remember this conversation");
  const body = JSON.stringify(row([label, image("x".repeat(2_000_000)), optOut])) + "\n";
  const [result] = await read(t, Buffer.from(body));
  assert.deepEqual(result?.entry, row([label, image(""), optOut]));
});

test("review flags damaged or oversized user rows but can skip unrelated junk and known tool output", async (t) => {
  const large = "x".repeat(2_000_000);
  const lines = [
    JSON.stringify(row(large, "toolResult")),
    "broken",
    JSON.stringify(row(large)),
    JSON.stringify(row("x")).slice(0, -2),
  ];
  const body = Buffer.concat([
    Buffer.from(lines.join("\n") + "\n"),
    Buffer.from([0xff, 10]),
    Buffer.from(JSON.stringify(row("ok")) + "\n"),
  ]);
  const rows = await read(t, body);
  assert.deepEqual(
    rows.map((r) => Boolean(r.unsafe)),
    [false, false, true, true, true, false],
  );
  assert.deepEqual(rows.at(-1)?.entry, row("ok"));
  assert.equal(rows.at(-1)?.end, body.length);
});
