import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RawSessionEntry } from "../../shared/types.js";

export interface SessionData { header: Record<string, unknown>; entries: RawSessionEntry[] }

export const encodeSession = (data: SessionData) => [data.header, ...data.entries].map(e => JSON.stringify(e)).join("\n") + "\n";

// Pi persists JSON, which omits optional undefined fields retained by providers
// in memory. Compare that representation without changing either source.
export function samePersistedValue(a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(a, b) || (a !== undefined && b !== undefined
    && isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b))));
}

/**
 * Structural validation of already-parsed session data: the same checks
 * parseStrict runs on raw text, without a serialize-and-reparse round trip.
 */
export function validateSessionData(data: SessionData): void {
  const { header, entries } = data;
  if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id || header.version !== 3)
    throw new Error("Expected a Pi v3 session header");
  const byId = new Map<string, RawSessionEntry>();
  const types = new Set(["message", "model_change", "thinking_level_change", "usage", "compaction", "branch_summary", "custom", "custom_message", "context_edit", "label", "session_info"]);
  for (const entry of entries) {
    if (!entry || !types.has(entry.type) || typeof entry.id !== "string" || !entry.id || byId.has(entry.id)
      || (entry.parentId !== null && typeof entry.parentId !== "string") || typeof entry.timestamp !== "string")
      throw new Error("Invalid or duplicate session entry");
    // Pi's append-only format always writes a parent before its children. Multiple roots are valid.
    if (entry.parentId !== null && !byId.has(entry.parentId)) throw new Error(`Missing or cyclic parent of ${entry.id}`);
    if (entry.type === "message" && (!entry.message || typeof (entry.message as { role?: unknown }).role !== "string"))
      throw new Error(`Invalid message ${entry.id}`);
    byId.set(entry.id, entry);
  }
  for (const entry of entries) {
    const hasTarget = entry.type === "label" || entry.type === "context_edit";
    const ref = hasTarget ? entry.targetId : entry.type === "compaction" ? entry.firstKeptEntryId : undefined;
    if ((hasTarget || entry.type === "compaction") && (typeof ref !== "string" || !byId.has(ref))) throw new Error(`Missing reference in ${entry.id}`);
    // branch_summary.fromId may name the abandoned path outside an SDK-extracted session.
  }
}

export interface EntryPosition { byte: number; line: number; sessionId: string }

/** Validate before asking the SDK to interpret a file: its parser deliberately skips bad lines. */
export function parseStrict(raw: string, positions?: Map<string, EntryPosition>): SessionData {
  const values = [];
  let byte = 0, line = 0;
  for (const row of raw.split("\n")) {
    line++;
    if (row.trim()) {
      let entry;
      try { entry = JSON.parse(row); } catch { throw new Error(`Invalid session JSON at line ${line}`); }
      if (positions && values.length) positions.set(entry.id, { byte, line, sessionId: values[0].id });
      values.push(entry);
    }
    if (positions) byte += Buffer.byteLength(row) + 1;
  }
  const header = values.shift() as SessionData["header"];
  const entries = values as RawSessionEntry[];
  validateSessionData({ header, entries });
  return { header, entries };
}
export const readStrict = (file: string, positions?: Map<string, EntryPosition>) => parseStrict(readFileSync(file, "utf8"), positions);

/** Graph read routes accept regular files beneath the canonical session path. */
export function regularGraphFile(file: string): boolean {
  try { return lstatSync(file).isFile() && resolve(realpathSync(file)) === resolve(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
