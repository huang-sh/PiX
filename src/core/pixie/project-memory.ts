import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseDocument } from "yaml";
import { archiveProjectDirectories } from "../archive/conversation-archive.js";
import { matchesSessionCwd } from "../paths.js";
import type { SessionFiles } from "../session/session-files.js";
import type { ProjectMemoryIndex } from "../../shared/pixie-prompt.js";

/** Read the concrete delegation address written by the archive generator. */
export function archiveDelegationTarget(path: string, text: string) {
  if (!path.replaceAll("\\", "/").includes("/.pix/memory/") || !path.endsWith(".md")) return;
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  if (!header) return;
  const document = parseDocument(header);
  if (document.errors.length) return;
  const nodeId = document.get("node_id");
  if (typeof nodeId !== "string" || !nodeId.startsWith("turn:")) return;
  const sessionId = document.get("session_id");
  if (typeof sessionId === "string" && sessionId.trim()) return { sessionId, nodeId };
  const sessionPath = document.getIn(["source_jsonl", "main"]);
  if (typeof sessionPath === "string" && isAbsolute(sessionPath) && sessionPath.endsWith(".jsonl"))
    return { sessionPath, nodeId };
}

async function openRegularFile(path: string) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await file.stat();
    if (!actual.isFile() || (await realpath(path)) !== path) throw new Error("Expected a regular project file");
    const current = await stat(path);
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

/** Present the generated navigation rows as literal tool arguments on the owning host. */
function archiveLinkForRead(line: string, page: string, directory: string): string {
  return line.replace(
    /^(\s*(?:- |> )?)\[((?:\\.|[^\\\]])*)\]\((\.\.?\/[^\s()]+)\)/,
    (original, prefix: string, label: string, href: string) => {
      let parts: string[];
      try {
        parts = href.split("/").map(decodeURIComponent);
      } catch {
        return original;
      }
      if (!["index.md", "root.md"].includes(parts.at(-1)!) || parts.some((part) => /[/\\\0]/.test(part)))
        return original;
      const target = resolve(dirname(page), ...parts);
      if (!target.startsWith(directory + sep)) return original;
      return `${prefix}${label} — read(path=${JSON.stringify(target)})`;
    },
  );
}

/** Only the project index body is included in the prompt. Linked files stay on disk. */
export async function projectMemoryIndexes(project: string): Promise<ProjectMemoryIndex[]> {
  const root = await realpath(project);
  const paths: string[] = [];
  for (const name of memoryDirectories(root, project)) {
    const path = join(root, ".pix", "memory", name, "index.md");
    try {
      if ((await realpath(path)) === path && (await stat(path)).isFile()) paths.push(path);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  const limit = Math.floor(4000 / Math.max(1, paths.length));
  return Promise.all(
    paths.map(async (path) => {
      const file = await openRegularFile(path);
      let first = true,
        frontmatter = false,
        text = "";
      try {
        for await (const line of file.readLines()) {
          if (first) {
            first = false;
            if (line === "---") {
              frontmatter = true;
              continue;
            }
          }
          if (frontmatter) {
            if (line === "---") frontmatter = false;
            continue;
          }
          const row = archiveLinkForRead(line, path, dirname(path)) + "\n";
          if (text.length + row.length > limit) {
            return { path, text: text.trimEnd() || row.slice(0, limit), truncated: true };
          }
          text += row;
        }
        return { path, text: text.trimEnd(), truncated: false };
      } finally {
        await file.close();
      }
    }),
  );
}

function checkSessionHeader(files: SessionFiles, line: string, sessionId?: string) {
  const header = JSON.parse(line);
  if (header.type !== "session" || !matchesSessionCwd(files.cwd, header.cwd))
    throw new Error("Session does not belong to the selected project");
  if (sessionId && header.id !== sessionId) throw new Error("Source session was replaced");
}

// Check ownership on the same descriptor that will supply the transcript.
async function openProjectSession(files: SessionFiles, path: string, sessionId?: string) {
  const file = await openRegularFile(path);
  try {
    for await (const line of file.readLines({ start: 0, autoClose: false })) {
      if (!line.trim()) continue;
      checkSessionHeader(files, line, sessionId);
      return file;
    }
    throw new Error("Session does not belong to the selected project");
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function projectSessionFile(files: SessionFiles, path: string): Promise<string> {
  const target = files.managed(path);
  const file = await openProjectSession(files, target);
  await file.close();
  return target;
}
