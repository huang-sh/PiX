import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitStatus } from "../shared/types.js";

const git = promisify(execFile);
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
        ({ stdout } = await git(
          "git",
          [
            "-c",
            `safe.directory=${root}`,
            "status",
            "--porcelain=v1",
            "-b",
          ],
          {
            cwd: root,
            encoding: "utf8",
            windowsHide: true,
          },
        ));
    } catch (error) {
      return {
        available: false,
        ahead: 0,
        behind: 0,
        changes: [],
        clean: true,
        error: String(
          (error as Error & { stderr?: string }).stderr ?? "Not a Git repository",
        ).trim(),
      };
    }
    const lines = stdout
        .split(/\r?\n/)
        .filter(Boolean),
      head = lines.shift() ?? "";
    const changes = lines.map((line) => ({
      path: line.slice(3).split(" -> ").at(-1) ?? line.slice(3),
      status: line.slice(0, 2).trim() || "M",
      staged: (line[0] ?? " ") !== " " && (line[0] ?? " ") !== "?",
    }));
    return {
      available: true,
      branch: head.slice(3).replace(/^(?:No commits yet on |Initial commit on )/, "").split("...")[0]?.split(" [")[0] || "HEAD",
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
    const { stdout } = await git("git", [
      "-c",
      `safe.directory=${root}`,
      ...a,
    ], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
    return stdout || "No changes.";
  }
  async branches(): Promise<string[]> {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const { stdout } = await git("git", ["-c", `safe.directory=${root}`, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/"],
      { cwd: root, encoding: "utf8", windowsHide: true, timeout: 10000 });
    return stdout.trim().split(/\r?\n/).filter(Boolean);
  }
  async switchBranch(branch: string): Promise<GitStatus> {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const repository = new GitService(root);
    // Accept exact local branch names, never revision expressions or Git options.
    if (!(await repository.branches()).includes(branch)) throw new Error("Choose an existing local Git branch");
    try {
      await git("git", ["-c", `safe.directory=${root}`, "switch", "--no-guess", "--", branch],
        { cwd: root, encoding: "utf8", windowsHide: true, timeout: 30000 });
    } catch (error) {
      throw new Error(String((error as { stderr?: string }).stderr || (error as Error).message).trim());
    }
    return repository.status();
  }
}
