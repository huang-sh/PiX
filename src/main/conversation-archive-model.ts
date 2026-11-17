import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ArchiveSummarizer } from "./conversation-archive.js";
import type { SummaryUsageAttempt } from "./summary-usage.js";

const pendingRequests = new Set<Promise<unknown>>();
const pendingUsageWrites = new Set<Promise<void>>();

/** Allow aborted transports to report usage before worker shutdown, without hanging on a broken transport. */
export async function drainSummaryUsage(timeoutMs = 2000): Promise<void> {
  if (!pendingRequests.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.allSettled(pendingRequests),
      new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
  } finally { clearTimeout(timer); }
  // The timeout only bounds the provider. Usage already returned must finish
  // writing, even if another process currently holds the ledger lock.
  await Promise.allSettled(pendingUsageWrites);
}

/** Standalone native compact adapter. No PiX runtime, agent turn, or live session is used. */
export async function archiveSummarizer(session: {
  modelRuntime: any; model: any; thinkingLevel: any; settingsManager: any;
}, signal: AbortSignal, onUsage?: (attempt: SummaryUsageAttempt) => Promise<void> | void): Promise<ArchiveSummarizer> {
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
  const reportUsage = async (attempt: SummaryUsageAttempt) => {
    if (!onUsage) return;
    const write = Promise.resolve().then(() => onUsage(attempt));
    pendingUsageWrites.add(write);
    try { await write; } finally { pendingUsageWrites.delete(write); }
  };
  return {
    model: `${model.provider}/${model.id}:${thinkingLevel}:pi-compact@${pi.VERSION}`,
    summarize: async (messages, boundaryId, scope = "interval") => {
      signal.throwIfAborted();
      const fileOps = createFileOps();
      for (const message of messages) extractFileOpsFromMessage(message, fileOps);
      const result = await pi.compact({
        // This boundary identifies the archive input only. The result is never
        // appended as a compaction entry or applied to the live session context.
        firstKeptEntryId: boundaryId, messagesToSummarize: messages,
        turnPrefixMessages: [], isSplitTurn: false, previousSummary: undefined,
        tokensBefore: messages.reduce((total, message) => total + pi.estimateTokens(message), 0),
        fileOps, settings: pi.DEFAULT_COMPACTION_SETTINGS,
      }, model, undefined, undefined,
      (scope === "session" ? "Write a concise session summary from the complete summaryTree. " : "")
        + "Summarize only information explicitly present in the conversation. Do not add assumptions or draw additional conclusions.", signal, thinkingLevel,
      (requestModel: any, context: any, options: any) => {
        // compact invokes this once per retry. Record each response before its
        // success/error checks, so publication failure cannot erase reported usage.
        const result = (async () => {
          let response: any;
          try { response = await (await runtime.streamSimple(requestModel, context, options)).result(); }
          catch (error) {
            await reportUsage({ provider: requestModel.provider, model: requestModel.id, boundaryId, scope,
              status: signal.aborted ? "aborted" : "error" });
            throw error;
          }
          const status = response.stopReason === "aborted" ? "aborted" : response.stopReason === "error" ? "error" : "completed";
          const usage = response.usage;
          // SDK-initialized zeros do not prove that the provider reported usage.
          const reported = usage && [usage.input, usage.output, usage.cacheRead, usage.cacheWrite,
            usage.totalTokens, usage.cost?.total].some(value => value > 0);
          await reportUsage({ provider: response.provider ?? requestModel.provider,
            model: response.responseModel ?? response.model ?? requestModel.id, boundaryId, scope, status,
            ...(reported ? { usage } : {}) });
          if (status === "aborted") throw new Error("Summary request aborted");
          return response;
        })();
        pendingRequests.add(result);
        void result.then(() => pendingRequests.delete(result), () => pendingRequests.delete(result));
        return { result: () => result } as any;
      },
      undefined, retry);
      signal.throwIfAborted();
      return result.summary;
    },
  };
}
