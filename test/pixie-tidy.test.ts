import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { pixieNotesDirectory } from "../src/core/pixie/pixie-notes.js";
import { prepareTidyUp } from "../src/core/pixie/pixie-tidy.js";
import { isTidyRequest } from "../src/core/pixie/pixie-memory-intent.js";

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

test("a newly appended withdrawal overrides a previously screened backlog and legacy offsets", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "tidy-private-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const project = join(workspace, "project"),
    directory = pixieNotesDirectory(project, workspace);
  const file = join(workspace, "sessions", "chat.jsonl");
  mkdirSync(join(workspace, "sessions"));
  mkdirSync(join(directory, "memory"), { recursive: true });
  const id = "6d64e5b8-e437-46fa-a98c-7e8f93d4b1ec";
  const row = (id: string, text: string) => ({ type: "message", id, message: { role: "user", content: text } });
  const lines: unknown[] = [
    { type: "session", id, cwd: workspace },
    { type: "custom", customType: "pixie.owner" },
    {
      type: "message",
      message: {
        role: "system",
        sections: { cwd: "<cwd>\n" + project + "\n</cwd>", project_host: "<project_host>\nlocal\n</project_host>" },
      },
    },
    row("begin", "A".repeat(40000)),
    row("pending", "WITHDRAWN-DATA"),
  ];
  const save = () => writeFileSync(file, lines.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const prepare = () => prepareTidyUp(workspace, project, directory);
  save();
  const first = await prepare();
  assert.match(first.prompt, /More material remains/);
  await first.commit();
  writeFileSync(join(directory, "memory", "rule.md"), "Rule A. sessionId " + id + " entryId begin\n");
  writeFileSync(join(directory, "memory", "other.md"), "independent source");
  lines.push(row("opt", "不要记住本次会话，撤销之前的全部记忆。"));
  save();
  const next = await prepare();
  assert.doesNotMatch(next.prompt, /WITHDRAWN-DATA|independent source|Rule A/);
  assert.ok(next.prompt.includes("rule.md"));
  assert.ok(!next.prompt.includes("other.md"));
  assert.equal(next.confirmWithdrawal?.(), false);
  writeFileSync(join(directory, "memory", "rule.md"), "An independent rule remains.\n");
  assert.equal(next.confirmWithdrawal?.(), true);
  await next.commit();
  lines.push(row("new", "STILL-PRIVATE"));
  save();
  assert.doesNotMatch((await prepare()).prompt, /STILL-PRIVATE|WITHDRAWN-DATA/);
  const path = join(directory, ".tidy.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ positions: state.positions, history: [] }));
  assert.doesNotMatch((await prepare()).prompt, /STILL-PRIVATE|WITHDRAWN-DATA/);
});
