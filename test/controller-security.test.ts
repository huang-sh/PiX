import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MainController } from "../src/core/controller.js";
import type { Platform } from "../src/core/platform.js";
import { HostContext } from "../src/core/host-context.js";
import type { ProjectGroup, ProjectInfo, SettingsBundle } from "../src/shared/types.js";

// Deletion and rename flows rewrite the project history in the app settings,
// so without an isolated home these tests would enroll test/workspace in the
// developer's real session panel.
const home = mkdtempSync(join(tmpdir(), "pix-security-home-"));
process.env.PIX_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

const root = resolve(process.cwd(), "test", "workspace");
const denied: Platform = {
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

test("file links resolve line suffixes without changing file-tree paths or literal filenames", async () => {
  const project = mkdtempSync(join(home, "open-links-"));
  writeFileSync(join(project, "My Report.md"), "report");
  const opened: string[] = [];
  const controller = new MainController(
    project,
    {
      ...denied,
      openPath: async (path) => {
        opened.push(path);
      },
    },
    new HostContext({
      ...denied,
      openPath: async (path) => {
        opened.push(path);
      },
    }),
  );
  await controller.invoke("app.openFileLink", { href: "./My%20Report.md:12" });
  assert.deepEqual(opened, [join(project, "My Report.md")]);
  await controller.invoke("app.openPath", { path: "My Report.md" });
  assert.equal(opened.at(-1), join(project, "My Report.md"));
  if (process.platform !== "win32") {
    writeFileSync(join(project, "My Report.md:12"), "literal filename");
    await controller.invoke("app.openFileLink", { href: "./My%20Report.md:12" });
    assert.equal(opened.at(-1), join(project, "My Report.md:12"));
    await controller.invoke("app.openFileLink", { href: "./My%20Report.md%3A12" });
    assert.equal(opened.at(-1), join(project, "My Report.md:12"));
  }
  await controller.invoke("app.openPath", { path: "My Report.md:12" });
  assert.equal(opened.at(-1), join(project, "My Report.md:12"), "file-tree actions never interpret line suffixes");
  await controller.invoke("app.openFileLink", { href: "../outside.md:12" });
  assert.equal(opened.at(-1), resolve(project, "../outside.md"));
  const count = opened.length;
  controller.project!.remote = { kind: "ssh", host: "server" };
  await assert.rejects(controller.invoke("app.openPath", { path: "My Report.md" }), /Remote files/);
  assert.equal(opened.length, count);
});

test("file links and workspace actions open outside absolute and relative paths", async () => {
  const project = mkdtempSync(join(home, "file-links-"));
  const downloads = mkdtempSync(join(home, "下载 文档-"));
  const document = join(downloads, "技术白皮书.docx");
  writeFileSync(document, "fixture");
  const shorthand = `${project.split(/[\\/]/).at(-1)}.md`;
  writeFileSync(join(project, shorthand), "project readme");
  // A same-named project path must never shadow the actual absolute document.
  if (process.platform !== "win32") {
    const shadow = join(project, document.replace(/^[/\\]+/, ""));
    mkdirSync(resolve(shadow, ".."), { recursive: true });
    writeFileSync(shadow, "different file");
    writeFileSync(`${shadow}:12`, "different literal file");
  }
  const opened: string[] = [];
  const controller = new MainController(
    project,
    {
      ...denied,
      openPath: async (path) => {
        opened.push(path);
      },
    },
    new HostContext({
      ...denied,
      openPath: async (path) => {
        opened.push(path);
      },
    }),
  );
  const initial = controller.project;
  await controller.invoke("app.openFileLink", { href: document });
  assert.equal(opened.at(-1), document);
  await controller.invoke("app.openFileLink", { href: `${document}:12` });
  assert.equal(opened.at(-1), document);
  await controller.invoke("app.openFileLink", { href: `${pathToFileURL(document).href}:12?view=full#section` });
  assert.equal(opened.at(-1), document);
  if (process.platform !== "win32") {
    writeFileSync(`${document}:12`, "literal filename");
    await controller.invoke("app.openFileLink", { href: `${document}:12` });
    assert.equal(opened.at(-1), `${document}:12`);
    await controller.invoke("app.openFileLink", { href: `/${shorthand}` });
    assert.equal(opened.at(-1), join(project, shorthand));
  }
  assert.equal(controller.project, initial);
  await controller.invoke("app.openPath", { path: document });
  assert.equal(opened.at(-1), document);
  await controller.invoke("app.openFileLink", { href: "../outside.docx" });
  assert.equal(opened.at(-1), resolve(project, "../outside.docx"));
  const count = opened.length;
  await assert.rejects(
    controller.invoke("app.openFileLink", { href: "https://example.com/report.docx" }),
    /Expected a file link/,
  );
  controller.project!.remote = { kind: "ssh", host: "server" };
  await assert.rejects(controller.invoke("app.openFileLink", { href: document }), /Remote files/);
  assert.equal(opened.length, count);
});

test("a missing explicit file URL never opens a project file with the same name", async () => {
  const project = mkdtempSync(join(home, "file-url-"));
  const name = `${project.split(/[\\/]/).at(-1)}.docx`;
  writeFileSync(join(project, name), "a different project document");
  const absolute = resolve(project, "/", name);
  assert.equal(existsSync(absolute), false);
  const opened: string[] = [];
  const platform: Platform = {
    ...denied,
    openPath: async (path) => {
      if (!existsSync(path)) throw new Error(`Missing file: ${path}`);
      opened.push(path);
    },
  };
  const controller = new MainController(project, platform, new HostContext(platform));
  await controller.invoke("app.openFileLink", { href: `/${name}` });
  assert.deepEqual(opened, [join(project, name)]);
  for (const suffix of ["", ":12", ":12#section"]) {
    await assert.rejects(
      controller.invoke("app.openFileLink", { href: `${pathToFileURL(absolute).href}${suffix}` }),
      /Missing file/,
    );
  }
  assert.deepEqual(opened, [join(project, name)]);
});

/** Installs a mock remote workspace as the pooled, active connection. */
function attachRemote(
  controller: MainController,
  request: (route: string, input?: unknown) => Promise<unknown>,
  effective?: Partial<SettingsBundle["effective"]>,
) {
  const project: ProjectInfo = { name: "remote", path: "/remote", remote: { kind: "ssh", host: "remote" } };
  controller.project = project;
  const bundle = controller.settings.bundle();
  controller.pool.installSlot(
    { request, onEvent: () => () => {}, onDisconnect: () => () => {} } as never,
    project,
    effective ? { ...bundle, effective: { ...bundle.effective, ...effective } } : bundle,
  );
}

test("revealing a session uses its project history without opening the project", async () => {
  const shown: string[] = [];
  const controller = new MainController(
    root,
    {
      ...denied,
      showItemInFolder: (path) => {
        shown.push(path);
      },
    },
    new HostContext({
      ...denied,
      showItemInFolder: (path) => {
        shown.push(path);
      },
    }),
  );
  const session = controller.files.list()[0]!;
  const record: ProjectGroup = {
    id: "other-project",
    project: { name: "other", path: root },
    sessions: [session],
    lastOpened: session.modified,
    connected: false,
  };
  controller.projectGroups = () => [record];
  const active = controller.project;
  await controller.invoke("app.revealSession", { id: record.id, path: session.path });
  assert.deepEqual(shown, [resolve(session.path)]);
  assert.equal(controller.project, active);
  await assert.rejects(
    controller.invoke("app.revealSession", { id: "unknown", path: session.path }),
    /project history/,
  );
  await assert.rejects(controller.invoke("app.revealSession", { id: record.id, path: "/unlisted" }), /project history/);
  await assert.rejects(controller.invoke("app.revealSession", { id: record.id }), /path/);
  record.project.remote = { kind: "ssh", host: "server" };
  await assert.rejects(controller.invoke("app.revealSession", { id: record.id, path: session.path }), /SSH/);
  assert.equal(shown.length, 1);
  if (process.platform === "win32") {
    record.project.remote = { kind: "wsl", distro: "Ubuntu" };
    session.path = "/home/user/my project/session.jsonl";
    await controller.invoke("app.revealSession", { id: record.id, path: session.path });
    assert.equal(shown.at(-1), "\\\\wsl.localhost\\Ubuntu\\home\\user\\my project\\session.jsonl");
    session.path = "/home/user/\\invalid";
    await assert.rejects(controller.invoke("app.revealSession", { id: record.id, path: session.path }), /Invalid WSL/);
  }
});

test("shell commands require main-process approval", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  let ran = false;
  controller.shell.run = async () => {
    ran = true;
    throw new Error("must not run");
  };
  const result = (await controller.invoke("shell.run", {
    command: "echo denied",
  })) as { cancelled: boolean };
  assert.equal(result.cancelled, true);
  assert.equal(ran, false);
});

