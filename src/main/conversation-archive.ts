import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { type SessionData } from "./graph-files.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextEditEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { projectSession } from "../shared/session.js";
import type { GraphNode, RawSessionEntry } from "../shared/types.js";

// Bump when input selection or summary instructions change. Model selection does not invalidate summaries.
export const ARCHIVE_PROMPT_VERSION = 10;
const SESSION_SUMMARY_PROMPT_VERSION = 1;

export interface ArchiveSummarizer {
  model: string;
  summarize(messages: AgentMessage[], boundaryId: string, scope?: "interval" | "session"): Promise<string>;
}

export interface ArchiveMessage { id: string; message: AgentMessage }

interface SummaryNode {
  nodeId: string;
  parentId: string | null;
  title: string;
  summary: string;
  model: string | null;
  status: "ready" | "pending";
  children: SummaryNode[];
}

// Routing cards are excerpts of native summaries, never new cross-branch claims.
// Keep the complete model output in node documents and summaryTree metadata.
function summaryCard(summary: string, title: string, pending = false): string {
  if (pending) return `Topic: ${md(title)}\nSummary pending: this interval contains a running turn.`;
  const sections = new Map<string, string[]>();
  let section = "", fenced = false;
  for (const line of summary.split("\n")) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) { section = heading[1]!.toLowerCase(); continue; }
    if (/^\s*</.test(line)) { section = "files"; continue; }
    const text = line.replace(/^\s*(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+\.\s+)/, "").trim();
    if (text) {
      const lines = sections.get(section) ?? [];
      lines.push(text); sections.set(section, lines);
    }
  }
  const excerpt = (keys: string[], last = false) => {
    const lines = keys.flatMap(key => sections.get(key) ?? []);
    const text = (last ? lines.slice(-2) : lines.slice(0, 2)).join(" ");
    const chars = [...text];
    return md(chars.length > 240 ? chars.slice(0, 240).join("") + "…" : text);
  };
  const goal = excerpt(["goal", "目标"]) || md(title);
  const current = excerpt(["done", "已完成"], true)
    || excerpt(["progress", "result", "进展", "结果"]) || excerpt([""]);
  const ongoing = excerpt(["in progress", "进行中"]);
  const blocked = excerpt(["blocked", "阻塞"]);
  const constraints = excerpt(["constraints & preferences", "constraints", "约束与偏好", "约束"]);
  const decisions = excerpt(["key decisions", "decision", "decisions", "关键决策"]);
  const next = excerpt(["next steps", "next", "下一步"]);
  return [`Topic: ${goal}`, current && `Progress: ${current}`,
    ongoing && `In progress: ${ongoing}`,
    constraints && `Constraints: ${constraints}`,
    blocked && `Blockers: ${blocked}`, decisions && `Decisions: ${decisions}`,
    next && `Recorded next steps: ${next}`].filter(Boolean).join("\n");
}

/** Keep each model summary inside its own branch; never merge sibling decisions. */
function renderSummaryTree(nodes: SummaryNode[], paths: Map<string, string>, depth = 0): string {
  const indent = "  ".repeat(depth);
  return nodes.map(node => {
    const heading = `${indent}- **[${md(node.title)}](./${href(paths.get(node.nodeId)!.replace(/\\/g, "/"))}/index.md)**`;
    const text = summaryCard(node.summary, node.title, node.status === "pending");
    const body = text.split("\n").map(line => `${indent}  > ${line}`).join("\n");
    const descendants = renderSummaryTree(node.children, paths, depth + 1);
    return `${heading}\n\n${body}${descendants ? `\n\n${descendants}` : ""}`;
  }).join("\n\n");
}

