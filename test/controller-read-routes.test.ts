import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, realpathSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MainController } from "../src/core/controller.js";
import type { Platform } from "../src/core/platform.js";
import { fallback } from "../src/core/routes/session-routes.js";
import { HostContext } from "../src/core/host-context.js";
import {
  projectId,
  type DesktopEvent,
  type ExtensionDialog,
  type RawSessionEntry,
  type SessionSnapshot,
  type SettingsBundle,
} from "../src/shared/types.js";
import { projectSession } from "../src/shared/session.js";
import { headlessCanvasFor, selectPixieProject } from "../src/core/pixie/pixie-routes.js";
import { GraphFiles, type BranchRecord } from "../src/core/graph/graph-files.js";
import { durableWrite } from "../src/core/durable-write.js";
import { encodeSession } from "../src/core/session/session-codec.js";
import type { GraphRequestStatus } from "../src/shared/request-status.js";
import { archiveProjectDirectories } from "../src/core/archive/conversation-archive.js";
import { SessionFiles } from "../src/core/session/session-files.js";
import { projectSessionFile } from "../src/core/pixie/project-memory.js";
import type { PixieReadInput, PixieReadResult } from "../src/shared/pixie-tools.js";

// Settled sessions are remembered into PIX_HOME's settings.json, so without an
// isolated home these tests would enroll their temp workspaces in the real
// session panel.
const home = realpathSync.native(mkdtempSync(join(tmpdir(), "pix-read-routes-home-")));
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
  async openWithApps() {
    return [];
  },
  async openWithApp() {},
  showItemInFolder() {},
  quit() {},
};

test("project session descriptors accept directory aliases but reject file symlinks", async (t) => {
  const project = mkdtempSync(join(home, "file-alias-"));
  const directory = join(project, "sessions");
  const files = new SessionFiles(project, directory);
  const source = join(directory, "owned.jsonl");
  writeFileSync(source, JSON.stringify({ type: "session", version: 3, id: "owned", cwd: project }) + "\n");
  const alias = join(project, "alias");
  symlinkSync(directory, alias, process.platform === "win32" ? "junction" : "dir");
  let target = join(alias, "owned.jsonl");
  // Windows can retain a short directory spelling after managed-path validation.
  t.mock.method(files, "managed", () => target);
  assert.equal(await projectSessionFile(files, source), target);
  target = join(directory, "linked.jsonl");
  symlinkSync(source, target);
  await assert.rejects(projectSessionFile(files, target), /regular project file|ELOOP/);
});

