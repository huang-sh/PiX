import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import {
  ARCHIVE_PROMPT_VERSION,
  archiveConversationTree,
  projectIndexMarkdown,
  archiveProjectDirectories,
  summarizeArchiveInput,
  type ArchiveSummarizer,
} from "../src/core/archive/conversation-archive.js";
import { convertToLlm, serializeConversation, generateSummary } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { readProjectFile } from "../src/core/agent/pi-sdk.js";
import { archiveSummarizer } from "../src/core/archive/conversation-archive-model.js";
import type { ArchiveMode } from "../src/core/archive/conversation-archive-service.js";
import { projectSession } from "../src/shared/session.js";
import { PiRuntime } from "../src/core/agent/pi-runtime.js";
import { GraphRuntime } from "../src/core/graph/graph-runtime.js";
import { GraphFiles } from "../src/core/graph/graph-files.js";
import type { SessionData } from "../src/core/session/session-codec.js";
import { validateRouteInput } from "../src/shared/contracts.js";
import type { RawSessionEntry } from "../src/shared/types.js";

function fakeGeneration(runtime: GraphRuntime, f: ReturnType<typeof fixture>) {
  const results: Awaited<ReturnType<typeof archiveConversationTree>>[] = [];
  (runtime as any).generateArchive = async (_graphId: string, signal: AbortSignal, mode: ArchiveMode) => {
    const pending = new Set<string>();
    if ((runtime as any).archiveBranchRunning("main")) {
      const before: Set<string> = (runtime as any).rootBefore;
      for (const node of projectSession(f.data.entries, null).nodes)
        if (node.rawEntryIds.some((id) => !before.has(id))) pending.add(node.id);
    }
    const result = await archiveConversationTree({
      ...f,
      data: structuredClone(f.data),
      signal,
      pendingNodeIds: pending,
      agent: mode === "index" ? undefined : f.agent,
      sessionPath: runtime.graph!.main,
    });
    results.push(result);
    return result;
  };
  return results;
}
function activateArchive(runtime: GraphRuntime) {
  const options: any = { resourceLoaderOptions: {} };
  (runtime as any).configureSessionResources({}, options);
  const hooks = new Map<string, Function>();
  options.resourceLoaderOptions.extensionFactories[0].factory({
    on: (event: string, handler: Function) => hooks.set(event, handler),
  });
  hooks.get("session_start")!({}, { sessionManager: { getSessionFile: () => runtime.graph!.main } });
  return hooks;
}

const message = (id: string, parentId: string | null, role: string, content: string): RawSessionEntry => ({
  type: "message",
  id,
  parentId,
  timestamp: "2026-11-13T00:00:00Z",
  message: {
    role,
    content: role === "assistant" || role === "toolResult" ? [{ type: "text", text: content }] : content,
  },
});
const data = (): SessionData => ({
  header: { type: "session", version: 3, id: "../../session", cwd: "/project" },
  entries: [
    message("root", null, "user", "Investigate the bug"),
    message("reply", "root", "assistant", "Two possible solutions"),
    message("a", "reply", "user", "Try A"),
    message("ar", "a", "assistant", "A failed"),
    message("b", "reply", "user", "Try B"),
    message("br", "b", "assistant", "B passed tests"),
    message("a-next", "ar", "user", "A ordinary follow-up"),
    message("b-next", "br", "user", "B ordinary follow-up"),
  ],
});
const serialize = (messages: AgentMessage[]) => serializeConversation(convertToLlm(messages));
function fixture(t: test.TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pix-archive-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inputs: string[] = [];
  const agent: ArchiveSummarizer = {
    model: "faux/test",
    summarize: async (messages, _boundary, scope) => {
      if (scope === "session") return "Session overview.";
      const input = serialize(messages);
      inputs.push(input);
      return `## Result\n${createHash("sha256").update(input).digest("hex")}`;
    },
  };
  return { root, inputs, agent, projectPath: "/project", sessionPath: "/sessions/main.jsonl", data: data() };
}
function sessionMetadata(index: string) {
  return JSON.parse(readFileSync(join(dirname(index), "meta.json"), "utf8"));
}
function intervals(index: string) {
  return new Map<string, any>(sessionMetadata(index).intervals.map((node: any) => [node.nodeId, node]));
}
function nodePages(index: string) {
  return new Map([...intervals(index)].map(([id, meta]) => [id, join(dirname(index), meta.nodePath)]));
}
function links(file: string) {
  return [...readFileSync(file, "utf8").matchAll(/\]\((\.{1,2}\/[^)]+)\)/g)].map((match) =>
    join(dirname(file), decodeURIComponent(match[1]!)),
  );
}

test("native line reads reach the selected project card through the published guide", async (t) => {
  const f = fixture(t);
  const root = join(f.root, ".pix", "memory");
  const dir = join(root, archiveProjectDirectories(f.root)[0]);
  for (let i = 0; i < 100; i++) {
    const folder = join(dir, "other-" + i);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "meta.json"),
      JSON.stringify({
        sessionId: "id-" + i,
        sessionPath: "/history/secret-" + i + ".jsonl",
        title: "导出样式 " + i,
        overview: { text: "导出颜色" },
        unsummarizedNodes: [],
      }),
    );
  }
  f.data.entries.push(sessionInfo("name", "登录 [Web] (100%)"));
  f.agent.summarize = async (_messages, _boundary, scope) =>
    scope === "session" ? "Outcome: 在 Token 失效时合并刷新请求。\nSource: turn:root" : "## Result\nDetailed evidence";
  const result = await archiveConversationTree({ ...f, root, projectPath: f.root });
  const index = join(dir, "index.md");
  const read = async (offset: number, limit: number) => {
    const page = await readProjectFile(f.root, { path: index, offset, limit });
    const block = page.content[0];
    assert.ok(block?.type === "text");
    assert.doesNotMatch(block.text, /secret-|Detailed evidence|source_jsonl/);
    return block.text;
  };
  const guide = await read(1, 16);
  assert.match(guide, /session_guide:/);
  assert.match(guide, /Recent card .*登录.*partial.*Token/);
  const range = /^  offset=(\d+) limit=(\d+) \| .*登录/m.exec(guide);
  assert.ok(range);
  const page = await read(Number(range[1]), Number(range[2]));
  const target = /card offset=(\d+) limit=(\d+) \| 登录/.exec(page);
  assert.ok(target);
  const card = await read(Number(target[1]), Number(target[2]));
  assert.match(card, /2 turns not summarized/);
  assert.match(card, /Token/);
  const link = /\]\((\.\/[^)]+\/index\.md)\)/.exec(card);
  assert.ok(link);
  assert.equal(join(dir, decodeURIComponent(link[1]!)), result.path);
});

test("guide references survive variable-length cards, duplicate titles and multiline input", () => {
  for (const count of [1, 4, 5, 10, 11, 1001]) {
    const rows = Array.from({ length: count }, (_, i) => ({
      name: "folder-" + i,
      title: "同名\nsession",
      path: "/session-" + i + ".jsonl",
      card: "ID-" + i + (i % 2 ? "\nCoverage unknown." : ""),
    }));
    const index = projectIndexMarkdown("项目", rows);
    const lines = index.split("\n");
    const metadata = parseYaml(index.split("---\n")[1]!);
    assert.deepEqual(
      metadata.source_jsonl,
      rows.map((row) => row.path),
    );
    assert.equal(Boolean(metadata.session_guide), count > 4);
    if (count <= 4) continue;
    const visited = new Set();
    for (const page of index.matchAll(/^  offset=(\d+) limit=(\d+) \| /gm)) {
      const start = Number(page[1]) - 1;
      for (const line of lines.slice(start, start + Number(page[2]))) {
        const row = /card offset=(\d+) limit=(\d+) .*ID-(\d+)$/.exec(line);
        assert.ok(row, line);
        const from = Number(row[1]) - 1;
        const card = lines.slice(from, from + Number(row[2]));
        assert.ok(card[0]!.includes("./folder-" + row[3] + "/index.md"));
        assert.equal(card[2], "  > ID-" + row[3]);
        assert.equal(lines[from + card.length], "");
        visited.add(row[3]);
      }
    }
    assert.equal(visited.size, count);
  }
});

test("multiple roots retain their own pages and summaries", async (t) => {
  const f = fixture(t);
  f.data.entries = [message("a", null, "user", "First root"), message("b", null, "user", "Second root")];
  const result = await archiveConversationTree(f);
  const pages = nodePages(result.path);
  assert.deepEqual([...pages.keys()].sort(), ["turn:a", "turn:b"]);
  for (const page of pages.values()) {
    assert.equal(dirname(page), join(dirname(result.path), "nodes"));
    assert.ok(links(page).includes(result.path));
  }
  assert.equal(readdirSync(join(dirname(result.path), "paths")).length, 2);
  assert.equal((await archiveConversationTree(f)).reused, 2);
});

test("the same imported session identity can generate in different projects concurrently", async (t) => {
  const a = fixture(t),
    b = fixture(t);
  a.projectPath = "/project-a";
  b.projectPath = "/project-b";
  const results = await Promise.allSettled([archiveConversationTree(a), archiveConversationTree(b)]);
  for (const result of results) {
    assert.equal(result.status, "fulfilled", result.status === "rejected" ? String(result.reason) : "");
    if (result.status === "fulfilled") assert.equal(result.value.nodeCount, 3);
  }
});

test("sanitized sibling identities cannot overwrite each other's summary pages", async (t) => {
  const f = fixture(t);
  f.data.entries = [
    message("root", null, "user", "Investigate"),
    message("reply", "root", "assistant", "Two branches"),
    message("a:b", "reply", "user", "Same branch"),
    message("ar", "a:b", "assistant", "A failed"),
    message("a/b", "reply", "user", "Same branch"),
    message("br", "a/b", "assistant", "B passed"),
  ];
  const result = await archiveConversationTree(f),
    pages = nodePages(result.path);
  assert.equal(pages.size, 3);
  assert.notEqual(pages.get("turn:a:b"), pages.get("turn:a/b"));
  const records = intervals(result.path);
  const first = records.get("turn:a:b"),
    second = records.get("turn:a/b");
  assert.notEqual(first.pathPage, second.pathPage);
  assert.notEqual(first.summary, second.summary);
  assert.equal((await archiveConversationTree(f)).generated, 0);
});

test("archive paths respect individual directory component limits", async (t) => {
  const f = fixture(t);
  f.projectPath = "/" + ["p".repeat(100), "q".repeat(100), "r".repeat(100)].join("/");
  const id = "x".repeat(300);
  f.data.entries = [
    message(id, null, "user", "A descriptive root task"),
    message("reply", id, "assistant", "Evidence"),
  ];
  const result = await archiveConversationTree(f);
  assert.ok(Buffer.byteLength(basename(dirname(dirname(result.path)))) <= 255);
  assert.equal(basename(dirname(result.path)), "A descriptive root task");
  const pages = nodePages(result.path);
  assert.equal(pages.size, 1);
  assert.ok(Buffer.byteLength(basename(pages.values().next().value!)) <= 255);
  assert.equal((await archiveConversationTree(f)).generated, 0);
});

