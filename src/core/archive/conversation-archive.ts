import { stringify as toYaml } from "yaml";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { type SessionData } from "../session/session-codec.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextEditEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { projectSessionGraph } from "../../shared/session.js";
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
      ...(target ? { canvasId: target.sessionId } : {}),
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
  status: "ready" | "pending" | "indexed";
  children: SummaryNode[];
}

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

interface IntervalPage {
  node: SummaryNode;
  turns: { id: string; title: string }[];
  uncovered: { id: string; title: string }[];
  evidence?: Map<string, string>;
  depth: number;
  file: string;
  aliases: Set<string>;
  body: string;
  finding: string;
}

const sessionLink = (page: IntervalPage) =>
  page.evidence ? "[Session index](../index.md)" : "[Session summary](../index.md)";
const nodeLink = (page: IntervalPage, prefix = ".", title = page.node.title) =>
  `[${md(title)}](${prefix}/${href(page.file)})`;

function renderNode(page: IntervalPage, pages: Map<string, IntervalPage>) {
  const { node, body } = page;
  const included = page.evidence
    ? [
        "## Original messages",
        "",
        "Use `read_jsonl` with `path` from `source_jsonl` and `entry_id` as `entryId`.",
        "",
        ...[...page.turns, ...page.uncovered].map(
          (turn) => `- ${md(turn.title)} (${nodeIdCell(turn.id)}) — ${page.evidence!.get(turn.id)}`,
        ),
      ].join("\n")
    : page.turns.length > 1
      ? "## Included turns\n\n" + page.turns.map((turn) => "- " + md(turn.title)).join("\n")
      : "";
  const links = [sessionLink(page)];
  if (node.parentId) links.unshift(`Parent branch: ${nodeLink(pages.get(node.parentId)!)}`);
  const children = node.children.map((child) => {
    const target = pages.get(child.nodeId)!;
    return `- ${nodeLink(target)}${target.finding ? " — " + target.finding : ""}`;
  });
  if (!children.length) links.unshift(`[Path history](../paths/${href(page.file)})`);
  return (
    [
      "# " + md(node.title),
      body,
      included,
      children.length && "## Child branches\n\n" + children.join("\n"),
      links.join(" · "),
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}

const nodeIdCell = (id: string) => (/[\r\n`|]/.test(id) ? md(id) : `\`${id}\``);

function renderPath(leaf: IntervalPage, pages: Map<string, IntervalPage>) {
  const rows = [...leaf.uncovered]
    .reverse()
    .map(
      (turn) =>
        `${leaf.evidence ? nodeLink(leaf, "../nodes", turn.title) : md(turn.title)} (not summarized) | ${nodeIdCell(turn.id)} | ${leaf.evidence?.get(turn.id) ?? ""}`,
    );
  const count = leaf.depth + 1 + rows.length;
  const aliases = new Set<string>();
  let current: IntervalPage | undefined = leaf;
  let next: IntervalPage | undefined;
  let branchStart: IntervalPage | undefined;
  while (current) {
    const node: SummaryNode = current.node;
    if (node.children.length > 1) {
      branchStart ??= next;
      // Indexed paths share the earlier history via the fork page. Repeating every
      // ancestor and sibling in every leaf would make the archive quadratic.
      if (leaf.evidence) {
        rows.push(`${nodeLink(current, "../nodes")} | ${nodeIdCell(node.nodeId)} | Shared history and branches`);
        break;
      }
    }
    for (const alias of current.aliases) aliases.add(alias);
    const other = node.children
      .filter((child) => child.nodeId !== next?.node.nodeId)
      .map((child) => nodeLink(pages.get(child.nodeId)!, "../nodes"));
    for (const turn of [...current.turns].reverse()) {
      const status = node.status === "ready" ? "" : ` (${node.status})`;
      rows.push(
        `${nodeLink(current, "../nodes", turn.title)}${status} | ${nodeIdCell(turn.id)} | ${current.evidence?.get(turn.id) ?? (turn.id === node.nodeId ? other.join(" · ") : "")}`,
      );
    }
    next = current;
    current = node.parentId ? pages.get(node.parentId)! : undefined;
  }
  const start = branchStart?.node.title;
  const label = md(start && start !== leaf.node.title ? `${start} › ${leaf.node.title}` : leaf.node.title);
  return {
    aliases,
    indexRow: `| [${label}](./paths/${href(leaf.file)}) | ${count} | ${leaf.finding} |`,
    markdown: [
      "# " + label,
      "",
      sessionLink(leaf),
      "",
      "## Path history",
      "",
      leaf.evidence
        ? "| Turn | Latest first | node_id | Original messages (read_jsonl) |"
        : "| Turn | Latest first | node_id | Other branches |",
      "| ---: | --- | --- | --- |",
      ...rows.map((row, i) => `| ${count - i} | ${row} |`),
      "",
    ].join("\n"),
  };
}

function outcomeExcerpt(text: string): string {
  const outcome = /^Outcome:[ \t]*(.+)$/im.exec(text)?.[1] ?? branchExcerpt(intervalSections(text));
  const line = [...outcome.trim()];
  return line.length ? md(line.slice(0, 280).join("") + (line.length > 280 ? "…" : "")) : "Summary unavailable.";
}

function sessionCard(meta: any, directory: string): string {
  const rows = [
    meta.summaryStatus === "indexed"
      ? `Indexed ${meta.nodeCount} ${meta.nodeCount === 1 ? "turn" : "turns"}.`
      : outcomeExcerpt(typeof meta.overview?.text === "string" ? meta.overview.text : ""),
  ];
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
const segment = (id: string) => hash(id).slice(0, 20);
const md = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}\[\]<>#|]/g, "\\$&");
const nameSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Truncate on grapheme boundaries so emoji and combining marks never split. */
const truncateName = (value: string, maxBytes = 96) => {
  let units = 0,
    bytes = 0,
    out = "";
  for (const { segment } of nameSegmenter.segment(value)) {
    const segUnits = [...segment].length,
      segBytes = Buffer.byteLength(segment);
    if (units + segUnits > 40 || bytes + segBytes > Math.min(maxBytes, 96)) break;
    out += segment;
    units += segUnits;
    bytes += segBytes;
  }
  return out;
};
const archiveName = (name: string, fallback: string, maxBytes?: number) => {
  const text = truncateName(
    name
      .normalize("NFKC")
      // Control characters and Windows-illegal characters never reach the path.
      .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[ .]+/, "")
      .replace(/[ .]+$/, ""),
    maxBytes,
  ).replace(/[ .]+$/, "");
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
const archiveSessionIdDirectory = (id: string) =>
  id
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "-")
    .replace(/^[. -]+/, "")
    .replace(/[. -]+$/, "") || segment(id);

/** Freshest capture wins; directory name order breaks ties deterministically. */
const captureTime = (meta: unknown) =>
  Date.parse(String((meta as { capturedAt?: unknown } | null)?.capturedAt ?? "")) || 0;
// Atomic writes append a UUID and .tmp; reserve those bytes before model calls.
const platformPathLimit = () =>
  (process.platform === "win32" ? 240 : process.platform === "darwin" ? 1000 : 4000) -
  ".00000000-0000-0000-0000-000000000000.tmp".length;
const pagePrefixBytes = Math.max("nodes/".length, "paths/".length);
const compactPageBytes = pagePrefixBytes + segment("").length + ".md".length;
const validName = (name: string) =>
  Buffer.byteLength(name) <= 255 && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);

async function fitArchiveNames(root: string, projectPath: string, sessionTitle: string, sessionId: string) {
  const stageName = `.pending-${segment(sessionId)}`;
  const sessionNames = [archiveName(sessionTitle, "session"), archiveSessionIdDirectory(sessionId), segment(sessionId)];
  const maxPrefix = platformPathLimit() - 1 - compactPageBytes;
  const candidates = [];
  for (const projectDirName of archiveProjectDirectories(projectPath)) {
    if (!validName(projectDirName) || Buffer.byteLength(join(root, projectDirName, stageName)) > maxPrefix) continue;
    const sessionDirName = sessionNames.find(
      (name) => validName(name) && Buffer.byteLength(join(root, projectDirName, name)) <= maxPrefix,
    );
    if (sessionDirName) candidates.push({ projectDir: join(root, projectDirName), sessionDirName });
  }
  const [preferred, compact] = candidates;
  if (!preferred) throw new Error("Project exceeds the archive path length limit. Move the project to a shorter path.");
  if (
    compact &&
    (await hasSessionArchive(compact.projectDir, sessionId)) &&
    !(await hasSessionArchive(preferred.projectDir, sessionId))
  )
    return compact;
  return preferred;
}

async function hasSessionArchive(projectDir: string, sessionId: string) {
  if (!(await exists(projectDir))) return false;
  const backup = `.previous-${segment(sessionId)}`;
  for (const entry of await readdir(projectDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === backup) return true;
    if (entry.name.startsWith(".")) continue;
    const meta = await readJson(join(projectDir, entry.name, "meta.json"));
    if (meta?.sessionId === sessionId) return true;
  }
  return false;
}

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
const json = (path: string, value: unknown, compact = false) =>
  atomicWrite(path, JSON.stringify(value, null, compact ? 0 : 2) + "\n");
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
  const sessions = [...rows.values()]
    .sort((a, b) => captureTime(b.meta) - captureTime(a.meta) || a.name.localeCompare(b.name))
    .map(({ name, meta }) => {
      const raw = meta as { title?: unknown; sessionPath?: unknown; sessionId: string };
      const title = typeof raw.title === "string" && raw.title.trim() ? raw.title : name;
      return {
        name,
        title,
        canvasId: raw.sessionId,
        path: typeof raw.sessionPath === "string" ? raw.sessionPath : undefined,
        card: sessionCard(meta, name),
      };
    });
  await atomicWrite(join(projectDir, "index.md"), projectIndexMarkdown(basename(projectPath), sessions));
}

