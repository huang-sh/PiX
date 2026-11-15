import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { archiveConversationTree, summarizeArchiveInput, type ArchiveSummarizer } from "../src/main/conversation-archive.js";
import { convertToLlm, serializeConversation, generateSummary } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { archiveSummarizer } from "../src/main/conversation-archive-model.js";
import { projectSession } from "../src/shared/session.js";
import { PiRuntime } from "../src/main/pi-runtime.js";
import { GraphRuntime } from "../src/main/graph-runtime.js";
import { GraphFiles, type SessionData } from "../src/main/graph-files.js";
import { validateRouteInput } from "../src/shared/contracts.js";
import type { RawSessionEntry } from "../src/shared/types.js";

function fakeGeneration(runtime: GraphRuntime, f: ReturnType<typeof fixture>) {
  (runtime as any).generateArchive = async (_graphId: string, signal: AbortSignal) => {
    const pending = new Set<string>();
    if ((runtime as any).archiveBranchRunning("main")) {
      const before: Set<string> = (runtime as any).rootBefore;
      for (const node of projectSession(f.data.entries, null).nodes)
        if (node.rawEntryIds.some(id => !before.has(id))) pending.add(node.id);
    }
    return archiveConversationTree({ ...f, data: structuredClone(f.data), signal, pendingNodeIds: pending,
      agent: await (runtime as any).testSummarizer(signal), sessionPath: runtime.graph!.main });
  };
}
function activateArchive(runtime: GraphRuntime) {
  const options: any = { resourceLoaderOptions: {} };
  (runtime as any).configureSessionResources({}, options);
  const hooks = new Map<string, Function>();
  options.resourceLoaderOptions.extensionFactories[0].factory({ on: (event: string, handler: Function) => hooks.set(event, handler) });
  hooks.get("session_start")!({}, { sessionManager: { getSessionFile: () => runtime.graph!.main } });
  return hooks;
}

const message = (id: string, parentId: string | null, role: string, content: string): RawSessionEntry =>
  ({ type: "message", id, parentId, timestamp: "2026-11-13T00:00:00Z", message: { role, content: role === "assistant" || role === "toolResult" ? [{ type: "text", text: content }] : content } });
const data = (): SessionData => ({ header: { type: "session", version: 3, id: "../../session", cwd: "/project" }, entries: [
  message("root", null, "user", "Investigate the bug"), message("reply", "root", "assistant", "Two possible solutions"),
  message("a", "reply", "user", "Try A"), message("ar", "a", "assistant", "A failed"),
  message("b", "reply", "user", "Try B"), message("br", "b", "assistant", "B passed tests"),
  message("a-next", "ar", "user", "A ordinary follow-up"),
  message("b-next", "br", "user", "B ordinary follow-up"),
] });
const serialize = (messages: AgentMessage[]) => serializeConversation(convertToLlm(messages));
function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pix-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inputs: string[] = [];
  const agent: ArchiveSummarizer = { model: "faux/test", summarize: async messages => {
    const input = serialize(messages);
    inputs.push(input);
    return `## Result\n${createHash("sha256").update(input).digest("hex")}`;
  } };
  return { root, inputs, agent, projectPath: "/project", sessionPath: "/sessions/main.jsonl", data: data() };
}
function nodeDirectories(path: string): Map<string, string> {
  const result = new Map<string, string>();
  const visit = (dir: string) => {
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
    if (meta.nodeId) result.set(meta.nodeId, dir);
    for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) visit(join(dir, entry.name));
  };
  visit(dirname(path));
  return result;
}

