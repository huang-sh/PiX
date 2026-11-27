import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, realpathSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { MainController } from "../src/core/controller.js";
import type { Platform } from "../src/core/platform.js";
import { fallback } from "../src/core/routes/session-routes.js";
import { HostContext } from "../src/core/host-context.js";
import { projectId, type DesktopEvent, type ExtensionDialog, type RawSessionEntry, type SessionSnapshot, type SettingsBundle } from "../src/shared/types.js";
import { projectSession } from "../src/shared/session.js";
import { headlessCanvasFor } from "../src/core/pixie/pixie-routes.js";
import { GraphFiles, type BranchRecord } from "../src/core/graph/graph-files.js";
import { durableWrite } from "../src/core/durable-write.js";
import { encodeSession } from "../src/core/session/session-codec.js";
import type { GraphRequestStatus } from "../src/shared/request-status.js";
import { archiveProjectDirectories } from "../src/core/archive/conversation-archive.js";
import { SessionFiles } from "../src/core/session/session-files.js";

// Settled sessions are remembered into PIX_HOME's settings.json, so without an
// isolated home these tests would enroll their temp workspaces in the real
// session panel.
const home = mkdtempSync(join(tmpdir(), "pix-read-routes-home-"));
process.env.PIX_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

const platform: Platform = {
  async pickProject() {
    return undefined;
  },
  async pickSession() {
    return undefined;
  },
  async confirm() {
    return false;
  },
  async openExternal() {},
  async openPath() {},
  async openWith() {},
  async openWithApps() { return []; },
  async openWithApp() {},
  showItemInFolder() {},
  quit() {},
};

test("remote project hosts run project operations without local coordination", async () => {
  const project = join(home, "remote-project");
  mkdirSync(project);
  const controller = new MainController(project, platform, "remote-project");
  try {
    assert.equal(controller.host.pixie, undefined);
    assert.throws(() => controller.pool, /local host/);
    assert.deepEqual(await controller.invoke("session.list"), []);
    assert.deepEqual(await controller.invoke("session.stop", { path: join(project, "missing.jsonl") }), { stopped: false });
    assert.deepEqual(await controller.invoke("ui.pending"), []);
    await assert.rejects(controller.invoke("pixie.ensure"), /local host/);
    await assert.rejects(controller.invoke("settings.reset"), /App settings are local-only/);
    await assert.rejects(controller.invoke("settings.update", { scope: "unknown", patch: { theme: "light" } }), /App settings are local-only/);
    const bundle = await controller.invoke("settings.update", { scope: "project", patch: { sessionDir: "sessions" } }) as SettingsBundle;
    assert.equal(bundle.piProject.sessionDir, "sessions");
    assert.equal(controller.files.dir, join(project, "sessions"));
    await controller.invoke("settings.reset", { scope: "project" });
    assert.notEqual(controller.files.dir, join(project, "sessions"));
  } finally {
    await controller.closeAll();
  }
});

test("a remote project host pushes its extension dialogs to the desktop as events", async () => {
  const project = join(home, "remote-dialog-project");
  mkdirSync(project);
  const controller = new MainController(project, platform, "remote-project");
  const events: DesktopEvent[] = [];
  controller.onEvent(event => { if (event.type !== "sessions") events.push(event); });
  try {
    // The desktop polls ui.pending only when a host connects; a dialog raised
    // during a run has to arrive on its own or the run waits unseen.
    const answer = controller.dialogs.request({}, { title: "Allow access?", source: "fixture", kind: "confirm", options: ["Allow", "Deny"] });
    const request = events.find(event => event.type === "ui.request");
    assert.ok(request, "the dialog reaches the desktop without a ui.pending poll");
    assert.equal(controller.dialogs.respond((request.payload as ExtensionDialog).id, "Allow"), true);
    assert.equal(await answer, "Allow");
    assert.deepEqual(events.map(event => event.type), ["ui.request", "ui.dismiss"]);
  } finally {
    await controller.closeAll();
  }
});

