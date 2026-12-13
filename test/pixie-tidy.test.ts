import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { pixieNotesDirectory } from "../src/core/pixie/pixie-notes.js";
import { prepareTidyUp } from "../src/core/pixie/pixie-tidy.js";
import { isTidyRequest } from "../src/core/pixie/pixie-review-sources.js";

test("only an explicit standalone request starts a project review", () => {
  for (const text of ["请帮我整理一下项目记忆。", "整理记忆", "tidy up project memory", "Memory Tidy-up"])
    assert.equal(isTidyRequest(text), true);
  for (const text of [
    "不要整理项目记忆",
    "如何整理记忆？",
    "整理一下项目记忆，只读",
    "Should I tidy memory?",
    "chat\n整理项目记忆",
  ])
    assert.equal(isTidyRequest(text), false);
});

test("only confirmed batches advance, even with concurrent reviews and new checkpoints", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "tidy-batch-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const project = join(workspace, "app");
  const directory = pixieNotesDirectory(project, workspace);
  const prepare = () => prepareTidyUp(workspace, project, directory);
  const path = join(directory, "history", "index.md");
  const progress = join(directory, ".tidy.json");
  mkdirSync(join(directory, "history"), { recursive: true });
  const title = "unique-checkpoint";
  const rows = Array.from({ length: 14 }, (_, i) => "note-" + i + ".md [verified] " + title + "-" + i);
  const pending = ["old.md [superseded] -> current.md", "trial.md [tentative] unanswered"];
  writeFileSync(path, [...rows, ...pending].join("\n"));
  const partial = await prepare();
  assert.equal(partial.prompt.split(title).length - 1, 12);
  assert.match(partial.prompt, /More material remains/);
  assert.doesNotMatch(partial.prompt, /unanswered|old\.md/);
  assert.equal(existsSync(progress), false);
  const retry = await prepare();
  assert.equal(retry.prompt, partial.prompt);
  await retry.commit();
  writeFileSync(path, ["new.md [verified] Recent change", ...rows, ...pending].join("\n"));
  const rest = await prepare();
  assert.match(rest.prompt, /Recent change/);
  assert.equal(rest.prompt.split(title).length - 1, 2);
  await rest.commit();
  await assert.rejects(partial.commit());
  assert.doesNotMatch((await prepare()).prompt, /Recent change|unique-checkpoint/);
  assert.doesNotMatch(readFileSync(progress, "utf8"), /Recent change|unique-checkpoint/);
  writeFileSync(progress, "broken");
  await assert.rejects(prepare());
  assert.equal(readFileSync(progress, "utf8"), "broken");
});
