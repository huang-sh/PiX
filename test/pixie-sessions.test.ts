import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPixieRoutes } from "../src/core/pixie/pixie-routes.js";
import { PixieRuntime } from "../src/core/pixie/pixie-runtime.js";
import { canonicalPath, pixAgentDir, pixieSessionDirs, pixieWorkspace } from "../src/core/paths.js";
import { MAX_PIXIE_SOUL_BYTES, pixieSoulPath } from "../src/core/pixie/pixie-soul.js";
import type { DesktopEvent, PixieSettings, SessionSnapshot } from "../src/shared/types.js";

const line = (value: unknown) => JSON.stringify(value) + "\n";
const sessionFile = (id: string, text: string) =>
  line({ type: "session", version: 3, id, cwd: pixieWorkspace(), timestamp: "2026-01-01T00:00:00.000Z" }) +
  line({ type: "custom", id: `${id}-owner`, parentId: null, customType: "pixie.owner", data: {} }) +
  line({
    type: "message",
    id: `${id}-m1`,
    parentId: `${id}-owner`,
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "user", content: text, timestamp: 1 },
  });

/** A runtime whose subprocess is mocked out: no boot, no monitor, scripted RPC. */
function fixture(
  t: TestContext,
  files: Array<{ name: string; id: string; text: string; modified: Date }>,
  settings: () => PixieSettings = () => ({}),
) {
  const previous = process.env.PIX_HOME;
  const home = mkdtempSync(join(tmpdir(), "pix-pixie-sessions-"));
  process.env.PIX_HOME = home;
  const dir = join(pixieWorkspace(), "sessions");
  mkdirSync(dir, { recursive: true });
  const paths = new Map<string, string>();
  for (const file of files) {
    const path = join(dir, file.name);
    writeFileSync(path, sessionFile(file.id, file.text));
    utimesSync(path, file.modified, file.modified);
    paths.set(file.id, path);
  }
  const events: DesktopEvent[] = [];
  const runtime = new PixieRuntime((event) => events.push(event), settings);
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  t.mock.method(runtime as any, "startMonitoring", () => {});
  t.mock.method(runtime as any, "startAgent", async () => {});
  return { runtime, events, paths, dir, home };
}

test("sessions lists conversations newest first and marks the live one", async (t) => {
  const { runtime, paths } = fixture(t, [
    { name: "older.jsonl", id: "older", text: "older prompt", modified: new Date("2026-01-01T00:00:00Z") },
    { name: "newer.jsonl", id: "newer", text: "newer prompt", modified: new Date("2026-01-02T00:00:00Z") },
  ]);
  // Without a live process there is nothing to mark active.
  assert.deepEqual(
    (await runtime.sessions()).map((row) => [row.id, row.active]),
    [
      ["newer", undefined],
      ["older", undefined],
    ],
  );
  assert.equal((await runtime.sessions())[0]!.firstMessage, "newer prompt");

  // A live process marks its own session file.
  const requests: unknown[][] = [];
  Object.defineProperty(runtime["rpc"], "running", { get: () => true });
  t.mock.method(runtime["rpc"], "request", async (input: { type: string }, timeout?: number) => {
    requests.push([input, timeout]);
    return input.type === "get_state" ? { sessionFile: paths.get("older") } : {};
  });
  const rows = await runtime.sessions();
  // The listing degrades to unmarked rows quickly when the subprocess wedges.
  assert.deepEqual(requests, [[{ type: "get_state" }, 2_000]]);
  assert.equal(rows.find((row) => row.id === "older")!.active, true);
  assert.equal(rows.find((row) => row.id === "newer")!.active, undefined);
});

test("switchSession repoints the runtime at a listed conversation", async (t) => {
  const { runtime, paths, events } = fixture(t, [
    { name: "a.jsonl", id: "aaaa1111", text: "first prompt", modified: new Date("2026-01-01T00:00:00Z") },
  ]);
  const marker = {
    session: { path: paths.get("aaaa1111")! },
    entries: [],
    projection: { messages: [], nodes: [] },
    runtime: {},
  };
  t.mock.method(runtime as any, "snapshot", async () => marker);
  const requests: unknown[] = [];
  Object.defineProperty(runtime["rpc"], "running", { get: () => true });
  t.mock.method(runtime["rpc"], "request", async (input: unknown) => {
    requests.push(input);
    return {};
  });

  assert.equal(await runtime.switchSession(paths.get("aaaa1111")!), marker);
  assert.deepEqual(requests, [{ type: "switch_session", sessionPath: paths.get("aaaa1111") }]);
  // Every attached surface follows the switch, not just the caller.
  assert.deepEqual(events, [{ type: "pixie", payload: { type: "snapshot", payload: marker } }]);
  assert.equal(runtime.busy, false);
});

test("returning to the restored conversation's project keeps the same chat and restores its tools", async (t) => {
  const { runtime, paths, events } = fixture(t, [
    { name: "a.jsonl", id: "a-chat", text: "first prompt", modified: new Date("2026-01-01T00:00:00Z") },
  ]);
  const path = paths.get("a-chat")!;
  runtime.selectProject({ name: "B", path: "/b" }, { memory: async () => "" });
  Object.defineProperty(runtime["rpc"], "running", { get: () => true });
  const requests: string[] = [];
  let active = "a-chat";
  t.mock.method(runtime["rpc"], "request", async ({ type }: { type: string }) => {
    requests.push(type);
    if (type === "new_session") active = "new-chat";
    if (type === "get_entries")
      return {
        entries:
          active === "a-chat"
            ? [
                {
                  type: "message",
                  id: "system",
                  parentId: null,
                  timestamp: "2026-01-01T00:00:00.000Z",
                  message: {
                    role: "system",
                    content: "",
                    timestamp: 0,
                    sections: { project_host: "<project_host>\nlocal\n</project_host>", cwd: "<cwd>\n/a\n</cwd>" },
                  },
                },
              ]
            : [],
      };
    return { sessionId: active, sessionFile: path };
  });
  assert.ok((await runtime.switchSession(path)).toolWarning);

  runtime.selectProject({ name: "C", path: "/c" }, { memory: async () => "", switched: true, viewChange: true });
  const unmatched = await runtime.ensure();
  assert.equal(unmatched.session.id, "a-chat");
  assert.ok(unmatched.toolWarning);

  runtime.selectProject({ name: "A", path: "/a" }, { memory: async () => "", switched: true, viewChange: true });
  const restored = await runtime.ensure();
  assert.equal(restored.session.id, "a-chat");
  assert.equal(restored.toolWarning, undefined);
  assert.ok(!requests.includes("new_session"));
  assert.deepEqual(events.at(-1), { type: "pixie", payload: { type: "snapshot", payload: restored } });

  runtime.selectProject({ name: "B", path: "/b" }, { memory: async () => "", switched: true, viewChange: true });
  assert.equal((await runtime.ensure()).session.id, "new-chat");
});

