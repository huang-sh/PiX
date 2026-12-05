import type { RawSessionEntry } from "./types.js";

export const GIT_WORKTREE_FAILURE_CUSTOM_TYPE = "pix.git-worktree-creation-failure";

export interface GitWorktreeCreationFailure {
  branch: string;
  sourceCwd: string;
  attemptedSourceCwd?: string;
  targetPath?: string;
  revision?: string;
  error: string;
}

export function latestWorktreeCreationFailure(
  entries: RawSessionEntry[],
  cwd: string,
): GitWorktreeCreationFailure | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "custom" || entry.customType !== GIT_WORKTREE_FAILURE_CUSTOM_TYPE) continue;
    const data = entry.data;
    if (
      !data ||
      typeof data !== "object" ||
      !("branch" in data) ||
      typeof data.branch !== "string" ||
      !("sourceCwd" in data) ||
      typeof data.sourceCwd !== "string" ||
      !("error" in data) ||
      typeof data.error !== "string" ||
      ("targetPath" in data && typeof data.targetPath !== "string") ||
      ("attemptedSourceCwd" in data && typeof data.attemptedSourceCwd !== "string") ||
      ("revision" in data && typeof data.revision !== "string")
    )
      continue;
    if (data.sourceCwd !== cwd) return null;
    return {
      branch: data.branch,
      sourceCwd: data.sourceCwd,
      error: data.error,
      ...("attemptedSourceCwd" in data && typeof data.attemptedSourceCwd === "string"
        ? { attemptedSourceCwd: data.attemptedSourceCwd }
        : {}),
      ...("targetPath" in data && typeof data.targetPath === "string" ? { targetPath: data.targetPath } : {}),
      ...("revision" in data && typeof data.revision === "string" ? { revision: data.revision } : {}),
    };
  }
  return null;
}
