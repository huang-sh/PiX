import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionFiles } from "../src/core/session/session-files.js";
import { PixieRuntime } from "../src/core/pixie/pixie-runtime.js";
import {
  canonicalPath,
  pixAgentDir,
  pixieSessionDirs,
  pixieReviewSessionDirs,
  pixieReviewWorkspace,
  pixSessionDir,
  pixieWorkspace,
} from "../src/core/paths.js";

const slug = (cwd: string) => `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;

const history = (cwd: string, id: string) =>
  [
    { type: "session", version: 3, id, cwd },
    { type: "custom", id: "owner", parentId: null, customType: "pixie.owner", data: {} },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n") + "\n";

test("pixieSessionDirs covers workspace and CLI slotted paths without duplicates", () => {
  withTempHome(() => {
    // Only symlinked profiles have distinct original and canonical CLI slugs.
    mkdirSync(pixieWorkspace(), { recursive: true });
    const dirs = pixieSessionDirs();
    for (const expected of [
      join(pixieWorkspace(), "sessions"),
      join(pixAgentDir(), "sessions", slug(pixieWorkspace())),
      join(pixAgentDir(), "sessions", slug(canonicalPath(pixieWorkspace()))),
    ])
      assert.ok(dirs.includes(expected), `missing session directory: ${expected}`);
    assert.equal(new Set(dirs).size, dirs.length);
  });
});

function withTempHome(run: (agentDir: string) => void): void {
  const previous = process.env.PIX_HOME;
  const home = mkdtempSync(join(tmpdir(), "pix-workspace-"));
  process.env.PIX_HOME = home;
  try {
    run(pixAgentDir());
  } finally {
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

test("construction adopts legacy configuration and leaves shared history in place", () => {
  withTempHome((agentDir) => {
    const legacy = join(agentDir, "assistant");
    mkdirSync(join(legacy, "sessions"), { recursive: true });
    writeFileSync(join(legacy, "sessions", "a.jsonl"), "{}");
    writeFileSync(join(legacy, "AGENTS.md"), "legacy settings");
    const legacySessions = join(agentDir, "sessions", slug(legacy));
    mkdirSync(legacySessions, { recursive: true });
    writeFileSync(join(legacySessions, "old.jsonl"), "{}");

    new PixieRuntime(
      () => {},
      () => ({}),
    );
    assert.ok(existsSync(join(pixieWorkspace(), "AGENTS.md")));
    assert.ok(existsSync(join(legacy, "sessions", "a.jsonl")));
    assert.ok(existsSync(join(legacySessions, "old.jsonl")));
    assert.ok(pixieSessionDirs().includes(legacySessions));
  });
});

test("an existing pixie workspace leaves the legacy dir untouched", () => {
  withTempHome((agentDir) => {
    mkdirSync(join(agentDir, "assistant", "sessions"), { recursive: true });
    mkdirSync(join(pixieWorkspace(), "occupied"), { recursive: true });

    new PixieRuntime(
      () => {},
      () => ({}),
    );

    assert.ok(existsSync(join(agentDir, "assistant", "sessions")));
    assert.ok(existsSync(join(pixieWorkspace(), "occupied")));
  });
});

test("a symlinked profile restores and clears sessions written under the real cwd", async (t) => {
  const previous = process.env.PIX_HOME;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pix-workspace-link-")));
  const home = join(root, "home");
  const alias = join(root, "alias");
  mkdirSync(home);
  symlinkSync(home, alias, process.platform === "win32" ? "junction" : "dir");
  process.env.PIX_HOME = alias;
  const runtime = new PixieRuntime(
    () => {},
    () => ({ restoreLastConversation: true }),
  );
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(pixieWorkspace(), { recursive: true });
  const sessions = join(pixAgentDir(), "sessions");
  const realDir = join(sessions, slug(realpathSync(pixieWorkspace())));
  mkdirSync(realDir, { recursive: true });
  const saved = join(realDir, "saved.jsonl");
  writeFileSync(saved, history(pixieWorkspace(), "saved"));
  const starts: (string | undefined)[] = [];
  t.mock.method(runtime as any, "startMonitoring", () => {});
  t.mock.method(runtime as any, "startAgent", async (path?: string) => {
    starts.push(path);
  });
  t.mock.method(runtime as any, "snapshot", async () => ({ session: { path: saved } }));
  t.mock.method(runtime["rpc"], "request", async () => ({}));

  await runtime.ensure();
  assert.deepEqual(starts, [saved]);

  const aliasDir = join(sessions, slug(pixieWorkspace()));
  const embeddedDir = join(pixieWorkspace(), "sessions");
  const unrelated = join(sessions, "other-workspace", "keep.jsonl");
  for (const dir of [aliasDir, embeddedDir, join(sessions, "other-workspace")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(aliasDir, "old.jsonl"), history(pixieWorkspace(), "alias"));
  writeFileSync(join(embeddedDir, "old.jsonl"), history(pixieWorkspace(), "embedded"));
  writeFileSync(unrelated, "{}");
  await runtime.clearHistory();
  assert.equal(existsSync(saved), false);
  assert.equal(existsSync(join(aliasDir, "old.jsonl")), false);
  assert.equal(existsSync(join(embeddedDir, "old.jsonl")), false);
  assert.equal(existsSync(unrelated), true);
});

test("Pixie discovery, restore and clearing keep canvas transcripts and branches in colliding directories", async (t) => {
  const previous = process.env.PIX_HOME;
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pix-history-ownership-")));
  process.env.PIX_HOME = home;
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const canvas = join(home, ".pix-agent-pixie");
  mkdirSync(canvas);
  assert.equal(pixSessionDir(canvas), pixSessionDir(pixieWorkspace()));
  const chatDir = pixSessionDir(canvas);
  const reviewDir = pixieReviewSessionDirs()[0]!;
  const privateDir = pixieSessionDirs()[0]!;
  for (const dir of [chatDir, privateDir, reviewDir]) mkdirSync(dir, { recursive: true });
  const save = (dir: string, cwd: string, id: string) => {
    const path = join(dir, id + ".jsonl");
    writeFileSync(path, JSON.stringify({ type: "session", version: 3, id, cwd }) + "\n");
    return path;
  };
  const chat = save(chatDir, pixieWorkspace(), "legacy-chat");
  writeFileSync(
    chat,
    JSON.stringify({ type: "session", id: "legacy-chat", cwd: pixieWorkspace() }) +
      "\n" +
      JSON.stringify({
        type: "message",
        message: { role: "system", toolsAdded: [{ name: "canvas_inspect" }, { name: "canvas_delegate" }] },
      }) +
      "\n",
  );
  const sidecar = chat + ".canvas";
  writeFileSync(sidecar, "{}");
  const owned = [
    chat,
    sidecar,
    save(privateDir, pixieWorkspace(), "new-chat"),
    save(reviewDir, pixieReviewWorkspace(), "review"),
  ];
  writeFileSync(owned[2]!, history(pixieWorkspace(), "new-chat"));
  writeFileSync(owned[3]!, history(pixieReviewWorkspace(), "review"));
  const graph = save(chatDir, canvas, "graph");
  const branch = join(graph + ".pix-tree", "branch.jsonl");
  mkdirSync(graph + ".pix-tree");
  writeFileSync(branch, "branch data");
  const malformed = join(chatDir, "damaged.jsonl");
  writeFileSync(malformed, "{");
  const link = join(chatDir, "linked.jsonl");
  symlinkSync(graph, link);
  const canvasFiles = new SessionFiles(canvas, chatDir);
  assert.equal(canvasFiles.managed(graph), graph);
  assert.throws(() => canvasFiles.managed(chat));
  const internalCanvas = new SessionFiles(pixieWorkspace(), privateDir);
  const imported = internalCanvas.import(chat);
  assert.equal(internalCanvas.managed(imported), imported);
  assert.throws(() => internalCanvas.managed(owned[2]!));
  const keep = [
    graph,
    branch,
    malformed,
    link,
    imported,
    save(privateDir, canvas, "explicitly-shared"),
    save(reviewDir, canvas, "graph-in-reviews"),
  ];

  keep.push(save(chatDir, pixieWorkspace(), "ambiguous-legacy"));
  assert.deepEqual((await runtime.sessions()).map((s) => s.id).sort(), ["legacy-chat", "new-chat"]);
  for (const path of [graph, link, keep.at(-1)!])
    await assert.rejects(runtime.switchSession(path), /Not a saved Pixie conversation/);
  t.mock.method(runtime, "ensure", async () => ({}) as Awaited<ReturnType<typeof runtime.ensure>>);
  const original = keep.map((path) => readFileSync(path));
  await runtime.clearHistory();
  for (const [index, path] of keep.entries()) assert.deepEqual(readFileSync(path), original[index], path);
  for (const path of owned) assert.equal(existsSync(path), false, path);
});