test("same-title sessions with long imported identities keep valid distinct directories", async (t) => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  f.data.header.id = "x".repeat(240);
  const second = await archiveConversationTree(f);
  assert.notEqual(first.path, second.path);
  assert.ok(existsSync(first.path));
  assert.ok(Buffer.byteLength(basename(dirname(second.path))) <= 255);
  assert.equal((await archiveConversationTree(f)).generated, 0);
});

test("quarantine accepts legacy session directories near the component limit", async (t) => {
  const f = fixture(t),
    first = await archiveConversationTree(f);
  const projectDir = dirname(dirname(first.path)),
    duplicate = join(projectDir, "d".repeat(250));
  await fsPromises.cp(dirname(first.path), duplicate, { recursive: true });
  const result = await archiveConversationTree(f);
  assert.equal(result.generated, 0);
  assert.ok(existsSync(result.path));
  assert.ok(!existsSync(duplicate));
  const quarantined = readdirSync(projectDir).find((name) => name.startsWith(".duplicate-"));
  assert.ok(quarantined);
  assert.equal(
    JSON.parse(readFileSync(join(projectDir, quarantined, "meta.json"), "utf8")).sessionId,
    f.data.header.id,
  );
});

test(
  "a title collision during generation keeps the published tree within its path budget",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = fixture(t),
      limit = process.platform === "darwin" ? 1000 : 4000;
    const budget = limit - 300;
    while (Buffer.byteLength(f.root) < budget)
      f.root = join(f.root, "p".repeat(Math.max(1, Math.min(100, budget - Buffer.byteLength(f.root) - 1))));
    mkdirSync(f.root, { recursive: true });
    const id = "r".repeat(200);
    f.data.entries = [message(id, null, "user", "Investigate the bug"), message("reply", id, "assistant", "Evidence")];
    const sibling = structuredClone(f.data);
    sibling.header.id = "s".repeat(180);
    let published = false;
    const agent = {
      ...f.agent,
      summarize: async (...args: Parameters<ArchiveSummarizer["summarize"]>) => {
        if (!published) {
          published = true;
          await archiveConversationTree(f);
        }
        return f.agent.summarize(...args);
      },
    };
    const second = await archiveConversationTree({ ...f, data: sibling, agent });
    for (const path of nodePages(second.path).values()) assert.ok(Buffer.byteLength(path) + 41 <= limit);
    assert.equal((await archiveConversationTree({ ...f, data: sibling })).generated, 0);
  },
);

test("project-index publication failure rolls back a renamed session and its links", async (t) => {
  const f = fixture(t),
    first = await archiveConversationTree(f);
  const projectIndex = join(dirname(dirname(first.path)), "index.md");
  const previous = readFileSync(projectIndex, "utf8"),
    session = readFileSync(first.path, "utf8");
  f.data.entries.push({ type: "session_info", id: "renamed", parentId: "br", timestamp: "", name: "Renamed session" });
  const rename = fsPromises.rename;
  t.mock.method(fsPromises, "rename", async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
    if (to === projectIndex) throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(archiveConversationTree(f), /Disk full/);
    assert.equal(readFileSync(projectIndex, "utf8"), previous);
    assert.equal(readFileSync(first.path, "utf8"), session);
    assert.equal(existsSync(join(dirname(projectIndex), "Renamed session")), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal((await archiveConversationTree(f)).generated, 0);
});

for (const installed of [false, true])
  test(`crash recovery repairs project links before model failure (installed=${installed})`, async (t) => {
    const f = fixture(t),
      first = await archiveConversationTree(f);
    const projectDir = dirname(dirname(first.path));
    const backup = join(
      projectDir,
      `.previous-${createHash("sha256").update(JSON.stringify(f.data.header.id)).digest("hex").slice(0, 20)}`,
    );
    // Filesystem states left by SIGKILL before/after installing a renamed session.
    renameSync(dirname(first.path), backup);
    if (installed) await fsPromises.cp(backup, join(projectDir, "New title"), { recursive: true });
    f.data.entries.push({ type: "session_info", id: "rename", parentId: "br", timestamp: "", name: "New title" });
    f.data.entries[1]!.message = { role: "assistant", content: [{ type: "text", text: "Changed evidence" }] };
    f.agent.summarize = async () => {
      throw new Error("Model unavailable after restart");
    };
    const rename = fsPromises.rename;
    t.mock.method(
      fsPromises,
      "rename",
      async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
        if (to === join(projectDir, "index.md")) throw new Error("Index unavailable during recovery");
        return rename(from, to);
      },
    );
    syncBuiltinESMExports();
    try {
      await assert.rejects(archiveConversationTree(f), /Index unavailable/);
      assert.ok(existsSync(backup), "failed navigation recovery must retain its retry marker and backup");
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    await assert.rejects(archiveConversationTree(f), /Model unavailable/);
    const index = readFileSync(join(projectDir, "index.md"), "utf8");
    const targets = [...index.matchAll(/\]\((\.\/[^)]+)\)/g)].map((match) => match[1]!);
    assert.equal(targets.length, 1);
    for (const target of targets) assert.ok(existsSync(join(projectDir, decodeURIComponent(target))), target);
  });

test("archive markdown destinations encode unmatched parentheses in semantic names", async (t) => {
  const f = fixture(t);
  f.data.entries[0]!.message = { role: "user", content: "Investigate ) # bug" };
  f.data.entries[2]!.message = { role: "user", content: "Try A )" };
  const result = await archiveConversationTree(f);
  for (const path of [result.path, join(dirname(dirname(result.path)), "index.md")]) {
    const markdown = readFileSync(path, "utf8");
    assert.ok(markdown.includes("%29"));
    for (const [, target] of markdown.matchAll(/\]\((\.\/[^\n]+?)\)/g))
      assert.ok(existsSync(join(dirname(path), decodeURIComponent(target!))), target);
  }
});

test("archive mirrors the graph, owns metadata/navigation, and reuses unchanged summaries", async (t) => {
  const f = fixture(t);
  const before = JSON.stringify(f.data);
  const first = await archiveConversationTree(f);
  assert.equal(first.generated, 3);
  assert.equal(JSON.stringify(f.data), before, "source history must not change");
  assert.ok(!relative(f.root, first.path).startsWith(".."));
  const pages = nodePages(first.path);
  const sessionMeta = JSON.parse(readFileSync(join(dirname(first.path), "meta.json"), "utf8"));
  assert.equal(sessionMeta.summaryScope, "session-tree");
  assert.equal(sessionMeta.summaryCoverage, "partial");
  assert.deepEqual(sessionMeta.unsummarizedNodes.map((node: any) => node.id).sort(), ["turn:a-next", "turn:b-next"]);
  assert.deepEqual(sessionMeta.summarySourceNodeIds, ["turn:root", "turn:a", "turn:b"]);
  assert.equal(sessionMeta.summaryFormat, "path-index");
  assert.equal(sessionMeta.schemaVersion, 11);
  const [rootSummary] = sessionMeta.summaryTree;
  assert.equal(rootSummary.nodeId, "turn:root");
  assert.deepEqual(
    rootSummary.children.map((node: any) => [node.nodeId, node.parentId]),
    [
      ["turn:a", "turn:root"],
      ["turn:b", "turn:root"],
    ],
  );
  const records = intervals(first.path);
  for (const node of [rootSummary, ...rootSummary.children])
    assert.equal(node.summary, records.get(node.nodeId).summary);
  assert.ok(readFileSync(first.path, "utf8").includes(sessionMeta.summary));
  assert.equal(f.inputs.length, 3, "three interval inputs, separate from the session overview");
  for (const page of pages.values()) assert.equal(dirname(page), join(dirname(first.path), "nodes"));
  const aMeta = records.get("turn:a");
  assert.deepEqual(aMeta.segmentNodeIds, ["turn:a"]);
  assert.deepEqual(
    aMeta.unsummarizedNodes.map((node: any) => node.id),
    ["turn:a-next"],
  );
  assert.ok(!f.inputs[0]!.includes("Try A"), "descendants never enter ancestor summaries");
  const aInput = f.inputs.find((input) => input.includes("Try A"))!;
  assert.ok(!aInput.includes("B passed tests"));
  assert.ok(links(pages.get("turn:root")!).includes(pages.get("turn:a")!));
  const second = await archiveConversationTree(f);
  assert.equal(second.generated, 0);
  assert.equal(second.reused, 3);
  assert.equal(f.inputs.length, 3);
  f.data.entries.find((entry) => entry.id === "ar")!.message = {
    role: "assistant",
    content: [{ type: "text", text: "A fixed and verified" }],
  };
  const third = await archiveConversationTree(f);
  assert.equal(third.generated, 1, "only the changed interval calls the model");
  assert.equal(third.reused, 2, "ancestor and sibling contexts are unchanged");
});