test("shell confirmations remain pending across views until every request settles", async (t) => {
  const project = mkdtempSync(join(home, "pending-shell-"));
  const approvals: Array<{ resolve(value: boolean): void; reject(error: Error): void }> = [];
  const platform = {
    ...denied,
    confirm: () =>
      new Promise<boolean>((resolve, reject) => {
        approvals.push({ resolve, reject });
      }),
  };
  const owner = new HostContext(platform);
  const first = new MainController(project, platform, owner);
  const second = new MainController(project, platform, owner);
  t.after(async () => {
    await Promise.all([first.closeAll(), second.closeAll(), owner.closeAll()]);
    for (const controller of [first, second]) {
      controller.projectRuntime.dispose();
      controller.shell.dispose();
    }
  });
  for (const controller of [first, second])
    t.mock.method(controller.shell, "run", async () => {
      throw new Error("an unapproved command must not start");
    });
  const cancelled = first.invoke("shell.run", { command: "first" });
  const rejected = second.invoke("shell.run", { command: "second" });
  assert.equal(approvals.length, 2);
  assert.ok([owner, first, second].every((controller) => controller.hasPendingWork));
  approvals[0]!.resolve(false);
  assert.equal(((await cancelled) as { cancelled: boolean }).cancelled, true);
  assert.equal(owner.hasPendingWork, true, "another view's confirmation is still pending");
  const failure = assert.rejects(rejected, /confirmation failed/);
  approvals[1]!.reject(new Error("confirmation failed"));
  await failure;
  assert.ok([owner, first, second].every((controller) => !controller.hasPendingWork));
});

