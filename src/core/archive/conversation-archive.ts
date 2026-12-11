import { stringify as toYaml } from "yaml";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { type SessionData } from "../session/session-codec.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextEditEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { projectSession } from "../../shared/session.js";
import { NODE_FOOTER_CUSTOM_TYPE, type GraphNode, type RawSessionEntry } from "../../shared/types.js";
import { contextEntryProjector } from "../agent/sdk-internals.js";

// Bump when input selection or summary instructions change. Model selection does not invalidate summaries.
export const ARCHIVE_PROMPT_VERSION = 11;
const SESSION_SUMMARY_PROMPT_VERSION = 3;

interface ArchivePrefix {
  summary: string;
  messages: ArchiveMessage[];
}

export interface ArchiveSummarizer {
  model: string;
  summarize(
    messages: AgentMessage[],
    boundaryId: string,
    scope?: "interval" | "session",
    sources?: readonly ArchiveEntrySource[],
    previous?: ArchivePrefix,
  ): Promise<string>;
}

export interface ArchiveEntrySource {
  source: string;
  entryId: string;
}
export interface ArchiveMessage {
  id: string;
  message: AgentMessage;
  origin?: ArchiveEntrySource;
}

const sourceHeader = (sources: Record<string, string> | string[], target?: { sessionId: string; nodeId?: string }) =>
  `---\n${toYaml(
    {
      source_jsonl: sources,
      ...(target ? { session_id: target.sessionId } : {}),
      ...(target?.nodeId ? { node_id: target.nodeId } : {}),
    },
    { lineWidth: 0 },
  )}---\n\n`;

interface SummaryNode {
  nodeId: string;
  parentId: string | null;
  title: string;
  timestamp: string;
  summary: string;
  model: string | null;
  status: "ready" | "pending";
  children: SummaryNode[];
}

const intervalDocument = (path: string) => (path ? join(path, "index.md") : "root.md");
const listText = (line: string) => line.trim().replace(/^(?:[-*+] (?:\[[ xX]\] )?|\d+\. )/, "");
const placeholder = /^\(?(?:none(?: explicitly mentioned)?|n\/a|无|对话已结束[，,]无明确后续步骤)\)?[.。]?$/i;

// Prune empty compact sections in the reading copy. Preserve code blocks and substantive negatives.
function intervalSections(summary: string) {
  const sections = [{ heading: "", level: 0, lines: [] as string[] }];
  let section = sections[0]!,
    fence = "";
  for (const line of summary.split("\n")) {
    const delimiter = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (delimiter || fence) {
      section.lines.push(line);
      if (!fence) fence = delimiter!;
      else if (delimiter?.startsWith(fence) && line.trim() === delimiter) fence = "";
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)/.exec(line);
    if (heading) {
      section = { heading: line, level: heading[1]!.length, lines: [] };
      sections.push(section);
    } else {
      const templateField =
        /^#+ (?:Constraints(?: & Preferences)?|Done|In Progress|Blocked|Key Decisions|Next Steps|约束(?:与偏好)?|已完成|进行中|阻塞|关键决策|下一步)$/i.test(
          section.heading,
        );
      if (!templateField || !placeholder.test(listText(line))) section.lines.push(line);
    }
  }
  let nextLevel = 0;
  return sections
    .reverse()
    .filter((part) => {
      if (!part.lines.some((line) => line.trim()) && (!part.heading || nextLevel <= part.level)) return false;
      nextLevel = part.level;
      return true;
    })
    .reverse();
}