test("a cold task status and result page use the project transcript without taking ownership", async () => {
  const project = join(home, "cold-task-project");
  mkdirSync(project);
  const controller = new MainController(project, platform, "remote-project");
  const session = join(controller.files.dir!, "task.jsonl");
  const graph = new GraphFiles(session);
  const header = { type: "session", version: 3, id: "task", cwd: project, timestamp: "2026-01-01T00:00:00Z" };
  const message = (id: string, parentId: string | null, role: string, content: string): RawSessionEntry =>
    ({ type: "message", id, parentId, timestamp: header.timestamp, message: { role, content } });
  const baseline = [message("root", null, "user", "Parent"), message("root-result", "root", "assistant", "Parent result")];
  const branch: BranchRecord = { id: "branch", parentId: "main", forkEntryId: "root-result", requestId: "task-id",
    request: { text: "Delegation" }, inherited: { root: "root", "root-result": "root-result" }, baseline,
    header: { ...header, id: "branch" }, status: "idle", runId: "run-id" };
  try {
    writeFileSync(session, encodeSession({ header, entries: baseline }));
    graph.acquire();
    graph.create(branch, { header: branch.header, entries: [...baseline, message("work", "root-result", "user", "Delegation"),
      message("answer", "work", "assistant", "Saved task result")] });
    graph.saveRequest({ requestId: "task-id", state: "settled", branchId: branch.id, runId: branch.runId,
      result: { nodeId: "turn:branch:work", leafId: "branch:answer" } });
    const ownerFile = join(graph.dir, "owner.json"), owner = readFileSync(ownerFile);

    const status = await controller.invoke("session.requestStatus", { session, requestId: "task-id" }) as GraphRequestStatus;
    assert.deepEqual(status, { requestId: "task-id", status: "settled", branchId: "branch", runId: "run-id",
      nodeId: "turn:branch:work", leafId: "branch:answer", resultKnown: true });
    const page = await controller.invoke("session.branchWindow", { session, leafId: status.leafId, limit: 2, bytes: 4 << 20,
      cold: true }) as { entries: RawSessionEntry[] };
    assert.deepEqual(page.entries.map(entry => [entry.id, entry.parentId]), [
      ["root", null], ["root-result", "root"], ["branch:work", "root-result"], ["branch:answer", "branch:work"],
    ]);
    assert.equal(projectSession(page.entries, status.leafId!).messages.at(-1)?.text, "Saved task result");
    assert.deepEqual(readFileSync(ownerFile), owner);
    assert.equal(controller.current, undefined);
    assert.equal(controller.registry.liveEntries().length, 0);

    const foreign = join(controller.files.dir!, "another-project.jsonl");
    writeFileSync(foreign, encodeSession({ header: { ...header, cwd: join(home, "another-project") }, entries: baseline }));
    await assert.rejects(controller.invoke("session.requestStatus", { session: foreign, requestId: "task-id" }), /does not belong/);
    await assert.rejects(controller.invoke("session.branchWindow", { session: foreign, leafId: "root", limit: 1, bytes: 4 << 20,
      cold: true }), /does not belong/);
  } finally {
    graph.release();
    await controller.closeAll();
  }
});

test("project settings reconfigure only their original project when the view switches", async t => {
  const first = join(home, "settings-first"), second = join(home, "settings-second");
  mkdirSync(first);
  mkdirSync(second);
  const controller = new MainController(first, platform, new HostContext(platform));
  const firstId = projectId(controller.project!);
  const disposed = t.mock.method(controller.registry, "disposeProject");
  try {
    const save = controller.invoke("settings.update", { scope: "project", patch: { sessionDir: "moved" } });
    controller.configure(second);
    const secondFiles = controller.files;
    const viewed = await save as SettingsBundle;
    assert.equal(viewed.paths.project, join(second, ".pi", "settings.json"));
    assert.equal(viewed.piProject.sessionDir, undefined);
    assert.equal(controller.settings.bundle(first).piProject.sessionDir, "moved");
    assert.equal(controller.files, secondFiles);
    assert.deepEqual(disposed.mock.calls.map(call => call.arguments[0]), [firstId]);
    assert.equal(controller.settings.bundle().piProject.sessionDir, undefined);

    controller.configure(first);
    assert.equal(controller.files.dir, join(first, "moved"));
    const reset = controller.invoke("settings.reset", { scope: "project" });
    controller.configure(second);
    const filesAfterSwitch = controller.files;
    assert.equal((await reset as SettingsBundle).paths.project, join(second, ".pi", "settings.json"));
    assert.equal(controller.settings.bundle(first).piProject.sessionDir, undefined);
    assert.equal(controller.files, filesAfterSwitch);
    assert.deepEqual(disposed.mock.calls.map(call => call.arguments[0]), [firstId, firstId]);
  } finally {
    await controller.closeAll();
  }
});

