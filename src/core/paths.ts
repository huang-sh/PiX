import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The directory this module was built into: every core module sits there, or
 * shares one bundle with it. Bundled resources are located relative to it, so
 * a module may move within core without re-counting the path to its resources.
 */
export const coreDir = () => dirname(fileURLToPath(import.meta.url));
/** PiX profile root; PIX_HOME relocates the whole profile (dev, tests, CI). */
export const pixHome = () => process.env.PIX_HOME ?? homedir();
/** PiX owns ~/.pix/agent the way the pi CLI owns ~/.pi/agent. */
export const pixAgentDir = () => join(pixHome(), ".pix", "agent");
/** Pixie's own workspace: the coordinator agent runs here, never in a project. */
export const pixieWorkspace = () => join(pixAgentDir(), "pixie");
/** Historical review storage is still recognized when clearing old profiles. */
export const pixieReviewWorkspace = () => join(pixieWorkspace(), "reviews");
/** The pi CLI's session-directory slug for a cwd (getDefaultSessionDirPath). */
const cliSessionSlug = (cwd: string) => `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
/** Match Pi's default session layout within the PiX agent profile. */
export const pixSessionDir = (cwd: string) => join(pixAgentDir(), "sessions", cliSessionSlug(resolve(cwd)));
export const legacyPixieWorkspace = () => join(pixAgentDir(), "assistant");
export const pixieHistoryDir = (workspace: string) => join(workspace, "sessions");

/** New transcripts have their own directory. Older SDK releases used the cwd slug. */
export function pixieSessionDirs(workspace = pixieWorkspace()): string[] {
  const workspaces = workspace === pixieWorkspace() ? [workspace, legacyPixieWorkspace()] : [workspace];
  return [
    ...new Set(
      workspaces.flatMap((path) => [pixieHistoryDir(path), pixSessionDir(path), pixSessionDir(canonicalPath(path))]),
    ),
  ];
}
export const pixieReviewSessionDirs = () => pixieSessionDirs(pixieReviewWorkspace());
/**
 * The canonical spelling of a path. Session rows and registry entries must
 * agree even when a project is reached through a junction or symlink, so every
 * listing normalizes here; a file that is already gone keeps its resolved
 * spelling, so a stale row still compares.
 */
export const canonicalPath = (p: string) => {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
};

/** Directory names can collide. The session header identifies its owning project. */
export function matchesSessionCwd(project: string | null, cwd: unknown): boolean {
  return Boolean(
    project &&
    typeof cwd === "string" &&
    isAbsolute(cwd) &&
    (cwd === project || canonicalPath(cwd) === canonicalPath(project)),
  );
}