test("remote project hosts run project operations without local coordination", async () => {
  const project = join(home, "remote-project");
  mkdirSync(project);
  const controller = new MainController(project, platform, "remote-project");
  try {
    assert.equal(controller.host.pixie, undefined);
    assert.throws(() => controller.pool, /local host/);
    assert.deepEqual(await controller.invoke("session.list"), []);
    assert.deepEqual(await controller.invoke("session.stop", { path: join(project, "missing.jsonl") }), {
      stopped: false,
    });
    assert.deepEqual(await controller.invoke("ui.pending"), []);
    await assert.rejects(controller.invoke("pixie.ensure"), /local host/);
    await assert.rejects(controller.invoke("settings.reset"), /App settings are local-only/);
    await assert.rejects(
      controller.invoke("settings.update", { scope: "unknown", patch: { theme: "light" } }),
      /App settings are local-only/,
    );
    const bundle = (await controller.invoke("settings.update", {
      scope: "project",
      patch: { sessionDir: "sessions" },
    })) as SettingsBundle;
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
  controller.onEvent((event) => {
    if (event.type !== "sessions") events.push(event);
  });
  try {
    // The desktop polls ui.pending only when a host connects; a dialog raised
    // during a run has to arrive on its own or the run waits unseen.
    const answer = controller.dialogs.request(
      {},
      { title: "Allow access?", source: "fixture", kind: "confirm", options: ["Allow", "Deny"] },
    );
    const request = events.find((event) => event.type === "ui.request");
    assert.ok(request, "the dialog reaches the desktop without a ui.pending poll");
    assert.equal(controller.dialogs.respond((request.payload as ExtensionDialog).id, "Allow"), true);
    assert.equal(await answer, "Allow");
    assert.deepEqual(
      events.map((event) => event.type),
      ["ui.request", "ui.dismiss"],
    );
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
  const message = (id: string, parentId: string | null, role: string, content: string): RawSessionEntry => ({
    type: "message",
    id,
    parentId,
    timestamp: header.timestamp,
    message: { role, content },
  });
  const baseline = [
    message("root", null, "user", "Parent"),
    message("root-result", "root", "assistant", "Parent result"),
  ];
  const branch: BranchRecord = {
    id: "branch",
    parentId: "main",
    forkEntryId: "root-result",
    requestId: "task-id",
    request: { text: "Delegation" },
    inherited: { root: "root", "root-result": "root-result" },
    baseline,
    header: { ...header, id: "branch" },
    status: "idle",
    runId: "run-id",
  };
  try {
    writeFileSync(session, encodeSession({ header, entries: baseline }));
    graph.acquire();
    graph.create(branch, {
      header: branch.header,
      entries: [
        ...baseline,
        message("work", "root-result", "user", "Delegation"),
        message("answer", "work", "assistant", "Saved task result"),
      ],
    });
    graph.saveRequest({
      requestId: "task-id",
      state: "settled",
      branchId: branch.id,
      runId: branch.runId,
      result: { nodeId: "turn:branch:work", leafId: "branch:answer" },
    });
    const ownerFile = join(graph.dir, "owner.json"),
      owner = readFileSync(ownerFile);

    const status = (await controller.invoke("session.requestStatus", {
      session,
      requestId: "task-id",
    })) as GraphRequestStatus;
    assert.deepEqual(status, {
      requestId: "task-id",
      status: "settled",
      branchId: "branch",
      runId: "run-id",
      nodeId: "turn:branch:work",
      leafId: "branch:answer",
      resultKnown: true,
    });
    const page = (await controller.invoke("session.branchWindow", {
      session,
      leafId: status.leafId,
      limit: 2,
      bytes: 4 << 20,
      cold: true,
    })) as { entries: RawSessionEntry[] };
    assert.deepEqual(
      page.entries.map((entry) => [entry.id, entry.parentId]),
      [
        ["root", null],
        ["root-result", "root"],
        ["branch:work", "root-result"],
        ["branch:answer", "branch:work"],
      ],
    );
    assert.equal(projectSession(page.entries, status.leafId!).messages.at(-1)?.text, "Saved task result");
    assert.deepEqual(readFileSync(ownerFile), owner);
    assert.equal(controller.current, undefined);
    assert.equal(controller.registry.liveEntries().length, 0);

    const foreign = join(controller.files.dir!, "another-project.jsonl");
    writeFileSync(
      foreign,
      encodeSession({ header: { ...header, cwd: join(home, "another-project") }, entries: baseline }),
    );
    await assert.rejects(
      controller.invoke("session.requestStatus", { session: foreign, requestId: "task-id" }),
      /does not belong/,
    );
    await assert.rejects(
      controller.invoke("session.branchWindow", {
        session: foreign,
        leafId: "root",
        limit: 1,
        bytes: 4 << 20,
        cold: true,
      }),
      /does not belong/,
    );
  } finally {
    graph.release();
    await controller.closeAll();
  }
});

test("project settings reconfigure only their original project when the view switches", async (t) => {
  const first = join(home, "settings-first"),
    second = join(home, "settings-second");
  mkdirSync(first);
  mkdirSync(second);
  const controller = new MainController(first, platform, new HostContext(platform));
  const firstId = projectId(controller.project!);
  const disposed = t.mock.method(controller.registry, "disposeProject");
  try {
    const save = controller.invoke("settings.update", { scope: "project", patch: { sessionDir: "moved" } });
    controller.configure(second);
    const secondFiles = controller.files;
    const viewed = (await save) as SettingsBundle;
    assert.equal(viewed.paths.project, join(second, ".pi", "settings.json"));
    assert.equal(viewed.piProject.sessionDir, undefined);
    assert.equal(controller.settings.bundle(first).piProject.sessionDir, "moved");
    assert.equal(controller.files, secondFiles);
    assert.deepEqual(
      disposed.mock.calls.map((call) => call.arguments[0]),
      [firstId],
    );
    assert.equal(controller.settings.bundle().piProject.sessionDir, undefined);

    controller.configure(first);
    assert.equal(controller.files.dir, join(first, "moved"));
    const reset = controller.invoke("settings.reset", { scope: "project" });
    controller.configure(second);
    const filesAfterSwitch = controller.files;
    assert.equal(((await reset) as SettingsBundle).paths.project, join(second, ".pi", "settings.json"));
    assert.equal(controller.settings.bundle(first).piProject.sessionDir, undefined);
    assert.equal(controller.files, filesAfterSwitch);
    assert.deepEqual(
      disposed.mock.calls.map((call) => call.arguments[0]),
      [firstId, firstId],
    );
  } finally {
    await controller.closeAll();
  }
});

test("a remote view whose slot is gone rejects project settings writes locally", async () => {
  const local = join(home, "local-settings"),
    remote = join(home, "remote-settings");
  mkdirSync(local);
  mkdirSync(remote);
  const controller = new MainController(local, platform, new HostContext(platform));
  try {
    controller.project = { name: "remote", path: remote, remote: { kind: "ssh", host: "example" } };
    await assert.rejects(
      controller.invoke("settings.update", { scope: "project", patch: { sessionDir: "wrong-target" } }),
      /Remote host is not connected/,
    );
    await assert.rejects(controller.invoke("settings.reset", { scope: "project" }), /Remote host is not connected/);
    assert.equal(controller.settings.bundle(local).piProject.sessionDir, undefined);
    assert.equal(controller.settings.bundle(remote).piProject.sessionDir, undefined);
  } finally {
    await controller.closeAll();
  }
});

test("all-project usage keeps projects whose session directories no longer exist", async (t) => {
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
    assert.ok(scans.some((scan) => scan.project?.path === project.path));
  } finally {
    controller.settings.projectHistory = original;
    await controller.closeAll();
  }
});

test("summary settings persist and update every live runtime without agent controls", async () => {
  const controller = new MainController(null, platform, new HostContext(platform));
  const updates: boolean[][] = [[], []];
  const liveEntries = controller.registry.liveEntries.bind(controller.registry);
  controller.registry.liveEntries = () =>
    updates.map((values) => ({
      runtime: {
        setConversationArchiveEnabled: (enabled: boolean) => values.push(enabled),
      },
    })) as any;
  try {
    const disabled = (await controller.invoke("settings.update", {
      scope: "global",
      patch: { conversationArchive: { enabled: false } },
    })) as any;
    assert.equal(disabled.piGlobal.conversationArchive.enabled, false);
    assert.deepEqual(updates, [[false], [false]]);
    const future = controller.host.createSessionRuntime({ project: { path: home }, dir: null } as any);
    assert.equal(future.getConversationArchiveEnabled(), false, "new sessions inherit persisted choice");
    await controller.invoke("settings.update", { scope: "global", patch: { conversationArchive: { enabled: true } } });
    assert.deepEqual(updates, [
      [false, true],
      [false, true],
    ]);
    await controller.invoke("settings.update", { scope: "global", patch: { conversationArchive: { enabled: false } } });
    await controller.invoke("settings.reset", { scope: "global" });
    assert.deepEqual(updates, [
      [false, true, false, true],
      [false, true, false, true],
    ]);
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
    {
      type: "message",
      id: "u0",
      parentId: null,
      timestamp: "1",
      message: { role: "user", content: [{ type: "text", text: "needle 0" }] },
    },
    {
      type: "message",
      id: "a0",
      parentId: "u0",
      timestamp: "1",
      message: { role: "assistant", content: [{ type: "text", text: "answer 0" }] },
    },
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
  await assert.rejects(
    controller.invoke("session.branchWindow", { session: path, limit: 40, bytes: 4194304 }),
    /Session is not open/,
  );
  await assert.rejects(controller.invoke("session.search", { session: path, query: "needle" }), /Session is not open/);
  await assert.rejects(controller.invoke("session.prompts", { session: path }), /Session is not open/);
});

test("a complete view still serves full-history reads without a runtime", async () => {
  const controller = new MainController(null, platform, new HostContext(platform));
  const path = resolve(join(home, "sessions", "s.jsonl"));
  controller.current = viewOf(path, false);
  const window = (await controller.invoke("session.branchWindow", { session: path, limit: 40, bytes: 4194304 })) as {
    entries: RawSessionEntry[];
  };
  assert.equal(window.entries.length, 2, "the read-only view pages its whole history");
  const search = (await controller.invoke("session.search", { session: path, query: "needle" })) as {
    nodeIds: string[];
  };
  assert.ok(search.nodeIds.length === 1, "search covers the complete view");
  const recall = (await controller.invoke("session.prompts", { session: path })) as { prompts: string[] };
  assert.deepEqual(recall.prompts, ["needle 0"]);
});

test("a read-only fallback retains branch history for paging, search and recall", async () => {
  const dir = mkdtempSync(join(home, "readonly-"));
  const path = join(dir, "main.jsonl");
  const header = { type: "session", version: 3, id: "main", cwd: dir, timestamp: "2026-01-01" };
  const main = viewOf(path, false).entries;
  const branch: RawSessionEntry[] = [
    ...main,
    {
      type: "message",
      id: "ub",
      parentId: "a0",
      timestamp: "2",
      message: { role: "user", content: "branch question" },
    },
    {
      type: "message",
      id: "ab",
      parentId: "ub",
      timestamp: "2",
      message: { role: "assistant", content: "branch-only-needle" },
    },
  ];
  durableWrite(path, encodeSession({ header, entries: main }));
  const graph = new GraphFiles(path);
  graph.acquire();
  try {
    graph.save({
      id: "b",
      parentId: "main",
      forkEntryId: "a0",
      inherited: { u0: "u0", a0: "a0" },
      baseline: main,
      header,
      request: { text: "branch question" },
      requestId: "req",
      runId: "run",
      status: "idle",
    });
    durableWrite(graph.path("b"), encodeSession({ header, entries: branch }));
    const controller = new MainController(null, platform, new HostContext(platform));
    const warnings: string[] = [];
    controller.current = fallback(path, new SessionFiles(dir, dir), (message) => warnings.push(message));
    assert.deepEqual(warnings, []);
    assert.equal(controller.current.runtime.available, false);
    assert.deepEqual(
      controller.current.entries.map((entry) => entry.id),
      ["u0", "a0", "b:ub", "b:ab"],
    );
    const node = controller.current.projection.nodes.find((node) => node.branchId === "b")!;
    const page = (await controller.invoke("session.branchWindow", {
      session: path,
      leafId: node.leafEntryId,
      limit: 40,
      bytes: 4 << 20,
    })) as { entries: RawSessionEntry[]; hasEarlier: boolean };
    assert.deepEqual(
      page.entries.map((entry) => entry.id),
      ["u0", "a0", "b:ub", "b:ab"],
    );
    assert.equal(page.hasEarlier, false);
    assert.deepEqual(await controller.invoke("session.search", { session: path, query: "branch-only-needle" }), {
      nodeIds: [node.id],
    });
    assert.deepEqual(await controller.invoke("session.prompts", { session: path }), {
      prompts: ["branch question", "needle 0"],
    });

    // A short main line has no earlier messages, but its live wire snapshot
    // still omits the branch. Losing the runtime must not certify that window.
    const { entriesComplete, ...live } = controller.current;
    assert.equal(entriesComplete, true);
    controller.current = { ...live, entries: main };
    assert.equal(controller.current.projection.messagesHasEarlier, undefined);
    await assert.rejects(
      controller.invoke("session.branchWindow", { session: path, leafId: node.leafEntryId, limit: 40, bytes: 4 << 20 }),
      /Session is not open/,
    );
    await assert.rejects(
      controller.invoke("session.search", { session: path, query: "branch-only-needle" }),
      /Session is not open/,
    );
    await assert.rejects(controller.invoke("session.prompts", { session: path }), /Session is not open/);
  } finally {
    graph.release();
  }
});

test("an uncertified short window cannot serve full history even when all message ids fit", async () => {
  const controller = new MainController(null, platform, new HostContext(platform));
  const path = resolve(join(home, "sessions", "short.jsonl"));
  const { entriesComplete: _, ...window } = viewOf(path, false);
  // A wire copy can also omit tool details without losing any entry ids.
  controller.current = window;
  await assert.rejects(
    controller.invoke("session.branchWindow", { session: path, limit: 40, bytes: 4 << 20 }),
    /Session is not open/,
  );
  await assert.rejects(controller.invoke("session.search", { session: path, query: "needle" }), /Session is not open/);
  await assert.rejects(controller.invoke("session.prompts", { session: path }), /Session is not open/);
});

test("project memory supplies only index paths for on-demand file reads", async (t) => {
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
  assert.deepEqual(await indexes(), [{ path }]);
  const alias = project + "-alias";
  symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
  const aliasController = new MainController(alias, platform, new HostContext(platform));
  t.after(() => aliasController.closeAll());
  assert.deepEqual(await aliasController.invoke("memory.indexes"), await indexes());
  mkdirSync(short, { recursive: true });
  const long = join(short, "index.md");
  writeFileSync(long, "# Older index\n" + "long row".repeat(700));
  assert.deepEqual(await indexes(), [{ path }, { path: long }]);
  assert.equal(controller.current, undefined);
});

test("memory search returns a small page of relevant findings without loading the linked sessions", async (t) => {
  const project = realpathSync(mkdtempSync(join(home, "memory-find-")));
  const controller = new MainController(project, platform, "remote-project");
  t.after(() => controller.closeAll());
  const find = async (query?: string, offset?: number) => {
    const request = { format: "memory" as const, ...(query && { query }), ...(offset && { offset }) };
    const result = (await controller.invoke("memory.read", request)) as PixieReadResult;
    const block = result.content[0];
    assert.ok(block?.type === "text");
    assert.ok(Buffer.byteLength(block.text) <= 4096);
    assert.doesNotMatch(block.text, /SECRET|NEVER-SEND|source_jsonl/);
    return JSON.parse(block.text);
  };
  assert.equal((await find()).total, 0);
  const root = join(project, ".pix", "memory", archiveProjectDirectories(project)[0]);
  mkdirSync(root, { recursive: true });
  const index = join(root, "index.md");
  const rows = Array.from(
    { length: 200 },
    (_, i) => "- [会话 " + i + "](./s-" + i + "/index.md)\n\n  > " + "渲染".repeat(160) + "NEVER-SEND",
  );
  rows.push(
    "- [登录 \\[旧版\\]](./" + encodeURIComponent("登录 版本") + "/index.md)\n\n  > 刷新 Token 时复用在途请求。",
  );
  rows.push("- [刷新](./refresh/index.md)");
  rows.push("- [SECRET](./%2e%2e/index.md)", "- [SECRET](./%2Fetc/index.md)");
  writeFileSync(index, "---\nsource_jsonl:\n- [SECRET](./secret/index.md)\n---\n# Project\n" + rows.join("\n\n"));
  const recent = await find();
  assert.equal(recent.matches.length, 4);
  assert.equal(recent.nextOffset, 4);
  assert.equal((await find(undefined, recent.nextOffset)).matches[0].title, "会话 4");
  const result = await find("刷新 token");
  assert.equal(result.total, 2);
  assert.deepEqual(result.matches[0], {
    title: "登录 [旧版]",
    finding: "刷新 Token 时复用在途请求。",
    path: join(root, "登录 版本", "index.md"),
  });
  assert.equal(result.matches.length, 1);
  const weaker = await find("刷新 token", result.nextOffset);
  assert.equal(weaker.matches[0].title, "刷新");
  assert.equal(weaker.nextOffset, undefined);
  assert.equal((await find("登录")).total, 1);
  assert.equal((await find("找不到的关键词")).total, 0);
  writeFileSync(
    index,
    "- [已更新](./new/index.md)\n\n  > " +
      "🧠".repeat(205) +
      "关键证据\n  > [Branch summary](./new/nodes/n.md)\n  > Coverage: 2 turns not summarized. Latest uncovered: SECRET",
  );
  const latest = await find("关键证据");
  assert.match(latest.matches[0].finding, /关键证据/);
  assert.equal(latest.matches[0].unsummarized, 2);
  assert.equal((await find()).matches[0].title, "已更新");
  assert.equal((await find("登录")).total, 0);
  assert.equal(controller.current, undefined);
});

test("a project host serves archive and original transcript pages through the SDK reader", async (t) => {
  const project = realpathSync(mkdtempSync(join(home, "memory-read-")));
  const controller = new MainController(project, platform, "remote-project");
  t.after(() => controller.closeAll());
  const index = join(project, "index.md");
  writeFileSync(index, "# 索引\n" + "archive row\n".repeat(2500) + "LAST-ARCHIVE-ROW\n");
  const first = (await controller.invoke("memory.read", { path: index })) as PixieReadResult;
  assert.match(JSON.stringify(first.details), /"truncated":true/);
  const last = (await controller.invoke("memory.read", { path: index, offset: 2502, limit: 1 })) as PixieReadResult;
  assert.ok(last.content[0]?.type === "text");
  assert.match(last.content[0].text, /LAST-ARCHIVE-ROW/);
  const source = join(home, "original.jsonl");
  writeFileSync(source, '{"id":"header"}\n{"id":"receipt","value":"ORIGINAL-RECEIPT"}\n');
  const receipt = (await controller.invoke("memory.read", { path: source, offset: 2, limit: 1 })) as PixieReadResult;
  assert.ok(receipt.content[0]?.type === "text");
  assert.match(receipt.content[0].text, /ORIGINAL-RECEIPT/);
  assert.doesNotMatch(receipt.content[0].text, /header/);
  writeFileSync(
    source,
    [
      { type: "session", id: "source", version: 3 },
      {
        type: "message",
        id: "answer",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "PRIVATE-REASONING".repeat(20000) },
            { type: "text", text: "ORIGINAL-MESSAGE-TEXT" },
          ],
        },
      },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n",
  );
  const cleaned = (await controller.invoke("memory.read", {
    path: source,
    format: "jsonl",
    entryId: "answer",
  })) as PixieReadResult;
  assert.match(JSON.stringify(cleaned.content), /ORIGINAL-MESSAGE-TEXT/);
  assert.doesNotMatch(JSON.stringify(cleaned.content), /PRIVATE-REASONING/);
});

