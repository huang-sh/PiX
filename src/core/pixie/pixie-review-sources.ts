import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { matchesSessionCwd } from "../paths.js";
import { pixieSessionFiles } from "./pixie-session-files.js";
import { entries } from "./pixie-review-entries.js";
import { isTidyRequest, memoryOptOut } from "./pixie-memory-intent.js";

const REVIEW_TEXT_CHARS = 40_000;
const OPENING_CHARS = 4_000;

type ReviewRow = {
  sessionId: string;
  entryId: string;
  text: string;
  timestamp?: string;
  truncated?: true;
  tail?: string;
  omittedChars?: number;
};

export type Screening = Record<string, number | "private">;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function systemSections(entry: Record<string, unknown> | undefined) {
  const message = entry?.type === "message" ? record(entry.message) : undefined;
  if (message?.role === "system") return record(message.sections);
}

function sameProject(sections: Record<string, unknown>, project: string) {
  const cwd = typeof sections.cwd === "string" ? /^<cwd>\n([\s\S]+)\n<\/cwd>$/.exec(sections.cwd)?.[1] : undefined;
  return sections.project_host === "<project_host>\nlocal\n</project_host>" && matchesSessionCwd(project, cwd);
}

async function source(file: FileHandle, project: string, size: number) {
  let sessionId: string | undefined;
  for await (const { entry, end, unsafe } of entries(file, 0, size)) {
    if (unsafe) return;
    if (!sessionId) {
      if (!entry) continue;
      if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id || entry.id.length > 128) return;
      sessionId = entry.id;
    }
    const sections = systemSections(entry);
    if (sections && ("cwd" in sections || "project_host" in sections))
      return sameProject(sections, project) ? { sessionId, end } : undefined;
  }
}

const secret =
  /(?:password|passwd|token|secret|api[-_ ]?key|authorization|密码|密钥|令牌)["']?\s*(?:[:=：]|\bis\b|是)|\b(?:bearer\s+\S+|sk-[\w-]{8,}|gh[pousr]_\w+|github_pat_\w+|AKIA[A-Z0-9]{16})|-----BEGIN [\w ]*PRIVATE KEY-----/i;

export function userText(entry: { type?: unknown; message?: unknown } | undefined) {
  const message = entry?.type === "message" ? record(entry.message) : undefined;
  if (message?.role !== "user") return;
  const content = message.content;
  return (
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((part) => {
              const block = record(part);
              return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
            })
            .join("\n")
        : ""
  ).trim();
}

// Authorization can follow the facts it withdraws, even in a later batch.
// Only append-only bytes up to a complete record can be reused across runs.
async function screen(file: FileHandle, start: number, size: number) {
  let through = start;
  for await (const { entry, end, unsafe } of entries(file, start, size)) {
    if (unsafe) return;
    const text = userText(entry);
    if (text && memoryOptOut(text) === "session") return "private" as const;
    through = end;
  }
  return through;
}

function excerpt(entry: Record<string, unknown> | undefined, sessionId: string) {
  if (typeof entry?.id !== "string" || !entry.id || entry.id.length > 128) return;
  const text = userText(entry);
  if (!text || memoryOptOut(text) || secret.test(text) || isTidyRequest(text)) return;
  const chars = Array.from(text);
  const row: ReviewRow = { sessionId, entryId: entry.id, text };
  if (typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp)))
    row.timestamp = new Date(entry.timestamp).toISOString();
  if (chars.length > REVIEW_TEXT_CHARS) {
    row.text = chars.slice(0, OPENING_CHARS).join("");
    row.tail = chars.slice(OPENING_CHARS - REVIEW_TEXT_CHARS).join("");
    row.truncated = true;
    row.omittedChars = chars.length - REVIEW_TEXT_CHARS;
  }
  return { row, cost: Math.min(chars.length, REVIEW_TEXT_CHARS) };
}

export async function reviewSources(
  workspace: string,
  project: string,
  previous: Record<string, number>,
  screened: Screening = {},
) {
  const positions = { ...previous };
  const checked = { ...screened };
  const rows: ReviewRow[] = [];
  const withdrawn: string[] = [];
  const result = { rows, positions, checked, withdrawn, unavailable: 0, more: false };
  let chats = 0,
    remaining = REVIEW_TEXT_CHARS;
  const chatsByRecency = Array.from(pixieSessionFiles(workspace), (path) => ({
    path,
    before: lstatSync(path, { throwIfNoEntry: false }),
  })).sort((a, b) => (b.before?.mtimeMs ?? 0) - (a.before?.mtimeMs ?? 0));
  for (const { path, before } of chatsByRecency) {
    if (!before?.isFile()) continue;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) continue;
      const chat = await source(file, project, stat.size);
      if (!chat) continue;
      const key = createHash("sha256")
        .update(JSON.stringify([stat.dev, stat.ino, stat.birthtimeMs, chat.sessionId]))
        .digest("hex");
      const last = checked[key];
      if (last === "private") continue;
      const from = last !== undefined && last >= chat.end && last <= stat.size ? last : chat.end;
      const through = from === stat.size ? from : await screen(file, from, stat.size);
      if (through === undefined) {
        result.unavailable++;
        continue;
      }
      checked[key] = through;
      if (through === "private") {
        withdrawn.push(chat.sessionId);
        continue;
      }
      const saved = previous[key] ?? 0;
      const start = saved >= chat.end && saved <= through ? saved : chat.end;
      positions[key] = start;
      const count = rows.length;
      for await (const { entry, end, unsafe } of entries(file, start, through)) {
        if (unsafe) throw new Error("Transcript changed during review");
        const sections = systemSections(entry);
        if (sections && ("cwd" in sections || "project_host" in sections) && !sameProject(sections, project)) break;
        const item = excerpt(entry, chat.sessionId);
        if (item) {
          if (rows.length === count) chats++;
          if (item.cost > remaining || chats > 20 || rows.length >= 50) {
            result.more = true;
            break;
          }
          remaining -= item.cost;
          rows.push(item.row);
        }
        positions[key] = end;
      }
      const after = await file.stat();
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
        throw new Error("Transcript changed during review");
      if (result.more) break;
    } finally {
      await file.close();
    }
  }
  return result;
}
