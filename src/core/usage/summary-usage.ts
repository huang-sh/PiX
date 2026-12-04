import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, open, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Usage } from "@earendil-works/pi-ai";
import { usageRecordsOf, type UsageProjectRef, type UsageSessionInput } from "../../shared/usage.js";
import type { RawSessionEntry } from "../../shared/types.js";
import { canonicalPath } from "../paths.js";

export interface SummaryUsageAttempt {
  provider: string;
  model: string;
  boundaryId: string;
  scope: "interval" | "session";
  status: "completed" | "error" | "aborted";
  usage?: Usage;
}

export const summaryUsagePath = (projectPath: string) => join(projectPath, ".pix", "usage", "summary-usage.jsonl");
const lockfile = createRequire(import.meta.url)("proper-lockfile") as {
  lock(path: string, options: Record<string, unknown>): Promise<() => Promise<void>>;
};

/** Independent of archive publication and live session writers. */
export async function appendSummaryUsage(
  context: {
    projectPath: string;
    sessionPath: string;
    sessionId: string;
    nodeId?: string;
  },
  attempt: SummaryUsageAttempt,
): Promise<void> {
  const path = summaryUsagePath(context.projectPath);
  await mkdir(dirname(path), { recursive: true });
  let release: () => Promise<void>;
  for (;;) {
    try {
      release = await lockfile.lock(path, { realpath: false, stale: 10000, update: 2000 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
      // Received usage must survive contention and abandoned-lock recovery.
      await delay(100);
    }
  }
  try {
    const file = await open(path, "a");
    try {
      // A leading newline isolates any partial last record left by a killed writer.
      await file.writeFile(
        "\n" +
          JSON.stringify({
            type: "usage",
            id: randomUUID(),
            timestamp: new Date().toISOString(),
            kind: attempt.scope === "session" ? "session_summary" : "node_summary",
            ...context,
            ...attempt,
            usageStatus: attempt.usage ? "reported" : "unavailable",
          }) +
          "\n",
      );
      await file.sync();
    } finally {
      await file.close();
    }
  } finally {
    await release();
  }
}

/** Attach reported usage to its original session, including deleted sessions. */
export async function mergeSummaryUsage(sessions: UsageSessionInput[], projectPath: string, project?: UsageProjectRef) {
  let text: string;
  try {
    text = await readFile(summaryUsagePath(projectPath), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const pathKey = (path: string) => {
    const canonical = canonicalPath(path);
    return process.platform === "win32" ? canonical.toLowerCase() : canonical;
  };
  const projectKey = pathKey(projectPath);
  const sessionKey = (path: string, id: string) => JSON.stringify([pathKey(path), id]);
  const bySession = new Map(
    sessions
      .filter((session) => !project || (session.project && pathKey(session.project.path) === projectKey))
      .map((session) => [sessionKey(session.path, session.id), session]),
  );
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    } // Interrupted append.
    if (
      entry?.type !== "usage" ||
      typeof entry.id !== "string" ||
      typeof entry.timestamp !== "string" ||
      typeof entry.sessionId !== "string" ||
      typeof entry.sessionPath !== "string" ||
      typeof entry.projectPath !== "string" ||
      !["reported", "unavailable"].includes(entry.usageStatus) ||
      !["interval", "session"].includes(entry.scope) ||
      !["completed", "error", "aborted"].includes(entry.status)
    )
      continue;
    // The project-local ledger owns attribution. Recorded paths are provenance:
    // renaming the project must not discard its previously reported usage.
    const records = usageRecordsOf([
      { ...entry, usage: entry.usageStatus === "reported" ? entry.usage : {} } as RawSessionEntry,
    ]);
    for (const record of records)
      record.summary = { scope: entry.scope, status: entry.status, reported: entry.usageStatus === "reported" };
    if (!records.length) continue;
    const key = sessionKey(entry.sessionPath, entry.sessionId);
    let session = bySession.get(key);
    if (!session) {
      session = {
        id: entry.sessionId,
        path: entry.sessionPath,
        name: basename(entry.sessionPath, ".jsonl"),
        created: entry.timestamp,
        modified: entry.timestamp,
        messageCount: 0,
        firstMessage: "",
        records: [],
        ...(project ? { project } : {}),
      };
      sessions.push(session);
      bySession.set(key, session);
    }
    session.records.push(...records);
    if (entry.timestamp > session.modified) session.modified = entry.timestamp;
  }
}
