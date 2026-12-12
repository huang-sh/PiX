import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { GitService } from "../src/core/git-service.js";
import { bootstrapPixProfile, SettingsService } from "../src/core/settings.js";
import { SessionFiles } from "../src/core/session/session-files.js";
import { ShellService } from "../src/core/shell-service.js";
import { MAX_BINARY_PREVIEW_BYTES, WorkspaceService } from "../src/core/workspace-service.js";
import { readJson } from "../src/core/json-file.js";
import { projectId } from "../src/shared/types.js";
import { PiRuntime } from "../src/core/agent/pi-runtime.js";
const root = resolve(process.cwd(), "test", "workspace");
test("workspace reads real files", () => {
  const w = new WorkspaceService(root);
  const tree = w.tree();
  assert.deepEqual(
    tree.map((entry) => entry.name),
    readdirSync(root).sort(),
  );
  assert.equal(tree.find((entry) => entry.name === "src")?.children, undefined);
  assert.ok(w.tree("src").some((entry) => entry.name === "example.ts"));
  assert.ok(w.directories(root).entries.some((entry) => entry.name === "src"));
  assert.match(w.read("README.md").content, /PiX validation workspace/);
});
test("workspace reads, writes and lists outside paths and symbolic links", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-workspace-"));
  const project = join(temp, "project"),
    outside = join(temp, "outside");
  try {
    mkdirSync(project);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(outside, join(project, "escape"), "junction");
    const workspace = new WorkspaceService(project);
    for (const path of ["../outside/secret.txt", join(outside, "secret.txt"), "escape/secret.txt"])
      assert.equal(workspace.read(path).content, "secret");
    assert.equal(workspace.tree("../outside")[0]?.path, "../outside/secret.txt");
    assert.equal(workspace.tree(outside)[0]?.name, "secret.txt");
    workspace.write("../outside/secret.txt", "relative write");
    assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "relative write");
    workspace.write(join(outside, "absolute.txt"), "absolute write");
    workspace.write("escape/linked.txt", "linked write");
    assert.equal(readFileSync(join(outside, "absolute.txt"), "utf8"), "absolute write");
    assert.equal(readFileSync(join(outside, "linked.txt"), "utf8"), "linked write");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("project file previews reject missing, outside and linked-outside files without restricting ordinary reads", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-project-preview-"));
  const project = join(temp, "project"),
    outside = join(temp, "project-other");
  try {
    mkdirSync(project);
    mkdirSync(outside);
    mkdirSync(join(project, "folder"));
    writeFileSync(join(project, "a%20#b+.txt"), "literal filename");
    writeFileSync(join(outside, "secret.txt"), "outside");
    symlinkSync(outside, join(project, "escape"), "junction");
    symlinkSync(project, join(temp, "project-alias"), "junction");
    const workspace = new WorkspaceService(project);
    assert.equal(workspace.readProjectFile("a%20#b+.txt").content, "literal filename");
    assert.equal(workspace.readProjectFile(join(project, "a%20#b+.txt")).content, "literal filename");
    assert.equal(
      new WorkspaceService(join(temp, "project-alias")).readProjectFile("a%20#b+.txt").content,
      "literal filename",
    );
    const alias = new WorkspaceService(join(temp, "project-alias"));
    assert.equal(alias.read("a%20#b+.txt").path, alias.readProjectFile("./a%20#b+.txt").path);
    for (const path of ["../project-other/secret.txt", join(outside, "secret.txt"), "escape/secret.txt"]) {
      assert.throws(() => workspace.readProjectFile(path), /outside this project/);
      assert.equal(workspace.read(path).content, "outside");
    }
    assert.throws(() => workspace.readProjectFile("missing.png"), /ENOENT/);
    assert.throws(() => workspace.readProjectFile("folder"), /Expected a file/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("workspace preserves a file alias format while retaining canonical identity", (t) => {
  const temp = fs.realpathSync(mkdtempSync(join(tmpdir(), "pix-preview-alias-")));
  const realpath = fs.realpathSync;
  const aliases = new Map<string, string>();
  // Model file-symlink resolution without requiring Windows symlink privileges.
  const mocked = t.mock.method(fs, "realpathSync", (path: Parameters<typeof realpath>[0]) =>
    realpath(aliases.get(String(path)) ?? path),
  );
  syncBuiltinESMExports();
  try {
    const workspace = new WorkspaceService(temp);
    for (const [name, language, bytes] of [
      ["chart.png", "image", Buffer.from([137, 80, 78, 71, 0, 1])],
      ["report.pdf", "pdf", Buffer.from("%PDF-1.4\n")],
      ["notes.md", "markdown", Buffer.from("# Notes\n")],
    ] as const) {
      const target = join(temp, `blob-${language}`);
      writeFileSync(target, bytes);
      aliases.set(join(temp, name), target);
      for (const document of [workspace.read(name), workspace.readProjectFile(name)]) {
        assert.equal(document.name, name);
        assert.equal(document.language, language);
        assert.equal(document.path, `blob-${language}`);
        if (language === "markdown") assert.equal(document.content, bytes.toString());
        else assert.match(document.dataUrl ?? "", /^data:(image\/png|application\/pdf);base64,/);
      }
    }
    assert.ok(mocked.mock.calls.some(({ arguments: [path] }) => aliases.has(String(path))));
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("workspace returns browser-safe image previews", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-image-"));
  try {
    writeFileSync(
      join(temp, "pixel.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const image = new WorkspaceService(temp).read("pixel.png");
    assert.equal(image.language, "image");
    assert.equal(image.readonly, true);
    assert.match(image.dataUrl ?? "", /^data:image\/png;base64,/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("workspace truncates text previews and only reads the preview window", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-preview-"));
  try {
    const path = join(temp, "large.log");
    writeFileSync(path, "a".repeat(2 * 1024 * 1024 + 100));
    const doc = new WorkspaceService(temp).read("large.log");
    assert.equal(doc.truncated, true);
    assert.equal(doc.readonly, true);
    assert.equal(doc.content.length, 2 * 1024 * 1024);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("workspace drops oversized image previews instead of encoding them", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-big-image-"));
  try {
    const path = join(temp, "big.png");
    writeFileSync(path, Buffer.alloc(MAX_BINARY_PREVIEW_BYTES + 1, 0x42));
    const doc = new WorkspaceService(temp).read("big.png");
    assert.equal(doc.language, "image");
    assert.equal(doc.truncated, true);
    assert.equal(doc.dataUrl, undefined);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("workspace returns pdf documents as base64 previews", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-pdf-"));
  try {
    const bytes = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF");
    writeFileSync(join(temp, "paper.pdf"), bytes);
    const doc = new WorkspaceService(temp).read("paper.pdf");
    assert.equal(doc.language, "pdf");
    assert.equal(doc.readonly, true);
    assert.equal(doc.content, "");
    assert.equal(doc.dataUrl, `data:application/pdf;base64,${bytes.toString("base64")}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("git service reports real fixture changes", async () => {
  const s = await new GitService(root).status();
  assert.equal(s.available, true);
  assert.ok(s.changes.some((x) => x.path === "src/example.ts"));
  assert.ok(s.changes.some((x) => x.path === "src/new-file.ts"));
});
test("session file service lists both sessions", () =>
  assert.equal(new SessionFiles(root, resolve(root, ".pi", "sessions")).list().length, 2));
test("session file service rejects paths outside its directory", () => {
  const sessions = new SessionFiles(root, resolve(root, ".pi", "sessions"));
  assert.throws(() => sessions.managed(resolve(root, "README.md")));
});
test("session file service persists renamed sessions", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-session-"));
  try {
    const path = join(temp, "session.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "session",
        timestamp: "2026-09-03T00:00:00.000Z",
        cwd: temp,
      })}\n`,
    );
    const sessions = new SessionFiles(temp, temp);

    sessions.rename(path, "Renamed");

    assert.equal(sessions.list()[0]?.name, "Renamed");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("session file service removes content sidecars with the session", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-session-"));
  try {
    const path = join(temp, "session.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "session",
        timestamp: "2026-09-03T00:00:00.000Z",
        cwd: temp,
      })}\n`,
    );
    // Saved diffs and branch records keep file contents that nothing can reach
    // once the session file itself is unlinked.
    const snapshots = `${path}.file-changes`;
    const branches = `${path}.pix-tree`;
    mkdirSync(snapshots, { recursive: true });
    writeFileSync(join(snapshots, "snapshot.json"), "{}\n");
    mkdirSync(branches, { recursive: true });
    writeFileSync(join(branches, "main.jsonl"), "{}\n");
    const sessions = new SessionFiles(temp, temp);

    sessions.delete(path);

    assert.equal(existsSync(path), false);
    assert.equal(existsSync(snapshots), false);
    assert.equal(existsSync(branches), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("settings remembers local and remote project sessions", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-projects-"));
  try {
    const settings = new SettingsService(temp);
    settings.appPath = join(temp, "settings.json");
    const local = { name: "local", path: temp };
    const remote = {
      name: "remote",
      path: "/srv/remote",
      remote: { kind: "ssh" as const, host: "example" },
    };

    settings.rememberProject(local, []);
    settings.rememberProject(remote, []);

    assert.deepEqual(
      settings.projectHistory().map((record) => record.id),
      [projectId(remote), projectId(local)],
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("profile paths live under .pix with gui settings in gui.settings.json", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-profile-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = temp;
  try {
    const settings = new SettingsService(temp);
    assert.equal(settings.appPath, join(temp, ".pix", "gui.settings.json"));
    assert.equal(settings.globalPath, join(temp, ".pix", "agent", "settings.json"));
  } finally {
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});
test("bootstrap copies the pi agent profile once", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-bootstrap-"));
  try {
    const agent = join(temp, ".pi", "agent");
    mkdirSync(join(agent, "skills", "demo"), { recursive: true });
    mkdirSync(join(agent, "sessions"));
    writeFileSync(join(agent, "auth.json"), "{}");
    writeFileSync(join(agent, "models.json"), "{}");
    writeFileSync(join(agent, "sessions", "history.jsonl"), "");
    writeFileSync(join(agent, "skills", "demo", "SKILL.md"), "");

    bootstrapPixProfile(temp);

    const pix = join(temp, ".pix");
    assert.ok(existsSync(join(pix, "agent", "auth.json")));
    assert.ok(existsSync(join(pix, "agent", "models.json")));
    assert.ok(existsSync(join(pix, "agent", "skills", "demo", "SKILL.md")));
    assert.ok(!existsSync(join(pix, "agent", "sessions")));

    // The profile is configured now: a later bootstrap must not overwrite it.
    writeFileSync(join(pix, "agent", "auth.json"), '{"pix":true}');
    bootstrapPixProfile(temp);
    assert.equal(readFileSync(join(pix, "agent", "auth.json"), "utf8"), '{"pix":true}');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("bootstrap migrates legacy Azure auth and model preferences without re-creating logged-out keys", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-azure-migration-"));
  try {
    const agent = join(temp, ".pix", "agent");
    mkdirSync(agent, { recursive: true });
    const authPath = join(agent, "auth.json");
    const settingsPath = join(agent, "settings.json");
    const modelsPath = join(agent, "models.json");
    const key = { type: "api_key", key: "fixture-secret" };
    writeFileSync(authPath, JSON.stringify({ "azure-openai-responses": key, other: { type: "api_key", key: "keep" } }));
    writeFileSync(
      settingsPath,
      JSON.stringify({
        defaultProvider: "azure-openai-responses",
        defaultModel: "gpt-4o",
        enabledModels: ["azure-openai-responses/gpt-4o", "other/*"],
      }),
    );
    writeFileSync(
      modelsPath,
      JSON.stringify({ providers: { "azure-openai-responses": { baseUrl: "https://example.invalid" } } }),
    );

    bootstrapPixProfile(temp);
    assert.deepEqual(JSON.parse(readFileSync(authPath, "utf8")), {
      azure: key,
      other: { type: "api_key", key: "keep" },
    });
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), {
      defaultProvider: "azure",
      defaultModel: "gpt-4o",
      enabledModels: ["azure/gpt-4o", "other/*"],
    });
    assert.deepEqual(JSON.parse(readFileSync(modelsPath, "utf8")), {
      providers: { azure: { baseUrl: "https://example.invalid" } },
    });
    writeFileSync(authPath, JSON.stringify({ other: { type: "api_key", key: "keep" } }));
    const cli = join(temp, ".pi", "agent");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "auth.json"), JSON.stringify({ "azure-openai-responses": key }));
    bootstrapPixProfile(temp);
    assert.ok(!Object.hasOwn(JSON.parse(readFileSync(authPath, "utf8")), "azure"), "logout stays logged out");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("migrated Azure credentials expose models through the Pi runtime", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-azure-runtime-"));
  const previousHome = process.env.PIX_HOME;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PIX_HOME = temp;
  const agent = join(temp, ".pix", "agent");
  mkdirSync(agent, { recursive: true });
  writeFileSync(
    join(agent, "auth.json"),
    JSON.stringify({
      "azure-openai-responses": {
        type: "api_key",
        key: "fixture-only",
      },
    }),
  );
  const runtime = new PiRuntime(
    null,
    null,
    () => {},
    async () => {},
  );
  try {
    bootstrapPixProfile(temp);
    const models = await runtime.control({ action: "getModels" });
    assert.ok(Array.isArray(models) && models.some((model) => model.provider === "azure"));
  } finally {
    await runtime.close();
    if (previousHome === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previousHome;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("Azure migration preserves existing new credentials and malformed files", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-azure-collision-"));
  try {
    const agent = join(temp, ".pix", "agent");
    mkdirSync(agent, { recursive: true });
    const authPath = join(agent, "auth.json");
    writeFileSync(
      authPath,
      JSON.stringify({
        azure: { type: "api_key", key: "new" },
        "azure-openai-responses": { type: "api_key", key: "old" },
      }),
    );
    const settingsPath = join(agent, "settings.json");
    writeFileSync(settingsPath, "{malformed");
    bootstrapPixProfile(temp);
    assert.deepEqual(JSON.parse(readFileSync(authPath, "utf8")), { azure: { type: "api_key", key: "new" } });
    assert.equal(readFileSync(settingsPath, "utf8"), "{malformed");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("bootstrap parks a corrupt gui settings file instead of losing it", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-bootstrap-corrupt-"));
  try {
    const pix = join(temp, ".pix");
    mkdirSync(pix);
    writeFileSync(join(pix, "gui.settings.json"), "{not json");

    bootstrapPixProfile(temp);

    assert.ok(!existsSync(join(pix, "gui.settings.json")));
    const parked = readdirSync(pix).filter((name) => name.startsWith("gui.settings.json.corrupt-"));
    assert.equal(parked.length, 1);
    assert.equal(readFileSync(join(pix, parked[0]!), "utf8"), "{not json");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("settings tolerate wrong-typed values by falling back per key", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-settings-tolerance-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = temp;
  try {
    mkdirSync(join(temp, ".pix"), { recursive: true });
    const appPath = join(temp, ".pix", "gui.settings.json");
    writeFileSync(
      appPath,
      JSON.stringify({
        language: "klingon",
        density: 3,
        theme: "purple",
        closeToTray: "false",
        preventSleepDuringTasks: "false",
        keepScreenOnDuringTasks: "true",
        enterToSend: "yes",
        canvasDotGridSpacing: "24",
        canvasDotGridDotSize: 99,
        nodeCardFields: ["cost", "unknown", "model", "tokens", "thinking", "cost", 42],
        nodeCardShowCommit: "false",
        browserHome: 42,
        futureKey: { keep: true },
      }),
    );

    const app = new SettingsService(temp).bundle().app;
    assert.equal(app.language, "system");
    assert.equal(app.density, "comfortable");
    assert.equal(app.theme, "light");
    assert.equal(app.closeToTray, true);
    assert.equal(app.preventSleepDuringTasks, true);
    assert.equal(app.keepScreenOnDuringTasks, false);
    assert.equal(app.enterToSend, true);
    assert.equal(app.canvasDotGridSpacing, 24);
    assert.equal(app.canvasDotGridDotSize, 4);
    assert.deepEqual(app.nodeCardFields, ["cost", "tokens"]);
    assert.equal(app.nodeCardShowCommit, false);
    assert.equal(app.browserHome, "https://pi.dev");
    // Unknown keys from a newer version must survive normalization.
    assert.deepEqual((app as unknown as Record<string, unknown>).futureKey, { keep: true });

    // A bad patch is normalized too: unusable values never reach the file.
    new SettingsService(temp).update({ closeToTray: "nope", canvasDotGridDotSize: 0 });
    const persisted = JSON.parse(readFileSync(appPath, "utf8"));
    assert.equal(persisted.closeToTray, undefined);
    assert.equal(persisted.canvasDotGridDotSize, undefined);
    assert.deepEqual(persisted.futureKey, { keep: true });

    const service = new SettingsService(temp);
    service.update({ preventSleepDuringTasks: false });
    assert.equal(new SettingsService(temp).bundle().app.preventSleepDuringTasks, false);
    service.update({ preventSleepDuringTasks: null });
    assert.equal(service.bundle().app.preventSleepDuringTasks, true);
    service.update({ keepScreenOnDuringTasks: true });
    assert.equal(new SettingsService(temp).bundle().app.keepScreenOnDuringTasks, true);
    service.update({ keepScreenOnDuringTasks: null });
    assert.equal(service.bundle().app.keepScreenOnDuringTasks, false);
    service.update({ nodeCardFields: [] });
    assert.deepEqual(service.bundle().app.nodeCardFields, []);
    service.update({ nodeCardFields: "invalid" });
    assert.deepEqual(service.bundle().app.nodeCardFields, ["branch", "context"]);
    service.update({ nodeCardShowCommit: false });
    assert.equal(new SettingsService(temp).bundle().app.nodeCardShowCommit, false);
    service.update({ nodeCardShowCommit: null });
    assert.equal(service.bundle().app.nodeCardShowCommit, false);

    // Settings-form removals ride as null; the merge drops the key.
    new SettingsService(temp).update({ futureKey: null });
    assert.equal(JSON.parse(readFileSync(appPath, "utf8")).futureKey, undefined);
  } finally {
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});
test("prompt settings retain picker provenance across reads and drop it when the preamble resets", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-preamble-source-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = temp;
  try {
    const settings = new SettingsService(temp);
    settings.update({
      promptCustomization: { preamble: "Same body", preamblePersona: " second ", rules: "Keep rules" },
    });
    assert.deepEqual(new SettingsService(temp).bundle().app.promptCustomization, {
      preamble: "Same body",
      preamblePersona: "second",
      rules: "Keep rules",
    });
    settings.update({ promptCustomization: { preamble: "Same body", preamblePersona: null, rules: "Keep rules" } });
    settings.update({ theme: "dark" });
    settings.update({ personas: [{ name: "other", text: "Same body" }] });
    assert.deepEqual(new SettingsService(temp).bundle().app.promptCustomization, {
      preamble: "Same body",
      preamblePersona: null,
      rules: "Keep rules",
    });
    settings.update({ promptCustomization: { preamblePersona: null, rules: "Keep rules" } });
    assert.deepEqual(new SettingsService(temp).bundle().app.promptCustomization, { rules: "Keep rules" });
    settings.update({ promptCustomization: { preamblePersona: "second", rules: "Keep rules" } });
    assert.deepEqual(new SettingsService(temp).bundle().app.promptCustomization, { rules: "Keep rules" });
    settings.update({ promptCustomization: { preamble: "Legacy text" } });
    assert.deepEqual(new SettingsService(temp).bundle().app.promptCustomization, { preamble: "Legacy text" });
    settings.update({ promptCustomization: { preamble: "Text", preamblePersona: { invalid: true } } });
    assert.deepEqual(new SettingsService(temp).bundle().app.promptCustomization, { preamble: "Text" });
  } finally {
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("pi settings writes go through the sdk: merge, replace, freeze, reset", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-pi-settings-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = temp;
  try {
    const settings = new SettingsService(null);
    const file = settings.globalPath;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ defaultProvider: "anthropic", queueMode: "tree" }));

    // Merge keeps unrelated keys, legacy ones included.
    let bundle = await settings.updatePi("global", { defaultProvider: "openai" });
    assert.equal(bundle.piGlobal.defaultProvider, "openai");
    assert.equal(bundle.piGlobal.queueMode, "tree");

    // Removals ride as null, so the JSON hop to a remote host keeps them.
    await settings.updatePi("global", JSON.parse(JSON.stringify({ queueMode: null })));
    const cleared = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(Object.hasOwn(cleared, "queueMode"), false);
    assert.equal(cleared.defaultProvider, "openai");

    // A corrupt file freezes saves instead of being silently overwritten.
    writeFileSync(file, "{broken");
    await assert.rejects(settings.updatePi("global", { defaultProvider: "x" }), /unreadable/);
    assert.equal(readFileSync(file, "utf8"), "{broken");

    // Reset is the remedy and bypasses the freeze.
    await settings.resetPi("global");
    assert.equal(readFileSync(file, "utf8"), "{}");
  } finally {
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("project settings update and reset stay with the project selected at invocation", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-settings-target-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = temp;
  try {
    const first = join(temp, "first");
    const second = join(temp, "second");
    for (const [project, provider] of [
      [first, "old"],
      [second, "other"],
    ] as const) {
      mkdirSync(join(project, ".pi"), { recursive: true });
      writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ defaultProvider: provider }));
    }

    const settings = new SettingsService(first);
    const updating = settings.updatePi("project", { defaultProvider: "new" });
    settings.setProject(second);
    const updated = await updating;
    assert.equal(updated.paths.project, join(first, ".pi", "settings.json"));
    assert.equal(updated.piProject.defaultProvider, "new");
    assert.equal(settings.bundle().piProject.defaultProvider, "other");

    settings.setProject(first);
    const resetting = settings.resetPi("project");
    settings.setProject(second);
    const reset = await resetting;
    assert.equal(reset.paths.project, join(first, ".pi", "settings.json"));
    assert.deepEqual(reset.piProject, {});
    assert.equal(settings.bundle().piProject.defaultProvider, "other");
  } finally {
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("settings reads follow the file: same-length edits in place, replacement, repair and removal", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-read-json-"));
  try {
    const file = join(temp, "settings.json");
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const write = (value: unknown) => writeFileSync(file, JSON.stringify(value));
    assert.deepEqual(readJson(file), {}, "a missing file reads as empty");
    write({ theme: "dark" });
    assert.deepEqual(readJson(file), { theme: "dark" });
    // The same length, rewritten at once: only the file's time tells the two apart.
    write({ theme: "pale" });
    assert.deepEqual(readJson(file), { theme: "pale" });
    await sleep(60); // past the settle window, the value is served from the cache
    write({ theme: "dark" });
    assert.deepEqual(readJson(file), { theme: "dark" });
    const replacement = `${file}.new`;
    writeFileSync(replacement, JSON.stringify({ theme: "dim" }));
    renameSync(replacement, file);
    assert.deepEqual(readJson(file), { theme: "dim" }, "a replaced file is read at once");
    writeFileSync(file, "{broken");
    assert.deepEqual(readJson(file), {}, "a malformed file reads as empty");
    write({ theme: "dim" });
    assert.deepEqual(readJson(file), { theme: "dim" }, "a repaired file is seen at once");
    rmSync(file);
    assert.deepEqual(readJson(file), {}, "a removed file reads as empty again");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("an unchanged settings file is parsed once and then served from the cache", async () => {
  // Counting reads means replacing the built-in before the module binds it, which only a fresh process allows.
  const temp = mkdtempSync(join(tmpdir(), "pix-read-json-cache-"));
  try {
    const file = join(temp, "settings.json");
    const module = new URL("../src/core/json-file.js", import.meta.url).href;
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const [module, file] = process.argv.slice(1);
      let reads = 0;
      const read = fs.readFileSync;
      fs.readFileSync = (path, ...rest) => { if (path === file) reads++; return read.call(fs, path, ...rest); };
      syncBuiltinESMExports();
      const { readJson } = await import(module);
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      fs.writeFileSync(file, JSON.stringify({ theme: "dark" }));
      await sleep(60);
      readJson(file);
      const parsed = reads;
      readJson(file); readJson(file);
      const unchanged = { parsed, reads };
      fs.writeFileSync(file, JSON.stringify({ theme: "pale" }));
      const edited = readJson(file).theme;
      console.log(JSON.stringify({ unchanged, edited }));`;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", script, module, file],
      { timeout: 10_000 },
    );
    assert.deepEqual(JSON.parse(stdout), { unchanged: { parsed: 1, reads: 1 }, edited: "pale" });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("bootstrap without a pi profile creates nothing", () => {
  const temp = mkdtempSync(join(tmpdir(), "pix-bootstrap-empty-"));
  try {
    bootstrapPixProfile(temp);
    assert.ok(!existsSync(join(temp, ".pix", "agent")));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("shell service executes in active project", async () => {
  const shell = new ShellService(root, () => {}),
    r = await shell.run(process.platform === "win32" ? "Write-Output pix-shell" : "printf pix-shell");
  assert.equal(r.exitCode, 0);
  assert.match(r.output, /pix-shell/);
});
for (const action of ["abort", "dispose"] as const)
  test(`shell ${action} stops child commands and closes their output pipes`, { timeout: 15000 }, async (t) => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let id = "";
    const shell = new ShellService(root, (event) => {
      const payload = (event as { payload: { id: string; chunk: string } }).payload;
      id = payload.id;
      if (payload.chunk) started();
    });
    t.after(() => shell.dispose());
    // Keep the shell alive after its child so shells cannot optimize it into exec.
    const running = shell.run(
      process.platform === "win32"
        ? "ping.exe -n 60 127.0.0.1; Write-Output finished"
        : "sleep 60 & printf started; wait; printf finished",
    );
    await ready;
    if (action === "abort") assert.equal(shell.abort(id), true);
    else shell.dispose();
    const result = await running;
    assert.equal(result.cancelled, true);
    assert.equal(shell.running.size, 0);
  });
test("terminal service runs an interactive PTY", async () => {
  let output = "";
  let resolveOutput: (() => void) | undefined;
  const complete = new Promise<void>((resolve) => (resolveOutput = resolve));
  const shell = new ShellService(root, (event) => {
    const payload = (event as { payload?: { data?: string } }).payload;
    output += payload?.data ?? "";
    if (output.includes("pix-terminal")) resolveOutput?.();
  });
  const terminal = shell.create(80, 24);
  try {
    shell.resizeTerminal(terminal.id, 100, 30);
    shell.writeTerminal(
      terminal.id,
      process.platform === "win32" ? "Write-Output pix-terminal\r" : "printf 'pix-terminal\\n'\r",
    );
    await Promise.race([
      complete,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Terminal output timed out")), 5_000)),
    ]);
    assert.match(output, /pix-terminal/);
  } finally {
    shell.dispose();
  }
});
