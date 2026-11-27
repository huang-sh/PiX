import { parse as parseYaml } from "yaml";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { archiveProjectDirectories, type ArchiveCursor } from "../archive/conversation-archive.js";
import { matchesSessionCwd } from "../paths.js";
import type { SessionFiles } from "../session/session-files.js";
import type { MemoryRead, ProjectMemoryIndex } from "../../shared/pixie-prompt.js";

async function openRegularFile(path: string) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await file.stat();
    if (!actual.isFile() || await realpath(path) !== path) throw new Error("Expected a regular project file");
    const current = await stat(path);
    if (actual.dev !== current.dev || actual.ino !== current.ino) throw new Error("Project file changed while opening");
    return file;
  } catch (error) { await file.close(); throw error; }
}

function memoryDirectories(root: string, project: string) {
  // Older archives may have been written using this alias as their directory key.
  return [...new Set([...archiveProjectDirectories(root), ...archiveProjectDirectories(project)])];
}

/** Present the generated navigation rows as literal tool arguments on the owning host. */
function archiveLinkForRead(line: string, page: string, directory: string): string {
  return line.replace(/^(\s*(?:- |> )?)\[((?:\\.|[^\\\]])*)\]\((\.\.?\/[^\s()]+)\)/,
    (original, prefix: string, label: string, href: string) => {
      let parts: string[];
      try { parts = href.split("/").map(decodeURIComponent); } catch { return original; }
      if (!["index.md", "root.md"].includes(parts.at(-1)!) || parts.some(part => /[/\\\0]/.test(part))) return original;
      const target = resolve(dirname(page), ...parts);
      if (!target.startsWith(directory + sep)) return original;
      return `${prefix}${label} — read(path=${JSON.stringify(target)})`;
    });
}

