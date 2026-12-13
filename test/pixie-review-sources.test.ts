import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

test("UTF-8 limits defer the next whole excerpt without advancing past it", async (t) => {
  const { header, system, write, review } = fixture(t);
  const text = "文" + "🐾".repeat(500);
  write(
    "chat",
    header("chat") + owner + system() + Array.from({ length: 6 }, (_, i) => user(String(i), text)).join(""),
  );
  const first = await review();
  assert.equal(first.more, true);
  assert.deepEqual(
    first.rows.map((r) => r.entryId),
    ["0", "1", "2", "3", "4"],
  );
  assert.equal(first.rows[0]?.text, "文" + "🐾".repeat(299));
  const second = await review(first.positions);
  assert.deepEqual(
    second.rows.map((r) => r.entryId),
    ["5"],
  );
  assert.equal(second.more, false);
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
