import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { matchesSessionCwd } from "../paths.js";
import { pixieSessionFiles } from "./pixie-session-files.js";

const REVIEW_TEXT_BYTES = 6_000;

type ReviewRow = { sessionId: string; entryId: string; text: string; timestamp?: string; truncated?: boolean };

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

// Count bytes on disk, including CRLF. An unterminated tail belongs to the next review.
async function* entries(file: FileHandle, start: number, size: number) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let parts: Buffer[] = [];
  let length = 0;
  for (let at = start; at < size;) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - at), at);
    if (!bytesRead) return;
    const chunk = buffer.subarray(0, bytesRead);
    for (let i = 0; i < bytesRead;) {
      const newline = chunk.indexOf(10, i);
      const end = newline < 0 ? bytesRead : newline;
      length += end - i;
      // Bound even a single tool result or base64 attachment.
      if (length <= 1024 * 1024) parts.push(Buffer.from(chunk.subarray(i, end)));
      if (newline < 0) break;
      let entry;
      try {
        if (length <= 1024 * 1024) entry = record(JSON.parse(Buffer.concat(parts).toString()));
      } catch {
        // A malformed complete line must not block subsequent messages.
      }
      parts = [];
      length = 0;
      i = newline + 1;
      yield { entry, end: at + i };
    }
    at += bytesRead;
  }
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
  for await (const { entry, end } of entries(file, 0, size)) {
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

const optOut =
  /\b(?:do not|don['’]?t|never)\s+(?:remember|save|store|retain|record|memorize|write to memory|update memory)\b|(?:不要|别|不许|不用|无需|禁止)(?:再)?(?:记|存|保存|写入|更新记忆)/i;
const readOnly = /\bread[- ]?only\b|只读/i;
const secret =
  /(?:password|passwd|token|secret|api[-_ ]?key|authorization|密码|密钥|令牌)["']?\s*(?:[:=：]|\bis\b|是)|\b(?:bearer\s+\S+|sk-[\w-]{8,}|gh[pousr]_\w+|github_pat_\w+|AKIA[A-Z0-9]{16})|-----BEGIN [\w ]*PRIVATE KEY-----/i;
export function isTidyRequest(prompt: string) {
  return /^(?:(?:请|麻烦)?(?:帮我)?(?:深度)?整理(?:一下|下)?(?:当前|这个)?(?:项目)?(?:的)?(?:记忆|memory)|(?:please )?tidy(?: up)? (?:the )?(?:project )?memory|memory tidy[- ]?up)[。.!！]?$/iu.test(
    prompt.trim(),
  );
}

function excerpt(entry: Record<string, unknown> | undefined) {
  if (entry?.type !== "message" || typeof entry.id !== "string" || !entry.id || entry.id.length > 128) return;
  const message = record(entry.message);
  if (message?.role !== "user") return;
  const content = message.content;
  const text = (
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
  if (optOut.test(text)) return "private";
  if (!text || readOnly.test(text) || secret.test(text) || isTidyRequest(text)) return;
  return {
    entryId: entry.id,
    text,
    ...(typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp))
      ? { timestamp: new Date(entry.timestamp).toISOString() }
      : {}),
  };
}

// Only a message larger than a whole batch needs clipping. Keep its conclusion.
function reviewTail(text: string) {
  const bytes = Buffer.from(text);
  let start = bytes.length - REVIEW_TEXT_BYTES;
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", start);
}

export async function reviewSources(workspace: string, project: string, previous: Record<string, number>) {
  const positions = { ...previous };
  const rows: ReviewRow[] = [];
  let chats = 0,
    remaining = REVIEW_TEXT_BYTES;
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
      const saved = previous[key] ?? 0;
      const start = saved >= chat.end && saved <= stat.size ? saved : chat.end;
      positions[key] = start;
      const count = rows.length;
      for await (const { entry, end } of entries(file, start, stat.size)) {
        const sections = systemSections(entry);
        if (sections && ("cwd" in sections || "project_host" in sections) && !sameProject(sections, project)) break;
        const row = excerpt(entry);
        // Revisit an opt-out before any future append. A new chat starts fresh.
        if (row === "private") break;
        if (row) {
          if (rows.length === count) chats++;
          const size = Buffer.byteLength(row.text);
          const cost = Math.min(size, REVIEW_TEXT_BYTES);
          if (cost > remaining || chats > 20 || rows.length >= 50) return { rows, positions, more: true };
          remaining -= cost;
          rows.push(
            size > REVIEW_TEXT_BYTES
              ? { sessionId: chat.sessionId, ...row, text: reviewTail(row.text), truncated: true }
              : { sessionId: chat.sessionId, ...row },
          );
        }
        positions[key] = end;
      }
    } finally {
      await file.close();
    }
  }
  return { rows, positions, more: false };
}
