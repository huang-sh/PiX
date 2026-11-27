import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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
import { randomUUID } from "node:crypto";
import type {
  PiSettings,
  ProjectInfo,
  SessionSummary,
  SettingsBundle,
} from "../../shared/types.js";
import { parseSessionJsonl, summarizeSession } from "../../shared/session.js";
import { debugLog } from "../debug-log.js";
import { fileChangeDir } from "../agent/file-changes.js";
import { graphDir, sessionModifiedAt } from "../graph/graph-files.js";
import { isOwnedPixieTranscript, isPixieSessionFile, pixieHistoryWorkspace } from "../pixie/pixie-session-files.js";
import { canonicalPath, matchesSessionCwd, pixSessionDir } from "../paths.js";
import { readJson } from "../json-file.js";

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
/**
 * The project's history filter for one session directory: a directory and a
 * cwd can both be shared with Pixie, whose own transcripts are then not the
 * project's history. Every listing of the directory applies it, whichever
 * way the rows were read.
 */
export function projectHistoryFilter(dir: string) {
  const coordinator = pixieHistoryWorkspace(dir);
  return (path: string) => !coordinator || !isOwnedPixieTranscript(path, coordinator);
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
    const inHistory = projectHistoryFilter(root);
    let names: string[];
    try { names = readdirSync(root); }
    catch (error) { debugLog("session-files: session directory scan", error); return []; }
    return names
      .filter((n) => n.endsWith(".jsonl"))
      .flatMap((n) => {
        const p = join(root, n);
        try {
          const s = statSync(p),
            x = parseSessionJsonl(readFileSync(p, "utf8"));
          if (!matchesSessionCwd(this.cwd, x.header?.cwd) || !inHistory(p)) return [];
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
      try { rmSync(dir, { recursive: true, force: true }); } catch (e) { debugLog("session-files: sidecar cleanup", e); }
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
