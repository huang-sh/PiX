import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { archiveConversationTree, type ArchiveSummarizer } from "../src/core/archive/conversation-archive.js";
import { readSessionJsonl } from "../src/core/session/read-jsonl.js";
import type { SessionData } from "../src/core/session/session-codec.js";
import { NODE_FOOTER_CUSTOM_TYPE, type RawSessionEntry } from "../src/shared/types.js";

const message = (id: string, parentId: string | null, role: string, text: string): RawSessionEntry => ({
  type: "message",
  id,
  parentId,
  timestamp: "2026-11-11",
  message: { role, content: role === "user" ? text : [{ type: "text", text }] },
});
function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pix-index-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data: SessionData = {
    header: { type: "session", id: "session-one", version: 3, cwd: "/project" },
    entries: [
      message("u", null, "user", "Select an option"),
      message("a", "u", "assistant", "PRIVATE root"),
      message("follow", "a", "user", "Check the result"),
      message("report", "follow", "assistant", "PRIVATE reply"),
    ],
  };
  return { root, projectPath: "/project", sessionPath: join(root, "main.jsonl"), data };
}
const read = (file: string) => readFileSync(file, "utf8");
const meta = (path: string) => JSON.parse(read(join(dirname(path), "meta.json")));
const header = (text: string) => parseYaml(text.split("---\n")[1]!);
const agent: ArchiveSummarizer = {
  model: "test/manual",
  summarize: async (_messages, boundary, scope) =>
    scope === "session" ? "Outcome: Previous verdict\nSource: turn:follow" : "## Result\nVerified " + boundary,
};