test("a busy Pixie defers host changes and opens only the final project's session", async (t) => {
  let currentSettings: PixieSettings = { skills: { enabled: true } };
  const { runtime, events } = fixture(t, [], () => currentSettings);
  const path = "/srv/project";
  const select = (host: string) =>
    runtime.selectProject(
      { name: "project", path, remote: { kind: "ssh", host } },
      { memory: async () => `Archive on ${host}` },
    );
  select("first");
  Object.defineProperty(runtime["rpc"], "running", { get: () => true });
  const requests: string[] = [];
  t.mock.method(runtime["rpc"], "request", async ({ type }: { type: string }) => {
    requests.push(type);
    return type === "get_entries" ? { entries: [] } : { sessionId: "new" };
  });
  runtime["sending"] = true;
  select("second");
  currentSettings = { skills: { enabled: false, outputStyle: "brief" } };
  select("third");
  await assert.rejects(runtime.ensure(), /previous project's turn/);
  assert.deepEqual(requests, []);
  runtime["sending"] = false;
  await runtime["checkTasks"]();
  assert.equal(requests.filter((type) => type === "new_session").length, 1);
  assert.equal(events.filter((event) => event.type === "pixie").length, 1);
  const preview = await runtime.promptPreview();
  assert.deepEqual(await runtime["rpc"]["platform"].projectContext?.(), {
    systemPrompt: preview.slice(0, preview.indexOf("\n\n<soul_onboarding>")),
    cwd: path,
    host: "ssh:third",
    memory: "Archive on third",
    soul: { kind: "missing", path: pixieSoulPath(pixAgentDir()) },
    skills: { enabled: false, outputStyle: "brief" },
  });
});

test("a remote project uses the local Pixie profile SOUL.md", async (t) => {
  const { runtime } = fixture(t, []);
  const soulPath = pixieSoulPath(pixAgentDir());
  mkdirSync(pixieWorkspace(), { recursive: true });
  writeFileSync(soulPath, "Use the local Pixie profile.");
  const projectPath = "/srv/project";
  runtime.selectProject(
    { name: "project", path: projectPath, remote: { kind: "ssh", host: "build-host" } },
    { memory: async () => "Remote archive" },
  );

  const context = await runtime["rpc"]["platform"].projectContext?.();
  assert.equal(context?.cwd, projectPath);
  assert.equal(context?.host, "ssh:build-host");
  assert.equal(context?.memory, "Remote archive");
  assert.deepEqual(context?.soul, {
    kind: "ready",
    snapshot: { path: soulPath, text: "Use the local Pixie profile." },
  });
  assert.match(await runtime.promptPreview(), /Use the local Pixie profile/);
  assert.ok(soulPath.startsWith(pixieWorkspace()));
  assert.ok(!soulPath.startsWith(projectPath), "remote project paths do not own Pixie's SOUL.md");

  writeFileSync(soulPath, "x".repeat(MAX_PIXIE_SOUL_BYTES + 1));
  await assert.rejects(() => runtime["rpc"]["platform"].projectContext!(), /SOUL file exceeds the 32768-byte limit/);
});

test("another window's project change waits for the active turn and rejects a stale follow-up", async (t) => {
  const { runtime, events } = fixture(t, []);
  const a = {},
    b = {};
  runtime.selectProject({ name: "A", path: "/a" }, { memory: async () => "A", view: a });
  Object.defineProperty(runtime["rpc"], "running", { get: () => true });
  const requests: string[] = [];
  t.mock.method(runtime["rpc"], "request", async ({ type }: { type: string }) => {
    requests.push(type);
    return type === "get_entries" ? { entries: [] } : { sessionId: "b-chat" };
  });
  runtime["sending"] = true;
  runtime.selectProject(
    { name: "B", path: "/b" },
    { memory: async () => "B", view: b, switched: true, viewChange: true },
  );
  assert.equal((await runtime["rpc"]["platform"].projectContext?.())?.cwd, "/a");
  runtime["sending"] = false;
  await runtime["checkTasks"]();
  await runtime.ensure();
  assert.ok(events.some((event) => event.type === "pixie" && (event.payload as { type: string }).type === "snapshot"));
  assert.equal((await runtime["rpc"]["platform"].projectContext?.())?.cwd, "/b");
  await assert.rejects(runtime.send({ text: "follow-up", expectedSessionId: "a-chat" }), /conversation changed/);
  assert.ok(!requests.includes("prompt"));
});

test("Pixie activity identifies its worker's conversation before a switch snapshot is ready", async (t) => {
  const { runtime, events } = fixture(t, []);
  const rpc = runtime["rpc"];
  Object.defineProperty(rpc, "running", { get: () => true });
  t.mock.method(rpc, "request", async ({ type }: { type: string }) => {
    if (type === "get_state") return { sessionId: "A", model: { provider: "faux", id: "first" } };
    if (type === "get_entries") return { entries: [] };
    if (type === "prompt") {
      runtime["onWireEvent"](rpc, { type: "agent_start" });
      runtime["onWireEvent"](rpc, { type: "agent_settled" });
    }
    return {};
  });
  await runtime.send({ expectedSessionId: "A", text: "first" });
  const owners = events.flatMap((event) =>
    event.type === "pixie" && event.payload.type === "agent" ? [event.payload.conversationId] : [],
  );
  assert.deepEqual(owners, ["A", "A"]);
});

test("Pixie tags all passes and live snapshots of one prompt with the same identity, but not the next prompt", async (t) => {
  const { runtime, events } = fixture(t, []);
  const rpc = runtime["rpc"];
  const reads: SessionSnapshot[] = [];
  Object.defineProperty(rpc, "running", { get: () => true });
  t.mock.method(rpc, "request", async ({ type }: { type: string }) => {
    if (type === "get_state") return { sessionId: "A", model: { provider: "faux", id: "first" } };
    if (type === "get_entries") return { entries: [] };
    if (type === "prompt") {
      runtime["onWireEvent"](rpc, { type: "agent_start" });
      reads.push(await runtime["snapshot"](rpc));
      runtime["onWireEvent"](rpc, { type: "agent_start" });
      runtime["onWireEvent"](rpc, { type: "agent_settled" });
    }
    return {};
  });
  for (const text of ["first", "second"]) await runtime.send({ expectedSessionId: "A", text });
  const [first, second] = reads.map((read) => read.pixieTurnId);
  assert.ok(first && second);
  assert.notEqual(first, second);
  const ids = events.flatMap((event) =>
    event.type === "pixie" && event.payload.type === "agent" ? [event.payload.pixieTurnId] : [],
  );
  assert.deepEqual(ids, [first, first, first, second, second, second]);
});

function liveChats(t: TestContext) {
  const { runtime, events, paths } = fixture(
    t,
    ["A", "B"].map((id) => ({ name: `${id}.jsonl`, id, text: id, modified: new Date() })),
  );
  const workers = { A: runtime["rpc"], B: runtime["createRpc"]() };
  for (const [id, rpc] of Object.entries(workers)) {
    const path = paths.get(id)!;
    runtime["sessionWorkers"].set(canonicalPath(path), rpc);
    runtime["turn"](rpc).source = { id: `turn-${id}`, sessionId: id, text: id };
    Object.defineProperty(rpc, "running", { get: () => true });
    t.mock.method(rpc, "request", async ({ type }: { type: string }) =>
      type === "get_state" ? { sessionId: id, sessionFile: path, isStreaming: true } : { entries: [] },
    );
  }
  const delta = (id: "A" | "B", text: string, index = 0) =>
    runtime["onWireEvent"](workers[id], {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: index, delta: text },
    });
  const updates = () =>
    events.flatMap((event) => {
      if (event.type !== "pixie" || event.payload.type !== "agent") return [];
      const { conversationId, pixieTurnId, payload } = event.payload;
      const update = payload as { type: string; message: { content: { text: string }[] } };
      return update.type === "message_update"
        ? [[conversationId, pixieTurnId, update.message.content.map((part) => part.text).join("")]]
        : [];
    });
  return { runtime, workers, delta, updates, open: (id: string) => runtime.switchSession(paths.get(id)!) };
}

