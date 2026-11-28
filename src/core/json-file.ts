import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Parsed JSON memoized by file identity (inode/mtime/size), like the branch
 * sidecars in graph-files.ts. Settings are read on nearly every event, while
 * the pi CLI, the SDK and other PiX processes may rewrite their files at any
 * moment: the stat on every read keeps such a change visible. A cached value
 * is shared by every caller and must be treated as read-only.
 */
const parsedJson = new Map<string, { ino: number; mtimeMs: number; size: number; value: Record<string, unknown> }>();
const PARSED_JSON_LIMIT = 64;
/**
 * Linux stamps a file with the scheduler tick's time, and the pi SDK rewrites
 * its settings in place: two same-length writes inside one tick are identical
 * in inode, mtime and size. A file changed this recently is re-read until
 * that window has certainly passed.
 */
const SETTLED_MS = 20;
export const readJson = <T extends Record<string, unknown>>(p: string): T => {
  let identity: { ino: number; mtimeMs: number; size: number };
  try {
    const { ino, mtimeMs, size } = statSync(p);
    identity = { ino, mtimeMs, size };
  } catch {
    parsedJson.delete(p);
    return {} as T;
  }
  const cached = parsedJson.get(p);
  if (
    cached &&
    cached.ino === identity.ino &&
    cached.mtimeMs === identity.mtimeMs &&
    cached.size === identity.size &&
    Date.now() - identity.mtimeMs > SETTLED_MS
  ) {
    // Most recently used last: a scan over many other files cannot evict one read on every event.
    parsedJson.delete(p);
    parsedJson.set(p, cached);
    return cached.value as T;
  }
  try {
    const value = JSON.parse(readFileSync(p, "utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {} as T;
    parsedJson.delete(p);
    parsedJson.set(p, { ...identity, value: value as Record<string, unknown> });
    while (parsedJson.size > PARSED_JSON_LIMIT) parsedJson.delete(parsedJson.keys().next().value!);
    return value as T;
  } catch {
    // Unreadable or malformed: never cached, so a repaired file is seen at once.
    parsedJson.delete(p);
    return {} as T;
  }
};

export const atomic = (p: string, v: unknown) => {
  mkdirSync(dirname(p), { recursive: true });
  const t = `${p}.tmp`;
  parsedJson.delete(p);
  writeFileSync(t, JSON.stringify(v, null, 2) + "\n");
  renameSync(t, p);
};
