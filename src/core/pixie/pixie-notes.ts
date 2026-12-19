import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { MAX_PIXIE_NOTES_BYTES, MAX_PIXIE_NOTES_LINES, type PixieNotes } from "../../shared/pixie-prompt.js";
import { durableWrite } from "../durable-write.js";
import { canonicalPath, pixieWorkspace } from "../paths.js";

const lockfile = createRequire(import.meta.url)("proper-lockfile") as {
  lock(path: string, options: Record<string, unknown>): Promise<() => Promise<void>>;
};

export function pixieNotesDirectory(project: string, workspace = pixieWorkspace()) {
  return join(workspace, "projects", createHash("sha256").update(canonicalPath(project)).digest("hex"));
}

function historyFilename(name: string) {
  return (
    name.toLowerCase() !== "index.md" &&
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]{0,79}\.md$/u.test(name) &&
    Buffer.byteLength(name) <= 240
  );
}

const MAX_CHECKPOINT_BYTES = 4096;
const MAX_HEADER_BYTES = 768;

type HistoryHeader = { kind: "verified"; claim: string; supersedes?: string } | { kind: "tentative"; claim: string };

function historyHeader(text: string): HistoryHeader | undefined {
  const [first = "", second = ""] = text.split(/\r?\n/, 2);
  const match = /^(?:# )?\[(verified|tentative)\] ([^\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}\uFFFD]{1,96})$/u.exec(first);
  const claim = match?.[2]?.trim();
  if (!claim) return;
  if (match?.[1] === "verified")
    return { kind: "verified", claim, supersedes: /^Supersedes: (.+)$/u.exec(second)?.[1] };
  return { kind: "tentative", claim };
}

function readPrefix(path: string, before: Stats, limit = before.size) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino || actual.size !== before.size)
      return;
    const buffer = Buffer.allocUnsafe(Math.min(limit, actual.size));
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readHistoryHeader(path: string, stat: Stats) {
  if (stat.size > MAX_CHECKPOINT_BYTES) return;
  const prefix = readPrefix(path, stat, MAX_HEADER_BYTES);
  if (!prefix) return;
  const end = prefix.length === stat.size ? prefix.length : prefix.lastIndexOf(0x0a) + 1;
  return historyHeader(prefix.toString("utf8", 0, end));
}

function indexStamp(history: string, index: string) {
  const { ino, mtimeNs, ctimeNs, size } = lstatSync(history, { bigint: true });
  const hash = createHash("sha256").update(`v1:${ino}:${mtimeNs}:${ctimeNs}:${size}:`).update(index).digest("hex");
  return `${Buffer.byteLength(index)}:${hash}`;
}

function takeCachedIndex(history: string, stampPath: string) {
  const path = join(history, "index.md");
  const file = lstatSync(path, { throwIfNoEntry: false });
  const stamp = lstatSync(stampPath, { throwIfNoEntry: false });
  if (!file?.isFile() || !stamp?.isFile() || stamp.size !== String(file.size).length + 1 + 64) return;
  const expected = readPrefix(stampPath, stamp)?.toString();
  if (!expected?.startsWith(`${file.size}:`)) return;
  const text = readPrefix(path, file)?.toString();
  if (!text || indexStamp(history, text) !== expected) return;
  unlinkSync(stampPath);
  return text;
}

function indexTitles(text: string) {
  const titles = new Map<string, string>();
  for (const line of text.trimEnd().split("\n").reverse()) {
    const end = line.indexOf(" [");
    if (end === -1) titles.set(line, "");
    else titles.set(line.slice(0, end), line.slice(end));
  }
  return titles;
}

function titleSuffix(header: HistoryHeader | undefined) {
  return header ? ` [${header.kind}] ${header.claim}` : "";
}

function addTitle(titles: Map<string, string>, name: string, header: HistoryHeader | undefined) {
  const prior = header?.kind === "verified" ? header.supersedes : undefined;
  if (prior && titles.delete(prior)) titles.set(prior, ` [superseded] -> ${name}`);
  titles.set(name, titleSuffix(header));
}