test("session summary preserves nested sibling decisions and replaces legacy flat summaries without model calls", async (t) => {
  const f = fixture(t);
  f.data.entries = [
    message("root", null, "user", "Shared constraints"),
    message("a", "root", "user", "Investigate A"),
    message("b", "root", "user", "Investigate B"),
    message("withdraw", "a", "user", "Abandon A"),
    message("retain", "a", "user", "Retain A"),
  ];
  const decisions: Record<string, string> = {
    "Shared constraints": "## Constraints\nNever deploy.",
    "Investigate A": "## Progress\nA failed.",
    "Investigate B": "## Progress\nB is untested.",
    "Abandon A": "## Decision\nAbandon A in this branch.",
    "Retain A": "## Decision\nKeep A in this branch.",
  };
  const requests: AgentMessage[][] = [];
  f.agent.summarize = async (messages, _boundary, scope) => {
    if (scope === "session") return "Shared constraints and branch-specific decisions.";
    requests.push(messages);
    assert.equal(messages.length, 1, "siblings never share a model request");
    const first = messages[0];
    assert.ok(first?.role === "user");
    return decisions[String(first.content)]!;
  };
  const first = await archiveConversationTree(f);
  const metaPath = join(dirname(first.path), "meta.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  const [root] = meta.summaryTree,
    [a, b] = root.children;
  assert.equal(root.summary, decisions["Shared constraints"]);
  assert.equal(b.nodeId, "turn:b");
  assert.deepEqual(
    a.children.map((node: any) => [node.nodeId, node.parentId, node.summary]),
    [
      ["turn:withdraw", "turn:a", decisions["Abandon A"]],
      ["turn:retain", "turn:a", decisions["Retain A"]],
    ],
  );
  assert.equal(requests.length, 5);
  const markdown = readFileSync(first.path, "utf8");
  assert.equal(links(first.path).filter((path) => basename(dirname(path)) === "paths").length, 3);
  assert.match(markdown, /Abandon A/);
  assert.match(markdown, /Retain A/);
  assert.doesNotMatch(markdown, /Recorded next steps:/);
  writeFileSync(
    metaPath,
    JSON.stringify({
      ...meta,
      schemaVersion: 5,
      summaryTree: undefined,
      summaryFormat: undefined,
      summaryInputHash: "legacy-flat-input",
      summary: "A is globally abandoned",
    }),
  );
  writeFileSync(first.path, "A is globally abandoned");
  const refreshed = await archiveConversationTree(f);
  assert.equal(refreshed.generated, 0);
  assert.equal(refreshed.reused, 5);
  assert.equal(requests.length, 5);
  assert.equal(readFileSync(first.path, "utf8"), markdown);
});

test("switching summary models preserves legacy and current caches and their original model metadata", async (t) => {
  const f = fixture(t);
  const messagesByLeaf = new Map<string, AgentMessage[]>();
  const summarize = f.agent.summarize;
  f.agent.summarize = async (messages, leaf, scope) => {
    if (scope === "session") return summarize(messages, leaf, scope);
    messagesByLeaf.set(leaf, messages);
    return summarize(messages, leaf);
  };
  const first = await archiveConversationTree(f);
  const path = join(dirname(first.path), "meta.json");
  const document = sessionMetadata(first.path);
  const before = intervals(first.path);
  const projection = projectSession(f.data.entries, null);
  for (const meta of document.intervals) {
    const id = meta.nodeId;
    const node = projection.nodes.find((node) => node.id === id)!;
    // Reproduce the pre-change fingerprint to verify existing on-disk summaries survive.
    meta.sourceHash = createHash("sha256")
      .update(
        JSON.stringify({
          scope: "branch-interval",
          parentId: meta.parentId,
          nodeId: id,
          messages: messagesByLeaf
            .get(node.leafEntryId)!
            .map((message, index) => ({ id: meta.summarySourceEntryIds[index], message })),
          prompt: ARCHIVE_PROMPT_VERSION,
          model: meta.model,
        }),
      )
      .digest("hex");
  }
  writeFileSync(path, JSON.stringify(document));
  f.agent.model = "other/model:high";
  for (let i = 0; i < 2; i++) {
    const result = await archiveConversationTree(f);
    assert.equal(result.generated, 0);
    assert.equal(result.reused, 3);
    const current = intervals(result.path);
    assert.equal(current.size, before.size);
    for (const [id, meta] of current) {
      assert.equal(meta.summary, before.get(id).summary);
      assert.equal(meta.generatedAt, before.get(id).generatedAt);
      assert.equal(meta.model, "faux/test");
    }
  }
  assert.equal(f.inputs.length, 3);
  f.data.entries.find((entry) => entry.id === "ar")!.message = {
    role: "assistant",
    content: [{ type: "text", text: "Changed A" }],
  };
  const changed = await archiveConversationTree(f);
  assert.equal(changed.generated, 1);
  assert.equal(changed.reused, 2);
  assert.equal(intervals(changed.path).get("turn:a").model, "other/model:high");
  assert.equal(intervals(changed.path).get("turn:b").model, "faux/test");
  const meta = JSON.parse(readFileSync(join(dirname(changed.path), "meta.json"), "utf8"));
  assert.equal(meta.model, null, "mixed summaries must not claim a single generating model");
  assert.deepEqual(meta.models.sort(), ["faux/test", "other/model:high"]);
  assert.equal(meta.summaryTree[0].children[0].model, "other/model:high");
});

test("failure and cancellation preserve the installed archive; deleted nodes disappear on success", async (t) => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const oldPaths = nodePages(first.path);
  const before = readFileSync(oldPaths.get("turn:root")!, "utf8");
  f.data.entries.find((entry) => entry.id === "ar")!.message = {
    role: "assistant",
    content: [{ type: "text", text: "Changed" }],
  };
  await assert.rejects(
    archiveConversationTree({
      ...f,
      agent: {
        ...f.agent,
        summarize: async () => {
          throw new Error("provider down");
        },
      },
    }),
    /provider down/,
  );
  assert.equal(readFileSync(oldPaths.get("turn:root")!, "utf8"), before);
  const abort = new AbortController();
  abort.abort(new Error("cancelled"));
  await assert.rejects(archiveConversationTree({ ...f, signal: abort.signal }), /cancelled/);
  assert.equal(readFileSync(oldPaths.get("turn:root")!, "utf8"), before);
  f.data.entries = f.data.entries.filter((entry) => !["b", "br", "b-next"].includes(entry.id));
  const next = await archiveConversationTree(f);
  assert.equal(nodePages(next.path).has("turn:b"), false);
  assert.ok(!existsSync(oldPaths.get("turn:b")!));
  assert.ok(
    readdirSync(dirname(dirname(next.path))).every(
      (name) => !name.startsWith(".pending-") && !name.startsWith(".previous-"),
    ),
  );
});

test("node input applies branch edits, retains roles, omits media bytes and reasoning", async (t) => {
  const f = fixture(t);
  f.data.entries.push({
    type: "context_edit",
    id: "edit",
    parentId: "ar",
    timestamp: "",
    targetId: "ar",
    replacement: { content: "Corrected A" },
  });
  f.data.entries.find((entry) => entry.id === "br")!.message = {
    role: "assistant",
    content: [
      { type: "text", text: "B verified\nSecond line" },
      { type: "thinking", thinking: "private reasoning" },
      { type: "image", data: "BASE64SECRET", mimeType: "image/png" },
    ],
  };
  await archiveConversationTree(f);
  const a = f.inputs.find((input) => input.includes("Try A"))!;
  assert.ok(a.includes("Corrected A"));
  assert.ok(a.includes("[Assistant]:"));
  assert.ok(!a.includes("A failed"));
  assert.ok(!f.inputs.join().includes("BASE64SECRET"));
  assert.ok(!f.inputs.join().includes("private reasoning"));
  assert.ok(!f.inputs.join().includes("non-text media omitted"));
  assert.ok(f.inputs.join().includes("B verified\nSecond line"), "text keeps real line breaks, not JSON escapes");
});

test("archive selection passes native messages whole to the SDK summarizer", async () => {
  const requests: AgentMessage[][] = [];
  const messages = [
    { id: "u", message: { role: "user", content: "Investigate", timestamp: 0 } },
    {
      id: "log",
      message: {
        role: "toolResult",
        toolCallId: "call",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: "界\n".repeat(30000) + "TAIL" }],
        timestamp: 0,
      },
    },
    { id: "a", message: { role: "user", content: "Still unresolved", timestamp: 0 } },
  ] as { id: string; message: AgentMessage }[];
  const result = await summarizeArchiveInput(
    messages,
    {
      model: "test",
      summarize: async (input) => {
        requests.push(input);
        return "  Summary  ";
      },
    },
    "a",
  );
  assert.equal(result, "Summary");
  assert.deepEqual(requests, [messages.map((entry) => entry.message)]);
  await assert.rejects(
    summarizeArchiveInput(messages, { model: "test", summarize: async () => " " }, "a"),
    /empty summary/,
  );
});

test("interval summaries include intermediate turns but exclude the previous key node", async (t) => {
  const f = fixture(t);
  f.data.entries = f.data.entries.filter((entry) => entry.id !== "b-next");
  f.data.entries.push(
    message("middle", "br", "user", "Inspect the result"),
    message("middle-answer", "middle", "assistant", "Intermediate evidence"),
    message("follow", "middle-answer", "user", "Explain the preceding result"),
  );
  f.data.entries.push(message("x", "follow", "user", "Next option 1"), message("y", "follow", "user", "Next option 2"));
  await archiveConversationTree(f);
  const input = f.inputs.find((input) => input.includes("Explain the preceding result"))!;
  assert.ok(input.includes("Intermediate evidence"));
  assert.ok(!input.includes("B passed tests"), "the branch start has its own summary");
  assert.ok(!input.includes("A failed"));
  assert.ok(!input.includes("Investigate the bug"));
});

test("context overflow propagates without partial requests or replacing the installed archive", async (t) => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const oldDir = dirname(first.path);
  const before = readFileSync(join(oldDir, "meta.json"), "utf8");
  const longText = "debug\n".repeat(20000) + "FINAL";
  f.data.entries.find((entry) => entry.id === "ar")!.message = {
    role: "assistant",
    content: [{ type: "text", text: longText }],
  };
  const requests: string[] = [];
  const overflow = new Error("Maximum context length exceeded");
  await assert.rejects(
    archiveConversationTree({
      ...f,
      agent: {
        ...f.agent,
        summarize: async (input, boundaryId, scope) => {
          requests.push(serialize(input));
          throw overflow;
        },
      },
    }),
    (error) => error === overflow,
  );
  assert.equal(requests.length, 1);
  assert.ok(requests[0]!.includes(longText));
  assert.equal(readFileSync(join(oldDir, "meta.json"), "utf8"), before);
});

test("intermediate messages are filtered by the actual selected path", async (t) => {
  const f = fixture(t);
  f.data.entries = [
    message("root", null, "user", "Question"),
    message("middle", "root", "user", "Compare answers"),
    message("a", "middle", "assistant", "A_ONLY"),
    message("b", "middle", "assistant", "B_ONLY"),
    message("follow", "a", "user", "Continue A"),
    message("x", "follow", "user", "Next option 1"),
    message("y", "follow", "user", "Next option 2"),
  ];
  const result = await archiveConversationTree(f);
  const input = f.inputs.find((input) => input.includes("Continue A"))!;
  assert.ok(input.includes("A_ONLY"));
  assert.ok(!input.includes("B_ONLY"));
  const meta = intervals(result.path).get("turn:follow");
  assert.equal(meta.summaryScope, "branch-interval");
  assert.deepEqual(meta.summarySourceEntryIds, ["middle", "a", "follow"]);
});

test("unanswered linear turns update only coverage", async (t) => {
  const f = fixture(t);
  f.data.entries = Array.from({ length: 60 }, (_, i) => message(`n${i}`, i ? `n${i - 1}` : null, "user", `Turn ${i}`));
  const result = await archiveConversationTree(f);
  const pages = nodePages(result.path);
  assert.equal(result.sourceNodeCount, 60);
  assert.equal(result.nodeCount, 1);
  assert.equal(f.inputs.length, 1);
  assert.deepEqual([...pages.keys()], ["turn:n0"]);
  const meta = JSON.parse(readFileSync(join(dirname(result.path), "meta.json"), "utf8"));
  assert.equal(meta.summaryCoverage, "partial");
  assert.deepEqual(
    meta.unsummarizedNodes.map((node: any) => node.id),
    f.data.entries.slice(1).map((entry) => `turn:${entry.id}`),
  );
  assert.equal(meta.unsummarizedNodes[0].parentId, "turn:n0");
  assert.equal(meta.unsummarizedNodes.at(-1).parentId, "turn:n58");
  assert.deepEqual(meta.unsummarizedNodes.at(-1).sourceEntryIds, ["n59"]);
  assert.ok(!f.inputs.join().includes("Turn 59"));
  assert.match(readFileSync(result.path, "utf8"), /Coverage: 1\/60/);
  f.data.entries.push(message("n60", "n59", "user", "Another ordinary turn"));
  const extended = await archiveConversationTree(f);
  assert.equal(extended.generated, 0);
  assert.equal(extended.reused, 1);
  assert.equal(f.inputs.length, 1, "growing an unbounded interval does not call the model");
  assert.equal(nodePages(extended.path).size, 1);
  const updatedMeta = JSON.parse(readFileSync(join(dirname(extended.path), "meta.json"), "utf8"));
  assert.equal(updatedMeta.unsummarizedNodes.at(-1).id, "turn:n60");
  assert.match(readFileSync(extended.path, "utf8"), /Coverage: 1\/61/);
});

