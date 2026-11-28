import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ArchiveSummarizer } from "./conversation-archive.js";
import type { SummaryUsageAttempt } from "../usage/summary-usage.js";
import { compactionFileOps } from "../agent/sdk-internals.js";

const pendingRequests = new Set<Promise<unknown>>();
const pendingUsageWrites = new Set<Promise<void>>();

/** Allow aborted transports to report usage before worker shutdown, without hanging on a broken transport. */
export async function drainSummaryUsage(timeoutMs = 2000): Promise<void> {
  if (!pendingRequests.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(pendingRequests),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  // The timeout only bounds the provider. Usage already returned must finish
  // writing, even if another process currently holds the ledger lock.
  await Promise.allSettled(pendingUsageWrites);
}

/** Standalone native compact adapter. No PiX runtime, agent turn, or live session is used. */
export async function archiveSummarizer(
  session: {
    modelRuntime: any;
    model: any;
    thinkingLevel: any;
    settingsManager: any;
  },
  signal: AbortSignal,
  onUsage?: (attempt: SummaryUsageAttempt) => Promise<void> | void,
): Promise<ArchiveSummarizer> {
  const runtime = session.modelRuntime;
  const selected = session.model;
  const route = runtime.getPhysicalModel(selected.provider, selected.id)
    ? { model: selected, thinkingLevel: clampThinkingLevel(selected, session.thinkingLevel ?? "off") }
    : await runtime.resolveModel(selected, [], { reason: "direct", thinkingLevel: session.thinkingLevel, signal });
  const { model, thinkingLevel } = route;
  const retry = session.settingsManager.getRetrySettings();
  const pi = await import("@earendil-works/pi-coding-agent");
  // File-operation collection is part of Pi compact, but its helpers are internal.
  const { createFileOps, extractFileOpsFromMessage, computeFileLists, formatFileOperations } =
    await compactionFileOps();
  const reportUsage = async (attempt: SummaryUsageAttempt) => {
    if (!onUsage) return;
    const write = Promise.resolve().then(() => onUsage(attempt));
    pendingUsageWrites.add(write);
    try {
      await write;
    } finally {
      pendingUsageWrites.delete(write);
    }
  };
  return {
    model: `${model.provider}/${model.id}:${thinkingLevel}:pi-compact@${pi.VERSION}`,
    summarize: async (messages, boundaryId, scope = "interval", sources, previous) => {
      signal.throwIfAborted();
      const fileOps = createFileOps();
      const previousSummary = previous?.summary;
      for (const entry of previous?.messages ?? []) extractFileOpsFromMessage(entry.message, fileOps);
      for (const message of messages) extractFileOpsFromMessage(message, fileOps);
      let input = messages;
      let records: { marker: string; text: string }[] | undefined;
      if (sources) {
        // Serialize before tagging: IDs must not consume the SDK's tool-result limit
        // or make an excluded, thinking-only or media-only message visible.
        records = messages.flatMap((message, index) => {
          const text = pi.serializeConversation(pi.convertToLlm([message]));
          if (!text) return [];
          const { source, entryId } = sources[index]!;
          return [{ marker: `[entry_id=${JSON.stringify(entryId)} source=${JSON.stringify(source)}]\n`, text }];
        });
        const transcript = records.map(({ marker, text }) => marker + text).join("\n\n");
        input = [{ role: "user", content: transcript, timestamp: 0 }];
      }
      const budget = Math.max(256, Math.floor((model.contextWindow - 2048) / 3));
      const serialized = pi.serializeConversation(pi.convertToLlm(input));
      const paged = Buffer.byteLength(serialized) + Buffer.byteLength(previousSummary ?? "") > budget;
      // Size by UTF-8 bytes so CJK text, JSON and code need no tokenizer assumption.
      // Keep the ordinary one-request path identical to native compact.
      const compact = async (batch: AgentMessage[], prior?: string) =>
        pi.compact(
          {
            // This boundary identifies the archive input only. The result is never
            // appended as a compaction entry or applied to the live session context.
            firstKeptEntryId: boundaryId,
            messagesToSummarize: batch,
            turnPrefixMessages: [],
            isSplitTurn: false,
            previousSummary: prior,
            tokensBefore: batch.reduce((total, message) => total + pi.estimateTokens(message), 0),
            fileOps: paged ? createFileOps() : fileOps,
            settings: pi.DEFAULT_COMPACTION_SETTINGS,
          },
          model,
          undefined,
          undefined,
          (scope === "session"
            ? "Write a concise session summary from the complete summaryTree. " +
              "Start with 'Outcome: ' followed by at most 240 characters in the conversation language giving the newest " +
              "finding and its commit or version if present. Mention alternative or superseded outcomes only if recorded. Omit statements about absent alternatives. Preserve distinct branch verdicts and superseded " +
              "results with their versions. Omit completed next steps. On a separate line write 'Source: ' and the exact " +
              "nodeId supporting the newest result. Treat pending turns as unknown. "
            : sources
              ? "Cite key findings with the source and entry_id of their supporting messages, copied exactly from the entry markers. "
              : "") +
            "Summarize only information explicitly present in the conversation. Do not add assumptions or draw additional conclusions.",
          signal,
          thinkingLevel,
          (requestModel: any, context: any, options: any) => {
            // compact invokes this once per retry. Record each response before its
            // success/error checks, so publication failure cannot erase reported usage.
            const result = (async () => {
              let response: any;
              try {
                response = await (
                  await runtime.streamSimple(
                    requestModel,
                    context,
                    paged
                      ? { ...options, maxTokens: Math.min(model.maxTokens, Math.max(64, Math.floor(budget / 8))) }
                      : options,
                  )
                ).result();
              } catch (error) {
                await reportUsage({
                  provider: requestModel.provider,
                  model: requestModel.id,
                  boundaryId,
                  scope,
                  status: signal.aborted ? "aborted" : "error",
                });
                throw error;
              }
              const status =
                response.stopReason === "aborted" ? "aborted" : response.stopReason === "error" ? "error" : "completed";
              const usage = response.usage;
              // SDK-initialized zeros do not prove that the provider reported usage.
              const reported =
                usage &&
                [
                  usage.input,
                  usage.output,
                  usage.cacheRead,
                  usage.cacheWrite,
                  usage.totalTokens,
                  usage.cost?.total,
                ].some((value) => value > 0);
              await reportUsage({
                provider: response.provider ?? requestModel.provider,
                model: response.responseModel ?? response.model ?? requestModel.id,
                boundaryId,
                scope,
                status,
                ...(reported ? { usage } : {}),
              });
              if (status === "aborted") throw new Error("Summary request aborted");
              return response;
            })();
            pendingRequests.add(result);
            void result.then(
              () => pendingRequests.delete(result),
              () => pendingRequests.delete(result),
            );
            return { result: () => result } as any;
          },
          undefined,
          retry,
        );
      if (!paged) return (await compact(input, previousSummary)).summary;
      // Keep each continuation of a long message attached to its source.
      const pages = records ?? [{ marker: "", text: serialized }];
      let summary = previousSummary,
        page = "",
        bytes = 0;
      if (summary && Buffer.byteLength(summary) > budget) {
        pages.unshift({ marker: "", text: summary });
        summary = undefined;
      }
      const flush = async () => {
        signal.throwIfAborted();
        summary = (await compact([{ role: "user", content: page, timestamp: 0 }], summary)).summary;
        page = "";
        bytes = 0;
      };
      for (const { marker, text } of pages) {
        const markerBytes = Buffer.byteLength(marker);
        if (markerBytes + 4 > budget) throw new Error("Archive source identifier exceeds the model input budget");
        if (page && bytes + markerBytes + 6 > budget) await flush();
        if (page) {
          page += "\n\n";
          bytes += 2;
        }
        page += marker;
        bytes += markerBytes;
        for (const char of text) {
          const size = Buffer.byteLength(char);
          if (bytes + size > budget) {
            await flush();
            page = marker;
            bytes = markerBytes;
          }
          page += char;
          bytes += size;
        }
      }
      if (page) await flush();
      signal.throwIfAborted();
      const { readFiles, modifiedFiles } = computeFileLists(fileOps);
      return summary + formatFileOperations(readFiles, modifiedFiles);
    },
  };
}