test("archive mirrors the graph, owns metadata/navigation, and reuses unchanged summaries", async t => {
  const f = fixture(t);
  const before = JSON.stringify(f.data);
  const first = await archiveConversationTree(f);
  assert.equal(first.generated, 3);
  assert.equal(JSON.stringify(f.data), before, "source history must not change");
  assert.ok(!relative(f.root, first.path).startsWith(".."));
  const dirs = nodeDirectories(first.path);
  const sessionMeta = JSON.parse(readFileSync(join(dirname(first.path), "meta.json"), "utf8"));
  assert.equal(sessionMeta.summaryScope, "session-tree");
  assert.equal(sessionMeta.summaryCoverage, "partial");
  assert.deepEqual(sessionMeta.unsummarizedNodes.map((node: any) => node.id).sort(),
    ["turn:a-next", "turn:b-next"]);
  assert.deepEqual(sessionMeta.summarySourceNodeIds, ["turn:root", "turn:a", "turn:b"]);
  assert.equal(sessionMeta.summaryFormat, "tree");
  const [rootSummary] = sessionMeta.summaryTree;
  assert.equal(rootSummary.nodeId, "turn:root");
  assert.deepEqual(rootSummary.children.map((node: any) => [node.nodeId, node.parentId]), [
    ["turn:a", "turn:root"], ["turn:b", "turn:root"],
  ]);
  for (const node of [rootSummary, ...rootSummary.children]) {
    const meta = JSON.parse(readFileSync(join(dirs.get(node.nodeId)!, "meta.json"), "utf8"));
    assert.equal(node.summary, meta.summary);
  }
  assert.ok(readFileSync(first.path, "utf8").includes(sessionMeta.summary));
  assert.equal(f.inputs.length, 3, "only interval summaries call the model");
  assert.equal(dirname(dirs.get("turn:a")!), dirs.get("turn:root"));
  assert.equal(dirname(dirs.get("turn:b")!), dirs.get("turn:root"));
  const aMeta = JSON.parse(readFileSync(join(dirs.get("turn:a")!, "meta.json"), "utf8"));
  assert.deepEqual(aMeta.segmentNodeIds, ["turn:a"]);
  assert.deepEqual(aMeta.unsummarizedNodes.map((node: any) => node.id), ["turn:a-next"]);
  assert.ok(!f.inputs[0]!.includes("Try A"), "descendants never enter ancestor summaries");
  const aInput = f.inputs.find(input => input.includes("Try A"))!;
  assert.ok(!aInput.includes("B passed tests"));
  const markdown = readFileSync(join(dirs.get("turn:root")!, "index.md"), "utf8");
  assert.match(markdown, /\[Try A\]\(.\/[^/]+\/index.md\)/);
  const second = await archiveConversationTree(f);
  assert.equal(second.generated, 0);
  assert.equal(second.reused, 3);
  assert.equal(f.inputs.length, 3);
  f.data.entries.find(entry => entry.id === "ar")!.message = { role: "assistant", content: [{ type: "text", text: "A fixed and verified" }] };
  const third = await archiveConversationTree(f);
  assert.equal(third.generated, 1, "only the changed interval calls the model");
  assert.equal(third.reused, 2, "ancestor and sibling contexts are unchanged");
});

test("session summary preserves nested sibling decisions and replaces legacy flat summaries without model calls", async t => {
  const f = fixture(t);
  f.data.entries = [message("root", null, "user", "Shared constraints"),
    message("a", "root", "user", "Investigate A"), message("b", "root", "user", "Investigate B"),
    message("withdraw", "a", "user", "Abandon A"), message("retain", "a", "user", "Retain A")];
  const decisions: Record<string, string> = {
    "Shared constraints": "## Constraints\nNever deploy.", "Investigate A": "## Progress\nA failed.",
    "Investigate B": "## Progress\nB is untested.", "Abandon A": "## Decision\nAbandon A in this branch.",
    "Retain A": "## Decision\nKeep A in this branch.",
  };
  const requests: AgentMessage[][] = [];
  f.agent.summarize = async messages => {
    requests.push(messages);
    assert.equal(messages.length, 1, "siblings never share a model request");
    const first = messages[0];
    assert.ok(first?.role === "user");
    return decisions[String(first.content)]!;
  };
  const first = await archiveConversationTree(f);
  const metaPath = join(dirname(first.path), "meta.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  const [root] = meta.summaryTree, [a, b] = root.children;
  assert.equal(root.summary, decisions["Shared constraints"]);
  assert.equal(b.nodeId, "turn:b");
  assert.deepEqual(a.children.map((node: any) => [node.nodeId, node.parentId, node.summary]), [
    ["turn:withdraw", "turn:a", decisions["Abandon A"]], ["turn:retain", "turn:a", decisions["Retain A"]],
  ]);
  assert.equal(requests.length, 5);
  const markdown = readFileSync(first.path, "utf8");
  assert.match(markdown, /^    - \*\*\[Abandon A\]/m);
  assert.match(markdown, /^    - \*\*\[Retain A\]/m);
  assert.match(markdown, /^      > Abandon A in this branch\./m);
  assert.match(markdown, /^      > Keep A in this branch\./m);
  writeFileSync(metaPath, JSON.stringify({ ...meta, schemaVersion: 5, summaryTree: undefined,
    summaryFormat: undefined, summaryInputHash: "legacy-flat-input", summary: "A is globally abandoned" }));
  writeFileSync(first.path, "A is globally abandoned");
  const refreshed = await archiveConversationTree(f);
  assert.equal(refreshed.generated, 0);
  assert.equal(refreshed.reused, 5);
  assert.equal(requests.length, 5);
  assert.equal(readFileSync(first.path, "utf8"), markdown);
});

test("failure and cancellation preserve the installed archive; deleted nodes disappear on success", async t => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const oldPaths = nodeDirectories(first.path);
  const before = readFileSync(join(oldPaths.get("turn:root")!, "index.md"), "utf8");
  f.data.entries.find(entry => entry.id === "ar")!.message = { role: "assistant", content: [{ type: "text", text: "Changed" }] };
  await assert.rejects(archiveConversationTree({ ...f, agent: { ...f.agent, summarize: async () => { throw new Error("provider down"); } } }), /provider down/);
  assert.equal(readFileSync(join(oldPaths.get("turn:root")!, "index.md"), "utf8"), before);
  const abort = new AbortController(); abort.abort(new Error("cancelled"));
  await assert.rejects(archiveConversationTree({ ...f, signal: abort.signal }), /cancelled/);
  assert.equal(readFileSync(join(oldPaths.get("turn:root")!, "index.md"), "utf8"), before);
  f.data.entries = f.data.entries.filter(entry => !["b", "br", "b-next"].includes(entry.id));
  const next = await archiveConversationTree(f);
  assert.equal(nodeDirectories(next.path).has("turn:b"), false);
  assert.ok(readdirSync(dirname(dirname(next.path))).every(name => !name.startsWith(".pending-") && !name.startsWith(".previous-")));
});