test("new forks create branch-start intervals and removed boundaries return to metadata", async (t) => {
  const f = fixture(t);
  f.data.entries = [
    message("root", null, "user", "ROOT"),
    message("middle", "root", "user", "MIDDLE"),
    message("fork", "middle", "user", "FORK"),
    message("left", "fork", "user", "LEFT"),
    message("tip", "left", "user", "TIP"),
    message("right", "fork", "user", "RIGHT"),
  ];
  const first = await archiveConversationTree(f);
  let records = intervals(first.path);
  assert.deepEqual([...records.keys()].sort(), ["turn:fork", "turn:left", "turn:right", "turn:root"]);
  const meta = (id: string) => records.get(`turn:${id}`);
  assert.deepEqual(meta("fork").segmentNodeIds, ["turn:middle", "turn:fork"]);
  f.data.entries.find((entry) => entry.id === "left")!.message = { role: "user", content: "LEFT EDITED" };
  const edited = await archiveConversationTree(f);
  assert.equal(edited.generated, 1);
  assert.equal(edited.reused, 3);
  f.data.entries.push(message("end", "tip", "user", "END"));
  const extended = await archiveConversationTree(f);
  records = intervals(extended.path);
  assert.equal(records.has("turn:tip"), false);
  assert.equal(records.has("turn:end"), false);
  assert.equal(extended.generated, 0);
  assert.equal(extended.reused, 4);
  // A fork makes both outgoing first nodes summary boundaries.
  f.data.entries.push(message("alternative", "left", "user", "ALTERNATIVE"));
  const branched = await archiveConversationTree(f);
  records = intervals(branched.path);
  assert.deepEqual(meta("left").segmentNodeIds, ["turn:left"]);
  assert.equal(meta("left").parentId, "turn:fork");
  assert.equal(meta("tip").parentId, "turn:left");
  assert.equal(meta("alternative").parentId, "turn:left");
  assert.deepEqual(meta("tip").segmentNodeIds, ["turn:tip"]);
  assert.equal(branched.generated, 2);
  assert.equal(branched.reused, 4);
  assert.ok(f.inputs.some((input) => input.includes("LEFT EDITED")));
  const sessionMeta = JSON.parse(readFileSync(join(dirname(branched.path), "meta.json"), "utf8"));
  const covered = [...records.keys()].flatMap((id) => meta(id.slice(5)).segmentNodeIds);
  const uncovered = sessionMeta.unsummarizedNodes.map((node: any) => node.id);
  assert.equal(covered.length, 7);
  assert.deepEqual(uncovered, ["turn:end"]);
  assert.equal(new Set([...covered, ...uncovered]).size, 8);
  f.data.entries.push(message("new", "middle", "user", "NEW BRANCH"));
  const moved = await archiveConversationTree(f);
  records = intervals(moved.path);
  assert.equal(meta("fork").parentId, "turn:middle");
  assert.deepEqual(meta("fork").segmentNodeIds, ["turn:fork"]);
  assert.equal(moved.generated, 3);
  assert.equal(moved.reused, 5);
  f.data.entries = f.data.entries.filter((entry) => entry.id !== "alternative");
  const removed = await archiveConversationTree(f);
  assert.equal(nodePages(removed.path).has("turn:left"), true, "left remains the first node of a branch");
  assert.equal(nodePages(removed.path).has("turn:tip"), false);
  const removedMeta = JSON.parse(readFileSync(join(dirname(removed.path), "meta.json"), "utf8"));
  assert.ok(removedMeta.unsummarizedNodes.some((node: any) => node.id === "turn:tip"));
});

test("independent verification replaces stale work in the project card and cites its settled tail", async (t) => {
  const f = fixture(t);
  f.data.entries = [
    message("root", null, "user", "Investigate duplicate notifications"),
    message("review", "root", "assistant", "d67f568 PARTIAL. Verify 259cd832."),
    message("verify", "review", "user", "Verify 259cd832 independently"),
    message("report", "verify", "assistant", "259cd832 PASS on the polluted fixture"),
  ];
  let overviewCalls = 0;
  f.agent.summarize = async (messages, _id, scope, _sources, previous) => {
    const previousSummary = previous?.summary;
    if (scope !== "session") {
      const input = serialize(messages);
      if (input.includes("Confirmed")) {
        assert.doesNotMatch(input, /259cd832 PASS/);
        assert.match(previousSummary ?? "", /259cd832 PASS/);
      }
      return [previousSummary, input].filter(Boolean).join("\n");
    }
    overviewCalls++;
    const [root] = JSON.parse(String((messages[0] as any).content)).summaryTree;
    assert.match(root.summary, /d67f568 PARTIAL/);
    if (!root.children.length) return "Outcome: d67f568 PARTIAL. Verify 259cd832.\nSource: turn:root";
    const [tail] = root.children;
    assert.match(tail.summary, /259cd832 PASS/);
    assert.doesNotMatch(tail.summary, /d67f568 PARTIAL|Still running/);
    return `Outcome: d67f568 PARTIAL; 259cd832 PASS.\nSource: ${tail.nodeId}`;
  };
  const first = await archiveConversationTree({ ...f, pendingNodeIds: new Set(["turn:verify"]) });
  const projectDir = dirname(dirname(first.path));
  const card = () => readFileSync(join(projectDir, "index.md"), "utf8");
  assert.match(card(), /Latest uncovered: Verify 259cd832 independently/);
  assert.doesNotMatch(card(), /PASS/);
  const settled = await archiveConversationTree(f);
  assert.deepEqual([settled.generated, settled.reused], [1, 1]);
  assert.match(card(), /d67f568 PARTIAL; 259cd832 PASS/);
  assert.doesNotMatch(card(), /Verify 259cd832\.|Latest uncovered/);
  const citation = /\[Branch summary\]\(([^)]+)\)/.exec(card())![1]!;
  assert.match(readFileSync(join(projectDir, decodeURIComponent(citation)), "utf8"), /259cd832 PASS/);
  f.data.entries.push(
    message("next", "report", "user", "Another check"),
    message("busy", "next", "assistant", "Still running"),
  );
  await archiveConversationTree({ ...f, pendingNodeIds: new Set(["turn:next"]) });
  assert.match(card(), /259cd832 PASS[\s\S]*Latest uncovered: Another check/);
  assert.equal(overviewCalls, 2, "running work preserves the settled tail and its cached overview");
  f.data.entries.pop();
  f.data.entries.push(message("confirm", "next", "assistant", "Confirmed"));
  const extended = await archiveConversationTree(f);
  assert.deepEqual([...nodePages(extended.path).keys()], ["turn:root", "turn:next"]);
  assert.deepEqual([extended.generated, extended.reused], [1, 1]);
  assert.equal((await archiveConversationTree(f)).generated, 0);
  assert.equal(overviewCalls, 3);
});

test("a new fork backfills both branch starts and later continuation keeps their pages stable", async (t) => {
  const f = fixture(t);
  f.data.entries = [
    message("root", null, "user", "ROOT"),
    message("fork", "root", "user", "FORK"),
    message("old", "fork", "user", "Original path"),
    message("old-reply", "old", "assistant", "Original reply"),
    message("tail", "old-reply", "user", "Ordinary continuation"),
  ];
  const initial = await archiveConversationTree(f);
  assert.deepEqual([...nodePages(initial.path).keys()], ["turn:root", "turn:old"]);
  const count = f.inputs.length;
  f.data.entries.push(
    message("new", "fork", "user", "New path"),
    message("new-reply", "new", "assistant", "New reply"),
  );
  const branched = await archiveConversationTree(f);
  const pages = nodePages(branched.path);
  assert.deepEqual([...pages.keys()].sort(), ["turn:fork", "turn:new", "turn:old", "turn:root"]);
  for (const id of ["turn:old", "turn:new"]) assert.ok(links(pages.get(id)!).includes(pages.get("turn:fork")!));
  assert.equal(branched.generated, 3, "fork and both branch starts");
  assert.equal(branched.reused, 1);
  const inputs = f.inputs.slice(count);
  const oldInput = inputs.find((input) => input.startsWith("[User]: Original path"))!;
  assert.ok(oldInput.includes("Original reply"));
  assert.ok(!oldInput.includes("New reply"));
  assert.ok(!oldInput.includes("Ordinary continuation"));
  const oldMeta = intervals(branched.path).get("turn:old");
  assert.deepEqual(oldMeta.summarySourceEntryIds, ["old", "old-reply"]);
  assert.deepEqual(
    oldMeta.unsummarizedNodes.map((node: any) => node.id),
    ["turn:tail"],
  );
  const forkMarkdown = readFileSync(pages.get("turn:fork")!, "utf8");
  assert.match(forkMarkdown, /\[Original path\]/);
  assert.match(forkMarkdown, /\[New path\]/);
  f.data.entries.push(message("next", "new-reply", "user", "More on new path"));
  const extended = await archiveConversationTree(f);
  assert.equal(extended.generated, 0);
  assert.equal(extended.reused, 4);
  assert.deepEqual([...nodePages(extended.path)], [...pages]);
  const newMeta = intervals(extended.path).get("turn:new");
  assert.deepEqual(
    newMeta.unsummarizedNodes.map((node: any) => node.id),
    ["turn:next"],
  );
  // Deleting the new branch removes the fork and the former branch-start boundaries.
  f.data.entries = f.data.entries.filter((entry) => !["new", "new-reply", "next"].includes(entry.id));
  const collapsed = await archiveConversationTree(f);
  assert.deepEqual([...nodePages(collapsed.path).keys()], ["turn:root", "turn:old"]);
});

test("regeneration removes legacy leaf directories", async (t) => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const rootDir = dirname(first.path);
  const obsolete = join(rootDir, "legacy-leaf");
  mkdirSync(obsolete);
  writeFileSync(join(obsolete, "meta.json"), JSON.stringify({ nodeId: "turn:a-next", summary: "Old leaf summary" }));
  writeFileSync(join(obsolete, "index.md"), "Old leaf summary");
  const next = await archiveConversationTree(f);
  assert.equal(next.generated, 0);
  assert.equal(existsSync(obsolete), false);
  assert.equal(nodePages(next.path).has("turn:a-next"), false);
});

