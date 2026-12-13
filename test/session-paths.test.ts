import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pixAgentDir, pixSessionDir, pixieWorkspace } from "../src/core/paths.js";
import {
  configuredSessionDir,
  historySessionDir,
  projectHistoryFilter,
  SessionFiles,
} from "../src/core/session/session-files.js";
import { SettingsService } from "../src/core/settings.js";
import { PiRuntime } from "../src/core/agent/pi-runtime.js";
import { MainController } from "../src/core/controller.js";
import type { Platform } from "../src/core/platform.js";
import { HostContext } from "../src/core/host-context.js";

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

test("default sessions use Pi's profile layout and remain discoverable by the SDK", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pix-session-paths-"));
  const previousHome = process.env.PIX_HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PIX_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(home, { recursive: true, force: true });
  });
  const project = join(home, "project");
  mkdirSync(project);
  const bundle = new SettingsService(project).bundle();
  const dir = configuredSessionDir(project, bundle);
  assert.equal(dir, pixSessionDir(project));
  assert.ok(dir.startsWith(join(pixAgentDir(), "sessions") + sep));
  assert.notEqual(dir, pixSessionDir(join(home, "other-project")));

  const runtime = new PiRuntime(
    project,
    dir,
    () => {},
    async () => {},
  );
  const pi = await runtime.pi();
  // Omitting the directory asks the actual SDK to compute its default.
  const manager = pi.SessionManager.create(project);
  assert.equal(manager.getSessionDir(), dir);
  manager.appendMessage({ role: "user", content: "saved history", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "saved" }],
    api: "openai-completions",
    provider: "test",
    model: "test",
    stopReason: "stop",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  assert.equal((await runtime.list())[0]?.id, manager.getSessionId());
  assert.equal(new SessionFiles(project, dir).list()[0]?.id, manager.getSessionId());
  assert.equal(historySessionDir({ name: "project", path: project }, bundle), dir);
  assert.equal(existsSync(join(project, ".pi", "sessions")), false);

  bundle.effective.sessionDir = "custom-sessions";
  const custom = configuredSessionDir(project, bundle);
  assert.equal(custom, resolve(project, "custom-sessions"));
  runtime.setProject(project, custom);
  const first = await runtime.createSessionFile();
  assert.equal(dirname(first), custom);
  assert.equal(pi.SessionManager.open(first).getHeader().pixOwner, "canvas");

  bundle.effective.sessionDir = join(home, "absolute-sessions");
  assert.equal(configuredSessionDir(project, bundle), bundle.effective.sessionDir);
  bundle.effective.sessionDir = "   ";
  assert.equal(configuredSessionDir(project, bundle), dir);

  bundle.piGlobal.sessionDir = "global-sessions";
  assert.equal(historySessionDir({ name: "project", path: project }, bundle), join(project, "global-sessions"));
  mkdirSync(join(project, ".pi"), { recursive: true });
  writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ sessionDir: "project-sessions" }));
  assert.equal(historySessionDir({ name: "project", path: project }, bundle), join(project, "project-sessions"));
});

test("a directory and cwd shared with Pixie list only the project's own history, however the rows are read", async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pix-shared-history-")));
  const previous = { PIX_HOME: process.env.PIX_HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  Object.assign(process.env, { PIX_HOME: home, PI_CODING_AGENT_DIR: join(home, ".pix", "agent") });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  // Opening Pixie's own workspace as a project shares its session directory and its cwd.
  const project = pixieWorkspace();
  const dir = pixSessionDir(project);
  mkdirSync(dir, { recursive: true });
  const header = (id: string, cwd: string, extra: object = {}) => ({
    type: "session",
    version: 3,
    id,
    cwd,
    timestamp: "2026-11-01T00:00:00.000Z",
    ...extra,
  });
  const message = (id: string, role: string, content: unknown, extra: object = {}) => ({
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-11-01T00:00:01.000Z",
    message: { role, content, timestamp: 1, ...extra },
  });
  const save = (...entries: object[]) => {
    const path = join(dir, `${(entries[0] as { id: string }).id}.jsonl`);
    writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return path;
  };
  save(header("canvas", project), message("c1", "user", "a canvas turn"));
  // An older SDK release declared the coordinator through the tools it added.
  save(
    header("coordinator", project),
    message("s1", "system", "", { toolsAdded: [{ name: "canvas_inspect" }, { name: "canvas_delegate" }] }),
  );
  // Canvas metadata outranks a Pixie marker in the same transcript.
  save(
    header("marked", project, { pixOwner: "canvas" }),
    { type: "custom", id: "x1", customType: "pixie.owner" },
    message("m1", "user", "still a canvas turn"),
  );
  save(header("elsewhere", join(home, "other")), message("e1", "user", "another project's turn"));

  // The SDK's listing is the raw directory; which rows are the view's history is one filter.
  const runtime = new PiRuntime(
    project,
    dir,
    () => {},
    async () => {},
  );
  const ids = (sessions: Array<{ id: string }>) => sessions.map((session) => session.id).sort();
  assert.deepEqual(ids(await runtime.list(dir)), ["canvas", "coordinator", "marked"]);
  const inHistory = projectHistoryFilter(dir);
  assert.deepEqual(ids((await runtime.list(dir)).filter((session) => inHistory(session.path))), ["canvas", "marked"]);
  // The scan that stands in for the SDK applies the same filter.
  assert.deepEqual(ids(new SessionFiles(project, dir).list()), ["canvas", "marked"]);

  const controller = new MainController(project, platform, new HostContext(platform));
  t.after(() => controller.closeAll());
  assert.deepEqual(ids(await controller.sessions()), ["canvas", "marked"]);
});
