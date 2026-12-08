import type { BigIntStats } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { JsonlReadInput } from "../../shared/pixie-tools.js";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";

const messageEntry = Type.Object({
  type: Type.Literal("message"),
  id: Type.String(),
  parentId: Type.Union([Type.String(), Type.Null()]),
  timestamp: Type.String(),
  message: Type.Object({
    role: Type.String(),
    content: Type.Union([Type.String(), Type.Array(Type.Unknown())]),
    toolName: Type.Optional(Type.String()),
    toolCallId: Type.Optional(Type.String()),
    isError: Type.Optional(Type.Boolean()),
  }),
});
const entryIdentity = Type.Object({ id: Type.String() });
const messageKind = Type.Object({ type: Type.Literal("message") });
const textPart = Type.Object({ type: Type.Literal("text"), text: Type.String() });
const toolCall = Type.Object({
  type: Type.Literal("toolCall"),
  id: Type.String(),
  name: Type.String(),
  arguments: Type.Unknown(),
});
const originSchema = Type.Object({ id: Type.String(), inherited: Type.Record(Type.String(), Type.String()) });
const sessionHeader = Type.Object({ type: Type.Literal("session"), id: Type.String() });
const PAGE_BYTES = 32 * 1024;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const fileIdentity = (value: BigIntStats) =>
  [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].map(String).join(":");
const changed = () =>
  new Error("JSONL cursor is stale: file, branch metadata or read request changed; restart without cursor.");
const missingPath = (error: unknown) =>
  error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

async function originText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (!missingPath(error)) throw error;
    return undefined;
  }
}

async function ownership(path: string) {
  const warnings: string[] = [];
  const branch = path.replaceAll("\\", "/").match(/\.jsonl\.pix-tree\/([a-zA-Z0-9-]+)\.jsonl$/)?.[1];
  if (!branch)
    return {
      source: (_id: string) => ({ source: "main", inherited: false }),
      warnings,
      version: "main",
      originPath: undefined,
    };
  const originPath = `${path}.origin.json`;
  const raw = await originText(originPath);
  if (raw === undefined) {
    warnings.push("Branch origin metadata is unavailable. File location does not establish message ownership.");
    return {
      source: (_id: string) => ({ source: "unknown", inherited: null }),
      warnings,
      version: "missing",
      originPath,
    };
  }
  const origin: unknown = JSON.parse(raw);
  if (
    !Check(originSchema, origin) ||
    origin.id !== branch ||
    Object.entries(origin.inherited).some(([id, canonical]) => canonical !== id && !canonical.endsWith(`:${id}`))
  )
    throw new Error("Invalid branch origin metadata");
  return {
    source: (id: string) => {
      if (!Object.hasOwn(origin.inherited, id)) return { source: `branch:${branch}`, inherited: false };
      const canonical = origin.inherited[id]!;
      return { source: canonical === id ? "main" : `branch:${canonical.slice(0, -(id.length + 1))}`, inherited: true };
    },
    warnings,
    version: digest(raw),
    originPath,
  };
}

interface JsonlMessage {
  entry_id: string;
  parent_id: string | null;
  timestamp: string;
  line: number;
  role: string;
  source: string;
  inherited: boolean | null;
  text: string;
  textOffset: number;
  textComplete: boolean;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}

type JsonlLookup =
  | { status: "found" | "not_found"; entryId: string }
  | { status: "no_text" | "unsupported_format" | "filtered"; entryId: string; line: number; reason: string };

export interface SessionJsonlPage {
  path: string;
  records: JsonlMessage[];
  complete: boolean;
  nextCursor?: string;
  entryFound?: boolean;
  lookup?: JsonlLookup;
  warnings?: string[];
}