function sessionCard(meta: any): string {
  const missing = Array.isArray(meta.unsummarizedNodes) ? meta.unsummarizedNodes.length : undefined;
  return [typeof meta.overview?.text === "string" && meta.overview.text.trim() ? meta.overview.text : "Summary unavailable.",
    missing === undefined ? "Coverage unknown." : `Coverage: ${missing} turns not summarized.`,
    typeof meta.sessionPath === "string" ? `Source session: ${md(meta.sessionPath)}` : "",
  ].filter(Boolean).join("\n");
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Fixed, filesystem-safe identities: titles and arbitrary imported IDs never become paths.
const segment = (id: string) => hash(id).slice(0, 20);
const md = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}\[\]<>#]/g, "\\$&");
/** User-readable, collision-safe archive directory names derived from real identities. */
const nameSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Truncate on grapheme boundaries so emoji and combining marks never split. */
const truncateName = (value: string) => {
  let units = 0, bytes = 0, out = "";
  for (const { segment } of nameSegmenter.segment(value)) {
    const segUnits = [...segment].length, segBytes = Buffer.byteLength(segment);
    if (units + segUnits > 40 || bytes + segBytes > 96) break;
    out += segment; units += segUnits; bytes += segBytes;
  }
  return out;
};
const archiveName = (name: string, fallback: string) => {
  const text = truncateName(name.normalize("NFKC")
    // Control characters and Windows-illegal characters never reach the path.
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[ .]+/, "").replace(/[ .]+$/, "")).trim();
  return text || fallback;
};
/**
 * Pi encodes a cwd into one dashed directory name (getDefaultSessionDirPath);
 * summaries mirror that layout so the two trees sit side by side and stay greppable.
 */