test("shell execution and startup failures release pending work", async (t) => {
  const project = mkdtempSync(join(home, "shell-lifecycle-"));
  const controller = new MainController(
    project,
    { ...denied, confirm: async () => true },
    new HostContext({ ...denied, confirm: async () => true }),
  );
  t.after(async () => {
    await controller.closeAll();
    controller.projectRuntime.dispose();
    controller.shell.dispose();
  });
  const result = { id: "command", command: "fixture", output: "done", exitCode: 0, cancelled: false, truncated: false };
  let finish!: (value: typeof result) => void;
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  t.mock.method(
    controller.shell,
    "run",
    () =>
      new Promise<typeof result>((resolve) => {
        finish = resolve;
        started();
      }),
  );
  const command = controller.invoke("shell.run", { command: "fixture" });
  assert.equal(controller.hasPendingWork, true);
  await running;
  assert.equal(controller.hasPendingWork, true);
  finish(result);
  assert.deepEqual(await command, result);
  assert.equal(controller.hasPendingWork, false);
  t.mock.method(controller.shell, "run", () => {
    throw new Error("could not spawn");
  });
  await assert.rejects(controller.invoke("shell.run", { command: "fixture" }), /could not spawn/);
  assert.equal(controller.hasPendingWork, false);
});

test("interactive terminals open without a second confirmation", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  let ran = false;
  controller.shell.create = () => {
    ran = true;
    return { id: "local-terminal" };
  };
  const result = await controller.invoke("terminal.create", {
    cols: 80,
    rows: 24,
  });
  assert.deepEqual({ result, ran }, { result: { id: "local-terminal" }, ran: true });
});

test("session deletion requires main-process approval", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  const session = controller.files.list()[0]!;
  let deleted = false;
  controller.files.deleteAt = () => {
    deleted = true;
  };
  controller.sessions = async () => [];
  const result = (await controller.invoke("session.delete", {
    path: session.path,
  })) as { cancelled: boolean };
  assert.equal(result.cancelled, true);
  assert.equal(deleted, false);
});

test("renderer-confirmed session deletion skips the native prompt", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  const session = controller.files.list()[0]!;
  let deleted = false;
  controller.files.deleteAt = () => {
    deleted = true;
  };
  controller.sessions = async () => [];
  const result = (await controller.invoke("session.delete", {
    path: session.path,
    confirmed: true,
  })) as { cancelled?: boolean };
  assert.equal(deleted, true);
  assert.equal(result.cancelled, undefined);
});

test("local session rename reaches the local runtime", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  const session = controller.files.list()[0]!;
  let renamed: { path: string; name: string } | undefined;
  controller.projectRuntime.rename = async (path, name) => {
    renamed = { path, name };
  };
  controller.sessions = async () => [];

  await controller.invoke("session.rename", { path: session.path, name: "Local name" });
  assert.deepEqual(renamed, { path: session.path, name: "Local name" });
});

test("remote session rename is forwarded to the remote host", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  const calls: Array<{ route: string; input: unknown }> = [];
  attachRemote(controller, async (route, input) => {
    calls.push({ route, input });
    return { sessions: [] };
  });

  await controller.invoke("session.rename", {
    path: "/project/.pi/sessions/session.jsonl",
    name: "Remote name",
  });
  assert.deepEqual(calls, [
    {
      route: "session.rename",
      input: { path: "/project/.pi/sessions/session.jsonl", name: "Remote name" },
    },
  ]);
});