test("summary uses Pi compact's prompt, serialization, file tracking and transport without an agent turn", async () => {
  const runtime = new PiRuntime(
    "/project",
    null,
    () => {},
    async () => {},
  );
  const model: any = { provider: "test", id: "summary", contextWindow: 32000, maxTokens: 4096 };
  const requests: any[] = [];
  const liveMessages = [{ role: "user", content: "untouched" }];
  const stream = (_: unknown, context: unknown, options: unknown) => {
    requests.push({ context, options });
    return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "## Summary\nDone" }] }) };
  };
  runtime.runtime = {
    session: {
      model,
      thinkingLevel: "off",
      messages: liveMessages,
      agent: { prompt: () => assert.fail("archive must not start an agent turn") },
      settingsManager: { getRetrySettings: () => ({ enabled: false }) },
      modelRuntime: { getPhysicalModel: () => model, streamSimple: stream },
    },
  };
  const selected: AgentMessage[] = [
    { role: "user", content: "source evidence", timestamp: 0 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "PRIVATE_THINKING" },
        { type: "toolCall", id: "write", name: "write", arguments: { path: "src/result.ts", content: "done" } },
      ],
      timestamp: 0,
    } as AgentMessage,
    {
      role: "toolResult",
      toolCallId: "write",
      toolName: "write",
      isError: false,
      content: [{ type: "text", text: "x".repeat(2100) + "HIDDEN_TAIL" }],
      timestamp: 0,
    },
    {
      role: "bashExecution",
      command: "echo HIDDEN_BASH",
      output: "HIDDEN_BASH",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      excludeFromContext: true,
      timestamp: 0,
    } as AgentMessage,
    { role: "custom", customType: "note", content: "Custom context", display: false, timestamp: 0 } as AgentMessage,
  ];
  const abort = new AbortController();
  const agent = await archiveSummarizer(runtime.runtime.session, abort.signal);
  assert.equal(
    await agent.summarize(selected, "boundary"),
    "## Summary\nDone\n\n<modified-files>\nsrc/result.ts\n</modified-files>",
  );
  assert.match(agent.model, /pi-compact@/);
  assert.deepEqual(liveMessages, [{ role: "user", content: "untouched" }]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.cacheRetention, "none");
  assert.equal(requests[0].options.maxTokens, undefined, "no archive-specific output limit");
  const actual = requests[0].context.messages.map(({ role, content }: any) => ({ role, content }));
  await generateSummary(
    selected,
    model,
    undefined,
    undefined,
    undefined,
    abort.signal,
    "Summarize only information explicitly present in the conversation. Do not add assumptions or draw additional conclusions.",
    undefined,
    "off",
    stream as any,
  );
  assert.deepEqual(
    actual,
    requests[1].context.messages.map(({ role, content }: any) => ({ role, content })),
    "same source and custom instructions produce exactly Pi compact's native model input",
  );
  const text = JSON.stringify(actual);
  assert.ok(
    text.includes(
      "Summarize only information explicitly present in the conversation. Do not add assumptions or draw additional conclusions.",
    ),
  );
  assert.ok(text.includes("characters truncated"));
  for (const hidden of ["PRIVATE_THINKING", "HIDDEN_TAIL", "HIDDEN_BASH", "untouched"])
    assert.ok(!text.includes(hidden));
  assert.ok(text.includes("Custom context"));
  const tagged = selected.map((message, index) => ({ id: `entry-${index}`, message }));
  await summarizeArchiveInput(tagged, agent, "boundary");
  const content = requests.at(-1).context.messages.find((message: AgentMessage) => message.role === "user").content;
  const taggedInput = typeof content === "string" ? content : content[0].text;
  assert.ok(taggedInput.includes('[entry_id="entry-1" source="main"]\n[Assistant tool calls]:'));
  assert.ok(taggedInput.includes('[entry_id="entry-2" source="main"]\n[Tool result]: ' + "x".repeat(2000)));
  assert.doesNotMatch(taggedInput, /entry-3|HIDDEN_TAIL|PRIVATE_THINKING/);
  await agent.summarize(
    [
      {
        role: "user",
        content: JSON.stringify({ summaryTree: [{ summary: "Evidence ".repeat(1000) + "FULL_TREE_TAIL" }] }),
        timestamp: 0,
      },
    ],
    "session",
    "session",
  );
  const overviewInput = JSON.stringify(requests.at(-1).context.messages);
  assert.ok(overviewInput.includes("Write a concise session summary from the complete summaryTree."));
  assert.ok(overviewInput.includes("FULL_TREE_TAIL"));
  assert.equal(requests.at(-1).options.maxTokens, undefined);
  assert.equal(requests.length, 4);
  model.contextWindow = 8192;
  await summarizeArchiveInput(
    [{ id: "long-source", message: { role: "user", timestamp: 0, content: "验证".repeat(5000) + "FINAL_RECEIPT" } }],
    agent,
    "long",
  );
  const pages = requests.slice(4);
  assert.ok(pages.length > 1);
  for (const { context, options } of pages) {
    const page = JSON.stringify(context.messages);
    assert.match(page, /long-source/);
    assert.ok(Buffer.byteLength(page) < model.contextWindow);
    assert.ok(options.maxTokens > 0 && options.maxTokens < model.maxTokens);
  }
  assert.match(JSON.stringify(pages.at(-1).context.messages), /FINAL_RECEIPT/);
  assert.match(JSON.stringify(pages.at(-1).context.messages), /previous-summary/);
  abort.abort();
  await assert.rejects(agent.summarize(selected, "boundary"));
  assert.equal(requests.length, 4 + pages.length);
});

test("graph control snapshots full sources and validates graph identity", async (t) => {
  const f = fixture(t);
  const main = join(f.root, "main.jsonl");
  const runtime = new GraphRuntime(
    f.root,
    null,
    () => {},
    async () => {},
  );
  runtime.graph = new GraphFiles(main);
  runtime.main.runtime = {
    session: { sessionManager: { getHeader: () => f.data.header, getEntries: () => f.data.entries } },
  };
  runtime.state = (() => ({ isStreaming: false })) as typeof runtime.state;
  fakeGeneration(runtime, f);
  activateArchive(runtime);
  await assert.rejects(runtime.control({ action: "archiveConversation", graphId: "wrong" }), /same session/);
  const result = (await runtime.control({ action: "archiveConversation", graphId: main })) as {
    path: string;
    nodeCount: number;
  };
  assert.equal(result.nodeCount, 3);
  assert.equal(runtime.busy, false);
  assert.deepEqual(validateRouteInput("agent.control", { action: "archiveConversation", graphId: main }), {
    action: "archiveConversation",
    graphId: main,
  });
  assert.throws(() => validateRouteInput("agent.control", { action: "archiveConversation" }), /graphId/);
});

test("manual summary immediately after opening waits for extension startup", async (t) => {
  const f = fixture(t),
    main = join(f.root, "main.jsonl");
  const runtime = new GraphRuntime(
    f.root,
    null,
    () => {},
    async () => {},
  );
  runtime.graph = new GraphFiles(main);
  runtime.state = (() => ({ isStreaming: false })) as typeof runtime.state;
  fakeGeneration(runtime, f);
  let ready!: () => void;
  runtime.main.extensionStartup = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const result = runtime.control({ action: "archiveConversation", graphId: main });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.inputs.length, 0);
  activateArchive(runtime);
  ready();
  assert.equal(((await result) as { nodeCount: number }).nodeCount, 3);
});

function automaticFixture(t: test.TestContext) {
  const f = fixture(t);
  const events: any[] = [];
  const runtime = new GraphRuntime(
    f.root,
    null,
    (event) => events.push(event),
    async () => {},
  );
  const main = join(f.root, "main.jsonl");
  runtime.graph = new GraphFiles(main);
  runtime.main.runtime = {
    session: {
      model: { provider: "faux", id: "test" },
      sessionManager: { getHeader: () => f.data.header, getEntries: () => f.data.entries },
    },
  };
  runtime.state = (() => ({ isStreaming: false })) as typeof runtime.state;
  const results = fakeGeneration(runtime, f);
  const hooks = activateArchive(runtime);
  (runtime as any).archive.clearCheck();
  t.after(() => (runtime as any).archive?.dispose());
  const settled = (_branchId = "main") => hooks.get("agent_settled")!();
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const drain = async () => {
    for (let i = 0; i < 10; i++) {
      await flush();
      await (runtime as any).archive?.work?.catch(() => {});
      await flush();
      if (!(runtime as any).archive?.work && !(runtime as any).archive?.check) return;
    }
    assert.fail("archive work did not settle");
  };
  return { ...f, runtime, main, events, settled, drain, flush, results };
}

test("settled replies, continuations and branch edits update the index without a model", async (t) => {
  const f = automaticFixture(t);
  f.agent.summarize = async () => assert.fail("automatic indexing must never call a model");
  f.runtime.emit({ type: "agent", payload: { type: "message_update" } });
  await f.drain();
  assert.equal(f.results.length, 0);
  f.settled();
  f.settled();
  await f.drain();
  assert.equal(f.results.length, 1, "adjacent hooks coalesce");
  const index = f.results[0]!.path;
  assert.equal(sessionMetadata(index).summaryStatus, "indexed");
  assert.equal(intervals(index).get("turn:a").summaryStatus, "indexed");
  f.data.entries.push(message("ordinary-follow-up", "b-next", "user", "Not a fork"));
  f.settled();
  await f.drain();
  assert.equal(sessionMetadata(index).nodeCount, 6);
  const before = sessionMetadata(index).sourceHash;
  f.data.entries.find((entry) => entry.id === "ar")!.message = {
    role: "assistant",
    content: [{ type: "text", text: "A now passed" }],
  };
  const child = (f.runtime as any).child({ id: "branch", runId: "run", header: f.data.header }) as PiRuntime;
  child.emit({
    type: "agent",
    payload: { type: "entry_appended", entry: { type: "context_edit" }, branchId: "branch" },
  });
  await f.drain();
  assert.notEqual(sessionMetadata(index).sourceHash, before);
  assert.deepEqual(
    f.results.map((result) => result.generated),
    [0, 0, 0],
  );
  assert.equal(f.events.filter((event) => event.type === "notice").length, 0);
});

test("a manual summary skips an unfinished interval until it settles and the user refreshes", async (t) => {
  const f = automaticFixture(t);
  let streaming = true;
  f.runtime.state = (() => ({ isStreaming: streaming })) as typeof f.runtime.state;
  (f.runtime as any).rootBefore = new Set(
    f.data.entries.filter((entry) => !["a", "ar", "a-next"].includes(entry.id)).map((entry) => entry.id),
  );
  f.runtime.emit({ type: "agent", payload: { type: "entry_appended", entry: { type: "message" } } });
  await f.drain();
  assert.equal(f.results.length, 0, "running-turn writes do not trigger their own index");
  f.settled("finished-branch");
  await f.drain();
  assert.equal(f.inputs.length, 0);
  const indexed = intervals(f.results[0]!.path);
  assert.equal(indexed.get("turn:a").summaryStatus, "pending");
  assert.equal(indexed.get("turn:b").summaryStatus, "indexed");
  const result = (await f.runtime.control({ action: "archiveConversation", graphId: f.main })) as {
    path: string;
    pendingCount: number;
  };
  assert.equal(f.inputs.length, 2, "root and completed interval B");
  assert.ok(f.inputs.some((input) => input.includes("B passed tests")));
  assert.ok(!f.inputs.some((input) => input.includes("A failed")));
  assert.equal(streaming, true);
  assert.equal(result.pendingCount, 1);
  const pendingMeta = intervals(result.path).get("turn:a");
  assert.equal(pendingMeta.summaryStatus, "pending");
  assert.deepEqual(pendingMeta.summarySourceEntryIds, []);
  const sessionMeta = JSON.parse(readFileSync(join(dirname(result.path), "meta.json"), "utf8"));
  assert.deepEqual(
    sessionMeta.summaryTree[0].children.map((node: any) => [node.nodeId, node.status]),
    [
      ["turn:a", "pending"],
      ["turn:b", "ready"],
    ],
  );
  assert.ok(readFileSync(result.path, "utf8").includes("Summary pending:"));
  streaming = false;
  f.settled();
  await f.drain();
  assert.equal(f.inputs.length, 2);
  assert.equal(intervals(result.path).get("turn:a").summaryStatus, "indexed");
  await f.runtime.control({ action: "archiveConversation", graphId: f.main });
  assert.equal(f.inputs.length, 3, "only completed A calls the model");
  assert.equal(intervals(result.path).get("turn:a").summaryStatus, "ready");
});

