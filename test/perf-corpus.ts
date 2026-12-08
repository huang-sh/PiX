/**
 * Deterministic Pi session corpus for the performance baselines.
 *
 * Files are written through the repository's own encoder (`encodeSession`) and
 * only handed to a benchmark after `parseStrict` and `parseSessionJsonl` have
 * both read them back to the same entries, so a corpus file is always a file
 * the application itself would accept.
 *
 * Everything is derived from a fixed seed: two runs produce byte-identical
 * files (the CLI prints each file's SHA-256 so the claim stays checkable).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeSession, parseStrict } from "../src/core/session/session-codec.js";
import { parseSessionJsonl } from "../src/shared/session.js";
import type { RawSessionEntry } from "../src/shared/types.js";

/** Turn counts the append baseline runs on: every entry a turn appends is
 * measured at each of these history lengths. */
export const TURN_SIZES = [100, 1000, 4000] as const;
/** Session counts the listing baseline runs on. */
export const LIST_SIZES = [10, 100, 500] as const;
/** Turns in one file of a listing corpus: a short real conversation, not a stub. */
const LIST_TURNS = 8;
/** A realistic tool result is a couple of kilobytes. */
const TOOL_RESULT_BYTES = 2_048;
const SEED = 0x5eed_1234;
const EPOCH_MS = Date.UTC(2026, 0, 1);
const WORDS = [
  "adapter",
  "baseline",
  "branch",
  "buffer",
  "cache",
  "component",
  "corpus",
  "entry",
  "graph",
  "header",
  "history",
  "index",
  "latency",
  "leaf",
  "manager",
  "message",
  "node",
  "parser",
  "projection",
  "prompt",
  "renderer",
  "runtime",
  "session",
  "snapshot",
  "stream",
  "tool",
  "turn",
  "window",
];

export interface SessionCorpus {
  path: string;
  header: Record<string, unknown>;
  entries: RawSessionEntry[];
}

export interface ListCorpus {
  /** The fake project directory every session header names as its cwd. */
  project: string;
  sessionsDir: string;
  files: string[];
  bytes: number;
}

/** Corpus lives outside version control: `output/` is gitignored. */
export function corpusRoot(): string {
  return resolve(process.env.PIX_PERF_CORPUS ?? join("output", "perf-corpus"));
}

/** mulberry32: deterministic, seedable, and enough for stable filler text. */
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `bytes` of readable filler in ~80 byte lines, like real command output. */
function filler(rng: () => number, bytes: number): string {
  const lines: string[] = [];
  let total = 0;
  while (total < bytes) {
    let line = "";
    while (line.length < 80) line += `${WORDS[Math.floor(rng() * WORDS.length)]} `;
    lines.push(line.trim());
    total += line.length + 1;
  }
  return lines.join("\n");
}

const pad = (n: number) => String(n).padStart(5, "0");
const stamp = (offsetMs: number) => new Date(EPOCH_MS + offsetMs).toISOString();

/** One session of `turns` turns, three entries per turn: user prompt, assistant
 * answer with a tool call, and the tool result the turn ends on. */
