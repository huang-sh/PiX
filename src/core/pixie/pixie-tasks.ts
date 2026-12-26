import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AgentControl,
  DelegationDestination,
  PixieTaskCounts,
  PixieTaskRow,
  ProjectInfo,
  SessionHistoryWindow,
  SessionSnapshot,
} from "../../shared/types.js";
import { projectId } from "../../shared/types.js";
import type { CanvasCommand } from "../../shared/pixie-tools.js";
import { contentText, projectSession, sessionEntryIndex, turnNodeId } from "../../shared/session.js";
import { executionTimeMs, PromptAdmissionRejected, type GraphRequestStatus } from "../../shared/request-status.js";
import { durableWrite } from "../durable-write.js";
import { debugLog } from "../debug-log.js";

export interface PixieTaskTarget {
  project: ProjectInfo;
  session: string;
}
export interface PixieTaskSource {
  id: string;
  text: string;
  sessionId: string;
  sessionFile?: string;
}
type CanvasIdentity = Pick<DelegationDestination, "projectId" | "sessionPath">;
type TaskRead = number | { replyFor: PixieTask["nodeId"] };
export interface PixieTaskHost {
  available(target: PixieTaskTarget): boolean;
  snapshot(target: PixieTaskTarget): Promise<SessionSnapshot | undefined>;
  /** Open a writable target for new work without changing the visible session. */
  prepare?(target: PixieTaskTarget, nodeId?: string): Promise<SessionSnapshot>;
  /** Legacy targets have no status reader; a reader can find no receipt. */
  requestStatus?(target: PixieTaskTarget): ((requestId: string) => Promise<GraphRequestStatus | undefined>) | undefined;
  control(target: PixieTaskTarget, input: AgentControl): Promise<SessionSnapshot>;
  read(target: PixieTaskTarget, leafId: string, selection?: TaskRead): Promise<unknown>;
}
/** Keep full replies for delivery and a bounded exchange history for canvas_read. */
export function taskOutput(
  session: string,
  leafId: string,
  selection: TaskRead,
  page: Pick<SessionHistoryWindow, "entries" | "hasEarlier">,
) {
  if (typeof selection !== "number") {
    let text: string | undefined;
    for (let i = page.entries.length - 1; i >= 0; i--) {
      const entry = page.entries[i]!;
      if (entry.type !== "message") continue;
      const message = entry.message as { role?: string; content?: unknown } | undefined;
      if (message?.role === "user")
        return { text: !selection.replyFor || turnNodeId(entry.id) === selection.replyFor ? (text ?? "") : "" };
      if (message?.role === "assistant" && text === undefined) text = contentText(message.content);
    }
    return { text: selection.replyFor ? "" : (text ?? "") };
  }
  const entries = sessionEntryIndex(page.entries);
  const seenReplies = new Set<string>();
  const messages = [];
  let remaining = 24_000;
  let hasEarlier = page.hasEarlier;
  for (const message of projectSession(page.entries, leafId).messages.reverse()) {
    if (message.role === "assistant") {
      if (seenReplies.has(message.turnId)) continue;
      seenReplies.add(message.turnId);
      const reply = entries.get(message.entryId)?.message as { stopReason?: string; content?: unknown } | undefined;
      const stop = reply?.stopReason;
      const calledTool = Array.isArray(reply?.content) && reply.content.some((part) => part?.type === "toolCall");
      if (!message.text || calledTool || (stop && stop !== "stop" && stop !== "length")) continue;
    } else if (message.role !== "user") continue;
    if (messages.length === selection) {
      hasEarlier = true;
      break;
    }
    const text = remaining > 0 ? message.text.slice(-remaining) : "";
    remaining -= text.length;
    messages.push({
      entryId: message.entryId,
      turnId: message.turnId,
      role: message.role,
      text,
      isError: message.isError,
      truncated: text.length !== message.text.length,
    });
  }
  return { session, leafId, messages: messages.reverse(), hasEarlier };
}
export interface PixieTask extends Omit<PixieTaskRow, "destination"> {
  key: string;
  source: PixieTaskSource;
  target: PixieTaskTarget;
  completion?: "notify" | "followUp";
  acceptance: string;
  label?: string;
  instruction: string;
  parentNodeId: string | null;
  requestId: string;
  branchId?: string;
  runId?: string;
  leafId?: string;
  finishedAtMs?: number;
  /** A later success that expired before this task. Expires with the task. */
  prunedSuccessAtMs?: number;
  /** Revision that may have published an uncertainty advisory. Null means no prior advisory. */
  uncertainRevision?: number | null;
  /** Earliest retry of this revision's failed completion review. */
  retryAt?: number;
  /** Consecutive failed review attempts of this revision; persisted with the
   * task so a restart resumes the backoff instead of restarting it. */
  attempts?: number;
  /** The last failure's message; a changed cause restarts the delay and the reporting. */
  lastFailure?: string;
  /** While set, an authentication or permission failure pauses this revision's
   * reviews until any later finished model turn proves the path works again. */
  blockedReason?: string;
  /** The provider the pausing failure occurred under; a finished turn on a
   * different provider must not resume it. */
  blockedProvider?: string;
}