test("manual refreshes join the same summary and changes during generation only schedule indexing", async (t) => {
  const f = automaticFixture(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const summarize = f.agent.summarize;
  f.agent.summarize = async (...args) => {
    await gate;
    return summarize(...args);
  };
  const manual = f.runtime.control({ action: "archiveConversation", graphId: f.main });
  await f.flush();
  const joined = f.runtime.control({ action: "archiveConversation", graphId: f.main });
  f.data.entries.find((entry) => entry.id === "ar")!.message = {
    role: "assistant",
    content: [{ type: "text", text: "Changed during generation" }],
  };
  f.settled();
  await f.flush();
  release();
  assert.equal(await manual, await joined);
  assert.equal(f.inputs.length, 3);
  await f.drain();
  assert.deepEqual(
    f.results.map((result) => result.generated),
    [3, 0],
  );
  assert.equal(intervals(f.results[1]!.path).get("turn:a").summaryStatus, "indexed");
  await f.runtime.control({ action: "archiveConversation", graphId: f.main });
  assert.equal(f.inputs.length, 4);
  assert.ok(f.inputs.some((input) => input.includes("Changed during generation")));
});

test("index failures surface once and cancellation, storage failure and close clear queued checks", async (t) => {
  const f = automaticFixture(t);
  let calls = 0;
  (f.runtime as any).generateArchive = async () => {
    calls++;
    throw new Error("disk full");
  };
  f.settled();
  await f.drain();
  assert.equal(calls, 1);
  const notices = f.events.filter((event) => event.type === "notice");
  assert.equal(notices.length, 1);
  assert.match(notices[0].payload.message, /indexing failed.*disk full/);
  await f.drain();
  assert.equal(calls, 1, "errors do not cause a retry loop");
  f.settled();
  await f.runtime.control({ action: "abortConversationArchive", graphId: f.main });
  await f.drain();
  assert.equal(calls, 1);
  f.settled();
  (f.runtime as any).writeFailure = "Disk failed before scheduled work ran";
  await f.drain();
  assert.equal(calls, 1);
  (f.runtime as any).writeFailure = undefined;
  f.settled();
  f.runtime.main.runtime = undefined;
  await f.runtime.close();
  await f.drain();
  assert.equal(calls, 1);
});

test("a pending root creates metadata without sending unfinished context to a model", async (t) => {
  const f = fixture(t);
  f.data.entries = [message("root", null, "user", "Unanswered request")];
  const result = await archiveConversationTree({ ...f, pendingNodeIds: new Set(["turn:root"]) });
  assert.equal(result.pendingCount, 1);
  assert.equal(result.generated, 0);
  assert.equal(f.inputs.length, 0);
  const meta = JSON.parse(readFileSync(join(dirname(result.path), "meta.json"), "utf8"));
  assert.equal(meta.summaryStatus, "pending");
  assert.deepEqual(meta.summarySourceNodeIds, []);
  const path = join(dirname(result.path), meta.intervals[0].pathPage);
  assert.match(readFileSync(path, "utf8"), /Unanswered request.*\(pending\).*turn:root/);
});

test("different sessions in one project can generate concurrently", async (t) => {
  const f = fixture(t);
  let started!: () => void;
  const summarizing = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const first = archiveConversationTree({
    ...f,
    agent: {
      ...f.agent,
      summarize: async (input, boundaryId, scope) => {
        started();
        await gate;
        return f.agent.summarize(input, boundaryId, scope);
      },
    },
  });
  // Archive paths are resolved asynchronously before the session lock is acquired.
  await Promise.race([summarizing, first]);
  await assert.rejects(archiveConversationTree(f), /already being generated for this session/);
  const secondData = structuredClone(f.data);
  secondData.header.id = "second-session";
  const second = await archiveConversationTree({ ...f, data: secondData, sessionPath: "/sessions/second.jsonl" });
  assert.equal(second.generated, 3);
  release();
  const completed = await first;
  const projectIndex = readFileSync(join(dirname(dirname(completed.path)), "index.md"), "utf8");
  assert.ok(projectIndex.includes(`/index.md)`));
  assert.ok(readFileSync(second.path, "utf8").includes("/sessions/second.jsonl"));
  assert.ok(readFileSync(completed.path, "utf8").includes("/sessions/main.jsonl"));
  assert.equal((projectIndex.match(/^- \[Investigate the bug\]/gm) ?? []).length, 2);
});

const sessionInfo = (id: string, name: string): RawSessionEntry => ({
  type: "session_info",
  id,
  parentId: "b-next",
  timestamp: "2026-11-13T00:00:00Z",
  name,
});

test("project overview summarizes the complete tree, caches it, and preserves the archive on failure", async (t) => {
  const f = fixture(t);
  f.data.entries = [
    message("root", null, "user", "Compare branches"),
    ...Array.from({ length: 5 }, (_, i) => message(`branch-${i}`, "root", "user", `Branch ${i}`)),
  ];
  const evidence = "Full evidence ".repeat(80) + "TAIL_EVIDENCE";
  const output = "Model-compressed session overview. ".repeat(20) + "OUTPUT_END";
  const trees: any[] = [];
  let intervalCalls = 0;
  let fail = false;
  f.agent.summarize = async (messages, _boundary, scope) => {
    if (scope !== "session") {
      intervalCalls++;
      return `## Goal\n${serialize(messages)}\n${evidence}`;
    }
    assert.equal(messages.length, 1);
    const tree = JSON.parse(String((messages[0] as any).content)).summaryTree;
    trees.push(tree);
    if (fail) throw new Error("overview unavailable");
    return output;
  };
  const first = await archiveConversationTree(f);
  const projectPath = join(dirname(dirname(first.path)), "index.md");
  const project = readFileSync(projectPath, "utf8");
  assert.ok(project.includes(output.slice(0, 280) + "…"));
  assert.ok(!project.includes("OUTPUT_END"));
  assert.equal(trees.length, 1);
  assert.equal(trees[0][0].children.length, 5);
  assert.equal(trees[0][0].children[4].nodeId, "turn:branch-4");
  assert.ok(trees[0][0].children[4].summary.includes(evidence));
  const metaPath = join(dirname(first.path), "meta.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  assert.deepEqual(trees[0], meta.summaryTree);
  assert.equal(meta.overview.text, output);
  await archiveConversationTree(f);
  assert.equal(trees.length, 1, "unchanged full tree reuses the overview");
  assert.equal(intervalCalls, 6);
  // A later branch changes beyond the old excerpt limit.
  f.data.entries.at(-1)!.message = { role: "user", content: `Branch 4 ${evidence} changed` };
  fail = true;
  await assert.rejects(archiveConversationTree(f), /overview unavailable/);
  assert.equal(readFileSync(projectPath, "utf8"), project);
  assert.equal(JSON.parse(readFileSync(metaPath, "utf8")).overview.sourceHash, meta.overview.sourceHash);
  fail = false;
  await archiveConversationTree(f);
  assert.equal(trees.length, 3);
  assert.ok(trees[2][0].children[4].summary.includes("changed"));
  assert.notEqual(JSON.parse(readFileSync(metaPath, "utf8")).overview.sourceHash, meta.overview.sourceHash);
  // Legacy archives gain only the missing session overview.
  const saved = JSON.parse(readFileSync(metaPath, "utf8"));
  delete saved.overview;
  writeFileSync(metaPath, JSON.stringify(saved));
  const beforeIntervals = intervalCalls;
  await archiveConversationTree(f);
  assert.equal(intervalCalls, beforeIntervals);
  assert.equal(trees.length, 4);
});

test("cancelled or empty session overviews cannot publish partially updated archives", async (t) => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const projectPath = join(dirname(dirname(first.path)), "index.md");
  const before = readFileSync(projectPath, "utf8");
  const metaPath = join(dirname(first.path), "meta.json");
  const previousMeta = readFileSync(metaPath, "utf8");
  f.data.entries.find((entry) => entry.id === "ar")!.message = {
    role: "assistant",
    content: [{ type: "text", text: "Updated evidence" }],
  };
  const original = f.agent.summarize;
  const abort = new AbortController();
  f.agent.summarize = async (messages, boundary, scope) => {
    if (scope === "session") {
      abort.abort();
      return new Promise<string>(() => {});
    }
    return original(messages, boundary, scope);
  };
  await assert.rejects(archiveConversationTree({ ...f, signal: abort.signal }), { name: "AbortError" });
  assert.equal(readFileSync(projectPath, "utf8"), before);
  assert.equal(readFileSync(metaPath, "utf8"), previousMeta);
  f.agent.summarize = async (messages, boundary, scope) =>
    scope === "session" ? " " : original(messages, boundary, scope);
  await assert.rejects(archiveConversationTree(f), /empty summary/);
  assert.equal(readFileSync(projectPath, "utf8"), before);
  assert.equal(readFileSync(metaPath, "utf8"), previousMeta);
});

test("archive indexes route by goal, state and next step while keeping details and uncovered turns distinct", async (t) => {
  const f = fixture(t);
  f.data.entries.push(message("root-evidence", "reply", "toolResult", "Recorded diagnostics"));
  const detail = "Detailed diagnostic evidence. ".repeat(150);
  f.agent.summarize = async (messages, _boundary, scope) => {
    if (scope === "session")
      return "Repair login via A and B. A test passed. Review A results; Review B results. Do not deploy.";
    const input = serialize(messages);
    const branch = input.includes("Try A") ? "A" : input.includes("Try B") ? "B" : "root";
    return `## Goal\nRepair login via ${branch}.\n## Constraints & Preferences\nDo not deploy.\n## Progress\n### Done\n${branch} test passed.\n### Blocked\nAwaiting ${branch} review.\n## Next Steps\n1. Review ${branch} results.\n## Critical Context\n${detail}`;
  };
  const result = await archiveConversationTree(f);
  const project = readFileSync(join(dirname(dirname(result.path)), "index.md"), "utf8");
  const session = readFileSync(result.path, "utf8");
  for (const index of [project, session]) {
    assert.match(index, /Repair login via A/);
    assert.match(index, /A test passed/);
    assert.match(index, /Review A results/);
    assert.match(index, /Review B results/);
    assert.match(index, /Do not deploy/);
  }
  assert.ok(!project.includes(detail), "project navigation omits interval details");
  assert.match(session, /## Uncovered turns[\s\S]*A ordinary follow-up/);
  assert.match(project, /2 turns not summarized/);
  const pages = nodePages(result.path);
  assert.match(basename(pages.get("turn:a")!), /^Try A--.+\.md$/);
  assert.ok(!session.includes(detail.trim()), "historical interval details stay off the session page");
  assert.match(session, /Review A results[\s\S]*Coverage:[\s\S]*## Exploration paths[\s\S]*## Uncovered turns/);
  const interval = readFileSync(pages.get("turn:root")!, "utf8");
  assert.ok(interval.includes(detail.trim()));
  assert.match(interval, /^node_id: turn:root$/m);
  assert.match(readFileSync(pages.get("turn:a")!, "utf8"), /## Uncovered turns[\s\S]*A ordinary follow-up/);
  // All links, including encoded spaces and parent navigation, resolve on disk.
  for (const file of [
    join(dirname(dirname(result.path)), "index.md"),
    result.path,
    ...pages.values(),
    ...links(result.path),
  ]) {
    for (const match of readFileSync(file, "utf8").matchAll(/\]\((\.{1,2}\/[^)]+)\)/g))
      assert.ok(existsSync(join(dirname(file), decodeURIComponent(match[1]!))), `${file}: ${match[1]}`);
  }
  f.agent.summarize = async () => {
    throw new Error("Navigation refresh must reuse summaries");
  };
  assert.equal((await archiveConversationTree(f)).generated, 0);
});

test("session findings precede historical details, and interval pages retain evidence without empty fields", async (t) => {
  const f = fixture(t);
  f.data.entries = [
    message("root", null, "user", "Verify the fix"),
    message("follow", "root", "user", "Repeat the check"),
    message("pass", "follow", "assistant", "**PASS**"),
    message("investigate", "root", "user", "Investigate"),
    message("log", "investigate", "toolResult", "trace"),
  ];
  const detail =
    "## Progress\n### Done\n- [x] Trace captured.\n### Blocked\n- A credential is missing.\n" +
    "## In Progress\n- [ ] (none)\n## Critical Context\n```text\n## Blocked\n(none)\n```";
  f.agent.summarize = async (_messages, _id, scope) =>
    scope === "session" ? "Outcome: PASS on the repeat check.\nSource: turn:follow" : detail;
  const result = await archiveConversationTree(f);
  const session = readFileSync(result.path, "utf8");
  const pages = nodePages(result.path);
  const leaf = readFileSync(pages.get("turn:follow")!, "utf8");
  const investigation = readFileSync(pages.get("turn:investigate")!, "utf8");
  assert.match(
    session,
    /PASS on the repeat check\.[\s\S]*Coverage: 3\/3 turns summarized\.[\s\S]*## Exploration paths/,
  );
  assert.ok(!session.includes("0 nodes have no summary"));
  assert.equal(links(result.path).filter((page) => basename(dirname(page)) === "paths").length, 2);
  assert.match(leaf, /> PASS\n\nSource: main, entry ID pass/);
  assert.equal(leaf.match(/PASS/g)?.length, 1);
  assert.doesNotMatch(leaf, /## Overview|## Progress/);
  assert.match(investigation, /### Blocked\n- A credential is missing/);
  assert.match(investigation, /```text\n## Blocked\n\(none\)\n```/);
  assert.doesNotMatch(investigation, /## In Progress/);
  assert.equal(intervals(result.path).get("turn:investigate").summary, detail);
});

test("project index preserves the model overview without adding operating advice", async (t) => {
  const f = fixture(t);
  f.data.entries = [
    message("root", null, "user", "Compare options"),
    ...Array.from({ length: 5 }, (_, i) => message(`option-${i}`, "root", "user", `Option ${i}`)),
  ];
  f.agent.summarize = async () => "## Goal\nCompare options.\n## Progress\nEvidence collected.";
  const result = await archiveConversationTree(f);
  const project = readFileSync(join(dirname(dirname(result.path)), "index.md"), "utf8");
  assert.match(project, /Compare options/);
  assert.ok(!project.includes("more branches"));
  const session = readFileSync(result.path, "utf8");
  assert.match(session, /\[Option 4\]/);
  for (const text of [
    project,
    session,
    ...[...nodePages(result.path).values()].map((page) => readFileSync(page, "utf8")),
  ]) {
    assert.ok(!text.includes("Recorded next steps:"), "no next step exists in the source");
    assert.doesNotMatch(text, /Before continuing|before acting|inspect the|Choose a/);
  }
});

for (const schemaVersion of [9, 10])
  test(`legacy v${schemaVersion} nested intervals migrate without a model or broken links`, async (t) => {
    const f = fixture(t);
    f.data.entries[0]!.message = { role: "user", content: "修复 登录 #1" };
    const first = await archiveConversationTree(f);
    const sessionDir = dirname(first.path);
    const { intervals: current, ...document } = sessionMetadata(first.path);
    const project =
      schemaVersion === 10 ? join(f.root, archiveProjectDirectories(f.projectPath)[1]) : dirname(sessionDir);
    const legacy = join(project, "2026-11-16_old-session-id");
    const root = schemaVersion === 10 ? legacy : join(legacy, "turn-root");
    mkdirSync(root, { recursive: true });
    for (const { nodePath, pathPage, ...meta } of current) {
      if (meta.parentId === null && schemaVersion === 10) document.rootInterval = meta;
      else {
        const dir = meta.parentId === null ? root : join(root, meta.nodeId.replaceAll(":", "-"));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
      }
    }
    writeFileSync(
      join(legacy, "meta.json"),
      JSON.stringify({ ...document, schemaVersion, summaryFormat: "routing-tree", summary: "old links" }),
    );
    rmSync(sessionDir, { recursive: true });
    const refreshed = await archiveConversationTree({
      ...f,
      agent: async () => {
        throw new Error("Must reuse cached intervals and overview");
      },
    });
    assert.equal(refreshed.generated, 0);
    assert.equal(refreshed.reused, 3);
    assert.equal(existsSync(legacy), false);
    assert.equal(dirname(dirname(refreshed.path)), project);
    assert.equal(basename(dirname(refreshed.path)), "修复 登录 #1");
    assert.equal(sessionMetadata(refreshed.path).schemaVersion, 11);
    assert.equal(nodePages(refreshed.path).size, 3);
    for (const file of [refreshed.path, ...links(refreshed.path), ...nodePages(refreshed.path).values()])
      for (const target of links(file)) assert.ok(existsSync(target), target);
  });

test("archive directories preserve project encoding and explicit session names", async (t) => {
  const f = fixture(t);
  f.projectPath = "/work/我的项目 Alpha";
  f.data.entries.push(sessionInfo("info", "登录修复: 尝试B?"));
  const result = await archiveConversationTree(f);
  assert.equal(basename(dirname(dirname(result.path))), "--work-我的项目 Alpha--");
  assert.equal(basename(dirname(result.path)), "登录修复 尝试B");
});

test("empty or unusable names fall back instead of producing bare hashes", async (t) => {
  const f = fixture(t);
  f.projectPath = "/w/纯空格名";
  f.data.entries.push(sessionInfo("info", "  ??  "));
  const result = await archiveConversationTree(f);
  assert.equal(basename(dirname(result.path)), "session", "an unusable title falls back");
  const unnamed = await archiveConversationTree({ ...f, projectPath: "/plain", data: structuredClone(data()) });
  assert.equal(basename(dirname(unnamed.path)), "Investigate the bug", "unnamed sessions use their root task");
});

test("same-named projects and sessions stay distinct", async (t) => {
  const f = fixture(t);
  f.data.entries.push(sessionInfo("info", "同名会话"));
  const first = await archiveConversationTree(f);
  const sibling = structuredClone(f.data);
  sibling.header.id = "second-session";
  const second = await archiveConversationTree({ ...f, data: sibling, sessionPath: "/sessions/second.jsonl" });
  assert.equal(basename(dirname(first.path)), "同名会话", "the first session keeps the clean name");
  assert.equal(
    basename(dirname(second.path)),
    "同名会话--second-session",
    "a colliding title disambiguates with the real session id",
  );
  const otherProject = await archiveConversationTree({ ...f, projectPath: "/elsewhere/project" });
  assert.notEqual(basename(dirname(dirname(otherProject.path))), basename(dirname(dirname(first.path))));
});

test("a session rename adopts the existing directory and reuses every summary", async (t) => {
  const f = fixture(t);
  f.data.entries.push(sessionInfo("info", "旧标题"));
  const first = await archiveConversationTree(f);
  const oldDir = dirname(first.path);
  f.data.entries = f.data.entries.filter((entry) => entry.id !== "info");
  f.data.entries.push(sessionInfo("info2", "新标题"));
  const second = await archiveConversationTree(f);
  assert.equal(basename(dirname(second.path)), "新标题");
  assert.equal(existsSync(oldDir), false);
  assert.equal(second.generated, 0, "a rename must not re-pay for summaries");
  assert.equal(second.reused, 3);
  assert.equal(f.inputs.length, 3);
});

test("a legacy hash-only directory is adopted on the next refresh", async (t) => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const sessionDir = dirname(first.path),
    projectDir = dirname(sessionDir);
  const legacy = join(
    projectDir,
    createHash("sha256")
      .update(JSON.stringify(String(f.data.header.id)))
      .digest("hex")
      .slice(0, 20),
  );
  renameSync(sessionDir, legacy);
  const second = await archiveConversationTree(f);
  assert.equal(basename(dirname(second.path)), "Investigate the bug");
  assert.equal(second.generated, 0);
  assert.equal(second.reused, 3);
  assert.equal(existsSync(legacy), false);
});

test("project index falls back to the directory name when a foreign meta lacks a title", async (t) => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const projectDir = dirname(dirname(first.path));
  for (const [name, meta] of [
    ["ghost--00000000", { sessionId: "ghost" }],
    ["ghost2--00000001", { sessionId: "ghost2", title: 42 }],
  ] as const) {
    mkdirSync(join(projectDir, name));
    writeFileSync(join(projectDir, name, "meta.json"), JSON.stringify(meta));
  }
  const second = await archiveConversationTree(f);
  const index = readFileSync(join(dirname(dirname(second.path)), "index.md"), "utf8");
  assert.match(index, /\[ghost--00000000\]\(\.\/ghost--00000000\/index\.md\)/);
  assert.match(index, /\[ghost2--00000001\]\(\.\/ghost2--00000001\/index\.md\)/);
});

test("duplicate session directories adopt deterministically and quarantine instead of deleting", async (t) => {
  const f = fixture(t);
  f.data.entries.push(sessionInfo("info", "标题"));
  const first = await archiveConversationTree(f);
  const sessionDir = dirname(first.path),
    projectDir = dirname(sessionDir);
  await fsPromises.cp(sessionDir, join(projectDir, "copy-new"), { recursive: true });
  renameSync(sessionDir, join(projectDir, "copy-old"));
  const newer = JSON.parse(readFileSync(join(projectDir, "copy-new", "meta.json"), "utf8"));
  newer.capturedAt = "2027-01-01T00:00:00Z";
  writeFileSync(join(projectDir, "copy-new", "meta.json"), JSON.stringify(newer));
  f.inputs.length = 0;
  const second = await archiveConversationTree(f);
  assert.equal(second.generated, 0, "adoption must not re-pay for summaries");
  assert.equal(f.inputs.length, 0);
  assert.equal(basename(dirname(second.path)), "标题");
  assert.ok(existsSync(join(projectDir, ".duplicate-copy-old")), "the older copy is quarantined, not deleted");
  assert.ok(!existsSync(join(projectDir, ".duplicate-copy-new")), "the freshest copy was the one adopted");
  const rows = readFileSync(join(projectDir, "index.md"), "utf8").match(/\]\(\.\/[^\)]+\/index\.md\)/g) ?? [];
  assert.equal(rows.length, 1, "one row per session");
});

test("the project index lists one row per session even with stray copies", async (t) => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const sessionDir = dirname(first.path),
    projectDir = dirname(sessionDir);
  await fsPromises.cp(sessionDir, join(projectDir, "stray--copy"), { recursive: true });
  const stray = JSON.parse(readFileSync(join(projectDir, "stray--copy", "meta.json"), "utf8"));
  stray.capturedAt = "2028-01-01T00:00:00Z";
  writeFileSync(join(projectDir, "stray--copy", "meta.json"), JSON.stringify(stray));
  const otherData = structuredClone(f.data);
  otherData.header.id = "other";
  await archiveConversationTree({ ...f, data: otherData, sessionPath: "/sessions/other.jsonl" });
  const rows = readFileSync(join(projectDir, "index.md"), "utf8").match(/\]\(\.\/[^\)]+\/index\.md\)/g) ?? [];
  assert.equal(rows.length, 2, "two sessions, two rows");
  assert.match(
    readFileSync(join(projectDir, "index.md"), "utf8"),
    /\[Investigate the bug\]\(\.\/stray--copy\/index\.md\)/,
    "the freshest copy represents the session",
  );
});

