import type { GraphRequestOrigin } from "./types.js";

export interface GraphRequestStatus {
  requestId: string;
  requestOrigin?: GraphRequestOrigin;
  status: "queued" | "running" | "settled" | "interrupted" | "cancelled" | "rejected" | "unknown";
  branchId?: string;
  runId?: string;
  nodeId?: string;
  leafId?: string;
  error?: string;
  /** Epoch milliseconds at execution completion, independent of when a client polls. */
  finishedAtMs?: number;
  /** The persisted receipt established which result, if any, belongs to this request. */
  resultKnown?: true;
}

/** Preserve the order of completions within a single millisecond. */
export const executionTimeMs = () => performance.timeOrigin + performance.now();

export class PromptAdmissionRejected extends Error {
  static readonly code = "PROMPT_NOT_ADMITTED";
  readonly code = PromptAdmissionRejected.code;
}
