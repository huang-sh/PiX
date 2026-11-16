import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { type SessionData } from "./graph-files.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextEditEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { projectSession } from "../shared/session.js";
import type { GraphNode, RawSessionEntry } from "../shared/types.js";

// Bump when input selection or summary instructions change. Model selection does not invalidate summaries.
export const ARCHIVE_PROMPT_VERSION = 10;

export interface ArchiveSummarizer {
  model: string;
  summarize(messages: AgentMessage[], boundaryId: string): Promise<string>;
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

/** Keep each model summary inside its own branch; never merge sibling decisions. */
function renderSummaryTree(nodes: SummaryNode[], paths: Map<string, string>, depth = 0): string {
  const indent = "  ".repeat(depth);
  return nodes.map(node => {
    const heading = `${indent}- **[${md(node.title)}](./${paths.get(node.nodeId)!.replace(/\\/g, "/")}/index.md)**`;
    const text = node.status === "pending" ? "Summary pending: a turn in this interval is still running." : node.summary;
    const body = text.split("\n").map(line => `${indent}  > ${line}`).join("\n");
    const descendants = renderSummaryTree(node.children, paths, depth + 1);
    return `${heading}\n\n${body}${descendants ? `\n\n${descendants}` : ""}`;
  }).join("\n\n");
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
const platformPathLimit = () => process.platform === "win32" ? 240 : process.platform === "darwin" ? 1000 : 4000;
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
const href = (path: string) => path.split("/").map(encodeURIComponent).join("/");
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
  boundaryId: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  let summary: string;
  try {
    summary = await Promise.race([agent.summarize(messages.map(entry => entry.message), boundaryId), aborted]);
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
  // The readable directory names below derive from the same title that meta.json records.
  const sessionTitle = String([...data.entries].reverse()
    .find(entry => entry.type === "session_info" && typeof entry.name === "string")?.name
    || basename(sessionPath, ".jsonl"));
  const projection = projectSession(data.entries, data.entries.at(-1)?.id ?? null);
  const entriesById = new Map(data.entries.map(entry => [entry.id, entry]));
  const intervals = archiveIntervals(projection.nodes);
  const { projectDirName, sessionDirName } = fitArchiveNames(root, projectPath, sessionTitle, sessionId, intervals);
  const projectDir = join(root, projectDirName);
  if (activeSessions.has(sessionId)) throw new Error("A conversation archive is already being generated for this session");
  activeSessions.add(sessionId);
  // Same-titled sessions disambiguate with their real session id — never a hash.
  // The early resolve is advisory; the publish commit re-resolves under its lock.
  const occupiedByAnother = async (dir: string) => {
    if (!await exists(dir)) return false;
    const meta = await readJson(join(dir, "meta.json"));
    // Anything not clearly this session — including foreign folders without a
    // session meta — stays untouched; same-titled sessions resolve beside it.
    return meta?.sessionId !== sessionId;
  };
  const resolveSessionDir = async () => {
    const base = join(projectDir, sessionDirName);
    if (!await occupiedByAnother(base)) return base;
    const suffix = archiveSessionIdDirectory(sessionId);
    for (let n = 1; ; n++) {
      const candidate = join(projectDir, n === 1 ? `${sessionDirName}--${suffix}` : `${sessionDirName}--${suffix}--${n}`);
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
  try {
    options.signal?.throwIfAborted();
    // Resolved inside the try so any failure still releases the activeSessions guard.
    sessionDir = await resolveSessionDir();
    await mkdir(projectDir, { recursive: true });
    releaseSession = await acquireArchiveLock(join(projectDir, `.session-${segment(sessionId)}.lock`), options.signal);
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
      // Backup recovery, adoption and quarantine run under the project publish lock:
      // a concurrent index rebuild never observes a session directory mid-move.
      options.signal?.throwIfAborted();
      if (await exists(backup)) {
        if (await exists(sessionDir)) await rm(backup, { recursive: true, force: true });
        else await rename(backup, sessionDir);
      }
      if (await exists(sessionDir)) return;
      // A renamed session or a pre-readable hash-only directory keeps its summaries:
      // adopt the directory meta.json still identifies as this session. The session
      // lock is held, so no concurrent archive job can race this move. Duplicate
      // copies are quarantined under a dot prefix — never deleted — because an extra
      // copy may hold unique cached summaries.
      const matches: Array<{ name: string; meta: unknown }> = [];
      for (const entry of await readdir(projectDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const meta = await readJson(join(projectDir, entry.name, "meta.json"));
        if (meta?.sessionId === sessionId) matches.push({ name: entry.name, meta });
      }
      if (!matches.length) return;
      matches.sort((a, b) => captureTime(b.meta) - captureTime(a.meta) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      await rename(join(projectDir, matches[0]!.name), sessionDir);
      for (const extra of matches.slice(1)) {
        let name = `.duplicate-${extra.name}`;
        for (let n = 2; await exists(join(projectDir, name)); n++) name = `.duplicate-${n}-${extra.name}`;
        await rename(join(projectDir, extra.name), join(projectDir, name));
      }
    }, options.signal);
    await rm(stage, { recursive: true, force: true });
    const pendingKeys = new Set(intervals.filter(({ interval }) => interval.some(node => options.pendingNodeIds?.has(node.id)))
      .map(({ node }) => node.id));
    const coveredNodeIds = new Set(intervals.filter(({ node }) => !pendingKeys.has(node.id))
      .flatMap(({ interval }) => interval.map(node => node.id)));
    const unsummarizedNodes = projection.nodes.filter(node => !coveredNodeIds.has(node.id)).map(nodeMetadata);
    const paths = new Map<string, string>();
    const children = new Map<string | null, GraphNode[]>();
    for (const { node, parentId } of intervals) {
      if (parentId && !paths.has(parentId)) throw new Error("Missing archive parent node");
      const path = join(parentId ? paths.get(parentId)! : "", archiveNodeIdDirectory(node.id));
      const pathLimit = process.platform === "win32" ? 240 : process.platform === "darwin" ? 1000 : 4000;
      if (Buffer.byteLength(join(stage, path, "index.md")) > pathLimit)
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
    if (await exists(sessionDir)) await readPrevious(sessionDir);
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
      await json(join(dir, "meta.json"), { schemaVersion: 4, nodeId: node.id, userEntryId: node.userEntryId,
        parentId, originalParentId: node.parentId, childIds: descendants.map(child => child.id),
        summaryScope: "branch-interval", fromNodeId: parentId, fromInclusive: false, toNodeId: node.id, toInclusive: true,
        segmentNodeIds: interval.map(owner => owner.id),
        nodes: interval.map(nodeMetadata),
        unsummarizedNodes: uncoveredByKey.get(node.id) ?? [],
        summaryStatus: pending ? "pending" : "ready",
        summarySourceEntryIds: pending ? [] : messages.map(message => message.id),
        sourceHash, promptVersion: ARCHIVE_PROMPT_VERSION, model, timestamp: node.timestamp,
        generatedAt: pending ? null : cached ? old.generatedAt : new Date().toISOString(), summary: text });
      const links = descendants.map(child => `- [${md(child.label || child.title)}](./${archiveNodeIdDirectory(child.id)}/index.md)`).join("\n");
      await atomicWrite(join(dir, "index.md"), `# ${md(node.label || node.title)}\n\n[↑](../index.md)\n\n## Context summary · ${parentId ? "previous key node → this node" : "root turn"}\n\n${pending ? "Summary pending: a turn in this interval is still running." : text}\n\n${links ? `---\n\n${links}\n` : ""}`);
    }
    const pendingNodeIds = [...(options.pendingNodeIds ?? [])];
    const oldSession = await readJson(join(sessionDir, "meta.json"));
    // This is deterministic rendering, not a model call. Compare the rendered
    // text so provenance-only migrations preserve its original generation time.
    const summary = renderSummaryTree(summaryTree, paths);
    const summaryUnchanged = oldSession?.summary === summary;
    const readySummaries = [...treeSummaries.values()].filter(node => node.status === "ready");
    const sessionPending = readySummaries.length === 0;
    options.signal?.throwIfAborted();
    const models = [...new Set(readySummaries.flatMap(node => node.model ? [node.model] : []))];
    await json(join(stage, "meta.json"), { schemaVersion: 7, sessionId, sessionPath, projectPath, capturedAt,
      title: sessionTitle, sourceHash: hash(data.entries), nodeCount: projection.nodes.length, keyNodeCount: intervals.length,
      summaryScope: "session-tree", summaryFormat: "tree", summaryTree,
      summarySourceNodeIds: readySummaries.map(node => node.nodeId),
      pendingNodeIds, pendingSummaryNodeIds: [...pendingKeys],
      summaryStatus: sessionPending ? "pending" : "ready",
      summaryCoverage: unsummarizedNodes.length ? "partial" : "complete", unsummarizedNodes,
      models, model: models.length === 1 && readySummaries.every(node => node.model) ? models[0] : null, promptVersion: ARCHIVE_PROMPT_VERSION,
      generatedAt: sessionPending ? null : summaryUnchanged && oldSession.generatedAt ? oldSession.generatedAt : new Date().toISOString(), summary });
    const coverage = `> Coverage: ${coveredNodeIds.size}/${projection.nodes.length} nodes summarized. ${unsummarizedNodes.length} nodes are recorded in meta.json without summaries.`;
    await atomicWrite(join(stage, "index.md"), `# ${md(sessionTitle)}\n\n[↑](../index.md)\n\n## Conversation tree summary\n\n${coverage}\n\n${summary || "Summary pending: no completed intervals."}\n`);
    // Serialize publication and navigation; cancellation before publication preserves the old tree.
    await commit(projectDir, async () => {
      // Re-resolve under the publish lock: a same-titled session that installed
      // while this job generated must not have its directory taken over.
      sessionDir = await resolveSessionDir();
      options.signal?.throwIfAborted();
      if (await exists(sessionDir)) await rename(sessionDir, backup);
      try {
        options.signal?.throwIfAborted();
        await rename(stage, sessionDir); installed = true;
      } catch (error) { if (await exists(backup)) await rename(backup, sessionDir); throw error; }
      // A suffixed copy left behind when a name conflict resolved mid-run stays
      // visible to the index; quarantine it like any duplicate instead of listing it.
      for (const entry of await readdir(projectDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === basename(sessionDir)) continue;
        const meta = await readJson(join(projectDir, entry.name, "meta.json"));
        if (meta?.sessionId !== sessionId) continue;
        let name = `.duplicate-${entry.name}`;
        for (let n = 2; await exists(join(projectDir, name)); n++) name = `.duplicate-${n}-${entry.name}`;
        await rename(join(projectDir, entry.name), join(projectDir, name));
      }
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
      const sessions = [...rows.values()].map(({ name, meta }) => {
        const raw = meta as { title?: unknown };
        // A foreign or legacy meta may lack a usable title; its directory name is
        // always a safe label and never part of the link path, which stays encoded.
        const title = typeof raw.title === "string" && raw.title.trim() ? raw.title : name;
        return `- [${md(title)}](./${href(name)}/index.md)`;
      });
      await atomicWrite(join(projectDir, "index.md"), `# ${md(basename(projectPath))}\n\n${sessions.join("\n")}\n`);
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
    } finally { activeSessions.delete(sessionId); }
  }
}