function branchExcerpt(parts: ReturnType<typeof intervalSections>) {
  const line = (part: (typeof parts)[number]) => part.lines.map(listText).find(Boolean);
  const preferred =
    parts.find(
      (part) =>
        /^#+ (?:Result|Outcome|Decision[s]?|Key Decisions|结果|结论|关键决策)$/i.test(part.heading) && line(part),
    ) ??
    parts.find((part) => /^#+ (?:Done|Progress|已完成|进展)$/i.test(part.heading) && line(part)) ??
    parts.find((part) => line(part));
  return preferred ? (line(preferred) ?? "") : "";
}

// A one-line question can be the entire title. In that case quote a short reply
// directly, or just cite the question if this interval contains no reply.
function shortTurn(messages: ArchiveMessage[], title: string) {
  const [question, answer] = messages;
  if (messages.length > 2 || question?.message.role !== "user") return;
  const content = question.message.content;
  const prompt =
    typeof content === "string"
      ? content
      : content.length === 1 && content[0]?.type === "text"
        ? content[0].text
        : undefined;
  if (prompt !== title) return;
  let excerpt = "";
  if (answer) {
    if (
      answer.message.role !== "assistant" ||
      answer.message.stopReason === "error" ||
      answer.message.stopReason === "aborted"
    )
      return;
    const blocks = answer.message.content;
    if (blocks.length !== 1 || blocks[0]?.type !== "text") return;
    const text = blocks[0].text.trim();
    if (!text || text.length > 280 || /[\r\n]/.test(text)) return;
    excerpt = text.replace(/^#{1,6}\s+/, "").replace(/\*\*([^*]+)\*\*/g, "$1");
  }
  const entry = answer ?? question;
  const origin = entry.origin ?? { source: "main", entryId: entry.id };
  const citation = `Source: ${md(origin.source)}, entry ID ${md(origin.entryId)}`;
  return { excerpt, body: [excerpt && "> " + md(excerpt), citation].filter(Boolean).join("\n\n") };
}

function renderSummaryTree(
  nodes: SummaryNode[],
  paths: Map<string, string>,
  excerpts: Map<string, string>,
  sessionTitle = "",
  depth = 0,
): string {
  const indent = "  ".repeat(depth);
  return nodes
    .map((node) => {
      const path = paths.get(node.nodeId)!;
      const target = intervalDocument(path).replace(/\\/g, "/");
      const title = !path && node.title === sessionTitle ? "Initial turn" : md(node.title);
      const finding = excerpts.get(node.nodeId)!;
      const chars = [...finding];
      const note =
        finding && finding !== node.title
          ? " — " + md(chars.slice(0, 160).join("") + (chars.length > 160 ? "…" : ""))
          : "";
      const row = `${indent}- [${title}](./${href(target)})${note}`;
      return [row, renderSummaryTree(node.children, paths, excerpts, sessionTitle, depth + 1)]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

function outcomeExcerpt(text: string): string {
  const outcome = /^Outcome:[ \t]*(.+)$/im.exec(text)?.[1] ?? branchExcerpt(intervalSections(text));
  const line = [...outcome.trim()];
  return line.length ? md(line.slice(0, 280).join("") + (line.length > 280 ? "…" : "")) : "Summary unavailable.";
}

function sessionCard(meta: any, directory: string): string {
  const rows = [outcomeExcerpt(typeof meta.overview?.text === "string" ? meta.overview.text : "")];
  const source = meta.overviewSourcePath;
  if (typeof source === "string" && source && !source.split("/").some((part) => !part || part === ".." || part === "."))
    rows.push(`[Branch summary](./${href(directory + "/" + source)})`);
  if (Array.isArray(meta.unsummarizedNodes)) {
    const missing = meta.unsummarizedNodes;
    if (missing.length) {
      const latest = missing.reduce((a: any, b: any) => (String(a?.timestamp) > String(b?.timestamp) ? a : b));
      rows.push(
        `Coverage: ${missing.length} turns not summarized. Latest uncovered: ${md(String(latest?.title ?? "Untitled turn").slice(0, 100))}.`,
      );
    }
  } else rows.push("Coverage unknown.");
  return rows.join("\n");
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Fixed, filesystem-safe identities: titles and arbitrary imported IDs never become paths.
const segment = (id: string) => hash(id).slice(0, 20);
const md = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}\[\]<>#]/g, "\\$&");
/** User-readable, collision-safe archive directory names derived from real identities. */
const nameSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Truncate on grapheme boundaries so emoji and combining marks never split. */
const truncateName = (value: string) => {
  let units = 0,
    bytes = 0,
    out = "";
  for (const { segment } of nameSegmenter.segment(value)) {
    const segUnits = [...segment].length,
      segBytes = Buffer.byteLength(segment);
    if (units + segUnits > 40 || bytes + segBytes > 96) break;
    out += segment;
    units += segUnits;
    bytes += segBytes;
  }
  return out;
};
const archiveName = (name: string, fallback: string) => {
  const text = truncateName(
    name
      .normalize("NFKC")
      // Control characters and Windows-illegal characters never reach the path.
      .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[ .]+/, "")
      .replace(/[ .]+$/, ""),
  ).trim();
  return text || fallback;
};
/**
 * Pi encodes a cwd into one dashed directory name (getDefaultSessionDirPath);
 * summaries mirror that layout so the two trees sit side by side and stay greppable.
 */
export const archiveProjectDirectory = (projectPath: string) =>
  `--${projectPath.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
export const archiveProjectDirectories = (projectPath: string) =>
  [archiveProjectDirectory(projectPath), segment(projectPath)] as const;
/** Real identifiers, sanitized for the filesystem — never a hash. */
export const archiveNodeIdDirectory = (nodeId: string) =>
  nodeId
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "-")
    .replace(/^[. -]+/, "")
    .replace(/[. -]+$/, "") || segment(nodeId);
export const archiveSessionIdDirectory = (sessionId: string) => archiveNodeIdDirectory(sessionId) || segment(sessionId);
/** Directory name for a session inside its project; hash-free like the project layer. */
const archiveSessionDirectory = (sessionTitle: string) => archiveName(sessionTitle, "session");
/** Freshest capture wins; directory name order breaks ties deterministically. */
const captureTime = (meta: unknown) =>
  Date.parse(String((meta as { capturedAt?: unknown } | null)?.capturedAt ?? "")) || 0;
// Atomic writes append a UUID and .tmp; reserve those bytes before model calls.
const platformPathLimit = () =>
  (process.platform === "win32" ? 240 : process.platform === "darwin" ? 1000 : 4000) -
  ".00000000-0000-0000-0000-000000000000.tmp".length;
/** Bytes of the longest node chain plus its trailing index.md, using real node names. */
const deepestNodePathBytes = (intervals: ReturnType<typeof archiveIntervals>, nodeName: (id: string) => string) => {
  const depth = new Map<string, number>();
  const singleRoot = intervals.filter((item) => !item.parentId).length === 1;
  let max = 0;
  for (const { node, parentId } of intervals) {
    const parentBytes = depth.get(parentId ?? "") ?? 0;
    const value =
      !parentId && singleRoot ? 0 : parentBytes + (parentBytes ? 1 : 0) + Buffer.byteLength(nodeName(node.id));
    depth.set(node.id, value);
    max = Math.max(max, value);
  }
  return max + "/index.md".length;
};
/**
 * Real identifiers shrink before the tree gives up: the session title first,
 * then its session id, and only a physically unfittable path falls back to hashes.
 */
export const fitArchiveNames = (
  root: string,
  projectPath: string,
  sessionTitle: string,
  sessionId: string,
  intervals: ReturnType<typeof archiveIntervals>,
) => {
  const limit = platformPathLimit();
  const chain = deepestNodePathBytes(intervals, archiveNodeIdDirectory);
  const stageName = `.pending-${segment(sessionId)}`;
  const fits = (project: string, session: string) =>
    Buffer.byteLength(project) <= 255 &&
    Buffer.byteLength(session) <= 255 &&
    Math.max(Buffer.byteLength(join(root, project, stageName)), Buffer.byteLength(join(root, project, session))) +
      1 +
      chain <=
      limit;
  const [project, shortProject] = archiveProjectDirectories(projectPath);
  const session = archiveSessionDirectory(sessionTitle);
  const idSession = archiveSessionIdDirectory(sessionId);
  if (fits(project, session)) return { projectDirName: project, sessionDirName: session };
  if (fits(project, idSession)) return { projectDirName: project, sessionDirName: idSession };
  const shortSession = segment(sessionId);
  if (fits(shortProject, session)) return { projectDirName: shortProject, sessionDirName: session };
  if (fits(shortProject, idSession)) return { projectDirName: shortProject, sessionDirName: idSession };
  if (fits(shortProject, shortSession)) return { projectDirName: shortProject, sessionDirName: shortSession };
  throw new Error("Conversation tree exceeds the archive path length limit");
};
/** Percent-encode each path segment so readable names stay valid markdown links. */
const href = (path: string) =>
  path
    .split("/")
    .map((part) =>
      encodeURIComponent(part).replace(/[()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join("/");
async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
// Windows filesystem handles can briefly block archive file and directory moves.
async function renameArchivePath(from: string, to: string, signal?: AbortSignal) {
  const retries = [10, 20, 50, 100, 200, 400];
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (
        attempt === retries.length ||
        !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")
      )
        throw error;
      await delay(retries[attempt], undefined, { signal });
    }
  }
}
async function atomicWrite(path: string, text: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    // Derived summaries are rebuildable; fsync on each file would contend with agent persistence.
    await writeFile(temporary, text, { flag: "wx" });
    await renameArchivePath(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
const json = (path: string, value: unknown) => atomicWrite(path, JSON.stringify(value, null, 2) + "\n");
const readJson = async (path: string): Promise<any> => {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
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
    if (
      !current ||
      captureTime(meta) > captureTime(current.meta) ||
      (captureTime(meta) === captureTime(current.meta) && entry.name < current.name)
    )
      rows.set(String(meta.sessionId), { name: entry.name, meta });
  }
  const primaryFiles: string[] = [];
  const sessions = [...rows.values()]
    .sort((a, b) => captureTime(b.meta) - captureTime(a.meta) || a.name.localeCompare(b.name))
    .map(({ name, meta }) => {
      const raw = meta as { title?: unknown; sessionPath?: unknown };
      if (typeof raw.sessionPath === "string") primaryFiles.push(raw.sessionPath);
      // A foreign or legacy meta may lack a usable title; its directory name is
      // always a safe label and never part of the link path, which stays encoded.
      const title = typeof raw.title === "string" && raw.title.trim() ? raw.title : name;
      return `- [${md(title)}](./${href(name)}/index.md)\n\n${sessionCard(meta, name)
        .split("\n")
        .map((line) => `  > ${line}`)
        .join("\n")}`;
    });
  await atomicWrite(
    join(projectDir, "index.md"),
    sourceHeader(primaryFiles) +
      `# ${md(basename(projectPath))}\n\n${sessions.length} archived sessions.\n\n${sessions.join("\n\n")}\n`,
  );
}
const lockfile = createRequire(import.meta.url)("proper-lockfile") as {
  lock(
    path: string,
    options: { realpath: false; lockfilePath: string; stale: number; update: number },
  ): Promise<() => Promise<void>>;
};
async function acquireArchiveLock(path: string, signal?: AbortSignal) {
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await lockfile.lock(path, { realpath: false, lockfilePath: path, stale: 10000, update: 2000 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
      await delay(25, undefined, { signal });
    }
  }
}
// Different session generations may overlap model requests, but project-index commits serialize.
const commits = new Map<string, Promise<unknown>>();
async function commit<T>(key: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = commits.get(key) ?? Promise.resolve();
  const work = previous
    .catch(() => {})
    .then(async () => {
      const release = await acquireArchiveLock(join(key, ".publish.lock"), signal);
      try {
        return await task();
      } finally {
        await release();
      }
    });
  commits.set(key, work);
  try {
    return await work;
  } finally {
    if (commits.get(key) === work) commits.delete(key);
  }
}
const activeSessions = new Set<string>();
const nodeMetadata = (node: GraphNode) => ({
  id: node.id,
  parentId: node.parentId,
  title: node.label || node.title,
  timestamp: node.timestamp,
  userEntryId: node.userEntryId,
  leafEntryId: node.leafEntryId,
  sourceEntryIds: node.rawEntryIds,
});

/** Keep the physical source paired with each selected message through the model boundary. */
export async function summarizeArchiveInput(
  messages: ArchiveMessage[],
  agent: ArchiveSummarizer,
  boundaryId: string,
  signal?: AbortSignal,
  scope: "interval" | "session" = "interval",
  previous?: ArchivePrefix,
): Promise<string> {
  signal?.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  let summary: string;
  try {
    const sources =
      scope === "interval" ? messages.map((entry) => entry.origin ?? { source: "main", entryId: entry.id }) : undefined;
    summary = await Promise.race([
      agent.summarize(
        messages.map((entry) => entry.message),
        boundaryId,
        scope,
        sources,
        previous,
      ),
      aborted,
    ]);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
  signal?.throwIfAborted();
  if (!summary.trim()) throw new Error("Summary model returned an empty summary");
  return summary.trim();
}

/** Select raw interval entries and their branch-local edits without applying Pi's token cut point. */
async function transcript(
  byId: Map<string, RawSessionEntry>,
  ids: string[],
  leaf: string,
  origins?: ReadonlyMap<string, ArchiveEntrySource>,
) {
  const path: RawSessionEntry[] = [];
  const seen = new Set<string>();
  for (let id: string | null = leaf; id;) {
    if (seen.has(id)) throw new Error("Cyclic conversation ancestry");
    seen.add(id);
    const entry = byId.get(id);
    if (!entry) throw new Error("Missing conversation ancestor");
    path.push(entry);
    id = entry.parentId;
  }
  const edits = new Map<string, ContextEditEntry>();
  for (const entry of path.reverse())
    if (entry.type === "context_edit" && typeof entry.targetId === "string")
      edits.set(entry.targetId, entry as unknown as ContextEditEntry);
  // Pi's per-entry projector preserves native edit/message semantics without
  // reapplying compact's range selection.
  const { projectContextEntry } = await contextEntryProjector();
  return ids
    .filter((id) => seen.has(id))
    .flatMap((id) => {
      const entry = byId.get(id)!;
      // Raw history is selected by interval; existing compaction checkpoints do not replace it.
      if (entry.type === "compaction") return [];
      const edit = edits.get(id);
      return projectContextEntry(entry as unknown as SessionEntry, edit)
        .filter((message) => message.role !== "system")
        .map((message) => {
          // When an edit supplies the visible content its physical record holds the quoted evidence.
          const edited = edit && ["user", "assistant", "toolResult", "custom"].includes(message.role);
          const origin = edited ? (origins?.get(edit.id) ?? { source: "main", entryId: edit.id }) : origins?.get(id);
          return { id, message, origin };
        });
    });
}

/** Stable branch boundaries plus one replaceable, settled endpoint per linear tail. */
export function archiveIntervals(nodes: GraphNode[], isSettled: (node: GraphNode) => boolean = () => false) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const childCounts = new Map<string, number>();
  for (const node of nodes)
    if (node.parentId) {
      if (!byId.has(node.parentId)) throw new Error("Missing archive parent node");
      childCounts.set(node.parentId, (childCounts.get(node.parentId) ?? 0) + 1);
    }
  const keyIds = new Set(
    nodes
      .filter(
        (node) => !node.parentId || (childCounts.get(node.id) ?? 0) > 1 || (childCounts.get(node.parentId) ?? 0) > 1,
      )
      .map((node) => node.id),
  );
  for (const tip of nodes) {
    if (childCounts.has(tip.id)) continue;
    let node: GraphNode | undefined = tip;
    while (node && !keyIds.has(node.id)) {
      if (isSettled(node)) {
        keyIds.add(node.id);
        break;
      }
      node = byId.get(node.parentId!);
    }
  }
  return [...nodes]
    .sort((a, b) => a.depth - b.depth)
    .filter((node) => keyIds.has(node.id))
    .map((node) => {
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
  root: string;
  projectPath: string;
  sessionPath: string;
  data: SessionData;
  agent: ArchiveSummarizer | (() => Promise<ArchiveSummarizer>);
  signal?: AbortSignal;
  pendingNodeIds?: ReadonlySet<string>;
  branchSources?: { files: ReadonlyMap<string, string>; entries: ReadonlyMap<string, ArchiveEntrySource> };
}) {
  const { root, projectPath, sessionPath, data } = options;
  let agent = typeof options.agent === "function" ? undefined : options.agent;
  const sessionId = String(data.header.id);
  const projection = projectSession(data.entries, data.entries.at(-1)?.id ?? null);
  // The readable directory names below derive from the same title that meta.json records.
  const sessionTitle = String(
    [...data.entries].reverse().find((entry) => entry.type === "session_info" && typeof entry.name === "string")
      ?.name ||
      projection.nodes[0]?.label ||
      projection.nodes[0]?.title ||
      basename(sessionPath, ".jsonl"),
  );
  const sourceFiles = new Map([["main", sessionPath], ...(options.branchSources?.files ?? [])]);
  const entriesById = new Map(data.entries.map((entry) => [entry.id, entry]));
  const intervals = archiveIntervals(projection.nodes, (node) => {
    if (options.pendingNodeIds?.has(node.id)) return false;
    for (const id of [...node.rawEntryIds].reverse()) {
      const entry = entriesById.get(id)!;
      if (entry.type === "custom" && entry.customType === NODE_FOOTER_CUSTOM_TYPE) return true;
      if (entry.type !== "message") continue;
      const reply = entry.message as { role?: string; stopReason?: string; content?: unknown } | undefined;
      if (reply?.role !== "assistant") return false;
      return reply.stopReason
        ? reply.stopReason !== "toolUse"
        : !Array.isArray(reply.content) || !reply.content.some((part) => part?.type === "toolCall");
    }
    return false;
  });
  const { projectDirName, sessionDirName } = fitArchiveNames(root, projectPath, sessionTitle, sessionId, intervals);
  const projectDir = join(root, projectDirName);
  const sessionLock = join(projectDir, `.session-${segment(sessionId)}.lock`);
  if (activeSessions.has(sessionLock))
    throw new Error("A conversation archive is already being generated for this session");
  activeSessions.add(sessionLock);
  // Same-titled sessions use their real ID unless it exceeds the path budget.
  // The early resolve is advisory; the publish commit re-resolves under its lock.
  const occupiedByAnother = async (dir: string) => {
    if (!(await exists(dir))) return false;
    const meta = await readJson(join(dir, "meta.json"));
    // Anything not clearly this session — including foreign folders without a
    // session meta — stays untouched; same-titled sessions resolve beside it.
    return meta?.sessionId !== sessionId;
  };
  const resolveSessionDir = async (chainBytes = deepestNodePathBytes(intervals, archiveNodeIdDirectory)) => {
    const fits = (name: string) =>
      Buffer.byteLength(name) <= 255 &&
      Buffer.byteLength(join(projectDir, name)) + 1 + chainBytes <= platformPathLimit();
    const base = join(projectDir, sessionDirName);
    if (fits(sessionDirName) && !(await occupiedByAnother(base))) return base;
    const suffix = archiveSessionIdDirectory(sessionId);
    for (let n = 1; ; n++) {
      const counter = n === 1 ? "" : `--${n}`;
      const name = [
        `${sessionDirName}--${suffix}${counter}`,
        `${sessionDirName}--${segment(sessionId)}${counter}`,
        `${segment(sessionId)}${counter}`,
      ].find(fits);
      if (!name) throw new Error("Conversation tree exceeds the archive path length limit");
      const candidate = join(projectDir, name);
      if (!(await occupiedByAnother(candidate))) return candidate;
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
    if (!needsMove && !(await exists(sessionDir))) {
      for (const entry of await readdir(projectDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const meta = await readJson(join(projectDir, entry.name, "meta.json"));
        if (meta?.sessionId === sessionId) {
          needsMove = true;
          break;
        }
      }
    }
    if (needsMove)
      await commit(
        projectDir,
        async () => {
          // Recover backups and select the cache under the project publish lock.
          options.signal?.throwIfAborted();
          sessionDir = await resolveSessionDir();
          cacheDir = sessionDir;
          if (await exists(backup)) {
            const restored = !(await exists(sessionDir));
            if (restored) await renameArchivePath(backup, sessionDir);
            try {
              // A crash can leave the installed directory and old project index
              // disagreeing. Repair navigation before any model request can fail.
              await writeProjectIndex(projectDir, projectPath);
            } catch (error) {
              if (restored) await renameArchivePath(sessionDir, backup);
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
          matches.sort(
            (a, b) => captureTime(b.meta) - captureTime(a.meta) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
          );
          // Reuse in place until publication succeeds: a failed refresh must not
          // invalidate the old index's links merely because its title changed.
          cacheDir = join(projectDir, matches[0]!.name);
        },
        options.signal,
      );
    await rm(stage, { recursive: true, force: true });
    const pendingKeys = new Set(
      intervals
        .filter(({ interval }) => interval.some((node) => options.pendingNodeIds?.has(node.id)))
        .map(({ node }) => node.id),
    );
    const coveredNodeIds = new Set(
      intervals
        .filter(({ node }) => !pendingKeys.has(node.id))
        .flatMap(({ interval }) => interval.map((node) => node.id)),
    );
    const unsummarizedNodes = projection.nodes.filter((node) => !coveredNodeIds.has(node.id)).map(nodeMetadata);
    const paths = new Map<string, string>();
    // Prefer semantic names with stable identities. Deep trees retain short IDs
    // when descriptive names would exceed the existing platform path budget.
    const roots = intervals.filter((item) => !item.parentId);
    const foldedRootId = roots.length === 1 ? roots[0]!.node.id : undefined;
    const nodeNames = new Map(
      intervals.map(({ node }) => [
        node.id,
        `${archiveName(node.label || node.title, "turn")}--${archiveNodeIdDirectory(node.id)}`,
      ]),
    );
    const semanticChain = deepestNodePathBytes(intervals, (id) => nodeNames.get(id)!);
    if (
      [...nodeNames].some(([id, name]) => id !== foldedRootId && Buffer.byteLength(name) > 255) ||
      Math.max(Buffer.byteLength(stage), Buffer.byteLength(sessionDir)) + 1 + semanticChain > platformPathLimit()
    )
      for (const { node } of intervals) nodeNames.set(node.id, archiveNodeIdDirectory(node.id));
    const children = new Map<string | null, GraphNode[]>();
    const assignedPaths = new Set<string>();
    const pathKey = (path: string) => path.normalize("NFC").toLowerCase();
    for (const { node, parentId } of intervals) {
      if (parentId && !paths.has(parentId)) throw new Error("Missing archive parent node");
      const parent = parentId ? paths.get(parentId)! : "",
        name = nodeNames.get(node.id)!;
      let path = node.id === foldedRootId ? "" : join(parent, name);
      // Imported IDs can sanitize to the same name; also keep archives safe on
      // filesystems that ignore case or Unicode normalization differences.
      for (let n = 2; assignedPaths.has(pathKey(path)); n++) path = join(parent, `${name}--${n}`);
      assignedPaths.add(pathKey(path));
      const pathLimit = platformPathLimit();
      if (
        Buffer.byteLength(basename(path)) > 255 ||
        Math.max(
          Buffer.byteLength(join(stage, path, "index.md")),
          Buffer.byteLength(join(sessionDir, path, "index.md")),
        ) > pathLimit
      )
        throw new Error("Conversation tree exceeds the archive path length limit");
      paths.set(node.id, path);
      const siblings = children.get(parentId) ?? [];
      siblings.push(node);
      children.set(parentId, siblings);
    }
    const owners = new Map<string, string>();
    const uncoveredByKey = new Map<string, ReturnType<typeof nodeMetadata>[]>();
    for (const node of [...projection.nodes].sort((a, b) => a.depth - b.depth)) {
      const owner = paths.has(node.id) ? node.id : owners.get(node.parentId!)!;
      owners.set(node.id, owner);
      if (!coveredNodeIds.has(node.id)) {
        const uncovered = uncoveredByKey.get(owner) ?? [];
        uncovered.push(nodeMetadata(node));
        uncoveredByKey.set(owner, uncovered);
      }
    }
    // Key nodes can move when an upstream linear run gains a fork. Reuse by
    // identity and interval content, independent of the old directory location.
    const previousSummaries = new Map<string, Awaited<ReturnType<typeof readJson>>>();
    const readPrevious = async (dir: string): Promise<void> => {
      const document = await readJson(join(dir, "meta.json"));
      const meta = document?.rootInterval ?? document;
      if (typeof meta?.nodeId === "string") previousSummaries.set(meta.nodeId, meta);
      for (const entry of await readdir(dir, { withFileTypes: true }))
        if (entry.isDirectory()) await readPrevious(join(dir, entry.name));
    };
    if (await exists(cacheDir)) await readPrevious(cacheDir);
    await mkdir(stage, { recursive: true });
    let generated = 0,
      reused = 0;
    const treeSummaries = new Map<string, SummaryNode>();
    const summaryTree: SummaryNode[] = [];
    const sourcesByNode = new Map<string, Set<string>>();
    const readings = new Map<string, string>();
    const excerpts = new Map<string, string>();
    let rootInterval;
    const capturedAt = new Date().toISOString();
    for (const { node, parentId, interval } of intervals) {
      options.signal?.throwIfAborted();
      const descendants = children.get(node.id) ?? [];
      const messages = await transcript(
        entriesById,
        interval.flatMap((owner) => owner.rawEntryIds),
        node.leafEntryId,
        options.branchSources?.entries,
      );
      const aliases = new Set(messages.map((entry) => entry.origin?.source ?? "main"));
      for (const turn of [...interval, ...(uncoveredByKey.get(node.id) ?? [])]) {
        const id = turn.userEntryId;
        aliases.add(options.branchSources?.entries.get(id)?.source ?? "main");
      }
      sourcesByNode.set(node.id, aliases);
      const source = { scope: "branch-interval", parentId, nodeId: node.id, messages, prompt: ARCHIVE_PROMPT_VERSION };
      const sourceHash = hash(source);
      const path = paths.get(node.id)!;
      const old = previousSummaries.get(node.id);
      // Accept existing model-keyed caches using their original model, then migrate
      // to the content fingerprint without spending tokens on unchanged summaries.
      const cached =
        (old?.sourceHash === sourceHash ||
          (typeof old?.model === "string" && old.sourceHash === hash({ ...source, model: old.model }))) &&
        typeof old?.summary === "string" &&
        old.summary.trim();
      const pending = pendingKeys.has(node.id);
      let text: string;
      if (pending) {
        text = "";
      } else if (cached) {
        text = old.summary;
        reused++;
      } else {
        agent ??= await (options.agent as () => Promise<ArchiveSummarizer>)();
        // A moving tail has a new endpoint. Reuse its previous summary only when
        // the exact projected prefix (including edits and source IDs) still matches.
        const previous = interval
          .slice(0, -1)
          .reverse()
          .map((turn) => previousSummaries.get(turn.id))
          .find((meta) => meta?.summaryStatus === "ready" && meta.parentId === parentId);
        const length = previous?.summarySourceEntryIds?.length;
        const extendsPrevious =
          Number.isInteger(length) &&
          length > 0 &&
          length < messages.length &&
          previous.sourceHash === hash({ ...source, nodeId: previous.nodeId, messages: messages.slice(0, length) });
        const prefix = extendsPrevious ? { summary: previous.summary, messages: messages.slice(0, length) } : undefined;
        text = await summarizeArchiveInput(
          prefix ? messages.slice(length) : messages,
          agent,
          node.leafEntryId,
          options.signal,
          "interval",
          prefix,
        );
        generated++;
      }
      const model = pending ? null : cached ? (old.model ?? null) : agent!.model;
      const summaryNode: SummaryNode = {
        nodeId: node.id,
        parentId,
        title: node.label || node.title,
        timestamp: node.timestamp,
        summary: text,
        model,
        status: pending ? "pending" : "ready",
        children: [],
      };
      const short = shortTurn(messages, summaryNode.title);
      const waiting = "Summary pending: running turn.";
      const sections = intervalSections(text);
      readings.set(
        node.id,
        pending
          ? waiting
          : (short?.body ??
              sections
                .map((part) =>
                  [part.heading, part.lines.join("\n").replace(/^\n+|\n+$/g, "")].filter(Boolean).join("\n"),
                )
                .join("\n\n")),
      );
      excerpts.set(node.id, pending ? waiting : (short?.excerpt ?? branchExcerpt(sections)));
      treeSummaries.set(node.id, summaryNode);
      if (parentId) treeSummaries.get(parentId)!.children.push(summaryNode);
      else summaryTree.push(summaryNode);
      const metadata = {
        schemaVersion: 4,
        nodeId: node.id,
        title: summaryNode.title,
        userEntryId: node.userEntryId,
        parentId,
        originalParentId: node.parentId,
        childIds: descendants.map((child) => child.id),
        summaryScope: "branch-interval",
        fromNodeId: parentId,
        fromInclusive: false,
        toNodeId: node.id,
        toInclusive: true,
        segmentNodeIds: interval.map((owner) => owner.id),
        nodes: interval.map(nodeMetadata),
        unsummarizedNodes: uncoveredByKey.get(node.id) ?? [],
        summaryStatus: pending ? "pending" : "ready",
        summarySourceEntryIds: pending ? [] : messages.map((message) => message.id),
        sourceHash,
        promptVersion: ARCHIVE_PROMPT_VERSION,
        model,
        timestamp: node.timestamp,
        generatedAt: pending ? null : cached ? old.generatedAt : new Date().toISOString(),
        summary: text,
      };
      if (node.id === foldedRootId) rootInterval = metadata;
      else {
        const dir = join(stage, path);
        await mkdir(dir, { recursive: true });
        await json(join(dir, "meta.json"), metadata);
      }
    }
    // Render after all siblings are known so child navigation includes their
    // own summaries, not guesses from the parent's historical context.
    for (const { node, parentId } of intervals) {
      const summaryNode = treeSummaries.get(node.id)!;
      const path = paths.get(node.id)!;
      const childPaths = new Map(
        summaryNode.children.map((child) => [child.nodeId, relative(path, paths.get(child.nodeId)!)]),
      );
      const childCards = renderSummaryTree(
        summaryNode.children.map((child) => ({ ...child, children: [] })),
        childPaths,
        excerpts,
      );
      const uncovered = uncoveredByKey.get(node.id) ?? [];
      const warning = uncovered.length
        ? `\n\n## Uncovered turns\n\n${uncovered.map((turn) => `- ${md(turn.title)} (${md(turn.id)})`).join("\n")}`
        : "";
      const aliases = [node.id, ...summaryNode.children.map((child) => child.nodeId)].flatMap((id) => [
        ...sourcesByNode.get(id)!,
      ]);
      const header = sourceHeader(
        { main: sessionPath, ...Object.fromEntries(aliases.map((alias) => [alias, sourceFiles.get(alias)!])) },
        { sessionId, nodeId: node.id },
      );
      const back =
        node.id === foldedRootId
          ? "[Session summary](./index.md)"
          : `[${parentId && parentId !== foldedRootId ? "Parent branch" : "Session summary"}](../index.md)`;
      await atomicWrite(
        join(stage, intervalDocument(path)),
        header +
          `# ${md(summaryNode.title)}\n\n${readings.get(node.id)}${warning}${childCards ? `\n\n## Child branches\n\n${childCards}` : ""}\n\n${back}\n`,
      );
    }
    const pendingNodeIds = [...(options.pendingNodeIds ?? [])];
    const oldSession = await readJson(join(cacheDir, "meta.json"));
    // This is deterministic rendering, not a model call. Compare the rendered
    // text so provenance-only migrations preserve its original generation time.
    const summary = renderSummaryTree(summaryTree, paths, excerpts, sessionTitle);
    const summaryUnchanged = generated === 0 && oldSession?.summary === summary;
    const readySummaries = [...treeSummaries.values()].filter((node) => node.status === "ready");
    const sessionPending = readySummaries.length === 0;
    options.signal?.throwIfAborted();
    // Hash semantic input only: model provenance and capture time do not change
    // the conversation being summarized. Send the complete tree without cuts.
    const overviewHash = hash({
      prompt: SESSION_SUMMARY_PROMPT_VERSION,
      tree: JSON.parse(JSON.stringify(summaryTree, (key, value) => (key === "model" ? undefined : value))),
    });
    let overview = null;
    if (!sessionPending) {
      if (
        oldSession?.overview?.sourceHash === overviewHash &&
        typeof oldSession.overview.text === "string" &&
        oldSession.overview.text.trim()
      ) {
        overview = oldSession.overview;
      } else {
        agent ??= await (options.agent as () => Promise<ArchiveSummarizer>)();
        const text = await summarizeArchiveInput(
          [{ id: sessionId, message: { role: "user", content: JSON.stringify({ summaryTree }), timestamp: 0 } }],
          agent,
          sessionId,
          options.signal,
          "session",
        );
        overview = {
          text,
          sourceHash: overviewHash,
          model: agent.model,
          promptVersion: SESSION_SUMMARY_PROMPT_VERSION,
          generatedAt: new Date().toISOString(),
        };
      }
    }
    options.signal?.throwIfAborted();
    const citedId = overview && /^Source:[ \t]*(.+)$/im.exec(overview.text)?.[1]?.trim();
    const citedPath = citedId && treeSummaries.get(citedId)?.status === "ready" ? paths.get(citedId) : undefined;
    const overviewSourcePath = citedPath === undefined ? undefined : intervalDocument(citedPath).replace(/\\/g, "/");
    const models = [...new Set(readySummaries.flatMap((node) => (node.model ? [node.model] : [])))];
    await json(join(stage, "meta.json"), {
      schemaVersion: 10,
      rootInterval,
      sessionId,
      sessionPath,
      projectPath,
      capturedAt,
      overview,
      overviewSourcePath,
      title: sessionTitle,
      sourceHash: hash(data.entries),
      nodeCount: projection.nodes.length,
      keyNodeCount: intervals.length,
      summaryScope: "session-tree",
      summaryFormat: "routing-tree",
      summaryTree,
      summarySourceNodeIds: readySummaries.map((node) => node.nodeId),
      pendingNodeIds,
      pendingSummaryNodeIds: [...pendingKeys],
      summaryStatus: sessionPending ? "pending" : "ready",
      summaryCoverage: unsummarizedNodes.length ? "partial" : "complete",
      unsummarizedNodes,
      models,
      model: models.length === 1 && readySummaries.every((node) => node.model) ? models[0] : null,
      promptVersion: ARCHIVE_PROMPT_VERSION,
      generatedAt: sessionPending
        ? null
        : summaryUnchanged && oldSession.generatedAt
          ? oldSession.generatedAt
          : new Date().toISOString(),
      summary,
    });
    const coverage = `Coverage: ${coveredNodeIds.size}/${projection.nodes.length} turns summarized.`;
    const uncovered = unsummarizedNodes.length
      ? `\n\n## Uncovered turns\n\n${unsummarizedNodes.map((node) => `- ${md(node.title)} (${md(node.id)})`).join("\n")}`
      : "";
    const finding = overview ? outcomeExcerpt(overview.text) : "Summary pending: no completed intervals.";
    await atomicWrite(
      join(stage, "index.md"),
      sourceHeader(Object.fromEntries(sourceFiles), { sessionId }) +
        `# ${md(sessionTitle)}\n\n${finding}\n\n${coverage}${uncovered}${summary ? `\n\n## Turn history\n\n${summary}` : ""}\n\n[Project index](../index.md)\n`,
    );
    // Serialize publication and navigation; cancellation before publication preserves the old tree.
    await commit(
      projectDir,
      async () => {
        // Re-resolve under the publish lock: a same-titled session that installed
        // while this job generated must not have its directory taken over.
        sessionDir = await resolveSessionDir(
          [...paths.values()].reduce(
            (max, path) => Math.max(max, Buffer.byteLength(join(path, "index.md"))),
            "index.md".length,
          ),
        );
        options.signal?.throwIfAborted();
        const previousDir = (await exists(sessionDir))
          ? sessionDir
          : (await readJson(join(cacheDir, "meta.json")))?.sessionId === sessionId
            ? cacheDir
            : sessionDir;
        if (await exists(previousDir)) await renameArchivePath(previousDir, backup);
        let staged = false;
        const quarantined: Array<[string, string]> = [];
        try {
          await renameArchivePath(stage, sessionDir, options.signal);
          staged = true;
          options.signal?.throwIfAborted();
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
            await renameArchivePath(join(projectDir, entry.name), join(projectDir, name));
            quarantined.push([join(projectDir, entry.name), join(projectDir, name)]);
          }
          await writeProjectIndex(projectDir, projectPath);
          installed = true;
        } catch (error) {
          if (staged) await rm(sessionDir, { recursive: true, force: true });
          for (const [original, quarantine] of quarantined.reverse()) await renameArchivePath(quarantine, original);
          if (await exists(backup)) await renameArchivePath(backup, previousDir);
          throw error;
        }
      },
      options.signal,
    );
    return {
      path: join(sessionDir, "index.md"),
      generated,
      reused,
      nodeCount: intervals.length - pendingKeys.size,
      pendingCount: pendingKeys.size,
      sourceNodeCount: projection.nodes.length,
    };
  } finally {
    try {
      if (releaseSession) {
        try {
          await rm(stage, { recursive: true, force: true });
          if (installed) await rm(backup, { recursive: true, force: true });
        } finally {
          await releaseSession();
        }
      }
    } finally {
      activeSessions.delete(sessionLock);
    }
  }
}