test("name truncation respects grapheme boundaries and byte budgets", async (t) => {
  const f = fixture(t);
  f.data.entries.push(sessionInfo("info", "👩‍👩‍👧‍👦".repeat(30)));
  const result = await archiveConversationTree(f);
  const prefix = basename(dirname(result.path)).replace(/--[0-9a-f]{8}$/, "");
  assert.ok(Buffer.byteLength(prefix) <= 96, `byte budget exceeded: ${Buffer.byteLength(prefix)}`);
  assert.ok([...prefix].length <= 40);
  assert.ok(!/[\uD800-\uDBFF]$/.test(prefix), "no surrogate is split");
  const combining = structuredClone(data());
  combining.entries.push(sessionInfo("info", "e\u0301".repeat(60)));
  const second = await archiveConversationTree({ ...f, data: combining, sessionPath: "/sessions/accent.jsonl" });
  assert.equal(
    basename(dirname(second.path)).replace(/--[0-9a-f]{8}$/, ""),
    "é".repeat(40),
    "combining marks compose and count as one grapheme each",
  );
});

test("path history shows every turn in order when one summary covers several turns", async (t) => {
  const f = fixture(t);
  f.data.entries = [
    message("root", null, "user", "Start"),
    message("alpha_step", "root", "user", "Check alpha"),
    message("beta", "alpha_step", "user", "Check beta"),
    message("done", "beta", "assistant", "Done"),
    message("next", "done", "user", "Next question"),
  ];
  const result = await archiveConversationTree(f);
  const session = dirname(result.path);
  const pages = nodePages(result.path);
  assert.equal(pages.size, 2);
  const history = join(session, intervals(result.path).get("turn:beta").pathPage);
  const text = readFileSync(history, "utf8");
  assert.match(text, /\| node_id \|/);
  const rows = text.split("\n").filter((line) => /^\| \d+ \|/.test(line));
  assert.equal(rows.length, 4);
  assert.match(rows[0]!, /Next question \(not summarized\).*turn:next/);
  assert.match(rows[1]!, /Check beta.*turn:beta/);
  assert.match(rows[2]!, /Check alpha.*turn:alpha_step/);
  assert.match(rows[3]!, /Start.*turn:root/);
  assert.equal(links(history).filter((path) => path === pages.get("turn:beta")).length, 2);
  assert.match(readFileSync(pages.get("turn:beta")!, "utf8"), /## Included turns[\s\S]*Check alpha[\s\S]*Check beta/);
  assert.match(readFileSync(result.path, "utf8"), /\| 4 \|/);
  assert.equal(f.inputs.length, 2);
});

test("a deep fork history shares node pages and keeps all links independent of depth", async (t) => {
  const f = fixture(t);
  f.data.entries = [message("root", null, "user", "Start")];
  const branch = (i: number) => `00000000-0000-4000-8000-000000000000:${String(i).padStart(8, "0")}`;
  const levels = 80;
  for (let i = 1; i <= levels; i++) {
    const parent = i === 1 ? "root" : branch(i - 1);
    f.data.entries.push(
      message(branch(i), parent, "user", `分支 ${i} | # (测试)`),
      message(`other-${i}`, parent, "user", `Other ${i}`),
    );
  }
  const result = await archiveConversationTree(f);
  const session = dirname(result.path);
  const pages = nodePages(result.path);
  const records = intervals(result.path);
  const paths = links(result.path).filter((page) => dirname(page) === join(session, "paths"));
  assert.equal(new Set(paths).size, levels + 1);
  assert.equal(readdirSync(join(session, "paths")).length, levels + 1);
  assert.equal(readdirSync(join(session, "nodes")).length, 2 * levels + 1);
  const limit = process.platform === "win32" ? 240 : process.platform === "darwin" ? 1000 : 4000;
  for (const file of [...paths, ...pages.values()]) {
    assert.ok(Buffer.byteLength(file) + 41 <= limit, file);
    assert.ok(Buffer.byteLength(basename(file)) + 41 <= 255, file);
    const destinations = links(file);
    assert.ok(destinations.includes(result.path), file);
    for (const target of destinations) assert.ok(existsSync(target), target);
  }
  const tip = records.get(`turn:${branch(levels)}`);
  const history = join(session, tip.pathPage);
  assert.ok(paths.includes(history));
  const targets = links(history);
  const chain = Array.from({ length: levels }, (_, i) => pages.get(`turn:${branch(levels - i)}`)!);
  chain.push(pages.get("turn:root")!);
  assert.deepEqual(
    targets.filter((target) => chain.includes(target)),
    chain,
  );
  assert.ok(targets.includes(pages.get("turn:other-18")!), "the fork links to the other direction");
  assert.ok(links(chain[0]!).includes(chain[1]!));
  assert.ok(links(chain[1]!).includes(chain[0]!));
  assert.ok(!/^(?: {4}|\t)/m.test(readFileSync(history, "utf8").split("---\n\n").at(-1)!));
  const refresh = await archiveConversationTree({
    ...f,
    agent: async () => {
      throw new Error("Unexpected model request");
    },
  });
  assert.equal(refresh.reused, pages.size);
  assert.equal(refresh.path, result.path);
});

test("an archive root with no space for a staged file fails before model calls", async (t) => {
  const f = fixture(t);
  f.root = join(f.root, "x".repeat(4000));
  await assert.rejects(archiveConversationTree(f), /path length limit|too long/i);
  assert.equal(f.inputs.length, 0);
});

test("concurrent adoption and publication keep the project index complete", async (t) => {
  const f = fixture(t);
  f.data.entries.push(sessionInfo("info", "阿尔法"));
  const first = await archiveConversationTree(f);
  renameSync(dirname(first.path), join(dirname(dirname(first.path)), "alpha-renamed"));
  const beta = structuredClone(f.data);
  beta.header.id = "beta";
  beta.entries.push(sessionInfo("beta-info", "贝塔"));
  const [adopted, second] = await Promise.all([
    archiveConversationTree(f),
    archiveConversationTree({ ...f, data: beta, sessionPath: "/sessions/beta.jsonl" }),
  ]);
  const projectDir = dirname(dirname(adopted.path));
  const rows = readFileSync(join(projectDir, "index.md"), "utf8").match(/\]\(\.\/[^\)]+\/index\.md\)/g) ?? [];
  assert.equal(rows.length, 2, "both sessions appear exactly once");
  assert.equal(basename(dirname(adopted.path)), "阿尔法");
  assert.equal(adopted.generated, 0);
  assert.ok(!readdirSync(projectDir).some((name) => name.startsWith(".duplicate-")), "no false duplicates");
  assert.equal(second.generated > 0 || second.reused > 0, true);
});

