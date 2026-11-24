import { readdirSync, existsSync, statSync } from "node:fs";
import { join, basename, sep } from "node:path";
import { canonicalPath, pixieSessionDirs } from "./paths.js";
import { debugLog } from "./debug-log.js";
import {
  aggregateUsage,
  dedupeUsageRecords,
  estimateUsageCosts,
  usageRecordsOf,
  type UsageOverview,
  type UsageFilters,
  type UsageProjectRef,
  type UsageRange,
  type UsageSessionInput,
} from "../shared/usage.js";
import { loadPricingTable, pricingResolver } from "./usage-pricing.js";
import { usageScanCache } from "./usage-scan-cache.js";
import { mergeSummaryUsage } from "./summary-usage.js";

const usageMessageText = (message: any): string => {
  const content = message?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content)
    ? content
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join(" ")
    : "";
};

/** Reduces one open session manager to the identity + billed events aggregateUsage takes. */
function sessionUsage(
  manager: any,
  path: string,
  modified: string,
  project?: UsageProjectRef,
): UsageSessionInput {
  const header = manager.getHeader(),
    entries = manager.getEntries();
  const firstUser = usageMessageText(
    entries.find((e: any) => e.type === "message" && e.message?.role === "user")?.message,
  );
  const name = manager.getSessionName();
  const clip = (s: string, n: number) => {
    const c = s.replace(/\s+/g, " ").trim();
    return c.length > n ? `${c.slice(0, n - 1)}…` : c;
  };
  return {
    id: String(header?.id ?? basename(path)),
    path,
    ...(typeof name === "string" && name.trim() ? { name: name.trim() } : {}),
    created: String(header?.timestamp ?? entries[0]?.timestamp ?? modified),
    modified,
    messageCount: entries.filter((e: any) => e.type === "message").length,
    firstMessage: clip(firstUser, 120),
    records: usageRecordsOf(entries),
    ...(project ? { project } : {}),
  };
}

/** Safety valve for pathological trees; real projects stay far below this. */
const MAX_SESSION_FILES_PER_DIR = 5000;

/** Every .jsonl under a session directory, top level first, sidecars after.
 *  .pix-tree holds the graph model's worker/branch sessions; .pix-graph is
 *  its orphaned predecessor (a "<session>.jsonl.pix-graph" sibling) and stays
 *  out of the accounting. */
function sessionFilesUnder(root: string): string[] {
  const files: string[] = [];
  const queue: string[] = [root];
  while (queue.length && files.length < MAX_SESSION_FILES_PER_DIR) {
    const dir = queue.shift()!;
    for (const name of readdirSync(dir).sort()) {
      if (name.endsWith(".pix-graph")) continue;
      const path = join(dir, name);
      try {
        if (statSync(path).isDirectory()) queue.push(path);
        else if (name.endsWith(".jsonl")) files.push(path);
      } catch { /* vanished between listing and stat */ }
    }
  }
  return files;
}

/**
 * Whether a session file belongs to Pixie's own workspace. Pixie sessions
 * share the profile's sessions root with project sessions, so a custom
 * sessionDir can sweep them into a project's scan; the tag routes their
 * usage into the Pixie agent row instead of the project's.
 */
function isPixieSessionPath(path: string): boolean {
  const file = canonicalPath(path);
  const lower = process.platform === "win32";
  return pixieSessionDirs().some(dir => {
    const root = canonicalPath(dir);
    const name = (p: string) => (lower ? p.toLowerCase() : p);
    return name(file) === name(root) || name(file).startsWith(name(root) + sep);
  });
}

/** The cache holds parsed usage. The file path determines the agent tag on every read. */
function cachedSessionUsage(
  pi: any,
  path: string,
  dir: string,
  cwd: string,
  project: UsageProjectRef | undefined,
): UsageSessionInput {
  const stat = statSync(path);
  const withAgent = (session: UsageSessionInput): UsageSessionInput =>
    isPixieSessionPath(path) ? { ...session, agent: "pixie" } : session;
  const cached = usageScanCache.get(path, stat, project);
  if (cached) return withAgent(cached);
  usageScanCache.set(
    path,
    stat,
    sessionUsage(pi.SessionManager.open(path, dir, cwd), path, stat.mtime.toISOString(), project),
  );
  return withAgent(usageScanCache.get(path, stat, project)!);
}

export async function scanSessionUsage(pi: any, cwd: string, dir: string, range: UsageRange,
  unbilledProviders: readonly string[], scans: Array<{ project?: UsageProjectRef; dir: string }> | undefined,
  filters: UsageFilters): Promise<UsageOverview> {
  const pricing = loadPricingTable();
  const targets = scans?.length ? scans : [{ dir }];
  const sessions: UsageSessionInput[] = [];
  const seenDirs = new Set<string>();
  for (const target of targets) {
    const root = canonicalPath(target.dir);
    // Shared session directories keep the first (current) project's attribution.
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    if (seenDirs.has(key) || !existsSync(root)) continue;
    seenDirs.add(key);
    // The graph model gives every branch and worker its own session file
    // under .pix-graph/.pix-tree sidecar directories, so the scan walks the
    // whole tree — copied prefixes are deduped by entry id afterwards.
    for (const path of sessionFilesUnder(root)) {
      try {
        sessions.push(cachedSessionUsage(pi, path, target.dir, cwd, target.project));
      } catch (e) { debugLog("pi-runtime: usage scan", e); }
    }
  }
  const usageProjects = new Map<string, UsageProjectRef | undefined>();
  if (!scans?.length) usageProjects.set(cwd, undefined);
  for (const target of targets) if (target.project) usageProjects.set(target.project.path, target.project);
  for (const [path, project] of usageProjects) await mergeSummaryUsage(sessions, path, project);
  const table = await pricing;
  // Forks, branch exports, and imports copy entries between files with ids
  // intact; the copies would bill twice without this pass.
  dedupeUsageRecords(sessions);
  estimateUsageCosts(sessions, pricingResolver(table), new Set(unbilledProviders));
  return aggregateUsage(sessions, range, new Date(), filters);
}