test("adopting a paused worker shows its background prefix without another token or a message end", async (t) => {
  const { delta, updates, open } = liveChats(t);
  delta("B", "prefix");
  assert.deepEqual(updates(), []);
  await open("B");
  assert.deepEqual(updates(), [["B", "turn-B", "prefix"]]);
  delta("B", " next");
  assert.deepEqual(updates().at(-1), ["B", "turn-B", "prefix next"]);
});

test("a resumed response includes the hidden middle exactly once even when progress races history", async (t) => {
  const { runtime, workers, delta, updates, open } = liveChats(t);
  delta("A", "first");
  await open("B");
  delta("A", " middle");
  delta("B", "unrelated");
  assert.deepEqual(updates(), [
    ["A", "turn-A", "first"],
    ["B", "turn-B", "unrelated"],
  ]);
  const request = workers.A.request.bind(workers.A);
  t.mock.method(workers.A, "request", async (input: Parameters<typeof request>[0]) => {
    const result = await request(input);
    if (input.type === "get_entries") delta("A", " last", 1);
    return result;
  });
  await open("A");
  assert.equal(runtime["rpc"], workers.A);
  assert.deepEqual(updates().at(-1), ["A", "turn-A", "first middle last"]);
  assert.equal(updates().filter((x) => x[2] === "first middle last").length, 1);
});

test("background message boundaries and settlement retire the live text before adoption", async (t) => {
  const { runtime, workers, delta, updates, open } = liveChats(t);
  delta("B", "done");
  for (const type of ["message_end", "message_start"])
    runtime["onWireEvent"](workers.B, { type, message: { role: "assistant" } });
  delta("B", "current");
  await open("B");
  assert.deepEqual(updates(), [["B", "turn-B", "current"]]);
  await open("A");
  runtime["onWireEvent"](workers.B, { type: "agent_settled" });
  await open("B");
  assert.equal(updates().length, 1);
});

test("Pixie orders snapshots by the start of the read, not by when history finishes loading", async (t) => {
  const { runtime } = fixture(t, []);
  let release!: (history: { entries: [] }) => void;
  const slow = new Promise<{ entries: [] }>((resolve) => (release = resolve));
  let count = 0;
  t.mock.method(runtime["rpc"], "request", async ({ type }: { type: string }) => {
    if (type === "get_state") return { sessionId: "A" };
    return ++count === 1 ? slow : { entries: [] };
  });
  const first = runtime["snapshot"]();
  const newer = await runtime["snapshot"]();
  release({ entries: [] });
  const start = (await first).pixieOrder;
  const end = newer.pixieOrder;
  assert.ok(start && end);
  assert.equal(start.source, end.source);
  assert.ok(start.sequence < end.sequence);
});

