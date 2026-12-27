import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parseDocument } from "yaml";
import { archiveProjectDirectories } from "../archive/conversation-archive.js";
import { matchesSessionCwd } from "../paths.js";
import type { SessionFiles } from "../session/session-files.js";
import type { ProjectMemoryIndex } from "../../shared/pixie-prompt.js";
import { isPathInside } from "../agent/skill-files.js";

export async function archiveReadPath(path: string): Promise<string> {
  const marker = "/.pix/memory/";
  const at = path.replaceAll("\\", "/").indexOf(marker);
  if (at < 0 || !/%[\da-f]{2}/i.test(path)) return path;
  const file = async (candidate: string) => {
    try {
      return (await stat(candidate)).isFile();
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      return false;
    }
  };
  if (await file(path)) return path;
  const root = path.slice(0, at + marker.length);
  let decoded: string;
  try {
    decoded = root + decodeURIComponent(path.slice(root.length));
  } catch {
    return path;
  }
  if (!isPathInside(root, decoded) || !(await file(decoded))) return path;
  return isPathInside(await realpath(root), await realpath(decoded)) ? decoded : path;
}

/** Read the concrete delegation address written by the archive generator. */
export function archiveDelegationTarget(path: string, text: string) {
  if (!path.replaceAll("\\", "/").includes("/.pix/memory/") || !path.endsWith(".md")) return;
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  if (!header) return;
  const document = parseDocument(header);
  if (document.errors.length) return;
  const endpoint = document.get("node_id");
  const nodeId = typeof endpoint === "string" && endpoint.startsWith("turn:") ? endpoint : undefined;
  const canvasId = document.get("canvasId") ?? document.get("session_id");
  if (typeof canvasId === "string" && canvasId.trim()) return nodeId ? { canvasId, nodeId } : undefined;
  const sessionPath = document.getIn(["source_jsonl", "main"]);
  if (typeof sessionPath === "string" && isAbsolute(sessionPath) && sessionPath.endsWith(".jsonl"))
    return { legacyPath: sessionPath, nodeId };
}

async function openRegularFile(path: string) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await file.stat();
    const current = await lstat(path);
    if (!actual.isFile() || !current.isFile()) throw new Error("Expected a regular project file");
    if (actual.dev !== current.dev || actual.ino !== current.ino) throw new Error("Project file changed while opening");
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

function memoryDirectories(root: string, project: string) {
  // Older archives may have been written using this alias as their directory key.
  return [...new Set([...archiveProjectDirectories(root), ...archiveProjectDirectories(project)])];
}

/** Discover project index paths without reading their contents. */
export async function projectMemoryIndexes(project: string): Promise<ProjectMemoryIndex[]> {
  const root = await realpath(project);
  const indexes: ProjectMemoryIndex[] = [];
  for (const name of memoryDirectories(root, project)) {
    const path = join(root, ".pix", "memory", name, "index.md");
    try {
      if ((await realpath(path)) === path && (await stat(path)).isFile()) indexes.push({ path });
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return indexes;
}

function checkSessionHeader(files: SessionFiles, line: string, sessionId?: string) {
  const header = JSON.parse(line);
  if (header.type !== "session" || !matchesSessionCwd(files.cwd, header.cwd))
    throw new Error("Session does not belong to the selected project");
  if (sessionId && header.id !== sessionId) throw new Error("Source session was replaced");
  return header.id as string;
}

async function sessionHeader(files: SessionFiles, target: string, sessionId?: string) {
  const file = await openRegularFile(target);
  try {
    for await (const line of file.readLines({ start: 0, autoClose: false })) {
      if (line.trim()) return checkSessionHeader(files, line, sessionId);
    }
    throw new Error("Session does not belong to the selected project");
  } finally {
    await file.close();
  }
}

export async function projectSessionFile(files: SessionFiles, path: string, sessionId?: string): Promise<string> {
  const target = files.managed(path);
  await sessionHeader(files, target, sessionId);
  return target;
}

export async function projectCanvases(files: SessionFiles) {
  const rows: { id: string; path: string }[] = [];
  for (const dir of files.dirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      try {
        const path = files.managed(join(dir, entry.name));
        const id = await sessionHeader(files, path);
        if (typeof id === "string" && id.trim()) rows.push({ id, path });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return rows;
}