test("a remote view whose slot is gone rejects project settings writes locally", async () => {
  const local = join(home, "local-settings"), remote = join(home, "remote-settings");
  mkdirSync(local);
  mkdirSync(remote);
  const controller = new MainController(local, platform, new HostContext(platform));
  try {
    controller.project = { name: "remote", path: remote, remote: { kind: "ssh", host: "example" } };
    await assert.rejects(controller.invoke("settings.update", { scope: "project", patch: { sessionDir: "wrong-target" } }), /Remote host is not connected/);
    await assert.rejects(controller.invoke("settings.reset", { scope: "project" }), /Remote host is not connected/);
    assert.equal(controller.settings.bundle(local).piProject.sessionDir, undefined);
    assert.equal(controller.settings.bundle(remote).piProject.sessionDir, undefined);
  } finally {
    await controller.closeAll();
  }
});

test("all-project usage keeps projects whose session directories no longer exist", async t => {
  const controller = new MainController(mkdtempSync(join(home, "usage-")), platform, new HostContext(platform));
  const project = { path: join(home, "deleted-sessions"), name: "Ledger only" };
  const original = controller.settings.projectHistory.bind(controller.settings);
  controller.settings.projectHistory = () => [{ project }] as any;
  let scans: Array<{ project?: { path: string } }> = [];
  t.mock.method(controller.projectRuntime, "usageOverview", async (...args: unknown[]) => {
    scans = args[2] as typeof scans;
    return {} as never;
  });
  try {
    await controller.invoke("usage.overview", { scope: "all" });
    assert.ok(scans.some(scan => scan.project?.path === project.path));
  } finally {
    controller.settings.projectHistory = original;
    await controller.closeAll();
  }
});

test("summary settings persist and update every live runtime without agent controls", async () => {
  const controller = new MainController(null, platform, new HostContext(platform));
  const updates: boolean[][] = [[], []];
  const liveEntries = controller.registry.liveEntries.bind(controller.registry);
  controller.registry.liveEntries = () => updates.map(values => ({ runtime: {
    setConversationArchiveEnabled: (enabled: boolean) => values.push(enabled),
  } })) as any;
  try {
    const disabled = await controller.invoke("settings.update", { scope: "global", patch: { conversationArchive: { enabled: false } } }) as any;
    assert.equal(disabled.piGlobal.conversationArchive.enabled, false);
    assert.deepEqual(updates, [[false], [false]]);
    const future = controller.host.createSessionRuntime({ project: { path: home }, dir: null } as any);
    assert.equal(future.getConversationArchiveEnabled(), false, "new sessions inherit persisted choice");
    await controller.invoke("settings.update", { scope: "global", patch: { conversationArchive: { enabled: true } } });
    assert.deepEqual(updates, [[false, true], [false, true]]);
    await controller.invoke("settings.update", { scope: "global", patch: { conversationArchive: { enabled: false } } });
    await controller.invoke("settings.reset", { scope: "global" });
    assert.deepEqual(updates, [[false, true, false, true], [false, true, false, true]]);
    assert.equal(future.getConversationArchiveEnabled(), true);
    await future.close();
  } finally {
    controller.registry.liveEntries = liveEntries;
    await controller.closeAll();
  }
});

/** A runtime window or a certified full read-only history. */
function viewOf(path: string, messagesHasEarlier: boolean): SessionSnapshot {
  const entries: RawSessionEntry[] = [
    { type: "message", id: "u0", parentId: null, timestamp: "1", message: { role: "user", content: [{ type: "text", text: "needle 0" }] } },
    { type: "message", id: "a0", parentId: "u0", timestamp: "1", message: { role: "assistant", content: [{ type: "text", text: "answer 0" }] } },
  ];
  return {
    session: { id: "s", path, created: "1", modified: "1", messageCount: 2, firstMessage: "" },
    entries,
    ...(!messagesHasEarlier ? { entriesComplete: true as const } : {}),
    projection: { ...projectSession(entries, null), ...(messagesHasEarlier ? { messagesHasEarlier: true } : {}) },
    runtime: {} as SessionSnapshot["runtime"],
  } as unknown as SessionSnapshot;
}

test("full-history reads refuse a windowed view whose runtime is gone instead of truncating", async () => {
  const controller = new MainController(null, platform, new HostContext(platform));
  const path = resolve(join(home, "sessions", "s.jsonl"));
  controller.current = viewOf(path, true);
  await assert.rejects(controller.invoke("session.branchWindow", { session: path, limit: 40, bytes: 4194304 }), /Session is not open/);
  await assert.rejects(controller.invoke("session.search", { session: path, query: "needle" }), /Session is not open/);
  await assert.rejects(controller.invoke("session.prompts", { session: path }), /Session is not open/);
});