function rebuildIndex(history: string) {
  const notes = [];
  for (const entry of readdirSync(history, { withFileTypes: true })) {
    const { name } = entry;
    if (!entry.isFile() || !historyFilename(name)) continue;
    const path = join(history, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const header = readHistoryHeader(path, stat);
    const replaces = header?.kind === "verified" ? header.supersedes : undefined;
    notes.push({ name, time: stat.mtimeMs, header, replaces });
  }
  notes.sort((a, b) => a.time - b.time || Number(!!a.replaces) - Number(!!b.replaces) || b.name.localeCompare(a.name));
  const titles = new Map<string, string>();
  for (const { name, header } of notes) addTitle(titles, name, header);
  return titles;
}

function updatedIndex(history: string, previous: string | undefined, name: string, header: HistoryHeader | undefined) {
  if (previous && header?.kind === "verified" && !header.supersedes)
    return name + titleSuffix(header) + "\n" + previous;
  const titles = previous ? indexTitles(previous) : rebuildIndex(history);
  addTitle(titles, name, header);
  const verified: string[] = [],
    pending: string[] = [],
    superseded: string[] = [];
  for (const [name, suffix] of titles) {
    const rows = suffix.startsWith(" [verified]")
      ? verified
      : suffix.startsWith(" [superseded]")
        ? superseded
        : pending;
    rows.push(name + suffix + "\n");
  }
  return superseded.concat(pending, verified).reverse().join("");
}

/** A returning Canvas task can only create a new private checkpoint. Never follow a report's paths. */
export async function savePixieHistory(directory: string, path: string, content: string, signal?: AbortSignal) {
  const history = join(directory, "history");
  if (dirname(path) !== history || !historyFilename(basename(path)))
    throw new Error("Use a new history/<short-topic>.md beside MEMORY.md. The index is automatic.");
  if (!content.trim() || Buffer.byteLength(content) > MAX_CHECKPOINT_BYTES)
    throw new Error("Keep the checkpoint between 1 and 4096 UTF-8 bytes.");
  const projects = dirname(directory);
  const parents = [dirname(projects), projects, directory, history];
  for (const parent of parents) {
    if (!lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!lstatSync(parent).isDirectory()) throw new Error("Private history directory unavailable");
  }
  // Separate workers can finish two conversations for the same project concurrently.
  const release = await lockfile.lock(history, {
    realpath: false,
    stale: 10000,
    retries: { retries: 20, minTimeout: 20, maxTimeout: 100 },
  });
  try {
    signal?.throwIfAborted();
    if (parents.some((parent) => !lstatSync(parent).isDirectory()))
      throw new Error("Private history directory unavailable");
    const stampPath = join(directory, ".history-index.sha256");
    const previous = takeCachedIndex(history, stampPath);
    const index = updatedIndex(history, previous, basename(path), historyHeader(content));
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
    durableWrite(join(history, "index.md"), index, 0o600);
    durableWrite(stampPath, indexStamp(history, index), 0o600);
  } finally {
    await release();
  }
}

/** Only MEMORY.md enters startup. Missing notes are for Pixie to create, never the host. */
export async function readPixieNotes(project: string, workspace = pixieWorkspace()): Promise<PixieNotes> {
  const projects = join(workspace, "projects");
  const directory = pixieNotesDirectory(project, workspace);
  const history = join(directory, "history");
  let available: { history?: string } = {};
  const path = join(directory, "MEMORY.md");
  let file;
  try {
    // O_NOFOLLOW only protects the last component. Also reject redirected project directories.
    for (const parent of [workspace, projects, directory, join(directory, "memory"), history]) {
      const entry = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (entry && !entry.isDirectory()) return { kind: "unavailable" };
    }
    const index = await lstat(join(history, "index.md")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (index?.isFile()) available = { history: join(history, "index.md") };
    const before = await lstat(path);
    if (!before.isFile()) return { kind: "unavailable" };
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const actual = await file.stat();
    if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino) return { kind: "unavailable" };

    const buffer = Buffer.allocUnsafe(MAX_PIXIE_NOTES_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    // Select complete lines before decoding, so a clipped UTF-8 sequence can't hide earlier lines.
    const bytes = buffer.subarray(0, length);
    let end = 0;
    for (let line = 0; line < MAX_PIXIE_NOTES_LINES && end < length; line++) {
      const newline = bytes.indexOf(0x0a, end);
      const next = newline < 0 ? length : newline + 1;
      if (next > MAX_PIXIE_NOTES_BYTES) break;
      end = next;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
    return { kind: "ready", path, text, truncated: end < length, ...available };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing", path, ...available }
      : { kind: "unavailable" };
  } finally {
    await file?.close();
  }
}