test("a stale copy of this session beside its published directory is quarantined on publish", async (t) => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const sessionDir = dirname(first.path),
    projectDir = dirname(sessionDir);
  await fsPromises.cp(sessionDir, join(projectDir, "stale--copy"), { recursive: true });
  const second = await archiveConversationTree(f);
  assert.equal(second.generated, 0, "no summaries are regenerated");
  assert.ok(existsSync(join(projectDir, ".duplicate-stale--copy")), "the stale copy is quarantined, not deleted");
  assert.ok(!existsSync(join(projectDir, "stale--copy")));
  const rows = readFileSync(join(projectDir, "index.md"), "utf8").match(/\]\(\.\/[^\)]+\/index\.md\)/g) ?? [];
  assert.equal(rows.length, 1, "one row per session");
});

test("cached summaries need no model; a changed partial tree initializes once for its overview", async (t) => {
  const f = fixture(t);
  let initialized = 0;
  const agent = async () => {
    initialized++;
    return f.agent;
  };
  await archiveConversationTree({ ...f, agent });
  assert.equal(initialized, 1);
  const unavailable = async (): Promise<ArchiveSummarizer> => {
    throw new Error("unavailable model");
  };
  assert.equal((await archiveConversationTree({ ...f, agent: unavailable })).reused, 3);
  f.data.entries.find((entry) => entry.id === "ar")!.message = {
    role: "assistant",
    content: [{ type: "text", text: "New evidence" }],
  };
  await assert.rejects(
    archiveConversationTree({ ...f, agent: unavailable, pendingNodeIds: new Set(["turn:a"]) }),
    /unavailable model/,
  );
  const pending = await archiveConversationTree({ ...f, agent, pendingNodeIds: new Set(["turn:a"]) });
  assert.equal(pending.pendingCount, 1);
  assert.equal(pending.reused, 2);
  await assert.rejects(archiveConversationTree({ ...f, agent: unavailable }), /unavailable model/);
  const next = await archiveConversationTree({ ...f, agent });
  assert.equal(next.generated, 1);
  assert.equal(initialized, 3);
});

test("metadata-only migration preserves the session summary timestamp while rendered changes update it", async (t) => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const path = join(dirname(first.path), "meta.json");
  const previous = JSON.parse(readFileSync(path, "utf8"));
  const stripModels = (nodes: any[]): any[] =>
    nodes.map(({ model, children, ...node }) => ({ ...node, children: stripModels(children) }));
  const tree = stripModels(previous.summaryTree);
  const generatedAt = "2000-01-01T00:00:00.000Z";
  writeFileSync(
    path,
    JSON.stringify({
      ...previous,
      schemaVersion: 6,
      models: undefined,
      summaryTree: tree,
      generatedAt,
      summaryInputHash: createHash("sha256")
        .update(JSON.stringify({ scope: "session-tree", formatVersion: 1, tree }))
        .digest("hex"),
    }),
  );
  f.agent.model = "new/model";
  const migrated = await archiveConversationTree(f);
  const current = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(migrated.generated, 0);
  assert.equal(current.summary, previous.summary);
  assert.equal(current.generatedAt, generatedAt);
  assert.deepEqual(current.models, ["faux/test"]);
  f.data.entries.push({
    type: "label",
    id: "label-a",
    parentId: "ar",
    targetId: "a",
    label: "Renamed branch",
    timestamp: "",
  });
  const renamed = await archiveConversationTree(f);
  const updated = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(renamed.generated, 0);
  assert.match(updated.summary, /Renamed branch/);
  assert.notEqual(updated.generatedAt, generatedAt);
});