test("node input applies branch edits, retains roles, omits media bytes and reasoning", async t => {
  const f = fixture(t);
  f.data.entries.push({ type: "context_edit", id: "edit", parentId: "ar", timestamp: "", targetId: "ar", replacement: { content: "Corrected A" } });
  f.data.entries.find(entry => entry.id === "br")!.message = { role: "assistant", content: [
    { type: "text", text: "B verified\nSecond line" }, { type: "thinking", thinking: "private reasoning" },
    { type: "image", data: "BASE64SECRET", mimeType: "image/png" },
  ] };
  await archiveConversationTree(f);
  const a = f.inputs.find(input => input.includes("Try A"))!;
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
    { id: "log", message: { role: "toolResult", toolCallId: "call", toolName: "bash", isError: true,
      content: [{ type: "text", text: "界\n".repeat(30000) + "TAIL" }], timestamp: 0 } },
    { id: "a", message: { role: "user", content: "Still unresolved", timestamp: 0 } },
  ] as { id: string; message: AgentMessage }[];
  const result = await summarizeArchiveInput(messages, { model: "test", summarize: async input => {
    requests.push(input); return "  Summary  ";
  } }, "a");
  assert.equal(result, "Summary");
  assert.deepEqual(requests, [messages.map(entry => entry.message)]);
  await assert.rejects(summarizeArchiveInput(messages, { model: "test", summarize: async () => " " }, "a"), /empty summary/);
});

test("interval summaries include intermediate turns but exclude the previous key node", async t => {
  const f = fixture(t);
  f.data.entries = f.data.entries.filter(entry => entry.id !== "b-next");
  f.data.entries.push(message("middle", "br", "user", "Inspect the result"),
    message("middle-answer", "middle", "assistant", "Intermediate evidence"),
    message("follow", "middle-answer", "user", "Explain the preceding result"));
  f.data.entries.push(message("x", "follow", "user", "Next option 1"), message("y", "follow", "user", "Next option 2"));
  await archiveConversationTree(f);
  const input = f.inputs.find(input => input.includes("Explain the preceding result"))!;
  assert.ok(input.includes("Intermediate evidence"));
  assert.ok(!input.includes("B passed tests"), "the branch start has its own summary");
  assert.ok(!input.includes("A failed"));
  assert.ok(!input.includes("Investigate the bug"));
});

