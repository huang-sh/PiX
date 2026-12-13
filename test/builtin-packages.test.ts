import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isBundledExtension, resolveBuiltinPackages } from "../src/core/agent/builtin-packages.js";

const PACKAGE_NAME = "@ff-labs/pi-fff";

function packageMarker(dir: string): string {
  const packageDir = join(dir, PACKAGE_NAME);
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), "{}");
  return packageDir;
}

test("finds the bundled package in the packaged app layout", () => {
  const root = mkdtempSync(join(tmpdir(), "pix-builtin-"));
  try {
    // Mirrors electron-builder extraResources "pi-builtin" which nests the
    // package under a node_modules-style directory.
    const packageDir = packageMarker(join(root, "resources", "pi-builtin", "node_modules"));
    const moduleDir = join(root, "resources", "app.asar", "dist", "core");
    assert.deepEqual(resolveBuiltinPackages(moduleDir), [packageDir]);
    assert.equal(isBundledExtension(moduleDir, join(packageDir, "src", "index.ts")), true);
    assert.equal(isBundledExtension(moduleDir, join(`${packageDir}-other`, "index.ts")), false);
    assert.equal(isBundledExtension(moduleDir, join(root, "user-extension.ts")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("finds the bundled package in the dev and server layouts via node_modules", () => {
  const root = mkdtempSync(join(tmpdir(), "pix-builtin-"));
  try {
    const packageDir = packageMarker(join(root, "node_modules"));
    for (const moduleDir of [
      join(root, "out", "main"), // dev Electron run
      join(root, "dist", "core"), // installed server host
      join(root, "server", "dist", "core"), // source CLI build
    ]) {
      assert.deepEqual(resolveBuiltinPackages(moduleDir), [packageDir]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prefers the packaged layout over node_modules when both exist", () => {
  const root = mkdtempSync(join(tmpdir(), "pix-builtin-"));
  try {
    const packaged = packageMarker(join(root, "resources", "pi-builtin", "node_modules"));
    packageMarker(join(root, "node_modules"));
    const moduleDir = join(root, "resources", "app.asar", "dist", "core");
    assert.deepEqual(resolveBuiltinPackages(moduleDir), [packaged]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("returns empty when no bundled package exists on disk", () => {
  const root = mkdtempSync(join(tmpdir(), "pix-builtin-"));
  try {
    assert.deepEqual(resolveBuiltinPackages(join(root, "out", "main")), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a user-installed npm source in any scope suppresses the bundled copy", () => {
  const root = mkdtempSync(join(tmpdir(), "pix-builtin-"));
  try {
    packageMarker(join(root, "node_modules"));
    const moduleDir = join(root, "out", "main");
    const forms = [
      [`npm:${PACKAGE_NAME}`],
      [`npm:${PACKAGE_NAME}@0.4.0`],
      [{ source: `npm:${PACKAGE_NAME}@0.10.6` }],
      [{ source: `npm:${PACKAGE_NAME}`, autoload: false }],
    ];
    for (const packages of forms) {
      const settings = { getPackages: () => packages };
      assert.deepEqual(
        resolveBuiltinPackages(moduleDir, settings),
        [],
        `expected suppression for ${JSON.stringify(packages)}`,
      );
    }
    // A project packages list replaces the user-level list in the merged
    // getPackages() view; the user-level install must still suppress.
    const scoped = {
      getPackages: () => ["npm:other/project-package"],
      getGlobalSettings: () => ({ packages: [`npm:${PACKAGE_NAME}`] }),
      getProjectSettings: () => ({ packages: ["npm:other/project-package"] }),
    };
    assert.deepEqual(resolveBuiltinPackages(moduleDir, scoped), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unrelated or same-prefix packages do not suppress the bundled copy", () => {
  const root = mkdtempSync(join(tmpdir(), "pix-builtin-"));
  try {
    const packageDir = packageMarker(join(root, "node_modules"));
    const moduleDir = join(root, "out", "main");
    for (const packages of [
      [],
      ["npm:@ff-labs/pi-fff-extra"],
      [{ source: "npm:@ff-labs/other" }],
      ["git:github.com/dmtrKovalenko/fff"],
      ["/local/path/extensions"],
    ]) {
      const settings = { getPackages: () => packages };
      assert.deepEqual(resolveBuiltinPackages(moduleDir, settings), [packageDir]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pi loads bundled FFF as a temporary extension without changing user settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "pix-builtin-agent-"));
  try {
    const pi = await import("@earendil-works/pi-coding-agent");
    const agentDir = join(root, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "Keep the user's custom instructions.");
    const settingsManager = pi.SettingsManager.create(root, agentDir);
    const services = await pi.createAgentSessionServices({
      cwd: root,
      agentDir,
      settingsManager,
      resourceLoaderOptions: {
        additionalExtensionPaths: resolveBuiltinPackages(dirname(fileURLToPath(import.meta.url)), settingsManager),
      },
    });
    const { extensions, errors } = services.resourceLoader.getExtensions();
    assert.deepEqual(errors, []);
    const extension = extensions.find((entry) => entry.commands.has("fff-mode"));
    assert.ok(extension);
    assert.equal(extension.sourceInfo.source, "cli");
    assert.equal(extension.sourceInfo.scope, "temporary");
    assert.match(extension.path, /pi-fff/);
    const { session } = await pi.createAgentSessionFromServices({
      services,
      sessionManager: pi.SessionManager.inMemory(root),
    });
    try {
      assert.match(session.systemPrompt, /Keep the user's custom instructions\./);
      assert.deepEqual(services.resourceLoader.getAppendSystemPrompt(), ["Keep the user's custom instructions."]);
      await session.reload();
      assert.deepEqual(services.resourceLoader.getAppendSystemPrompt(), ["Keep the user's custom instructions."]);
    } finally {
      session.dispose();
    }
    assert.deepEqual(settingsManager.getPackages(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