test("a send that finishes after switching conversations cannot publish its old snapshot", async (t) => {
  const { runtime, events } = fixture(t, []);
  const sender = runtime["rpc"];
  const settled = {
    session: { id: "a-chat" },
    entries: [],
    projection: { messages: [], nodes: [] },
    runtime: { isStreaming: false },
  } as unknown as SessionSnapshot;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const admitted = new Promise<void>((resolve) => (started = resolve));
  t.mock.method(runtime, "ensure", async () => settled);
  t.mock.method(runtime as any, "snapshot", async () => settled);
  t.mock.method(sender, "request", async ({ type }: { type: string }) => {
    if (type === "get_state") return { sessionId: "a-chat", model: { provider: "faux", id: "first" } };
    if (type === "prompt") {
      started();
      await held;
      runtime["onWireEvent"](sender, { type: "agent_settled" });
    }
    return {};
  });
  const sending = runtime.send({ text: "Finish in A" });
  await admitted;
  runtime["rpc"] = runtime["createRpc"]();
  events.length = 0;
  release();
  assert.equal(await sending, settled, "the original caller still receives its own result");
  assert.deepEqual(events, [
    { type: "pixie", payload: { type: "sessionsChanged", payload: { conversationId: "a-chat" } } },
  ]);
});

test("listings follow file changes: edited summaries re-read, deleted files dropped", async (t) => {
  const { runtime, paths, dir } = fixture(t, [
    { name: "a.jsonl", id: "aaaa1111", text: "first prompt", modified: new Date("2026-01-01T00:00:00Z") },
  ]);
  assert.deepEqual(
    (await runtime.sessions()).map((row) => row.firstMessage),
    ["first prompt"],
  );

  // A rewrite with a newer mtime must invalidate the cached summary.
  const later = new Date("2026-01-03T00:00:00Z");
  writeFileSync(paths.get("aaaa1111")!, sessionFile("aaaa1111", "rewritten prompt"));
  utimesSync(paths.get("aaaa1111")!, later, later);
  const edited = await runtime.sessions();
  assert.equal(edited[0]!.firstMessage, "rewritten prompt");
  assert.equal(edited[0]!.modified, later.toISOString());

  // A second file appears; deleting the first leaves only the survivor.
  const newest = new Date("2026-01-04T00:00:00Z");
  const second = join(dir, "b.jsonl");
  writeFileSync(second, sessionFile("bbbb2222", "second prompt"));
  utimesSync(second, newest, newest);
  assert.deepEqual(
    (await runtime.sessions()).map((row) => row.id),
    ["bbbb2222", "aaaa1111"],
  );
  rmSync(paths.get("aaaa1111")!);
  assert.deepEqual(
    (await runtime.sessions()).map((row) => row.id),
    ["bbbb2222"],
  );
});

test("switchSession refuses outside files but moves a busy conversation to the background", async (t) => {
  const { runtime, paths } = fixture(t, [
    { name: "a.jsonl", id: "aaaa1111", text: "first prompt", modified: new Date("2026-01-01T00:00:00Z") },
  ]);
  await assert.rejects(runtime.switchSession(join(tmpdir(), "elsewhere.jsonl")), /Not a saved Pixie conversation/);
  const original = runtime["rpc"];
  runtime["turnTiming"] = { promptAt: Date.now() };
  const marker = {
    session: { id: "aaaa1111", path: paths.get("aaaa1111")! },
    entries: [],
    projection: { messages: [], nodes: [] },
    runtime: { isStreaming: false },
  };
  t.mock.method(runtime as any, "snapshot", async () => marker);

  assert.equal(await runtime.switchSession(paths.get("aaaa1111")!), marker);
  assert.notEqual(runtime["rpc"], original);
  assert.equal(runtime["turns"].get(original)?.timing?.promptAt !== undefined, true);
  assert.equal(runtime.busy, false);
});

/** The sections a conversation's prompt recorded for its project. */
const recorded = (id: string, cwd: string, host: string) =>
  line({
    type: "message",
    id: `${id}-prompt`,
    parentId: null,
    timestamp: "2026-01-01T00:00:02.000Z",
    message: {
      role: "system",
      timestamp: 0,
      sections: {
        cwd: `<cwd>\n${cwd}\n</cwd>`,
        project_host: `<project_host>\n${host}\n</project_host>`,
      },
    },
  });

test("stop targets only the selected worker while close stops every held worker", async (t) => {
  const { runtime } = fixture(t, []);
  const a = runtime["rpc"];
  const b = runtime["createRpc"]();
  for (const rpc of [a, b]) Object.defineProperty(rpc, "running", { get: () => true });
  const requests = new Map([
    [a, [] as string[]],
    [b, [] as string[]],
  ]);
  const stopped = new Set<typeof a>();
  for (const rpc of [a, b]) {
    t.mock.method(rpc, "request", async ({ type }: { type: string }) => {
      requests.get(rpc)!.push(type);
      return {};
    });
    t.mock.method(rpc, "write", () => {});
    t.mock.method(rpc, "stop", async () => {
      stopped.add(rpc);
    });
  }
  runtime["sessionWorkers"].set("/a", a);
  runtime["sessionWorkers"].set("/b", b);
  runtime["followUp"] = {
    tasks: [],
    path: "/a",
    rpc: a,
    barrier: Promise.resolve(),
    releaseBarrier: () => {},
    created: true,
    adopted: true,
  };

  await runtime.stop();
  assert.deepEqual(requests.get(a), ["abort"]);
  assert.deepEqual(requests.get(b), []);
  assert.equal(stopped.size, 0);

  await runtime.close();
  assert.deepEqual(stopped, new Set([a, b]));
});