test("memory links decode existing archive paths without changing literal filenames or escaping the archive", async (t) => {
  const project = realpathSync(mkdtempSync(join(home, "memory-links-")));
  const controller = new MainController(project, platform, "remote-project");
  t.after(() => controller.closeAll());
  const memory = join(project, ".pix", "memory");
  const name = "中文链接".repeat(10) + " 空格";
  mkdirSync(join(memory, name), { recursive: true });
  writeFileSync(join(memory, name, "index.md"), "ARCHIVE-ROW-1\nARCHIVE-ROW-2\n");
  const read = (path: string, offset = 1) =>
    controller.invoke("memory.read", { path, offset, limit: 1 }) as Promise<PixieReadResult>;
  const decoded = await read(join(memory, encodeURIComponent(name), "index.md"), 2);
  assert.match(JSON.stringify(decoded.content), /ARCHIVE-ROW-2/);
  assert.doesNotMatch(JSON.stringify(decoded.content), /ARCHIVE-ROW-1/);
  writeFileSync(join(memory, "literal%20name.md"), "LITERAL-PERCENT");
  writeFileSync(join(memory, "literal name.md"), "DECODED-SPACE");
  assert.match(JSON.stringify((await read(join(memory, "literal%20name.md"))).content), /LITERAL-PERCENT/);
  writeFileSync(join(project, "outside.md"), "OUTSIDE-ARCHIVE");
  await assert.rejects(read(join(memory, "%2e%2e%2f%2e%2e%2foutside.md")));
  symlinkSync(join(project, "outside.md"), join(memory, "外部.md"));
  await assert.rejects(read(join(memory, encodeURIComponent("外部.md"))));
  await assert.rejects(read(join(project, encodeURIComponent(name), "index.md")));
  await assert.rejects(read(join(memory, "%E0%A4%A.md")));
});