/** Only the project index body is included in the prompt. Linked files stay on disk. */
export async function projectMemoryIndexes(project: string): Promise<ProjectMemoryIndex[]> {
  const root = await realpath(project);
  const paths: string[] = [];
  for (const name of memoryDirectories(root, project)) {
    const path = join(root, ".pix", "memory", name, "index.md");
    try {
      if (await realpath(path) === path && (await stat(path)).isFile()) paths.push(path);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  const limit = Math.floor(4000 / Math.max(1, paths.length));
  return Promise.all(paths.map(async path => {
    const file = await openRegularFile(path);
    let first = true, frontmatter = false, text = "";
    try {
      for await (const line of file.readLines()) {
        if (first) {
          first = false;
          if (line === "---") { frontmatter = true; continue; }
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
    } finally { await file.close(); }
  }));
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
  } catch (error) { await file.close(); throw error; }
}

export async function projectSessionFile(files: SessionFiles, path: string): Promise<string> {
  const target = files.managed(path);
  const file = await openProjectSession(files, target);
  await file.close();
  return target;
}

async function openSource(files: SessionFiles, target: string, sessionId?: string) {
  const parent = dirname(target);
  if (parent.endsWith(".jsonl.pix-tree") && /^[a-zA-Z0-9-]+\.jsonl$/.test(basename(target))) {
    const main = await projectSessionFile(files, parent.slice(0, -".pix-tree".length));
    if (parent !== main + ".pix-tree") throw new Error("Invalid branch source");
    return sessionId ? openProjectSession(files, target, sessionId) : openRegularFile(target);
  }
  return openProjectSession(files, files.managed(target), sessionId);
}

async function branchUpdates(files: SessionFiles, cursor: ArchiveCursor): Promise<string> {
  if (!cursor || typeof cursor.path !== "string" || !isAbsolute(cursor.path) ||
      typeof cursor.sessionId !== "string" || !cursor.sessionId || typeof cursor.entryId !== "string" || typeof cursor.sameTurn !== "boolean" ||
      !Number.isSafeInteger(cursor.byte) || cursor.byte < 0 || !Number.isSafeInteger(cursor.line) || cursor.line < 2)
    throw new Error("Invalid summary cursor");
  const file = await openSource(files, await realpath(cursor.path), cursor.sessionId);
  try {
    const size = (await file.stat()).size;
    if (size <= cursor.byte) throw new Error("Source was shortened");
    const descendants = new Set([cursor.entryId]);
    const updates: string[] = [];
    let length = 0, omitted = false, line = cursor.line - 1;
    for await (const raw of file.readLines({ start: cursor.byte, end: size - 1 })) {
      if (++line === cursor.line) {
        if (JSON.parse(raw).id !== cursor.entryId) throw new Error("Source no longer matches the summary cursor");
        continue;
      }
      if (!raw.trim()) continue;
      const entry = JSON.parse(raw);
      if (!descendants.has(entry.parentId)) continue;
      if (cursor.sameTurn && entry.message?.role === "user") continue;
      descendants.add(entry.id);
      if (entry.type === "context_edit") throw new Error("Branch history was edited");
      const message = entry.message;
      if (entry.type !== "message" || !["user", "assistant", "toolResult"].includes(message?.role)) continue;
      const content = typeof message.content === "string" ? message.content :
        Array.isArray(message.content) ? message.content.filter((part: { type: string }) => part.type === "text")
          .map((part: { text: string }) => part.text).join("\n") : "";
      const row = JSON.stringify({ line, id: entry.id, parentId: entry.parentId, role: message.role,
        ...(message.stopReason ? { stopReason: message.stopReason } : {}), text: content.slice(-8000),
        ...(content.length > 8000 ? { truncated: true } : {}) });
      updates.push(row);
      length += row.length;
      while (length > 16000 && updates.length > 1) { length -= updates.shift()!.length; omitted = true; }
    }
    if (line < cursor.line) throw new Error("Missing summary cursor");
    if (!updates.length) return "[Branch checked: no newer messages on this path.]";
    return "[Newer branch messages from " + JSON.stringify(cursor.path) + (omitted ? "; earlier rows omitted" : "") +
      "; original line numbers shown]\n" + updates.join("\n");
  } finally { await file.close(); }
}

function continuationHint(header: string): string {
  try {
    const metadata = parseYaml(header, { maxAliasCount: 0 });
    const sessionPath = metadata?.source_jsonl?.main, nodeId = metadata?.node_id;
    if (typeof sessionPath === "string" && isAbsolute(sessionPath) && typeof nodeId === "string" && nodeId.startsWith("turn:"))
      return `[To continue this finding, pass this target to canvas_delegate: ${JSON.stringify({ sessionPath, nodeId })}]\n\n`;
  } catch { /* Unstructured historical pages are still readable. */ }
  return "";
}

/** Resolve archive links on their owning host, independently of model-supplied metadata. */
export async function readProjectMemory(project: string, files: SessionFiles, input: MemoryRead): Promise<string> {
  if (!isAbsolute(input.path)) throw new Error("Use an absolute archive or session path");
  const root = await realpath(project);
  const directories = memoryDirectories(root, project).map(key => join(root, ".pix", "memory", key));
  let target: string;
  try { target = await realpath(input.path); }
  catch (error) {
    if (!["ENOENT", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "") || !input.path.includes("%")) throw error;
    // Markdown destinations encode each component below the project archive directory.
    // Preserve literal percent signs in the project path and prefer existing literal names.
    const directory = directories.find(dir => input.path.startsWith(dir + sep));
    if (!directory || !["index.md", "root.md"].includes(basename(input.path))) throw error;
    target = await realpath(join(directory, decodeURIComponent(relative(directory, input.path))));
  }
  const archived = ["index.md", "root.md"].includes(basename(target)) && directories.find(dir => target.startsWith(dir + sep));
  const file = archived ? await openRegularFile(target) : await openSource(files, target);
  let freshness = "", frontmatter = false;
  try {
    let number = 0, count = 0, text = "";
    const offset = input.offset ?? 1, limit = input.limit ?? 2000;
    for await (const raw of file.readLines({ start: 0 })) {
      const line = archived && !frontmatter ? archiveLinkForRead(raw, target, archived) : raw;
      if (archived && line === "---") {
        if (frontmatter && offset === 1 && (input.column ?? 1) === 1)
          freshness += continuationHint(text.slice(4));
        frontmatter = number === 0;
      }
      if (archived && frontmatter && line.startsWith("summary_cursor: ")) {
        try { freshness = await branchUpdates(files, JSON.parse(line.slice("summary_cursor: ".length))); }
        catch (error) { freshness = "[Branch freshness unverified: " + String(error) + ". Check the original session.]"; }
        freshness += "\n\n";
      }
      if (++number < offset) continue;
      const start = number === offset ? (input.column ?? 1) - 1 : 0;
      if (start > line.length) throw new Error("Column exceeds line length");
      if (count >= limit || (count && text.length + line.length - start > 50000))
        return freshness + text + `[Continue with offset=${number}]`;
      if (line.length - start > 50000) {
        let end = start + 50000;
        if (/[\uD800-\uDBFF]/.test(line[end - 1]!) && /[\uDC00-\uDFFF]/.test(line[end]!)) end--;
        return freshness + line.slice(start, end) + `\n[Continue with offset=${number} column=${end + 1}]`;
      }
      text += line.slice(start) + "\n";
      count++;
    }
    return freshness + text.slice(0, -1);
  } finally { await file.close(); }
}
