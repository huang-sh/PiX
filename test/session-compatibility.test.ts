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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MainController } from "../src/core/controller.js";
import type { Platform } from "../src/core/platform.js";
import { HostContext } from "../src/core/host-context.js";
import { pixSessionDir } from "../src/core/paths.js";
import { SessionFiles, sessionReadDirs } from "../src/core/session/session-files.js";
import { encodeSession } from "../src/core/session/session-codec.js";
import type { SessionSnapshot } from "../src/shared/types.js";

const platform: Platform = {
  async pickProject() {
    return undefined;
  },
  async pickSession() {
    return undefined;
  },
  async confirm() {
    return true;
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

function seed(dir: string, cwd: string, id: string) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(
    file,
    encodeSession({
      header: { type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00Z" },
      entries: [
        {
          type: "message",
          id: `${id}-u`,
          parentId: null,
          timestamp: "2026-01-01T00:00:00Z",
          message: { role: "user", content: `history ${id}`, timestamp: 1 },
        },
      ],
    }),
  );
  return file;
}

test("new and legacy sessions list, resume and mutate in place while new sessions use the profile", async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pix-compat-")));
  const oldHome = process.env.PIX_HOME,
    oldAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PIX_HOME = home;
  // Session persistence tests do not require a desktop, native UI helper or summary worker.
  const agentDir = join(home, ".pix", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: [{ source: "npm:@injaneity/pi-computer-use", autoload: false }],
      conversationArchive: { enabled: false },
    }),
  );
  const project = join(home, "project");
  mkdirSync(project);
  const host = new HostContext(platform);
  const controller = new MainController(project, platform, host);
  t.after(async () => {
    await controller.closeAll();
    if (oldHome === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = oldHome;
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
    rmSync(home, { recursive: true, force: true });
  });
  const legacyDir = join(project, ".pi", "sessions");
  assert.equal(existsSync(legacyDir), false, "opening a project must not create the legacy directory");
  const foreign = seed(controller.files.dir!, home, "foreign");
  assert.deepEqual(await controller.sessions(), []);
  const current = seed(controller.files.dir!, project, "current");
  const legacy = seed(legacyDir, project, "legacy");
  utimesSync(current, new Date("2026-01-01"), new Date("2026-01-01"));
  utimesSync(legacy, new Date("2026-02-01"), new Date("2026-02-01"));
  assert.deepEqual(
    (await controller.sessions()).map((s) => s.path),
    [legacy, current],
  );

  // One directory's SDK failure must preserve both lists through the file fallback.
  const sdkList = controller.projectRuntime.list.bind(controller.projectRuntime);
  const listMock = t.mock.method(controller.projectRuntime, "list", async (dir?: string | null) => {
    if (dir === legacyDir) throw new Error("SDK unavailable for legacy history");
    return sdkList(dir);
  });
  assert.deepEqual(
    (await controller.sessions()).map((s) => s.path),
    [legacy, current],
  );
  listMock.mock.restore();
  assert.ok(!controller.files.listDirectory(controller.files.dir!).some((s) => s.path === foreign));

  for (const scope of ["project", "all"]) {
    let scanned: string[] = [];
    const usage = t.mock.method(
      controller.projectRuntime,
      "usageOverview",
      async (...[_range, _providers, scans]: Parameters<typeof controller.projectRuntime.usageOverview>) => {
        scanned = scans!.map((scan) => scan.dir);
        return {} as any;
      },
    );
    await controller.invoke("usage.overview", { range: "all", scope });
    assert.ok(scanned.includes(legacyDir));
    assert.ok(scanned.includes(controller.files.dir!));
    usage.mock.restore();
  }

  const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux", reasoning: false, contextWindow: 128_000 }] });
  const create = host.createSessionRuntime.bind(host);
  host.createSessionRuntime = (entry) => {
    const runtime = create(entry),
      factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const created = await factory(pi)(args);
      created.services.modelRuntime.registerNativeProvider(faux.provider);
      return created;
    };
    return runtime;
  };
  const opened = (await controller.invoke("session.open", { path: legacy })) as SessionSnapshot;
  assert.equal(opened.session.path, legacy);
  assert.equal(controller.registry.entry(legacy)!.dir, legacyDir);
  await controller.invoke("agent.control", { action: "setModel", provider: "faux", modelId: "faux-1" });
  faux.setResponses([fauxAssistantMessage("continued legacy session")]);
  await controller.invoke("agent.control", { action: "prompt", text: "continue" });
  assert.match(readFileSync(legacy, "utf8"), /continued legacy session/);
  await controller.invoke("session.rename", { path: legacy, name: "Old history" });
  assert.equal((await controller.sessions()).find((s) => s.path === legacy)?.name, "Old history");
  const fresh = (await controller.invoke("agent.control", { action: "newSession" })) as SessionSnapshot;
  assert.equal(dirname(fresh.session.path), pixSessionDir(project));
  assert.ok(existsSync(legacy));
  await controller.invoke("session.delete", { path: legacy, confirmed: true });
  assert.equal(existsSync(legacy), false);
  assert.ok(existsSync(current));

  const outside = seed(join(home, "outside"), project, "outside");
  await assert.rejects(controller.invoke("session.open", { path: outside }), /escapes/);
  symlinkSync(outside, join(legacyDir, "escape.jsonl"));
  await assert.rejects(controller.invoke("session.open", { path: join(legacyDir, "escape.jsonl") }), /escapes/);
});

test("aliased or configured legacy directories are scanned once", () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "pix-compat-alias-")));
  try {
    const legacy = join(project, ".pi", "sessions");
    const file = seed(legacy, project, "one");
    const alias = join(project, "alias");
    symlinkSync(legacy, alias, "junction");
    const files = new SessionFiles(project, alias, sessionReadDirs(project, alias));
    assert.equal(files.dirs.filter((dir) => dir === legacy).length, 1);
    assert.deepEqual(
      files.list().map((s) => s.path),
      [file],
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