test("a complete view still serves full-history reads without a runtime", async () => {
  const controller = new MainController(null, platform, new HostContext(platform));
  const path = resolve(join(home, "sessions", "s.jsonl"));
  controller.current = viewOf(path, false);
  const window = await controller.invoke("session.branchWindow", { session: path, limit: 40, bytes: 4194304 }) as { entries: RawSessionEntry[] };
  assert.equal(window.entries.length, 2, "the read-only view pages its whole history");
  const search = await controller.invoke("session.search", { session: path, query: "needle" }) as { nodeIds: string[] };
  assert.ok(search.nodeIds.length === 1, "search covers the complete view");
  const recall = await controller.invoke("session.prompts", { session: path }) as { prompts: string[] };
  assert.deepEqual(recall.prompts, ["needle 0"]);
});

test("a read-only fallback retains branch history for paging, search and recall", async () => {
  const dir = mkdtempSync(join(home, "readonly-"));
  const path = join(dir, "main.jsonl");
  const header = { type: "session", version: 3, id: "main", cwd: dir, timestamp: "2026-01-01" };
  const main = viewOf(path, false).entries;
  const branch: RawSessionEntry[] = [
    ...main,
    { type: "message", id: "ub", parentId: "a0", timestamp: "2", message: { role: "user", content: "branch question" } },
    { type: "message", id: "ab", parentId: "ub", timestamp: "2", message: { role: "assistant", content: "branch-only-needle" } },
  ];
  durableWrite(path, encodeSession({ header, entries: main }));
  const graph = new GraphFiles(path);
  graph.acquire();
  try {
    graph.save({ id: "b", parentId: "main", forkEntryId: "a0", inherited: { u0: "u0", a0: "a0" },
      baseline: main, header, request: { text: "branch question" }, requestId: "req", runId: "run", status: "idle" });
    durableWrite(graph.path("b"), encodeSession({ header, entries: branch }));
    const controller = new MainController(null, platform, new HostContext(platform));
    const warnings: string[] = [];
    controller.current = fallback(path, new SessionFiles(dir, dir), message => warnings.push(message));
    assert.deepEqual(warnings, []);
    assert.equal(controller.current.runtime.available, false);
    assert.deepEqual(controller.current.entries.map(entry => entry.id), ["u0", "a0", "b:ub", "b:ab"]);
    const node = controller.current.projection.nodes.find(node => node.branchId === "b")!;
    const page = await controller.invoke("session.branchWindow", { session: path, leafId: node.leafEntryId,
      limit: 40, bytes: 4 << 20 }) as { entries: RawSessionEntry[]; hasEarlier: boolean };
    assert.deepEqual(page.entries.map(entry => entry.id), ["u0", "a0", "b:ub", "b:ab"]);
    assert.equal(page.hasEarlier, false);
    assert.deepEqual(await controller.invoke("session.search", { session: path, query: "branch-only-needle" }),
      { nodeIds: [node.id] });
    assert.deepEqual(await controller.invoke("session.prompts", { session: path }),
      { prompts: ["branch question", "needle 0"] });

    // A short main line has no earlier messages, but its live wire snapshot
    // still omits the branch. Losing the runtime must not certify that window.
    const { entriesComplete, ...live } = controller.current;
    assert.equal(entriesComplete, true);
    controller.current = { ...live, entries: main };
    assert.equal(controller.current.projection.messagesHasEarlier, undefined);
    await assert.rejects(controller.invoke("session.branchWindow", { session: path, leafId: node.leafEntryId,
      limit: 40, bytes: 4 << 20 }), /Session is not open/);
    await assert.rejects(controller.invoke("session.search", { session: path, query: "branch-only-needle" }), /Session is not open/);
    await assert.rejects(controller.invoke("session.prompts", { session: path }), /Session is not open/);
  } finally { graph.release(); }
});

test("an uncertified short window cannot serve full history even when all message ids fit", async () => {
  const controller = new MainController(null, platform, new HostContext(platform));
  const path = resolve(join(home, "sessions", "short.jsonl"));
  const { entriesComplete: _, ...window } = viewOf(path, false);
  // A wire copy can also omit tool details without losing any entry ids.
  controller.current = window;
  await assert.rejects(controller.invoke("session.branchWindow", { session: path, limit: 40, bytes: 4 << 20 }), /Session is not open/);
  await assert.rejects(controller.invoke("session.search", { session: path, query: "needle" }), /Session is not open/);
  await assert.rejects(controller.invoke("session.prompts", { session: path }), /Session is not open/);
});

