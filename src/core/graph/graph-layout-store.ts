import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PersistedNodePosition, PersistedViewport, SessionGraphLayout } from "../../shared/types.js";
import { durableWrite } from "../durable-write.js";
import { readJson } from "../json-file.js";
import { pixHome } from "../paths.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const isTransientNodeId = (id: string) => id.startsWith("draft:") || id.startsWith("pending:");
const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);

function normalizeViewport(raw: unknown): PersistedViewport | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const vp = raw as Record<string, unknown>;
  if (
    typeof vp.x !== "number" ||
    !Number.isFinite(vp.x) ||
    typeof vp.y !== "number" ||
    !Number.isFinite(vp.y) ||
    typeof vp.zoom !== "number" ||
    !Number.isFinite(vp.zoom) ||
    vp.zoom <= 0
  )
    return undefined;
  return { x: vp.x, y: vp.y, zoom: vp.zoom };
}

function normalizeStoredLayout(raw: Record<string, unknown>): SessionGraphLayout | null {
  if (raw.version !== 1) return null;
  const out: SessionGraphLayout = { version: 1 };
  if (typeof raw.projectId === "string" && raw.projectId) out.projectId = raw.projectId;
  if (typeof raw.sessionPath === "string" && raw.sessionPath) out.sessionPath = raw.sessionPath;
  if (typeof raw.sessionId === "string" && raw.sessionId) out.sessionId = raw.sessionId;

  if (raw.nodes && typeof raw.nodes === "object" && !Array.isArray(raw.nodes)) {
    const nodes: Record<string, PersistedNodePosition> = {};
    for (const [id, entry] of Object.entries(raw.nodes as Record<string, unknown>)) {
      if (!id.trim() || FORBIDDEN_KEYS.has(id) || isTransientNodeId(id)) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const pos = entry as Record<string, unknown>;
      if (typeof pos.x !== "number" || !Number.isFinite(pos.x) || typeof pos.y !== "number" || !Number.isFinite(pos.y))
        continue;
      nodes[id] = pos.branch === true ? { x: pos.x, y: pos.y, branch: true } : { x: pos.x, y: pos.y };
    }
    if (Object.keys(nodes).length) out.nodes = nodes;
  }

  if (raw.viewports && typeof raw.viewports === "object" && !Array.isArray(raw.viewports)) {
    const rawViewports = raw.viewports as Record<string, unknown>;
    const canvas = normalizeViewport(rawViewports.canvas);
    const pixie = normalizeViewport(rawViewports.pixie);
    if (canvas || pixie) {
      out.viewports = {
        ...(canvas ? { canvas } : {}),
        ...(pixie ? { pixie } : {}),
      };
    }
  }

  if (typeof raw.focusedNode === "string" && raw.focusedNode.trim() && !isTransientNodeId(raw.focusedNode))
    out.focusedNode = raw.focusedNode;

  if (Array.isArray(raw.hiddenNodes)) {
    const seen = new Set<string>();
    const hiddenNodes: string[] = [];
    for (const item of raw.hiddenNodes) {
      if (typeof item !== "string" || !item.trim() || isTransientNodeId(item) || seen.has(item)) continue;
      seen.add(item);
      hiddenNodes.push(item);
    }
    if (hiddenNodes.length) out.hiddenNodes = hiddenNodes;
  }

  if (!out.nodes && !out.viewports && !out.focusedNode && !out.hiddenNodes) return null;
  return out;
}

/**
 * Per-session canvas layout store under ~/.pix/graph-layouts/<projectHash>/<sessionHash>.json.
 * Local and remote sessions alike store their UI layout locally on the desktop machine,
 * keeping Pi Session JSONL files untouched and avoiding multi-window contention on gui.settings.json.
 */
export class GraphLayoutStore {
  readonly dir: string;
  constructor(home = pixHome()) {
    this.dir = join(home, ".pix", "graph-layouts");
  }
  projectDir(projectId: string): string {
    return join(this.dir, digest(projectId));
  }
  filePath(projectId: string, sessionPath: string): string {
    return join(this.projectDir(projectId), `${digest(sessionPath)}.json`);
  }
  get(projectId: string, sessionPath: string): SessionGraphLayout | null {
    if (!projectId || !sessionPath) return null;
    const raw = readJson<Record<string, unknown>>(this.filePath(projectId, sessionPath));
    return normalizeStoredLayout(raw);
  }
  save(projectId: string, sessionPath: string, layout: SessionGraphLayout): void {
    if (!projectId || !sessionPath) return;
    // Preserve existing hiddenNodes on disk when the caller omits the field
    // (Item #3 saves never clobber Item #5 state); an explicit empty array clears it.
    const existingHidden = layout.hiddenNodes === undefined ? this.get(projectId, sessionPath)?.hiddenNodes : undefined;
    const candidate: Record<string, unknown> = {
      ...layout,
      projectId,
      sessionPath,
      ...(existingHidden?.length ? { hiddenNodes: existingHidden } : {}),
    };
    const normalized = normalizeStoredLayout(candidate);
    if (!normalized) {
      this.delete(projectId, sessionPath);
      return;
    }
    const file = this.filePath(projectId, sessionPath);
    mkdirSync(dirname(file), { recursive: true });
    durableWrite(file, `${JSON.stringify(normalized, null, 2)}\n`);
  }
  delete(projectId: string, sessionPath: string): void {
    if (!projectId || !sessionPath) return;
    const file = this.filePath(projectId, sessionPath);
    rmSync(file, { force: true });
    const dir = this.projectDir(projectId);
    if (existsSync(dir)) {
      try {
        if (readdirSync(dir).length === 0) rmdirSync(dir);
      } catch {
        /* directory may have been removed or populated concurrently */
      }
    }
  }
  deleteProject(projectId: string): void {
    if (!projectId) return;
    rmSync(this.projectDir(projectId), { recursive: true, force: true });
  }
}