function delegationKey(command: CanvasCommand, sourceId: string, project: string, session: string | null) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        sourceId,
        project,
        session,
        command.nodeId,
        command.text,
        command.purpose ?? command.text,
        command.acceptance,
        command.images?.map((image) => [image.mimeType, image.data]) ?? [],
        command.provider,
        command.modelId,
        command.thinkingLevel,
        command.branch ?? false,
        ...(command.worktree ? ["worktree"] : []),
        ...(command.worktreeBranch ? ["worktreeBranch", command.worktreeBranch] : []),
        ...(command.completion === "notify" ? ["notify"] : []),
        ...(command.label ? ["label", command.label] : []),
      ]),
    )
    .digest("hex");
}

// Admission is the only stable fallback for old results: edits, delivery and
// delayed receipt reads can all happen long after execution.
function resultTime(task: PixieTask) {
  return task.finishedAtMs ?? Date.parse(task.createdAt);
}

function succeeded(task: PixieTask) {
  return task.state === "settled" && !task.error;
}

function recordSuccess(latest: Map<string, number>, task: PixieTask) {
  if (!succeeded(task)) return;
  const id = task.source.sessionId;
  const time = resultTime(task);
  if (time > (latest.get(id) ?? 0)) latest.set(id, time);
}

function tracksExecution(task: PixieTask) {
  return task.state === "submitting" || task.state === "running" || task.state === "uncertain";
}

function matchingRun(task: PixieTask, snapshot: SessionSnapshot | undefined) {
  if (snapshot?.session.path !== task.target.session) return;
  const runs = snapshot.graph?.runs;
  return (
    runs?.find((run) => run.requestId === task.requestId) ??
    runs?.find((run) => !run.requestId && run.runId === task.runId && run.branchId === task.branchId)
  );
}

function legacyRunLeaf(snapshot: SessionSnapshot, nodeId: string | null | undefined) {
  return snapshot.projection.nodes.find((node) => node.id === nodeId)?.leafEntryId;
}

const taskUpdateFields = [
  "state",
  "revision",
  "branchId",
  "runId",
  "nodeId",
  "error",
  "notification",
  "purpose",
] as const;

function taskDestination(task: PixieTask): DelegationDestination {
  return {
    taskId: task.id,
    projectId: projectId(task.target.project),
    sessionPath: task.target.session,
    nodeId: task.nodeId,
    purpose: task.purpose,
  };
}

/** Tracks delegation intent and delivery; execution transcripts stay in the session tree. */
export class PixieTasks {
  private tasks = new Map<string, PixieTask>();
  private receipts = new Map<string, "started" | "done">();
  private canvases = new Map<string, CanvasIdentity[]>();
  private hosts = new Set<PixieTaskHost>();
  private admissions = new Set<string>();
  private liveLegacyRuns = new WeakSet<PixieTask>();
  private polling?: Promise<void>;

  /** Set when the saved journal could not be read and was quarantined instead. */
  readonly loadError?: Error;

