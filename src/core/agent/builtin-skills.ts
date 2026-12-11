import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { isPathInside } from "./skill-files.js";

/**
 * Built-in skills PiX bundles with the app so they work without user setup.
 * Loaded through resourceLoaderOptions.additionalSkillPaths, which pi ranks
 * below every user-discovered skill: a same-named skill the user writes to
 * ~/.pix/agent/skills or a project root always wins, and pi's package
 * management never touches the bundled files.
 *
 * Directories are plain markdown, unlike bundled packages: no npm install is
 * needed on remote hosts, so the same tree ships everywhere unchanged.
 */
export function resolveBuiltinSkills(moduleDir: string): string[] {
  const path = resolve(moduleDir);
  const archive = (path + sep).lastIndexOf(`${sep}app.asar${sep}`);
  // Electron ships skills beside the archive, regardless of the chunk depth.
  const candidates =
    archive >= 0
      ? [resolve(path.slice(0, archive + 1), "skills")]
      : [resolve(path, "..", "..", "..", "skills"), resolve(path, "..", "..", "skills")];
  const root = candidates.find(existsSync);
  return root ? [root] : [];
}

/** True for a markdown file inside the bundled skills roots. */
export function isBundledSkillPath(moduleDir: string, path: string): boolean {
  const target = resolve(path);
  if (!target.toLowerCase().endsWith(".md")) return false;
  return resolveBuiltinSkills(moduleDir).some((root) => isPathInside(root, target));
}
