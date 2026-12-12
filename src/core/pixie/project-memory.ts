import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { parseDocument } from "yaml";
import { archiveProjectDirectories } from "../archive/conversation-archive.js";
import { matchesSessionCwd } from "../paths.js";
import type { SessionFiles } from "../session/session-files.js";
import type { PixieReadInput, PixieReadResult } from "../../shared/pixie-tools.js";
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

const plain = (text: string) =>
  text
    .replace(/\\([\\`*_{}\[\]<>#|])/g, "$1")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();

function excerpt(text: string, limit: number, terms: string[]) {
  const chars = [...text];
  if (chars.length <= limit) return text;
  const lower = text.toLowerCase();
  const term = terms.find((term) => lower.includes(term));
  const hit = term ? [...text.slice(0, lower.indexOf(term))].length : 0;
  const start = Math.min(chars.length - limit, Math.max(0, hit - Math.floor(limit / 3)));
  return (start ? "…" : "") + chars.slice(start, start + limit).join("") + (start + limit < chars.length ? "…" : "");
}

interface MemoryHit {
  title: string;
  finding: string;
  path: string;
  unsummarized?: number;
  score: number;
}

function indexMatches(path: string, markdown: string, query: string, terms: string[]) {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  const start = lines[0] === "---" ? lines.indexOf("---", 1) : 0;
  const matches: MemoryHit[] = [];
  if (start < 0) return matches;
  for (let i = start; i < lines.length; i++) {
    const row = /^- \[((?:\\.|[^\[\]\\])+)\]\(\.\/([\w.!~*'%-]+)\/index\.md\)$/.exec(lines[i]!);
    if (!row) continue;
    const title = plain(row[1]!);
    const outcome = lines[i + 1] === "" ? lines[i + 2] : undefined;
    const finding = outcome?.startsWith("  > ") ? plain(outcome.slice(4)) : "";
    const text = (title + "\n" + finding).toLowerCase();
    const score = text.includes(query) ? terms.length + 1 : terms.filter((term) => text.includes(term)).length;
    if (!score || !title) continue;
    let directory: string;
    try {
      directory = decodeURIComponent(row[2]!);
    } catch {
      continue;
    }
    if (directory.startsWith(".") || /[/\\:\p{Cc}\p{Zl}\p{Zp}]/u.test(directory) || Buffer.byteLength(directory) > 255)
      continue;
    const coverage = lines[i + 3]?.startsWith("  > [Branch summary]") ? lines[i + 4] : lines[i + 3];
    const missing = /^  > Coverage: (\d+) turns not summarized\./.exec(coverage ?? "");
    matches.push({
      title,
      finding,
      path: join(dirname(path), directory, "index.md"),
      unsummarized: missing ? Number(missing[1]) : undefined,
      score,
    });
  }
  return matches;
}

export async function searchProjectMemory(
  project: string,
  input: Extract<PixieReadInput, { format: "memory" }>,
  signal?: AbortSignal,
): Promise<PixieReadResult> {
  const query = (input.query ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const terms = [...new Set(query.split(/[\s,，、;；]+/).filter(Boolean))];
  const hits: MemoryHit[] = [];
  for (const { path } of await projectMemoryIndexes(project)) {
    const file = await openRegularFile(path);
    try {
      const markdown = await file.readFile({ encoding: "utf8", signal });
      for (const hit of indexMatches(path, markdown, query, terms)) hits.push(hit);
    } finally {
      await file.close();
    }
  }
  hits.sort((a, b) => b.score - a.score);
  const offset = input.offset ?? 0;
  const matches: Omit<MemoryHit, "score">[] = [];
  const page = () => {
    const next = offset + matches.length;
    return JSON.stringify({ total: hits.length, matches, nextOffset: next < hits.length ? next : undefined });
  };
  const best = hits[offset]?.score;
  for (const { title, finding, path, unsummarized, score } of hits.slice(offset, offset + 4)) {
    if (score !== best) break;
    matches.push({ title: excerpt(title, 64, terms), finding: excerpt(finding, 140, terms), path, unsummarized });
    if (Buffer.byteLength(page()) > 4096) {
      matches.pop();
      if (!matches.length)
        throw new Error("Memory result path exceeds the preview budget. Read the project index directly.");
      break;
    }
  }
  return { content: [{ type: "text", text: page() }], details: undefined };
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