test("sessions name each conversation's recorded project and flag the ones from elsewhere", async (t) => {
  const modified = {
    remote: new Date("2026-01-01T00:00:00Z"),
    bare: new Date("2026-01-01T12:00:00Z"),
    own: new Date("2026-01-02T00:00:00Z"),
    other: new Date("2026-01-03T00:00:00Z"),
  };
  const { runtime, paths } = fixture(
    t,
    Object.entries(modified).map(([id, date]) => ({ name: `${id}.jsonl`, id, text: `${id} prompt`, modified: date })),
  );
  const prompts: Array<[string, string, string]> = [
    ["remote", "/srv/app", "wsl:Ubuntu"],
    ["bare", pixieWorkspace(), "none"],
    ["own", "/work/app", "local"],
    ["other", "/elsewhere/app", "local"],
  ];
  for (const [id, cwd, host] of prompts) {
    appendFileSync(paths.get(id)!, recorded(id, cwd, host));
    utimesSync(paths.get(id)!, modified[id as keyof typeof modified], modified[id as keyof typeof modified]);
  }

  // The project in view decides which conversations are its own; a prompt
  // recorded without a project names none.
  runtime.selectProject({ name: "app", path: "/work/app" }, { memory: async () => "" });
  assert.deepEqual(
    (await runtime.sessions()).map((row) => [row.id, row.project, row.foreign]),
    [
      ["other", { id: "local:/elsewhere/app", name: "app", cwd: "/elsewhere/app" }, true],
      ["own", { id: "local:/work/app", name: "app", cwd: "/work/app" }, undefined],
      ["bare", undefined, true],
      ["remote", { id: "wsl:Ubuntu:/srv/app", name: "app", cwd: "/srv/app" }, true],
    ],
  );
  // The files did not change between listings, only the project in view did.
  runtime.selectProject(null, { memory: async () => "" });
  assert.deepEqual(
    (await runtime.sessions()).map((row) => [row.id, row.foreign]),
    [
      ["other", true],
      ["own", true],
      ["bare", undefined],
      ["remote", true],
    ],
  );
});

test("renameSession names the conversation the worker holds through it, and an idle one on disk", async (t) => {
  const { runtime, paths, events } = fixture(t, [
    { name: "live.jsonl", id: "live", text: "live prompt", modified: new Date("2026-01-01T00:00:00Z") },
    { name: "idle.jsonl", id: "idle", text: "idle prompt", modified: new Date("2026-01-02T00:00:00Z") },
  ]);
  const renamed = { session: { path: paths.get("live")!, name: "Named live" } };
  Object.defineProperty(runtime["rpc"], "running", { get: () => true });
  const requests: unknown[] = [];
  t.mock.method(runtime["rpc"], "request", async (input: { type: string }) => {
    requests.push(input);
    return input.type === "get_state" ? { sessionFile: paths.get("live"), sessionId: "live" } : {};
  });
  t.mock.method(runtime as any, "snapshot", async () => renamed);

  // The worker names the conversation it holds, and every surface follows.
  assert.equal(await runtime.renameSession(paths.get("live")!, "  Named\nlive  "), renamed);
  assert.deepEqual(requests, [{ type: "get_state" }, { type: "set_session_name", name: "Named live" }]);
  assert.deepEqual(events, [{ type: "pixie", payload: { type: "snapshot", payload: renamed } }]);

  // An idle file gets the rename appended, where the next listing reads it.
  assert.equal(await runtime.renameSession(paths.get("idle")!, "Named idle"), undefined);
  assert.deepEqual(requests.slice(2), [{ type: "get_state" }]);
  assert.deepEqual(Object.fromEntries((await runtime.sessions()).map((row) => [row.id, row.name])), {
    live: undefined,
    idle: "Named idle",
  });
  assert.equal(runtime.busy, false);

  await assert.rejects(runtime.renameSession(paths.get("idle")!, " \n "), /cannot be empty/);
  await assert.rejects(
    runtime.renameSession(join(tmpdir(), "elsewhere.jsonl"), "Name"),
    /Not a saved Pixie conversation/,
  );
  runtime["lifecycle"] = true;
  await assert.rejects(runtime.renameSession(paths.get("idle")!, "Name"), /changing conversations/);
  runtime["lifecycle"] = false;
  runtime["followUp"] = {
    tasks: [],
    path: paths.get("idle")!,
    barrier: Promise.resolve(),
    releaseBarrier: () => {},
    created: false,
    adopted: false,
  };
  await assert.rejects(runtime.renameSession(paths.get("idle")!, "Name"), /finishing a task in that conversation/);
  runtime["followUp"] = undefined;
});

test("deleteSession leaves another conversation's foreground turn and selection intact", async (t) => {
  const { runtime, paths, events } = fixture(t, [
    { name: "a.jsonl", id: "a", text: "live", modified: new Date() },
    { name: "b.jsonl", id: "b", text: "idle", modified: new Date() },
  ]);
  const a = paths.get("a")!;
  const b = paths.get("b")!;
  const pointer = join(pixieWorkspace(), "last-conversation");
  writeFileSync(pointer, a);
  const worker = runtime["rpc"];
  Object.defineProperty(worker, "running", { get: () => true });
  t.mock.method(worker, "request", async ({ type }: { type: string }) => {
    assert.equal(type, "get_state");
    return { sessionId: "a", sessionFile: a };
  });

  runtime.sending = true;
  await assert.rejects(runtime.deleteSession(a), /Stop Pixie/);
  runtime.source = { id: "turn", sessionId: "a", sessionFile: a, text: "live" };
  runtime.turnTiming = { promptAt: Date.now() };
  assert.equal(await runtime.deleteSession(b), undefined);
  assert.equal(existsSync(b), false);
  assert.equal(readFileSync(pointer, "utf8"), a);
  assert.equal(runtime["rpc"], worker);
  assert.equal(runtime.busy, true);
  assert.deepEqual(events, []);
  await assert.rejects(runtime.deleteSession(a), /Stop Pixie/);

  runtime["rpc"] = runtime["createRpc"]();
  assert.equal(runtime.busy, false);
  await assert.rejects(runtime.deleteSession(a), /Stop Pixie/);
  await assert.rejects(runtime.clearHistory(), /Stop Pixie/);
  assert.equal(existsSync(a), true);
});

