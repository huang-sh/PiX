import type { Message } from "@earendil-works/pi-ai";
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
import { projectId, projectHost } from "../../shared/types.js";
import {
  canvasRuns,
  runNodeId,
  type CanvasCommand,
  type CanvasTarget,
  type CanvasRun,
  type QueueAction,
} from "../../shared/pixie-tools.js";
import { contentText, parseSessionJsonl, projectSession, sessionEntryIndex, turnNodeId } from "../../shared/session.js";
import { executionTimeMs, PromptAdmissionRejected, type GraphRequestStatus } from "../../shared/request-status.js";
import { durableWrite } from "../durable-write.js";
import { debugLog } from "../debug-log.js";
import { canonicalPath, pixieWorkspace } from "../paths.js";
import { isPixieSessionFile } from "./pixie-session-files.js";

export interface PixieTaskTarget {
  canvasId?: string;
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
  available(project: ProjectInfo): boolean;
  canvases(project: ProjectInfo): Promise<{ id: string; path: string }[]>;
  snapshot(target: PixieTaskTarget): Promise<SessionSnapshot | undefined>;
  /** Open a writable target for new work without changing the visible session. */
  prepare?(target: PixieTaskTarget, nodeId?: string): Promise<SessionSnapshot>;
  /** Legacy targets have no status reader; a reader can find no receipt. */
  requestStatus?(
    target: PixieTaskTarget,
  ): ((requestId: string, waitForNode?: boolean) => Promise<GraphRequestStatus | undefined>) | undefined;
  control(target: PixieTaskTarget, input: AgentControl): Promise<SessionSnapshot>;
  read(target: PixieTaskTarget, leafId: string, selection?: TaskRead): Promise<unknown>;
}
/** Keep full replies for delivery and a bounded exchange history for canvas_read. */
export function taskOutput(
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
  return { messages: messages.reverse(), hasEarlier };
}
export interface PixieTask extends Omit<PixieTaskRow, "destination" | "canvasId"> {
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

function delegationKey(
  command: CanvasCommand,
  sourceId: string,
  project: string,
  session: string,
  nodeId: string | null,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        sourceId,
        project,
        session,
        nodeId,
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
  if (
    snapshot?.session.path !== task.target.session ||
    (task.target.canvasId && snapshot.session.id !== task.target.canvasId)
  )
    return;
  const runs = snapshot.graph?.runs;
  return (
    runs?.find((run) => run.requestOrigin !== "direct" && run.requestId === task.requestId) ??
    runs?.find(
      (run) =>
        run.requestOrigin !== "direct" && !run.requestId && run.runId === task.runId && run.branchId === task.branchId,
    )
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

const unverifiedCanvas = "Canvas identity unavailable: no verified binding for this delegation";

function delegationBindings({ sessionFile, sessionId }: PixieTaskSource, project: ProjectInfo) {
  const bindings = new Map<string, string>();
  if (!sessionFile || !sessionId) return bindings;
  try {
    if (!isPixieSessionFile(sessionFile, pixieWorkspace(), sessionId)) return bindings;
    const { header, entries } = parseSessionJsonl(readFileSync(sessionFile, "utf8"));
    if (header?.id !== sessionId) return bindings;
    const host = projectHost(project);
    const calls = new Map<string, { id: string; legacy: boolean }>();
    let scoped = false;
    for (const entry of entries) {
      if (entry.type !== "message") continue;
      const message = entry.message as Message;
      if (
        message?.role === "system" &&
        message.sections &&
        ("cwd" in message.sections || "project_host" in message.sections)
      ) {
        if (
          message.sections.cwd !== `<cwd>\n${project.path.replaceAll("\\", "/")}\n</cwd>` ||
          message.sections.project_host !== `<project_host>\n${host}\n</project_host>`
        )
          return new Map<string, string>();
        scoped = true;
      }
      if (!scoped) continue;
      if (message?.role === "assistant") {
        for (const call of message.content) {
          if (call.type !== "toolCall" || call.name !== "canvas_delegate") continue;
          if (typeof call.id !== "string" || !call.id.trim()) continue;
          if (calls.has(call.id)) return new Map<string, string>();
          const args = call.arguments;
          const legacy = args.canvasId === undefined;
          const id = legacy ? args.sessionId : args.canvasId;
          if (
            typeof id !== "string" ||
            !id.trim() ||
            args.sessionPath !== undefined ||
            args.context !== undefined ||
            (legacy
              ? args.taskId !== undefined || typeof args.nodeId !== "string" || !args.nodeId.trim()
              : args.sessionId !== undefined)
          )
            continue;
          calls.set(call.id, { id, legacy });
        }
      }
      if (message?.role !== "toolResult") continue;
      const call = calls.get(message.toolCallId);
      if (!call) continue;
      calls.delete(message.toolCallId);
      if (message.toolName !== "canvas_delegate" || message.isError !== false) continue;
      const { id, legacy } = call;
      const receipt = JSON.parse(contentText(message.content));
      const task = receipt?.task;
      if (typeof task?.id !== "string" || receipt.duplicate) continue;
      if (
        ((!legacy || task.taskId !== undefined) && task.taskId !== task.id) ||
        ((!legacy || task.canvasId !== undefined) && task.canvasId !== id) ||
        (receipt.canvasId !== undefined && receipt.canvasId !== id) ||
        bindings.has(task.id)
      )
        return new Map<string, string>();
      bindings.set(task.id, id);
    }
    return bindings;
  } catch (error) {
    debugLog("pixie: unreadable delegation source", error);
    return new Map<string, string>();
  }
}

function taskDestination(task: PixieTask): DelegationDestination | undefined {
  if (!task.target.canvasId || !task.nodeId) return;
  return {
    canvasId: task.target.canvasId,
    projectId: projectId(task.target.project),
    sessionPath: task.target.session,
    nodeId: task.nodeId,
    purpose: task.purpose,
  };
}

function canvasIdAt(rows: { id: string; path: string }[], path: string) {
  const matches = rows.filter((row) => row.path === path);
  const id = matches[0]?.id;
  if (matches.length === 1 && id && rows.filter((row) => row.id === id).length === 1) return id;
}

export function checkCanvasParent(snapshot: SessionSnapshot, target: PixieTaskTarget, nodeId: string | null) {
  if (snapshot.session.id !== target.canvasId || snapshot.session.path !== target.session)
    throw new Error("Canvas session identity changed");
  if (nodeId === null) {
    if (snapshot.projection.nodes.length || snapshot.graph?.runs.some((run) => run.status === "running"))
      throw new Error(
        "This session already has a root or a running prompt. Pair canvasId with a settled nodeId to continue or fork.",
      );
    return;
  }
  const parent = snapshot.projection.nodes.find((node) => node.id === nodeId);
  if (!parent) throw new Error("Unknown parent nodeId on this canvas; use the matching turn's exact node_id");
  if (parent.running || parent.forkable === false)
    throw new Error(
      "The target node is still running. Wait for it to settle or use canvas_follow_up for additional details.",
    );
}

/** Tracks delegation intent and delivery; execution transcripts stay in the session tree. */
export class PixieTasks {
  private tasks = new Map<string, PixieTask>();
  private receipts = new Map<string, "started" | "done">();
  private canvases = new Map<string, CanvasIdentity[]>();
  private hosts = new Set<PixieTaskHost>();
  private admissions = new Map<string, Promise<void>>();
  private liveLegacyRuns = new Set<string>();
  private polling?: Promise<void>;
  private readonly legacyIds = new Map<string, string>();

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
      for (const { id, parentTaskId: _, ...task } of saved.tasks as (PixieTask & {
        id?: string;
        parentTaskId?: string;
      })[]) {
        if (
          !task.requestId ||
          (id !== undefined && id !== task.requestId) ||
          !task.target?.session ||
          !task.source?.id ||
          tasks.has(task.requestId)
        )
          throw new Error("Invalid Pixie delegation record");
        // A restored tracked task may have published an advisory before returning to a running state.
        if (task.uncertainRevision === undefined && tracksExecution(task)) task.uncertainRevision = task.revision;
        // Delivery is at least once; the stable event identity deduplicates its mutations.
        if (!task.nodeId) delete task.notification;
        else if (task.notification === "delivering") task.notification = "pending";
        tasks.set(task.requestId, task);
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
    const sources = new Map<string, Map<string, string>>();
    for (const task of this.tasks.values()) {
      if (task.target.canvasId !== undefined || !task.target.project?.path) continue;
      const key = JSON.stringify([task.source.sessionFile, task.source.sessionId, projectId(task.target.project)]);
      if (!sources.has(key)) sources.set(key, delegationBindings(task.source, task.target.project));
      const id = sources.get(key)!.get(task.requestId);
      if (id) this.legacyIds.set(task.requestId, id);
    }
    this.prune();
  }

  private parentOf(task: PixieTask) {
    const canvasId = task.target.canvasId ?? this.legacyIds.get(task.requestId);
    if (!task.parentNodeId || !canvasId) return;
    let parent: PixieTask | undefined;
    for (const candidate of this.tasks.values()) {
      if (
        candidate.nodeId !== task.parentNodeId ||
        candidate.source.sessionId !== task.source.sessionId ||
        candidate.target.session !== task.target.session ||
        projectId(candidate.target.project) !== projectId(task.target.project) ||
        (candidate.target.canvasId ?? this.legacyIds.get(candidate.requestId)) !== canvasId
      )
        continue;
      if (parent) return;
      parent = candidate;
    }
    return parent;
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
      const parents = new Set([...this.tasks.values()].map((task) => this.parentOf(task)?.requestId).filter(Boolean));
      const expired = [...this.tasks.values()].filter(
        (task) =>
          !parents.has(task.requestId) &&
          task.state !== "submitting" &&
          task.state !== "running" &&
          (task.state === "cancelled" ||
            task.notification === "delivered" ||
            (!task.nodeId && !tracksExecution(task))) &&
          Date.parse(task.updatedAt) < cutoff,
      );
      if (!expired.length) break;
      for (const task of expired) {
        recordSuccess(expiredSuccess, task);
        this.tasks.delete(task.requestId);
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
  private executionHost(project: ProjectInfo) {
    return [...this.hosts].find((host) => host.available(project));
  }
  private host(project: ProjectInfo) {
    const host = this.executionHost(project);
    if (!host)
      throw new Error("The delegated project's session is unavailable; reopen or reconnect it to resume tracking");
    return host;
  }

  async resolveCanvas(project: ProjectInfo, canvasId: string) {
    const sessions = await this.host(project).canvases(project);
    const session = sessions.find((row) => row.id === canvasId)?.path;
    if (!session) throw new Error("Canvas not found in this project");
    if (canvasIdAt(sessions, session) !== canvasId) throw new Error("Ambiguous canvasId in this project");
    return { project, canvasId, session };
  }

  async archivedCanvasId(project: ProjectInfo, conversation: string, path: string, nodeId: string) {
    const ids = new Set<string | undefined>();
    for (const task of this.tasks.values()) {
      if (
        task.source.sessionId === conversation &&
        projectId(task.target.project) === projectId(project) &&
        task.target.session === path &&
        task.nodeId === nodeId
      )
        ids.add(task.target.canvasId);
    }
    if (ids.size !== 1 || ids.has(undefined)) return;
    const current = canvasIdAt(await this.host(project).canvases(project), path);
    if (ids.has(current)) return current;
  }

  async verifiedTasks(tasks: Iterable<PixieTask>) {
    const catalogs = new Map<string, { id: string; path: string }[]>();
    const verified: PixieTask[] = [];
    for (const task of tasks) {
      const { project, session } = task.target;
      const expected = task.target.canvasId ?? this.legacyIds.get(task.requestId);
      if (!expected) continue;
      const host = this.executionHost(project);
      if (!host) continue;
      const key = projectId(project);
      let sessions = catalogs.get(key);
      if (!sessions) {
        sessions = await host.canvases(project).catch(() => []);
        catalogs.set(key, sessions);
      }
      if (canvasIdAt(sessions, session) === expected) verified.push(task);
    }
    return verified;
  }

  async restoreCanvasIds(conversation?: string, project?: ProjectInfo, check?: () => void) {
    if (!this.legacyIds.size) return;
    const candidates = [...this.tasks.values()].filter(
      (task) =>
        this.legacyIds.has(task.requestId) &&
        (conversation === undefined || conversation === task.source.sessionId) &&
        (!project || projectId(project) === projectId(task.target.project)),
    );
    const verified = await this.verifiedTasks(candidates);
    check?.();
    this.persistBindings(verified);
  }

  private withBindings(verified: (PixieTask | undefined)[], tasks = this.tasks) {
    for (const candidate of verified) {
      if (!candidate) continue;
      const canvasId = this.legacyIds.get(candidate.requestId);
      if (!canvasId) continue;
      const task = tasks.get(candidate.requestId);
      if (!task || task.target.canvasId) continue;
      if (tasks === this.tasks) tasks = new Map(tasks);
      tasks.set(task.requestId, { ...task, target: { ...task.target, canvasId } });
    }
    return tasks;
  }

  private persistBindings(verified: (PixieTask | undefined)[]) {
    const tasks = this.withBindings(verified);
    if (tasks !== this.tasks) this.save({ tasks });
  }

  findNode({ canvasId, nodeId }: CanvasTarget, project?: ProjectInfo, conversation?: string, session?: string) {
    const matches: PixieTask[] = [];
    let foreign = false;
    for (const task of this.tasks.values()) {
      if (task.nodeId !== nodeId) continue;
      const bound = task.target.canvasId ?? this.legacyIds.get(task.requestId);
      if (project && projectId(project) !== projectId(task.target.project)) {
        if (bound === canvasId) foreign = true;
        continue;
      }
      if (bound === canvasId) matches.push(task);
      else if (session && task.target.session === session) throw new Error(unverifiedCanvas);
    }
    if (matches.length > 1) throw new Error("Ambiguous delegation for this canvasId and nodeId");
    const task = matches[0];
    if ((!task && foreign) || (task && conversation !== undefined && task.source.sessionId !== conversation))
      throw new Error("Delegation belongs to another project, host or Pixie conversation");
    if (!task) return;
    if (session && session !== task.target.session) throw new Error("Task session does not match this canvas");
    return structuredClone(task);
  }

  private checkBinding(task: PixieTask, canvasId: string) {
    const bound = task.target.canvasId ?? this.legacyIds.get(task.requestId);
    if (!bound) throw new Error(unverifiedCanvas);
    if (bound !== canvasId) throw new Error("Task does not belong to this canvasId");
  }

  private addressedTask(canvasId: string, requestId: string, conversation?: string, resolved?: PixieTaskTarget) {
    const task = this.get(requestId);
    if (conversation !== undefined && task.source.sessionId !== conversation)
      throw new Error("Task belongs to another Pixie conversation");
    this.checkBinding(task, canvasId);
    if (
      resolved &&
      (resolved.canvasId !== canvasId ||
        task.target.session !== resolved.session ||
        projectId(task.target.project) !== projectId(resolved.project))
    )
      throw new Error("Task session does not match this canvas");
    if (!task.target.canvasId && !resolved) throw new Error(unverifiedCanvas);
    return { ...task, target: { ...task.target, canvasId } };
  }

  private tracked(canvasId: string, nodeId: string, conversation?: string, target?: PixieTaskTarget) {
    const task = this.findNode({ canvasId, nodeId }, target?.project, conversation, target?.session);
    if (!task) throw new Error("No verified delegation for this canvasId and nodeId");
    return this.addressedTask(canvasId, task.requestId, conversation, target);
  }

  details(nodeId: string, target: PixieTaskTarget & { canvasId: string }) {
    const task = this.tracked(target.canvasId, nodeId, undefined, target);
    this.persistBindings([task]);
    return taskDetails(task);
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
    for (const id of this.legacyIds.keys())
      if (!tasks.has(id) || tasks.get(id)?.target.canvasId) this.legacyIds.delete(id);
    for (const id of this.liveLegacyRuns) {
      const task = tasks.get(id);
      if (!task || !tracksExecution(task)) this.liveLegacyRuns.delete(id);
    }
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
        const { notification, purpose, createdAt, updatedAt } = task;
        return {
          ...taskState(task),
          notification,
          purpose,
          createdAt,
          updatedAt,
          ...(conversation === undefined || !task.target.canvasId ? {} : { destination: taskDestination(task) }),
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
    if (!task) throw new Error("Unknown delegation");
    return structuredClone(task);
  }
  ancestors(id: string): PixieTask[] {
    const ancestors: PixieTask[] = [],
      seen = new Set([id]);
    let parent = this.parentOf(this.get(id));
    while (parent && !seen.has(parent.requestId)) {
      seen.add(parent.requestId);
      ancestors.push(structuredClone(parent));
      parent = this.parentOf(parent);
    }
    return ancestors;
  }
  private patch(id: string, patch: Partial<PixieTask>) {
    const task = this.tasks.get(id)!;
    const changed = taskUpdateFields.some((field) => Object.hasOwn(patch, field) && patch[field] !== task[field]);
    const updated = { ...task, ...patch, updatedAt: new Date().toISOString() };
    if (!updated.nodeId) delete updated.notification;
    this.save({ tasks: new Map(this.tasks).set(id, updated) });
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

  isDeliveringTo(sessionId: string) {
    for (const task of this.tasks.values())
      if (task.source.sessionId === sessionId && task.notification === "delivering") return true;
    return false;
  }

  /** An ID-only purge is unsafe if any source matches just one half of the identity. */
  hasConflictingSource(sessionId: string, path: string) {
    const key = canonicalPath(path);
    for (const { source } of this.tasks.values()) {
      const sameFile = !!source.sessionFile && canonicalPath(source.sessionFile) === key;
      if ((source.sessionId === sessionId) !== sameFile) return true;
    }
    return false;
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

  async delegate(
    command: CanvasCommand,
    source: PixieTaskSource,
    target: PixieTaskTarget,
    check?: () => void,
  ): Promise<{ task: PixieTask; duplicate?: boolean }> {
    if (command.action !== "delegate" || !command.text?.trim() || !command.acceptance?.trim())
      throw new Error("Delegation requires text and acceptance checks");
    if (command.promptOverride)
      throw new Error("Use a task's model options or include persona instructions in its text");
    if (!command.canvasId || (target.canvasId && command.canvasId !== target.canvasId))
      throw new Error("Canvas identity mismatch");
    target = { ...target, canvasId: command.canvasId };
    const nodeId = command.nodeId;
    const parent = nodeId
      ? this.findNode({ canvasId: command.canvasId, nodeId }, target.project, source.sessionId, target.session)
      : undefined;
    if (parent) {
      if (parent.state === "cancelled") throw new Error("This delegation was cancelled");
      if (parent.state !== "settled" && parent.state !== "interrupted")
        throw new Error("Wait for the task to settle before delegating");
    }
    const key = delegationKey(
      command,
      parent?.requestId ?? source.id,
      projectId(target.project),
      target.session,
      nodeId,
    );
    // A cancelled delegation is dead intent: the same command must be able to
    // start fresh work. Live and uncertain keys still dedup retries.
    const duplicate = async (id: string) => {
      const pending = this.admissions.get(id);
      if (pending) await pending;
      check?.();
      const current = () => this.addressedTask(command.canvasId, id, source.sessionId, target);
      let task = current();
      if (!task.nodeId && tracksExecution(task)) {
        const host = this.host(target.project);
        const readStatus = host.requestStatus?.(target);
        if (readStatus) {
          const status = await readStatus(id, true);
          check?.();
          if (status?.nodeId) this.observeStatus(current(), status);
        } else {
          const snapshot = await host.snapshot(target);
          check?.();
          if (snapshot) this.recordSnapshot(current(), snapshot, true);
        }
        task = current();
      }
      if (task.nodeId && task.state !== "cancelled") this.persistBindings([parent, task]);
      return { task, duplicate: true };
    };
    const replay = () =>
      [...this.tasks.values()].find(
        (task) => task.source.sessionId === source.sessionId && task.key === key && task.state !== "cancelled",
      );
    const previous = replay();
    if (previous) return duplicate(previous.requestId);
    const host = this.host(target.project);
    const snapshot = host.prepare ? await host.prepare(target, nodeId ?? undefined) : await host.snapshot(target);
    check?.();
    // Recheck mutable journal state after host I/O, immediately before admission.
    if (
      parent &&
      [this.get(parent.requestId), ...this.ancestors(parent.requestId)].some((task) => task.state === "cancelled")
    )
      throw new Error("This delegation or its parent was cancelled");
    const admitted = replay();
    if (admitted) return duplicate(admitted.requestId);
    if (!snapshot?.runtime.available || !snapshot.graph) throw new Error("Open a writable PiX graph session first");
    checkCanvasParent(snapshot, target, nodeId);
    const id = randomUUID(),
      now = new Date().toISOString();
    const task: PixieTask = {
      key,
      source,
      target,
      purpose: command.purpose ?? command.text,
      acceptance: command.acceptance,
      ...(command.label ? { label: command.label } : {}),
      ...(command.completion === "notify" ? { completion: command.completion } : {}),
      instruction: command.text,
      parentNodeId: nodeId,
      requestId: id,
      state: "submitting",
      revision: 1,
      uncertainRevision: null,
      createdAt: now,
      updatedAt: now,
    };
    // Persist intent before admission: an ambiguous failure must never blindly resubmit.
    this.save({ tasks: this.withBindings([parent], new Map(this.tasks)).set(id, task) });
    let release!: () => void;
    this.admissions.set(
      id,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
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
          nodeId,
          ...(nodeId === null ? { requireEmptySession: true } : {}),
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
      if (this.tasks.get(id)?.state === "submitting" || !this.tasks.get(id)?.nodeId) {
        const readStatus = host.requestStatus?.(target);
        const status = await readStatus?.(task.requestId, true).catch(() => undefined);
        if (status) this.observeStatus(this.tasks.get(id), status);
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
      release();
    }
    return { task: this.get(id) };
  }

  /** Called on authoritative graph snapshots, including background sessions. */
  observe(project: ProjectInfo, snapshot: SessionSnapshot) {
    const owner = projectId(project);
    for (const task of this.tasks.values()) {
      if (!task.target.canvasId || !tracksExecution(task) || projectId(task.target.project) !== owner) continue;
      const run = matchingRun(task, snapshot);
      if (!run) continue;
      // A UI snapshot's settled branch tip can belong to a later queued turn.
      // Status-capable hosts supply completion evidence by original request ID.
      const host = this.executionHost(task.target.project);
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
    const nodeId = run.requestNodeId ?? (legacy ? (task.nodeId ?? run.nodeId ?? undefined) : undefined);
    const leafId = legacy
      ? ((state === "running" ? task.leafId : undefined) ?? legacyRunLeaf(snapshot, nodeId))
      : run.requestLeafId;
    // Only a legacy run seen live can use its observed transition as completion
    // evidence. Replaying an old terminal snapshot or receipt is not a new run.
    if (legacy && state === "running") this.liveLegacyRuns.add(task.requestId);
    const finishedAtMs = state !== "running" && this.liveLegacyRuns.has(task.requestId) ? executionTimeMs() : undefined;
    this.recordExecution(
      task,
      state,
      { branchId: run.branchId, runId: run.runId, nodeId, leafId, error: run.error, finishedAtMs },
      legacy,
    );
    return run;
  }

  private observeStatus(task: PixieTask | undefined, status: GraphRequestStatus) {
    if (
      !task ||
      !tracksExecution(task) ||
      status.requestOrigin === "direct" ||
      status.requestId !== task.requestId ||
      status.status === "unknown"
    )
      return;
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
    if (
      evidence.nodeId &&
      (evidence.nodeId === task.parentNodeId ||
        !evidence.nodeId.startsWith("turn:") ||
        (task.nodeId && task.nodeId !== evidence.nodeId))
    )
      throw new Error("The execution host returned a conflicting delegation nodeId");
    const nodeId = task.nodeId ?? evidence.nodeId;
    const active = state === "submitting" || state === "running";
    const patch: Partial<PixieTask> = {
      state,
      branchId: evidence.branchId ?? task.branchId,
      runId: evidence.runId ?? task.runId,
      nodeId,
      leafId: evidence.leafId ?? (retainRefs ? task.leafId : undefined),
      error: evidence.error,
      finishedAtMs: evidence.finishedAtMs,
      retryAt: undefined,
      notification: !nodeId || active ? undefined : state === "cancelled" ? "delivered" : "pending",
    };
    // Token streams and repeat polls only write when the execution identity or state changes.
    if (Object.entries(patch).some(([key, value]) => task[key as keyof PixieTask] !== value))
      this.patch(task.requestId, { ...patch, target: task.target });
  }

  reconcile(): Promise<void> {
    return (this.polling ??= this.poll().finally(() => {
      this.polling = undefined;
    }));
  }
  private async poll() {
    if (this.legacyIds.size) await this.restoreCanvasIds();
    const groups = new Map<string, PixieTask[]>();
    for (const task of this.tasks.values()) {
      if (!task.target.canvasId || !tracksExecution(task) || this.admissions.has(task.requestId)) continue;
      const key = JSON.stringify([projectId(task.target.project), task.target.canvasId, task.target.session]);
      const group = groups.get(key);
      if (group) group.push(task);
      else groups.set(key, [task]);
    }
    await Promise.all(
      [...groups.values()].map(async (tasks) => {
        const target = tasks[0]!.target;
        let host: PixieTaskHost;
        try {
          host = this.host(target.project);
        } catch {
          return;
        }
        const readStatus = host.requestStatus?.(target);
        if (readStatus) {
          await Promise.all(
            tasks.map(async (task) => {
              const status = await readStatus(task.requestId).catch(() => undefined);
              if (status) this.observeStatus(this.tasks.get(task.requestId), status);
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
        if (snapshot?.session.path !== target.session || (target.canvasId && snapshot.session.id !== target.canvasId))
          return;
        for (const { requestId: id } of tasks) {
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
          this.patch(task.requestId, {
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

  update(command: CanvasCommand, target?: PixieTaskTarget) {
    if (command.action !== "updateTask") throw new Error("Expected a task update");
    const task = this.tracked(command.canvasId, command.nodeId, undefined, target);
    if (task.state === "cancelled" && command.taskState !== "cancelled")
      throw new Error("This delegation was cancelled");
    const completion = command.completion ?? task.completion ?? "followUp";
    if (
      completion === (task.completion ?? "followUp") &&
      (command.purpose === undefined || command.purpose === task.purpose) &&
      (command.acceptance === undefined || command.acceptance === task.acceptance) &&
      (command.taskState === undefined || command.taskState === task.state)
    ) {
      this.persistBindings([task]);
      return task;
    }
    const updated = this.patch(task.requestId, {
      target: task.target,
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
        if (
          child.state !== "cancelled" &&
          this.ancestors(child.requestId).some((parent) => parent.requestId === task.requestId)
        )
          this.patch(child.requestId, {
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
        !!task.target.canvasId &&
        !!task.nodeId &&
        task.notification === "pending" &&
        !task.blockedReason &&
        (task.state === "settled" || task.state === "interrupted" || task.state === "uncertain") &&
        (task.retryAt === undefined || task.retryAt <= Date.now()) &&
        !this.ancestors(task.requestId).some((parent) => parent.state === "cancelled"),
    );
  }
  delivery(id: string, revision: number, state: NonNullable<PixieTask["notification"]>, retryAt?: number) {
    const task = this.get(id);
    if (task.nodeId && task.revision === revision && task.state !== "cancelled")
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
        this.patch(task.requestId, { blockedReason: undefined, blockedProvider: undefined, retryAt: Date.now() });
  }
  async read(
    id: string,
    selection?: number | "report",
    target?: PixieTaskTarget & { canvasId: string },
    check?: () => void,
  ) {
    const current = () => (target ? this.addressedTask(target.canvasId, id, undefined, target) : this.get(id));
    let task = current();
    if (!task.target.canvasId) throw new Error(unverifiedCanvas);
    let output: unknown = null;
    try {
      if (tracksExecution(task) || task.leafId) {
        const host = this.host(task.target.project);
        const readStatus = host.requestStatus?.(task.target);
        let runningLeaf: string | undefined;
        if (tracksExecution(task)) {
          const status = await readStatus?.(task.requestId);
          check?.();
          if (status) this.observeStatus(current(), status);
          task = current();
          const running =
            status?.status === "running" &&
            status.requestOrigin !== "direct" &&
            status.requestId === task.requestId &&
            task.state === "running";
          if (running) runningLeaf = status.leafId;
          if (!readStatus || (task.state === "running" && !runningLeaf)) {
            const snapshot = await host.snapshot(task.target);
            check?.();
            if (snapshot) {
              task = current();
              const run = matchingRun(task, snapshot);
              if (!readStatus || run?.status === "running") {
                this.recordSnapshot(task, snapshot, !readStatus, run);
                task = current();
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
    check?.();
    this.persistBindings([task]);
    return { task, ancestors: this.ancestors(id), output };
  }
  // A queued turn moves the visible tip without changing the request that owns the run.
  private liveNode(run: CanvasRun, target: PixieTaskTarget, conversation?: string) {
    if (run.status !== "running" || !run.runId) return;
    // Only the host can establish direct admission. A delegated run can outlive its journal.
    if (run.requestOrigin === "direct") return runNodeId(run) ?? undefined;
    const task = run.requestId && this.tasks.get(run.requestId);
    if (
      !task ||
      task.source.sessionId !== conversation ||
      task.state !== "running" ||
      !task.nodeId ||
      task.target.canvasId !== target.canvasId ||
      task.target.session !== target.session ||
      projectId(task.target.project) !== projectId(target.project) ||
      task.branchId !== run.branchId ||
      task.runId !== run.runId ||
      (run.requestNodeId !== undefined && run.requestNodeId !== task.nodeId)
    )
      return;
    return task.nodeId;
  }

  async queue(
    command: Extract<CanvasCommand, { action: QueueAction | "inspect" }>,
    target: PixieTaskTarget & { canvasId: string },
    conversation: string,
    check: () => void | Promise<void>,
  ) {
    if (command.canvasId && command.canvasId !== target.canvasId) throw new Error("Canvas identity mismatch");
    const host = this.host(target.project);
    const snapshot = await host.snapshot(target);
    await check();
    if (snapshot && (snapshot.session.id !== target.canvasId || snapshot.session.path !== target.session))
      throw new Error("Canvas session identity changed");
    const node = (run: CanvasRun) => this.liveNode(run, target, conversation);
    if (command.action === "inspect") return canvasRuns(snapshot, snapshot?.runtime.available ? node : undefined);
    if (!snapshot?.runtime.available || !snapshot.graph) throw new Error("Canvas is read-only or unavailable");
    const matches = snapshot.graph.runs.filter((run) => node(run) === command.nodeId);
    const run = matches[0];
    if (!run || matches.length !== 1) throw new Error("No accessible running queue for this canvasId and nodeId");
    const { queueId, action, canvasId, nodeId } = command;
    const address = { graphId: snapshot.graph.id, branchId: run.branchId, runId: run.runId };
    if (action === "clearQueue") {
      await host.control(target, { action: "clearQueue", ...address });
    } else {
      if (!queueId || !run.runtime?.queuedMessages?.some((message) => message.id === queueId))
        throw new Error("Queued message not found on that run");
      await host.control(target, {
        action: "updateQueuedMessage",
        id: queueId,
        ...(action === "editQueued"
          ? { operation: "edit", text: command.text! }
          : { operation: action === "removeQueued" ? "remove" : "steer" }),
        ...address,
      });
    }
    return { ok: true, action, canvasId, nodeId, queueId };
  }

  async controlNode(
    command: Extract<CanvasCommand, { action: "stop" | "steer" | "followUp" }>,
    target: PixieTaskTarget,
    check: () => void,
  ) {
    const host = this.host(target.project);
    const snapshot = await host.snapshot(target);
    check();
    if (
      !command.nodeId ||
      !snapshot ||
      snapshot.session.id !== command.canvasId ||
      snapshot.session.path !== target.session
    )
      throw new Error("Running canvas node is unavailable");
    if (this.findNode(command, target.project, undefined, target.session))
      throw new Error("The delegation changed while resolving this node");
    if (!snapshot.runtime.available) throw new Error("Canvas is read-only or unavailable");
    const active = snapshot.graph?.runs.find((run) => runNodeId(run) === command.nodeId);
    if (!active || active.status !== "running" || !active.runId)
      throw new Error("That node is not running on this canvas");
    if (!this.liveNode(active, target)) throw new Error("Use the original delegated nodeId to control this run");
    const run = { graphId: snapshot.graph!.id, branchId: active.branchId, runId: active.runId };
    await host.control(
      target,
      command.action === "stop"
        ? { action: "branchAbort", ...run }
        : { action: command.action, text: command.text ?? "", images: command.images, ...run },
    );
    return { ok: true, canvasId: command.canvasId, nodeId: command.nodeId, action: command.action };
  }

  async control(
    command: CanvasCommand,
    source: PixieTaskSource,
    check?: () => void,
    target?: PixieTaskTarget,
  ): Promise<{ task: PixieTask; duplicate?: boolean; receipt?: "started" | "done" }> {
    if (command.action !== "followUp" && command.action !== "steer" && command.action !== "stop")
      throw new Error("Expected a tracked run control");
    const current = () => this.tracked(command.canvasId, command.nodeId, source.sessionId, target);
    const task = current();
    if (task.state === "cancelled" && command.action !== "stop") throw new Error("This delegation was cancelled");
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          source.id,
          task.requestId,
          command.action,
          command.text ?? "",
          command.images?.map((image) => [image.mimeType, image.data]) ?? [],
        ]),
      )
      .digest("hex");
    const duplicate = (task: PixieTask) => {
      this.persistBindings([task]);
      return { task, duplicate: true, receipt: this.receipts.get(key) };
    };
    if (this.receipts.has(key)) return duplicate(task);
    const host = this.host(task.target.project),
      snapshot = await host.snapshot(task.target);
    check?.();
    if (
      snapshot &&
      (!snapshot.runtime.available ||
        snapshot.session.id !== command.canvasId ||
        snapshot.session.path !== task.target.session)
    )
      throw new Error("Canvas session identity changed");
    const latest = current();
    if (latest.state === "cancelled" && command.action !== "stop") throw new Error("This delegation was cancelled");
    if (this.receipts.has(key)) return duplicate(latest);
    const run = matchingRun(latest, snapshot);
    if (run?.requestNodeId && run.requestNodeId !== command.nodeId)
      throw new Error("The delegated run no longer matches this nodeId");
    const readStatus = host.requestStatus?.(task.target);
    if (!run || run.status !== "running" || latest.state === "settled" || latest.state === "interrupted") {
      if ((!snapshot || (readStatus && !run)) && tracksExecution(latest))
        throw new Error("The delegated run is unavailable; reconnect its execution host to control it");
      throw new Error("The delegated run has ended; delegate a continuation instead");
    }
    this.save({ receipts: new Map(this.receipts).set(key, "started") });
    const input: AgentControl =
      command.action === "stop"
        ? { action: "branchAbort", branchId: run.branchId, runId: run.runId }
        : {
            action: command.action,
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
      const receipts = new Map(this.receipts);
      receipts.delete(key);
      this.save({ receipts });
      throw error;
    }
    this.save({ tasks: this.withBindings([latest]), receipts: new Map(this.receipts).set(key, "done") });
    this.observe(task.target.project, next);
    if (command.action === "stop" && tracksExecution(this.get(task.requestId))) {
      const status = await readStatus?.(task.requestId).catch(() => undefined);
      if (status) this.observeStatus(this.tasks.get(task.requestId), status);
    }
    return { task: this.get(task.requestId) };
  }
}

function taskState(task: PixieTask) {
  return {
    canvasId: task.target.canvasId,
    nodeId: task.nodeId,
    parentNodeId: task.parentNodeId,
    state: task.state,
    revision: task.revision,
    error: task.target.canvasId ? task.error : unverifiedCanvas,
  };
}
export function taskSummary(task: PixieTask) {
  return {
    ...taskState(task),
    completion: task.completion ?? "followUp",
    ...(task.label ? { label: task.label } : {}),
    notification: task.notification,
  };
}
export function taskDetails(task: PixieTask) {
  return {
    ...taskSummary(task),
    purpose: task.purpose,
    acceptance: task.acceptance,
    instruction: task.instruction,
    source: { text: task.source.text },
  };
}
/** Attributable execution evidence for automatic delivery. */
export function taskResult(task: PixieTask, output: unknown) {
  if (!task.target.canvasId || !task.nodeId) throw new Error("A completion requires a confirmed execution node");
  const reply = output as { text?: string; unavailable?: string } | null;
  return {
    purpose: task.purpose,
    acceptance: task.acceptance,
    report: reply?.text ?? "",
    unavailable: reply?.unavailable,
    task: taskState(task),
  };
}
export function taskEventId(task: PixieTask) {
  const id = `${task.requestId}:${task.revision}`;
  return task.uncertainRevision === task.revision && task.state !== "uncertain" ? `${id}:final` : id;
}
