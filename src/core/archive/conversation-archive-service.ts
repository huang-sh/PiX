import { existsSync } from "node:fs";
import { realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { GraphFiles } from "../graph/graph-files.js";
import { readStrict, type SessionData } from "../session/session-codec.js";
import { archiveConversationTree, type ArchiveEntrySource } from "./conversation-archive.js";
import { archiveSummarizer } from "./conversation-archive-model.js";
import { projectSession } from "../../shared/session.js";
import type { PiSettings } from "../../shared/types.js";
import { NODE_FOOTER_CUSTOM_TYPE } from "../../shared/types.js";
import { appendSummaryUsage } from "../usage/summary-usage.js";

/** Only addresses and lifecycle state cross the boundary, never messages or model callbacks. */
export interface ArchiveRequest {
  projectPath: string;
  sessionPath: string;
  agentDir: string;
  activeFiles?: string[];
}
export type ArchiveResult = Awaited<ReturnType<typeof archiveConversationTree>> & {
  execution: { processId: number; summaryTokens: number; summaryModelMs: number };
};

/** Read-only consumer of the persisted graph. Also usable without a running PiX host. */
export async function generateConversationArchive(
  request: ArchiveRequest,
  signal: AbortSignal,
): Promise<ArchiveResult> {
  const execution = { processId: process.pid, summaryTokens: 0, summaryModelMs: 0 };
  signal.throwIfAborted();
  // SDK sessions can have an address before their first persisted turn.
  if (!existsSync(request.sessionPath))
    return { path: "", generated: 0, reused: 0, nodeCount: 0, pendingCount: 0, sourceNodeCount: 0, execution };
  request = { ...request, projectPath: await realpath(request.projectPath) };
  const graph = new GraphFiles(request.sessionPath);
  if (existsSync(join(graph.dir, "delete-pending.json"))) throw new Error("Conversation deletion is in progress");
  graph.load({ readOnly: true });
  if (graph.recoveryMessages.length || graph.unavailableBranchMetadata.length)
    throw new Error("Recover conversation sources before generating summaries");
  const main = readStrict(graph.main),
    branches = new Map<string, SessionData>();
  const branchSources = { files: new Map<string, string>(), entries: new Map<string, ArchiveEntrySource>() };
  const active = new Set(request.activeFiles ?? []),
    pendingEntries = new Set<string>();
  const markPending = (source: SessionData, file: string, canonical: (id: string) => string) => {
    if (!active.has(file)) return;
    const last = projectSession(source.entries, source.entries.at(-1)?.id ?? null).nodes.at(-1);
    if (!last) return;
    const ids = new Set(last.rawEntryIds);
    if (
      source.entries.some(
        (entry) => ids.has(entry.id) && entry.type === "custom" && entry.customType === NODE_FOOTER_CUSTOM_TYPE,
      )
    )
      return;
    for (const id of ids) pendingEntries.add(canonical(id));
  };
  markPending(main, graph.main, (id) => id);
  for (const record of graph.records.values()) {
    const file = graph.path(record.id);
    const hasFile = existsSync(file);
    const source =
      record.status === "prepared" && !hasFile ? { header: record.header, entries: record.baseline } : readStrict(file);
    branches.set(record.id, source);
    if (hasFile) {
      const alias = `branch:${record.id}`;
      branchSources.files.set(alias, file);
      // Inherited entries retain the file and local ID where they originated.
      const baseline = new Set(record.baseline.map((entry) => entry.id));
      for (const { id } of source.entries)
        if (!baseline.has(id)) {
          const canonical = graph.canonical(record, id);
          branchSources.entries.set(canonical, { source: alias, entryId: id });
        }
    }
    // Persisted status also protects active branches when invoked without an IPC host.
    if (record.status === "prepared" || record.status === "running") active.add(file);
    markPending(source, file, (id) => graph.canonical(record, id));
  }
  const data = graph.candidate(main, branches);
  const nodes = projectSession(data.entries, data.entries.at(-1)?.id ?? null).nodes;
  const pendingNodeIds = new Set(
    nodes.filter((node) => node.rawEntryIds.some((id) => pendingEntries.has(id))).map((node) => node.id),
  );
  const root = join(request.projectPath, ".pix", "memory");
  const legacyRoot = join(request.projectPath, ".pix", "summaries");
  if (existsSync(legacyRoot) && !existsSync(root)) {
    try {
      await rename(legacyRoot, root);
    } catch (error) {
      // Another summary process may have completed the same atomic migration.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !existsSync(root)) throw error;
    }
  }
  if (!data.entries.some((entry) => entry.type === "message"))
    return {
      ...(await archiveConversationTree({
        ...request,
        root,
        data,
        branchSources,
        pendingNodeIds,
        signal,
        agent: {
          model: "empty",
          summarize: async () => {
            throw new Error("Empty session has no summary input");
          },
        },
      })),
      execution,
    };

  // Resolve model services only when an interval or session overview needs generation.
  // Fully cached archives and pending-only trees need no model availability.
  const agent = async () => {
    const pi = await import("@earendil-works/pi-coding-agent");
    const services = await pi.createAgentSessionServices({
      cwd: request.projectPath,
      agentDir: request.agentDir,
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true },
    });
    const settingsError = services.settingsManager.drainErrors()[0];
    if (settingsError)
      throw new Error(
        `Summary ${settingsError.scope} settings at ${settingsError.path ?? "?"} are unreadable: ${settingsError.error.message}`,
      );
    const context = pi.buildSessionContext(main.entries as any, graph.hasSavedLeaf ? graph.leafId : undefined);
    const configured = (services.settingsManager.getGlobalSettings() as PiSettings).conversationArchive?.model;
    if (
      configured != null &&
      (typeof configured !== "string" || (configured !== "session" && !/^[^/\s]+\/\S+$/.test(configured)))
    )
      throw new Error("conversationArchive.model must be session or provider/modelId");
    const override = configured && configured !== "session" ? configured : undefined;
    const separator = override?.indexOf("/") ?? -1;
    const provider = override
      ? override.slice(0, separator)
      : (context.model?.provider ?? services.settingsManager.getDefaultProvider());
    const id = override
      ? override.slice(separator + 1)
      : (context.model?.modelId ?? services.settingsManager.getDefaultModel());
    const model = provider && id ? services.modelRuntime.getModel(provider, id) : undefined;
    if (!model)
      throw new Error(`Summary process cannot resolve model ${provider ?? ""}/${id ?? ""} in its own agent profile`);
    const agent = await archiveSummarizer(
      {
        ...services,
        model,
        thinkingLevel:
          (override ? services.settingsManager.getModelThinkingLevel(provider!, id!) : context.thinkingLevel) ??
          services.settingsManager.getDefaultThinkingLevel() ??
          "off",
      },
      signal,
      async (attempt) => {
        execution.summaryTokens += attempt.usage?.totalTokens ?? 0;
        await appendSummaryUsage(
          {
            projectPath: request.projectPath,
            sessionPath: request.sessionPath,
            sessionId: String(data.header.id),
            ...(attempt.scope === "interval"
              ? { nodeId: nodes.find((node) => node.leafEntryId === attempt.boundaryId)?.id }
              : {}),
          },
          attempt,
        );
      },
    );
    const summarize = agent.summarize;
    agent.summarize = async (...args) => {
      const started = performance.now();
      try {
        return await summarize(...args);
      } finally {
        execution.summaryModelMs += performance.now() - started;
      }
    };
    return agent;
  };
  signal.throwIfAborted();
  return {
    ...(await archiveConversationTree({ ...request, root, data, branchSources, pendingNodeIds, agent, signal })),
    execution,
  };
}
