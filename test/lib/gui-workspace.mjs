import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export function createGuiWorkspace(root, home, { empty = false } = {}) {
  mkdirSync(home, { recursive: true });
  const workspace = mkdtempSync(join(home, "workspace-"));
  if (empty) {
    cpSync(join(root, "test", "workspace", "README.md"), join(workspace, "README.md"));
    mkdirSync(join(workspace, "resources"));
    cpSync(join(root, "resources", "icon.png"), join(workspace, "resources", "icon.png"));
    return workspace;
  }

  const source = join(root, "test", "workspace");
  cpSync(source, workspace, {
    recursive: true,
    filter: (path) => path !== join(source, ".pix") && basename(path) !== "owner.json",
  });
  const sessions = join(workspace, ".pi", "sessions");
  for (const name of readdirSync(sessions).filter((name) => name.endsWith(".jsonl"))) {
    const path = join(sessions, name);
    const [header, ...entries] = readFileSync(path, "utf8").split("\n");
    writeFileSync(path, [JSON.stringify({ ...JSON.parse(header), cwd: workspace }), ...entries].join("\n"));
  }
  return workspace;
}