interface IndexSession {
  canvasId?: string;
  name: string;
  title: string;
  path?: string;
  card: string;
}

export function projectIndexMarkdown(project: string, sessions: IndexSession[]) {
  const sources = sessions.flatMap((session) => (session.path ? [session.path] : []));
  const header = sourceHeader(sources) + `# ${md(project)}\n\n${sessions.length} archived sessions.\n\n`;
  const cards = sessions.map(
    ({ name, title, card, canvasId }) =>
      `- [${md(title)}](./${href(name)}/index.md)${canvasId ? ` canvasId: ${JSON.stringify(canvasId)}` : ""}\n\n${card
        .split("\n")
        .map((line) => "  > " + line)
        .join("\n")}`,
  );
  if (sessions.length <= 4) return header + cards.join("\n\n") + "\n";

  const compact = (text: string, size: number) => {
    const chars = [...text.replace(/[\s\p{Cc}]+/gu, " ").trim()];
    return chars.length > size ? chars.slice(0, size).join("") + "…" : chars.join("");
  };
  const pageSize = 12;
  const pages = Math.ceil(sessions.length / pageSize);
  const recent = 3;
  const guide = ["---", "session_guide: |"];
  const directoryEnd = guide.length + recent + 1 + pages;
  const firstPage = directoryEnd + 1;
  const rest = header.slice("---\n".length);
  let line = directoryEnd + sessions.length + rest.split("\n").length;
  const entries = sessions.map(({ title, card, canvasId }, i) => {
    const lines = cards[i]!.split("\n").length;
    const partial = card.includes("\nCoverage") ? " [partial]" : "";
    const topic = compact(title, 32);
    const finding = compact(card.split("\n")[0]!, 54);
    const row = `card offset=${line} limit=${lines} | ${topic}${partial} | ${finding}${canvasId ? ` | canvasId: ${JSON.stringify(canvasId)}` : ""}`;
    line += lines + 1;
    return { topic, row };
  });
  guide.push(
    ...entries.slice(0, recent).map((entry) => "  Recent " + entry.row),
    `  Title pages, directory ends at line ${directoryEnd}`,
  );
  const collator = new Intl.Collator("zh", { numeric: true });
  entries.sort((a, b) => collator.compare(a.topic, b.topic));
  for (let i = 0; i < entries.length; i += pageSize) {
    const group = entries.slice(i, i + pageSize);
    guide.push(`  offset=${firstPage + i} limit=${group.length} | ${group[0]!.topic} … ${group.at(-1)!.topic}`);
  }
  guide.push(...entries.map((entry) => "  " + entry.row));
  return guide.join("\n") + "\n" + rest + cards.join("\n\n") + "\n";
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

function originalMessages(
  turns: ReturnType<typeof nodeMetadata>[],
  entries: ReadonlyMap<string, RawSessionEntry>,
  aliases: Set<string>,
  origins?: ReadonlyMap<string, ArchiveEntrySource>,
) {
  const cite = (id: string) => {
    const { source, entryId } = origins?.get(id) ?? { source: "main", entryId: id };
    aliases.add(source);
    return nodeIdCell(`source=${JSON.stringify(source)} entry_id=${JSON.stringify(entryId)}`);
  };
  return new Map(
    turns.map((turn) => {
      // The leaf can be a footer or another non-message record. Only cite
      // physical messages supported by exact JSONL lookup.
      const ids = [`user ${cite(turn.userEntryId)}`];
      for (const id of [...turn.sourceEntryIds].reverse()) {
        const entry = entries.get(id);
        const role = entry?.type === "message" && (entry.message as { role?: string } | undefined)?.role;
        if (role === "assistant" || role === "toolResult") {
          ids.push(`${role} ${cite(id)}`);
          break;
        }
      }
      return [turn.id, ids.join(" · ")];
    }),
  );
}

const intervalSource = (parentId: string | null, nodeId: string, messages: ArchiveMessage[]) => ({
  scope: "branch-interval",
  parentId,
  nodeId,
  messages,
  prompt: ARCHIVE_PROMPT_VERSION,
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
        interval.push(parent);
        parentId = parent.parentId;
      }
      return { node, parentId, interval: interval.reverse() };
    });
}