for (const kind of ["ssh", "wsl"] as const) {
  test(`${kind} Pixie memory reads use their project host without a local fallback`, async (t) => {
    const local = realpathSync(mkdtempSync(join(home, "memory-host-")));
    const controller = new MainController(local, platform, new HostContext(platform));
    t.after(() => controller.closeAll());
    const path = join(local, "index.md");
    writeFileSync(path, "LOCAL-DECOY");
    const project = {
      name: "remote",
      path: local,
      remote: kind === "ssh" ? { kind, host: "archive" } : { kind, distro: "Ubuntu" },
    };
    controller["setViewedProject"](project);
    let connected = true;
    let release: (() => void) | undefined;
    const calls: PixieReadInput[] = [];
    const expected: PixieReadResult = { content: [{ type: "text", text: "REMOTE-ARCHIVE" }], details: undefined };
    const client = {
      get connected() {
        return connected;
      },
      dispose: async () => {},
      abandon: async () => {},
      request: async (route: string, input: PixieReadInput) => {
        assert.equal(route, "memory.read");
        if (!connected) throw new Error("Remote host disconnected");
        calls.push(input);
        if (release)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return expected;
      },
    };
    controller.pool["remotePool"].set(projectId(project), {
      project,
      client,
      settings: controller.settings.bundle(),
      stopEvents: () => {},
      stopDisconnect: () => {},
      lastActivity: 0,
    } as never);
    selectPixieProject(controller);
    const runtime = controller.pixie;
    runtime.turnProject = runtime["project"];
    const read = runtime["rpc"]["platform"].readFile!;
    const input = { path, offset: 2, limit: 1 };
    assert.deepEqual(await read(input), expected);
    assert.deepEqual(calls, [input]);
    connected = false;
    await assert.rejects(read(input), /disconnected|not connected/i);
    connected = true;
    release = () => {};
    const pending = read(input);
    const rejected = assert.rejects(pending, /Project changed|another project/);
    await new Promise((resolve) => setImmediate(resolve));
    controller.configure(local);
    release!();
    await rejected;
  });
}