test("recommended extension package actions run on the active remote host", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  const localCalls: unknown[] = [];
  const remoteCalls: Array<{ route: string; input: unknown }> = [];
  controller.projectRuntime.control = async (input) => {
    localCalls.push(input);
    return { ok: true };
  };
  attachRemote(controller, async (route, input) => {
    remoteCalls.push({ route, input });
    return { ok: true };
  });

  await controller.invoke("agent.control", {
    action: "installExtension",
    source: "npm:pi-web-access",
  });
  await controller.invoke("agent.control", {
    action: "removeExtension",
    source: "npm:pi-web-access",
  });

  assert.deepEqual(localCalls, []);
  assert.deepEqual(remoteCalls, [
    { route: "agent.control", input: { action: "installExtension", source: "npm:pi-web-access" } },
    { route: "agent.control", input: { action: "removeExtension", source: "npm:pi-web-access" } },
  ]);
});

test("remote OAuth login runs on the desktop and only syncs models", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  const localCalls: unknown[] = [];
  const remoteCalls: Array<{ route: string; input: unknown }> = [];
  controller.projectRuntime.control = async (input) => {
    localCalls.push(input);
    if (input.action === "getModels") return [];
    return { ok: true, status: { type: "oauth" } };
  };
  attachRemote(controller, async (route, input) => {
    remoteCalls.push({ route, input });
    return { ok: true };
  });

  const result = await controller.invoke("agent.control", {
    action: "loginOAuth",
    provider: "openai-codex",
    method: "device-code",
  });

  assert.deepEqual(result, { ok: true, status: { type: "oauth" } });
  assert.deepEqual(localCalls, [
    { action: "loginOAuth", provider: "openai-codex", method: "device-code" },
    { action: "getModels", broker: true },
  ]);
  assert.deepEqual(remoteCalls, [
    {
      route: "agent.control",
      input: { action: "setBrokerProviders", providers: [], models: [] },
    },
  ]);
});

test("remote OpenRouter refresh and login preserve personalized limits/prices and revoke old models", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  const localCalls: unknown[] = [];
  const remoteCalls: Array<{ route: string; input: unknown }> = [];
  const first = {
    provider: "openrouter",
    id: "allowed-a",
    api: "openai-completions",
    contextWindow: 75000,
    maxTokens: 4096,
    cost: { input: 2, output: 7, cacheRead: 1, cacheWrite: 0 },
  };
  const second = { ...first, id: "allowed-b", contextWindow: 80000, maxTokens: 8192 };
  let models = [first];
  controller.projectRuntime.control = async (input) => {
    localCalls.push(input);
    return input.action === "getModels" ? models : { ok: true };
  };
  attachRemote(controller, async (route, input) => {
    remoteCalls.push({ route, input });
    return { ok: true };
  });
  const brokerModels = () => controller.pool.models.brokered(controller.pool.active()!.client);
  for (const model of [first, second]) {
    models = [model];
    localCalls.length = 0;
    remoteCalls.length = 0;
    const input =
      model === first
        ? { action: "refreshModels" }
        : { action: "loginApiKey", provider: "openrouter", apiKey: "test-key-b" };
    await controller.invoke("agent.control", input);
    assert.deepEqual(localCalls, [input, { action: "getModels", broker: true }]);
    assert.deepEqual(remoteCalls, [
      { route: "agent.control", input: { action: "setBrokerProviders", providers: ["openrouter"], models } },
    ]);
    assert.ok(brokerModels()?.has(`openrouter\0${model.id}`));
  }
  assert.equal(
    brokerModels()?.has("openrouter\0allowed-a"),
    false,
    "the previous key's model cannot remain broker-enabled",
  );
});

