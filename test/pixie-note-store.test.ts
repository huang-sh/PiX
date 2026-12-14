import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { notePath, readNote, replaceNote } from "../src/core/pixie/pixie-note-store.js";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pixie-note-store-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, "pixie", "projects", "project");
  return { home, directory, brief: join(directory, "MEMORY.md"), topic: join(directory, "memory", "进度.md") };
}

test("a complete prior brief or topic can be restored without losing the newer version", async (t) => {
  const { directory, brief, topic } = fixture(t);
  const original = "\uFEFF" + "项目进度\r\n".repeat(2400) + "tail";
  for (const path of [brief, topic]) {
    assert.equal(notePath(directory, path), true);
    assert.equal(readNote(directory, path), undefined);
    assert.equal(await replaceNote(directory, path, undefined, original), undefined);
    assert.equal(readNote(directory, path), original);
    const backup = await replaceNote(directory, path, original, "summary");
    assert.ok(backup);
    const [id, ...parts] = relative(join(directory, "archive"), backup).split(sep);
    assert.match(id!, /^\d{4}-\d{2}-\d{2}T[^:]+$/);
    assert.equal(join(...parts), relative(directory, path));
    assert.deepEqual(readFileSync(backup), Buffer.from(original));
    const newer = await replaceNote(directory, path, "summary", readFileSync(backup, "utf8"));
    assert.ok(newer);
    assert.equal(readFileSync(newer, "utf8"), "summary");
    assert.equal(readNote(directory, path), original);
  }
});

test("only one writer can create or replace a given version", async (t) => {
  const { directory, brief } = fixture(t);
  for (const expected of [undefined, "first"]) {
    const next = expected ? "second" : "first";
    const attempts = await Promise.allSettled([
      replaceNote(directory, brief, expected, next),
      replaceNote(directory, brief, expected, next),
    ]);
    assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(readNote(directory, brief), next);
  }
  await assert.rejects(replaceNote(directory, brief, "first", "stale"));
  assert.equal(readNote(directory, brief), "second");
  assert.equal(readdirSync(join(directory, "archive")).length, 1);
});

test("no-op, blank and cancelled replacements preserve the brief and skip archiving", async (t) => {
  const { directory, brief } = fixture(t);
  await replaceNote(directory, brief, undefined, "keep");
  assert.equal(await replaceNote(directory, brief, "keep", "keep"), undefined);
  await assert.rejects(replaceNote(directory, brief, "keep", " \n"));
  await assert.rejects(replaceNote(directory, brief, "keep", "cancelled", AbortSignal.abort()));
  assert.equal(readNote(directory, brief), "keep");
  assert.equal(existsSync(join(directory, "archive")), false);
});

test("host metadata has stale-write protection and stays outside notes and archives", async (t) => {
  const { directory } = fixture(t);
  const path = join(directory, ".tidy.json");
  assert.equal(notePath(directory, path), false);
  await replaceNote(directory, path, undefined, "{}");
  assert.equal(await replaceNote(directory, path, "{}", '{"count":1}'), undefined);
  await assert.rejects(replaceNote(directory, path, "{}", "{}"));
  assert.equal(readNote(directory, path), '{"count":1}');
  assert.equal(existsSync(join(directory, "archive")), false);
});

test("only private brief and topic paths accept note writes", async (t) => {
  const { directory } = fixture(t);
  for (const path of [
    "MEMORY.md",
    join(directory, "..", "MEMORY.md"),
    join(directory, "history", "result.md"),
    join(directory, "archive", "MEMORY.md"),
    join(directory, "memory", "nested", "result.md"),
    join(directory, "memory", "test.md:stream.md"),
    join(directory, "memory", "test.ts"),
  ]) {
    assert.equal(notePath(directory, path), false);
    assert.throws(() => readNote(directory, path));
    await assert.rejects(replaceNote(directory, path, undefined, "escaped"));
  }
  assert.equal(existsSync(directory), false);
});

test("redirected parents, topics and archives cannot expose or overwrite files", async (t) => {
  const { home, directory, brief, topic } = fixture(t);
  mkdirSync(dirname(directory), { recursive: true });
  symlinkSync(home, directory, "junction");
  assert.throws(() => readNote(directory, brief));
  await assert.rejects(replaceNote(directory, brief, undefined, "escaped"));
  rmSync(directory);
  await replaceNote(directory, brief, undefined, "keep");
  symlinkSync(home, dirname(topic), "junction");
  symlinkSync(home, join(directory, "archive"), "junction");
  await assert.rejects(replaceNote(directory, topic, undefined, "escaped"));
  await assert.rejects(replaceNote(directory, brief, "keep", "new"));
  assert.equal(readNote(directory, brief), "keep");
  assert.deepEqual(readdirSync(home), ["pixie"]);
});

test("non-files, symlinks and invalid UTF-8 cannot be mistaken for absent notes", async (t) => {
  const { home, directory, brief } = fixture(t);
  mkdirSync(brief, { recursive: true });
  const rejected = async () => {
    assert.throws(() => readNote(directory, brief));
    await assert.rejects(replaceNote(directory, brief, undefined, "new"));
  };
  await rejected();
  rmSync(brief, { recursive: true });
  if (process.platform !== "win32") {
    const target = join(home, "target");
    writeFileSync(target, "private");
    symlinkSync(target, brief);
    await rejected();
    rmSync(brief);
  }
  writeFileSync(brief, Buffer.from([0xc3, 0x28]));
  await rejected();
});