test("structural pages link branch titles to exact JSONL message IDs without copying replies", async (t) => {
  const f = fixture(t);
  const branch = join(f.sessionPath + ".pix-tree", "left.jsonl");
  const local = [
    message("follow", "a", "user", "Check left"),
    message("report", "follow", "assistant", "PRIVATE left"),
  ];
  mkdirSync(dirname(branch));
  writeFileSync(branch + ".origin.json", JSON.stringify({ id: "left", inherited: {} }));
  writeFileSync(branch, [f.data.header, ...local].map((x) => JSON.stringify(x)).join("\n"));
  f.data.entries.push(
    message("left:follow", "a", "user", "Check left"),
    message("left:report", "left:follow", "assistant", "PRIVATE left"),
    { type: "custom", customType: NODE_FOOTER_CUSTOM_TYPE, id: "left:footer", parentId: "left:report", timestamp: "" },
    message("left:next", "left:footer", "user", "Another question"),
  );
  const branchSources = {
    files: new Map([["branch:left", branch]]),
    entries: new Map(
      ["follow", "report", "footer", "next"].map((entryId) => ["left:" + entryId, { source: "branch:left", entryId }]),
    ),
  };
  const result = await archiveConversationTree({ ...f, branchSources });
  assert.deepEqual([result.generated, result.reused, result.pendingCount], [0, 0, 0]);
  const session = meta(result.path);
  assert.equal(session.summaryStatus, "indexed");
  assert.equal(session.overview, null);
  assert.equal(session.generatedAt, null);
  assert.deepEqual(session.summarySourceNodeIds, []);
  assert.equal(session.unsummarizedNodes.length, 4);
  for (const interval of session.intervals) {
    assert.equal(interval.summaryStatus, "indexed");
    assert.equal(interval.summary, "");
    assert.equal(interval.model, null);
    assert.deepEqual(interval.summarySourceEntryIds, []);
  }
  const dir = dirname(result.path);
  const page = session.intervals.find((x: any) => x.nodeId === "turn:left:follow");
  const history = read(join(dir, page.pathPage));
  const node = read(join(dir, page.nodePath));
  assert.match(history, /\[Check left\].*turn:left:follow/);
  assert.match(history, /\[Another question\].*turn:left:next/);
  assert.match(history, /turn:left:follow.*assistant `source="branch:left" entry_id="report"`/);
  assert.equal(header(history).source_jsonl["branch:left"], branch);
  assert.equal(header(history).session_id, "session-one");
  assert.equal(header(node).node_id, "turn:left:follow");
  assert.match(node, /read_jsonl.*entryId/);
  const citation = /assistant `source="([^"]+)" entry_id="([^"]+)"`/.exec(node);
  assert.ok(citation);
  const file = header(node).source_jsonl[citation[1]!];
  const lookup = await readSessionJsonl(file, { path: file, entryId: citation[2] });
  assert.equal(lookup.details?.records[0]?.text, "PRIVATE left");
  assert.equal(lookup.details?.records[0]?.source, "branch:left");
  assert.match(node, /user `source="branch:left" entry_id="follow"`/);
  assert.doesNotMatch(node, /entry_id="(?:left:|footer)/);
  const files = [
    result.path,
    join(dirname(dir), "index.md"),
    join(dir, "meta.json"),
    ...["paths", "nodes"].flatMap((d) => readdirSync(join(dir, d)).map((name) => join(dir, d, name))),
  ];
  for (const path of files) assert.doesNotMatch(read(path), /PRIVATE|Summary pending|running turn|\(pending\)/);
  const next = await archiveConversationTree({ ...f, branchSources, pendingNodeIds: new Set(["turn:follow"]) });
  assert.equal(next.pendingCount, 1);
  assert.deepEqual(meta(next.path).pendingSummaryNodeIds, ["turn:follow"]);
  assert.equal(meta(next.path).summaryStatus, "indexed");
});

test("manual summaries survive indexing only while their projected evidence still matches", async (t) => {
  const f = fixture(t);
  const initial = await archiveConversationTree(f);
  const manual = await archiveConversationTree({ ...f, agent });
  assert.equal(manual.generated, 2);
  assert.equal(manual.path, initial.path);
  const before = meta(manual.path);
  const cached = await archiveConversationTree(f);
  assert.deepEqual([cached.generated, cached.reused], [0, 2]);
  const after = meta(cached.path);
  assert.equal(after.summaryStatus, "ready");
  assert.deepEqual(after.overview, before.overview);
  assert.equal(after.generatedAt, before.generatedAt);
  assert.match(read(join(dirname(cached.path), after.intervals[1].nodePath)), /Verified report/);
  f.data.entries[3] = message("report", "follow", "assistant", "PRIVATE different answer");
  const changed = await archiveConversationTree(f);
  assert.deepEqual([changed.generated, changed.reused], [0, 1]);
  const stale = meta(changed.path);
  assert.equal(stale.summaryStatus, "indexed");
  assert.equal(stale.overview, null);
  assert.deepEqual(stale.summarySourceNodeIds, ["turn:u"]);
  assert.equal(stale.intervals[1].summaryStatus, "indexed");
  for (const file of [
    changed.path,
    join(dirname(changed.path), "..", "index.md"),
    join(dirname(changed.path), stale.intervals[1].nodePath),
    join(dirname(changed.path), "meta.json"),
  ])
    assert.doesNotMatch(read(file), /Verified report|Previous verdict|PRIVATE/);
  assert.equal((await archiveConversationTree({ ...f, agent })).generated, 1);
});

test("an advancing index retains a verified prefix without treating it as a finding for the new tail", async (t) => {
  const f = fixture(t);
  await archiveConversationTree({ ...f, agent });
  f.data.entries.push(
    message("again", "report", "user", "Check again"),
    message("final", "again", "assistant", "PRIVATE update"),
  );
  for (let i = 0; i < 2; i++) {
    const result = await archiveConversationTree(f);
    assert.deepEqual([result.generated, result.reused], [0, 2]);
    const session = meta(result.path);
    assert.deepEqual(session.summarySourceNodeIds, ["turn:u", "turn:follow"]);
    assert.deepEqual(
      session.unsummarizedNodes.map((node: any) => node.id),
      ["turn:again"],
    );
    assert.doesNotMatch(read(result.path), /Previous verdict|Verified report|PRIVATE/);
    assert.match(read(join(dirname(result.path), session.intervals[1].nodePath)), /Verified report/);
  }
  const next = await archiveConversationTree({
    ...f,
    agent: {
      ...agent,
      summarize: async (messages, id, scope, sources, previous) => {
        if (scope === "session") return "Updated verdict";
        assert.equal(previous?.summary, "## Result\nVerified report");
        assert.equal(id, "final");
        assert.equal(messages.length, 2);
        assert.deepEqual(
          sources?.map((x) => x.entryId),
          ["again", "final"],
        );
        return "Updated interval";
      },
    },
  });
  assert.deepEqual([next.generated, next.reused], [1, 1]);
  assert.deepEqual(meta(next.path).summarySourceNodeIds, ["turn:u", "turn:again"]);
});

test("a context edit inside the new tail invalidates the previous prefix", async (t) => {
  const f = fixture(t);
  await archiveConversationTree({ ...f, agent });
  f.data.entries.push(
    message("again", "report", "user", "Check once more"),
    {
      type: "context_edit",
      id: "edit",
      parentId: "again",
      timestamp: "",
      targetId: "report",
      replacement: { content: "PRIVATE correction" },
    },
    message("final", "edit", "assistant", "PRIVATE update"),
  );
  const result = await archiveConversationTree(f);
  const session = meta(result.path);
  assert.deepEqual(session.summarySourceNodeIds, ["turn:u"]);
  assert.deepEqual(session.intervals[1].segmentNodeIds, ["turn:follow", "turn:again"]);
  assert.doesNotMatch(JSON.stringify(session), /Verified report|Previous verdict|PRIVATE/);
});

test("indexed paths share earlier forks and keep the original turn numbers", async (t) => {
  const f = fixture(t);
  let parent = "report";
  for (let i = 0; i < 12; i++) {
    f.data.entries.push(
      message("next-" + i, parent, "user", "Continue " + i),
      message("side-" + i, parent, "user", "Alternative " + i),
    );
    parent = "next-" + i;
  }
  const { path } = await archiveConversationTree(f);
  const session = meta(path);
  const tip = session.intervals.find((node: any) => node.nodeId === "turn:next-11");
  const history = read(join(dirname(path), tip.pathPage));
  assert.match(history, /\| 14 \| .*turn:next-11/);
  assert.match(history, /\| 13 \| .*turn:next-10.*Shared history/);
  assert.doesNotMatch(history, /turn:next-9/);
  const fork = session.intervals.find((node: any) => node.nodeId === tip.parentId);
  const earlier = read(join(dirname(path), fork.nodePath));
  assert.match(earlier, /Parent branch: \[Continue 9\]/);
  assert.match(earlier, /Alternative 11/);
});
