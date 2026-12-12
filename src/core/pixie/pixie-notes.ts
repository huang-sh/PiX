import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { MAX_PIXIE_NOTES_BYTES, type PixieNotes } from "../../shared/pixie-prompt.js";
import { canonicalPath, pixieWorkspace } from "../paths.js";

/** Only MEMORY.md enters startup. Missing notes are for Pixie to create, never the host. */
export async function readPixieNotes(project: string, workspace = pixieWorkspace()): Promise<PixieNotes> {
  const projects = join(workspace, "projects");
  const directory = join(projects, createHash("sha256").update(canonicalPath(project)).digest("hex"));
  const path = join(directory, "MEMORY.md");
  let file;
  try {
    // O_NOFOLLOW only protects the last component. Also reject redirected project directories.
    for (const parent of [workspace, projects, directory, join(directory, "memory")]) {
      const entry = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (entry && !entry.isDirectory()) return { kind: "unavailable" };
    }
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
    return { kind: "ready", path, text, truncated };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing", path } : { kind: "unavailable" };
  } finally {
    await file?.close();
  }
}
