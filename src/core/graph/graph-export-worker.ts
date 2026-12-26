import { parentPort, workerData } from "node:worker_threads";
import { linkSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { GraphFiles, type BranchRecord } from "./graph-files.js";
import { durableWrite } from "../durable-write.js";
import { encodeSession, parseStrict, samePersistedValue, type SessionData } from "../session/session-codec.js";
import { exportSubtree } from "./graph-export.js";
import { copyFileChangeSnapshots } from "../agent/file-changes.js";
import { debugLog } from "../debug-log.js";
import { exportSessionHtml, loadPiSdk } from "../agent/pi-sdk.js";
import { pixAgentDir } from "../paths.js";

async function run() {
  const { main, data, branches, leafId, outputPath, html, rootEntryId, targetLeafId, exportTitle } = workerData as {
    main: string;
    data: SessionData;
    branches: Array<{ record: BranchRecord; data: SessionData }>;
    leafId: string | null;
    outputPath: string;
    html: boolean;
    rootEntryId?: string;
    targetLeafId?: string;
    exportTitle?: string;
  };
  // All inputs are cloned by worker_threads at dispatch. Never read a changing
  // live source or mutate the graph's files, locks, cursors, or runtime.
  // File-change snapshots are the exception: each is settled before the entry
  // referencing it is appended, so reading them from the live graph cannot race.
  const graph = new GraphFiles(main);
  const sources = new Map<string, SessionData>();
  for (const branch of branches) {
    graph.records.set(branch.record.id, branch.record);
    sources.set(branch.record.id, branch.data);
  }
  const result = graph.candidate(data, sources);
  const pi = await loadPiSdk(pixAgentDir());
  let exported = result;
  let outputLeaf = leafId;
  if (rootEntryId != null) {
    exported = exportSubtree(result, rootEntryId);
    outputLeaf = exported.entries.at(-1)?.id ?? null;
  } else if (targetLeafId != null) {
    // The SDK also carries bookmarks edited from other tips of the graph.
    const manager = pi.SessionManager.inMemory(String(result.header.cwd), undefined, [
      result.header,
      ...result.entries,
    ]);
    manager.createBranchedSession(targetLeafId);
    exported = { header: manager.getHeader(), entries: manager.getEntries() };
    outputLeaf = manager.getLeafId();
    parseStrict(encodeSession(exported));
    if (
      !samePersistedValue(
        pi.buildSessionContext(result.entries, targetLeafId),
        pi.buildSessionContext(exported.entries, outputLeaf),
      )
    )
      throw new Error("Export changed the branch context");
  } else {
    for (const { record, data: source } of branches) {
      const sourceLeaf = source.entries.at(-1)?.id;
      if (
        sourceLeaf &&
        !samePersistedValue(
          pi.buildSessionContext(source.entries, sourceLeaf),
          pi.buildSessionContext(result.entries, graph.canonical(record, sourceLeaf)),
        )
      )
        throw new Error(`Export changed branch context: ${record.id}`);
    }
    if (
      !samePersistedValue(pi.buildSessionContext(data.entries, leafId), pi.buildSessionContext(result.entries, leafId))
    )
      throw new Error("Export changed main context");
  }
  const output: SessionData = { ...exported, header: { ...exported.header, id: randomUUID(), parentSession: main } };
  if (exportTitle) {
    const id = randomUUID();
    output.entries = [
      ...output.entries,
      {
        type: "session_info",
        id,
        parentId: outputLeaf,
        timestamp: new Date().toISOString(),
        name: `${rootEntryId != null ? "↓" : "↑"} ${String(output.header.id).slice(0, 6)} · ${exportTitle}`,
      },
    ];
    outputLeaf = id;
  }
  const temp = mkdtempSync(join(dirname(outputPath), ".pix-export-"));
  try {
    const jsonl = join(temp, "tree.jsonl");
    durableWrite(jsonl, encodeSession(output));
    const manager = pi.SessionManager.open(jsonl);
    manager.getTree();
    const activeLeaf = outputLeaf;
    if (activeLeaf) manager.branch(activeLeaf);
    else manager.resetLeaf();
    const source = html ? await exportSessionHtml(manager, join(temp, "tree.html")) : jsonl;
    // Exclusive installation also protects a destination created after dispatch.
    linkSync(source, outputPath);
    if (!html) {
      // Stored diffs are history enrichment for the installed copy: a failed
      // copy costs "diff unavailable", never the already-installed export.
      try {
        await copyFileChangeSnapshots(main, outputPath, output.entries);
      } catch (error) {
        debugLog(`graph-export: file-change snapshots not copied to ${outputPath}`, error);
      }
    }
    return { path: outputPath, ...(!html && { canvasId: output.header.id }) };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
void run().then(
  (result) => parentPort!.postMessage({ result }),
  (error) => parentPort!.postMessage({ error: String(error) }),
);
