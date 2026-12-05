import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pixAgentDir } from "./paths.js";
import type { GitStatus } from "../shared/types.js";

const git = promisify(execFile);
const canonicalGitPath = (path: string) => {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
};
export interface GitWorktreePlan {
  id: string;
  branch: string;
  commonDir: string;
  revision: string;
  prefix: string;
  path: string;
}
const worktreePath = (id: string) => {
  const path = resolve(pixAgentDir(), "worktrees", id);
  let ancestor = path;
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
  return resolve(canonicalGitPath(ancestor), relative(ancestor, path));
};
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
export class GitService {
  root: string | null;
  constructor(p: string | null) {
    this.root = p;
  }
  setRoot(p: string | null) {
    this.root = p;
  }
  async status(): Promise<GitStatus> {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    let stdout: string;
    try {
      ({ stdout } = await git("git", ["-c", `safe.directory=${root}`, "status", "--porcelain=v1", "-b"], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
      }));
    } catch (error) {
      return {
        available: false,
        ahead: 0,
        behind: 0,
        changes: [],
        clean: true,
        error: String((error as Error & { stderr?: string }).stderr ?? "Not a Git repository").trim(),
      };
    }
    const lines = stdout.split(/\r?\n/).filter(Boolean),
      head = lines.shift() ?? "";
    const changes = lines.map((line) => ({
      path: line.slice(3).split(" -> ").at(-1) ?? line.slice(3),
      status: line.slice(0, 2).trim() || "M",
      staged: (line[0] ?? " ") !== " " && (line[0] ?? " ") !== "?",
    }));
    return {
      available: true,
      branch:
        head
          .slice(3)
          .replace(/^(?:No commits yet on |Initial commit on )/, "")
          .split("...")[0]
          ?.split(" [")[0] || "HEAD",
      ahead: Number(head.match(/ahead (\d+)/)?.[1] ?? 0),
      behind: Number(head.match(/behind (\d+)/)?.[1] ?? 0),
      changes,
      clean: changes.length === 0,
    };
  }
  async diff(p?: string, staged = false) {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const a = ["diff", "--no-ext-diff", "--minimal"];
    if (staged) a.push("--cached");
    if (p) a.push("--", p);
    const { stdout } = await git("git", ["-c", `safe.directory=${root}`, ...a], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
    return stdout || "No changes.";
  }
  async branches(): Promise<string[]> {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const { stdout } = await git(
      "git",
      ["-c", `safe.directory=${root}`, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/"],
      { cwd: root, encoding: "utf8", windowsHide: true, timeout: 10000 },
    );
    return stdout.trim().split(/\r?\n/).filter(Boolean);
  }
  async planWorktree(id: string, branch = `pix/${id}`): Promise<GitWorktreePlan> {
    const root = this.root;
    if (!root) throw new Error("Open a Git project first");
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid worktree ID");
    const options = { cwd: root, encoding: "utf8" as const, windowsHide: true, timeout: 30000 };
    if (branch.startsWith("-")) throw new Error("Invalid Git branch name");
    const checked = await git("git", ["check-ref-format", "--branch", branch], options);
    if (checked.stdout.replace(/\r?\n$/, "") !== branch) throw new Error("Invalid Git branch name");
    const read = async (...args: string[]) =>
      (await git("git", ["-c", `safe.directory=${root}`, ...args], options)).stdout.replace(/\r?\n$/, "");
    const [common, prefix, revision, top] = await Promise.all([
      read("rev-parse", "--git-common-dir"),
      read("rev-parse", "--show-prefix"),
      read("rev-parse", "--verify", "HEAD^{commit}"),
      read("rev-parse", "--show-toplevel"),
    ]);
    const path = worktreePath(id);
    if (inside(canonicalGitPath(top), canonicalGitPath(path)))
      throw new Error("Worktree storage must be outside the source checkout; move the PiX profile first");
    if (prefix) {
      const type = await read("cat-file", "-t", `${revision}:${prefix.replace(/\/$/, "")}`).catch(() => undefined);
      if (type !== "tree")
        throw new Error("The project directory is not present in HEAD; commit it before creating a worktree");
    }
    if ((await this.branches()).includes(branch)) throw new Error(`A branch named '${branch}' already exists`);
    return { id, branch, commonDir: canonicalGitPath(resolve(root, common)), revision, prefix, path };
  }
  async ensureWorktree(plan: GitWorktreePlan): Promise<string> {
    const root = this.root;
    if (!root) throw new Error("Open a Git project first");
    if (
      !plan ||
      typeof plan.id !== "string" ||
      !/^[a-f0-9-]{36}$/.test(plan.id) ||
      typeof plan.branch !== "string" ||
      plan.branch.startsWith("-") ||
      typeof plan.commonDir !== "string" ||
      !isAbsolute(plan.commonDir) ||
      typeof plan.revision !== "string" ||
      !/^[a-f0-9]{40,64}$/.test(plan.revision) ||
      typeof plan.prefix !== "string" ||
      isAbsolute(plan.prefix) ||
      plan.prefix.split(/[\\/]/).includes("..") ||
      plan.path !== worktreePath(plan.id)
    )
      throw new Error("Invalid saved worktree creation plan");
    const options = { cwd: root, encoding: "utf8" as const, windowsHide: true, timeout: 30000 };
    const read = async (...args: string[]) =>
      (await git("git", ["-c", `safe.directory=${root}`, ...args], options)).stdout.replace(/\r?\n$/, "");
    if ((await read("check-ref-format", "--branch", plan.branch)) !== plan.branch)
      throw new Error("Invalid saved Git branch name");
    const commonDir = canonicalGitPath(resolve(root, await read("rev-parse", "--git-common-dir")));
    if (commonDir !== plan.commonDir) throw new Error("The saved worktree belongs to another repository");
    if ((await read("rev-parse", "--show-prefix")) !== plan.prefix)
      throw new Error("The saved worktree belongs to another project directory");
    if (plan.prefix && (await read("cat-file", "-t", `${plan.revision}:${plan.prefix.replace(/\/$/, "")}`)) !== "tree")
      throw new Error("The project directory is not present in the saved revision");
    if (inside(canonicalGitPath(await read("rev-parse", "--show-toplevel")), canonicalGitPath(plan.path)))
      throw new Error("Worktree storage must be outside the source checkout");
    const command = async (...args: string[]) =>
      (await git("git", ["--git-dir", commonDir, ...args], options)).stdout.replace(/\r?\n$/, "");
    try {
      if (!existsSync(plan.path)) await command("worktree", "add", "--detach", plan.path, plan.revision);
      const registered = (await command("worktree", "list", "--porcelain", "-z"))
        .split("\0\0")
        .map((record) => record.split("\0"))
        .find(
          (fields) =>
            fields[0]?.startsWith("worktree ") && canonicalGitPath(fields[0].slice(9)) === canonicalGitPath(plan.path),
        );
      if (!registered) throw new Error("The saved worktree path is occupied by another directory");
      if (registered.includes("locked initializing"))
        throw new Error(
          "Worktree checkout was interrupted or is still initializing. Repair the incomplete Git checkout before retrying; existing files are preserved.",
        );
      const at = async (...args: string[]) =>
        (await git("git", ["-C", plan.path, ...args], options)).stdout.replace(/\r?\n$/, "");
      const actualCommon = canonicalGitPath(resolve(plan.path, await at("rev-parse", "--git-common-dir")));
      if (actualCommon !== commonDir) throw new Error("The saved worktree belongs to another repository");
      let head = "";
      try {
        head = await at("symbolic-ref", "--quiet", "HEAD");
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === 1)) throw error;
      }
      const ref = `refs/heads/${plan.branch}`;
      if (head && head !== ref) throw new Error("The saved worktree is checked out on another branch");
      if (!head) {
        if ((await this.branches()).includes(plan.branch))
          throw new Error(`A branch named '${plan.branch}' already exists`);
        if ((await at("rev-parse", "HEAD")) !== plan.revision)
          throw new Error("The saved worktree no longer matches its creation revision");
        // Claim the name inside the registered worktree before creating its ref.
        // A restart can identify this unborn HEAD without adopting another branch.
        await at("symbolic-ref", "HEAD", ref);
      }
      let revision: string | undefined;
      try {
        revision = await command("show-ref", "--verify", "--hash", ref);
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === 128)) throw error;
      }
      if (revision === undefined) await command("update-ref", ref, plan.revision, "");
      else if (revision !== plan.revision) throw new Error("The saved worktree branch changed before task creation");
      return resolve(plan.path, plan.prefix);
    } catch (error) {
      throw new Error(
        String(error && typeof error === "object" && "stderr" in error && error.stderr ? error.stderr : error).trim(),
      );
    }
  }
  async createWorktree(id: string, branch = `pix/${id}`): Promise<string> {
    return this.ensureWorktree(await this.planWorktree(id, branch));
  }
  async switchBranch(branch: string): Promise<GitStatus> {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const repository = new GitService(root);
    // Accept exact local branch names, never revision expressions or Git options.
    if (!(await repository.branches()).includes(branch)) throw new Error("Choose an existing local Git branch");
    try {
      await git("git", ["-c", `safe.directory=${root}`, "switch", "--no-guess", "--", branch], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
        timeout: 30000,
      });
    } catch (error) {
      throw new Error(String((error as { stderr?: string }).stderr || (error as Error).message).trim());
    }
    return repository.status();
  }
}
