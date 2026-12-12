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
  writeFileSync,
} from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { MAX_PIXIE_NOTES_BYTES, type PixieNotes } from "../../shared/pixie-prompt.js";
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

function readHistoryHeader(path: string, before: Stats): HistoryHeader | undefined {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const actual = fstatSync(fd);
    if (
      !actual.isFile() ||
      actual.dev !== before.dev ||
      actual.ino !== before.ino ||
      actual.size > MAX_CHECKPOINT_BYTES
    )
      return;

    const buffer = Buffer.allocUnsafe(MAX_HEADER_BYTES);
    const prefix = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
    const end = prefix.length === actual.size ? prefix.length : prefix.lastIndexOf(0x0a) + 1;
    const [first = "", second = ""] = prefix.toString("utf8", 0, end).split(/\r?\n/, 2);
    const match = /^(?:# )?\[(verified|tentative)\] ([^\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}\uFFFD]{1,96})$/u.exec(first);
    const claim = match?.[2]?.trim();
    if (!claim) return;
    if (match?.[1] === "verified")
      return { kind: "verified", claim, supersedes: /^Supersedes: (.+)$/u.exec(second)?.[1] };
    return { kind: "tentative", claim };
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function historyIndex(history: string) {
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

  const titles = new Map<string, HistoryHeader | { kind: "legacy" } | { kind: "superseded"; by: string }>();
  for (const { name, header, replaces } of notes) {
    if (replaces && titles.has(replaces)) titles.set(replaces, { kind: "superseded", by: name });
    titles.set(name, header ?? { kind: "legacy" });
  }
  const rank = { verified: 0, tentative: 1, legacy: 1, superseded: 2 };
  return [...titles]
    .reverse()
    .sort(([, a], [, b]) => rank[a.kind] - rank[b.kind])
    .map(([name, title]) => {
      if (title.kind === "legacy") return name + "\n";
      if (title.kind === "superseded") return `${name} [superseded] -> ${title.by}\n`;
      return `${name} [${title.kind}] ${title.claim}\n`;
    })
    .join("");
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
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
    durableWrite(join(history, "index.md"), historyIndex(history), 0o600);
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
    const truncated = length > MAX_PIXIE_NOTES_BYTES;
    // Cut before decoding so a partial UTF-8 character never corrupts an earlier line.
    const end = truncated ? buffer.lastIndexOf(0x0a, MAX_PIXIE_NOTES_BYTES - 1) + 1 : length;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, end));
    return { kind: "ready", path, text, truncated, ...available };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing", path, ...available }
      : { kind: "unavailable" };
  } finally {
    await file?.close();
  }
}