test("project-only opening and session preparation refuse a session of another project", async (t) => {
  const project = realpathSync(mkdtempSync(join(home, "memory-scope-")));
  const controller = new MainController(project, platform, new HostContext(platform));
  t.after(() => controller.closeAll());
  const other = join(controller.files.dir!, "other.jsonl");
  writeFileSync(other, JSON.stringify({ type: "session", cwd: home }) + "\nforeign receipt\n");
  await assert.rejects(controller.invoke("session.open", { path: other, projectOnly: true }), /selected project/);
  await assert.rejects(controller.invoke("session.prepare", { path: other }), /selected project/);
});

test("Pixie resolves Canvas session IDs within the selected project regardless of filename", async (t) => {
  const project = realpathSync(mkdtempSync(join(home, "memory-session-id-")));
  const controller = new MainController(project, platform, new HostContext(platform));
  t.after(() => controller.closeAll());
  selectPixieProject(controller);
  const prepare = controller.pixie["project"]?.prepareArchive;
  assert.ok(prepare);
  const target = join(controller.files.dir!, "renamed.jsonl");
  const id = "archived-conversation";
  const header = (cwd: string, sessionId = id) =>
    JSON.stringify({ type: "session", version: 3, id: sessionId, cwd, timestamp: new Date().toISOString() }) + "\n";
  writeFileSync(target, header(project));
  writeFileSync(join(controller.files.dir!, "foreign.jsonl"), header(home, "foreign-id"));
  const expected = { project: controller.project, session: realpathSync(target) };
  assert.deepEqual(await prepare({ sessionId: id }), expected);
  await assert.rejects(prepare({ sessionId: "foreign-id" }), /not found in this project/);
  writeFileSync(join(controller.files.dir!, "copied.jsonl"), header(project));
  await assert.rejects(prepare({ sessionId: id }), /ambiguous/);
  assert.deepEqual(await prepare({ sessionPath: target }), expected);
});