  constructor(
    private readonly file: string,
    private readonly onChanged?: (conversationId: string) => void,
  ) {
    if (!existsSync(file)) return;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (saved.version !== 1 || !Array.isArray(saved.tasks) || !Array.isArray(saved.receipts))
        throw new Error("Invalid Pixie delegation journal");
      const tasks = new Map<string, PixieTask>();
      for (const task of saved.tasks as PixieTask[]) {
        if (!task.id || !task.target?.session || !task.source?.id) throw new Error("Invalid Pixie delegation record");
        // A restored tracked task may have published an advisory before returning to a running state.
        if (task.uncertainRevision === undefined && tracksExecution(task)) task.uncertainRevision = task.revision;
        // Delivery is at least once; the stable event identity deduplicates its mutations.
        if (task.notification === "delivering") task.notification = "pending";
        tasks.set(task.id, task);
      }
      const receipts = new Map<string, "started" | "done">(saved.receipts);
      const canvases = new Map<string, CanvasIdentity[]>();
      for (const [conversation, destinations] of saved.canvases ?? []) {
        if (
          typeof conversation !== "string" ||
          !Array.isArray(destinations) ||
          destinations.some(
            (destination) => typeof destination?.projectId !== "string" || typeof destination?.sessionPath !== "string",
          )
        )
          throw new Error("Invalid Pixie canvas record");
        canvases.set(conversation, destinations);
      }
      this.tasks = tasks;
      this.receipts = receipts;
      this.canvases = canvases;
    } catch (error) {
      // An unreadable journal must not take its host down: delegation intent is
      // auxiliary and the session tree survives without it. Quarantine the file
      // beside its replacement and start empty.
      this.loadError = error instanceof Error ? error : new Error(String(error));
      try {
        rmSync(`${file}.corrupt`, { force: true });
        renameSync(file, `${file}.corrupt`);
      } catch (move) {
        debugLog("pixie: journal quarantine", move);
      }
      debugLog("pixie: delegation journal quarantined", this.loadError);
    }
    this.prune();
  }

  /**
   * Retention at load: terminal delegations past the window and excess
   * receipts are dropped so the journal cannot grow without bound. Execution
   * transcripts stay in the session tree after journal entries expire.
   */
  private prune() {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    let changed = false;
    const expiredSuccess = new Map<string, number>();
    // Leaf-first: ancestors() walks parent links, so a parent must never leave
    // living children behind. Each pass removes the newly exposed leaves.
    for (;;) {
      const parents = new Set([...this.tasks.values()].map((task) => task.parentTaskId).filter(Boolean));
      const expired = [...this.tasks.values()].filter(
        (task) =>
          !parents.has(task.id) &&
          task.state !== "submitting" &&
          task.state !== "running" &&
          (task.state === "cancelled" || task.notification === "delivered") &&
          Date.parse(task.updatedAt) < cutoff,
      );
      if (!expired.length) break;
      for (const task of expired) {
        recordSuccess(expiredSuccess, task);
        this.tasks.delete(task.id);
      }
      changed = true;
    }
    // A metadata edit can keep an older failure alive past its successful retry.
    // Keep the comparison boundary, not the retry or a permanent session record.
    for (const task of this.tasks.values()) {
      const success = expiredSuccess.get(task.source.sessionId);
      if (!success || task.state === "cancelled" || succeeded(task)) continue;
      if (success > (task.prunedSuccessAtMs ?? 0) && resultTime(task) < success) task.prunedSuccessAtMs = success;
    }
    // Receipts only guard event redelivery; the oldest are the least relevant.
    while (this.receipts.size > 500) {
      const oldest = this.receipts.keys().next().value;
      if (oldest === undefined) break;
      this.receipts.delete(oldest);
      changed = true;
    }
    if (changed) {
      try {
        this.save();
      } catch (error) {
        debugLog("pixie: delegation journal prune", error);
      }
    }
  }

  addHost(host: PixieTaskHost) {
    this.hosts.add(host);
    return () => this.hosts.delete(host);
  }
  private executionHost(target: PixieTaskTarget) {
    return [...this.hosts].find((host) => host.available(target));
  }
  private host(target: PixieTaskTarget) {
    const host = this.executionHost(target);
    if (!host)
      throw new Error("The delegated project's session is unavailable; reopen or reconnect it to resume tracking");
    return host;
  }
  private save({ tasks = this.tasks, receipts = this.receipts, canvases = this.canvases } = {}) {
    mkdirSync(dirname(this.file), { recursive: true });
    durableWrite(
      this.file,
      JSON.stringify({
        version: 1,
        tasks: [...tasks.values()],
        receipts: [...receipts],
        ...(canvases.size ? { canvases: [...canvases] } : {}),
      }) + "\n",
    );
    this.tasks = tasks;
    this.receipts = receipts;
    this.canvases = canvases;
  }
  list() {
    return structuredClone([...this.tasks.values()]);
  }

  rows(conversation?: string): PixieTaskRow[] {
    return Array.from(this.tasks.values())
      .reverse()
      .filter((task) => conversation === undefined || task.source.sessionId === conversation)
      .map((task) => {
        const { id, state, revision, parentTaskId, nodeId, error, notification, purpose, createdAt, updatedAt } = task;
        return {
          id,
          state,
          revision,
          parentTaskId,
          nodeId,
          error,
          notification,
          purpose,
          createdAt,
          updatedAt,
          ...(conversation === undefined ? {} : { destination: taskDestination(task) }),
        };
      });
  }

  /** Delegations per originating conversation, for the conversation list. */
  counts(): Map<string, PixieTaskCounts> {
    const lastSuccess = new Map<string, number>();
    for (const task of this.tasks.values()) recordSuccess(lastSuccess, task);
    const counts = new Map<string, PixieTaskCounts>();
    for (const task of this.tasks.values()) {
      const count = counts.get(task.source.sessionId) ?? { total: 0, running: 0, attention: 0 };
      count.total++;
      if (task.state === "submitting" || task.state === "running") count.running++;
      else if (task.state !== "cancelled" && !succeeded(task)) {
        const success = Math.max(lastSuccess.get(task.source.sessionId) ?? 0, task.prunedSuccessAtMs ?? 0);
        // Equal or unknown legacy times do not prove that a success came later.
        if (!(resultTime(task) < success)) count.attention++;
      }
      counts.set(task.source.sessionId, count);
    }
    return counts;
  }

  ownsCanvas(conversation: string, project: string, path: string) {
    return (
      this.canvases.get(conversation)?.some((canvas) => canvas.projectId === project && canvas.sessionPath === path) ??
      false
    );
  }

  addCanvas(conversation: string, destination: CanvasIdentity) {
    if (this.ownsCanvas(conversation, destination.projectId, destination.sessionPath)) return;
    const canvases = new Map(this.canvases);
    canvases.set(conversation, [destination, ...(canvases.get(conversation) ?? [])]);
    this.save({ canvases });
  }

  destination(id: string, conversation: string): DelegationDestination | undefined {
    const task = this.tasks.get(id);
    if (!task || task.source.sessionId !== conversation) return;
    return taskDestination(task);
  }

  get(id: string) {
    const task = this.tasks.get(id);
    if (!task) throw new Error("Unknown delegation task ID");
    return structuredClone(task);
  }
  ancestors(id: string): PixieTask[] {
    const ancestors: PixieTask[] = [],
      seen = new Set([id]);
    let parentId = this.get(id).parentTaskId;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      // A missing ancestor (a hand-edited journal) ends the chain instead of
      // stalling every pending notification through a thrown walk.
      if (!this.tasks.has(parentId)) break;
      const parent = this.get(parentId);
      ancestors.push(parent);
      parentId = parent.parentTaskId;
    }
    return ancestors;
  }
  private patch(id: string, patch: Partial<PixieTask>) {
    const task = this.tasks.get(id)!;
    const changed = taskUpdateFields.some((field) => Object.hasOwn(patch, field) && patch[field] !== task[field]);
    Object.assign(task, patch, { updatedAt: new Date().toISOString() });
    this.save();
    if (changed) this.onChanged?.(task.source.sessionId);
    return this.get(id);
  }
  clear() {
    const conversations = new Set(Array.from(this.tasks.values(), (task) => task.source.sessionId));
    this.tasks.clear();
    this.receipts.clear();
    this.canvases.clear();
    this.save();
    for (const conversation of conversations) this.onChanged?.(conversation);
  }

  /** Drops a deleted conversation's delegations: no follow-up can be delivered to it anymore. */
  forget(conversation: string) {
    if (
      !this.canvases.has(conversation) &&
      ![...this.tasks.values()].some((task) => task.source.sessionId === conversation)
    )
      return;
    for (const [id, task] of this.tasks) if (task.source.sessionId === conversation) this.tasks.delete(id);
    const canvases = new Map(this.canvases);
    canvases.delete(conversation);
    this.save({ canvases });
    this.onChanged?.(conversation);
  }

  async delegate(command: CanvasCommand, source: PixieTaskSource, target: PixieTaskTarget, parentTaskId?: string) {
    if (!command.text?.trim() || !command.acceptance?.trim())
      throw new Error("Delegation requires text and acceptance checks");
    if (command.nodeId === undefined) throw new Error("Specify the parent nodeId (null for a root)");
    if (command.promptOverride)
      throw new Error("Use a task's model options or include persona instructions in its text");
    // Tool argument order and a refreshed canvas context must not change admission identity.
    const key = delegationKey(command, parentTaskId ?? source.id, projectId(target.project), target.session);
    // A cancelled delegation is dead intent: the same command must be able to
    // start fresh work. Live and uncertain keys still dedup retries.
    const previous = [...this.tasks.values()].find((task) => task.key === key && task.state !== "cancelled");
    if (previous) return { task: this.get(previous.id), duplicate: true };
    const host = this.host(target);
    const snapshot = host.prepare
      ? await host.prepare(target, command.nodeId ?? undefined)
      : await host.snapshot(target);
    // Recheck mutable journal state after host I/O, immediately before admission.
    if (
      parentTaskId &&
      [this.get(parentTaskId), ...this.ancestors(parentTaskId)].some((task) => task.state === "cancelled")
    )
      throw new Error("This delegation or its parent was cancelled");
    const admitted = [...this.tasks.values()].find((task) => task.key === key && task.state !== "cancelled");
    if (admitted) return { task: this.get(admitted.id), duplicate: true };
    if (!snapshot?.runtime.available || !snapshot.graph) throw new Error("Open a writable PiX graph session first");
    if (
      command.nodeId === null &&
      (snapshot.projection.nodes.length || snapshot.graph.runs.some((run) => run.status === "running"))
    )
      throw new Error(
        "This session already has a root or a running prompt. Context alone does not select a parent: provide a relevant settled nodeId to continue or fork, or use a tracked taskId. Choose a new root only when prior context is not useful or the user requests one.",
      );
    if (command.nodeId !== null) {
      const parent = snapshot.projection.nodes.find((node) => node.id === command.nodeId);
      if (!parent)
        throw new Error(
          command.sessionPath || command.sessionId
            ? "Unknown parent nodeId in this archive. Check the matching turn’s node_id in the path history. For older archives, trace the source entry to its user message."
            : "Unknown parent nodeId; inspect the session for an exact ID",
        );
      if (parent.forkable === false)
        throw new Error(
          "The target node is still running. For independent work, call canvas_new_session and delegate with its context. For a related parallel branch, choose a settled node. To continue the running task, wait for it to settle or use canvas_follow_up for additional details.",
        );
    }
    const id = `pixie-task-${randomUUID()}`,
      now = new Date().toISOString();
    const task: PixieTask = {
      id,
      key,
      source,
      target,
      parentTaskId,
      purpose: command.purpose ?? command.text,
      acceptance: command.acceptance,
      ...(command.label ? { label: command.label } : {}),
      ...(command.completion === "notify" ? { completion: command.completion } : {}),
      instruction: command.text,
      parentNodeId: command.nodeId,
      requestId: id,
      state: "submitting",
      revision: 1,
      uncertainRevision: null,
      createdAt: now,
      updatedAt: now,
    };
    // Persist intent before admission: an ambiguous failure must never blindly resubmit.
    this.save({ tasks: new Map(this.tasks).set(id, task) });
    this.admissions.add(id);
    try {
      this.onChanged?.(source.sessionId);
      const instructions = [command.text];
      if (command.purpose && command.purpose !== command.text)
        instructions.push(`Purpose and constraints:\n${command.purpose}`);
      instructions.push(`Required deliverables and checks:\n${command.acceptance}`);
      let error: string | undefined;
      let next: SessionSnapshot | undefined;
      try {
        next = await host.control(target, {
          action: "promptAt",
          requestId: task.requestId,
          ...(command.label ? { label: command.label } : {}),
          nodeId: command.nodeId,
          ...(command.nodeId === null ? { requireEmptySession: true } : {}),
          text: instructions.join("\n\n"),
          images: command.images,
          provider: command.provider,
          modelId: command.modelId,
          thinkingLevel: command.thinkingLevel,
          forceFork: command.branch,
          ...(command.worktree ? { worktree: true } : {}),
          ...(command.worktreeBranch ? { worktreeBranch: command.worktreeBranch } : {}),
        });
      } catch (failure) {
        const pending = this.tasks.get(id);
        if (failure instanceof PromptAdmissionRejected) {
          if (pending?.state === "submitting") this.recordExecution(pending, "cancelled", { error: failure.message });
          return { task: this.get(id) };
        }
        error = String(failure);
      }
      if (next) this.observe(target.project, next);
      if (this.tasks.get(id)?.state === "submitting") {
        const readStatus = host.requestStatus?.(target);
        const status = await readStatus?.(task.requestId).catch(() => undefined);
        if (status) this.observeStatus(id, status);
        else {
          const pending = this.tasks.get(id);
          if (pending?.state === "submitting") {
            if (!readStatus) {
              if (!next || !this.recordSnapshot(pending, next, true))
                this.patch(id, {
                  state: "uncertain",
                  notification: "pending",
                  error: error ?? "Admission returned without a matching run; inspect before retrying",
                });
            } else if (error) this.patch(id, { error });
          }
        }
      }
    } finally {
      this.admissions.delete(id);
    }
    return { task: this.get(id) };
  }

  /** Called on authoritative graph snapshots, including background sessions. */
  observe(project: ProjectInfo, snapshot: SessionSnapshot) {
    const owner = projectId(project);
    for (const task of this.tasks.values()) {
      if (!tracksExecution(task) || projectId(task.target.project) !== owner) continue;
      const run = matchingRun(task, snapshot);
      if (!run) continue;
      // A UI snapshot's settled branch tip can belong to a later queued turn.
      // Status-capable hosts supply completion evidence by original request ID.
      const host = this.executionHost(task.target);
      if (!host) continue;
      const legacy = !host.requestStatus?.(task.target);
      if (run.status === "running" || legacy) this.recordSnapshot(task, snapshot, legacy, run);
    }
  }

  private recordSnapshot(
    task: PixieTask,
    snapshot: SessionSnapshot,
    legacy: boolean,
    run = matchingRun(task, snapshot),
  ) {
    if (!run || !tracksExecution(task)) return;
    const state = run.status === "running" ? "running" : run.status === "interrupted" ? "interrupted" : "settled";
    const nodeId = legacy ? (task.nodeId ?? run.nodeId ?? undefined) : (run.requestNodeId ?? undefined);
    const leafId = legacy
      ? ((state === "running" ? task.leafId : undefined) ?? legacyRunLeaf(snapshot, nodeId))
      : run.requestLeafId;
    // Only a legacy run seen live can use its observed transition as completion
    // evidence. Replaying an old terminal snapshot or receipt is not a new run.
    if (legacy && state === "running") this.liveLegacyRuns.add(task);
    const finishedAtMs = state !== "running" && this.liveLegacyRuns.has(task) ? executionTimeMs() : undefined;
    this.recordExecution(
      task,
      state,
      { branchId: run.branchId, runId: run.runId, nodeId, leafId, error: run.error, finishedAtMs },
      legacy,
    );
    return run;
  }

  private observeStatus(id: string, status: GraphRequestStatus) {
    const task = this.tasks.get(id);
    if (!task || !tracksExecution(task) || status.requestId !== task.requestId || status.status === "unknown") return;
    // A request already observed running can outlive a delayed queued reply.
    if (status.status === "queued" && task.state === "running") return;
    const state =
      status.status === "queued" ? "submitting" : status.status === "rejected" ? "cancelled" : status.status;
    const retainRefs =
      (state === "running" || (!status.resultKnown && (state === "settled" || state === "interrupted"))) &&
      (status.nodeId === undefined || status.nodeId === task.nodeId);
    this.recordExecution(task, state, status, retainRefs);
  }

  private recordExecution(
    task: PixieTask,
    state: PixieTask["state"],
    evidence: Pick<GraphRequestStatus, "branchId" | "runId" | "nodeId" | "leafId" | "error" | "finishedAtMs">,
    retainRefs = false,
  ) {
    const active = state === "submitting" || state === "running";
    const patch: Partial<PixieTask> = {
      state,
      branchId: evidence.branchId ?? task.branchId,
      runId: evidence.runId ?? task.runId,
      nodeId: evidence.nodeId ?? (retainRefs ? task.nodeId : undefined),
      leafId: evidence.leafId ?? (retainRefs ? task.leafId : undefined),
      error: evidence.error,
      finishedAtMs: evidence.finishedAtMs,
      retryAt: undefined,
      notification: active ? undefined : state === "cancelled" ? "delivered" : "pending",
    };
    // Token streams and repeat polls only write when the execution identity or state changes.
    if (Object.entries(patch).some(([key, value]) => task[key as keyof PixieTask] !== value))
      this.patch(task.id, patch);
  }

  reconcile(): Promise<void> {
    return (this.polling ??= this.poll().finally(() => {
      this.polling = undefined;
    }));
  }
  private async poll() {
    const groups = new Map<string, PixieTask[]>();
    for (const task of this.tasks.values()) {
      if (!tracksExecution(task) || this.admissions.has(task.id)) continue;
      const key = JSON.stringify([projectId(task.target.project), task.target.session]);
      const group = groups.get(key);
      if (group) group.push(task);
      else groups.set(key, [task]);
    }
    await Promise.all(
      [...groups.values()].map(async (tasks) => {
        const target = tasks[0]!.target;
        let host: PixieTaskHost;
        try {
          host = this.host(target);
        } catch {
          return;
        }
        const readStatus = host.requestStatus?.(target);
        if (readStatus) {
          await Promise.all(
            tasks.map(async (task) => {
              const status = await readStatus(task.requestId).catch(() => undefined);
              if (status) this.observeStatus(task.id, status);
            }),
          );
          return;
        }
        let snapshot: SessionSnapshot | undefined;
        try {
          snapshot = await host.snapshot(target);
        } catch {
          return;
        }
        if (snapshot?.session.path !== target.session) return;
        for (const { id } of tasks) {
          const task = this.tasks.get(id);
          if (
            !task ||
            this.recordSnapshot(task, snapshot, true) ||
            (task.state !== "running" && task.state !== "submitting")
          )
            continue;
          // A reopened/reused mainline can lose its in-memory run identity. Preserve
          // the last known transcript reference and ask for review, never infer success.
          const node = snapshot.projection.nodes.find((node) => node.id === task.nodeId);
          this.patch(task.id, {
            state: "uncertain",
            notification: "pending",
            leafId: node?.leafEntryId ?? task.leafId,
            error:
              "The original run is no longer present (restart, replacement or deletion); inspect its recorded output before continuing",
          });
        }
      }),
    );
  }

  update(command: CanvasCommand) {
    const task = this.get(command.taskId!);
    const completion = command.completion ?? task.completion ?? "followUp";
    if (
      completion === (task.completion ?? "followUp") &&
      (command.purpose === undefined || command.purpose === task.purpose) &&
      (command.acceptance === undefined || command.acceptance === task.acceptance) &&
      (command.taskState === undefined || command.taskState === task.state)
    )
      return task;
    const updated = this.patch(task.id, {
      purpose: command.purpose ?? task.purpose,
      acceptance: command.acceptance ?? task.acceptance,
      completion: completion === "notify" ? completion : undefined,
      revision: task.revision + 1,
      retryAt: undefined,
      attempts: undefined,
      lastFailure: undefined,
      blockedReason: undefined,
      blockedProvider: undefined,
      ...(command.taskState === "cancelled"
        ? { state: "cancelled" as const, notification: "delivered" as const }
        : task.notification
          ? { notification: "pending" as const }
          : {}),
    });
    if (command.taskState === "cancelled") {
      for (const child of this.tasks.values())
        if (child.state !== "cancelled" && this.ancestors(child.id).some((parent) => parent.id === task.id))
          this.patch(child.id, {
            state: "cancelled",
            revision: child.revision + 1,
            notification: "delivered",
            retryAt: undefined,
          });
    }
    return updated;
  }
  pending() {
    return this.ready()[0];
  }
  ready() {
    return this.list().filter(
      (task) =>
        task.notification === "pending" &&
        !task.blockedReason &&
        (task.state === "settled" || task.state === "interrupted" || task.state === "uncertain") &&
        (task.retryAt === undefined || task.retryAt <= Date.now()) &&
        !this.ancestors(task.id).some((parent) => parent.state === "cancelled"),
    );
  }
  delivery(id: string, revision: number, state: NonNullable<PixieTask["notification"]>, retryAt?: number) {
    const task = this.get(id);
    if (task.revision === revision && task.state !== "cancelled")
      this.patch(id, {
        notification: state,
        retryAt: state === "pending" ? retryAt : undefined,
        ...(state === "delivering" && task.state === "uncertain" ? { uncertainRevision: revision } : {}),
        ...(state === "delivered"
          ? { attempts: undefined, lastFailure: undefined, blockedReason: undefined, blockedProvider: undefined }
          : {}),
      });
  }
  /** Records one failed review attempt and returns the streak's length. */
  failure(id: string, revision: number, error: string): number {
    const task = this.get(id);
    if (task.revision !== revision || task.state === "cancelled") return task.attempts ?? 0;
    const attempts = task.lastFailure === error ? (task.attempts ?? 0) + 1 : 1;
    this.patch(id, { attempts, lastFailure: error });
    return attempts;
  }
  /** Pauses this revision's reviews after an authentication or permission
   * failure, scoped to the provider it occurred under. */
  block(id: string, revision: number, reason: string, provider?: string) {
    const task = this.get(id);
    if (task.revision === revision && task.state !== "cancelled")
      this.patch(id, { notification: "pending", blockedReason: reason, blockedProvider: provider, retryAt: undefined });
  }
  /** A finished model turn on the failing provider proves its credentials work
   * again: those paused reviews resume. Others stay paused — a working chat
   * provider cannot fix a permanently rejected one. */
  unblockAll(provider?: string) {
    for (const task of this.tasks.values())
      if (task.blockedReason && (task.blockedProvider === undefined || task.blockedProvider === provider))
        this.patch(task.id, { blockedReason: undefined, blockedProvider: undefined, retryAt: Date.now() });
  }
  async read(id: string, selection?: number | "report") {
    let task = this.get(id);
    let output: unknown = null;
    try {
      if (tracksExecution(task) || task.leafId) {
        const host = this.host(task.target);
        const readStatus = host.requestStatus?.(task.target);
        let runningLeaf: string | undefined;
        if (tracksExecution(task)) {
          const status = await readStatus?.(task.requestId);
          if (status) this.observeStatus(id, status);
          task = this.get(id);
          const running =
            status?.status === "running" && status.requestId === task.requestId && task.state === "running";
          if (running) runningLeaf = status.leafId;
          if (!readStatus || (task.state === "running" && !runningLeaf)) {
            const snapshot = await host.snapshot(task.target);
            if (snapshot) {
              task = this.get(id);
              const run = matchingRun(task, snapshot);
              if (!readStatus || run?.status === "running") {
                this.recordSnapshot(task, snapshot, !readStatus, run);
                task = this.get(id);
              }
              if (task.state === "running" && run?.status === "running")
                runningLeaf = readStatus ? run.requestLeafId : legacyRunLeaf(snapshot, task.nodeId ?? run.nodeId);
            }
          }
        }
        const leafId = runningLeaf ?? (!readStatus || !tracksExecution(task) ? task.leafId : undefined);
        if (leafId)
          output = await host.read(task.target, leafId, selection === "report" ? { replyFor: task.nodeId } : selection);
      }
    } catch (error) {
      // Requirements remain readable even when the execution host is disconnected.
      output = { unavailable: error instanceof Error ? error.message : String(error) };
    }
    return { task, ancestors: this.ancestors(id), output };
  }
  async control(command: CanvasCommand, source: PixieTaskSource) {
    const task = this.get(command.taskId!);
    if (task.state === "cancelled" && command.action !== "stop") throw new Error("This delegation was cancelled");
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          source.id,
          task.id,
          command.action,
          command.text ?? "",
          command.images?.map((image) => [image.mimeType, image.data]) ?? [],
        ]),
      )
      .digest("hex");
    if (this.receipts.has(key)) return { task, duplicate: true, receipt: this.receipts.get(key) };
    const host = this.host(task.target),
      snapshot = await host.snapshot(task.target);
    const latest = this.get(task.id);
    if (latest.state === "cancelled" && command.action !== "stop") throw new Error("This delegation was cancelled");
    if (this.receipts.has(key)) return { task: latest, duplicate: true, receipt: this.receipts.get(key) };
    const run = matchingRun(latest, snapshot);
    const readStatus = host.requestStatus?.(task.target);
    if (!run || run.status !== "running" || latest.state === "settled" || latest.state === "interrupted") {
      const status = tracksExecution(latest) && (await readStatus?.(latest.requestId));
      if (status) this.observeStatus(latest.id, status);
      if (!readStatus && snapshot) {
        const current = this.tasks.get(latest.id);
        if (current) this.recordSnapshot(current, snapshot, true, run);
      }
      if ((readStatus || !snapshot) && tracksExecution(this.get(latest.id)))
        throw new Error("The delegated run is unavailable; reconnect its execution host to control it");
      throw new Error("The delegated run has ended; delegate a continuation instead");
    }
    this.save({ receipts: new Map(this.receipts).set(key, "started") });
    const input: AgentControl =
      command.action === "stop"
        ? { action: "branchAbort", branchId: run.branchId, runId: run.runId }
        : {
            action: command.action as "steer" | "followUp",
            graphId: snapshot!.graph!.id,
            branchId: run.branchId,
            runId: run.runId,
            text: command.text ?? "",
            images: command.images,
          };
    let next: SessionSnapshot;
    try {
      next = await host.control(task.target, input);
    } catch (error) {
      // The attempt failed visibly: free the receipt so an identical retry can
      // reach the host again instead of reporting itself as an applied duplicate.
      this.receipts.delete(key);
      this.save();
      throw error;
    }
    this.receipts.set(key, "done");
    this.save();
    this.observe(task.target.project, next);
    if (command.action === "stop" && tracksExecution(this.get(task.id))) {
      const status = await readStatus?.(task.requestId).catch(() => undefined);
      if (status) this.observeStatus(task.id, status);
    }
    return { task: this.get(task.id) };
  }
}

