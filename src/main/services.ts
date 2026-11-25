import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { debugLog } from "./debug-log.js";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { spawn as spawnPty, type IPty } from "node-pty";
import type {
  DesktopEvent,
  DirectoryListing,
  FileDocument,
  FileNode,
  GitStatus,
  PiSettings,
  ProjectInfo,
  SessionSummary,
  SettingsBundle,
  ShellResult,
} from "../shared/types.js";
import { parseSessionJsonl, summarizeSession } from "../shared/session.js";
import { fileChangeDir } from "./file-changes.js";
import { graphDir, sessionModifiedAt } from "./graph-files.js";
import { isOwnedPixieTranscript, isPixieSessionFile, pixieHistoryWorkspace } from "./pixie-session-files.js";
import { canonicalPath, matchesSessionCwd, pixSessionDir } from "./paths.js";
import { readJson } from "./json-file.js";

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
export const MAX_BINARY_PREVIEW_BYTES = 20 * 1024 * 1024;
function readBounded(path: string, max: number): { bytes: Buffer; truncated: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, max);
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, bytes, offset, length - offset, offset);
      if (!read) break;
      offset += read;
    }
    return { bytes, truncated: size > max };
  } finally {
    closeSync(fd);
  }
}
export class WorkspaceService {
  root: string | null;
  constructor(p: string | null) {
    this.root = p ? resolve(p) : null;
  }
  setRoot(p: string | null) {
    this.root = p ? resolve(p) : null;
  }
  safe(p: string) {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const target = resolve(root, p),
      r = relative(root, target);
    if (r === ".." || r.startsWith(`..${sep}`))
      throw new Error("Path escapes project");
    const realRoot = realpathSync(root),
      resolved = realpathSync(existsSync(target) ? target : dirname(target)),
      real = relative(realRoot, resolved);
    if (real === ".." || real.startsWith(`..${sep}`))
      throw new Error("Path escapes project through a symbolic link");
    return target;
  }
  tree(p = "") {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const directory = this.safe(p);
    if (!statSync(directory).isDirectory()) throw new Error("Directory not found");
    return readdirSync(directory)
      .sort()
      .flatMap((name): FileNode[] => {
        const entry = join(directory, name);
        let stat;
        try {
          stat = statSync(entry);
        } catch {
          return [];
        }
        const path = relative(root, entry).split(sep).join("/");
        return stat.isDirectory()
          ? [{ name, path, kind: "directory", modified: stat.mtime.toISOString() }]
          : [{ name, path, kind: "file", size: stat.size, modified: stat.mtime.toISOString() }];
      });
  }
  directories(path: string): DirectoryListing {
    const target = realpathSync(resolve(path));
    if (!statSync(target).isDirectory()) throw new Error("Directory not found");
    const entries = readdirSync(target)
      .sort((a, b) => a.localeCompare(b))
      .flatMap((name): FileNode[] => {
        const entry = join(target, name);
        try {
          return statSync(entry).isDirectory()
            ? [{ name, path: entry.split(sep).join("/"), kind: "directory" }]
            : [];
        } catch {
          return [];
        }
      });
    return { path: target.split(sep).join("/"), entries };
  }
  read(p: string): FileDocument {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const a = this.safe(p),
      ext = extname(a).toLowerCase(),
      binaries: Record<string, { mime: string; language: string }> = {
        ".avif": { mime: "image/avif", language: "image" },
        ".bmp": { mime: "image/bmp", language: "image" },
        ".gif": { mime: "image/gif", language: "image" },
        ".ico": { mime: "image/x-icon", language: "image" },
        ".jpeg": { mime: "image/jpeg", language: "image" },
        ".jpg": { mime: "image/jpeg", language: "image" },
        ".pdf": { mime: "application/pdf", language: "pdf" },
        ".png": { mime: "image/png", language: "image" },
        ".svg": { mime: "image/svg+xml", language: "image" },
        ".webp": { mime: "image/webp", language: "image" },
      };
    const binary = binaries[ext];
    if (binary) {
      const { bytes, truncated } = readBounded(a, MAX_BINARY_PREVIEW_BYTES);
      return {
        path: relative(root, a).split(sep).join("/"),
        name: basename(a),
        content: "",
        dataUrl: truncated ? undefined : `data:${binary.mime};base64,${bytes.toString("base64")}`,
        language: binary.language,
        readonly: true,
        truncated,
      };
    }
    const { bytes: s, truncated } = readBounded(a, MAX_PREVIEW_BYTES);
    if (s.includes(0)) throw new Error("Binary file");
    const language: Record<string, string> = {
      ".ts": "typescript",
      ".js": "javascript",
      ".json": "json",
      ".css": "css",
      ".html": "html",
      ".md": "markdown",
      ".py": "python",
      ".rs": "rust",
      ".go": "go",
      ".yml": "yaml",
      ".yaml": "yaml",
    };
    return {
      path: relative(root, a).split(sep).join("/"),
      name: basename(a),
      content: s.toString("utf8"),
      language: language[ext] ?? "text",
      readonly: truncated,
      truncated,
    };
  }
  write(p: string, c: string) {
    const a = this.safe(p);
    writeFileSync(a, c, "utf8");
    return this.read(p);
  }
}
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
export class ShellService {
  root: string | null;
  running = new Map<string, { kill(): void }>();
  terminals = new Map<string, IPty>();
  terminalRevision = 0;
  /** Like a terminal close warning, this checks child processes, not shell input. */
  async terminalWork() {
    const revision = this.terminalRevision;
    const pids = [...this.terminals.values()].map(terminal => terminal.pid);
    const valid = pids.filter(pid => Number.isSafeInteger(pid) && pid > 0);
    const unknown = pids.length - valid.length;
    if (!valid.length) return { commands: 0, unknown };
    const win = process.platform === "win32";
    const args = win
      ? ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter '" +
        valid.map(pid => `ParentProcessId=${pid}`).join(" OR ") +
        "' | Where-Object { $_.Name -notin @('conhost.exe', 'OpenConsole.exe') } | Select-Object -ExpandProperty ParentProcessId"]
      : ["-A", "-o", "ppid=", "-o", "stat="];
    try {
      const { stdout } = await promisify(execFile)(win ? "powershell.exe" : "ps", args,
        { encoding: "utf8", windowsHide: true, timeout: 1500 });
      if (revision !== this.terminalRevision) return { commands: 0, unknown: this.terminals.size };
      const parents = new Set(stdout.trim().split(/\r?\n/).flatMap(line => {
        const [parent, state] = line.trim().split(/\s+/);
        // Exited background jobs can remain as zombies until the next shell prompt.
        return state?.startsWith("Z") ? [] : [Number(parent)];
      }));
      return { commands: valid.filter(pid => parents.has(pid)).length, unknown };
    } catch { return { commands: 0, unknown: this.terminals.size }; }
  }
  emit: (e: DesktopEvent) => void;
  constructor(p: string | null, emit: (e: DesktopEvent) => void) {
    this.root = p;
    this.emit = emit;
  }
  setRoot(p: string | null) {
    this.closeTerminals();
    this.root = p;
  }
  create(cols: number, rows: number): { id: string } {
    const id = randomUUID();
    const win = process.platform === "win32";
    const executable = win ? "powershell.exe" : process.env.SHELL || "/bin/bash";
    const args = win ? ["-NoProfile"] : [];
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const terminal = spawnPty(executable, args, {
      name: "xterm-256color",
      cwd: this.root ?? undefined,
      env,
      cols,
      rows,
      ...(win ? { useConpty: true } : {}),
    });
    this.terminals.set(id, terminal);
    this.terminalRevision++;
    terminal.onData((data) =>
      this.emit({ type: "terminal", payload: { id, data } }),
    );
    terminal.onExit(({ exitCode }) => {
      this.terminals.delete(id);
      this.terminalRevision++;
      this.emit({ type: "terminal", payload: { id, exitCode } });
    });
    return { id };
  }
  writeTerminal(id: string, data: string) {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new Error("Terminal session not found");
    this.terminalRevision++;
    terminal.write(data);
  }
  resizeTerminal(id: string, cols: number, rows: number) {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new Error("Terminal session not found");
    terminal.resize(cols, rows);
  }
  killTerminal(id: string) {
    const terminal = this.terminals.get(id);
    if (!terminal) return false;
    this.terminals.delete(id);
    this.terminalRevision++;
    terminal.kill();
    return true;
  }
  closeTerminals() {
    for (const id of [...this.terminals.keys()]) this.killTerminal(id);
  }
  run(command: string): Promise<ShellResult> {
    const id = randomUUID(),
      win = process.platform === "win32",
      bin = win ? "powershell.exe" : process.env.SHELL || "/bin/bash",
      args = win
        ? ["-NoLogo", "-NoProfile", "-Command", command]
        : ["-lc", command];
    return new Promise((ok, fail) => {
      const child = spawn(bin, args, {
        cwd: this.root ?? undefined,
        env: process.env,
        windowsHide: true,
        detached: !win,
      });
      let cancelled = false;
      this.running.set(id, { kill() {
        cancelled = true;
        if (!child.pid) return;
        if (win) {
          const result = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true, stdio: "ignore", timeout: 5000 });
          if (result.status !== 0) child.kill();
        } else {
          try { process.kill(-child.pid, "SIGTERM"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        }
      } });
      let output = "",
        truncated = false;
      const add = (c: unknown) => {
        const t = String(c);
        if (output.length < 2e6) output += t.slice(0, 2e6 - output.length);
        else truncated = true;
        this.emit({ type: "shell", payload: { id, chunk: t } });
      };
      child.stdout?.on("data", add);
      child.stderr?.on("data", add);
      child.on("error", fail);
      child.on("close", (code: number | null, signal: string | null) => {
        this.running.delete(id);
        ok({
          id,
          command,
          output,
          exitCode: code,
          cancelled: cancelled || signal !== null,
          truncated,
        });
      });
    });
  }
  abort(id: string) {
    const p = this.running.get(id);
    if (!p) return false;
    p.kill();
    return true;
  }
  dispose() {
    this.closeTerminals();
    for (const process of this.running.values()) process.kill();
    this.running.clear();
  }
}