test("deleteSession refuses an active worker even outside a tracked turn", async (t) => {
  const { runtime, paths } = fixture(t, [{ name: "a.jsonl", id: "a", text: "live", modified: new Date() }]);
  const path = paths.get("a")!;
  Object.defineProperty(runtime["rpc"], "running", { get: () => true });
  let state = {};
  t.mock.method(runtime["rpc"], "request", async () => ({ sessionId: "a", sessionFile: path, ...state }));
  for (state of [{ isStreaming: true }, { isCompacting: true }, { pendingMessageCount: 1 }]) {
    await assert.rejects(runtime.deleteSession(path), /Stop Pixie/);
  }
  assert.equal(existsSync(path), true);
});

for (const change of ["different id", "identical copy", "unchanged"]) {
  test(`deleteSession keeps the original target across startup: ${change}`, async (t) => {
    const { runtime, paths } = fixture(t, [{ name: "b.jsonl", id: "b", text: "saved", modified: new Date() }]);
    const path = paths.get("b")!;
    const id = change === "different id" ? "c" : "b";
    const contents = sessionFile(id, "saved");
    writeFileSync(path + ".canvas", "binding");
    runtime.tasks.addCanvas(id, { projectId: "local:/one", sessionPath: "/one/task" });
    t.mock.method(runtime as any, "snapshot", async () => ({ session: { id: "a", path: "" }, entries: [] }));
    const startup = runtime.ensure(true);
    runtime.sending = true;
    const deleting = runtime.deleteSession(path);
    assert.ok(runtime["starting"]);
    if (change !== "unchanged") {
      writeFileSync(path + ".new", contents);
      renameSync(path + ".new", path);
      await assert.rejects(deleting, /changed/);
      assert.equal(readFileSync(path, "utf8"), contents);
      assert.equal(readFileSync(path + ".canvas", "utf8"), "binding");
      assert.ok(runtime.tasks.ownsCanvas(id, "local:/one", "/one/task"));
    } else {
      await deleting;
      assert.equal(existsSync(path), false);
    }
    assert.equal((await startup).session.id, "a");
    assert.ok(runtime.sending);
  });
}

test("deleteSession binds desktop approval to the listed file even across refresh and project changes", async (t) => {
  const { runtime, paths } = fixture(t, [{ name: "b.jsonl", id: "b", text: "saved", modified: new Date() }]);
  const path = paths.get("b")!;
  const view = {
    pixie: runtime,
    project: { name: "one", path: "/one" },
    library: { marks: () => ({ pinned: [], archivedSessions: [] }) },
    settings: { bundle: () => ({ app: { confirmDestructiveActions: true } }) },
  };
  const routes = createPixieRoutes(view as unknown as Parameters<typeof createPixieRoutes>[0]);
  const list = async () => (await routes["pixie.sessions"]()).sessions[0]!;
  const remove = (deleteToken: string) => routes["pixie.delete"]({ path, confirmed: true, deleteToken });
  const first = await list();
  assert.ok(first.deleteToken);
  assert.equal((await list()).deleteToken, first.deleteToken);
  view.project = { name: "two", path: "/two" };
  await assert.rejects(remove(first.deleteToken), /changed/);
  const current = await list();
  writeFileSync(path + ".new", readFileSync(path));
  renameSync(path + ".new", path);
  await assert.rejects(remove(current.deleteToken!), /changed/);
  const refreshed = await list();
  assert.notEqual(refreshed.deleteToken, current.deleteToken);
  await assert.rejects(remove(current.deleteToken!), /changed/);
  writeFileSync(path + ".new", sessionFile("c", "replacement"));
  renameSync(path + ".new", path);
  await assert.rejects(remove(refreshed.deleteToken!), /changed/);
  assert.equal(readFileSync(path, "utf8"), sessionFile("c", "replacement"));
  const replacement = await list();
  assert.equal(replacement.id, "c");
  await remove(replacement.deleteToken!);
  assert.equal(existsSync(path), false);
});

test("deleteSession keeps the original target across host confirmation", async (t) => {
  const { runtime, paths } = fixture(t, [{ name: "b.jsonl", id: "b", text: "saved", modified: new Date() }]);
  const path = paths.get("b")!;
  let approve = false;
  const remove = createPixieRoutes({
    pixie: runtime,
    settings: { bundle: () => ({ app: { confirmDestructiveActions: true } }) },
    platform: { confirm: async () => approve },
  } as unknown as Parameters<typeof createPixieRoutes>[0])["pixie.delete"];
  assert.deepEqual(await remove({ path }), { cancelled: true });
  assert.ok(existsSync(path));
  approve = true;
  const deleting = remove({ path });
  writeFileSync(path + ".new", sessionFile("c", "replacement"));
  renameSync(path + ".new", path);
  await assert.rejects(deleting, /changed/);
  assert.equal(readFileSync(path, "utf8"), sessionFile("c", "replacement"));
});