export async function archiveConversationTree(options: {
  root: string;
  projectPath: string;
  sessionPath: string;
  data: SessionData;
  agent?: ArchiveSummarizer | (() => Promise<ArchiveSummarizer>);
  signal?: AbortSignal;
  pendingNodeIds?: ReadonlySet<string>;
  branchSources?: { files: ReadonlyMap<string, string>; entries: ReadonlyMap<string, ArchiveEntrySource> };
}) {
  const { root, projectPath, sessionPath, data } = options;
  const { agent: summarizer } = options;
  let agent: ArchiveSummarizer | undefined;
  const resolveAgent =
    summarizer && (async () => (agent ??= typeof summarizer === "function" ? await summarizer() : summarizer));
  const sessionId = String(data.header.id);
  const projection = projectSessionGraph(data.entries);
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
  const boundaries = archiveIntervals(projection.nodes, (node) => {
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
  const { projectDir, sessionDirName } = await fitArchiveNames(root, projectPath, sessionTitle, sessionId);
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
  const resolveSessionDir = async (pageBytes = compactPageBytes) => {
    const fits = (name: string) =>
      validName(name) && Buffer.byteLength(join(projectDir, name)) + 1 + pageBytes <= platformPathLimit();
    const base = join(projectDir, sessionDirName);
    if (fits(sessionDirName) && !(await occupiedByAnother(base))) return base;
    const suffix = archiveSessionIdDirectory(sessionId);
    const shortId = segment(sessionId);
    for (let n = 1; ; n++) {
      const counter = n === 1 ? "" : `--${n}`;
      const name =
        [`${sessionDirName}--${suffix}${counter}`, `${sessionDirName}--${shortId}${counter}`].find(fits) ??
        `${shortId}${counter}`;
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
    const needsMove = (await exists(sessionDir))
      ? await exists(backup)
      : await hasSessionArchive(projectDir, sessionId);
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
    const previousSummaries = new Map<string, Awaited<ReturnType<typeof readJson>>>();
    const oldSession = await readJson(join(cacheDir, "meta.json"));
    if (Array.isArray(oldSession?.intervals)) {
      for (const meta of oldSession.intervals)
        if (typeof meta?.nodeId === "string") previousSummaries.set(meta.nodeId, meta);
    } else if (await exists(cacheDir)) {
      const readLegacy = async (dir: string, document: any): Promise<void> => {
        const meta = document?.rootInterval ?? document;
        if (typeof meta?.nodeId === "string") previousSummaries.set(meta.nodeId, meta);
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const child = join(dir, entry.name);
          await readLegacy(child, await readJson(join(child, "meta.json")));
        }
      };
      await readLegacy(cacheDir, oldSession);
    }
    const intervals: Array<(typeof boundaries)[number] & { messages: ArchiveMessage[]; prefix?: ArchivePrefix }> = [];
    for (const boundary of boundaries) {
      options.signal?.throwIfAborted();
      const { node, parentId, interval } = boundary;
      const previous = interval
        .slice(0, -1)
        .reverse()
        .map((turn) => previousSummaries.get(turn.id))
        .find(
          (meta) =>
            meta?.summaryStatus === "ready" &&
            meta.parentId === parentId &&
            typeof meta.summary === "string" &&
            meta.summary.trim(),
        );
      // A new structural index needs neither message projection nor the SDK.
      const messages =
        resolveAgent || previous || previousSummaries.get(node.id)?.summary
          ? await transcript(
              entriesById,
              interval.flatMap((turn) => turn.rawEntryIds),
              node.leafEntryId,
              options.branchSources?.entries,
            )
          : [];
      const length = previous?.summarySourceEntryIds?.length;
      const extendsPrevious =
        Number.isInteger(length) &&
        length > 0 &&
        length < messages.length &&
        previous.sourceHash === hash(intervalSource(parentId, previous.nodeId, messages.slice(0, length)));
      const prefix = extendsPrevious ? { summary: previous.summary, messages: messages.slice(0, length) } : undefined;
      // Keep a verified earlier summary on its own page as the tail moves.
      // A manual refresh folds the same prefix into the new interval instead.
      if (prefix && !resolveAgent) {
        const split = interval.findIndex((turn) => turn.id === previous.nodeId) + 1;
        const tip = interval[split - 1]!;
        const rest = interval.slice(split);
        if (messages[length]!.id === rest[0]!.userEntryId) {
          intervals.push({ node: tip, parentId, interval: interval.slice(0, split), messages: prefix.messages });
          intervals.push({ node, parentId: tip.id, interval: rest, messages: messages.slice(length) });
          continue;
        }
      }
      intervals.push({ ...boundary, messages, prefix });
    }
    const pendingKeys = new Set(
      intervals
        .filter(({ interval }) => interval.some((node) => options.pendingNodeIds?.has(node.id)))
        .map(({ node }) => node.id),
    );
    const assignedNodeIds = new Set(intervals.flatMap(({ interval }) => interval.map((node) => node.id)));
    const children = new Map(intervals.map(({ node }) => [node.id, [] as string[]]));
    for (const { node, parentId } of intervals) {
      if (parentId) children.get(parentId)!.push(node.id);
    }
    const owners = new Map<string, string>();
    const uncoveredByKey = new Map<string, ReturnType<typeof nodeMetadata>[]>();
    for (const node of [...projection.nodes].sort((a, b) => a.depth - b.depth)) {
      const owner = children.has(node.id) ? node.id : owners.get(node.parentId!)!;
      owners.set(node.id, owner);
      if (!assignedNodeIds.has(node.id)) {
        const uncovered = uncoveredByKey.get(owner) ?? [];
        uncovered.push(nodeMetadata(node));
        uncoveredByKey.set(owner, uncovered);
      }
    }
    await mkdir(join(stage, "nodes"), { recursive: true });
    await mkdir(join(stage, "paths"), { recursive: true });
    const titleBudget =
      platformPathLimit() -
      Math.max(Buffer.byteLength(stage), Buffer.byteLength(sessionDir)) -
      1 -
      compactPageBytes -
      "--".length;
    let pageBytes = compactPageBytes;
    let generated = 0,
      reused = 0;
    const pages = new Map<string, IntervalPage>();
    const summaryTree: SummaryNode[] = [];
    const intervalMetadata = [];
    const capturedAt = new Date().toISOString();
    const coveredNodeIds = new Set<string>();
    for (const { node, parentId, interval, messages, prefix } of intervals) {
      options.signal?.throwIfAborted();
      const childIds = children.get(node.id)!;
      const aliases = new Set(messages.map((entry) => entry.origin?.source ?? "main"));
      for (const turn of [...interval, ...(uncoveredByKey.get(node.id) ?? [])]) {
        const id = turn.userEntryId;
        aliases.add(options.branchSources?.entries.get(id)?.source ?? "main");
      }
      const source = intervalSource(parentId, node.id, messages);
      const sourceHash = hash(source);
      const old = previousSummaries.get(node.id);
      // Accept existing model-keyed caches using their original model, then migrate
      // to the content fingerprint without spending tokens on unchanged summaries.
      const cached =
        (old?.summaryStatus === undefined || old.summaryStatus === "ready") &&
        (old?.sourceHash === sourceHash ||
          (typeof old?.model === "string" && old.sourceHash === hash({ ...source, model: old.model }))) &&
        typeof old?.summary === "string" &&
        old.summary.trim();
      const pending = pendingKeys.has(node.id);
      let text = "";
      let model: string | null = null;
      if (!pending && cached) {
        text = old.summary;
        model = old.model ?? null;
        reused++;
      } else if (!pending && resolveAgent) {
        const agent = await resolveAgent();
        text = await summarizeArchiveInput(
          prefix ? messages.slice(prefix.messages.length) : messages,
          agent,
          node.leafEntryId,
          options.signal,
          "interval",
          prefix,
        );
        model = agent.model;
        generated++;
      }
      const status = pending ? "pending" : text ? "ready" : "indexed";
      if (status === "ready") for (const turn of interval) coveredNodeIds.add(turn.id);
      const summaryNode: SummaryNode = {
        nodeId: node.id,
        parentId,
        title: node.label || node.title,
        timestamp: node.timestamp,
        summary: text,
        model,
        status,
        children: [],
      };
      const short = resolveAgent ? shortTurn(messages, summaryNode.title) : undefined;
      const waiting = "Summary pending: running turn.";
      const sections = intervalSections(text);
      const title = archiveName(summaryNode.title, "", titleBudget);
      const file = `${title && validName(title) ? title + "--" : ""}${segment(node.id)}.md`;
      const nodePath = "nodes/" + file;
      pageBytes = Math.max(pageBytes, pagePrefixBytes + Buffer.byteLength(file));
      const finding = pending
        ? waiting
        : status === "indexed"
          ? "Indexed"
          : (short?.excerpt ?? branchExcerpt(sections));
      const chars = [...finding];
      const uncovered = uncoveredByKey.get(node.id) ?? [];
      const reading = pending
        ? waiting
        : (short?.body ??
          sections
            .map((part) => [part.heading, part.lines.join("\n").replace(/^\n+|\n+$/g, "")].filter(Boolean).join("\n"))
            .join("\n\n"));
      const warning =
        resolveAgent && uncovered.length
          ? `\n\n## Uncovered turns\n\n${uncovered.map((turn) => `- ${md(turn.title)} (${md(turn.id)})`).join("\n")}`
          : "";
      const turns = interval.map(nodeMetadata);
      pages.set(node.id, {
        turns,
        uncovered,
        depth: node.depth,
        evidence: resolveAgent
          ? undefined
          : originalMessages([...turns, ...uncovered], entriesById, aliases, options.branchSources?.entries),
        node: summaryNode,
        aliases,
        file,
        body: reading + warning,
        finding:
          finding !== summaryNode.title ? md(chars.slice(0, 160).join("") + (chars.length > 160 ? "…" : "")) : "",
      });
      if (parentId) pages.get(parentId)!.node.children.push(summaryNode);
      else summaryTree.push(summaryNode);
      intervalMetadata.push({
        nodePath,
        pathPage: childIds.length ? undefined : "paths/" + file,
        schemaVersion: 4,
        nodeId: node.id,
        title: summaryNode.title,
        userEntryId: node.userEntryId,
        parentId,
        originalParentId: node.parentId,
        childIds,
        summaryScope: "branch-interval",
        fromNodeId: parentId,
        fromInclusive: false,
        toNodeId: node.id,
        toInclusive: true,
        segmentNodeIds: interval.map((owner) => owner.id),
        nodes: turns,
        unsummarizedNodes: status === "ready" ? uncovered : [...turns, ...uncovered],
        summaryStatus: status,
        summarySourceEntryIds: status === "ready" ? messages.map((message) => message.id) : [],
        sourceHash: status === "indexed" ? null : sourceHash,
        promptVersion: ARCHIVE_PROMPT_VERSION,
        model,
        timestamp: node.timestamp,
        generatedAt: status !== "ready" ? null : cached ? old.generatedAt : new Date().toISOString(),
        summary: text,
      });
    }
    const header = (aliases: Iterable<string>, nodeId: string) =>
      sourceHeader(
        { main: sessionPath, ...Object.fromEntries(Array.from(aliases, (alias) => [alias, sourceFiles.get(alias)!])) },
        { sessionId, nodeId },
      );
    const rows: string[] = [];
    for (const page of pages.values()) {
      options.signal?.throwIfAborted();
      const { node, file } = page;
      const aliases = [...page.aliases, ...node.children.flatMap((child) => [...pages.get(child.nodeId)!.aliases])];
      await atomicWrite(join(stage, "nodes", file), header(aliases, node.nodeId) + renderNode(page, pages));
      if (node.children.length) continue;
      const path = renderPath(page, pages);
      rows.push(path.indexRow);
      await atomicWrite(join(stage, "paths", file), header(path.aliases, node.nodeId) + path.markdown);
    }
    const pendingNodeIds = [...(options.pendingNodeIds ?? [])];
    const unsummarizedNodes = projection.nodes.filter((node) => !coveredNodeIds.has(node.id)).map(nodeMetadata);
    // This is deterministic rendering, not a model call. Compare the rendered
    // text so provenance-only migrations preserve its original generation time.
    const summary = rows.length
      ? ["| Path | Turns | Latest finding |", "| --- | ---: | --- |", ...rows].join("\n")
      : "";
    const summaryUnchanged = generated === 0 && oldSession?.summary === summary;
    const readySummaries = intervalMetadata.filter((meta) => meta.summaryStatus === "ready");
    options.signal?.throwIfAborted();
    // Hash semantic input only: model provenance and capture time do not change
    // the conversation being summarized. Send the complete tree without cuts.
    let overview = null;
    if (readySummaries.length) {
      const overviewHash = hash({
        prompt: SESSION_SUMMARY_PROMPT_VERSION,
        tree: JSON.parse(JSON.stringify(summaryTree, (key, value) => (key === "model" ? undefined : value))),
      });
      if (
        oldSession?.overview?.sourceHash === overviewHash &&
        typeof oldSession.overview.text === "string" &&
        oldSession.overview.text.trim()
      ) {
        overview = oldSession.overview;
      } else if (resolveAgent) {
        const agent = await resolveAgent();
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
    const cited = citedId ? pages.get(citedId) : undefined;
    const overviewSourcePath = cited?.node.status === "ready" ? "nodes/" + cited.file : undefined;
    const models = [...new Set(readySummaries.flatMap((node) => (node.model ? [node.model] : [])))];
    const indexed = !resolveAgent && !overview && (!intervals.length || intervals.length > pendingKeys.size);
    const metadata = {
      schemaVersion: 11,
      intervals: intervalMetadata,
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
      summaryFormat: "path-index",
      summaryTree,
      summarySourceNodeIds: readySummaries.map((node) => node.nodeId),
      pendingNodeIds,
      pendingSummaryNodeIds: [...pendingKeys],
      summaryStatus: overview ? "ready" : indexed ? "indexed" : "pending",
      summaryCoverage: unsummarizedNodes.length ? "partial" : "complete",
      unsummarizedNodes,
      models,
      model: models.length === 1 && readySummaries.every((node) => node.model) ? models[0] : null,
      promptVersion: ARCHIVE_PROMPT_VERSION,
      generatedAt: !overview
        ? null
        : (!resolveAgent || summaryUnchanged) && oldSession.generatedAt
          ? oldSession.generatedAt
          : new Date().toISOString(),
      summary,
    };
    // Pretty-printing a deeply nested summary tree would add quadratic whitespace.
    await json(join(stage, "meta.json"), metadata, !resolveAgent);
    const coverage = `Coverage: ${coveredNodeIds.size}/${projection.nodes.length} turns summarized.`;
    const uncovered =
      (resolveAgent || overview) && unsummarizedNodes.length
        ? `\n\n## Uncovered turns\n\n${unsummarizedNodes.map((node) => `- ${md(node.title)} (${md(node.id)})`).join("\n")}`
        : "";
    const finding = overview
      ? outcomeExcerpt(overview.text)
      : indexed
        ? "Conversation index"
        : "Summary pending: no completed intervals.";
    await atomicWrite(
      join(stage, "index.md"),
      sourceHeader(Object.fromEntries(sourceFiles), { sessionId }) +
        `# ${md(sessionTitle)}\n\n${finding}\n\n${coverage}${summary ? `\n\n## Exploration paths\n\n${summary}` : ""}${uncovered}\n\n[Project index](../index.md)\n`,
    );
    // Serialize publication and navigation; cancellation before publication preserves the old tree.
    await commit(
      projectDir,
      async () => {
        // Re-resolve under the publish lock: a same-titled session that installed
        // while this job generated must not have its directory taken over.
        sessionDir = await resolveSessionDir(pageBytes);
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