test("context overflow propagates without partial requests or replacing the installed archive", async t => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const oldDir = nodeDirectories(first.path).get("turn:a")!;
  const before = readFileSync(join(oldDir, "meta.json"), "utf8");
  const longText = "debug\n".repeat(20000) + "FINAL";
  f.data.entries.find(entry => entry.id === "ar")!.message = { role: "assistant", content: [{ type: "text", text: longText }] };
  const requests: string[] = [];
  const overflow = new Error("Maximum context length exceeded");
  await assert.rejects(archiveConversationTree({ ...f, agent: { ...f.agent, summarize: async (input, boundaryId) => {
    requests.push(serialize(input)); throw overflow;
  } } }), error => error === overflow);
  assert.equal(requests.length, 1);
  assert.ok(requests[0]!.includes(longText));
  assert.equal(readFileSync(join(oldDir, "meta.json"), "utf8"), before);
});

test("intermediate messages are filtered by the actual selected path", async t => {
  const f = fixture(t);
  f.data.entries = [message("root", null, "user", "Question"),
    message("middle", "root", "user", "Compare answers"),
    message("a", "middle", "assistant", "A_ONLY"), message("b", "middle", "assistant", "B_ONLY"),
    message("follow", "a", "user", "Continue A"),
    message("x", "follow", "user", "Next option 1"), message("y", "follow", "user", "Next option 2")];
  const result = await archiveConversationTree(f);
  const input = f.inputs.find(input => input.includes("Continue A"))!;
  assert.ok(input.includes("A_ONLY"));
  assert.ok(!input.includes("B_ONLY"));
  const dir = nodeDirectories(result.path).get("turn:follow")!;
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  assert.equal(meta.summaryScope, "branch-interval");
  assert.deepEqual(meta.summarySourceEntryIds, ["middle", "a", "follow"]);
});

test("linear growth only updates metadata and never turns a leaf into a summary boundary", async t => {
  const f = fixture(t);
  f.data.entries = Array.from({ length: 60 }, (_, i) => message(`n${i}`, i ? `n${i - 1}` : null, "user", `Turn ${i}`));
  const result = await archiveConversationTree(f);
  const dirs = nodeDirectories(result.path);
  assert.equal(result.sourceNodeCount, 60);
  assert.equal(result.nodeCount, 1);
  assert.equal(f.inputs.length, 1);
  assert.deepEqual([...dirs.keys()], ["turn:n0"]);
  const meta = JSON.parse(readFileSync(join(dirname(result.path), "meta.json"), "utf8"));
  assert.equal(meta.summaryCoverage, "partial");
  assert.deepEqual(meta.unsummarizedNodes.map((node: any) => node.id), f.data.entries.slice(1).map(entry => `turn:${entry.id}`));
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
  assert.equal(nodeDirectories(extended.path).size, 1);
  const updatedMeta = JSON.parse(readFileSync(join(dirname(extended.path), "meta.json"), "utf8"));
  assert.equal(updatedMeta.unsummarizedNodes.at(-1).id, "turn:n60");
  assert.match(readFileSync(extended.path, "utf8"), /Coverage: 1\/61/);
});

