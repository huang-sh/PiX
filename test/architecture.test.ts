import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
const root = resolve(process.cwd(), "src");
const walk = (d: string): string[] =>
  readdirSync(d).flatMap((n: string) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
test("Pi execution stays in runtime adapters; the terminal imports only Pi presentation components", () => {
  const hits = walk(root).filter((p) =>
    readFileSync(p, "utf8").includes("@earendil-works/pi-coding-agent"),
  );
  assert.deepEqual(
    hits.map((p) => p.replace(root, "").replaceAll("\\", "/")),
    ["/cli/tui.ts", "/core/conversation-archive-model.ts", "/core/conversation-archive-service.ts", "/core/conversation-archive.ts", "/core/extensions/conversation-archive.ts", "/core/extensions/file-changes.ts", "/core/extensions/git-branch.ts", "/core/extensions/prompt-override.ts", "/core/pi-runtime.ts", "/core/pi-settings-sdk.ts", "/core/pixie-extension.ts", "/core/pixie-runtime.ts", "/core/pixie-sdk.ts"],
  );
  assert.doesNotMatch(readFileSync(join(root, "cli/tui.ts"), "utf8"), /\b(?:createAgentSession|AgentSessionRuntime|SessionManager|createCodingTools|InteractiveMode)\b/);
});
test("only Pixie's own modules observe its tasks or build its session", () => {
  const others = walk(join(root, "core")).filter((p) => !basename(p).startsWith("pixie-"));
  const text = (p: string) => readFileSync(p, "utf8");
  // The delegation journal subscribes to the host's session snapshots; nothing pushes to it.
  assert.deepEqual(others.filter((p) => text(p).includes("tasks.observe(")).map((p) => basename(p)), ["host-context.ts"]);
  assert.doesNotMatch(others.map(text).join("\n"), /runPixieSdk|composePixieSystemPrompt|openPixieTaskDestination/);
});
test("the standalone host declares PiX's YAML runtime dependency", () => {
  const server = JSON.parse(readFileSync(resolve(process.cwd(), "server/package.json"), "utf8"));
  assert.ok(server.dependencies?.yaml, "host imports yaml from skill-files.ts; Pi's transitive copy is not sufficient");
});
test("renderer has no Node, Electron, or Pi authority", () => {
  const text = walk(join(root, "renderer"))
    .map((p) => readFileSync(p, "utf8"))
    .join("\n");
  assert.doesNotMatch(
    text,
    /(?:node:fs|node:child_process|from\s*["']electron["']|pi-coding-agent)/,
  );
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
  assert.match(workbench, /SplitterGroup/);
  assert.match(app, /<KeepAlive>[\s\S]*<Workbench/);
  assert.equal(exists(join(renderer, "app.ts")), false);
});
function exists(path: string) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
