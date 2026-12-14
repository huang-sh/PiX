import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewSources } from "../src/core/pixie/pixie-review-sources.js";

const line = (entry: unknown) => JSON.stringify(entry) + "\r\n";
const user = (id: string, content: unknown) => line({ type: "message", id, message: { role: "user", content } });
const owner = line({ type: "custom", customType: "pixie.owner" });

function fixture(t: TestContext) {
  const workspace = mkdtempSync(join(tmpdir(), "pix-review-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const project = join(workspace, "app");
  const dir = join(workspace, "sessions");
  mkdirSync(dir);
  const header = (id: string, cwd = workspace) => line({ type: "session", id, cwd });
  const system = (cwd = project, host = "local") =>
    line({
      type: "message",
      message: {
        role: "system",
        sections: {
          cwd: "<cwd>\n" + cwd + "\n</cwd>",
          project_host: host ? "<project_host>\n" + host + "\n</project_host>" : undefined,
        },
      },
    });
  function write(id: string, body: string) {
    const file = join(dir, id + ".jsonl");
    writeFileSync(file, body);
    return file;
  }
  const review = (positions: Record<string, number> = {}) => reviewSources(workspace, project, positions);
  return { header, system, write, review };
}

test("review uses only owned local chats for the selected project and only their user text", async (t) => {
  const { header, system, write, review } = fixture(t);
  const other = user("other", "excluded");
  write("foreign", header("foreign", tmpdir()) + owner + system() + other);
  write("unowned", header("unowned") + system() + other);
  mkdirSync(write("canvas", header("canvas") + owner + system() + other) + ".pix-tree");
  write("unbound", header("unbound") + owner + other);
  write("missing", header("missing") + owner + system(undefined, "") + other);
  write("ssh", header("ssh") + owner + system(undefined, "ssh:server") + other);
  write("different", header("different") + owner + system(tmpdir()) + other);
  write(
    "mine",
    header("mine") +
      owner +
      system() +
      line({ type: "message", id: "a", message: { role: "assistant", content: "excluded" } }) +
      line({ type: "message", id: "t", message: { role: "toolResult", content: "excluded" } }) +
      line({ type: "custom_message", id: "c", message: { role: "user", content: "excluded" } }) +
      user("choice", [
        { type: "image", data: "excluded" },
        { type: "text", text: "use npm" },
      ]) +
      system(tmpdir()) +
      other,
  );
  const { rows, positions } = await review();
  assert.deepEqual(rows, [{ sessionId: "mine", entryId: "choice", text: "use npm" }]);
  assert.equal(Object.keys(positions).length, 1);
  assert.deepEqual((await review(positions)).rows, []);
});

test("opt-outs, secrets and routine review commands stay out of the excerpts", async (t) => {
  const { header, system, write, review } = fixture(t);
  const excluded = [
    "  ",
    "只读核实",
    "read-only check",
    "tidy memory",
    "整理一下项目记忆",
    "整理记忆",
    "API_KEY=xyz",
    "Bearer abc",
    "密码：abc",
    "a".repeat(1300) + " token=secret",
  ];
  write(
    "chat",
    header("chat") +
      owner +
      system() +
      excluded.map((text, i) => user(String(i), text)).join("") +
      user("keep", "Use npm to tidy memory fixtures"),
  );
  const privateFile = write(
    "private",
    header("private") + owner + system() + user("opt-out", "不要记住这次对话") + user("fact", "private"),
  );
  write(
    "private-en",
    header("private-en") + owner + system() + user("opt-out", "a".repeat(1300) + " don't remember this chat"),
  );
  const first = await review();
  assert.deepEqual(
    first.rows.map((r) => r.entryId),
    ["keep"],
  );
  appendFileSync(privateFile, user("later", "still private"));
  assert.deepEqual((await review(first.positions)).rows, []);
});

test("review resumes at a complete byte boundary through large, malformed and unfinished lines", async (t) => {
  const { header, system, write, review } = fixture(t);
  const prefix = header("chat") + owner + system();
  const complete =
    prefix +
    line({ type: "message", message: { role: "toolResult", content: "x".repeat(3_000_000) } }) +
    "broken\n" +
    user("first", "项目设置");
  const tail = user("next", "项目用途");
  const file = write("chat", complete + tail.slice(0, -2));
  const first = await review();
  assert.deepEqual(
    first.rows.map((r) => r.entryId),
    ["first"],
  );
  assert.deepEqual(Object.values(first.positions), [Buffer.byteLength(complete)]);
  assert.deepEqual(await review(first.positions), { rows: [], positions: first.positions, more: false });
  appendFileSync(file, "\r\n");
  const next = await review(first.positions);
  assert.deepEqual(
    next.rows.map((r) => r.entryId),
    ["next"],
  );
  renameSync(write("replacement", prefix + user("new", "replacement")), file);
  assert.deepEqual(
    (await review(next.positions)).rows.map((r) => r.entryId),
    ["new"],
  );
});

test("review keeps messages whole until the next one exceeds the shared character budget", async (t) => {
  const { header, system, write, review } = fixture(t);
  const rows = ["x".repeat(20_000), "文".repeat(10_000), "🐾".repeat(9_999), "ab"].map((text, i) => ({
    sessionId: "chat",
    entryId: String(i),
    text,
  }));
  write("chat", header("chat") + owner + system() + rows.map((row) => user(row.entryId, row.text)).join(""));
  const first = await review();
  assert.deepEqual(first.rows, rows.slice(0, 3));
  assert.equal(first.more, true);
  const second = await review(first.positions);
  assert.deepEqual(second.rows, rows.slice(3));
  assert.equal(second.more, false);
});

test("review starts with the most recently modified chat and accepts exactly 40,000 Unicode code points", async (t) => {
  const { header, system, write, review } = fixture(t);
  const text = "文".repeat(39_999) + "🐾";
  const oldest = write("a", header("a") + owner + system() + user("old", "first"));
  const newest = write("b", header("b") + owner + system() + user("new", text));
  const middle = write("c", header("c") + owner + system() + user("middle", "second"));
  utimesSync(oldest, 1, 1);
  utimesSync(newest, 1, 3);
  utimesSync(middle, 1, 2);
  const first = await review();
  assert.deepEqual(first.rows, [{ sessionId: "b", entryId: "new", text }]);
  assert.equal(first.more, true);
  const second = await review(first.positions);
  assert.deepEqual(
    second.rows.map((row) => row.sessionId),
    ["c", "a"],
  );
  assert.equal(second.more, false);
});

test("a 40,001-character message keeps its opening and conclusion in a separate batch and advances once", async (t) => {
  const { header, system, write, review } = fixture(t);
  const prefix = header("chat") + owner + system() + user("before", "start");
  const opening = "以下规章已废弃。" + "文".repeat(3_991) + "🐾";
  const tail = "🐾" + "文".repeat(35_999);
  const oversized = user("large", opening + "x" + tail);
  write("chat", prefix + oversized + user("after", "x"));
  const first = await review();
  assert.deepEqual(first.rows, [{ sessionId: "chat", entryId: "before", text: "start" }]);
  assert.deepEqual(Object.values(first.positions), [Buffer.byteLength(prefix)]);
  assert.equal(first.more, true);
  const second = await review(first.positions);
  assert.deepEqual(second.rows, [
    { sessionId: "chat", entryId: "large", text: opening, tail, omittedChars: 1, truncated: true },
  ]);
  assert.deepEqual(Object.values(second.positions), [Buffer.byteLength(prefix + oversized)]);
  assert.equal(second.more, true);
  const third = await review(second.positions);
  assert.deepEqual(third.rows, [{ sessionId: "chat", entryId: "after", text: "x" }]);
  assert.equal(third.more, false);
  assert.deepEqual((await review(third.positions)).rows, []);
});

test("only chats that contribute excerpts count toward the batch", async (t) => {
  const { header, system, write, review } = fixture(t);
  for (let i = 0; i < 43; i++) {
    const id = String(i);
    write(id, header(id) + owner + system() + user("a", i % 2 ? "keep" : "整理记忆"));
  }
  const first = await review();
  assert.equal(first.rows.length, 20);
  assert.equal(first.more, true);
  const second = await review(first.positions);
  assert.equal(second.rows.length, 1);
  assert.equal(second.more, false);
  assert.equal(new Set([...first.rows, ...second.rows].map((r) => r.sessionId)).size, 21);
  assert.deepEqual((await review(second.positions)).rows, []);
});

test("a session withdrawal cancels every candidate even past the character and message limits", async (t) => {
  const { header, system, write, review } = fixture(t);
  const bad = write(
    "withdraw",
    header("withdraw") +
      owner +
      system() +
      user("first", "x".repeat(40_000)) +
      user("late", "deferred") +
      user("opt", "不要记住本次会话，包括之前说过的全部内容。"),
  );
  const many = write(
    "many",
    header("many") +
      owner +
      system() +
      Array.from({ length: 52 }, (_, i) => user(String(i), "deferred")).join("") +
      user("stop", "这次对话不要加入记忆。"),
  );
  const good = write("keep", header("keep") + owner + system() + user("valid", "另一会话的规则。"));
  utimesSync(bad, 1, 3);
  utimesSync(many, 1, 2);
  utimesSync(good, 1, 1);
  const first = await review();
  assert.deepEqual(
    first.rows.map((r) => r.entryId),
    ["valid"],
  );
  assert.equal(first.more, false);
  appendFileSync(bad, user("later", "newer"));
  assert.deepEqual((await review(first.positions)).rows, []);
});

test("image size and order do not affect the user's decision to opt out", async (t) => {
  const { header, system, write, review } = fixture(t);
  const image = { type: "image", mimeType: "image/png", data: "A".repeat(1_100_000) };
  const deny = { type: "text", text: "禁止记住本次会话。" };
  for (const [i, parts] of [
    [image, deny],
    [deny, image],
  ].entries()) {
    const id = "deny" + i;
    write(id, header(id) + owner + system() + user("before", "old") + user("request", parts) + user("after", "more"));
  }
  write(
    "accept",
    header("accept") + owner + system() + user("keep", [image, { type: "text", text: "可以预约晚场。" }]),
  );
  const result = await review();
  assert.deepEqual(result.rows, [{ sessionId: "accept", entryId: "keep", text: "可以预约晚场。" }]);
});

test("turn exclusions do not swallow ordinary product requirements or the rest of the conversation", async (t) => {
  const { header, system, write, review } = fixture(t);
  const inputs = [
    "月报使用只读副本",
    "关闭后不要保存筛选条件",
    "只读检查，不要修改记忆",
    "继续整理项目记忆",
    "本条消息不要写入记忆",
    "后续规则",
  ];
  write("rules", header("rules") + owner + system() + inputs.map((text, i) => user("entry" + i, text)).join(""));
  assert.deepEqual(
    (await review()).rows.map((r) => r.entryId),
    ["entry0", "entry1", "entry5"],
  );
});

test("unreadable possible user rows withhold a chat, without advancing past the unknown record", async (t) => {
  const { header, system, write, review } = fixture(t);
  const begin = header("ambiguous") + owner + system();
  write("ambiguous", begin + user("before", "old") + user("invalid", "x".repeat(1_100_000)) + user("after", "new"));
  const result = await review();
  assert.deepEqual(
    result.rows.map((r) => r.entryId),
    [],
  );
  assert.ok(Object.values(result.positions).every((offset) => offset <= Buffer.byteLength(begin)));
});