for (const phase of ["confirmation", "worker lookup", "worker stop"]) {
  test(`deleteSession rejects a host request when its view changes project during ${phase}`, async (t) => {
    const { runtime, paths } = fixture(t, [{ name: "b.jsonl", id: "b", text: "saved", modified: new Date() }]);
    const path = paths.get("b")!;
    writeFileSync(path + ".canvas", "binding");
    runtime.tasks.addCanvas("b", { projectId: "local:/one", sessionPath: "/one/task" });
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>((resolve) => (entered = resolve));
    const pause = new Promise<void>((resolve) => (release = resolve));
    const hold = () => {
      entered();
      return pause;
    };
    const confirm = t.mock.fn(async () => {
      if (phase === "confirmation") await hold();
      return true;
    });
    const view = {
      pixie: runtime,
      project: { name: "one", path: "/one" },
      settings: { bundle: () => ({ app: { confirmDestructiveActions: true } }) },
      platform: { confirm },
    };
    const worker = runtime["createRpc"]();
    Object.defineProperty(worker, "running", { get: () => true });
    const lookup = t.mock.method(worker, "request", async () => {
      if (phase === "worker lookup") await hold();
      return { sessionId: "b", sessionFile: path };
    });
    const stop = t.mock.method(worker, "stop", async () => {
      if (phase === "worker stop") await hold();
    });
    const routes = createPixieRoutes(view as unknown as Parameters<typeof createPixieRoutes>[0]);
    const deleting = routes["pixie.delete"]({ path });
    await waiting;
    view.project = { name: "two", path: "/two" };
    release();
    await assert.rejects(deleting, /project changed/);
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(lookup.mock.callCount(), phase === "confirmation" ? 0 : 1);
    assert.equal(stop.mock.callCount(), phase === "worker stop" ? 1 : 0);
    assert.ok(existsSync(path));
    assert.equal(readFileSync(path + ".canvas", "utf8"), "binding");
    assert.ok(runtime.tasks.ownsCanvas("b", "local:/one", "/one/task"));
    assert.equal(runtime.busy, false);
  });
}

for (const change of ["canvas owner", "different id", "same id", "project rewrite", "replacement during stop"]) {
  test(`deleteSession preserves changed files and records: ${change}`, async (t) => {
    const { runtime, paths } = fixture(t, [{ name: "b.jsonl", id: "b", text: "original", modified: new Date() }]);
    const path = paths.get("b")!;
    appendFileSync(path, recorded("b", "/one", "local"));
    const original = readFileSync(path, "utf8");
    const pointer = join(pixieWorkspace(), "last-conversation");
    writeFileSync(pointer, path);
    writeFileSync(path + ".canvas", "binding");
    runtime.tasks.addCanvas("b", { projectId: "local:/one", sessionPath: "/one/task" });
    let replacement = original;
    if (change === "canvas owner")
      replacement = original.replace('{"type":"session"', '{"type":"session","pixOwner":"canvas"');
    if (change === "different id") replacement = sessionFile("other", "other");
    if (change === "project rewrite") replacement = original.replace("/one", "/two");
    const replace = () => {
      if (change === "project rewrite") return writeFileSync(path, replacement);
      const staged = path + ".new";
      writeFileSync(staged, replacement);
      renameSync(staged, path);
    };
    const worker = runtime["createRpc"]();
    Object.defineProperty(worker, "running", { get: () => true });
    t.mock.method(worker, "request", async () => ({ sessionId: "b", sessionFile: path }));
    const duringStop = change === "replacement during stop";
    const stop = t.mock.method(worker, "stop", async () => {
      if (duringStop) replace();
    });
    const deleting = runtime.deleteSession(path);
    if (!duringStop) replace();
    await assert.rejects(deleting, /changed|Not a saved/);
    assert.equal(stop.mock.callCount(), duringStop ? 1 : 0);
    assert.equal(readFileSync(path, "utf8"), replacement);
    assert.equal(readFileSync(path + ".canvas", "utf8"), "binding");
    assert.equal(readFileSync(pointer, "utf8"), path);
    assert.ok(runtime.tasks.ownsCanvas("b", "local:/one", "/one/task"));
    assert.equal(runtime.busy, false);
  });
}

test("deleteSession refuses either copy of a shared ID without blocking a unique conversation", async (t) => {
  const { runtime, paths, dir } = fixture(t, [
    { name: "original.jsonl", id: "b", text: "original", modified: new Date() },
    { name: "other.jsonl", id: "c", text: "other", modified: new Date() },
  ]);
  const original = paths.get("b")!;
  const copy = join(dir, "unrelated-name.jsonl");
  const bytes = readFileSync(original);
  writeFileSync(copy, bytes);
  writeFileSync(original + ".canvas", "binding");
  const canvas = { projectId: "local:/one", sessionPath: "/one/task" };
  runtime.tasks.addCanvas("b", canvas);
  runtime.tasks.addCanvas("c", canvas);
  const rows = (await runtime.sessions()).filter((row) => row.id === "b");
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0]!.deleteToken, rows[1]!.deleteToken);
  for (const row of rows) {
    await assert.rejects(
      runtime.deleteSession(row.path, undefined, { token: row.deleteToken!, currentProject: () => "" }),
      /identity/,
    );
    assert.deepEqual(readFileSync(row.path), bytes);
  }
  await runtime.deleteSession(paths.get("c")!);
  assert.ok(!existsSync(paths.get("c")!));
  assert.ok(!runtime.tasks.ownsCanvas("c", canvas.projectId, canvas.sessionPath));
  assert.equal(readFileSync(original + ".canvas", "utf8"), "binding");
  assert.ok(runtime.tasks.ownsCanvas("b", canvas.projectId, canvas.sessionPath));
});

for (const when of ["worker lookup", "worker stop"]) {
  test(`deleteSession detects a new copy in legacy history during ${when}`, async (t) => {
    const { runtime, paths } = fixture(t, [{ name: "original.jsonl", id: "b", text: "saved", modified: new Date() }]);
    const path = paths.get("b")!;
    const legacy = pixieSessionDirs().at(-1)!;
    mkdirSync(legacy, { recursive: true });
    const copy = join(legacy, "copy.jsonl");
    const duplicate = () => writeFileSync(copy, sessionFile("b", "different history"));
    const worker = runtime["createRpc"]();
    Object.defineProperty(worker, "running", { get: () => true });
    t.mock.method(worker, "request", async () => ({ sessionId: "b", sessionFile: path }));
    const stop = t.mock.method(worker, "stop", async () => {
      if (when === "worker stop") duplicate();
    });
    const deleting = runtime.deleteSession(path);
    if (when === "worker lookup") duplicate();
    await assert.rejects(deleting, /identity/);
    assert.equal(stop.mock.callCount(), when === "worker stop" ? 1 : 0);
    assert.ok(existsSync(path) && existsSync(copy));
  });
}

