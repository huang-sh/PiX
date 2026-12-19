import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
const root = resolve(process.cwd(), "src");
const walk = (d: string): string[] =>
  readdirSync(d).flatMap((n: string) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
test("Pi execution stays in runtime adapters; the terminal imports only Pi presentation components", () => {
  const hits = walk(root).filter((p) => readFileSync(p, "utf8").includes("@earendil-works/pi-coding-agent"));
  assert.deepEqual(
    hits.map((p) => p.replace(root, "").replaceAll("\\", "/")),
    [
      "/cli/tui.ts",
      "/core/agent/extensions/file-changes.ts",
      "/core/agent/extensions/git-branch.ts",
      "/core/agent/extensions/prompt-override.ts",
      "/core/agent/pi-sdk.ts",
      "/core/agent/sdk-internals.ts",
      "/core/archive/conversation-archive-model.ts",
      "/core/archive/conversation-archive-service.ts",
      "/core/archive/conversation-archive.ts",
      "/core/archive/extensions/conversation-archive.ts",
      "/core/pixie/pixie-extension.ts",
      "/core/pixie/pixie-runtime.ts",
      "/core/pixie/pixie-sdk.ts",
      "/core/pixie/pixie-tidy.ts",
    ],
  );
  assert.doesNotMatch(
    readFileSync(join(root, "cli/tui.ts"), "utf8"),
    /\b(?:createAgentSession|AgentSessionRuntime|SessionManager|createCodingTools|InteractiveMode)\b/,
  );
});
test("the SDK's non-entry modules load only through sdk-internals", () => {
  const hits = walk(root).filter((p) => readFileSync(p, "utf8").includes("import.meta.resolve"));
  assert.deepEqual(
    hits.map((p) => p.replace(root, "").replaceAll("\\", "/")),
    ["/core/agent/sdk-internals.ts"],
  );
});

const srcPath = (p: string) =>
  p
    .replace(root, "")
    .replaceAll("\\", "/")
    .replace(/\.(?:ts|js)$/, "");
const coreSources = () => walk(join(root, "core")).filter((p) => p.endsWith(".ts"));
/** A module of Pixie's own directory. */
const isPixie = (p: string) => srcPath(p).startsWith("/core/pixie/");
/** A module's imports, by path under src: every one it names, and those that survive compilation. */
function imports(file: string) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const all = new Set<string>(),
    values = new Set<string>();
  for (const statement of source.statements) {
    if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) || !statement.moduleSpecifier)
      continue;
    const spec = statement.moduleSpecifier;
    if (!ts.isStringLiteral(spec) || !spec.text.startsWith(".")) continue;
    const to = srcPath(resolve(dirname(file), spec.text));
    all.add(to);
    if (ts.isExportDeclaration(statement)) {
      if (!statement.isTypeOnly) values.add(to);
      continue;
    }
    const clause = statement.importClause;
    const named =
      clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : undefined;
    // `import type`, and named imports that are all `type`, are erased; a default, namespace or side-effect import is not.
    const typesOnly = clause?.isTypeOnly || Boolean(named?.length && !named.some((element) => !element.isTypeOnly));
    if (!typesOnly) values.add(to);
  }
  return { all: [...all].sort(), values: [...values].sort() };
}
const importersOf = (module: string) =>
  walk(root)
    .filter((p) => p.endsWith(".ts") && imports(p).all.includes(module))
    .map(srcPath)
    .sort();
