import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { dirname, join } from "node:path";
import {
  canonicalPath,
  legacyPixieWorkspace,
  matchesSessionCwd,
  pixieReviewWorkspace,
  pixieSessionDirs,
  pixieWorkspace,
} from "../paths.js";

function* records(fd: number) {
  const buffer = Buffer.allocUnsafe(8192);
  const decoder = new StringDecoder("utf8");
  let partial = "";
  while (true) {
    const size = readSync(fd, buffer, 0, buffer.length, null);
    const lines = (partial + (size ? decoder.write(buffer.subarray(0, size)) : decoder.end())).split("\n");
    partial = size ? lines.pop()! : "";
    for (const line of lines) if (line.trim()) yield JSON.parse(line);
    if (!size) return;
  }
}

/** A directory and cwd can both be shared. Require a Pixie entry or a legacy
 * orchestrator tool declaration, and give canvas metadata precedence. */
export function isOwnedPixieTranscript(path: string, workspace: string, sessionId?: string): boolean {
  let fd: number | undefined;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || existsSync(path + ".pix-tree")) return false;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const original = fstatSync(fd);
    if (!original.isFile()) return false;
    const entries = records(fd);
    const header = entries.next().value;
    if (header?.type !== "session" || !header.id || typeof header.id !== "string" || header.pixOwner === "canvas")
      return false;
    if (sessionId !== undefined && header.id !== sessionId) return false;
    if (
      !matchesSessionCwd(workspace, header.cwd) &&
      !(workspace === pixieWorkspace() && matchesSessionCwd(legacyPixieWorkspace(), header.cwd))
    )
      return false;
    for (const entry of entries) {
      const tools = entry?.type === "message" && entry.message?.role === "system" && entry.message.toolsAdded;
      if (
        (entry?.type === "custom" && entry.customType === "pixie.owner") ||
        (entry?.type === "custom_message" &&
          ["pixie.task-event", "pixie.task-review", "pixie.task-quarantine"].includes(entry.customType)) ||
        (Array.isArray(tools) &&
          tools.some((tool) => tool?.name === "canvas_inspect") &&
          tools.some((tool) => tool?.name === "canvas_delegate"))
      ) {
        const current = lstatSync(path, { throwIfNoEntry: false });
        return current?.dev === original.dev && current.ino === original.ino;
      }
    }
    return false;
  } catch (error) {
    if (error instanceof SyntaxError || ["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return false;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function pixieHistoryWorkspace(directory: string, workspace?: string): string | undefined {
  const parent = canonicalPath(directory);
  const candidates = workspace ? [workspace] : [pixieWorkspace(), pixieReviewWorkspace()];
  return candidates.find((owner) => pixieSessionDirs(owner).some((dir) => canonicalPath(dir) === parent));
}

export function isPixieSessionFile(path: string, workspace?: string, sessionId?: string): boolean {
  if (!path.endsWith(".jsonl")) return false;
  const owner = pixieHistoryWorkspace(dirname(path), workspace);
  return owner !== undefined && isOwnedPixieTranscript(path, owner, sessionId);
}

export function* pixieSessionFiles(workspace: string, sessionId?: string): Generator<string> {
  const seen = new Set<string>();
  for (const dir of pixieSessionDirs(workspace)) {
    if (!existsSync(dir)) continue;
    const root = canonicalPath(dir);
    if (seen.has(root)) continue;
    seen.add(root);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const path = join(dir, entry.name);
      if (isOwnedPixieTranscript(path, workspace, sessionId)) yield path;
    }
  }
}