/** Tool-facing results drop journal internals: the admission key and the source's session identity. */
export function taskSummary(task: PixieTask) {
  return {
    id: task.id,
    state: task.state,
    revision: task.revision,
    parentTaskId: task.parentTaskId,
    completion: task.completion ?? "followUp",
    ...(task.label ? { label: task.label } : {}),
    nodeId: task.nodeId,
    branchId: task.branchId,
    error: task.error,
    notification: task.notification,
  };
}
export function taskDetails(task: PixieTask) {
  return {
    ...taskSummary(task),
    target: task.target,
    purpose: task.purpose,
    acceptance: task.acceptance,
    instruction: task.instruction,
    runId: task.runId,
    leafId: task.leafId,
    source: { text: task.source.text },
  };
}
/** Attributable execution evidence for automatic delivery. */
export function taskResult(task: PixieTask, output: unknown) {
  const reply = output as { text?: string; unavailable?: string } | null;
  return {
    purpose: task.purpose,
    acceptance: task.acceptance,
    report: reply?.text ?? "",
    unavailable: reply?.unavailable,
    task: {
      id: task.id,
      parentTaskId: task.parentTaskId,
      state: task.state,
      revision: task.revision,
      error: task.error,
      branchId: task.branchId,
      sessionPath: task.target.session,
      nodeId: task.nodeId,
    },
  };
}
export function taskEventId(task: PixieTask) {
  const id = `${task.id}:${task.revision}`;
  return task.uncertainRevision === task.revision && task.state !== "uncertain" ? `${id}:final` : id;
}
