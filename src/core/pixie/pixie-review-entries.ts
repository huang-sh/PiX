import type { FileHandle } from "node:fs/promises";

const MAX_RECORD_BYTES = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function parse(line: string): { entry: Record<string, unknown> | undefined; unsafe: boolean } {
  if (line.length > MAX_RECORD_BYTES) {
    // Only skip a large result when the SDK envelope identifies it before the payload.
    const result = /^\{"type":"message",[^{}]*"message":\{"role":"(?:toolResult|assistant)"/.test(line);
    return { entry: undefined, unsafe: !result };
  }
  try {
    const entry = JSON.parse(utf8.decode(Buffer.from(line, "latin1")));
    if (entry && typeof entry === "object" && !Array.isArray(entry)) return { entry, unsafe: false };
  } catch {
    // A damaged message could contain a privacy request. Plain non-JSON debris can be skipped.
    return { entry: undefined, unsafe: !/^[\w \t\r-]*$/.test(line) };
  }
  return { entry: undefined, unsafe: false };
}

// Latin-1 keeps byte offsets intact even when a UTF-8 character straddles reads.
// Drop base64 runs incrementally, leaving the opening quote to match the next chunk.
export async function* entries(file: FileHandle, start: number, size: number) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let line = "";
  for (let at = start; at < size;) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - at), at);
    if (!bytesRead) throw new Error("Transcript changed during memory review");
    const chunk = buffer.subarray(0, bytesRead);
    for (let i = 0; i < bytesRead;) {
      const newline = chunk.indexOf(10, i);
      const end = newline < 0 ? bytesRead : newline;
      if (line.length <= MAX_RECORD_BYTES) {
        line += chunk.toString("latin1", i, end);
        line = line.replace(/("data"\s*:\s*")[A-Za-z0-9+/=]+(?="|$)/g, "$1");
      }
      if (newline < 0) break;
      i = newline + 1;
      yield { ...parse(line), end: at + i };
      line = "";
    }
    at += bytesRead;
  }
}