test("new forks create branch-start intervals and removed boundaries return to metadata", async t => {
  const f = fixture(t);
  f.data.entries = [message("root", null, "user", "ROOT"),
    message("middle", "root", "user", "MIDDLE"), message("fork", "middle", "user", "FORK"),
    message("left", "fork", "user", "LEFT"), message("tip", "left", "user", "TIP"),
    message("right", "fork", "user", "RIGHT")];
  const first = await archiveConversationTree(f);
  let dirs = nodeDirectories(first.path);
  assert.deepEqual([...dirs.keys()].sort(), ["turn:fork", "turn:left", "turn:right", "turn:root"]);
  const meta = (id: string) => JSON.parse(readFileSync(join(dirs.get(`turn:${id}`)!, "meta.json"), "utf8"));
  assert.deepEqual(meta("fork").segmentNodeIds, ["turn:middle", "turn:fork"]);
  f.data.entries.find(entry => entry.id === "left")!.message = { role: "user", content: "LEFT EDITED" };
  const edited = await archiveConversationTree(f);
  assert.equal(edited.generated, 1);
  assert.equal(edited.reused, 3);
  f.data.entries.push(message("end", "tip", "user", "END"));
  const extended = await archiveConversationTree(f);
  dirs = nodeDirectories(extended.path);
  assert.equal(dirs.has("turn:tip"), false);
  assert.equal(dirs.has("turn:end"), false);
  assert.equal(extended.generated, 0);
  assert.equal(extended.reused, 4);
  // A fork makes both outgoing first nodes summary boundaries.
  f.data.entries.push(message("alternative", "left", "user", "ALTERNATIVE"));
  const branched = await archiveConversationTree(f);
  dirs = nodeDirectories(branched.path);
  assert.deepEqual(meta("left").segmentNodeIds, ["turn:left"]);
  assert.equal(meta("left").parentId, "turn:fork");
  assert.equal(meta("tip").parentId, "turn:left");
  assert.equal(meta("alternative").parentId, "turn:left");
  assert.deepEqual(meta("tip").segmentNodeIds, ["turn:tip"]);
  assert.equal(branched.generated, 2);
  assert.equal(branched.reused, 4);
  assert.ok(f.inputs.some(input => input.includes("LEFT EDITED")));
  const sessionMeta = JSON.parse(readFileSync(join(dirname(branched.path), "meta.json"), "utf8"));
  const covered = [...dirs.keys()].flatMap(id => meta(id.slice(5)).segmentNodeIds);
  const uncovered = sessionMeta.unsummarizedNodes.map((node: any) => node.id);
  assert.equal(covered.length, 7);
  assert.deepEqual(uncovered, ["turn:end"]);
  assert.equal(new Set([...covered, ...uncovered]).size, 8);
  // A higher new fork moves directories, but unchanged intervals still reuse summaries.
  f.data.entries.push(message("new", "middle", "user", "NEW BRANCH"));
  const moved = await archiveConversationTree(f);
  dirs = nodeDirectories(moved.path);
  assert.equal(meta("fork").parentId, "turn:middle");
  assert.deepEqual(meta("fork").segmentNodeIds, ["turn:fork"]);
  assert.equal(moved.generated, 3);
  assert.equal(moved.reused, 5);
  f.data.entries = f.data.entries.filter(entry => entry.id !== "alternative");
  const removed = await archiveConversationTree(f);
  assert.equal(nodeDirectories(removed.path).has("turn:left"), true, "left remains the first node of a branch");
  assert.equal(nodeDirectories(removed.path).has("turn:tip"), false);
  const removedMeta = JSON.parse(readFileSync(join(dirname(removed.path), "meta.json"), "utf8"));
  assert.ok(removedMeta.unsummarizedNodes.some((node: any) => node.id === "turn:tip"));
});

test("a new fork backfills both branch starts and later continuation keeps their directories stable", async t => {
  const f = fixture(t);
  f.data.entries = [message("root", null, "user", "ROOT"), message("fork", "root", "user", "FORK"),
    message("old", "fork", "user", "Original path"), message("old-reply", "old", "assistant", "Original reply"),
    message("tail", "old-reply", "user", "Ordinary continuation")];
  const initial = await archiveConversationTree(f);
  assert.deepEqual([...nodeDirectories(initial.path).keys()], ["turn:root"]);
  const count = f.inputs.length;
  f.data.entries.push(message("new", "fork", "user", "New path"), message("new-reply", "new", "assistant", "New reply"));
  const branched = await archiveConversationTree(f);
  const dirs = nodeDirectories(branched.path);
  assert.deepEqual([...dirs.keys()].sort(), ["turn:fork", "turn:new", "turn:old", "turn:root"]);
  assert.equal(dirname(dirs.get("turn:old")!), dirs.get("turn:fork"));
  assert.equal(dirname(dirs.get("turn:new")!), dirs.get("turn:fork"));
  assert.equal(branched.generated, 3, "fork and both branch starts");
  assert.equal(branched.reused, 1);
  const inputs = f.inputs.slice(count);
  const oldInput = inputs.find(input => input.startsWith("[User]: Original path"))!;
  assert.ok(oldInput.includes("Original reply"));
  assert.ok(!oldInput.includes("New reply"));
  assert.ok(!oldInput.includes("Ordinary continuation"));
  const oldMeta = JSON.parse(readFileSync(join(dirs.get("turn:old")!, "meta.json"), "utf8"));
  assert.deepEqual(oldMeta.summarySourceEntryIds, ["old", "old-reply"]);
  assert.deepEqual(oldMeta.unsummarizedNodes.map((node: any) => node.id), ["turn:tail"]);
  const forkMarkdown = readFileSync(join(dirs.get("turn:fork")!, "index.md"), "utf8");
  assert.match(forkMarkdown, /\[Original path\]/);
  assert.match(forkMarkdown, /\[New path\]/);
  f.data.entries.push(message("next", "new-reply", "user", "More on new path"));
  const extended = await archiveConversationTree(f);
  assert.equal(extended.generated, 0);
  assert.equal(extended.reused, 4);
  assert.deepEqual([...nodeDirectories(extended.path)], [...dirs]);
  const newMeta = JSON.parse(readFileSync(join(dirs.get("turn:new")!, "meta.json"), "utf8"));
  assert.deepEqual(newMeta.unsummarizedNodes.map((node: any) => node.id), ["turn:next"]);
  // Deleting the new branch removes the fork and the former branch-start boundaries.
  f.data.entries = f.data.entries.filter(entry => !["new", "new-reply", "next"].includes(entry.id));
  const collapsed = await archiveConversationTree(f);
  assert.deepEqual([...nodeDirectories(collapsed.path).keys()], ["turn:root"]);
});