test("project memory supplies a bounded index body and its path for normal file reads", async t => {
  const project = realpathSync(mkdtempSync(join(home, "memory-")));
  const controller = new MainController(project, platform, new HostContext(platform));
  t.after(() => controller.closeAll());
  const indexes = () => controller.invoke("memory.indexes");
  assert.deepEqual(await indexes(), []);
  const [name, shortName] = archiveProjectDirectories(project);
  const normal = join(project, ".pix", "memory", name);
  const short = join(project, ".pix", "memory", shortName);
  mkdirSync(normal, { recursive: true });
  const path = join(normal, "index.md");
  writeFileSync(path, "---\nsource_jsonl: []\n---\n# 项目\n- [会话](./a/index.md)\n");
  assert.deepEqual(await indexes(), [{ path, text: `# 项目\n- 会话 — read(path=${JSON.stringify(join(normal, "a", "index.md"))})`, truncated: false }]);
  const alias = project + "-alias";
  symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
  const aliasController = new MainController(alias, platform, new HostContext(platform));
  t.after(() => aliasController.closeAll());
  assert.deepEqual(await aliasController.invoke("memory.indexes"), await indexes());
  assert.match(String(await aliasController.invoke("memory.read", { path })), /项目/);
  mkdirSync(short, { recursive: true });
  const long = join(short, "index.md");
  writeFileSync(long, "# Older index\n" + "long row".repeat(700));
  assert.deepEqual(await indexes(), [
    { path, text: `# 项目\n- 会话 — read(path=${JSON.stringify(join(normal, "a", "index.md"))})`, truncated: false },
    { path: long, text: "# Older index", truncated: true },
  ]);
  assert.equal(controller.current, undefined);
});

test("memory reads resolve pages and raw records only on the selected project's host", async t => {
  const project = realpathSync(mkdtempSync(join(home, "memory-scope-")));
  const controller = new MainController(project, platform, new HostContext(platform));
  t.after(() => controller.closeAll());
  const dir = controller.files.dir!;
  const main = join(dir, "main.jsonl"), other = join(dir, "other.jsonl");
  writeFileSync(main, JSON.stringify({ type: "session", cwd: project }) + "\noriginal receipt\n");
  writeFileSync(other, JSON.stringify({ type: "session", cwd: home }) + "\nforeign receipt\n");
  const branch = main + ".pix-tree";
  mkdirSync(branch);
  writeFileSync(join(branch, "verify.jsonl"), "branch receipt\n");
  const archive = join(project, ".pix", "memory", archiveProjectDirectories(project)[0]!);
  mkdirSync(archive, { recursive: true });
  writeFileSync(join(archive, "root.md"), "summary");
  symlinkSync(other, join(archive, "index.md"));
  const read = (path: string, offset = 1) => controller.invoke("memory.read", { path, offset, limit: 1 });
  assert.equal(await read(join(archive, "root.md")), "summary");
  const title = "历史回执".repeat(9) + " (终版) 100%";
  const href = encodeURIComponent(title).replace(/[()]/g, char => char === "(" ? "%28" : "%29");
  assert.ok(href.length > 255);
  const page = join(archive, title, "index.md");
  mkdirSync(dirname(page));
  writeFileSync(page, "branch summary");
  const link = `- [读取项目中的文件，核实交接结果…](./${href}/index.md)`;
  const index = join(archive, "root.md");
  writeFileSync(index, link);
  const shown = await read(index);
  assert.equal(shown, `- 读取项目中的文件，核实交接结果… — read(path=${JSON.stringify(page)})`);
  assert.equal(await read(page), "branch summary");
  assert.equal(await read(join(archive, href, "index.md")), "branch summary");
  assert.equal(readFileSync(index, "utf8"), link);
  assert.equal(await read(main, 2), "original receipt");
  assert.equal(await read(join(branch, "verify.jsonl")), "branch receipt");
  for (const path of [other, join(archive, "index.md")]) await assert.rejects(read(path), /selected project/);
  await assert.rejects(controller.invoke("session.open", { path: other, projectOnly: true }), /selected project/);
  await assert.rejects(controller.invoke("session.prepare", { path: other }), /selected project/);
  writeFileSync(join(project, "unrelated"), "private");
  await assert.rejects(read(join(project, "unrelated")), /session directories/);
  const long = "a".repeat(49999) + "😀" + "b".repeat(55000) + "  ";
  writeFileSync(main, JSON.stringify({ type: "session", cwd: project }) + "\n" + long + "\nnext");
  let collected = "", column = 1;
  for (;;) {
    const page = await controller.invoke("memory.read", { path: main, offset: 2, column, limit: 1 }) as string;
    const marker = /\n\[Continue with offset=(\d+)(?: column=(\d+))?\]$/.exec(page)!;
    assert.ok(marker);
    collected += page.slice(0, marker.index);
    if (Number(marker[1]) === 3) break;
    assert.ok(Number(marker[2]) > column);
    column = Number(marker[2]);
  }
  assert.equal(collected, long);
  assert.equal(await read(main, 3), "next");
  await assert.rejects(read("root.md"), /absolute/);
});

