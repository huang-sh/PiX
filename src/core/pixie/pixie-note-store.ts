import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { durableWrite } from "../durable-write.js";

const lockfile = createRequire(import.meta.url)("proper-lockfile") as {
  lock(path: string, options: Record<string, unknown>): Promise<() => Promise<void>>;
};

export function notePath(directory: string, path: string): boolean {
  if (!isAbsolute(path)) return false;
  if (path === join(directory, "MEMORY.md")) return true;
  const name = basename(path);
  return (
    path === join(directory, "memory", name) &&
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]*\.md$/u.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name)
  );
}

function privateDirectory(path: string, create: boolean) {
  let entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry && create) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    entry = lstatSync(path);
  }
  if (entry && !entry.isDirectory()) throw new Error("Private notes directory unavailable");
}

function checkParents(directory: string, path: string, create: boolean) {
  if (!notePath(directory, path) && !(isAbsolute(path) && path === join(directory, ".tidy.json")))
    throw new Error("Use MEMORY.md or memory/<topic>.md in this project.");
  const projects = dirname(directory);
  for (const parent of [dirname(projects), projects, directory]) privateDirectory(parent, create);
  if (dirname(path) !== directory) privateDirectory(dirname(path), create);
}

export function readNote(directory: string, path: string): string | undefined {
  checkParents(directory, path, false);
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return;
  if (!before.isFile()) throw new Error("Private note is not a regular file.");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino)
      throw new Error("Private note changed during read.");
    const bytes = readFileSync(fd);
    if (bytes.length !== before.size) throw new Error("Incomplete private note.");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}

export async function replaceNote(
  directory: string,
  path: string,
  expected: string | undefined,
  content: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  checkParents(directory, path, true);
  const release = await lockfile.lock(path, {
    realpath: false,
    stale: 10000,
    retries: { retries: 20, minTimeout: 20, maxTimeout: 100 },
  });
  try {
    signal?.throwIfAborted();
    const current = readNote(directory, path);
    if (current !== expected) throw new Error("Private note changed. Read it again before saving.");
    if (current === content) return;
    let backup;
    if (current !== undefined && path !== join(directory, ".tidy.json")) {
      if (path === join(directory, "MEMORY.md") && !content.trim()) throw new Error("Cannot clear MEMORY.md.");
      const archive = join(directory, "archive");
      privateDirectory(archive, true);
      const snapshot = mkdtempSync(join(archive, new Date().toISOString().replaceAll(":", "-") + "-"));
      backup = join(snapshot, relative(directory, path));
      if (dirname(backup) !== snapshot) mkdirSync(dirname(backup), { mode: 0o700 });
      durableWrite(backup, current, 0o600);
    }
    durableWrite(path, content, 0o600);
    return backup;
  } finally {
    await release();
  }
}