export const archiveProjectDirectory = (projectPath: string) =>
  `--${projectPath.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
/** Real identifiers, sanitized for the filesystem — never a hash. */
export const archiveNodeIdDirectory = (nodeId: string) =>
  nodeId.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "-").replace(/^[. -]+/, "").replace(/[. -]+$/, "") || segment(nodeId);
export const archiveSessionIdDirectory = (sessionId: string) => archiveNodeIdDirectory(sessionId) || segment(sessionId);
/** Directory name for a session inside its project; hash-free like the project layer. */
const archiveSessionDirectory = (sessionTitle: string) => archiveName(sessionTitle, "session");
/** Freshest capture wins; directory name order breaks ties deterministically. */
const captureTime = (meta: unknown) => Date.parse(String((meta as { capturedAt?: unknown } | null)?.capturedAt ?? "")) || 0;
// Atomic writes append a UUID and .tmp; reserve those bytes before model calls.
const platformPathLimit = () => (process.platform === "win32" ? 240 : process.platform === "darwin" ? 1000 : 4000)
  - ".00000000-0000-0000-0000-000000000000.tmp".length;
/** Bytes of the longest node chain plus its trailing index.md, using real node names. */
const deepestNodePathBytes = (intervals: ReturnType<typeof archiveIntervals>, nodeName: (id: string) => string) => {
  const depth = new Map<string, number>();
  let max = 0;
  for (const { node, parentId } of intervals) {
    const value = (parentId ? (depth.get(parentId) ?? 0) + 1 : 0) + Buffer.byteLength(nodeName(node.id));
    depth.set(node.id, value);
    max = Math.max(max, value);
  }
  return max + "/index.md".length;
};
/**
 * Real identifiers shrink before the tree gives up: the session title first,
 * then its session id, and only a physically unfittable path falls back to hashes.
 */
export const fitArchiveNames = (root: string, projectPath: string, sessionTitle: string, sessionId: string,
  intervals: ReturnType<typeof archiveIntervals>) => {
  const limit = platformPathLimit();
  const chain = deepestNodePathBytes(intervals, archiveNodeIdDirectory);
  const stageName = `.pending-${segment(sessionId)}`;
  const fits = (project: string, session: string) =>
    Buffer.byteLength(project) <= 255 && Buffer.byteLength(session) <= 255 &&
    Math.max(Buffer.byteLength(join(root, project, stageName)), Buffer.byteLength(join(root, project, session))) + 1 + chain <= limit;
  const project = archiveProjectDirectory(projectPath), session = archiveSessionDirectory(sessionTitle);
  const idSession = archiveSessionIdDirectory(sessionId);
  if (fits(project, session)) return { projectDirName: project, sessionDirName: session };
  if (fits(project, idSession)) return { projectDirName: project, sessionDirName: idSession };
  const shortProject = segment(projectPath), shortSession = segment(sessionId);
  if (fits(shortProject, session)) return { projectDirName: shortProject, sessionDirName: session };
  if (fits(shortProject, idSession)) return { projectDirName: shortProject, sessionDirName: idSession };
  if (fits(shortProject, shortSession)) return { projectDirName: shortProject, sessionDirName: shortSession };
  throw new Error("Conversation tree exceeds the archive path length limit");
};
/** Percent-encode each path segment so readable names stay valid markdown links. */
const href = (path: string) => path.split("/").map(part => encodeURIComponent(part)
  .replace(/[()]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)).join("/");
async function exists(path: string) { try { await access(path); return true; } catch { return false; } }
async function atomicWrite(path: string, text: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    // Derived summaries are rebuildable; fsync on each file would contend with agent persistence.
    await writeFile(temporary, text, { flag: "wx" });
    // Windows indexers can briefly hold the destination; retry without blocking IPC.
    const retries = [10, 20, 50, 100, 200, 400];
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, path); break; }
      catch (error) {
        if (attempt === retries.length || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await delay(retries[attempt]);
      }
    }
  } finally { await rm(temporary, { force: true }); }
}
const json = (path: string, value: unknown) => atomicWrite(path, JSON.stringify(value, null, 2) + "\n");
const readJson = async (path: string): Promise<any> => {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return undefined; }
};
/** Rebuild navigation from installed session directories, under the publish lock. */
async function writeProjectIndex(projectDir: string, projectPath: string) {
  await json(join(projectDir, "meta.json"), { schemaVersion: 1, projectPath, title: basename(projectPath) });
  const rows = new Map<string, { name: string; meta: unknown }>();
  for (const entry of await readdir(projectDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const meta = await readJson(join(projectDir, entry.name, "meta.json"));
    if (!meta?.sessionId) continue;
    // One row per session: the freshest capture wins, name order breaks ties.
    const current = rows.get(String(meta.sessionId));
    if (!current || captureTime(meta) > captureTime(current.meta)
      || (captureTime(meta) === captureTime(current.meta) && entry.name < current.name))
      rows.set(String(meta.sessionId), { name: entry.name, meta });
  }
  const sessions = [...rows.values()].sort((a, b) => captureTime(b.meta) - captureTime(a.meta) || a.name.localeCompare(b.name)).map(({ name, meta }) => {
    const raw = meta as { title?: unknown };
    // A foreign or legacy meta may lack a usable title; its directory name is
    // always a safe label and never part of the link path, which stays encoded.
    const title = typeof raw.title === "string" && raw.title.trim() ? raw.title : name;
    return `- [${md(title)}](./${href(name)}/index.md)\n\n${sessionCard(meta).split("\n").map(line => `  > ${line}`).join("\n")}`;
  });
  await atomicWrite(join(projectDir, "index.md"), `# ${md(basename(projectPath))}\n\n${sessions.length} archived sessions.\n\n${sessions.join("\n\n")}\n`);
}
const lockfile = createRequire(import.meta.url)("proper-lockfile") as {
  lock(path: string, options: { realpath: false; lockfilePath: string; stale: number; update: number }): Promise<() => Promise<void>>;
};
async function acquireArchiveLock(path: string, signal?: AbortSignal) {
  for (;;) {
    signal?.throwIfAborted();
    try { return await lockfile.lock(path, { realpath: false, lockfilePath: path, stale: 10000, update: 2000 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
      await delay(25, undefined, { signal });
    }
  }
}
// Different session generations may overlap model requests, but project-index commits serialize.
const commits = new Map<string, Promise<unknown>>();
async function commit<T>(key: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = commits.get(key) ?? Promise.resolve();
  const work = previous.catch(() => {}).then(async () => {
    const release = await acquireArchiveLock(join(key, ".publish.lock"), signal);
    try { return await task(); } finally { await release(); }
  });
  commits.set(key, work);
  try { return await work; } finally { if (commits.get(key) === work) commits.delete(key); }
}
const activeSessions = new Set<string>();
const nodeMetadata = (node: GraphNode) => ({ id: node.id, parentId: node.parentId, title: node.label || node.title,
  timestamp: node.timestamp, userEntryId: node.userEntryId, leafEntryId: node.leafEntryId, sourceEntryIds: node.rawEntryIds });

/** Selection is archive-owned; all text preparation and summarization are Pi-owned. */
export async function summarizeArchiveInput(messages: ArchiveMessage[], agent: ArchiveSummarizer,
  boundaryId: string, signal?: AbortSignal, scope: "interval" | "session" = "interval"): Promise<string> {
  signal?.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  let summary: string;
  try {
    summary = await Promise.race([agent.summarize(messages.map(entry => entry.message), boundaryId, scope), aborted]);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
  signal?.throwIfAborted();
  if (!summary.trim()) throw new Error("Summary model returned an empty summary");
  return summary.trim();
}

/** Select raw interval entries and their branch-local edits without applying Pi's token cut point. */
async function transcript(byId: Map<string, RawSessionEntry>, ids: string[], leaf: string) {
  const path: RawSessionEntry[] = [];
  const seen = new Set<string>();
  for (let id: string | null = leaf; id;) {
    if (seen.has(id)) throw new Error("Cyclic conversation ancestry");
    seen.add(id);
    const entry = byId.get(id);
    if (!entry) throw new Error("Missing conversation ancestor");
    path.push(entry); id = entry.parentId;
  }
  const edits = new Map<string, ContextEditEntry>();
  for (const entry of path.reverse()) if (entry.type === "context_edit" && typeof entry.targetId === "string")
    edits.set(entry.targetId, entry as unknown as ContextEditEntry);
  // Pi's per-entry projector is not re-exported from the package entry. Using it
  // preserves native edit/message semantics without reapplying compact's range selection.
  const moduleUrl = new URL("./core/session-manager.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { projectContextEntry } = await import(moduleUrl.href) as {
    projectContextEntry(entry: SessionEntry, edit?: ContextEditEntry): AgentMessage[];
  };
  return ids.filter(id => seen.has(id)).flatMap(id => {
    const entry = byId.get(id)!;
    // Raw history is selected by interval; existing compaction checkpoints do not replace it.
    if (entry.type === "compaction") return [];
    return projectContextEntry(entry as unknown as SessionEntry, edits.get(id))
      .filter(message => message.role !== "system").map(message => ({ id, message }));
  });
}

/** Roots, actual forks and each fork's immediate children define summary boundaries. */
export function archiveIntervals(nodes: GraphNode[]) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const childCounts = new Map<string, number>();
  for (const node of nodes) if (node.parentId) {
    if (!byId.has(node.parentId)) throw new Error("Missing archive parent node");
    childCounts.set(node.parentId, (childCounts.get(node.parentId) ?? 0) + 1);
  }
  const keyIds = new Set(nodes.filter(node => !node.parentId || (childCounts.get(node.id) ?? 0) > 1
    || (childCounts.get(node.parentId) ?? 0) > 1).map(node => node.id));
  return [...nodes].sort((a, b) => a.depth - b.depth).filter(node => keyIds.has(node.id)).map(node => {
    const interval = [node];
    let parentId = node.parentId;
    const seen = new Set([node.id]);
    while (parentId && !keyIds.has(parentId)) {
      if (seen.has(parentId)) throw new Error("Cyclic archive ancestry");
      seen.add(parentId);
      const parent = byId.get(parentId)!;
      interval.unshift(parent);
      parentId = parent.parentId;
    }
    return { node, parentId, interval };
  });
}

export async function archiveConversationTree(options: {
  root: string; projectPath: string; sessionPath: string; data: SessionData; agent: ArchiveSummarizer | (() => Promise<ArchiveSummarizer>); signal?: AbortSignal;
  pendingNodeIds?: ReadonlySet<string>;
}) {
  const { root, projectPath, sessionPath, data } = options;
  let agent = typeof options.agent === "function" ? undefined : options.agent;
  const sessionId = String(data.header.id);
  const projection = projectSession(data.entries, data.entries.at(-1)?.id ?? null);
  // The readable directory names below derive from the same title that meta.json records.
  const sessionTitle = String([...data.entries].reverse()
    .find(entry => entry.type === "session_info" && typeof entry.name === "string")?.name
    || projection.nodes[0]?.label || projection.nodes[0]?.title || basename(sessionPath, ".jsonl"));
  const entriesById = new Map(data.entries.map(entry => [entry.id, entry]));
  const intervals = archiveIntervals(projection.nodes);
  const { projectDirName, sessionDirName } = fitArchiveNames(root, projectPath, sessionTitle, sessionId, intervals);
  const projectDir = join(root, projectDirName);
  const sessionLock = join(projectDir, `.session-${segment(sessionId)}.lock`);
  if (activeSessions.has(sessionLock)) throw new Error("A conversation archive is already being generated for this session");
  activeSessions.add(sessionLock);
  // Same-titled sessions use their real ID unless it exceeds the path budget.
  // The early resolve is advisory; the publish commit re-resolves under its lock.
  const occupiedByAnother = async (dir: string) => {
    if (!await exists(dir)) return false;
    const meta = await readJson(join(dir, "meta.json"));
    // Anything not clearly this session — including foreign folders without a
    // session meta — stays untouched; same-titled sessions resolve beside it.
    return meta?.sessionId !== sessionId;
  };
  const resolveSessionDir = async (chainBytes = deepestNodePathBytes(intervals, archiveNodeIdDirectory)) => {
    const fits = (name: string) => Buffer.byteLength(name) <= 255
      && Buffer.byteLength(join(projectDir, name)) + 1 + chainBytes <= platformPathLimit();
    const base = join(projectDir, sessionDirName);
    if (fits(sessionDirName) && !await occupiedByAnother(base)) return base;
    const suffix = archiveSessionIdDirectory(sessionId);
    for (let n = 1; ; n++) {
      const counter = n === 1 ? "" : `--${n}`;
      const name = [`${sessionDirName}--${suffix}${counter}`, `${sessionDirName}--${segment(sessionId)}${counter}`,
        `${segment(sessionId)}${counter}`].find(fits);
      if (!name) throw new Error("Conversation tree exceeds the archive path length limit");
      const candidate = join(projectDir, name);
      if (!await occupiedByAnother(candidate)) return candidate;
      if (n >= 16) throw new Error("Too many colliding session names in this project");
    }
  };
  // Stable per-session names let a restarted process recover interrupted publication.
  const stage = join(projectDir, `.pending-${segment(sessionId)}`);
  const backup = join(projectDir, `.previous-${segment(sessionId)}`);
  let installed = false;
  let releaseSession: (() => Promise<void>) | undefined;
  let sessionDir!: string;
  let cacheDir!: string;
  try {
    options.signal?.throwIfAborted();
    // Resolved inside the try so any failure still releases the activeSessions guard.
    sessionDir = await resolveSessionDir();
    cacheDir = sessionDir;
    await mkdir(projectDir, { recursive: true });
    releaseSession = await acquireArchiveLock(sessionLock, options.signal);
    options.signal?.throwIfAborted();
    // Read-only pre-scan: brand-new sessions never touch the publish lock, so
    // model requests of different sessions stay parallel while another job publishes.
    let needsMove = await exists(backup);
    if (!needsMove && !await exists(sessionDir)) {
      for (const entry of await readdir(projectDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const meta = await readJson(join(projectDir, entry.name, "meta.json"));
        if (meta?.sessionId === sessionId) { needsMove = true; break; }
      }
    }
    if (needsMove) await commit(projectDir, async () => {
      // Recover backups and select the cache under the project publish lock.
      options.signal?.throwIfAborted();
      sessionDir = await resolveSessionDir();
      cacheDir = sessionDir;
      if (await exists(backup)) {
        const restored = !await exists(sessionDir);
        if (restored) await rename(backup, sessionDir);
        try {
          // A crash can leave the installed directory and old project index
          // disagreeing. Repair navigation before any model request can fail.
          await writeProjectIndex(projectDir, projectPath);
        } catch (error) {
          if (restored) await rename(sessionDir, backup);
          throw error;
        }
        if (!restored) await rm(backup, { recursive: true, force: true });
      }
      if (await exists(sessionDir)) return;
      // Find renamed or legacy archives by identity. Adoption and duplicate
      // quarantine are deferred until publication so failures preserve old links.
      const matches: Array<{ name: string; meta: unknown }> = [];
      for (const entry of await readdir(projectDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const meta = await readJson(join(projectDir, entry.name, "meta.json"));
        if (meta?.sessionId === sessionId) matches.push({ name: entry.name, meta });
      }
      if (!matches.length) return;
      matches.sort((a, b) => captureTime(b.meta) - captureTime(a.meta) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      // Reuse in place until publication succeeds: a failed refresh must not
      // invalidate the old index's links merely because its title changed.
      cacheDir = join(projectDir, matches[0]!.name);
    }, options.signal);
    await rm(stage, { recursive: true, force: true });
    const pendingKeys = new Set(intervals.filter(({ interval }) => interval.some(node => options.pendingNodeIds?.has(node.id)))
      .map(({ node }) => node.id));
    const coveredNodeIds = new Set(intervals.filter(({ node }) => !pendingKeys.has(node.id))
      .flatMap(({ interval }) => interval.map(node => node.id)));
    const unsummarizedNodes = projection.nodes.filter(node => !coveredNodeIds.has(node.id)).map(nodeMetadata);
    const paths = new Map<string, string>();
    // Prefer semantic names with stable identities. Deep trees retain short IDs
    // when descriptive names would exceed the existing platform path budget.
    const nodeNames = new Map(intervals.map(({ node }) => [node.id,
      `${archiveName(node.label || node.title, "turn")}--${archiveNodeIdDirectory(node.id)}`]));
    const semanticChain = deepestNodePathBytes(intervals, id => nodeNames.get(id)!);
    if ([...nodeNames.values()].some(name => Buffer.byteLength(name) > 255)
      || Math.max(Buffer.byteLength(stage), Buffer.byteLength(sessionDir)) + 1 + semanticChain > platformPathLimit())
      for (const { node } of intervals) nodeNames.set(node.id, archiveNodeIdDirectory(node.id));
    const children = new Map<string | null, GraphNode[]>();
    const assignedPaths = new Set<string>();
    const pathKey = (path: string) => path.normalize("NFC").toLowerCase();
    for (const { node, parentId } of intervals) {
      if (parentId && !paths.has(parentId)) throw new Error("Missing archive parent node");
      const parent = parentId ? paths.get(parentId)! : "", name = nodeNames.get(node.id)!;
      let path = join(parent, name);
      // Imported IDs can sanitize to the same name; also keep archives safe on
      // filesystems that ignore case or Unicode normalization differences.
      for (let n = 2; assignedPaths.has(pathKey(path)); n++) path = join(parent, `${name}--${n}`);
      assignedPaths.add(pathKey(path));
      const pathLimit = platformPathLimit();
      if (Buffer.byteLength(basename(path)) > 255
        || Math.max(Buffer.byteLength(join(stage, path, "index.md")), Buffer.byteLength(join(sessionDir, path, "index.md"))) > pathLimit)
        throw new Error("Conversation tree exceeds the archive path length limit");
      paths.set(node.id, path);
      const siblings = children.get(parentId) ?? [];
      siblings.push(node); children.set(parentId, siblings);
    }
    const owners = new Map<string, string>();
    const uncoveredByKey = new Map<string, ReturnType<typeof nodeMetadata>[]>();
    for (const node of [...projection.nodes].sort((a, b) => a.depth - b.depth)) {
      const owner = paths.has(node.id) ? node.id : owners.get(node.parentId!)!;
      owners.set(node.id, owner);
      if (!coveredNodeIds.has(node.id)) {
        const uncovered = uncoveredByKey.get(owner) ?? [];
        uncovered.push(nodeMetadata(node)); uncoveredByKey.set(owner, uncovered);
      }
    }
    // Key nodes can move when an upstream linear run gains a fork. Reuse by
    // identity and interval content, independent of the old directory location.
    const previousSummaries = new Map<string, Awaited<ReturnType<typeof readJson>>>();
    const readPrevious = async (dir: string): Promise<void> => {
      const meta = await readJson(join(dir, "meta.json"));
      if (typeof meta?.nodeId === "string") previousSummaries.set(meta.nodeId, meta);
      for (const entry of await readdir(dir, { withFileTypes: true }))
        if (entry.isDirectory()) await readPrevious(join(dir, entry.name));
    };
    if (await exists(cacheDir)) await readPrevious(cacheDir);
    await mkdir(stage, { recursive: true });
    let generated = 0, reused = 0;
    const treeSummaries = new Map<string, SummaryNode>();
    const summaryTree: SummaryNode[] = [];
    const capturedAt = new Date().toISOString();
    for (const { node, parentId, interval } of intervals) {
      options.signal?.throwIfAborted();
      const descendants = children.get(node.id) ?? [];
      const messages = await transcript(entriesById,
        interval.flatMap(owner => owner.rawEntryIds), node.leafEntryId);
      const source = { scope: "branch-interval", parentId, nodeId: node.id, messages, prompt: ARCHIVE_PROMPT_VERSION };
      const sourceHash = hash(source);
      const path = paths.get(node.id)!;
      const old = previousSummaries.get(node.id);
      // Accept existing model-keyed caches using their original model, then migrate
      // to the content fingerprint without spending tokens on unchanged summaries.
      const cached = (old?.sourceHash === sourceHash || (typeof old?.model === "string" &&
        old.sourceHash === hash({ ...source, model: old.model }))) && typeof old?.summary === "string" && old.summary.trim();
      const pending = pendingKeys.has(node.id);
      let text: string;
      if (pending) {
        text = "";
      } else if (cached) {
        text = old.summary; reused++;
      } else {
        agent ??= await (options.agent as () => Promise<ArchiveSummarizer>)();
        text = await summarizeArchiveInput(messages, agent, node.leafEntryId, options.signal); generated++;
      }
      const model = pending ? null : cached ? old.model ?? null : agent!.model;
      const summaryNode: SummaryNode = { nodeId: node.id, parentId, title: node.label || node.title,
        summary: text, model, status: pending ? "pending" : "ready", children: [] };
      treeSummaries.set(node.id, summaryNode);
      if (parentId) treeSummaries.get(parentId)!.children.push(summaryNode);
      else summaryTree.push(summaryNode);
      const dir = join(stage, path);
      await mkdir(dir, { recursive: true });
      await json(join(dir, "meta.json"), { schemaVersion: 4, nodeId: node.id, title: summaryNode.title, userEntryId: node.userEntryId,
        parentId, originalParentId: node.parentId, childIds: descendants.map(child => child.id),
        summaryScope: "branch-interval", fromNodeId: parentId, fromInclusive: false, toNodeId: node.id, toInclusive: true,
        segmentNodeIds: interval.map(owner => owner.id),
        nodes: interval.map(nodeMetadata),
        unsummarizedNodes: uncoveredByKey.get(node.id) ?? [],
        summaryStatus: pending ? "pending" : "ready",
        summarySourceEntryIds: pending ? [] : messages.map(message => message.id),
        sourceHash, promptVersion: ARCHIVE_PROMPT_VERSION, model, timestamp: node.timestamp,
        generatedAt: pending ? null : cached ? old.generatedAt : new Date().toISOString(), summary: text });
    }
    // Render after all siblings are known so child navigation includes their
    // own summaries, not guesses from the parent's historical context.
    for (const { node, parentId } of intervals) {
      const summaryNode = treeSummaries.get(node.id)!;
      const path = paths.get(node.id)!;
      const childPaths = new Map(summaryNode.children.map(child =>
        [child.nodeId, relative(path, paths.get(child.nodeId)!)]));
      const childCards = renderSummaryTree(summaryNode.children.map(child => ({ ...child, children: [] })), childPaths);
      const uncovered = uncoveredByKey.get(node.id) ?? [];
      const warning = uncovered.length ? `\n\n## Uncovered turns\n\n${uncovered.map(turn => `- ${md(turn.title)} (${md(turn.id)})`).join("\n")}` : "";
      await atomicWrite(join(stage, path, "index.md"), `# ${md(summaryNode.title)}\n\n[↑](../index.md)\n\n## Overview\n\n${summaryCard(summaryNode.summary, summaryNode.title, summaryNode.status === "pending")}\n\n## Context summary · ${parentId ? "previous key node → this node" : "root turn"}\n\n${summaryNode.status === "pending" ? "Summary pending: a turn in this interval is still running." : summaryNode.summary}${warning}\n\n${childCards ? `## Child branches\n\n${childCards}\n` : ""}`);
    }
    const pendingNodeIds = [...(options.pendingNodeIds ?? [])];
    const oldSession = await readJson(join(cacheDir, "meta.json"));
    // This is deterministic rendering, not a model call. Compare the rendered
    // text so provenance-only migrations preserve its original generation time.
    const summary = renderSummaryTree(summaryTree, paths);
    const summaryUnchanged = generated === 0 && oldSession?.summary === summary;
    const readySummaries = [...treeSummaries.values()].filter(node => node.status === "ready");
    const sessionPending = readySummaries.length === 0;
    options.signal?.throwIfAborted();
    // Hash semantic input only: model provenance and capture time do not change
    // the conversation being summarized. Send the complete tree without cuts.
    const overviewHash = hash({ prompt: SESSION_SUMMARY_PROMPT_VERSION,
      tree: JSON.parse(JSON.stringify(summaryTree, (key, value) => key === "model" ? undefined : value)) });
    let overview = null;
    if (!sessionPending) {
      if (oldSession?.overview?.sourceHash === overviewHash && typeof oldSession.overview.text === "string" && oldSession.overview.text.trim()) {
        overview = oldSession.overview;
      } else {
        agent ??= await (options.agent as () => Promise<ArchiveSummarizer>)();
        const text = await summarizeArchiveInput([{ id: sessionId, message: { role: "user",
          content: JSON.stringify({ summaryTree }), timestamp: 0 } }], agent, sessionId, options.signal, "session");
        overview = { text, sourceHash: overviewHash, model: agent.model,
          promptVersion: SESSION_SUMMARY_PROMPT_VERSION, generatedAt: new Date().toISOString() };
      }
    }
    options.signal?.throwIfAborted();
    const models = [...new Set(readySummaries.flatMap(node => node.model ? [node.model] : []))];
    await json(join(stage, "meta.json"), { schemaVersion: 9, sessionId, sessionPath, projectPath, capturedAt, overview,
      title: sessionTitle, sourceHash: hash(data.entries), nodeCount: projection.nodes.length, keyNodeCount: intervals.length,
      summaryScope: "session-tree", summaryFormat: "routing-tree", summaryTree,
      summarySourceNodeIds: readySummaries.map(node => node.nodeId),
      pendingNodeIds, pendingSummaryNodeIds: [...pendingKeys],
      summaryStatus: sessionPending ? "pending" : "ready",
      summaryCoverage: unsummarizedNodes.length ? "partial" : "complete", unsummarizedNodes,
      models, model: models.length === 1 && readySummaries.every(node => node.model) ? models[0] : null, promptVersion: ARCHIVE_PROMPT_VERSION,
      generatedAt: sessionPending ? null : summaryUnchanged && oldSession.generatedAt ? oldSession.generatedAt : new Date().toISOString(), summary });
    const coverage = `> Coverage: ${coveredNodeIds.size}/${projection.nodes.length} nodes summarized. ${unsummarizedNodes.length} nodes have no summary.`;
    const uncovered = unsummarizedNodes.length ? `\n\n## Uncovered turns\n\n${unsummarizedNodes.map(node => `- ${md(node.title)} (${md(node.id)})`).join("\n")}` : "";
    await atomicWrite(join(stage, "index.md"), `# ${md(sessionTitle)}\n\n[↑](../index.md)\n\nSource session: ${md(sessionPath)}\n\n## Branch overview\n\n${coverage}\n\n${summary || "Summary pending: no completed intervals."}${uncovered}\n`);
    // Serialize publication and navigation; cancellation before publication preserves the old tree.
    await commit(projectDir, async () => {
      // Re-resolve under the publish lock: a same-titled session that installed
      // while this job generated must not have its directory taken over.
      sessionDir = await resolveSessionDir([...paths.values()].reduce((max, path) =>
        Math.max(max, Buffer.byteLength(join(path, "index.md"))), "index.md".length));
      options.signal?.throwIfAborted();
      const previousDir = await exists(sessionDir) ? sessionDir
        : (await readJson(join(cacheDir, "meta.json")))?.sessionId === sessionId ? cacheDir : sessionDir;
      if (await exists(previousDir)) await rename(previousDir, backup);
      let staged = false;
      const quarantined: Array<[string, string]> = [];
      try {
        options.signal?.throwIfAborted();
        await rename(stage, sessionDir); staged = true;
        // A suffixed copy left behind when a name conflict resolved mid-run stays
        // visible to the index; quarantine it like any duplicate instead of listing it.
        for (const entry of await readdir(projectDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === basename(sessionDir)) continue;
          const meta = await readJson(join(projectDir, entry.name, "meta.json"));
          if (meta?.sessionId !== sessionId) continue;
          // Leave room for the quarantine prefix and collision counter.
          const suffix = Buffer.byteLength(entry.name) <= 220 ? entry.name : segment(entry.name);
          let name = `.duplicate-${suffix}`;
          for (let n = 2; await exists(join(projectDir, name)); n++) name = `.duplicate-${n}-${suffix}`;
          await rename(join(projectDir, entry.name), join(projectDir, name));
          quarantined.push([join(projectDir, entry.name), join(projectDir, name)]);
        }
        await writeProjectIndex(projectDir, projectPath);
        installed = true;
      } catch (error) {
        if (staged) await rm(sessionDir, { recursive: true, force: true });
        for (const [original, quarantine] of quarantined.reverse()) await rename(quarantine, original);
        if (await exists(backup)) await rename(backup, previousDir);
        throw error;
      }
    }, options.signal);
    return { path: join(sessionDir, "index.md"), generated, reused, nodeCount: intervals.length - pendingKeys.size,
      pendingCount: pendingKeys.size, sourceNodeCount: projection.nodes.length };
  } finally {
    try {
      if (releaseSession) {
        try {
          await rm(stage, { recursive: true, force: true });
          if (installed) await rm(backup, { recursive: true, force: true });
        } finally { await releaseSession(); }
      }
    } finally { activeSessions.delete(sessionLock); }
  }
}