test("regeneration removes legacy leaf directories", async t => {
  const f = fixture(t);
  const first = await archiveConversationTree(f);
  const rootDir = nodeDirectories(first.path).get("turn:root")!;
  const obsolete = join(rootDir, "legacy-leaf");
  mkdirSync(obsolete);
  writeFileSync(join(obsolete, "meta.json"), JSON.stringify({ nodeId: "turn:a-next", summary: "Old leaf summary" }));
  writeFileSync(join(obsolete, "index.md"), "Old leaf summary");
  const next = await archiveConversationTree(f);
  assert.equal(next.generated, 0);
  assert.equal(existsSync(obsolete), false);
  assert.equal(nodeDirectories(next.path).has("turn:a-next"), false);
});

test("summary uses Pi compact's prompt, serialization, file tracking and transport without an agent turn", async () => {
  const runtime = new PiRuntime("/project", null, () => {}, async () => {});
  const model: any = { provider: "test", id: "summary", contextWindow: 32000, maxTokens: 4096 };
  const requests: any[] = [];
  const liveMessages = [{ role: "user", content: "untouched" }];
  const stream = (_: unknown, context: unknown, options: unknown) => {
    requests.push({ context, options });
    return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "## Summary\nDone" }] }) };
  };
  runtime.runtime = { session: { model, thinkingLevel: "off", messages: liveMessages,
    agent: { prompt: () => assert.fail("archive must not start an agent turn") },
    settingsManager: { getRetrySettings: () => ({ enabled: false }) },
    modelRuntime: { getPhysicalModel: () => model, streamSimple: stream },
  } };
  const selected: AgentMessage[] = [
    { role: "user", content: "source evidence", timestamp: 0 },
    { role: "assistant", content: [{ type: "thinking", thinking: "PRIVATE_THINKING" },
      { type: "toolCall", id: "write", name: "write", arguments: { path: "src/result.ts", content: "done" } }], timestamp: 0 } as AgentMessage,
    { role: "toolResult", toolCallId: "write", toolName: "write", isError: false,
      content: [{ type: "text", text: "x".repeat(2100) + "HIDDEN_TAIL" }], timestamp: 0 },
    { role: "bashExecution", command: "echo HIDDEN_BASH", output: "HIDDEN_BASH", exitCode: 0,
      cancelled: false, truncated: false, excludeFromContext: true, timestamp: 0 } as AgentMessage,
    { role: "custom", customType: "note", content: "Custom context", display: false, timestamp: 0 } as AgentMessage,
  ];
  const abort = new AbortController();
  const agent = await archiveSummarizer(runtime.runtime.session, abort.signal);
  assert.equal(await agent.summarize(selected, "boundary"),
    "## Summary\nDone\n\n<modified-files>\nsrc/result.ts\n</modified-files>");
  assert.match(agent.model, /pi-compact@/);
  assert.deepEqual(liveMessages, [{ role: "user", content: "untouched" }]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.cacheRetention, "none");
  assert.equal(requests[0].options.maxTokens, undefined, "no archive-specific output limit");
  const actual = requests[0].context.messages.map(({ role, content }: any) => ({ role, content }));
  await generateSummary(selected, model, undefined, undefined, undefined, abort.signal,
    "Summarize only information explicitly present in the conversation. Do not add assumptions or draw additional conclusions.", undefined, "off", stream as any);
  assert.deepEqual(actual, requests[1].context.messages.map(({ role, content }: any) => ({ role, content })),
    "same source and custom instructions produce exactly Pi compact's native model input");
  const text = JSON.stringify(actual);
  assert.ok(text.includes("Summarize only information explicitly present in the conversation. Do not add assumptions or draw additional conclusions."));
  assert.ok(text.includes("characters truncated"));
  for (const hidden of ["PRIVATE_THINKING", "HIDDEN_TAIL", "HIDDEN_BASH", "untouched"]) assert.ok(!text.includes(hidden));
  assert.ok(text.includes("Custom context"));
  abort.abort();
  await assert.rejects(agent.summarize(selected, "boundary"));
  assert.equal(requests.length, 2);
});

