import { closeSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { crc32 } from "node:zlib";
import type { RawSessionEntry } from "../../shared/types.js";
import { parseStrict, type SessionData } from "../session/session-codec.js";
import type { BranchRecord } from "./graph-files.js";

const startMarker = Buffer.from(',"baseline":[');
const endMarker = Buffer.from('],"');
const newline = 0x0a;
const comma = 0x2c;
const serialized = new WeakMap<RawSessionEntry, Buffer>();

// The branch may have grown far beyond the fork. Bound the probe to the inherited
// bytes plus room for its header. A longer header just uses the ordinary parser.
function branchPrefix(file: string, bytes: number) {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(bytes + 16 * 1024);
    return buffer.subarray(0, readSync(fd, buffer));
  } finally {
    closeSync(fd);
  }
}

/** Only inherited entries are shared. Two branches can own identical rows with different canonical IDs. */
export class BranchHistory {
  private readonly rows = new Map<number, RawSessionEntry>();

  private intern(line: Buffer) {
    // The checksum selects a candidate. Only byte equality permits reuse.
    const key = crc32(line);
    const cached = this.rows.get(key);
    if (cached && serialized.get(cached)!.equals(line)) return cached;
    const entry = JSON.parse(line.toString()) as RawSessionEntry;
    this.rows.set(key, entry);
    serialized.set(entry, Buffer.from(line));
    return entry;
  }

  /** PiX writes the same prefix as a JSON array in the origin and as lines in the branch.
   * Use the line boundaries only if the bytes match, including each array separator.
   * Noncanonical, damaged or missing files fall back to independent strict parsing. */
  origin(raw: Buffer, file: string): BranchRecord | undefined {
    const start = raw.indexOf(startMarker);
    const end = raw.lastIndexOf(endMarker);
    const first = start + startMarker.length;
    // Small origins cost less to parse directly than to open a second file.
    if (start < 0 || end - first < 256 * 1024) return;
    try {
      if (!lstatSync(file).isFile()) return;
      const record = JSON.parse(raw.toString("utf8", 0, first) + raw.toString("utf8", end)) as BranchRecord;
      if (!Array.isArray(record.baseline) || record.baseline.length) return;
      const source = branchPrefix(file, end - first);
      const headerEnd = source.indexOf(newline);
      const limit = headerEnd + 1 + end - first;
      if (headerEnd < 0 || source[limit] !== newline || source[limit - 1] === newline) return;
      for (let pos = headerEnd + 1; pos < limit;) {
        const next = source.indexOf(newline, pos);
        const offset = first + pos - headerEnd - 1;
        const line = source.subarray(pos, next);
        if (!line.equals(raw.subarray(offset, offset + line.length))) return;
        if (next < limit && raw[offset + line.length] !== comma) return;
        record.baseline.push(this.intern(line));
        pos = next + 1;
      }
      return record;
    } catch {
      return;
    }
  }
}

/** Recheck the current source before reusing any inherited history. */
export function readBranchSource(file: string, record: BranchRecord): SessionData {
  const raw = readFileSync(file);
  const baseline = record.baseline;
  const headerEnd = raw.indexOf(newline);
  if (headerEnd < 0 || !baseline.length) return parseStrict(raw.toString());
  let offset = headerEnd + 1;
  for (const entry of baseline) {
    const line = serialized.get(entry);
    if (!line || raw[offset + line.length] !== newline || !raw.subarray(offset, offset + line.length).equals(line))
      return parseStrict(raw.toString());
    offset += line.length + 1;
  }
  let header: SessionData["header"];
  try {
    header = JSON.parse(raw.toString("utf8", 0, headerEnd));
  } catch {
    return parseStrict(raw.toString());
  }
  return parseStrict(raw.toString("utf8", offset), { header, entries: baseline });
}