test("headless Pixie keeps the chosen session across turns and resets it on a project switch", async (t) => {
  const first = realpathSync(mkdtempSync(join(home, "headless-a-")));
  const second = realpathSync(mkdtempSync(join(home, "headless-b-")));
  const controller = new MainController(first, platform, new HostContext(platform));
  t.after(() => controller.closeAll());
  const recent = join(first, "recent.jsonl"),
    older = join(first, "older.jsonl");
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
  const initial = (await firstTurn({ action: "inspect" })) as { context: string };
  const selected = (await firstTurn({ action: "openSession", sessionPath: older, context: initial.context })) as {
    context: string;
  };
  const inspect = async (host: MainController, conversation: SessionSnapshot) =>
    headlessCanvasFor(conversation, host)({ action: "inspect" }) as Promise<{
      context: string;
      session: { path: string };
    }>;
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

test("remote session preparation uses the host even when the same absolute path exists locally", async (t) => {
  const project = realpathSync(mkdtempSync(join(home, "memory-remote-")));
  const controller = new MainController(project, platform, new HostContext(platform));
  t.after(() => controller.closeAll());
  const path = join(project, "index.md");
  writeFileSync(path, "local");
  controller["setViewedProject"]({ name: "work", path: project, remote: { kind: "ssh", host: "example" } });
  await assert.rejects(controller.invoke("session.prepare", { path }), /unavailable/);
  t.mock.getter(controller, "remoteClient", () => ({}) as NonNullable<typeof controller.remoteClient>);
  // The pooled workspace in view, with a host that answers the forwarded route itself.
  const remote = {
    project: controller.project!,
    settings: controller.settings.bundle(),
    client: {
      request: async (route: string, input: unknown) => {
        if (route === "session.list") return [{ id: "remote-session", path }];
        assert.equal(route, "session.prepare");
        assert.ok(typeof input === "object" && input && "path" in input);
        assert.equal((input as { path: string }).path, path);
        return { path };
      },
    },
  };
  t.mock.method(controller.pool, "active", () => remote as never);
  t.mock.method(controller.pool, "slot", () => remote as never);
  assert.deepEqual(await controller.invoke("session.prepare", { path }), { path });
  selectPixieProject(controller);
  const prepare = controller.pixie["project"]?.prepareArchive;
  assert.ok(prepare);
  assert.deepEqual(await prepare({ sessionId: "remote-session" }), { project: controller.project, session: path });
});
