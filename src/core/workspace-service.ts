import { closeSync, fstatSync, openSync, readSync, realpathSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DirectoryListing, FileDocument, FileNode } from "../shared/types.js";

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
  resolvePath(p: string) {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    return resolve(root, p);
  }
  tree(p = "") {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const directory = this.resolvePath(p);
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
          return statSync(entry).isDirectory() ? [{ name, path: entry.split(sep).join("/"), kind: "directory" }] : [];
        } catch {
          return [];
        }
      });
    return { path: target.split(sep).join("/"), entries };
  }
  readProjectFile(p: string, directory = this.root): FileDocument {
    if (!directory) throw new Error("Open a project first");
    const root = realpathSync(directory);
    const target = this.projectFileTarget(root, p);
    return this.readDocument(target, basename(resolve(root, p)));
  }
  projectFiles(paths: string[], directory = this.root): string[] {
    if (!directory) throw new Error("Open a project first");
    const root = realpathSync(directory);
    return paths.filter((path) => {
      try {
        this.projectFileTarget(root, path);
        return true;
      } catch {
        return false;
      }
    });
  }
  private projectFileTarget(root: string, p: string): string {
    const selected = resolve(root, p);
    const target = realpathSync(selected);
    const local = relative(root, target);
    if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`))
      throw new Error("File is outside this project");
    if (!statSync(target).isFile()) throw new Error("Expected a file");
    return target;
  }
  read(p: string): FileDocument {
    const selected = this.resolvePath(p);
    return this.readDocument(realpathSync(selected), basename(selected));
  }
  private readDocument(a: string, name: string): FileDocument {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const ext = extname(name).toLowerCase(),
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
        name,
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
      name,
      content: s.toString("utf8"),
      language: language[ext] ?? "text",
      readonly: truncated,
      truncated,
    };
  }
  write(p: string, c: string) {
    const a = this.resolvePath(p);
    writeFileSync(a, c, "utf8");
    return this.read(p);
  }
}