test("headless Pixie keeps the chosen session across turns and resets it on a project switch", async t => {
  const first = realpathSync(mkdtempSync(join(home, "headless-a-")));
  const second = realpathSync(mkdtempSync(join(home, "headless-b-")));
  const controller = new MainController(first, platform, new HostContext(platform));
  t.after(() => controller.closeAll());
  const recent = join(first, "recent.jsonl"), older = join(first, "older.jsonl");
  t.mock.method(controller, "invoke", async (...[route, input]: Parameters<typeof controller.invoke>) => {
    if (route === "session.list") {
      const path = controller.project?.path === first ? recent : join(second, "new.jsonl");
      return [viewOf(path, false).session];
    }
    assert.equal(route, "session.open");
    const { path, projectOnly } = input as { path: string; projectOnly: boolean };
    assert.equal(projectOnly, true);
    return viewOf(path, false);
  });
  const chat = viewOf(join(first, "pixie.jsonl"), false);
  const firstTurn = headlessCanvasFor(chat, controller);
  const initial = await firstTurn({ action: "sessions" }) as { context: string };
  const selected = await firstTurn({ action: "openSession", sessionPath: older, context: initial.context }) as { context: string };
  const inspect = async (host: MainController, conversation: SessionSnapshot) =>
    headlessCanvasFor(conversation, host)({ action: "inspect" }) as Promise<{ context: string; session: { path: string } }>;
  assert.equal((await inspect(controller, chat)).context, selected.context);
  const reconnect = new MainController(first, platform, controller.host);
  t.after(() => reconnect.detach());
  t.mock.method(reconnect, "invoke", controller.invoke);
  assert.equal((await inspect(reconnect, chat)).context, selected.context);
  const fresh = viewOf(join(first, "fresh-pixie.jsonl"), false);
  assert.equal((await inspect(reconnect, fresh)).session.path, recent);
  controller.configure(second);
  const switched = await inspect(controller, chat);
  assert.equal(switched.session.path, join(second, "new.jsonl"));
  assert.notEqual(switched.context, selected.context);
});

test("remote memory reads use the host even when the same absolute path exists locally", async t => {
  const project = realpathSync(mkdtempSync(join(home, "memory-remote-")));
  const controller = new MainController(project, platform, new HostContext(platform));
  t.after(() => controller.closeAll());
  const path = join(project, "index.md");
  writeFileSync(path, "local");
  controller["setViewedProject"]({ name: "work", path: project, remote: { kind: "ssh", host: "example" } });
  await assert.rejects(controller.invoke("memory.read", { path }), /unavailable/);
  await assert.rejects(controller.invoke("session.prepare", { path }), /unavailable/);
  t.mock.getter(controller, "wsl", () => ({} as NonNullable<typeof controller.wsl>));
  // The pooled workspace in view, with a host that answers the forwarded routes itself.
  const remote = {
    project: controller.project!, settings: controller.settings.bundle(),
    client: { request: async (route: string, input: unknown) => {
      assert.ok(typeof input === "object" && input && "path" in input);
      assert.equal((input as { path: string }).path, path);
      if (route === "session.prepare") return { path };
      assert.equal(route, "memory.read");
      return "remote";
    } },
  };
  t.mock.method(controller.pool, "active", () => remote as never);
  t.mock.method(controller.pool, "slot", () => remote as never);
  assert.equal(await controller.invoke("memory.read", { path }), "remote");
  assert.deepEqual(await controller.invoke("session.prepare", { path }), { path });
});