for (const conflict of ["different path", "different id", "missing path"]) {
  test(`deleteSession preserves a delegation with an ambiguous source: ${conflict}`, async (t) => {
    const { runtime, paths, dir } = fixture(t, [{ name: "copy.jsonl", id: "b", text: "saved", modified: new Date() }]);
    const path = paths.get("b")!;
    const source = {
      id: "origin",
      sessionId: conflict === "different id" ? "other" : "b",
      sessionFile:
        conflict === "missing path" ? undefined : conflict === "different path" ? join(dir, "old.jsonl") : path,
    };
    const journal = join(pixieWorkspace(), "delegations.json");
    const task = { requestId: "job", state: "running", source, target: { session: "/one/task", canvasId: "canvas" } };
    const data = JSON.stringify({ version: 1, tasks: [task], receipts: [] });
    writeFileSync(journal, data);
    assert.equal(runtime.tasks.get("job").state, "running");
    await assert.rejects(runtime.deleteSession(path), /identity/);
    assert.ok(existsSync(path));
    assert.equal(readFileSync(journal, "utf8"), data);
  });
}

test("deleteSession requires matching worker identity only for the target", async (t) => {
  const { runtime, paths } = fixture(t, [{ name: "b.jsonl", id: "b", text: "saved", modified: new Date() }]);
  const path = paths.get("b")!;
  const worker = runtime["createRpc"]();
  Object.defineProperty(worker, "running", { get: () => true });
  let state = {};
  t.mock.method(worker, "request", async () => state);
  const stop = t.mock.method(worker, "stop", async () => {});
  for (state of [
    { sessionId: "b", isStreaming: true },
    { sessionId: "other", sessionFile: path },
    { sessionFile: path },
  ]) {
    await assert.rejects(runtime.deleteSession(path));
    assert.ok(existsSync(path));
  }
  state = { sessionId: "other", isStreaming: true };
  await runtime.deleteSession(path);
  assert.equal(existsSync(path), false);
  assert.equal(stop.mock.callCount(), 0);
});

test("deleteSession drops one conversation with its follow-ups, moving a worker that holds it", async (t) => {
  const { runtime, paths, events } = fixture(t, [
    { name: "live.jsonl", id: "live", text: "live prompt", modified: new Date("2026-01-02T00:00:00Z") },
    { name: "idle.jsonl", id: "idle", text: "idle prompt", modified: new Date("2026-01-01T00:00:00Z") },
  ]);
  const canvas = { projectId: "local:/canvas", sessionPath: "/canvas/task.jsonl" };
  runtime.tasks.addCanvas("idle", canvas);
  const pointer = join(pixieWorkspace(), "last-conversation");
  writeFileSync(pointer, paths.get("live")!);
  for (const id of ["live", "idle"]) writeFileSync(paths.get(id)! + ".canvas", "{}");
  const fresh = { session: { path: "", id: "fresh" } };
  Object.defineProperty(runtime["rpc"], "running", { get: () => true });
  let held = paths.get("live")!;
  const requests: unknown[] = [];
  t.mock.method(runtime["rpc"], "request", async ({ type }: { type: string }) => {
    requests.push(type);
    if (type === "new_session") held = "";
    return type === "get_state" ? { sessionFile: held, sessionId: "live" } : {};
  });
  t.mock.method(runtime as any, "snapshot", async () => fresh);

  runtime["lifecycle"] = true;
  await assert.rejects(runtime.deleteSession(paths.get("idle")!), /changing conversations/);
  runtime["lifecycle"] = false;
  runtime["followUp"] = {
    tasks: [],
    path: paths.get("idle")!,
    barrier: Promise.resolve(),
    releaseBarrier: () => {},
    created: false,
    adopted: false,
  };
  await assert.rejects(runtime.deleteSession(paths.get("idle")!), /finishing a task in that conversation/);
  runtime["followUp"] = undefined;
  await assert.rejects(runtime.deleteSession(join(tmpdir(), "elsewhere.jsonl")), /Not a saved Pixie conversation/);
  assert.deepEqual(requests, []);

  // A worker left on the deleted file would recreate it at its next append.
  assert.equal(await runtime.deleteSession(paths.get("live")!), fresh);
  assert.deepEqual(requests, ["get_state", "new_session"]);
  assert.deepEqual(events, [{ type: "pixie", payload: { type: "snapshot", payload: fresh } }]);
  assert.equal(existsSync(paths.get("live")!), false);
  assert.equal(existsSync(paths.get("live")! + ".canvas"), false);
  assert.equal(existsSync(pointer), false, "nothing may restore the deleted conversation");
  assert.deepEqual(
    (await runtime.sessions()).map((row) => row.id),
    ["idle"],
  );
  assert.equal(runtime.tasks.ownsCanvas("idle", canvas.projectId, canvas.sessionPath), true);
  assert.equal(runtime.busy, false);

  // A switch cannot take ownership of a file while deletion checks its worker.
  const deleting = runtime.deleteSession(paths.get("idle")!);
  await assert.rejects(runtime.switchSession(paths.get("idle")!), /changing conversations/);
  assert.equal(await deleting, undefined);
  assert.deepEqual(
    requests.filter((type) => type !== "get_state"),
    ["new_session"],
  );
  assert.equal(existsSync(paths.get("idle")! + ".canvas"), false);
  assert.equal(runtime.tasks.ownsCanvas("idle", canvas.projectId, canvas.sessionPath), false);
  assert.deepEqual(await runtime.sessions(), []);
});