/** Runtime import cycles among the sources: a type import is erased, so only value imports can bind modules into a ring. */
function valueCycles() {
  const edges = new Map(
    walk(root)
      .filter((p) => p.endsWith(".ts"))
      .map((file): [string, string[]] => [srcPath(file), imports(file).values]),
  );
  const state = new Map<string, 1 | 2>(),
    stack: string[] = [],
    cycles: string[] = [];
  const visit = (id: string) => {
    state.set(id, 1);
    stack.push(id);
    for (const next of edges.get(id) ?? []) {
      if (state.get(next) === 1) cycles.push([...stack.slice(stack.indexOf(next)), next].join(" -> "));
      else if (!state.get(next)) visit(next);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const id of edges.keys()) if (!state.get(id)) visit(id);
  return cycles.sort();
}

test("no module needs another that needs it back at runtime", () => {
  assert.deepEqual(valueCycles(), []);
});

test("lint enforces process boundaries for static and dynamic imports", async () => {
  const eslint = new ESLint();
  const cases = [
    { filePath: "src/core/controller.ts", source: 'import "../electron/desktop.js";', rule: "no-restricted-imports" },
    { filePath: "src/core/controller.ts", source: 'import("../host/client.js");', rule: "no-restricted-syntax" },
    { filePath: "src/renderer/api.ts", source: 'import("../core/controller.js");', rule: "no-restricted-syntax" },
    {
      filePath: "src/renderer/App.vue",
      source: '<script setup lang="ts">import(`../core/controller.js`);</script>',
      rule: "no-restricted-syntax",
    },
    { filePath: "src/renderer/api.ts", source: 'import("../shared/session.js");' },
  ];
  for (const { filePath, source, rule } of cases) {
    const [result] = await eslint.lintText(source, { filePath });
    assert.deepEqual(
      result!.messages.map(({ ruleId }) => ruleId),
      rule ? [rule] : [],
      source,
    );
  }
});

test("the WebSocket transport is a leaf, and only host links and their model halves dial it", () => {
  assert.deepEqual(imports(join(root, "core", "websocket-peer.ts")).values, ["/core/pending-requests"]);
  assert.deepEqual(importersOf("/core/websocket-peer"), [
    "/core/remote/host-launcher",
    "/core/remote/host-model-bridge",
    "/core/remote/host-model-relay",
    "/core/remote/remote-host-client",
    "/host/client",
    "/host/local-host",
    "/server/index",
  ]);
});

test("PiRuntime sits below the host and does not know Pixie or a transport", () => {
  const above = /^\/core\/(?:controller|host-context|websocket-peer)$|^\/core\/pixie\//;
  assert.deepEqual(
    imports(join(root, "core", "agent", "pi-runtime.ts")).all.filter((path) => above.test(path)),
    [],
  );
});

test("Pixie's runtime is named only by its own modules and the hosts that own it, and reaches no host layer itself", () => {
  const sources = coreSources();
  assert.deepEqual(
    sources
      .filter((p) => !isPixie(p) && /pixie-runtime\.js|PixieRuntime\b|host\.pixie\b/.test(readFileSync(p, "utf8")))
      .map(srcPath),
    ["/core/controller", "/core/host-context"],
  );
  const hostLayer =
    /^\/core\/(?:controller|host-context|websocket-peer|agent\/pi-runtime|graph\/graph-runtime|remote\/remote-pool|session\/session-registry)$/;
  assert.deepEqual(
    sources.filter(isPixie).flatMap((p) =>
      imports(p)
        .values.filter((path) => hostLayer.test(path))
        .map((path) => `${srcPath(p)} -> ${path}`),
    ),
    [],
  );
});

test("inside the core, only the route tables name the controller", () => {
  assert.deepEqual(
    importersOf("/core/controller").filter((path) => path.startsWith("/core/")),
    [
      "/core/pixie/pixie-routes",
      "/core/routes/app-routes",
      "/core/routes/remote-routes",
      "/core/routes/session-routes",
      "/core/routes/settings-routes",
      "/core/routes/workspace-routes",
    ],
  );
});
test("only Pixie's own modules observe its tasks or build its session", () => {
  const others = coreSources().filter((p) => !isPixie(p));
  const text = (p: string) => readFileSync(p, "utf8");
  // The delegation journal subscribes to the host's session snapshots; nothing pushes to it.
  assert.deepEqual(
    others.filter((p) => text(p).includes("tasks.observe(")).map((p) => basename(p)),
    ["host-context.ts"],
  );
  assert.doesNotMatch(others.map(text).join("\n"), /runPixieSdk|composePixieSystemPrompt|openPixieTaskDestination/);
});
test("the standalone host declares PiX's YAML runtime dependency", () => {
  const server = JSON.parse(readFileSync(resolve(process.cwd(), "server/package.json"), "utf8"));
  assert.ok(server.dependencies?.yaml, "host imports yaml from skill-files.ts; Pi's transitive copy is not sufficient");
});
test("sessions are dynamic and no demo session array is embedded", () => {
  const text = readFileSync(join(root, "renderer", "stores", "session.ts"), "utf8");
  assert.equal(text.includes("demoEntries"), false);
  assert.match(text, /session\.list|app\.bootstrap/);
});
test("Vue renderer owns four feature panels and a Vue Flow graph", () => {
  const renderer = join(root, "renderer");
  const files = [
    "features/navigator/SessionNavigator.vue",
    "features/graph/GraphPanel.vue",
    "features/graph/PromptNode.vue",
    "features/graph/DraftNode.vue",
    "features/branch-context/BranchContextPanel.vue",
    "features/tools/ToolPanel.vue",
    "features/workbench/Workbench.vue",
  ];
  for (const file of files) assert.ok(exists(join(renderer, file)), file);
  const graph = readFileSync(join(renderer, "features/graph/GraphPanel.vue"), "utf8");
  const workbench = readFileSync(join(renderer, "features/workbench/Workbench.vue"), "utf8");
  const app = readFileSync(join(renderer, "App.vue"), "utf8");
  assert.match(graph, /VueFlow/);
  assert.match(workbench, /<ResizablePanelGroup\b/);
  assert.match(
    readFileSync(join(renderer, "components/ui/resizable/ResizablePanelGroup.vue"), "utf8"),
    /<SplitterGroup\b/,
  );
  assert.match(app, /<KeepAlive>[\s\S]*<Workbench/);
  assert.equal(exists(join(renderer, "app.ts")), false);
});
const rendererRoot = join(root, "renderer");
const rendererPath = (p: string) => p.replace(rendererRoot, "").replaceAll("\\", "/");
function importPaths(file: string): string[] {
  const source = readFileSync(file, "utf8");
  const scripts = file.endsWith(".vue")
    ? [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]!).join("\n")
    : source;
  return ts
    .preProcessFile(scripts, true, true)
    .importedFiles.map(({ fileName }) => fileName)
    .filter((path) => path.startsWith("."))
    .map((path) => rendererPath(resolve(dirname(file), path)));
}
const rendererImporters = (accepts: (path: string) => boolean) =>
  walk(rendererRoot)
    .filter((p) => /\.(?:ts|vue)$/.test(p) && importPaths(p).some(accepts))
    .map(rendererPath)
    .sort();
