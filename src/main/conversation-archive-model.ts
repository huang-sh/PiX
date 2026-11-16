import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ArchiveSummarizer } from "./conversation-archive.js";

/** Standalone native compact adapter. No PiX runtime, agent turn, or live session is used. */
export async function archiveSummarizer(session: {
  modelRuntime: any; model: any; thinkingLevel: any; settingsManager: any;
}, signal: AbortSignal, onUsage?: (tokens: number) => void): Promise<ArchiveSummarizer> {
  const runtime = session.modelRuntime;
  const selected = session.model;
  const route = runtime.getPhysicalModel(selected.provider, selected.id)
    ? { model: selected, thinkingLevel: clampThinkingLevel(selected, session.thinkingLevel ?? "off") }
    : await runtime.resolveModel(selected, [], { reason: "direct", thinkingLevel: session.thinkingLevel, signal });
  const { model, thinkingLevel } = route;
  const retry = session.settingsManager.getRetrySettings();
  const pi = await import("@earendil-works/pi-coding-agent");
  // File-operation collection is part of Pi compact, but its helpers are internal.
  const utilsUrl = new URL("./core/compaction/utils.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { createFileOps, extractFileOpsFromMessage } = await import(utilsUrl.href);
  return {
    model: `${model.provider}/${model.id}:${thinkingLevel}:pi-compact@${pi.VERSION}`,
    summarize: async (messages, boundaryId) => {
      signal.throwIfAborted();
      const fileOps = createFileOps();
      for (const message of messages) extractFileOpsFromMessage(message, fileOps);
      const result = await pi.compact({
        // This boundary identifies the archive interval only. The result is never
        // appended as a compaction entry or applied to the live session context.
        firstKeptEntryId: boundaryId, messagesToSummarize: messages,
        turnPrefixMessages: [], isSplitTurn: false, previousSummary: undefined,
        tokensBefore: messages.reduce((total, message) => total + pi.estimateTokens(message), 0),
        fileOps, settings: pi.DEFAULT_COMPACTION_SETTINGS,
      }, model, undefined, undefined, "Summarize only information explicitly present in the conversation. Do not add assumptions or draw additional conclusions.", signal, thinkingLevel,
      (requestModel: any, context: any, options: any) => runtime.streamSimple(requestModel, context, options),
      undefined, retry);
      signal.throwIfAborted();
      onUsage?.(result.usage?.totalTokens ?? 0);
      return result.summary;
    },
  };
}
