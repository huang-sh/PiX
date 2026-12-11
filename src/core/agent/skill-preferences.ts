import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { pixHome } from "../paths.js";
import { isBundledSkillPath } from "./builtin-skills.js";

/** Invocation preferences belong to each agent role; skill files remain shared. */
const overridePath = (owner: "canvas" | "pixie") =>
  owner === "pixie"
    ? join(pixHome(), ".pix", "agent", "pixie", "skill-overrides.json")
    : join(pixHome(), ".pix", "skill-overrides.json");

/** Map of stable built-in names or absolute skill paths to manual-only preferences. */
function readSkillOverrides(owner: "canvas" | "pixie"): Record<string, boolean> {
  try {
    const parsed = JSON.parse(readFileSync(overridePath(owner), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const overrides: Record<string, boolean> = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value === "boolean") overrides[name] = value;
    }
    return overrides;
  } catch {
    return {};
  }
}

const lockfile = createRequire(import.meta.url)("proper-lockfile") as {
  lock(path: string, options: Record<string, unknown>): Promise<() => Promise<void>>;
};

export async function setSkillInvocation(key: string, manualOnly: boolean, owner: "canvas" | "pixie" = "canvas") {
  const path = overridePath(owner);
  mkdirSync(dirname(path), { recursive: true });
  const release = await lockfile.lock(path, {
    realpath: false,
    stale: 10000,
    retries: { retries: 20, minTimeout: 20, maxTimeout: 100 },
  });
  try {
    const overrides = readSkillOverrides(owner);
    overrides[key] = manualOnly;
    const staged = `${path}.${randomUUID()}.tmp`;
    writeFileSync(staged, `${JSON.stringify(overrides, null, 2)}\n`);
    renameSync(staged, path);
  } finally {
    await release();
  }
}

/** Built-ins use stable names across upgrades; other skills use their exact file paths. */
export function applySkillOverrides<
  Skill extends { name: string; filePath: string; disableModelInvocation: boolean },
  Diagnostic,
>(
  moduleDir: string,
  base: { skills: Skill[]; diagnostics: Diagnostic[] },
  owner: "canvas" | "pixie" = "canvas",
): {
  skills: Skill[];
  diagnostics: Diagnostic[];
} {
  const overrides = readSkillOverrides(owner);
  if (Object.keys(overrides).length === 0) return base;
  return {
    ...base,
    skills: base.skills.map((skill) => {
      const key = isBundledSkillPath(moduleDir, skill.filePath) ? skill.name : resolve(skill.filePath);
      const value = overrides[key];
      return typeof value === "boolean" ? { ...skill, disableModelInvocation: value } : skill;
    }),
  };
}