/** Read original text with record identities; cursors also resume a single oversized message. */
export async function readSessionJsonl(
  path: string,
  input: JsonlReadInput,
  signal?: AbortSignal,
): Promise<AgentToolResult<SessionJsonlPage>> {
  const cursor = input.cursor?.match(/^([a-f0-9]{64}):([1-9][0-9]*):([0-9]+)$/);
  if (input.cursor && !cursor) throw new Error("Invalid JSONL cursor; restart without cursor.");
  const startLine = Number(cursor?.[2] ?? 1),
    textOffset = Number(cursor?.[3] ?? 0);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(textOffset))
    throw new Error("Invalid JSONL cursor; restart without cursor.");
  const file = await open(path, "r").catch((error) => {
    if (input.cursor && missingPath(error)) throw changed();
    throw error;
  });
  try {
    const identity = fileIdentity(await file.stat({ bigint: true }));
    const owner = await ownership(path);
    const { source, warnings } = owner;
    const wanted = input.entryId;
    const version = digest(
      JSON.stringify([
        resolve(path),
        identity,
        owner.version,
        wanted ?? null,
        input.query?.toLowerCase() ?? null,
        Boolean(input.includeTools || wanted !== undefined),
        Boolean(input.includeInherited || wanted !== undefined),
      ]),
    );
    if (cursor && cursor[1] !== version) throw changed();
    const continuation = (line: number, offset: number) => `${version}:${line}:${offset}`;
    const records: JsonlMessage[] = [];
    const stream = file.createReadStream({ encoding: "utf8", signal, autoClose: false });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let line = 0,
      bytes = 0,
      nextCursor: string | undefined,
      header = false,
      unsupported = 0;
    let lookup: JsonlLookup | undefined = wanted === undefined ? undefined : { status: "not_found", entryId: wanted };
    let readIdentity: string;
    try {
      for await (const raw of lines) {
        line++;
        if (!raw.trim()) continue;
        signal?.throwIfAborted();
        let value: unknown;
        try {
          value = JSON.parse(raw);
        } catch {
          throw new Error(`Invalid session JSON at line ${line}`);
        }
        if (!header) {
          if (!Check(sessionHeader, value)) throw new Error("Expected a Pi session JSONL header");
          header = true;
          continue;
        }
        if (line < startLine) continue;
        if (wanted !== undefined && (!Check(entryIdentity, value) || value.id !== wanted)) continue;
        if (!Check(messageEntry, value)) {
          if (wanted !== undefined) {
            lookup = {
              status: "unsupported_format",
              entryId: wanted,
              line,
              reason: "The entry exists but is not a supported Pi/PiX message record.",
            };
            break;
          }
          if (Check(messageKind, value)) {
            unsupported++;
            if (unsupported <= 5)
              warnings.push(
                `Unsupported message ${Check(entryIdentity, value) ? JSON.stringify(value.id.slice(0, 80)) : "without entry_id"} at line ${line}; the record was not interpreted.`,
              );
          }
          continue;
        }
        const { message } = value;
        const exact = wanted !== undefined;
        const provenance = source(value.id);
        if (!exact && !input.includeInherited && provenance.inherited === true) continue;
        const tools = input.includeTools || exact;
        if (!["user", "assistant", ...(tools ? ["toolResult"] : [])].includes(message.role)) {
          if (wanted !== undefined) {
            lookup = {
              status: "filtered",
              entryId: wanted,
              line,
              reason: `The ${message.role} role is excluded from message evidence.`,
            };
            break;
          }
          continue;
        }
        const text =
          typeof message.content === "string"
            ? message.content
            : message.content
                .flatMap((part) => {
                  if (Check(textPart, part)) return [part.text];
                  if (tools && Check(toolCall, part))
                    return [
                      JSON.stringify({ type: part.type, id: part.id, name: part.name, arguments: part.arguments }),
                    ];
                  return [];
                })
                .join("\n");
        if (!text) {
          if (wanted !== undefined) {
            lookup = {
              status: "no_text",
              entryId: wanted,
              line,
              reason:
                "The message has no displayable text after filtering images, thinking and other non-text content.",
            };
            break;
          }
          continue;
        }
        if (input.query && !text.toLowerCase().includes(input.query.toLowerCase())) {
          if (wanted !== undefined) {
            lookup = { status: "filtered", entryId: wanted, line, reason: "The message text does not match query." };
            break;
          }
          continue;
        }
        if (wanted !== undefined) lookup = { status: "found", entryId: wanted };
        const offset = line === startLine ? textOffset : 0;
        if (offset > text.length) throw new Error("JSONL cursor is past the message text");
        const record: JsonlMessage = {
          entry_id: value.id,
          parent_id: value.parentId,
          timestamp: value.timestamp,
          line,
          role: message.role,
          ...provenance,
          text: text.slice(offset),
          textOffset: offset,
          textComplete: true,
          ...(message.role === "toolResult"
            ? { toolName: message.toolName, toolCallId: message.toolCallId, isError: message.isError }
            : {}),
        };
        if (records.length >= (input.limit ?? 20)) {
          nextCursor = continuation(line, offset);
          break;
        }
        let size = Buffer.byteLength(JSON.stringify(record));
        if (bytes + size > PAGE_BYTES) {
          if (records.length) {
            nextCursor = continuation(line, offset);
            break;
          }
          let low = 0,
            high = record.text.length;
          while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            const partial = { ...record, text: record.text.slice(0, mid), textComplete: false };
            if (Buffer.byteLength(JSON.stringify(partial)) <= PAGE_BYTES) low = mid;
            else high = mid - 1;
          }
          // Keep UTF-16 surrogate pairs together so reassembled chunks preserve the original text.
          if (low && /[\uD800-\uDBFF]/.test(record.text[low - 1]!)) low--;
          if (!low) throw new Error("JSONL record metadata exceeds the page budget");
          record.text = record.text.slice(0, low);
          record.textComplete = false;
          nextCursor = continuation(line, offset + low);
          size = Buffer.byteLength(JSON.stringify(record));
        }
        records.push(record);
        bytes += size;
        if (nextCursor || exact) break;
      }
      readIdentity = fileIdentity(await file.stat({ bigint: true }));
    } finally {
      lines.close();
      stream.destroy();
    }
    if (!header) throw new Error("Empty session JSONL");
    const named = await stat(path, { bigint: true }).catch((error) => {
      if (missingPath(error)) throw changed();
      throw error;
    });
    if (fileIdentity(named) !== identity || readIdentity !== identity) throw changed();
    if (owner.originPath) {
      const latest = await originText(owner.originPath);
      if ((latest === undefined ? "missing" : digest(latest)) !== owner.version) throw changed();
    }
    if (unsupported > 5)
      warnings.push(`${unsupported - 5} additional unsupported message records were not interpreted.`);
    const page = {
      path,
      records,
      complete: !nextCursor,
      ...(nextCursor ? { nextCursor } : {}),
      ...(lookup ? { lookup, entryFound: lookup.status !== "not_found" } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
    return { content: [{ type: "text", text: JSON.stringify(page, null, 2) }], details: page };
  } finally {
    await file.close();
  }
}