test("renderer reaches the preload bridge only through api.ts", () => {
  const hits = walk(rendererRoot).filter((p) =>
    /\b(?:window|globalThis)\s*(?:\??\.\s*pix\b|(?:\?\.\s*)?\[\s*["']pix["']\s*\])/.test(readFileSync(p, "utf8")),
  );
  assert.deepEqual(hits.map(rendererPath), ["/api.ts"]);
});
test("backend access stays inside the modules that own a domain, a UI lifecycle or the shell", () => {
  assert.deepEqual(
    rendererImporters((path) => /^\/api(?:\.[jt]s)?$/.test(path)),
    [
      "/App.vue",
      "/components/CopyButton.vue",
      "/components/ExtensionDialogHost.vue",
      "/components/MarkdownRenderer.vue",
      "/features/commands/runCommand.ts",
      "/features/graph/GraphPanel.vue",
      "/features/navigator/SessionNavigator.vue",
      "/features/pixie/PixieSessionPanel.vue",
      "/features/settings/AboutPage.vue",
      "/features/settings/McpPanel.vue",
      "/features/settings/PixiePanel.vue",
      "/features/settings/ProviderBalances.vue",
      "/features/settings/RemotePanel.vue",
      "/features/settings/UsagePanel.vue",
      "/features/tools/TerminalView.vue",
      "/features/tools/ToolPanel.vue",
      "/features/workbench/use-workspace-connection.ts",
      "/lib/prompt-files.ts",
      "/lib/session-images.ts",
      "/main.ts",
      "/stores/canvas.ts",
      "/stores/layout.ts",
      "/stores/pixie.ts",
      "/stores/session-catalog.ts",
      "/stores/session-history.ts",
      "/stores/session-library.ts",
      "/stores/session-lifecycle.ts",
      "/stores/session-submission.ts",
      "/stores/session.ts",
      "/stores/settings.ts",
      "/stores/workspace.ts",
      "/theme.ts",
    ],
  );
});
test("stores, lib and composables never import components or features; components never import features", () => {
  const componentOrFeature = (path: string) => path.endsWith(".vue") || /^\/(?:components|features)\//.test(path);
  const lower = ["stores", "lib", "composables"].flatMap((dir) => walk(join(rendererRoot, dir)));
  assert.deepEqual(lower.filter((p) => importPaths(p).some(componentOrFeature)).map(rendererPath), []);
  const components = walk(join(rendererRoot, "components"));
  assert.deepEqual(
    components.filter((p) => importPaths(p).some((path) => path.startsWith("/features/"))).map(rendererPath),
    [],
  );
});
test("Vue imports in TypeScript stay within the entry module, experimental facade and local UI barrels", () => {
  assert.deepEqual(
    walk(rendererRoot)
      .filter((p) => {
        if (!p.endsWith(".ts")) return false;
        const path = rendererPath(p);
        const uiBarrel = /^\/components\/ui\/[^/]+\/index\.ts$/.test(path);
        return importPaths(p).some(
          (component) => component.endsWith(".vue") && (!uiBarrel || dirname(component) !== dirname(path)),
        );
      })
      .map(rendererPath)
      .sort(),
    ["/experimental/history/index.ts", "/main.ts"],
  );
});
test("hosts reach an experimental module only through its facade", () => {
  // docs/experimental-modules.md quarantines each module behind its index.ts.
  const experimental = join(rendererRoot, "experimental");
  const hosts = walk(rendererRoot).filter((p) => !p.startsWith(experimental + sep));
  const reachInside = readdirSync(experimental).flatMap((name) =>
    hosts
      .filter(
        (p) =>
          /\.(?:ts|vue)$/.test(p) &&
          importPaths(p).some(
            (path) => path.startsWith(`/experimental/${name}/`) && !/^index(?:\.[jt]s)?$/.test(basename(path)),
          ),
      )
      .map(rendererPath),
  );
  assert.deepEqual(reachInside, []);
});
test("settings and layout persist only through their stores", () => {
  assert.deepEqual(
    walk(rendererRoot)
      .filter((p) => readFileSync(p, "utf8").includes('"settings.update"'))
      .map(rendererPath),
    ["/stores/settings.ts"],
  );
  assert.deepEqual(
    walk(rendererRoot)
      .filter((p) => readFileSync(p, "utf8").includes('"layout.save"'))
      .map(rendererPath),
    ["/stores/layout.ts"],
  );
});
function exists(path: string) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
