import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type {
  DirectoryListing,
  FileDocument,
  FileNode,
} from "../shared/types.js";

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
export const MAX_BINARY_PREVIEW_BYTES = 20 * 1024 * 1024;
function readBounded(path: string, max: number): { bytes: Buffer; truncated: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, max);
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, bytes, offset, length - offset, offset);
      if (!read) break;
      offset += read;
    }
    return { bytes, truncated: size > max };
  } finally {
    closeSync(fd);
  }
}
export class WorkspaceService {
  root: string | null;
  constructor(p: string | null) {
    this.root = p ? resolve(p) : null;
  }
  setRoot(p: string | null) {
    this.root = p ? resolve(p) : null;
  }
  safe(p: string) {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const target = resolve(root, p),
      r = relative(root, target);
    if (r === ".." || r.startsWith(`..${sep}`))
      throw new Error("Path escapes project");
    const realRoot = realpathSync(root),
      resolved = realpathSync(existsSync(target) ? target : dirname(target)),
      real = relative(realRoot, resolved);
    if (real === ".." || real.startsWith(`..${sep}`))
      throw new Error("Path escapes project through a symbolic link");
    return target;
  }
  tree(p = "") {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const directory = this.safe(p);
    if (!statSync(directory).isDirectory()) throw new Error("Directory not found");
    return readdirSync(directory)
      .sort()
      .flatMap((name): FileNode[] => {
        const entry = join(directory, name);
        let stat;
        try {
          stat = statSync(entry);
        } catch {
          return [];
        }
        const path = relative(root, entry).split(sep).join("/");
        return stat.isDirectory()
          ? [{ name, path, kind: "directory", modified: stat.mtime.toISOString() }]
          : [{ name, path, kind: "file", size: stat.size, modified: stat.mtime.toISOString() }];
      });
  }
  directories(path: string): DirectoryListing {
    const target = realpathSync(resolve(path));
    if (!statSync(target).isDirectory()) throw new Error("Directory not found");
    const entries = readdirSync(target)
      .sort((a, b) => a.localeCompare(b))
      .flatMap((name): FileNode[] => {
        const entry = join(target, name);
        try {
          return statSync(entry).isDirectory()
            ? [{ name, path: entry.split(sep).join("/"), kind: "directory" }]
            : [];
        } catch {
          return [];
        }
      });
    return { path: target.split(sep).join("/"), entries };
  }
  read(p: string): FileDocument {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const a = this.safe(p),
      ext = extname(a).toLowerCase(),
      binaries: Record<string, { mime: string; language: string }> = {
        ".avif": { mime: "image/avif", language: "image" },
        ".bmp": { mime: "image/bmp", language: "image" },
        ".gif": { mime: "image/gif", language: "image" },
        ".ico": { mime: "image/x-icon", language: "image" },
        ".jpeg": { mime: "image/jpeg", language: "image" },
        ".jpg": { mime: "image/jpeg", language: "image" },
        ".pdf": { mime: "application/pdf", language: "pdf" },
        ".png": { mime: "image/png", language: "image" },
        ".svg": { mime: "image/svg+xml", language: "image" },
        ".webp": { mime: "image/webp", language: "image" },
      };
    const binary = binaries[ext];
    if (binary) {
      const { bytes, truncated } = readBounded(a, MAX_BINARY_PREVIEW_BYTES);
      return {
        path: relative(root, a).split(sep).join("/"),
        name: basename(a),
        content: "",
        dataUrl: truncated ? undefined : `data:${binary.mime};base64,${bytes.toString("base64")}`,
        language: binary.language,
        readonly: true,
        truncated,
      };
    }
    const { bytes: s, truncated } = readBounded(a, MAX_PREVIEW_BYTES);
    if (s.includes(0)) throw new Error("Binary file");
    const language: Record<string, string> = {
      ".ts": "typescript",
      ".js": "javascript",
      ".json": "json",
      ".css": "css",
      ".html": "html",
      ".md": "markdown",
      ".py": "python",
      ".rs": "rust",
      ".go": "go",
      ".yml": "yaml",
      ".yaml": "yaml",
    };
    return {
      path: relative(root, a).split(sep).join("/"),
      name: basename(a),
      content: s.toString("utf8"),
      language: language[ext] ?? "text",
      readonly: truncated,
      truncated,
    };
  }
  write(p: string, c: string) {
    const a = this.safe(p);
    writeFileSync(a, c, "utf8");
    return this.read(p);
  }
}