test("graph control snapshots full sources and validates graph identity", async t => {
  const f = fixture(t);
  const main = join(f.root, "main.jsonl");
  const runtime = new GraphRuntime(f.root, null, () => {}, async () => {});
  runtime.graph = new GraphFiles(main);
  runtime.runtime = { session: { sessionManager: { getHeader: () => f.data.header, getEntries: () => f.data.entries } } };
  runtime.state = (() => ({ isStreaming: false })) as typeof runtime.state;
  (runtime as any).testSummarizer = async () => f.agent;
  fakeGeneration(runtime, f);
  activateArchive(runtime);
  await assert.rejects(runtime.control({ action: "archiveConversation", graphId: "wrong" }), /same session/);
  const result = await runtime.control({ action: "archiveConversation", graphId: main }) as { path: string; nodeCount: number };
  assert.equal(result.nodeCount, 3);
  assert.equal(runtime.busy, false);
  assert.deepEqual(validateRouteInput("agent.control", { action: "archiveConversation", graphId: main }), { action: "archiveConversation", graphId: main });
  assert.throws(() => validateRouteInput("agent.control", { action: "archiveConversation" }), /graphId/);
});

function automaticFixture(t: test.TestContext) {
  const f = fixture(t);
  const events: any[] = [];
  const runtime = new GraphRuntime(f.root, null, event => events.push(event), async () => {});
  const main = join(f.root, "main.jsonl");
  runtime.graph = new GraphFiles(main);
  runtime.runtime = { session: { model: { provider: "faux", id: "test" },
    sessionManager: { getHeader: () => f.data.header, getEntries: () => f.data.entries } } };
  runtime.state = (() => ({ isStreaming: false })) as typeof runtime.state;
  (runtime as any).testSummarizer = async () => f.agent;
  fakeGeneration(runtime, f);
  const hooks = activateArchive(runtime);
  (runtime as any).archive.clearCheck();
  t.after(() => (runtime as any).archive?.dispose());
  const settled = (_branchId = "main") => hooks.get("agent_settled")!();
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const drain = async () => {
    for (let i = 0; i < 10; i++) {
      await flush();
      await (runtime as any).archive?.work?.catch(() => {});
      await flush();
      if (!(runtime as any).archive?.work && !(runtime as any).archive?.check) return;
    }
    assert.fail("summary work did not settle");
  };
  return { ...f, runtime, main, events, settled, drain, flush };
}

test("completed replies schedule summaries without timers and ordinary continuation only updates metadata", async t => {
  const f = automaticFixture(t);
  f.runtime.emit({ type: "agent", payload: { type: "message_update" } });
  await f.drain();
  assert.equal(f.inputs.length, 0);
  f.settled();
  await f.drain();
  assert.equal(f.inputs.length, 3);
  f.settled();
  await f.drain();
  assert.equal(f.inputs.length, 3, "unchanged records use cache");
  f.data.entries.push(message("ordinary-follow-up", "b-next", "user", "Not a fork"));
  f.settled();
  await f.drain();
  assert.equal(f.inputs.length, 3);
  f.data.entries.find(entry => entry.id === "ar")!.message = { role: "assistant", content: [{ type: "text", text: "A now passed" }] };
  const child = (f.runtime as any).child({ id: "branch", runId: "run" }) as PiRuntime;
  child.emit({ type: "agent", payload: { type: "entry_appended", entry: { type: "context_edit" }, branchId: "branch" } });
  await f.drain();
  assert.equal(f.inputs.length, 4);
  assert.equal(f.events.filter(event => event.type === "notice").length, 0);
});