export function buildSession(
  turns: number,
  cwd: string,
  id: string,
): { header: Record<string, unknown>; entries: RawSessionEntry[] } {
  const rng = seeded(SEED);
  const entries: RawSessionEntry[] = [];
  let parentId: string | null = null;
  for (let i = 0; i < turns; i++) {
    const at = i * 3;
    const prompt = `Turn ${i}: walk the ${WORDS[Math.floor(rng() * WORDS.length)]} path and report what changed.`;
    const userId = `u${pad(i)}`;
    const assistantId = `a${pad(i)}`;
    const resultId = `r${pad(i)}`;
    entries.push({
      type: "message",
      id: userId,
      parentId,
      timestamp: stamp(at * 1_000),
      message: { role: "user", content: [{ type: "text", text: prompt }] },
    });
    entries.push({
      type: "message",
      id: assistantId,
      parentId: userId,
      timestamp: stamp((at + 1) * 1_000),
      message: {
        role: "assistant",
        content: [
          { type: "text", text: `Reading ${filler(rng, 160).replace(/\n/g, " ")}` },
          {
            type: "toolCall",
            id: `call-${pad(i)}`,
            name: "bash",
            arguments: { command: `rg --count-matches ${WORDS[Math.floor(rng() * WORDS.length)]} src` },
          },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-perf",
        usage: { input: 900 + i, output: 120, cacheRead: 4_096, cacheWrite: 0, totalTokens: 5_116 + i },
        stopReason: "toolUse",
        timestamp: EPOCH_MS + (at + 1) * 1_000,
      },
    });
    entries.push({
      type: "message",
      id: resultId,
      parentId: assistantId,
      timestamp: stamp((at + 2) * 1_000),
      message: {
        role: "toolResult",
        toolCallId: `call-${pad(i)}`,
        toolName: "bash",
        content: [{ type: "text", text: filler(rng, TOOL_RESULT_BYTES) }],
        isError: false,
        timestamp: EPOCH_MS + (at + 2) * 1_000,
      },
    });
    parentId = resultId;
  }
  return { header: { type: "session", version: 3, id, timestamp: stamp(0), cwd }, entries };
}

/** Writes a session through `encodeSession` and proves the file reads back. */
export function writeSession(file: string, session: { header: Record<string, unknown>; entries: RawSessionEntry[] }) {
  mkdirSync(dirname(file), { recursive: true });
  const encoded = encodeSession(session);
  writeFileSync(file, encoded);
  const raw = readFileSync(file, "utf8");
  // The strict validator PiX uses before handing a file to the SDK.
  const strict = parseStrict(raw);
  // The lenient parser every session listing and read route uses.
  const jsonl = parseSessionJsonl(raw);
  const expected = JSON.parse(JSON.stringify(session.entries)) as RawSessionEntry[];
  assert.equal(strict.header.type, "session", `${file}: header must be a Pi session`);
  assert.deepEqual(strict.header, JSON.parse(JSON.stringify(session.header)), `${file}: header round-trip`);
  assert.deepEqual(strict.entries, expected, `${file}: parseStrict must return the generated entries`);
  assert.deepEqual(jsonl.header, strict.header, `${file}: parseSessionJsonl header`);
  assert.deepEqual(jsonl.entries, strict.entries, `${file}: parseSessionJsonl entries`);
  assert.equal(new Set(strict.entries.map((entry) => entry.id)).size, strict.entries.length, `${file}: ids are unique`);
  return {
    path: file,
    bytes: Buffer.byteLength(raw),
    sha256: createHash("sha256").update(raw).digest("hex"),
    entries: strict.entries,
  };
}

const sessionFile = (root: string, turns: number) => join(root, `turns-${turns}`, "session.jsonl");

export function generateSessionCorpus(turns: number, root = corpusRoot()) {
  const cwd = join(root, `turns-${turns}`, "project");
  mkdirSync(cwd, { recursive: true });
  return writeSession(sessionFile(root, turns), buildSession(turns, cwd, `perf-turns-${turns}`));
}

/** `count` short sessions inside one fake project directory. */
export function generateListCorpus(count: number, root = corpusRoot()) {
  const base = join(root, `list-${count}`);
  const project = join(base, "project");
  const sessionsDir = join(base, "sessions");
  mkdirSync(project, { recursive: true });
  rmSync(sessionsDir, { recursive: true, force: true });
  mkdirSync(sessionsDir, { recursive: true });
  const files: string[] = [];
  let bytes = 0;
  for (let i = 0; i < count; i++) {
    const session = buildSession(LIST_TURNS, project, `perf-list-${count}-${i}`);
    session.entries.push({
      type: "session_info",
      id: `n${pad(i)}`,
      parentId: session.entries.at(-1)!.id,
      timestamp: stamp((i + 1) * 1_000),
      name: `listing session ${i}`,
    });
    const file = join(sessionsDir, `2026-01-01T00-00-00-${String(i).padStart(3, "0")}Z_${session.header.id}.jsonl`);
    files.push(file);
    bytes += writeSession(file, session).bytes;
  }
  return { project, sessionsDir, files, bytes };
}

export function generateCorpus(root = corpusRoot()) {
  const rows: Array<{ label: string; files: number; entries: number; bytes: number; sha256?: string; path: string }> =
    [];
  for (const turns of TURN_SIZES) {
    const written = generateSessionCorpus(turns, root);
    rows.push({
      label: `turns-${turns}`,
      files: 1,
      entries: written.entries.length,
      bytes: written.bytes,
      sha256: written.sha256,
      path: written.path,
    });
  }
  for (const count of LIST_SIZES) {
    const corpus = generateListCorpus(count, root);
    rows.push({
      label: `list-${count}`,
      files: corpus.files.length,
      entries: 0,
      bytes: corpus.bytes,
      path: corpus.sessionsDir,
    });
  }
  return rows;
}

export function sessionCorpus(turns: number, root = corpusRoot()): SessionCorpus {
  const file = sessionFile(root, turns);
  const strict = parseStrict(readFileSync(file, "utf8"));
  return { path: file, header: strict.header, entries: strict.entries };
}

export function listCorpus(count: number, root = corpusRoot()): ListCorpus {
  const base = join(root, `list-${count}`);
  const sessionsDir = join(base, "sessions");
  const files = readdirSync(sessionsDir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => join(sessionsDir, name));
  const bytes = files.reduce((total, file) => total + statSync(file).size, 0);
  assert.equal(files.length, count, `${sessionsDir}: expected ${count} sessions, found ${files.length}`);
  return { project: join(base, "project"), sessionsDir, files, bytes };
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const root = corpusRoot();
  const rows = generateCorpus(root);
  const size = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
  console.log(`corpus: ${root}`);
  console.log(
    ["corpus".padEnd(12), "files".padStart(6), "entries".padStart(8), "bytes".padStart(12), "sha256"].join("  "),
  );
  for (const row of rows)
    console.log(
      [
        row.label.padEnd(12),
        String(row.files).padStart(6),
        String(row.entries || "-").padStart(8),
        size(row.bytes).padStart(12),
        row.sha256 ? row.sha256.slice(0, 16) : "-",
      ].join("  "),
    );
  console.log("every file round-tripped through parseStrict and parseSessionJsonl");
}
