import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pixAgentDir, pixSessionDir } from "../src/core/paths.js";
import { configuredSessionDir, historySessionDir, SessionFiles } from "../src/core/session-files.js";
import { SettingsService } from "../src/core/settings.js";
import { PiRuntime } from "../src/core/pi-runtime.js";

test("default sessions use Pi's profile layout and remain discoverable by the SDK", async t => {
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

  const runtime = new PiRuntime(project, dir, () => {}, async () => {});
  const pi = await runtime.pi();
  // Omitting the directory asks the actual SDK to compute its default.
  const manager = pi.SessionManager.create(project);
  assert.equal(manager.getSessionDir(), dir);
  manager.appendMessage({ role: "user", content: "saved history", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "saved" }],
    api: "openai-completions", provider: "test", model: "test", stopReason: "stop", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  assert.equal((await runtime.list())[0]?.id, manager.getSessionId());
  assert.equal(new SessionFiles(project, dir).list()[0]?.id, manager.getSessionId());
  assert.equal(historySessionDir({ name: "project", path: project }, bundle), dir);
  assert.equal(existsSync(join(project, ".pi", "sessions")), false);

  bundle.effective.sessionDir = "custom-sessions";
  assert.equal(configuredSessionDir(project, bundle), resolve(project, "custom-sessions"));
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