/** Validates a session path against one project's session directory and returns its realpath. */
export function managedSessionFile(dir: string | null, p: string) {
  if (!dir)
    throw new Error("Open a project first");
  const root = realpathSync(dir);
  const target = realpathSync(resolve(p));
  const path = relative(root, target);
  if (
    !path ||
    isAbsolute(path) ||
    path.startsWith(`..${sep}`) ||
    dirname(path) !== "." ||
    extname(path) !== ".jsonl" || isPixieSessionFile(target)
  )
    throw new Error("Session path escapes the configured session directory");
  return target;
}
export class SessionFiles {
  cwd: string | null;
  dir: string | null;
  readonly dirs: string[];
  constructor(cwd: string | null, dir: string | null, readDirs = dir ? [dir] : []) {
    this.cwd = cwd ? resolve(cwd) : null;
    this.dir = dir ? resolve(dir) : null;
    if (this.dir) mkdirSync(this.dir, { recursive: true });
    this.dirs = [...new Set(readDirs.map(canonicalPath))];
  }
  managed(p: string) {
    for (const dir of this.dirs) {
      try { return managedSessionFile(dir, p); } catch { /* Try the next allowed directory. */ }
    }
    throw new Error("Session path escapes the configured session directories");
  }
  list(): SessionSummary[] {
    return this.dirs.flatMap(dir => this.listDirectory(dir))
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }
  listDirectory(dir: string): SessionSummary[] {
    if (!existsSync(dir)) return [];
    // Rows carry the canonical file so they match registry entries and history
    // rows even when the project is reached through a junction. Rows all name
    // plain files in this one directory, so canonicalizing the directory once
    // spells every row without a realpath per file; reading through the
    // canonical spelling also skips the junction on every stat and read.
    const root = canonicalPath(dir);
    const coordinator = pixieHistoryWorkspace(root);
    let names: string[];
    try { names = readdirSync(root); }
    catch (error) { debugLog("services: session directory scan", error); return []; }
    return names
      .filter((n) => n.endsWith(".jsonl"))
      .flatMap((n) => {
        const p = join(root, n);
        try {
          const s = statSync(p),
            x = parseSessionJsonl(readFileSync(p, "utf8"));
          if (!matchesSessionCwd(this.cwd, x.header?.cwd) || (coordinator && isOwnedPixieTranscript(p, coordinator))) return [];
          return [
            summarizeSession(p, x.header, x.entries, sessionModifiedAt(p, s.mtime.toISOString())),
          ];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }
  read(p: string) {
    return parseSessionJsonl(readFileSync(this.managed(p), "utf8"));
  }
  import(source: string) {
    const dir = this.dir;
    if (!dir) throw new Error("Open a project first");
    const raw = readFileSync(resolve(source), "utf8");
    const x = parseSessionJsonl(raw);
    if (x.header?.type !== "session") throw new Error("Not a Pi session");
    let target = join(
      dir,
      basename(source).replace(/\(1\)(?=\.jsonl$)/, ""),
    );
    if (existsSync(target))
      target = join(dir, `${Date.now()}-${basename(target)}`);
    const lines = raw.split(/\r?\n/),
      i = lines.findIndex((l) => l.trim());
    const h = JSON.parse(lines[i]!);
    h.cwd = this.cwd;
    h.pixOwner = "canvas";
    lines[i] = JSON.stringify(h);
    writeFileSync(target, lines.join("\n").trimEnd() + "\n");
    return target;
  }
  rename(p: string, name: string) {
    this.renameAt(this.managed(p), name);
  }
  /** Renames a session whose path was already validated against its owning directory. */
  renameAt(p: string, name: string) {
    const raw = readFileSync(p, "utf8").trimEnd(),
      entries = parseSessionJsonl(raw).entries;
    writeFileSync(
      p,
      raw +
        "\n" +
        JSON.stringify({
          type: "session_info",
          id: randomUUID().slice(0, 8),
          parentId: entries.at(-1)?.id ?? null,
          timestamp: new Date().toISOString(),
          name: name.replace(/[\r\n]+/g, " ").trim(),
        }) +
        "\n",
    );
  }
  delete(p: string) {
    this.deleteAt(this.managed(p));
  }
  /** Deletes a session whose path was already validated against its owning directory. */
  deleteAt(p: string) {
    unlinkSync(p);
    // The sidecars keep file contents and branch records that nothing can reach
    // once the session file is gone, so they go with it. Cleanup stays
    // best-effort: a locked snapshot must not report a finished deletion as a
    // failure after the session file itself is already unlinked.
    for (const dir of [fileChangeDir(p), graphDir(p)]) {
      try { rmSync(dir, { recursive: true, force: true }); } catch (e) { debugLog("services: sidecar cleanup", e); }
    }
  }
}
/** Read existing history in both layouts; only writeDir receives new sessions. */
export function sessionReadDirs(project: string, writeDir: string): string[] {
  return [...new Set([writeDir, pixSessionDir(project), join(project, ".pi", "sessions")].map(canonicalPath))];
}
export function configuredSessionDir(
  project: string,
  settings: SettingsBundle,
) {
  const v = settings.effective.sessionDir;
  if (typeof v === "string" && v.trim())
    return isAbsolute(v) ? resolve(v) : resolve(project, v);
  return pixSessionDir(project);
}
/**
 * A historical project's session directory for the usage panel's
 * all-projects scope: only sessionDir differs from the bundle in effect,
 * and the project's own settings file wins over the global default.
 */
export function historySessionDir(project: ProjectInfo, bundle: SettingsBundle) {
  const own = readJson<PiSettings>(join(project.path, ".pi", "settings.json")).sessionDir;
  const effective =
    typeof own === "string" && own.trim() ? own : bundle.piGlobal.sessionDir;
  return configuredSessionDir(project.path, {
    ...bundle,
    effective: { ...bundle.effective, sessionDir: effective },
  });
}