test("a completed branch updates while the main turn runs, without summarizing its unfinished interval", async t => {
  const f = automaticFixture(t);
  let streaming = true;
  f.runtime.state = (() => ({ isStreaming: streaming })) as typeof f.runtime.state;
  (f.runtime as any).rootBefore = new Set(f.data.entries.filter(entry => !["a", "ar", "a-next"].includes(entry.id)).map(entry => entry.id));
  f.runtime.emit({ type: "agent", payload: { type: "entry_appended", entry: { type: "message" } } });
  await f.drain();
  assert.equal(f.inputs.length, 0, "running-turn writes do not trigger their own summaries");
  f.settled("finished-branch");
  await f.drain();
  assert.equal(f.inputs.length, 2, "root and completed interval B");
  assert.ok(f.inputs.some(input => input.includes("B passed tests")));
  assert.ok(!f.inputs.some(input => input.includes("A failed")));
  assert.equal(streaming, true);
  const result = await f.runtime.control({ action: "archiveConversation", graphId: f.main }) as { path: string; pendingCount: number };
  assert.equal(result.pendingCount, 1);
  const dirs = nodeDirectories(result.path);
  const pendingMeta = JSON.parse(readFileSync(join(dirs.get("turn:a")!, "meta.json"), "utf8"));
  assert.equal(pendingMeta.summaryStatus, "pending");
  assert.deepEqual(pendingMeta.summarySourceEntryIds, []);
  const sessionMeta = JSON.parse(readFileSync(join(dirname(result.path), "meta.json"), "utf8"));
  assert.deepEqual(sessionMeta.summaryTree[0].children.map((node: any) => [node.nodeId, node.status]),
    [["turn:a", "pending"], ["turn:b", "ready"]]);
  assert.ok(readFileSync(result.path, "utf8").includes("Summary pending:"));
  streaming = false;
  f.settled();
  await f.drain();
  assert.equal(f.inputs.length, 3, "only completed A calls the model");
  assert.equal(JSON.parse(readFileSync(join(dirs.get("turn:a")!, "meta.json"), "utf8")).summaryStatus, "ready");
});

test("changes during generation schedule a follow-up immediately and manual refresh joins current work", async t => {
  const f = automaticFixture(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  let first = true;
  (f.runtime as any).testSummarizer = async () => ({ ...f.agent, summarize: async (input: AgentMessage[], boundaryId: string) => {
    if (first) { first = false; await gate; }
    return f.agent.summarize(input, boundaryId);
  } });
  f.settled();
  await f.flush();
  const manual = f.runtime.control({ action: "archiveConversation", graphId: f.main });
  f.data.entries.find(entry => entry.id === "ar")!.message = { role: "assistant", content: [{ type: "text", text: "Changed during generation" }] };
  f.settled();
  await f.flush();
  release();
  await manual;
  assert.equal(f.inputs.length, 3);
  await f.drain();
  assert.equal(f.inputs.length, 4);
  assert.ok(f.inputs.some(input => input.includes("Changed during generation")));
});

test("automatic failures surface once; cancellation, storage failure and close clear queued checks", async t => {
  const f = automaticFixture(t);
  let calls = 0;
  (f.runtime as any).testSummarizer = async () => ({ ...f.agent, summarize: async () => {
    calls++; throw new Error("context too large");
  } });
  f.settled();
  await f.drain();
  assert.equal(calls, 1);
  assert.ok(f.events.some(event => event.type === "notice" && event.payload.message.includes("context too large")));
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
  f.runtime.runtime = undefined;
  await f.runtime.close();
  await f.drain();
  assert.equal(calls, 1);
});

test("a pending root creates metadata without sending unfinished context to a model", async t => {
  const f = fixture(t);
  f.data.entries = [message("root", null, "user", "Unanswered request")];
  const result = await archiveConversationTree({ ...f, pendingNodeIds: new Set(["turn:root"]) });
  assert.equal(result.pendingCount, 1);
  assert.equal(result.generated, 0);
  assert.equal(f.inputs.length, 0);
  const meta = JSON.parse(readFileSync(join(dirname(result.path), "meta.json"), "utf8"));
  assert.equal(meta.summaryStatus, "pending");
  assert.deepEqual(meta.summarySourceNodeIds, []);
});

test("different sessions in one project can generate concurrently", async t => {
  const f = fixture(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const first = archiveConversationTree({ ...f, agent: { ...f.agent, summarize: async (input, boundaryId) => {
    await gate; return f.agent.summarize(input, boundaryId);
  } } });
  await assert.rejects(archiveConversationTree(f), /already being generated for this session/);
  const secondData = structuredClone(f.data);
  secondData.header.id = "second-session";
  const second = await archiveConversationTree({ ...f, data: secondData, sessionPath: "/sessions/second.jsonl" });
  assert.equal(second.generated, 3);
  release();
  const completed = await first;
  const projectIndex = readFileSync(join(dirname(dirname(completed.path)), "index.md"), "utf8");
  assert.ok(projectIndex.includes("second.jsonl"));
  assert.ok(projectIndex.includes("main.jsonl"));
});