test("adding a remote custom model saves credentials on the desktop only", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  const localCalls: unknown[] = [];
  const remoteCalls: unknown[] = [];
  const model = { provider: "local-llm", id: "custom-model", api: "openai-completions" };
  controller.projectRuntime.control = async (input) => {
    localCalls.push(input);
    return input.action === "getModels" ? [model] : { ok: true };
  };
  attachRemote(controller, async (_route, input) => {
    remoteCalls.push(input);
    return { ok: true };
  });
  const input = {
    action: "addCustomModel",
    provider: model.provider,
    modelId: model.id,
    api: model.api,
    baseUrl: "http://localhost:11434/v1",
    apiKey: "desktop-secret",
    contextWindow: 128000,
    maxTokens: 16384,
  };
  await controller.invoke("agent.control", input);
  assert.equal((localCalls[0] as typeof input).apiKey, input.apiKey);
  assert.deepEqual(remoteCalls, [{ action: "setBrokerProviders", providers: [model.provider], models: [model] }]);
  assert.ok(!JSON.stringify(remoteCalls).includes(input.apiKey));
  localCalls.length = 0;
  remoteCalls.length = 0;
  await controller.invoke("agent.control", { ...input, action: "updateCustomModel", imageInput: true });
  assert.equal((localCalls[0] as typeof input).action, "updateCustomModel");
  assert.deepEqual(remoteCalls, [{ action: "setBrokerProviders", providers: [model.provider], models: [model] }]);
  assert.ok(!JSON.stringify(remoteCalls).includes(input.apiKey));
  localCalls.length = 0;
  remoteCalls.length = 0;
  await controller.invoke("agent.control", {
    ...input,
    action: "addCustomModels",
    models: [{ modelId: "a" }, { modelId: "b" }],
  });
  assert.equal((localCalls[0] as { action: string }).action, "addCustomModels");
  assert.deepEqual(remoteCalls, [{ action: "setBrokerProviders", providers: [model.provider], models: [model] }]);
  assert.ok(!JSON.stringify(remoteCalls).includes(input.apiKey));
  localCalls.length = 0;
  remoteCalls.length = 0;
  await controller.invoke("agent.control", { ...input, action: "discoverModels" });
  assert.equal((localCalls[0] as { action: string }).action, "discoverModels");
  assert.deepEqual(remoteCalls, [], "discovery runs on the desktop and does not forward keys");
  remoteCalls.length = 0;
  await controller.invoke("agent.control", { action: "getCustomModels" });
  assert.deepEqual(remoteCalls, []);
});

test("WSL shell commands keep the local main-process approval boundary", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  const calls: string[] = [];
  attachRemote(
    controller,
    async (route: string) => {
      calls.push(route);
      return [];
    },
    { defaultProjectTrust: "ask" },
  );
  const command = controller.invoke("shell.run", {
    command: "uname -a",
  });
  assert.equal(controller.hasPendingWork, true, "forwarded commands count while local approval is pending");
  const result = (await command) as { cancelled: boolean };
  assert.equal(result.cancelled, true);
  assert.deepEqual(calls, []);
  assert.equal(controller.hasPendingWork, false);
});

test("an approved remote command or deletion reaches its host marked as confirmed", async () => {
  // The host has nobody to ask and refuses what was not confirmed, so the
  // desktop's decision has to travel with the request.
  const controller = new MainController(
    root,
    {
      ...denied,
      async confirm() {
        return true;
      },
    },
    new HostContext({
      ...denied,
      async confirm() {
        return true;
      },
    }),
  );
  const forwarded: { route: string; input: unknown }[] = [];
  attachRemote(
    controller,
    async (route: string, input?: unknown) => {
      forwarded.push({ route, input });
      return [];
    },
    { defaultProjectTrust: "ask" },
  );
  const shell = await controller.invoke("shell.run", { command: "uname -a" });
  assert.notEqual((shell as { cancelled?: boolean }).cancelled, true);
  const deletion = await controller.invoke("session.delete", { path: "/remote/session.jsonl" });
  assert.notEqual((deletion as { cancelled?: boolean }).cancelled, true);
  assert.deepEqual(forwarded, [
    { route: "shell.run", input: { command: "uname -a", confirmed: true } },
    { route: "session.delete", input: { path: "/remote/session.jsonl", confirmed: true } },
  ]);
});

test("remote interactive terminals open without a second confirmation", async () => {
  const controller = new MainController(root, denied, new HostContext(denied));
  const calls: string[] = [];
  attachRemote(
    controller,
    async (route: string) => {
      calls.push(route);
      return { id: "remote-terminal" };
    },
    { defaultProjectTrust: "ask" },
  );
  const result = await controller.invoke("terminal.create", { cols: 80, rows: 24 });
  assert.deepEqual(
    { result, calls },
    {
      result: { id: "remote-terminal" },
      calls: ["terminal.create"],
    },
  );
});

test("remote terminals reject an invalid host response", async () => {
  const platform = {
    ...denied,
    async confirm() {
      return true;
    },
  };
  const controller = new MainController(root, platform, new HostContext(platform));
  attachRemote(controller, async () => undefined, { defaultProjectTrust: "always" });

  await assert.rejects(
    controller.invoke("terminal.create", { cols: 80, rows: 24 }),
    /Disconnect and reconnect the remote workspace/,
  );
});
