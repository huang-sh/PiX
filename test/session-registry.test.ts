import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { pixieWorkspace } from "../src/core/paths.js";
import { PixieTasks } from "../src/core/pixie/pixie-tasks.js";
import { MainController } from "../src/core/controller.js";
import type { Platform } from "../src/core/platform.js";
import { HostContext } from "../src/core/host-context.js";
import { projectId, type DesktopEvent, type ProjectInfo, type SessionSnapshot } from "../src/shared/types.js";
import { SessionStore, SessionRegistry } from "../src/core/session/session-registry.js";
import { fallback } from "../src/core/routes/session-routes.js";
import { GraphFiles, type BranchRecord } from "../src/core/graph/graph-files.js";
import { encodeSession, type SessionData } from "../src/core/session/session-codec.js";

// Sessions are remembered into PIX_HOME's settings.json, so without an
// isolated home these tests would enroll their temp workspaces in the
// developer's real session panel.
const home = realpathSync(mkdtempSync(join(tmpdir(), "pix-registry-home-")));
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

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for controller state");
}

// The controller canonicalizes session paths through realpath (junctioned
// projects must collapse to one entry), and on macOS tmpdir() sits behind the
// /var -> /private/var symlink — so fixtures must be canonical from birth or
// every path the tests assert against would diverge from the registry's.
const workspace = () => realpathSync(mkdtempSync(join(tmpdir(), "pix-registry-ws-")));

test("opening an owned graph read-only retains sibling and nested branches without changing the owner's files", async () => {
  const ws = workspace();
  const controller = new MainController(ws, platform, new HostContext(platform));
  const owner = new GraphFiles(join(controller.files.dir!, "owned.jsonl"));
  const header = { type: "session", version: 3, id: "owned", cwd: ws, timestamp: "2026-01-01" };
  const entry = (id: string, parentId: string | null, role = "user") => ({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01",
    message: { role, content: id, timestamp: 1 },
  });
  const baseline = [entry("root", null), entry("answer", "root", "assistant")];
  const record = (id: string): BranchRecord => ({
    id,
    parentId: "main",
    forkEntryId: "answer",
    inherited: { root: "root", answer: "answer" },
    baseline,
    header: { ...header, id },
    request: { text: id },
    requestId: id,
    runId: id,
    status: "running",
  });
  try {
    writeFileSync(owner.main, encodeSession({ header, entries: [...baseline, entry("main", "answer")] }));
    assert.equal(
      fallback(owner.main, controller.files).projection.nodes.length,
      2,
      "plain sessions still load without a sidecar",
    );
    assert.equal(existsSync(owner.dir), false, "read-only viewing creates no sidecar");
    owner.acquire();
    owner.saveLeaf("answer");
    const a = record("A"),
      c = record("C");
    const aData: SessionData = {
      header: a.header,
      entries: [...baseline, entry("a", "answer"), entry("aa", "a", "assistant")],
    };
    owner.create(a, aData);
    const b = {
      ...record("B"),
      parentId: "A",
      forkEntryId: "A:aa",
      baseline: aData.entries,
      inherited: { root: "root", answer: "answer", a: "A:a", aa: "A:aa" },
    };
    owner.create(b, { header: b.header, entries: [...aData.entries, entry("b", "aa")] });
    owner.create(c, { header: c.header, entries: [...baseline, entry("c", "answer")] });
    owner.save({ ...record("prepared"), status: "prepared" });
    // The viewer must tolerate an in-flight append and backup metadata without
    // running the owner's disk recovery or interrupted-deletion cleanup.
    writeFileSync(owner.path("B"), readFileSync(owner.path("B"), "utf8") + '{"type":"message"');
    owner.save(c);
    writeFileSync(`${owner.path("C")}.origin.json`, "{in-flight metadata");
    writeFileSync(join(owner.dir, "delete-pending.json"), '{"writes":{},"removes":[]}');
    const contents = () =>
      new Map(
        [
          owner.main,
          ...readdirSync(owner.dir)
            .sort()
            .map((name) => join(owner.dir, name)),
        ].map((path) => [path, readFileSync(path, "utf8")]),
      );
    const before = contents();
    const notices: string[] = [];
    controller.onEvent((event) => {
      if (event.type === "notice") notices.push((event.payload as { message: string }).message);
    });

    const viewer = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { MainController } from ${JSON.stringify(new URL("../src/core/controller.js", import.meta.url).href)};
      import { HostContext } from ${JSON.stringify(new URL("../src/core/host-context.js", import.meta.url).href)};
      const controller = new MainController(process.argv[1], {}, new HostContext({}));
      try {
        const current = await controller.invoke("session.open", { path: process.argv[2] });
        console.log(JSON.stringify({ available: current.runtime.available, ids: current.projection.nodes.map(node => node.id).sort() }));
      } finally { await controller.closeAll(); }
    `,
        ws,
        owner.main,
      ],
      { encoding: "utf8", timeout: 15_000, windowsHide: true },
    );
    assert.equal(viewer.status, 0, viewer.stderr || String(viewer.error));
    assert.deepEqual(
      JSON.parse(viewer.stdout),
      { available: false, ids: ["turn:root", "turn:main", "turn:A:a", "turn:B:b", "turn:C:c"].sort() },
      "a separate process gets the full read-only tree",
    );

    const current = (await controller.invoke("session.open", { path: owner.main })) as SessionSnapshot;
    assert.equal(current.runtime.available, false);
    assert.equal(controller.registry.entry(owner.main)?.runtime, undefined);
    assert.deepEqual(
      current.projection.nodes.map((node) => node.id).sort(),
      ["turn:root", "turn:main", "turn:A:a", "turn:B:b", "turn:C:c"].sort(),
    );
    assert.equal(current.projection.activeNodeId, "turn:root", "the saved main cursor is retained");
    assert.equal(current.projection.nodes.find((node) => node.id === "turn:root")?.leafEntryId, "answer");
    assert.equal(current.projection.nodes.find((node) => node.id === "turn:B:b")?.parentId, "turn:A:a");
    assert.ok(current.projection.edges.some((edge) => edge.source === "turn:A:a" && edge.target === "turn:B:b"));
    assert.ok(
      !notices.some((message) => message.includes("source unavailable: B")),
      "an in-flight partial append is not reported as corruption",
    );
    assert.deepEqual(
      contents(),
      before,
      "read-only viewing cannot rewrite ownership, origins, transcripts or recovery files",
    );

    writeFileSync(owner.path("A"), encodeSession({ ...aData, entries: [...aData.entries, entry("new", "aa")] }));
    const updated = (await controller.invoke("session.open", { path: owner.main })) as SessionSnapshot;
    assert.ok(
      updated.projection.nodes.some((node) => node.id === "turn:A:new"),
      "reopening reads the owner's latest persisted turns",
    );

    // A syntactically valid source can still violate its inherited baseline.
    // Dropping that branch must be visible to the viewer, not just the log.
    writeFileSync(
      owner.path("A"),
      encodeSession({
        ...aData,
        entries: [
          entry("root", null),
          { ...baseline[1]!, message: { role: "assistant", content: "changed baseline", timestamp: 1 } },
          ...aData.entries.slice(baseline.length),
        ],
      }),
    );
    notices.length = 0;
    const damaged = contents();
    const partial = (await controller.invoke("session.open", { path: owner.main })) as SessionSnapshot;
    assert.ok(!partial.projection.nodes.some((node) => node.id === "turn:A:a"));
    assert.ok(
      partial.projection.nodes.some((node) => node.id === "turn:C:c"),
      "a healthy sibling remains readable",
    );
    assert.ok(
      notices.some((message) => message.includes("Branch baseline changed: A")),
      "the viewer is told why a branch is missing",
    );
    assert.deepEqual(contents(), damaged, "reporting corruption never repairs the owner's sources");

    const invalidTail = encodeSession(aData) + JSON.stringify(entry("orphan", "missing-parent")) + "\n";
    writeFileSync(owner.path("A"), invalidTail);
    notices.length = 0;
    const prefix = (await controller.invoke("session.open", { path: owner.main })) as SessionSnapshot;
    assert.ok(
      prefix.projection.nodes.some((node) => node.id === "turn:A:a"),
      "the valid prefix stays readable",
    );
    assert.ok(
      notices.some((message) => message.includes("Missing or cyclic parent of orphan")),
      "a complete but invalid final record is reported",
    );
    assert.equal(readFileSync(owner.path("A"), "utf8"), invalidTail);

    const corruptMiddle = encodeSession(aData).replace(JSON.stringify(aData.entries[2]), "{broken");
    writeFileSync(owner.path("A"), corruptMiddle);
    notices.length = 0;
    const checkpoint = (await controller.invoke("session.open", { path: owner.main })) as SessionSnapshot;
    assert.ok(
      checkpoint.projection.nodes.some((node) => node.id === "turn:A:a"),
      "the last checkpoint remains readable",
    );
    assert.ok(
      notices.some((message) => message.includes("Read branch checkpoint; source unavailable: A")),
      "checkpoint fallback is reported",
    );
    assert.equal(readFileSync(owner.path("A"), "utf8"), corruptMiddle);
  } finally {
    await controller.closeAll();
    owner.release();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("an invalid branch sidecar does not prevent read-only access to the main transcript", async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  const path = join(controller.files.dir!, "invalid-sidecar.jsonl");
  const graph = new GraphFiles(path);
  const source = encodeSession({
    header: { type: "session", version: 3, id: "invalid-sidecar", cwd: ws, timestamp: "2026-01-01" },
    entries: [
      {
        type: "message",
        id: "root",
        parentId: null,
        timestamp: "2026-01-01",
        message: { role: "user", content: "saved prompt" },
      },
    ],
  });
  try {
    writeFileSync(path, source);
    writeFileSync(graph.dir, "unexpected file");
    const current = (await controller.invoke("session.open", { path })) as SessionSnapshot;
    assert.equal(current.runtime.available, false);
    assert.deepEqual(
      current.projection.nodes.map((node) => node.id),
      ["turn:root"],
    );
    assert.equal(readFileSync(path, "utf8"), source);
    assert.equal(readFileSync(graph.dir, "utf8"), "unexpected file");

    let rejectOpen!: (error: Error) => void;
    host.createSessionRuntime = () =>
      ({
        open: () =>
          new Promise<void>((_, reject) => {
            rejectOpen = reject;
          }),
        state: () => ({}),
        close: async () => {},
      }) as never;
    const notices: unknown[] = [];
    controller.onEvent((event) => {
      if (event.type === "notice") notices.push(event.payload);
    });
    const opening = controller.invoke("session.open", { path });
    controller.configure(null);
    rejectOpen(new Error("Session graph is already open"));
    await opening;
    assert.equal(controller.current, undefined);
    assert.deepEqual(notices, [], "a late fallback cannot warn in a different project view");
  } finally {
    await controller.closeAll();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("late local opens keep the latest selection, including a project switch", async () => {
  const ws = workspace(),
    other = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  const project = controller.project!;
  const paths = ["A", "B", "C"].map((name) => join(controller.files.dir!, name + ".jsonl"));
  for (const path of paths) writeFileSync(path, "");
  const release = new Map<string, () => void>();
  host.createSessionRuntime = (entry) =>
    ({
      open: () => new Promise<void>((resolve) => release.set(entry.path, resolve)),
      snapshot: () => ({ session: { path: entry.path }, entries: [], projection: { nodes: [] } }),
      state: () => ({}),
      close: async () => {},
    }) as never;
  try {
    const a = controller.invoke("session.open", { path: paths[0] });
    const b = controller.invoke("session.open", { path: paths[1] });
    release.get(paths[1]!)!();
    await b;
    release.get(paths[0]!)!();
    await a;
    assert.equal(controller.current?.session.path, paths[1]);
    assert.equal(controller.registry.activeOf(projectId(project))?.path, paths[1]);
    assert.equal(controller.registry.isActive(controller.registry.entry(paths[0]!)!), false);

    const c = controller.invoke("session.open", { path: paths[2] });
    controller.configure(other);
    release.get(paths[2]!)!();
    await c;
    assert.equal(controller.project?.path, other);
    assert.equal(controller.current, undefined);
    assert.equal(controller.registry.isActive(controller.registry.entry(paths[2]!)!), false);
    controller.configure(ws);
    assert.equal(
      (controller.current as SessionSnapshot | undefined)?.session.path,
      paths[1],
      "late C must not replace the project's remembered choice",
    );
  } finally {
    await controller.closeAll();
    rmSync(ws, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("late read-only opens and new-session creation cannot undo a later selection", async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  let fail!: (error: Error) => void, create!: (path: string) => void;
  const snapshot = (path: string) =>
    ({ session: { path }, entries: [], projection: { nodes: [] } }) as unknown as SessionSnapshot;
  host.createSessionRuntime = (entry) =>
    ({
      open: () =>
        entry.path === "failed"
          ? new Promise<void>((_, reject) => {
              fail = reject;
            })
          : Promise.resolve(),
      snapshot: () => snapshot(entry.path),
      state: () => ({}),
      close: async () => {},
    }) as never;
  try {
    const readonly = controller.registry.open(controller.project!, null, "failed", () => snapshot("failed"));
    const creating = controller.registry.create(
      controller.project!,
      null,
      () =>
        new Promise((resolve) => {
          create = resolve;
        }),
    );
    await controller.registry.open(controller.project!, null, "latest");
    fail(new Error("read-only"));
    await readonly;
    create("created");
    await creating;
    assert.equal(controller.registry.activeOf(projectId(controller.project!))?.path, "latest");
    assert.equal(controller.registry.isActive(controller.registry.entry("created")!), false);
  } finally {
    await controller.closeAll();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a background session's notices never reach the view", async () => {
  const ws = workspace(),
    other = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  const path = join(controller.files.dir!, "A.jsonl");
  writeFileSync(path, "");
  host.createSessionRuntime = (entry) =>
    ({
      open: () => Promise.resolve(),
      snapshot: () => ({ session: { path: entry.path }, entries: [], projection: { nodes: [] } }),
      state: () => ({}),
      close: async () => {},
    }) as never;
  const emit = (event: unknown) =>
    (controller.registry.entry(path)!.runtime as { emit: (e: unknown) => void }).emit(event);
  const notices: unknown[] = [];
  controller.onEvent((event) => {
    if ((event as { type: string }).type === "notice") notices.push(event);
  });
  try {
    await controller.invoke("session.open", { path });
    controller.configure(other);
    emit({ type: "notice", payload: { level: "error", message: "background failure" } });
    assert.deepEqual(notices, [], "a parked session must not toast into another view");

    controller.configure(ws);
    emit({ type: "notice", payload: { level: "error", message: "active failure" } });
    assert.equal(notices.length, 1, "the session in view still toasts");
  } finally {
    await controller.closeAll();
    rmSync(ws, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

function injectFaux(host: HostContext, faux: ReturnType<typeof fauxProvider>) {
  const original = host.createSessionRuntime.bind(host);
  host.createSessionRuntime = (entry) => {
    const runtime = original(entry);
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi: unknown) => async (args: unknown) => {
      const created = await factory(pi as never)(args as never);
      created.services.modelRuntime.registerNativeProvider(faux.provider);
      return created;
    };
    return runtime;
  };
}

function registeredCanvasTools(t: TestContext) {
  const ws = workspace();
  // Restoring the originating chat checks provider availability before the SDK's async refresh finishes.
  const agentDir = join(ws, ".agent");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "offline-test-only" } }));
  const extension = join(ws, "canvas-provider.mjs");
  writeFileSync(
    extension,
    `
    import {fauxProvider,fauxAssistantMessage,fauxToolCall} from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi=>{
      const faux=fauxProvider({models:[{id:"router",contextWindow:128000}]});
      pi.registerProvider(faux.provider);
      faux.setResponses(Array.from({length:120},()=>ctx=>{
        const last=ctx.messages.findLast(m=>m.role==="user"||m.role==="toolResult");
        if(last.role!=="user" && last.toolName!=="canvas_skill")return fauxAssistantMessage("Done");
        const user=ctx.messages.findLast(m=>m.role==="user");
        const text=typeof user.content==="string"?user.content:user.content[0].text;
        if(!text.startsWith("{"))return fauxAssistantMessage("Acknowledged");
        const {name,args}=JSON.parse(text);
        if(name==="canvas_edit_queued" && last.role==="user")
          return fauxAssistantMessage([fauxToolCall("canvas_skill",{name:"canvas-queue"})],{stopReason:"toolUse"});
        return fauxAssistantMessage([fauxToolCall(name,args)],{stopReason:"toolUse"});
      }));
    }
  `,
  );
  const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000 }] });
  const start = () => {
    const host = new HostContext(platform);
    injectFaux(host, faux);
    const controller = new MainController(ws, platform, host);
    const runtime = controller.pixie;
    runtime["startMonitoring"] = () => {};
    runtime["startAgent"] = async (sessionPath?: string, rpc = runtime["rpc"]) => {
      await rpc.start(
        pixieWorkspace(),
        { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
        { extensions: [extension], sessionPath, noSkills: true, noPromptTemplates: true },
      );
    };
    return controller;
  };
  let controller = start();
  t.after(async () => {
    await controller.closeAll();
    rmSync(ws, { recursive: true, force: true });
  });
  const tool = async (name: string, args: object = {}, failure?: RegExp) => {
    const chat = (await controller.invoke("pixie.send", {
      text: JSON.stringify({ name, args }),
      canvas: "headless",
      provider: "faux",
      modelId: "router",
    })) as SessionSnapshot;
    const result = chat.projection.messages.filter((m) => m.role === "tool").at(-1);
    assert.equal(result?.toolName, name, JSON.stringify(chat.projection.messages.slice(-2)));
    if (failure) {
      assert.ok(result!.isError, result!.text);
      assert.match(result!.text, failure);
      return;
    }
    assert.ok(!result!.isError, result!.text);
    return JSON.parse(result!.text);
  };
  return {
    ws,
    tool,
    faux,
    journal: join(pixieWorkspace(), "delegations.json"),
    get controller() {
      return controller;
    },
    async restart(path: string) {
      controller = start();
      await controller.invoke("pixie.switchSession", { path });
      return controller;
    },
  };
}
function holdCanvasWorker(faux: ReturnType<typeof fauxProvider>) {
  faux.setResponses([
    async (_ctx, options) => {
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve();
        else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return fauxAssistantMessage("", { stopReason: "aborted" });
    },
  ]);
}

for (const requestId of ["other-qa", "pixie-qa"]) {
  test(`registered Canvas tools control an ordinary promptAt named ${requestId}`, { timeout: 45000 }, async (t) => {
    const { controller, tool, faux } = registeredCanvasTools(t);
    const { canvasId, session } = await tool("canvas_new_session", { sessionName: "Ordinary" });
    holdCanvasWorker(faux);
    await controller.invoke(
      "agent.control",
      {
        action: "promptAt",
        requestId,
        requestOrigin: "delegation",
        nodeId: null,
        text: "Hold",
        provider: "faux",
        modelId: "faux-1",
      },
      session.path,
    );
    const runtime = controller.registry.entry(session.path)!.runtime!;
    const run = () => runtime.snapshot().graph!.runs.find((r) => r.requestId === requestId)!;
    await until(() => !!run()?.nodeId);
    const target = { canvasId, nodeId: run().nodeId! };
    assert.equal(run().requestOrigin, "direct");
    assert.equal((await tool("canvas_tasks")).total, 0);
    await tool("canvas_follow_up", { ...target, text: "ordinary input" });
    const view = await tool("canvas_inspect", { canvasId, include: ["queue"] });
    assert.equal(view.runs[0].queuedMessages[0].text, "ordinary input");
    const queueId = view.runs[0].queuedMessages[0].id;
    assert.equal(queueId, run().runtime?.queuedMessages?.[0]?.id);
    await tool("canvas_edit_queued", { ...target, queueId, text: "edited input" });
    assert.equal(run().runtime?.queuedMessages?.[0]?.text, "edited input");
    await tool("canvas_stop", target);
    await until(() => !runtime.busy);
    assert.equal((await tool("canvas_tasks")).total, 0);
  });
}

for (const loss of ["missing journal", "deleted conversation"]) {
  test(`registered Canvas tools keep a live delegation private after a ${loss}`, { timeout: 60000 }, async (t) => {
    const { controller, tool, faux, journal } = registeredCanvasTools(t);
    const { canvasId, session } = await tool("canvas_new_session", { sessionName: "Private" });
    const work = { canvasId, provider: "faux", modelId: "faux-1", acceptance: "Report" };
    const branch = loss === "deleted conversation";
    const runtime = controller.registry.entry(session.path)!.runtime!;
    let parent = null;
    if (branch) {
      faux.setResponses([fauxAssistantMessage("Ready")]);
      parent = (await tool("canvas_delegate", { ...work, nodeId: null, text: "Root" })).nodeId;
      await until(() => !runtime.busy);
      await controller.pixie.tasks.reconcile();
    }
    holdCanvasWorker(faux);
    const { nodeId } = await tool("canvas_delegate", { ...work, nodeId: parent, branch, text: "Hold" });
    const target = { canvasId, nodeId };
    const tasks = controller.pixie.tasks;
    const task = tasks.findNode(target)!;
    const run = () => runtime.snapshot().graph!.runs.find((r) => r.requestId === task.requestId)!;
    assert.equal(run().branchId !== "main", branch);
    await tool("canvas_follow_up", { ...target, text: "owner only" });
    const inspect = () => tool("canvas_inspect", { canvasId, include: ["queue"] });
    const message = run().runtime!.queuedMessages![0]!;
    assert.ok(JSON.stringify(await inspect()).includes(message.id));
    await controller.invoke("pixie.newSession");
    await tool("canvas_open_session", { canvasId });
    const denied = async () => {
      const view = JSON.stringify(await inspect());
      assert.ok(!view.includes(message.id) && !view.includes(message.text), view);
      await tool("canvas_edit_queued", { ...target, queueId: message.id, text: "foreign" }, /conversation|accessible/);
      await tool("canvas_follow_up", { ...target, text: "foreign" }, /conversation|delegated/);
      await tool("canvas_stop", target, /conversation|delegated/);
      assert.equal(run().status, "running");
      assert.deepEqual(run().runtime?.queuedMessages, [message]);
    };
    await denied();
    if (branch) {
      await controller.pixie.deleteSession(task.source.sessionFile!);
      assert.ok(!existsSync(task.source.sessionFile!));
    } else {
      rmSync(journal);
      const empty = new PixieTasks(journal);
      for (const host of tasks["hosts"]) empty.addHost(host);
      controller.pixie["taskJournal"] = empty;
    }
    assert.equal(controller.pixie.tasks.findNode(target), undefined);
    await controller.invoke(
      "agent.control",
      {
        action: "promptAt",
        requestId: task.requestId,
        nodeId: parent,
        text: "ordinary retry",
      },
      session.path,
    );
    assert.equal(run().runId, task.runId);
    assert.equal(run().requestOrigin, "delegation");
    assert.equal(new GraphFiles(session.path).requestStatus(task.requestId)?.requestOrigin, "delegation");
    await denied();
    t.diagnostic(JSON.stringify({ loss, ...target, branch: run().branchId, run: run().runId, queued: message.text }));
    await runtime.control({ action: "branchAbort", branchId: run().branchId, runId: run().runId });
  });
}

function saveLegacyReceipt(file: string, requestId: string, nodeId: string) {
  const entries = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const entry = entries.find(
    (row) =>
      row.message?.toolName === "canvas_delegate" &&
      !row.message.isError &&
      JSON.parse(row.message.content[0].text).nodeId === nodeId,
  );
  assert.ok(entry);
  const receipt = JSON.parse(entry.message.content[0].text);
  entry.message.content[0].text = JSON.stringify({
    canvasId: receipt.canvasId,
    task: { id: requestId, taskId: requestId, canvasId: receipt.canvasId },
  });
  writeFileSync(file, entries.map((row) => JSON.stringify(row)).join("\n") + "\n");
}
test(
  "registered Canvas tools never deliver a node-less failure, but deliver an interrupted node once across a project switch",
  { timeout: 45000 },
  async (t) => {
    const { controller, tool, faux, ws } = registeredCanvasTools(t);
    const canvas = await tool("canvas_new_session", { sessionName: "Startup" });
    const tasks = controller.pixie.tasks;
    const request = {
      canvasId: canvas.canvasId,
      nodeId: null,
      provider: "faux",
      text: "Startup failure",
      acceptance: "Report",
    };
    await tool("canvas_delegate", { ...request, modelId: "does-not-exist" }, /Model not found/);
    const failed = tasks.list().at(-1)!;
    const source = failed.source.sessionFile!;
    const returns = () =>
      readFileSync(source, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => ["pixie.task-result", "pixie.task-notice"].includes(row.customType));
    // Drive full monitor passes so delivery cannot race the project switch.
    const poll = () => controller.pixie["checkTasks"]();
    await poll();
    await poll();
    const list = await tool("canvas_tasks");
    assert.equal(list.total, 1);
    assert.match(list.tasks[0].error, /Model not found/);
    assert.equal(list.tasks[0].nodeId, undefined);
    assert.equal(controller.registry.entry(canvas.session.path)!.runtime!.snapshot().projection.nodes.length, 0);
    assert.equal(returns().length, 0, "a failed admission is not a completion");
    assert.equal(list.tasks[0].notification, undefined);
    assert.equal(tasks.get(failed.requestId).notification, undefined);
    holdCanvasWorker(faux);
    const { canvasId, nodeId } = await tool("canvas_delegate", {
      ...request,
      text: "Interrupt this node",
      modelId: "faux-1",
    });
    assert.match(nodeId, /^turn:/);
    await tool("canvas_stop", { canvasId, nodeId });
    const otherPath = join(ws, "second");
    mkdirSync(otherPath);
    controller.configure(otherPath);
    const other = ((await controller.invoke("pixie.ensure")) as SessionSnapshot).session;
    assert.notEqual(other.id, failed.source.sessionId);
    await poll();
    const interrupted = tasks.findNode({ canvasId, nodeId })!;
    assert.equal(interrupted.notification, "delivered", interrupted.lastFailure);
    await poll();
    assert.equal(((await controller.invoke("pixie.ensure")) as SessionSnapshot).session.id, other.id);
    assert.equal(returns().length, 1);
    const [report] = JSON.parse(returns()[0].content.split("\n").at(-1));
    assert.equal(report.task.state, "interrupted");
    assert.equal(report.task.nodeId, nodeId);
    assert.equal(report.task.canvasId, canvasId);
    assert.ok(!existsSync(other.path) || !readFileSync(other.path, "utf8").includes("pixie.task-result"));
    t.diagnostic(
      JSON.stringify({
        failed: list.tasks[0],
        callback: report.task,
        otherId: other.id,
      }),
    );
  },
);

for (const scenario of [
  "before first recovery",
  "after recovery and restart",
  "after a no-op update alone",
  "after a rejected stop then read",
  "with a persisted ID",
  "without a delegation receipt",
] as const) {
  test(`registered Canvas tools reject a replacement ${scenario}`, { timeout: 90000 }, async (t) => {
    const fixture = registeredCanvasTools(t);
    const { tool, faux, journal } = fixture;
    const B = await tool("canvas_new_session", { sessionName: "B" });
    const A = await tool("canvas_new_session", { sessionName: "A" });
    const work = { text: "Original work", acceptance: "Report", provider: "faux", modelId: "faux-1" };
    faux.setResponses([fauxAssistantMessage("Original answer")]);
    const {
      task: { nodeId },
    } = await tool("canvas_delegate", { ...work, canvasId: B.canvasId, nodeId: null });
    const runtime = fixture.controller.registry.entry(B.session.path)!.runtime!;
    await until(() => !runtime.busy);
    await fixture.controller.pixie.tasks.reconcile();
    const root = fixture.controller.pixie.tasks.findNode({ canvasId: B.canvasId, nodeId })!;
    const requestId = root.requestId;
    assert.equal(root.state, "settled");
    const copy = (await fixture.controller.invoke(
      "agent.control",
      {
        action: "exportBranchSession",
        nodeId: root.nodeId!,
        graphId: runtime.snapshot().graph!.id,
        direction: "descendants",
      },
      B.session.path,
    )) as { path: string; canvasId: string };
    assert.notEqual(copy.canvasId, B.canvasId);
    assert.ok(readFileSync(copy.path, "utf8").includes(root.nodeId!.slice("turn:".length)));
    await fixture.controller.closeAll();
    const source = root.source.sessionFile!;
    const old = JSON.parse(readFileSync(journal, "utf8"));
    old.tasks = old.tasks.filter((row: { requestId: string }) => row.requestId === requestId);
    saveLegacyReceipt(source, requestId, nodeId);
    if (scenario !== "with a persisted ID") delete old.tasks[0].target.canvasId;
    if (scenario === "without a delegation receipt") {
      const lines = readFileSync(source, "utf8").trim().split("\n");
      writeFileSync(
        source,
        lines.filter((line) => JSON.parse(line).message?.toolName !== "canvas_delegate").join("\n") + "\n",
      );
    }
    writeFileSync(journal, JSON.stringify(old));
    const binding = () => JSON.parse(readFileSync(journal, "utf8")).tasks[0].target.canvasId;
    const recover = scenario.startsWith("after ");
    if (recover) {
      await fixture.restart(source);
      const address = { canvasId: B.canvasId, nodeId };
      const current = () => fixture.controller.pixie.tasks.get(requestId);
      const before = [journal, A.session.path, B.session.path].map((path) => readFileSync(path, "utf8"));
      if (scenario === "after a no-op update alone") {
        const updated = await tool("canvas_update_task", { ...address, purpose: root.purpose });
        assert.equal(updated.revision, root.revision);
        assert.equal(updated.canvasId, B.canvasId);
      } else {
        if (scenario === "after a rejected stop then read") {
          const initial = current();
          await tool("canvas_stop", address, /ended/);
          assert.deepEqual(
            [journal, A.session.path, B.session.path].map((path) => readFileSync(path, "utf8")),
            before,
          );
          assert.deepEqual(current(), initial, "rejected stop must not publish a binding");
        } else {
          const [listed] = (await tool("canvas_tasks")).tasks;
          assert.equal(listed.canvasId, B.canvasId);
        }
        assert.equal((await tool("canvas_read", address)).task.canvasId, B.canvasId);
        assert.equal(binding(), B.canvasId, "read must persist the binding before returning");
        assert.equal((await tool("canvas_tasks", address)).canvasId, B.canvasId);
      }
      assert.equal(current().target.canvasId, B.canvasId);
      assert.equal(binding(), B.canvasId, "successful recovery must persist before close or polling");
      const migrated = JSON.parse(readFileSync(journal, "utf8"));
      delete migrated.tasks[0].target.canvasId;
      assert.deepEqual(migrated, old);
      await fixture.controller.closeAll();
      assert.equal(binding(), B.canvasId, "verified legacy binding must survive restart");
    }
    const moved = B.session.path + (recover ? ".moved.jsonl" : ".backup");
    renameSync(B.session.path, moved);
    renameSync(copy.path, B.session.path);
    await fixture.restart(source);
    const state = () => [journal, A.session.path, B.session.path, moved].map((path) => readFileSync(path, "utf8"));
    const before = state();
    const [row] = (await tool("canvas_tasks")).tasks;
    assert.notEqual(row.canvasId, copy.canvasId, "an export is not the originating canvas");
    if (scenario === "before first recovery" || scenario === "without a delegation receipt") {
      assert.equal(row.canvasId, undefined);
      assert.match(row.error, /unavailable|unverified|cannot locate/i);
      assert.equal(row.target, undefined);
      assert.equal(fixture.controller.pixie.tasks.destination(requestId, root.source.sessionId), undefined);
    } else assert.equal(row.canvasId, B.canvasId);
    for (const [action, extra] of Object.entries({
      tasks: {},
      read: {},
      update_task: { purpose: "wrong" },
      steer: { text: "wrong" },
      follow_up: { text: "wrong" },
      stop: {},
      delegate: { ...work, text: "wrong" },
    })) {
      await tool("canvas_" + action, { canvasId: copy.canvasId, nodeId, ...extra }, /canvas|unverified|unavailable/i);
      assert.deepEqual(state(), before, action);
    }
    await tool("canvas_read", { canvasId: B.canvasId, nodeId }, /canvas|unverified|unavailable/i);
    const tasks = fixture.controller.pixie.tasks;
    assert.equal(
      await tasks.archivedCanvasId(root.target.project, root.source.sessionId, B.session.path, root.nodeId!),
      undefined,
    );
    const chatBefore = readFileSync(source, "utf8");
    await fixture.controller.pixie["checkTasks"]();
    assert.equal(readFileSync(source, "utf8"), chatBefore, "no review appended to the source conversation");
    assert.deepEqual(state(), before, "no callback or journal write on a replacement");
    assert.equal(fixture.controller.registry.entry(B.session.path), undefined);
    assert.equal((await tool("canvas_inspect")).canvasId, A.canvasId);
    t.diagnostic(
      JSON.stringify({
        scenario,
        B: B.canvasId,
        C: copy.canvasId,
        binding: binding() ?? null,
        journalAndCanvasesUnchanged: true,
      }),
    );
  });
}

test(
  "registered Canvas tools distinguish two live forks and replay the original receipt without another run",
  { timeout: 60000 },
  async (t) => {
    const { controller, tool, faux, journal } = registeredCanvasTools(t);
    const { canvasId, session } = await tool("canvas_new_session", { sessionName: "Parallel" });
    const work = { canvasId, provider: "faux", modelId: "faux-1", acceptance: "Return evidence" };
    faux.setResponses([fauxAssistantMessage("Root ready")]);
    const root = await tool("canvas_delegate", { ...work, nodeId: null, text: "Root" });
    const runtime = controller.registry.entry(session.path)!.runtime!;
    await until(() => !runtime.busy);
    await controller.pixie.tasks.reconcile();
    faux.setResponses(
      Array.from({ length: 2 }, () => async (_ctx, options) => {
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        return fauxAssistantMessage("", { stopReason: "aborted" });
      }),
    );
    const fork = async (text: string) => {
      const args = { ...work, branch: true, nodeId: root.nodeId, text };
      const result = await tool("canvas_delegate", args);
      assert.equal(result.task.state, "running");
      assert.equal(result.task.parentNodeId, root.nodeId);
      const address = { canvasId, nodeId: result.nodeId };
      assert.equal((await tool("canvas_read", address)).task.instruction, text);
      return address;
    };
    const left = await fork("Left"),
      right = await fork("Right");
    assert.equal(new Set([root.nodeId, left.nodeId, right.nodeId]).size, 3);
    const before = readFileSync(journal);
    const replay = await tool("canvas_delegate", { ...work, branch: true, nodeId: root.nodeId, text: "Left" });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.nodeId, left.nodeId);
    assert.deepEqual(readFileSync(journal), before);
    const runs = () => runtime.snapshot().graph!.runs.filter((r) => r.status === "running");
    assert.deepEqual(new Set(runs().map((r) => r.requestNodeId)), new Set([left.nodeId, right.nodeId]));
    await tool("canvas_stop", { canvasId, nodeId: root.nodeId }, /ended/);
    assert.deepEqual(readFileSync(journal), before);
    await tool("canvas_steer", { ...left, text: "Left only" });
    assert.equal(runs().find((r) => r.requestNodeId === left.nodeId)?.runtime?.queuedMessages?.[0]?.text, "Left only");
    assert.ok(!runs().find((r) => r.requestNodeId === right.nodeId)?.runtime?.queuedMessages?.length);
    await tool("canvas_stop", left);
    assert.deepEqual(
      runs().map((r) => r.requestNodeId),
      [right.nodeId],
    );
    await tool("canvas_stop", right);
    await until(() => !runtime.busy);
    assert.equal((await tool("canvas_tasks")).total, 3);
    t.diagnostic(JSON.stringify({ root: root.nodeId, left, right, replay: replay.nodeId, executions: 3 }));
  },
);

test(
  "registered Canvas tools keep A visible while B runs, resumes, forks and recovers from a path-only journal",
  { timeout: 90000 },
  async (t) => {
    const fixture = registeredCanvasTools(t);
    const { ws, tool, faux, journal } = fixture;
    let controller = fixture.controller;
    const B = await tool("canvas_new_session", { sessionName: "B" });
    const A = await tool("canvas_new_session", { sessionName: "A" });
    const canvasId = B.canvasId;
    assert.equal(canvasId, B.session.id);
    assert.notEqual(canvasId, A.canvasId);
    assert.equal((await tool("canvas_inspect")).canvasId, A.canvasId);
    let original = readFileSync(A.session.path, "utf8");
    const unchanged = () => {
      assert.equal(controller.current?.session.id, A.canvasId);
      assert.equal(readFileSync(A.session.path, "utf8"), original);
    };
    const work = { text: "Test root", acceptance: "Report", provider: "faux", modelId: "faux-1" };
    async function dispatch(args: object) {
      faux.setResponses([fauxAssistantMessage("Verified")]);
      const receipt = await tool("canvas_delegate", { ...work, canvasId, ...args });
      const { task } = receipt;
      assert.equal(task.canvasId, canvasId);
      assert.equal(receipt.nodeId, task.nodeId);
      assert.match(task.nodeId, /^turn:/);
      assert.notEqual(task.nodeId, task.parentNodeId);
      assert.ok(!("id" in task) && !("taskId" in task) && !("parentTaskId" in task));
      t.diagnostic(JSON.stringify({ request: { ...work, canvasId, ...args }, receipt }));
      const address = { canvasId, nodeId: receipt.nodeId };
      assert.equal((await tool("canvas_tasks", address)).nodeId, address.nodeId);
      assert.equal((await tool("canvas_read", address)).task.nodeId, address.nodeId);
      assert.doesNotMatch(
        JSON.stringify(receipt),
        /"(id|taskId|requestId|parentTaskId|parentRequestId|branchId|runId)":/,
      );
      const entry = controller.registry.entry(B.session.path)!;
      await until(() => !entry.runtime!.busy);
      await controller.pixie.tasks.reconcile();
      const saved = controller.pixie.tasks.findNode(address)!;
      assert.equal(saved.state, "settled", saved.error);
      assert.ok(saved.nodeId);
      unchanged();
      return saved;
    }
    const root = await dispatch({ nodeId: null });
    const rootNode = root.nodeId!;
    const taskId = root.requestId;
    const address = { canvasId, nodeId: rootNode };
    const read = await tool("canvas_read", address);
    assert.equal(read.nodeId, rootNode);
    assert.equal(read.task.nodeId, rootNode);
    assert.match(JSON.stringify(read.output), /Verified/);
    const before = readFileSync(journal, "utf8");
    const graph = readFileSync(B.session.path, "utf8");
    for (const args of [
      { taskId },
      { canvasId, taskId },
      { canvasId },
      { canvasId, taskId, nodeId: root.nodeId },
      { canvasId, taskId, nodeId: null },
      { canvasId, nodeId: "turn:missing" },
      { canvasId, nodeId: null },
      { canvasId, nodeId: null, context: "old" },
      { sessionPath: B.session.path, nodeId: root.nodeId },
      { sessionId: canvasId, nodeId: root.nodeId },
      { canvasId: "other-project", nodeId: null },
    ]) {
      await tool("canvas_delegate", { ...work, ...args }, /canvas|node|target|argument|root/i);
    }
    for (const [name, extra] of Object.entries({
      delegate: work,
      tasks: {},
      read: {},
      update_task: { purpose: "wrong" },
      steer: { text: "wrong" },
      follow_up: { text: "wrong" },
      stop: {},
    })) {
      await tool("canvas_" + name, { canvasId: A.canvasId, nodeId: rootNode, ...extra }, /canvas|node|delegation/i);
      await tool("canvas_" + name, { ...address, taskId, ...extra }, /taskId/);
      await tool("canvas_" + name, { canvasId, taskId, ...extra }, /taskId/);
    }
    assert.equal(readFileSync(journal, "utf8"), before);
    assert.equal(readFileSync(B.session.path, "utf8"), graph);
    unchanged();
    const continued = await dispatch({ nodeId: rootNode, text: "Continue B" });
    assert.equal(continued.parentNodeId, root.nodeId);
    const forked = await dispatch({ nodeId: continued.nodeId, text: "Verify B", branch: true });
    assert.equal(forked.parentNodeId, continued.nodeId);
    assert.notEqual(forked.branchId, continued.branchId);
    assert.equal((await tool("canvas_read", { canvasId, nodeId: rootNode })).task.canvasId, canvasId);
    let started = false;
    faux.setResponses([
      async (_ctx, options) => {
        started = true;
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        return fauxAssistantMessage("", { stopReason: "aborted" });
      },
    ]);
    const running = await tool("canvas_delegate", { ...work, canvasId, nodeId: forked.nodeId, text: "Working" });
    const active = { canvasId, nodeId: running.nodeId };
    assert.match(active.nodeId, /^turn:/);
    assert.notEqual(active.nodeId, forked.nodeId);
    assert.equal((await tool("canvas_tasks", active)).nodeId, active.nodeId);
    assert.equal((await tool("canvas_read", active)).task.nodeId, active.nodeId);
    const graphRuntime = controller.registry.entry(B.session.path)!.runtime!;
    await until(
      () => started && !!graphRuntime.snapshot().graph?.runs.some((run) => run.status === "running" && run.nodeId),
    );
    const nodeId = graphRuntime.snapshot().graph!.runs.find((run) => run.status === "running")!.nodeId;
    assert.equal(nodeId, active.nodeId);
    await tool("canvas_delegate", { ...work, ...active }, /settle/);
    await tool("canvas_steer", { canvasId, nodeId: "turn:missing", text: "wrong" }, /not running/);
    await tool("canvas_stop", { ...active, canvasId: A.canvasId }, /canvas|running|node/i);
    assert.equal((await tool("canvas_update_task", { ...active, purpose: "Controlled B" })).purpose, "Controlled B");
    assert.equal((await tool("canvas_follow_up", { ...active, text: "More evidence" })).task.canvasId, canvasId);
    assert.equal((await tool("canvas_steer", { canvasId, nodeId, text: "Change course" })).canvasId, canvasId);
    const run = graphRuntime.snapshot().graph!.runs.find((run) => run.status === "running")!;
    assert.deepEqual(run.runtime?.queuedMessages?.map((message) => message.text).sort(), [
      "Change course",
      "More evidence",
    ]);
    const stopped = await tool("canvas_stop", active);
    assert.equal(stopped.nodeId, active.nodeId);
    await until(() => !graphRuntime.busy);
    assert.equal((await tool("canvas_read", active)).task.nodeId, active.nodeId);
    unchanged();
    const conversation = root.source.sessionFile!;
    await controller.closeAll();
    const old = JSON.parse(readFileSync(journal, "utf8"));
    saveLegacyReceipt(conversation, root.requestId, rootNode);
    for (const task of old.tasks) if (task.requestId === root.requestId) delete task.target.canvasId;
    writeFileSync(journal, JSON.stringify(old));
    controller = await fixture.restart(conversation);
    const listing = await tool("canvas_tasks");
    assert.equal(listing.tasks.find((task: { nodeId: string }) => task.nodeId === rootNode).canvasId, canvasId);
    assert.equal((await tool("canvas_inspect")).canvasId, A.canvasId);
    assert.equal((await tool("canvas_tasks", { canvasId, nodeId: rootNode })).canvasId, canvasId);
    assert.equal(controller.registry.entry(A.session.path), undefined, "cold inspection must not open a runtime");
    assert.equal(controller.registry.entry(B.session.path), undefined);
    const cold = readFileSync(B.session.path, "utf8");
    await tool("canvas_delegate", { ...work, canvasId, nodeId: "turn:missing" }, /Unknown parent/);
    assert.equal(controller.registry.entry(B.session.path), undefined, "invalid cold targets must not open a runtime");
    assert.equal(readFileSync(B.session.path, "utf8"), cold);
    await tool("canvas_open_session", { canvasId: A.canvasId });
    original = readFileSync(A.session.path, "utf8");
    const memory = join(ws, ".pix", "memory", "legacy");
    mkdirSync(memory, { recursive: true });
    const page = join(memory, "turn.md");
    writeFileSync(
      page,
      `---\nsource_jsonl:\n  main: ${JSON.stringify(B.session.path)}\nnode_id: ${root.nodeId}\n---\nOld finding`,
    );
    const evidence = (await controller.invoke("pixie.send", {
      text: JSON.stringify({ name: "read", args: { path: page } }),
      canvas: "headless",
      provider: "faux",
      modelId: "router",
    })) as SessionSnapshot;
    assert.ok(
      evidence.projection.messages
        .filter((m) => m.role === "tool")
        .at(-1)
        ?.text.includes(JSON.stringify({ canvasId, nodeId: root.nodeId })),
    );
    const restored = await dispatch({ nodeId: rootNode, text: "Resume legacy task after restart" });
    assert.equal(restored.parentNodeId, root.nodeId);
    const fromMemory = await dispatch({ nodeId: continued.nodeId, branch: true, text: "Review archived node" });
    assert.equal(fromMemory.parentNodeId, continued.nodeId);
    assert.equal(controller.pixie.tasks.ancestors(fromMemory.requestId)[0]?.nodeId, continued.nodeId);
    assert.equal((await tool("canvas_open_session", { canvasId })).canvasId, canvasId);
    assert.equal((await tool("canvas_inspect")).canvasId, canvasId);
    assert.equal((await tool("canvas_open_session", { canvasId: A.canvasId })).canvasId, A.canvasId);
    unchanged();
  },
);

function coldBranchSession(t: TestContext) {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  t.after(async () => {
    await controller.closeAll();
    rmSync(ws, { recursive: true, force: true });
  });
  const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128_000 }] });
  injectFaux(host, faux);
  const create = host.createSessionRuntime.bind(host);
  host.createSessionRuntime = (entry) => {
    const runtime = create(entry);
    runtime["lazyBranchBytes"] = 0;
    runtime.getConversationArchiveEnabled = () => false;
    return runtime;
  };
  const graph = new GraphFiles(join(controller.files.dir!, "cold.jsonl"));
  const header = { type: "session", version: 3, id: "cold", cwd: ws, timestamp: "2026-01-01" };
  const entry = (id: string, parentId: string | null, role: string) => ({
    type: "message",
    id,
    parentId,
    timestamp: header.timestamp,
    message: { role, content: id, timestamp: 1 },
  });
  const baseline = [entry("root", null, "user"), entry("answer", "root", "assistant")];
  writeFileSync(graph.main, encodeSession({ header, entries: baseline }));
  graph.acquire();
  try {
    for (const id of ["other", "target"]) {
      const branch = { ...header, id };
      graph.create(
        {
          id,
          parentId: "main",
          forkEntryId: "answer",
          inherited: { root: "root", answer: "answer" },
          baseline,
          header: branch,
          request: { text: id },
          requestId: id,
          runId: id,
          status: "idle",
        },
        {
          header: branch,
          entries: [...baseline, entry("question", "answer", "user"), entry("done", "question", "assistant")],
        },
      );
    }
  } finally {
    graph.release();
  }
  return { controller, session: graph.main, faux };
}

test("a targeted snapshot publishes the requested branch once and leaves its sibling lazy", async (t) => {
  const { controller, session } = coldBranchSession(t);
  await controller.invoke("session.open", { path: session });
  const revisions: number[] = [];
  controller.onEvent((event) => {
    if (event.type === "sessions" && event.payload.current?.graph) revisions.push(event.payload.current.graph.revision);
  });
  const nodeId = "turn:target:question";
  const result = (await controller.invoke("session.snapshot", { nodeId }, session)) as SessionSnapshot;
  assert.deepEqual(
    result.projection.nodes.map((node) => node.id),
    ["turn:root", nodeId],
  );
  assert.deepEqual(revisions, [result.graph!.revision]);
});

test("Pixie delegates to a cold branch on the first attempt", async (t) => {
  const { controller, session, faux } = coldBranchSession(t);
  await controller.invoke("session.prepare", { path: session });
  const runtime = controller.host.registry.entry(session)!.runtime!;
  assert.deepEqual(
    runtime.snapshot().projection.nodes.map((n) => n.id),
    ["turn:root"],
  );
  faux.setResponses([fauxAssistantMessage("continued")]);
  const nodeId = "turn:target:question";
  const { task } = await controller.pixie.tasks.delegate(
    {
      action: "delegate",
      canvasId: runtime.snapshot().session.id,
      nodeId,
      text: "continue",
      acceptance: "reply",
      provider: "faux",
      modelId: "faux-1",
    },
    { id: "request", sessionId: "pixie", text: "continue" },
    { project: controller.project!, session },
  );
  await until(() => !runtime.busy);
  const result = runtime.requestStatus(task.requestId);
  assert.equal(result?.status, "settled");
  const child = runtime.snapshot().projection.nodes.find((n) => n.id === result?.nodeId);
  assert.equal(child?.parentId, nodeId);
  assert.equal(controller.current, undefined);
});

/** Starts a gated run on a fresh session; `finish()` completes it. */
async function startGatedRun(controller: MainController, faux: ReturnType<typeof fauxProvider>, text: string) {
  await controller.invoke("agent.control", { action: "newSession" });
  await controller.invoke("agent.control", { action: "setModel", provider: "faux", modelId: "faux-1" });
  const path = controller.current!.session.path;
  const entry = controller.registry.entry(path)!;
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  faux.setResponses([
    async (_context: unknown, options?: { signal?: AbortSignal }) => {
      await Promise.race([
        new Promise<void>((r) => {
          release = r;
          started();
        }),
        new Promise<void>((r) => options?.signal?.addEventListener("abort", () => r(), { once: true })),
      ]);
      if (options?.signal?.aborted) return fauxAssistantMessage("", { stopReason: "aborted" });
      return fauxAssistantMessage(text);
    },
  ]);
  // A prompt invoke settles only when the whole turn does; keep it pending.
  const pending = controller.invoke("agent.control", { action: "prompt", text: "hello" }).catch(() => {});
  await ready;
  await until(() => entry.runtime!.snapshot().graph!.runs.some((run) => run.status === "running"));
  return {
    path,
    entry,
    finish: async () => {
      release();
      await pending;
      await until(() => entry.runtime!.snapshot().graph!.runs.every((run) => run.status !== "running"));
    },
  };
}

test("switching sessions keeps a background run alive and returns its full answer", { timeout: 30000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
    injectFaux(host, faux);
    const first = await startGatedRun(controller, faux, "the background answer");

    await controller.invoke("agent.control", { action: "newSession" });
    assert.notEqual(controller.current!.session.path, first.path);
    await until(() =>
      controller.registry
        .entry(first.path)!
        .runtime!.snapshot()
        .graph!.runs.some((run) => run.status === "running"),
    );
    await first.finish();

    const resumed = (await controller.invoke("session.open", { path: first.path })) as SessionSnapshot;
    assert.equal(controller.current!.session.path, first.path);
    assert.ok(
      JSON.stringify(resumed.entries).includes("the background answer"),
      "switching back shows the completed answer",
    );
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("creating a session is silent and never interrupts the running one", { timeout: 30000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const notices: unknown[] = [];
    controller.onEvent((event) => {
      if ((event as { type: string }).type === "notice") notices.push(event);
    });
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
    injectFaux(host, faux);
    const first = await startGatedRun(controller, faux, "settled later");

    await controller.invoke("agent.control", { action: "newSession" });
    assert.deepEqual(notices, [], "a new session reports nothing");
    assert.equal(controller.current!.projection.nodes.length, 0, "the fresh graph is empty");
    await until(() =>
      controller.registry
        .entry(first.path)!
        .runtime!.snapshot()
        .graph!.runs.some((run) => run.status === "running"),
    );
    await first.finish();
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("background completions refresh history and the list without touching the view", { timeout: 30000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
    injectFaux(host, faux);
    const first = await startGatedRun(controller, faux, "background output");
    await controller.invoke("agent.control", { action: "newSession" });
    const viewPath = controller.current!.session.path;

    const viewSnapshots: string[] = [];
    let listRefreshes = 0;
    controller.onEvent((event) => {
      const pushed = event as { type: string; payload?: { current?: SessionSnapshot; projects?: unknown[] } };
      if (pushed.type !== "sessions") return;
      if (pushed.payload?.current) viewSnapshots.push(pushed.payload.current.session.path);
      else if (pushed.payload?.projects) listRefreshes++;
    });

    await first.finish();
    await until(() => listRefreshes > 0);
    assert.ok(
      viewSnapshots.every((path) => path === viewPath),
      `only the session in view may drive snapshots: ${viewSnapshots}`,
    );
    const recorded = controller.settings
      .projectHistory()
      .find((record) => record.project.path === ws)
      ?.sessions.find((session) => session.path === first.path);
    assert.equal(recorded?.firstMessage, "hello", "the background run is remembered in its project");
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a background run keeps its history in its own project across project switches", { timeout: 30000 }, async () => {
  const first = workspace(),
    second = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(first, platform, host);
  try {
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
    injectFaux(host, faux);
    const run = await startGatedRun(controller, faux, "cross project answer");

    controller.configure(second);
    assert.equal(controller.current, undefined, "entering another project shows no session");
    assert.ok(controller.registry.entry(run.path)?.runtime, "the other project's entry survives the switch");
    assert.equal(controller.registry.isActive(run.entry), false, "only the project in view has an active session");
    await until(() =>
      controller.registry
        .entry(run.path)!
        .runtime!.snapshot()
        .graph!.runs.some((run) => run.status === "running"),
    );
    await run.finish();
    await controller.invoke("session.list");
    // The run began in view, so its history write is coalesced like a background run's.
    await until(() =>
      Boolean(
        controller
          .projectGroups()
          .find((group) => group.project.path === first)
          ?.sessions.some((session) => session.path === run.path),
      ),
    );

    const groups = controller.projectGroups();
    const own = groups.find((group) => group.project.path === first)?.sessions ?? [];
    const other = groups.find((group) => group.project.path === second)?.sessions ?? [];
    assert.ok(
      own.some((session) => session.path === run.path && session.firstMessage === "hello"),
      "history lands in the owning project",
    );
    assert.ok(!other.some((session) => session.path === run.path), "history never leaks into the active project");
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("session.stop aborts a background run and preserves its file", { timeout: 30000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
    injectFaux(host, faux);
    const first = await startGatedRun(controller, faux, "never delivered");
    await controller.invoke("agent.control", { action: "newSession" });

    assert.deepEqual(await controller.invoke("session.stop", { path: controller.current!.session.path }), {
      stopped: false,
    });
    assert.deepEqual(await controller.invoke("session.stop", { path: first.path }), { stopped: true });
    await until(() => !controller.registry.busy(controller.registry.entry(first.path)!));

    const reopened = (await controller.invoke("session.open", { path: first.path })) as SessionSnapshot;
    assert.ok(JSON.stringify(reopened.entries).includes("hello"), "the submitted prompt is preserved");
    assert.ok(!JSON.stringify(reopened.entries).includes("never delivered"), "the aborted answer never lands");
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test(
  "session.stop reports a failed save instead of claiming the run stopped cleanly",
  { timeout: 30000 },
  async (t) => {
    const ws = workspace();
    const host = new HostContext(platform);
    const controller = new MainController(ws, platform, host);
    try {
      const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
      injectFaux(host, faux);
      await controller.invoke("agent.control", { action: "newSession" });
      await controller.invoke("agent.control", { action: "setModel", provider: "faux", modelId: "faux-1" });
      const path = controller.current!.session.path;
      let started = false;
      faux.setResponses([
        async (_context: unknown, options?: { signal?: AbortSignal }) => {
          started = true;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          return fauxAssistantMessage("", { stopReason: "aborted" });
        },
      ]);
      await controller.invoke("agent.control", {
        action: "promptAt",
        requestId: "stop-fault",
        nodeId: null,
        text: "hello",
        provider: "faux",
        modelId: "faux-1",
      });
      await until(() => started);
      const runtime = controller.registry.entry(path)!.runtime!;
      const seal = t.mock.method(runtime.graph!, "sealMain", () => {
        throw new Error("simulated stop EIO");
      });
      await assert.rejects(controller.invoke("session.stop", { path }), /storage failure.*stop EIO/);
      assert.equal(runtime.snapshot().runtime.available, false);
      seal.mock.restore();
      const reopened = (await controller.invoke("session.open", { path })) as SessionSnapshot;
      assert.equal(reopened.runtime.available, true);
    } finally {
      await controller.closeSessions();
      controller.dispose();
      rmSync(ws, { recursive: true, force: true });
    }
  },
);

test("concurrent opens of a cold session share one runtime", { timeout: 30000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
    injectFaux(host, faux);
    await controller.invoke("agent.control", { action: "newSession" });
    const path = controller.current!.session.path;
    await controller.registry.dispose(path);

    let builds = 0;
    const original = host.createSessionRuntime.bind(host);
    host.createSessionRuntime = (entry) => {
      builds++;
      return original(entry);
    };
    const [a, b] = await Promise.all([
      controller.invoke("session.open", { path }),
      controller.invoke("session.open", { path }),
    ]);
    assert.equal((a as SessionSnapshot).session.path, path);
    assert.equal((b as SessionSnapshot).session.path, path);
    assert.equal(builds, 1, "the in-flight open is shared, not duplicated");
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("deleting a running session is refused", { timeout: 30000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
    injectFaux(host, faux);
    const first = await startGatedRun(controller, faux, "protected answer");
    await controller.invoke("agent.control", { action: "newSession" });

    await assert.rejects(
      controller.invoke("session.delete", { path: first.path, confirmed: true }),
      /Stop the running session/,
    );
    assert.ok(controller.registry.entry(first.path)?.runtime, "the runtime survives the refused delete");
    await first.finish();
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("background sessions stay operable while another project is in view", { timeout: 30000 }, async () => {
  const first = workspace(),
    second = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(first, platform, host);
  try {
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
    injectFaux(host, faux);
    const run = await startGatedRun(controller, faux, "cross project work");
    controller.configure(second);

    assert.deepEqual(await controller.invoke("session.stop", { path: run.path }), { stopped: true });
    await until(() => !controller.registry.busy(controller.registry.entry(run.path)!));
    // The run began in view: its coalesced history write must land before the rename edits that row.
    await until(() =>
      Boolean(
        controller
          .projectGroups()
          .find((group) => group.project.path === first)
          ?.sessions.some((session) => session.path === run.path),
      ),
    );

    await controller.invoke("session.rename", { path: run.path, name: "Renamed from away" });
    assert.equal(controller.registry.entry(run.path)!.runtime!.snapshot().session.name, "Renamed from away");
    const renamedRow = controller
      .projectGroups()
      .find((group) => group.project.path === first)
      ?.sessions.find((session) => session.path === run.path);
    assert.equal(renamedRow?.name, "Renamed from away", "the owning project's history row carries the rename");

    await controller.invoke("session.delete", { path: run.path, confirmed: true });
    assert.equal(existsSync(run.path), false);
    assert.equal(controller.registry.entry(run.path), undefined);
    const own = controller.projectGroups().find((group) => group.project.path === first)?.sessions ?? [];
    assert.ok(!own.some((session) => session.path === run.path), "the owning project's history drops the deleted row");
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("closeSessions drains an open that is still in flight", { timeout: 30000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    let closed = false;
    const runtime = {
      open: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      },
      close: async () => {
        closed = true;
      },
      state: () => ({}),
      snapshot: () => ({}) as never,
    };
    host.createSessionRuntime = () => runtime as never;
    const opening = controller.registry.open(controller.project!, null, "in-flight.jsonl");
    await controller.closeSessions();
    await opening;
    assert.ok(closed, "the in-flight runtime is closed by shutdown");
    assert.equal(controller.registry.entry("in-flight.jsonl"), undefined);
  } finally {
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test(
  "background bookkeeping coalesces a burst into one refresh across client detachment",
  { timeout: 15000 },
  async () => {
    const ws = workspace();
    const host = new HostContext(platform);
    const controller = new MainController(ws, platform, host);
    const otherClient = new MainController(null, platform, host);
    try {
      const snapshot = {
        session: { path: "bg.jsonl" },
        entries: [],
        projection: { nodes: [] },
      } as unknown as SessionSnapshot;
      const runtime: {
        open(): Promise<void>;
        close(): Promise<void>;
        snapshot(): SessionSnapshot;
        state(): unknown;
        emit?(event: unknown): void;
      } = {
        open: async () => {},
        close: async () => {},
        snapshot: () => snapshot,
        state: () => ({}),
      };
      host.createSessionRuntime = () => runtime as never;
      await controller.registry.open(controller.project!, null, "bg.jsonl");
      controller.registry.viewProject(""); // the entry goes background
      let pushes = 0;
      controller.onEvent((event) => {
        const pushed = event as { type: string; payload?: { projects?: unknown } };
        if (pushed.type === "sessions" && pushed.payload?.projects) pushes++;
      });
      for (let i = 0; i < 5; i++) {
        runtime.emit!({
          type: "agent",
          payload: { type: i ? "entry_appended" : "message_end", graphId: "g", branchId: "main", runId: "r" },
        });
        runtime.emit!({ type: "sessions", payload: { current: snapshot } });
      }
      otherClient.detach();
      assert.equal(pushes, 0, "disconnecting leaves the shared refresh queued");
      await new Promise((resolve) => setTimeout(resolve, 700));
      assert.equal(pushes, 1, "one project refresh per burst");
      const recorded =
        controller.settings.projectHistory().find((record) => record.project.path === ws)?.sessions ?? [];
      assert.ok(
        recorded.some((session) => session.path === "bg.jsonl"),
        "history still lands once",
      );
    } finally {
      controller.detach();
      await host.closeAll();
      rmSync(ws, { recursive: true, force: true });
    }
  },
);

test(
  "the session in view writes its history once per burst and drives its row through snapshots only",
  { timeout: 15000 },
  async (t) => {
    const ws = workspace();
    const host = new HostContext(platform);
    const controller = new MainController(ws, platform, host);
    try {
      const snapshot = {
        session: { path: "view.jsonl", firstMessage: "in view" },
        entries: [],
        projection: { nodes: [] },
      } as unknown as SessionSnapshot;
      const runtime: {
        open(): Promise<void>;
        snapshot(): SessionSnapshot;
        state(): unknown;
        emit?(event: unknown): void;
      } = {
        open: async () => {},
        snapshot: () => snapshot,
        state: () => ({}),
      };
      host.createSessionRuntime = () => runtime as never;
      await controller.registry.open(controller.project!, null, "view.jsonl");
      assert.ok(controller.registry.isActive(controller.registry.entry("view.jsonl")!));
      // The host coalesces history writes even while the view streams snapshots.
      const writes = t.mock.method(host.settings, "rememberProject");
      let pushes = 0,
        snapshots = 0;
      controller.onEvent((event) => {
        const pushed = event as { type: string; payload?: { projects?: unknown; current?: unknown } };
        if (pushed.type !== "sessions") return;
        if (pushed.payload?.projects) pushes++;
        if (pushed.payload?.current) snapshots++;
      });
      // Every lifecycle event used to rewrite the whole history file at once.
      for (let i = 0; i < 5; i++) {
        runtime.emit!({
          type: "agent",
          payload: { type: i ? "entry_appended" : "message_end", graphId: "g", branchId: "main", runId: "r" },
        });
        runtime.emit!({ type: "sessions", payload: { current: snapshot } });
      }
      assert.equal(writes.mock.callCount(), 0, "no history write inside the burst");
      assert.equal(snapshots, 10, "the view still receives every snapshot at once");
      await new Promise((resolve) => setTimeout(resolve, 700));
      assert.equal(writes.mock.callCount(), 1, "one history write per burst");
      assert.equal(pushes, 0, "the viewed session's row follows its snapshots, not a project refresh");
      const recorded =
        controller.settings.projectHistory().find((record) => record.project.path === ws)?.sessions ?? [];
      assert.ok(
        recorded.some((session) => session.path === "view.jsonl"),
        "history lands once",
      );
    } finally {
      controller.dispose();
      rmSync(ws, { recursive: true, force: true });
    }
  },
);

test("a disposed entry's coalesced refresh publishes nothing", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const snapshot = {
      session: { path: "bg.jsonl" },
      entries: [],
      projection: { nodes: [] },
    } as unknown as SessionSnapshot;
    const runtime: {
      open(): Promise<void>;
      snapshot(): SessionSnapshot;
      state(): unknown;
      close(): Promise<void>;
      emit?(event: unknown): void;
    } = {
      open: async () => {},
      snapshot: () => snapshot,
      state: () => ({}),
      close: async () => {},
    };
    host.createSessionRuntime = () => runtime as never;
    await controller.registry.open(controller.project!, null, "bg.jsonl");
    controller.registry.viewProject(""); // background: refreshes are coalesced, not immediate
    runtime.emit!({ type: "sessions", payload: { current: snapshot } });
    await controller.registry.dispose("bg.jsonl"); // disposed inside the coalescing window

    let pushes = 0;
    controller.onEvent((event) => {
      const pushed = event as { type: string; payload?: { current?: unknown; projects?: unknown } };
      if (pushed.type === "sessions" && !pushed.payload?.current) pushes++;
    });
    await new Promise((resolve) => setTimeout(resolve, 700));

    assert.equal(pushes, 0, "a disposed entry does not publish a stale refresh");
  } finally {
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("quitting flushes the pending background history write", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const snapshot = {
      session: { path: "late.jsonl", firstMessage: "late" },
      entries: [],
      projection: { nodes: [] },
    } as unknown as SessionSnapshot;
    const runtime: {
      open(): Promise<void>;
      snapshot(): SessionSnapshot;
      state(): unknown;
      close(): Promise<void>;
      emit?(event: unknown): void;
    } = {
      open: async () => {},
      snapshot: () => snapshot,
      state: () => ({}),
      close: async () => {},
    };
    host.createSessionRuntime = () => runtime as never;
    await controller.registry.open(controller.project!, null, "late.jsonl");
    controller.registry.viewProject("");
    runtime.emit!({
      type: "agent",
      payload: { type: "message_end", graphId: "late.jsonl", branchId: "main", runId: "r" },
    });

    await controller.closeSessions();
    const recorded = controller.settings.projectHistory().find((record) => record.project.path === ws)?.sessions ?? [];
    assert.ok(
      recorded.some((session) => session.path === "late.jsonl"),
      "the coalesced write lands even when quitting inside the window",
    );
  } finally {
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test(
  "the session list and project groups carry running markers that flip back to idle",
  { timeout: 30000 },
  async () => {
    const first = workspace(),
      second = workspace();
    const host = new HostContext(platform);
    const controller = new MainController(first, platform, host);
    try {
      const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
      injectFaux(host, faux);
      const run = await startGatedRun(controller, faux, "marked answer");
      await controller.invoke("agent.control", { action: "newSession" });

      const list = await controller.sessions();
      assert.equal(list.find((session) => session.path === run.path)?.running, true, "the background run is marked");
      assert.equal(list.find((session) => session.path === controller.current!.session.path)?.running, undefined);

      controller.configure(second);
      await controller.invoke("session.list");
      // The run began in view, so its history write is coalesced like a background run's.
      await until(() =>
        Boolean(
          controller
            .projectGroups()
            .find((record) => record.project.path === first)
            ?.sessions.some((session) => session.path === run.path),
        ),
      );
      const group = controller.projectGroups().find((record) => record.project.path === first);
      assert.equal(
        group?.sessions.find((session) => session.path === run.path)?.running,
        true,
        "the marker follows the session into its own project group",
      );

      // Rows of a project that is not in view still update when its run settles.
      const awayRows: Array<{ path: string; running?: boolean; firstMessage?: string }> = [];
      controller.onEvent((event) => {
        const pushed = event as {
          type: string;
          payload?: {
            projects?: Array<{
              project: { path: string };
              sessions: Array<{ path: string; running?: boolean; firstMessage?: string }>;
            }>;
          };
        };
        if (pushed.type !== "sessions" || !pushed.payload?.projects) return;
        const rows =
          pushed.payload.projects
            .find((record) => record.project.path === first)
            ?.sessions.filter((session) => session.path === run.path) ?? [];
        awayRows.push(...rows);
      });

      await run.finish();
      await until(() => awayRows.length > 0);
      assert.ok(
        awayRows.some((row) => row.firstMessage === "hello"),
        "the settled row reaches the view without entering its project",
      );
      assert.equal(
        (await controller.sessions()).find((session) => session.path === run.path)?.running,
        undefined,
        "the marker clears once the run settles",
      );
    } finally {
      await controller.closeSessions();
      controller.dispose();
      rmSync(first, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
    }
  },
);

test(
  "forgetting a local project refuses while it runs and disposes its entries otherwise",
  { timeout: 30000 },
  async () => {
    const first = workspace(),
      second = workspace();
    const host = new HostContext(platform);
    const controller = new MainController(first, platform, host);
    try {
      const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
      injectFaux(host, faux);
      const run = await startGatedRun(controller, faux, "kept alive by the guard");
      controller.configure(second);
      await controller.invoke("session.list");

      await assert.rejects(
        controller.invoke("app.forgetProject", { id: `local:${first}` }),
        /Stop the running sessions/,
      );
      assert.ok(controller.registry.entry(run.path)?.runtime, "the running entry survives the refused removal");

      await run.finish();
      await controller.invoke("app.forgetProject", { id: `local:${first}` });
      assert.equal(controller.registry.entry(run.path), undefined, "the entry goes with the history row");
      assert.ok(
        !controller.projectGroups().some((record) => record.id === `local:${first}`),
        "the project is gone from the list",
      );
      await new Promise((resolve) => setTimeout(resolve, 700)); // past the background coalescing window
      assert.ok(
        !controller.projectGroups().some((record) => record.id === `local:${first}`),
        "nothing writes the project back",
      );
    } finally {
      await controller.closeSessions();
      controller.dispose();
      rmSync(first, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
    }
  },
);

test("dispose waits for an in-flight open instead of settling it afterwards", { timeout: 30000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    let closed = false;
    const runtime = {
      open: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      },
      close: async () => {
        closed = true;
      },
      state: () => ({}),
      snapshot: () => ({}) as never,
    };
    host.createSessionRuntime = () => runtime as never;
    const opening = controller.registry.open(controller.project!, null, "in-flight.jsonl");

    await controller.registry.dispose("in-flight.jsonl");
    // A disposal drains the open it races and then closes its entry; the
    // drained open must reject instead of resolving into a snapshot whose
    // entry is already being closed.
    await assert.rejects(opening, /Session was closed while opening/);

    assert.equal(
      Boolean(controller.registry.entry("in-flight.jsonl")),
      false,
      "the late open does not settle after disposal",
    );
    assert.ok(closed, "the runtime the late open built is closed");
    assert.equal(
      controller.registry.activeOf(projectId(controller.project!)),
      undefined,
      "the disposed entry is not left as its project's view",
    );
  } finally {
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("forgetting a project during an in-flight open disposes the late runtime", { timeout: 30000 }, async () => {
  const first = workspace(),
    second = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(first, platform, host);
  try {
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
    injectFaux(host, faux);
    await controller.invoke("agent.control", { action: "newSession" });
    const path = controller.current!.session.path;
    await controller.registry.dispose(path); // the file stays behind; only the runtime goes

    const original = host.createSessionRuntime.bind(host);
    host.createSessionRuntime = (entry) => {
      const runtime = original(entry);
      const open = runtime.open.bind(runtime);
      runtime.open = async (p: string) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return open(p);
      };
      return runtime;
    };

    const opening = assert.rejects(controller.invoke("session.open", { path }), /Session was closed while opening/);
    await new Promise((resolve) => setTimeout(resolve, 20)); // the open is registered as pending
    controller.configure(second);
    await controller.invoke("app.forgetProject", { id: `local:${first}` });
    await opening;

    assert.equal(Boolean(controller.registry.entry(path)), false, "the late open goes with the history row");
    assert.ok(
      !controller.projectGroups().some((record) => record.id === `local:${first}`),
      "the project is gone from the list",
    );
    await new Promise((resolve) => setTimeout(resolve, 700)); // past the background coalescing window
    assert.ok(
      !controller.projectGroups().some((record) => record.id === `local:${first}`),
      "nothing writes the project back",
    );
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("deleting a session drains an open that is still in flight", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const dir = controller.files.dir!;
    const path = join(dir, "pending-delete.jsonl");
    writeFileSync(path, "");
    let release!: () => void;
    host.createSessionRuntime = (entry) =>
      ({
        open: () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
        snapshot: () => ({ session: { path: entry.path }, entries: [], projection: { nodes: [] } }) as never,
        state: () => ({}),
        close: async () => {},
      }) as never;

    const opening = controller.invoke("session.open", { path }).catch(() => {});
    await new Promise((resolve) => setImmediate(resolve)); // the open is registered and in flight
    const deleting = controller.invoke("session.delete", { path, confirmed: true });
    await new Promise((resolve) => setImmediate(resolve)); // the delete is draining the open
    release();
    await deleting;
    await opening;

    assert.equal(existsSync(path), false, "the file is unlinked inside the disposal window");
    assert.equal(controller.registry.entry(path), undefined, "the late open never leaves an entry behind");
    assert.ok(
      !controller.projectGroups().some((record) => record.sessions.some((row) => row.path === path)),
      "the deleted session stays out of every list",
    );
  } finally {
    await controller.closeAll();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("reopening a dead cached entry cannot outlive the disposal that raced it", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const dir = controller.files.dir!;
    const path = join(dir, "dead-cache.jsonl");
    writeFileSync(path, "");
    let broken = 0,
      release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let closes = 0,
      serial = 0;
    host.createSessionRuntime = (entry) => {
      const id = ++serial;
      return {
        open: async () => {},
        snapshot: () => {
          if (id === broken) throw new Error("runtime died underneath us");
          return { session: { path: entry.path }, entries: [], projection: { nodes: [] } } as never;
        },
        state: () => ({}),
        close: async () => {
          if (++closes === 1) await gate;
        },
      } as never;
    };

    await controller.invoke("session.open", { path });
    assert.ok(controller.registry.entry(path), "the first open settles the entry");

    broken = serial; // the cached runtime dies underneath the registry
    const reopening = controller.invoke("session.open", { path });
    await new Promise((resolve) => setImmediate(resolve)); // the reopen is parked draining the dead entry
    const disposing = controller.registry.disposeProject(projectId(controller.project!));
    await new Promise((resolve) => setImmediate(resolve)); // the disposal is draining the reopen
    release();
    await disposing;

    await assert.rejects(reopening, /Session was closed while opening/);
    assert.equal(controller.registry.entry(path), undefined, "the reopened entry goes with the project");
    assert.equal(controller.registry.liveEntries().length, 0, "no ghost entry is left behind");
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a failed open drained by a deletion settles no read-only fallback", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const dir = controller.files.dir!;
    const path = join(dir, "failing.jsonl");
    writeFileSync(path, "");
    let failOpen!: (error: Error) => void;
    host.createSessionRuntime = () =>
      ({
        open: () =>
          new Promise<void>((_resolve, reject) => {
            failOpen = reject;
          }),
        snapshot: () => ({ session: { path }, entries: [], projection: { nodes: [] } }) as never,
        state: () => ({}),
        close: async () => {},
      }) as never;

    const opening = controller.invoke("session.open", { path }).catch((error) => error as Error);
    await new Promise((resolve) => setImmediate(resolve)); // the open is registered and in flight
    const deleting = controller.invoke("session.delete", { path, confirmed: true });
    await new Promise((resolve) => setImmediate(resolve)); // the delete is draining the open
    failOpen(new Error("graph parse failed"));
    await deleting;

    const failure = await opening;
    assert.ok(
      /Session was closed while opening/.test(String(failure)),
      "the drained open reports the disposal, not the parse error",
    );
    assert.equal(controller.registry.entry(path), undefined, "no read-only fallback is settled");
  } finally {
    await controller.closeSessions();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("forgetting a project during an in-flight create never resurrects it", { timeout: 15000 }, async () => {
  const first = workspace(),
    second = workspace();
  const controller = new MainController(first, platform, new HostContext(platform));
  try {
    const project = controller.project!;
    const dir = controller.files.dir!;
    const path = join(dir, "created.jsonl");
    controller.settings.rememberProject(project, []);
    let release!: () => void;
    const gate = new Promise<string>((resolve) => {
      release = () => {
        writeFileSync(path, "");
        resolve(path);
      };
    });

    const creating = controller.registry.create(project, dir, () => gate);
    await new Promise((resolve) => setImmediate(resolve)); // the create is registered and writing its file
    controller.configure(second);
    const forgetting = controller.invoke("app.forgetProject", { id: projectId(project) });
    await new Promise((resolve) => setImmediate(resolve)); // the forget is draining the create
    release();
    await forgetting;

    await assert.rejects(creating, /cancelled/);
    assert.equal(controller.registry.entry(path), undefined, "the cancelled create settles no entry");
    assert.ok(
      !controller.projectGroups().some((record) => record.id === projectId(project)),
      "the forgotten project is not written back",
    );
    await new Promise((resolve) => setTimeout(resolve, 700)); // past the background coalescing window
    assert.ok(
      !controller.projectGroups().some((record) => record.id === projectId(project)),
      "nothing writes the project back",
    );
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("session.open never publishes a snapshot the registry no longer owns", { timeout: 15000 }, async () => {
  const ws = workspace();
  const controller = new MainController(ws, platform, new HostContext(platform));
  try {
    const dir = controller.files.dir!;
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "gone.jsonl");
    writeFileSync(path, "");
    // A disposal that lands while the open is in flight leaves the registry
    // with nothing to hand back.
    controller.registry.open = async () => ({ session: { path } }) as never;

    await assert.rejects(controller.invoke("session.open", { path }), /closed while opening/);
    assert.equal(controller.current, undefined, "a closed session never becomes the view");
    assert.ok(
      !JSON.stringify(controller.projectGroups()).includes("gone.jsonl"),
      "nothing is written back into the history",
    );
  } finally {
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("switching the view away shrinks the idle pool", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const runtime = { open: async () => {}, close: async () => {}, state: () => ({}), snapshot: () => ({}) as never };
    host.createSessionRuntime = () => runtime as never;
    const live = () =>
      ["s0", "s1", "s2", "s3", "s4", "s5", "s6"].filter((name) => controller.registry.entry(`${name}.jsonl`)).length;
    for (const name of ["s0", "s1", "s2", "s3", "s4", "s5", "s6"])
      await controller.registry.open(controller.project!, null, `${name}.jsonl`);
    assert.equal(live(), 5, "the idle cap holds beyond the active entry");
    controller.registry.viewProject("");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(live(), 4, "leaving the view lets the pool shrink");
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("deletion recovery rekeys the entry to the session the runtime moved to", { timeout: 15000 }, async () => {
  const ws = workspace();
  // Only a remote project host reuses the recovering runtime; a desktop view creates a new entry.
  const controller = new MainController(ws, platform, "remote-project");
  try {
    const dir = controller.files.dir!;
    const old = join(dir, "old.jsonl"),
      next = join(dir, "new.jsonl");
    writeFileSync(old, "");
    let pathNow = old,
      recovering = true;
    const snapshot = (): SessionSnapshot =>
      ({ session: { path: pathNow }, entries: [], projection: { nodes: [] } }) as never;
    controller.createSessionRuntime = () =>
      ({
        get recovering() {
          return recovering;
        },
        async open() {},
        snapshot,
        state: () => ({ sessionFile: pathNow }),
        async control(input: { action: string }) {
          if (input.action === "newSession") {
            pathNow = next;
            recovering = false;
          }
          return snapshot();
        },
        async close() {},
      }) as never;
    await controller.invoke("session.open", { path: old });
    const entry = controller.registry.entry(old)!;

    await controller.invoke("agent.control", { action: "newSession" });

    assert.equal(controller.registry.entry(old), undefined, "the old path no longer serves the recovered runtime");
    assert.equal(controller.registry.entry(next), entry, "the entry follows the runtime's new file");
    assert.ok(controller.registry.isActive(entry), "the recovered session stays in view");
    assert.equal(controller.registry.activeOf(projectId(controller.project!))?.path, next);
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a failed open closes the runtime it half-built", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    let closed = false;
    host.createSessionRuntime = () =>
      ({
        open: () => Promise.reject(new Error("corrupt session")),
        snapshot: () => ({}) as never,
        state: () => ({}),
        close: async () => {
          closed = true;
        },
      }) as never;
    await assert.rejects(controller.registry.open(controller.project!, null, "bad.jsonl"), /corrupt session/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(closed, "the half-built runtime is closed, not leaked");
  } finally {
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("one refused abort does not fail the stop of the remaining runs", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const dir = controller.files.dir!;
    const path = join(dir, "two-runs.jsonl");
    writeFileSync(path, "");
    const actions: unknown[] = [];
    host.createSessionRuntime = () =>
      ({
        async open() {},
        snapshot: () =>
          ({
            session: { path },
            graph: {
              runs: [
                { branchId: "a", runId: "1", status: "running" },
                { branchId: "b", runId: "2", status: "running" },
              ],
            },
          }) as never,
        state: () => ({}),
        async control(input: { action: string; runId: string }) {
          if (input.runId === "1") throw new Error("abort refused");
          actions.push(input);
        },
        async close() {},
      }) as never;
    await controller.invoke("session.open", { path });

    assert.deepEqual(await controller.invoke("session.stop", { path }), { stopped: true });
    assert.deepEqual(actions, [{ action: "branchAbort", branchId: "b", runId: "2" }]);
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("changing the session directory disposes every entry before repointing the view", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const dir = controller.files.dir!;
    const a = join(dir, "a.jsonl"),
      b = join(dir, "b.jsonl");
    writeFileSync(a, "");
    writeFileSync(b, "");
    const closed: string[] = [];
    host.createSessionRuntime = (entry) =>
      ({
        async open() {},
        snapshot: () => ({ session: { path: entry.path }, entries: [], projection: { nodes: [] } }) as never,
        state: () => ({}),
        async close() {
          closed.push(entry.path);
        },
      }) as never;
    await controller.invoke("session.open", { path: a });
    await controller.invoke("session.open", { path: b }); // the active entry is the last inserted

    await controller.invoke("settings.update", { scope: "project", patch: { sessionDir: "moved" } });

    assert.equal(controller.current, undefined, "the view no longer restores an entry that is closing");
    assert.deepEqual([...closed].sort(), [a, b].sort(), "both entries were disposed");
    assert.equal(controller.files.dir, join(ws, "moved"));
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("deleting still succeeds when the viewed session file is already gone", { timeout: 15000 }, async () => {
  const ws = workspace();
  const controller = new MainController(ws, platform, new HostContext(platform));
  try {
    const dir = controller.files.dir!;
    const keep = join(dir, "keep.jsonl");
    writeFileSync(keep, "");
    controller.current = { session: { path: join(dir, "gone.jsonl") } } as never;

    const result = (await controller.invoke("session.delete", { path: keep, confirmed: true })) as {
      sessions: unknown[];
    };

    assert.equal(existsSync(keep), false, "the requested file is deleted");
    assert.ok(Array.isArray(result.sessions), "the route completes despite the missing viewed file");
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test(
  "a persisted model choice is written to the profile defaults a new session starts from",
  { timeout: 30000 },
  async () => {
    const ws = workspace();
    const host = new HostContext(platform);
    const controller = new MainController(ws, platform, host);
    try {
      const faux = fauxProvider({
        models: [
          { id: "faux-1", name: "Faux One", reasoning: false, contextWindow: 128_000 },
          { id: "faux-2", name: "Faux Two", reasoning: false, contextWindow: 128_000 },
        ],
      });
      injectFaux(host, faux);
      await controller.invoke("agent.control", { action: "newSession" });
      // The desktop's "set as default" (Settings writes these keys directly) and
      // the SDK's persist option are the same profile defaults: a fresh session
      // resolves its model from exactly these (SDK sdk.js findInitialModel).
      // (Resolving it here is not observable — the faux provider is injected
      // after the session is built, past that resolution point.)
      await controller.invoke("agent.control", {
        action: "setModel",
        provider: "faux",
        modelId: "faux-2",
        persist: true,
      });

      const pi = controller.settings.bundle().piGlobal;
      assert.equal(pi.defaultProvider, "faux", "the pick is written as the profile default provider");
      assert.equal(pi.defaultModel, "faux-2", "the pick is written as the profile default model");
    } finally {
      await controller.closeSessions();
      controller.dispose();
      rmSync(ws, { recursive: true, force: true });
    }
  },
);

for (const action of ["fork", "clone"] as const) {
  test(`${action} rekeys the entry to the session the runtime moved to`, { timeout: 15000 }, async () => {
    const ws = workspace();
    // Only a remote project host moves the runtime in place; a desktop view forks into a new entry.
    const controller = new MainController(ws, platform, "remote-project");
    try {
      const dir = controller.files.dir!;
      const old = join(dir, "old.jsonl"),
        next = join(dir, "next.jsonl");
      writeFileSync(old, "");
      let pathNow = old;
      const snapshot = (): SessionSnapshot =>
        ({ session: { path: pathNow }, entries: [], projection: { nodes: [] } }) as never;
      controller.createSessionRuntime = () =>
        ({
          async open() {},
          snapshot,
          state: () => ({ sessionFile: pathNow }),
          async control(input: { action: string }) {
            if (input.action === action) {
              pathNow = next;
              writeFileSync(next, "");
            }
            return snapshot();
          },
          async close() {},
        }) as never;
      await controller.invoke("session.open", { path: old });
      const entry = controller.registry.entry(old)!;

      await controller.invoke("agent.control", { action, ...(action === "fork" ? { entryId: "n1" } : {}) });

      assert.equal(controller.registry.entry(old), undefined, "the old path no longer serves the moved runtime");
      assert.equal(controller.registry.entry(next), entry, "the entry follows the runtime's new file");
      assert.ok(controller.registry.isActive(entry), "the moved session stays in view");
    } finally {
      await controller.closeSessions();
      controller.dispose();
      rmSync(ws, { recursive: true, force: true });
    }
  });
}

test("a cached runtime that died reopens instead of surfacing its error", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const dir = controller.files.dir!;
    const path = join(dir, "dying.jsonl");
    writeFileSync(path, "");
    let builds = 0,
      broken = false,
      needsReopen = false;
    const snapshot = (): SessionSnapshot => ({ session: { path }, entries: [], projection: { nodes: [] } }) as never;
    host.createSessionRuntime = () => {
      const instance = ++builds;
      return {
        async open() {},
        snapshot: () => {
          if (instance === 1 && broken) throw new Error("runtime died");
          return snapshot();
        },
        get needsReopen() {
          return instance === 2 && needsReopen;
        },
        state: () => ({}),
        async close() {},
      } as never;
    };
    await controller.invoke("session.open", { path });
    broken = true;

    const reopened = (await controller.invoke("session.open", { path })) as SessionSnapshot;

    assert.equal(reopened.session.path, path, "the session reopens on a fresh runtime");
    assert.equal(builds, 2, "the dead cached runtime is replaced, not reused");
    needsReopen = true;
    await controller.invoke("session.open", { path });
    assert.equal(builds, 3, "a storage-failed runtime is rebuilt even if its snapshot is readable");
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a failed open never leaks a superseded winner's dead runtime error", { timeout: 15000 }, async () => {
  const ws = workspace();
  const host = new HostContext(platform);
  const controller = new MainController(ws, platform, host);
  try {
    const dir = controller.files.dir!;
    const path = join(dir, "superseded.jsonl");
    writeFileSync(path, "");
    host.createSessionRuntime = () =>
      ({
        async open() {
          throw new Error("launch failed");
        },
        snapshot: () => {
          throw new Error("runtime died");
        },
        state: () => ({}),
        async close() {},
      }) as never;
    const pending = controller.invoke("session.open", { path });
    // Simulate the interleaving the branch guards: a concurrent open wins the
    // path with a runtime that has died by the time our failed launch's catch
    // looks the entry up again.
    controller.registry.store.settled.set(path, {
      path,
      project: controller.project!,
      dir,
      lastUsed: Date.now(),
      runtime: {
        async open() {},
        snapshot: () => {
          throw new Error("runtime died");
        },
        state: () => ({}),
        async close() {},
      },
    } as never);

    const snapshot = (await pending) as SessionSnapshot;

    assert.equal(
      snapshot.session.path,
      path,
      "the failed open degrades to the read-only snapshot, not the dead winner's error",
    );
  } finally {
    await controller.closeSessions();
    controller.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a catalog change reaches the sessions that are already open", { timeout: 30000 }, async () => {
  const ws = workspace();
  const controller = new MainController(ws, platform, new HostContext(platform));
  try {
    await controller.invoke("agent.control", { action: "newSession" });
    const entry = controller.registry.entry(controller.current!.session.path)!;
    // A login or a custom model on the desktop re-sends the broker catalog; the
    // host applies it to the project runtime, which open sessions must follow.
    const catalog = {
      providers: ["faux"],
      models: [
        {
          provider: "faux",
          id: "faux-1",
          name: "Faux",
          api: "openai-completions",
          contextWindow: 1000,
          maxTokens: 100,
          cost: {},
        },
      ],
    };
    await controller.invoke("agent.control", { action: "setBrokerProviders", ...catalog });
    await controller.invoke("agent.control", { action: "setBrokerProviders", ...catalog });

    const projectModels = await controller.projectRuntime.modelRuntime();
    const entryModels = await entry.runtime!.main.modelRuntime();
    assert.ok(projectModels.getModel("faux", "faux-1"), "the project runtime registered the model");
    assert.ok(entryModels.getModel("faux", "faux-1"), "the open session sees the updated catalog");
  } finally {
    await controller.closeAll();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a custom model reaches the session that was already open", { timeout: 30000 }, async () => {
  const ws = workspace();
  const controller = new MainController(ws, platform, new HostContext(platform));
  const definition = {
    provider: "acme",
    modelId: "acme-1",
    name: "Acme 1",
    api: "openai-completions",
    baseUrl: "https://api.acme.test/v1",
    contextWindow: 1000,
    maxTokens: 100,
    apiKey: "test-key",
  };
  try {
    await controller.invoke("agent.control", { action: "newSession" });
    const entry = controller.registry.entry(controller.current!.session.path)!;
    await controller.invoke("agent.control", { action: "addCustomModel", ...definition });

    // setModel resolves in the session's own catalog copy, which the add must reach.
    const switched = (await controller.invoke("agent.control", {
      action: "setModel",
      provider: "acme",
      modelId: "acme-1",
    })) as SessionSnapshot;
    assert.equal(switched.runtime.model?.id, "acme-1", "the open session can pick the added model");

    await controller.invoke("agent.control", { action: "updateCustomModel", ...definition, contextWindow: 2000 });
    assert.equal(
      entry.runtime!.state().model?.contextWindow,
      2000,
      "a session running the updated model adopts the new definition",
    );

    await controller.invoke("agent.control", {
      action: "addCustomModels",
      ...definition,
      apiKey: "",
      models: [{ modelId: "acme-2" }, { modelId: "acme-3" }],
    });
    for (const modelId of ["acme-2", "acme-3"]) {
      const selected = (await controller.invoke("agent.control", {
        action: "setModel",
        provider: "acme",
        modelId,
      })) as SessionSnapshot;
      assert.equal(selected.runtime.model?.id, modelId, "every batch model reaches an existing session");
    }
  } finally {
    await controller.closeAll();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a junctioned project keeps one canonical history row and its running marker", { timeout: 30000 }, async () => {
  const real = workspace();
  const link = `${real}-link`;
  symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  const host = new HostContext(platform);
  const controller = new MainController(link, platform, host);
  try {
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
    injectFaux(host, faux);
    const run = await startGatedRun(controller, faux, "junction answer");
    const id = controller.current!.session.id;

    const rows = await controller.sessions();
    assert.equal(rows.length, 1, "the list carries one row per session file");
    assert.equal(rows[0]?.path, run.path, "the row spells the canonical file");
    assert.equal(rows[0]?.running, true, "the running row keeps its marker");

    await controller.invoke("session.list");
    await controller.invoke("session.open", { path: run.path });
    const group = controller.projectGroups().find((record) => record.project.path === link);
    assert.equal(group?.sessions.filter((row) => row.id === id).length, 1, "history keeps one row");
    await run.finish();
  } finally {
    await controller.closeAll();
    rmSync(link, { recursive: true, force: true });
    rmSync(real, { recursive: true, force: true });
  }
});

test("eviction never disposes an entry that became active while it was closing another", async () => {
  const project = (id: string): ProjectInfo => ({ name: id, path: `/ws/${id}` });
  const gates = new Map<string, () => void>();
  const registry = new SessionRegistry(
    new SessionStore(
      (entry) =>
        ({
          open: async () => {},
          close: () => new Promise<void>((resolve) => gates.set(entry.path, resolve)),
          snapshot: () =>
            ({ session: { path: entry.path }, entries: [], projection: { nodes: [] } }) as unknown as SessionSnapshot,
          state: () => ({ sessionFile: entry.path }),
          busy: false,
        }) as never,
    ),
    () => {},
  );
  const previousLimit = process.env.PIX_MAX_LIVE_SESSIONS;
  process.env.PIX_MAX_LIVE_SESSIONS = "64";
  const p1 = project("a"),
    p2 = project("b"),
    p3 = project("c");
  const dir = (p: ProjectInfo) => `${p.path}/.pi/sessions`;
  try {
    await registry.open(p3, dir(p3), "/ws/c/.pi/sessions/x.jsonl");
    await registry.open(p2, dir(p2), "/ws/b/.pi/sessions/b.jsonl");
    await registry.open(p1, dir(p1), "/ws/a/.pi/sessions/c.jsonl");
    await registry.open(p1, dir(p1), "/ws/a/.pi/sessions/d.jsonl");

    // Shrinking the pool queues x, b, and c for eviction in one pass.
    process.env.PIX_MAX_LIVE_SESSIONS = "1";
    const opening = registry.open(p1, dir(p1), "/ws/a/.pi/sessions/e.jsonl");
    await new Promise((resolve) => setImmediate(resolve));

    // The user switches back to p2 while x.jsonl is still closing.
    const restored = registry.viewProject(projectId(p2));
    assert.equal(restored?.path, "/ws/b/.pi/sessions/b.jsonl");

    gates.get("/ws/c/.pi/sessions/x.jsonl")?.();
    await opening;
    await new Promise((resolve) => setImmediate(resolve));
    for (const release of [...gates.values()]) release();
    await new Promise((resolve) => setImmediate(resolve));

    assert.ok(registry.entry("/ws/b/.pi/sessions/b.jsonl"), "the restored entry survives eviction");
    assert.ok(registry.isActive(restored!), "the view keeps the entry it restored");
  } finally {
    if (previousLimit === undefined) delete process.env.PIX_MAX_LIVE_SESSIONS;
    else process.env.PIX_MAX_LIVE_SESSIONS = previousLimit;
    for (const release of [...gates.values()]) release();
  }
});

test("a newly attached client replays the owner's live progress without waiting for another token", async () => {
  const ws = workspace();
  const owner = new HostContext(platform);
  const first = new MainController(ws, platform, owner);
  let second: MainController | undefined;
  const path = join(first.files.dir!, "live.jsonl");
  const snapshot = {
    session: { path },
    entries: [],
    projection: { nodes: [], messages: [], edges: [] },
    runtime: { isStreaming: true },
    graph: { id: path, epoch: "live", revision: 1, runs: [] },
  } as unknown as SessionSnapshot;
  owner.createSessionRuntime = () =>
    ({
      open: async () => snapshot,
      snapshot: () => snapshot,
      state: () => ({ sessionFile: path, isStreaming: true }),
      close: async () => {},
    }) as never;
  try {
    await first.registry.open(first.project!, first.files.dir, path);
    const progress: DesktopEvent = {
      type: "agent",
      payload: {
        type: "message_update",
        graphId: path,
        branchId: "main",
        runId: "run",
        message: { role: "assistant", content: [{ type: "text", text: "Already streamed" }] },
      },
    };
    owner.registry.entry(path)!.runtime!.emit(progress);
    first.detach();
    second = new MainController(ws, platform, owner);
    await second.registry.open(second.project!, second.files.dir, path);
    const received: unknown[] = [];
    second.onEvent((event) => {
      if (event.type === "agent") received.push(event);
    });
    await second.invoke("session.snapshot");
    assert.deepEqual(received, [progress]);
  } finally {
    first.detach();
    second?.detach();
    await owner.closeAll();
    rmSync(ws, { recursive: true, force: true });
  }
});

test(
  "host clients share runtimes while selection, explicit reads and detachment remain independent",
  { timeout: 30000 },
  async () => {
    const ws = workspace();
    const owner = new HostContext(platform);
    const a = new MainController(ws, platform, owner);
    const b = new MainController(ws, platform, owner);
    const previousLimit = process.env.PIX_MAX_LIVE_SESSIONS;
    process.env.PIX_MAX_LIVE_SESSIONS = "1";
    try {
      const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000 }] });
      injectFaux(owner, faux);
      const run = await startGatedRun(a, faux, "survived client detach");
      await b.invoke("session.open", { path: run.path });
      assert.equal(a.registry.entry(run.path)?.runtime, b.registry.entry(run.path)?.runtime);
      await b.invoke("agent.control", { action: "newSession" });
      const bPath = b.current!.session.path;
      assert.equal(a.current?.session.path, run.path);
      const explicit = (await b.invoke("session.snapshot", undefined, run.path)) as SessionSnapshot;
      assert.equal(explicit.session.path, run.path);
      assert.equal(b.current?.session.path, bPath, "targeted reads do not select their target");
      a.detach();
      assert.equal(owner.registry.entry(run.path)?.runtime?.busy, true);
      await run.finish();
      await b.invoke("session.open", { path: run.path });
      assert.ok(JSON.stringify(b.current).includes("survived client detach"));
      const clone = (await b.invoke("agent.control", { action: "clone" })) as SessionSnapshot;
      assert.notEqual(clone.session.path, run.path);
      assert.ok(owner.registry.entry(run.path)?.runtime, "cloning leaves the source runtime and lock intact");
      assert.ok(JSON.stringify(clone).includes("survived client detach"));
      // An idle session being viewed by another client must survive LRU eviction.
      const c = new MainController(ws, platform, owner);
      try {
        await c.invoke("session.open", { path: run.path });
        for (let i = 0; i < 4; i++) await b.invoke("agent.control", { action: "newSession" });
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(c.registry.entry(run.path)?.runtime);
        assert.equal(c.current?.session.path, run.path);
      } finally {
        c.detach();
      }
    } finally {
      a.detach();
      b.detach();
      await owner.closeAll();
      if (previousLimit === undefined) delete process.env.PIX_MAX_LIVE_SESSIONS;
      else process.env.PIX_MAX_LIVE_SESSIONS = previousLimit;
      rmSync(ws, { recursive: true, force: true });
    }
  },
);
