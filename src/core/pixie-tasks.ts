import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentControl, DelegationDestination, ProjectInfo, SessionSnapshot } from "../shared/types.js";
import { projectId } from "../shared/types.js";
import type { CanvasCommand } from "../shared/canvas.js";
import { durableWrite } from "./graph-files.js";
import { debugLog } from "./debug-log.js";

export interface PixieTaskTarget { project: ProjectInfo; session: string }
export interface PixieTaskSource { id: string; text: string; sessionId: string; sessionFile?: string }
export interface PixieTaskHost {
  available(target: PixieTaskTarget): boolean;
  snapshot(target: PixieTaskTarget): Promise<SessionSnapshot | undefined>;
  control(target: PixieTaskTarget, input: AgentControl): Promise<SessionSnapshot>;
  read(target: PixieTaskTarget, leafId: string, limit?: number): Promise<unknown>;
}
export interface PixieTask {
  id: string;
  key: string;
  source: PixieTaskSource;
  parentTaskId?: string;
  target: PixieTaskTarget;
  completion?: "notify" | "followUp";
  purpose: string;
  acceptance: string;
  instruction: string;
  parentNodeId: string | null;
  requestId: string;
  branchId?: string;
  runId?: string;
  nodeId?: string;
  leafId?: string;
  state: "submitting" | "running" | "settled" | "interrupted" | "uncertain" | "cancelled";
  revision: number;
  createdAt: string;
  updatedAt: string;
  error?: string;
  notification?: "pending" | "delivering" | "delivered";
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
  return createHash("sha256").update(JSON.stringify([sourceId, project, session,
    command.nodeId, command.text, command.purpose ?? command.text, command.acceptance, command.images?.map(image => [image.mimeType, image.data]) ?? [],
    command.provider, command.modelId, command.thinkingLevel, command.branch ?? false, ...(command.newSession ? ["newSession"] : []), ...(command.completion === "notify" ? ["notify"] : [])])).digest("hex");
}

/** Tracks delegation intent and delivery; execution transcripts stay in the session tree. */
export class PixieTasks {
  private tasks = new Map<string, PixieTask>();
  private receipts = new Map<string, "started" | "done">();
  private hosts = new Set<PixieTaskHost>();
  private admissions = new Set<string>();
  private polling?: Promise<void>;
  private persistenceError?: Error;

  /** Set when the saved journal could not be read and was quarantined instead. */
  readonly loadError?: Error;

  constructor(private readonly file: string) {
    if (!existsSync(file)) return;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (saved.version !== 1 || !Array.isArray(saved.tasks) || !Array.isArray(saved.receipts))
        throw new Error("Invalid Pixie delegation journal");
      for (const task of saved.tasks as PixieTask[]) {
        if (!task.id || !task.target?.session || !task.source?.id) throw new Error("Invalid Pixie delegation record");
        // Delivery is at least once; the stable event identity deduplicates its mutations.
        if (task.notification === "delivering") task.notification = "pending";
        this.tasks.set(task.id, task);
      }
      this.receipts = new Map(saved.receipts);
    } catch (error) {
      // An unreadable journal must not take its host down: delegation intent is
      // auxiliary and the session tree survives without it. Quarantine the file
      // beside its replacement and start empty.
      this.loadError = error instanceof Error ? error : new Error(String(error));
      try {
        rmSync(`${file}.corrupt`, { force: true });
        renameSync(file, `${file}.corrupt`);
      } catch (move) { debugLog("pixie: journal quarantine", move); }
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
    // Leaf-first: ancestors() walks parent links, so a parent must never leave
    // living children behind. Each pass removes the newly exposed leaves.
    for (;;) {
      const parents = new Set([...this.tasks.values()].map(task => task.parentTaskId).filter(Boolean));
      const expired = [...this.tasks.values()].filter(task => !parents.has(task.id)
        && task.state !== "submitting" && task.state !== "running"
        && (task.state === "cancelled" || task.notification === "delivered")
        && Date.parse(task.updatedAt) < cutoff);
      if (!expired.length) break;
      for (const task of expired) this.tasks.delete(task.id);
      changed = true;
    }
    // Receipts only guard event redelivery; the oldest are the least relevant.
    while (this.receipts.size > 500) {
      const oldest = this.receipts.keys().next().value;
      if (oldest === undefined) break;
      this.receipts.delete(oldest);
      changed = true;
    }
    if (changed) {
      try { this.save(); } catch (error) { debugLog("pixie: delegation journal prune", error); }
    }
  }

  addHost(host: PixieTaskHost) { this.hosts.add(host); return () => this.hosts.delete(host); }
  private host(target: PixieTaskTarget) {
    const host = [...this.hosts].find(host => host.available(target));
    if (!host) throw new Error("The delegated project's session is unavailable; reopen or reconnect it to resume tracking");
    return host;
  }
  private save() {
    if (this.persistenceError) throw this.persistenceError;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      durableWrite(this.file, JSON.stringify({ version: 1, tasks: [...this.tasks.values()], receipts: [...this.receipts] }) + "\n");
    } catch (error) {
      // Never admit work or acknowledge an event using memory that failed to persist.
      this.persistenceError = new Error(`Pixie task persistence failed; restart after resolving the storage error: ${String(error)}`);
      throw this.persistenceError;
    }
  }
  list() { return structuredClone([...this.tasks.values()]); }

  destination(id: string, conversation: string): DelegationDestination | undefined {
    const task = this.tasks.get(id);
    if (!task || task.source.sessionId !== conversation) return;
    return { taskId: task.id, projectId: projectId(task.target.project), sessionPath: task.target.session,
      nodeId: task.nodeId, purpose: task.purpose };
  }

  get(id: string) {
    const task = this.tasks.get(id);
    if (!task) throw new Error("Unknown delegation task ID");
    return structuredClone(task);
  }
  ancestors(id: string): PixieTask[] {
    const ancestors: PixieTask[] = [], seen = new Set([id]);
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
    Object.assign(task, patch, { updatedAt: new Date().toISOString() });
    this.save();
    return this.get(id);
  }
  clear() { this.tasks.clear(); this.receipts.clear(); this.save(); }

  existingIndependent(command: CanvasCommand, source: PixieTaskSource, project: string) {
    const key = delegationKey(command, source.id, project, null);
    return [...this.tasks.values()].find(task => task.key === key && task.state !== "cancelled");
  }

  async delegate(command: CanvasCommand, source: PixieTaskSource, target: PixieTaskTarget, parentTaskId?: string) {
    if (this.persistenceError) throw this.persistenceError;
    if (!command.text?.trim() || !command.acceptance?.trim())
      throw new Error("Delegation requires text and acceptance checks");
    if (command.nodeId === undefined) throw new Error("Specify the parent nodeId (null for a root)");
    if (command.promptOverride) throw new Error("Use a task's model options or include persona instructions in its text");
    // Tool argument order and a refreshed canvas context must not change admission identity.
    const key = delegationKey(command, parentTaskId ?? source.id, projectId(target.project), command.newSession ? null : target.session);
    // A cancelled delegation is dead intent: the same command must be able to
    // start fresh work. Live and uncertain keys still dedup retries.
    const previous = [...this.tasks.values()].find(task => task.key === key && task.state !== "cancelled");
    if (previous) return { task: this.get(previous.id), duplicate: true };
    const host = this.host(target);
    const snapshot = await host.snapshot(target);
    // Recheck mutable journal state after host I/O, immediately before admission.
    if (parentTaskId && [this.get(parentTaskId), ...this.ancestors(parentTaskId)].some(task => task.state === "cancelled"))
      throw new Error("This delegation or its parent was cancelled");
    const admitted = [...this.tasks.values()].find(task => task.key === key && task.state !== "cancelled");
    if (admitted) return { task: this.get(admitted.id), duplicate: true };
    if (!snapshot?.runtime.available || !snapshot.graph) throw new Error("Open a writable PiX graph session first");
    if (command.nodeId === null && (snapshot.projection.nodes.length || snapshot.graph.runs.some(run => run.status === "running")))
      throw new Error("This session already has a root or a running prompt. For an independent task, pass newSession=true; for a continuation, specify its parent nodeId.");
    if (command.nodeId !== null) {
      const parent = snapshot.projection.nodes.find(node => node.id === command.nodeId);
      if (!parent) throw new Error(command.sessionPath
        ? "Unknown parent nodeId in this archive. Read node_id from its interval page, or trace the source entry to its user message and use turn:<user entry id>."
        : "Unknown parent nodeId; inspect the session for an exact ID");
      if (parent.forkable === false) throw new Error("Choose a parent node that is not running");
    }
    const id = `pixie-task-${randomUUID()}`, now = new Date().toISOString();
    const task: PixieTask = { id, key, source, target, parentTaskId, purpose: command.purpose ?? command.text,
      acceptance: command.acceptance, ...(command.completion === "notify" ? { completion: command.completion } : {}), instruction: command.text, parentNodeId: command.nodeId,
      requestId: id, state: "submitting", revision: 1, createdAt: now, updatedAt: now };
    this.tasks.set(id, task);
    this.save(); // Persist intent before admission: an ambiguous failure must never blindly resubmit.
    this.admissions.add(id);
    try {
      const instructions = [command.text];
      if (command.purpose && command.purpose !== command.text)
        instructions.push(`Purpose and constraints:\n${command.purpose}`);
      instructions.push(`Required deliverables and checks:\n${command.acceptance}`);
      const next = await host.control(target, { action: "promptAt", requestId: task.requestId,
        nodeId: command.nodeId, ...(command.nodeId === null ? { requireEmptySession: true } : {}), text: instructions.join("\n\n"), images: command.images, provider: command.provider,
        modelId: command.modelId, thinkingLevel: command.thinkingLevel, forceFork: command.branch });
      this.observe(target.project, next);
      if (this.tasks.get(id)?.state === "submitting")
        this.patch(id, { state: "uncertain", error: "Admission returned without a matching run; inspect before retrying", notification: "pending" });
    } catch (error) {
      if (this.tasks.get(id)?.state !== "cancelled")
        this.patch(id, { state: "uncertain", error: String(error), notification: "pending" });
    } finally { this.admissions.delete(id); }
    return { task: this.get(id) };
  }

  /** Called on authoritative graph snapshots, including background sessions. */
  observe(project: ProjectInfo, snapshot: SessionSnapshot) {
    for (const task of this.tasks.values()) {
      if (!["submitting", "running", "uncertain"].includes(task.state)
        || task.target.session !== snapshot.session.path || projectId(task.target.project) !== projectId(project)) continue;
      const run = snapshot.graph?.runs.find(run => run.requestId === task.requestId
        || Boolean(task.runId && run.runId === task.runId));
      if (!run) continue;
      const node = snapshot.projection.nodes.find(node => node.id === run.nodeId);
      const state = run.status === "running" ? "running" : run.status === "interrupted" ? "interrupted" : "settled";
      const patch: Partial<PixieTask> = { state, branchId: run.branchId, runId: run.runId,
        nodeId: run.nodeId ?? task.nodeId, leafId: state === "running" ? task.leafId ?? node?.leafEntryId : node?.leafEntryId ?? task.leafId, error: run.error };
      if (state === "running") { patch.notification = undefined; patch.retryAt = undefined; }
      if (state !== "running" && task.state !== state) { patch.notification = "pending"; patch.retryAt = undefined; }
      // Token streams should not cause journal writes; only identity and lifecycle changes do.
      if (Object.entries(patch).some(([key, value]) => task[key as keyof PixieTask] !== value)) this.patch(task.id, patch);
    }
  }

  reconcile(): Promise<void> {
    return (this.polling ??= this.poll().finally(() => { this.polling = undefined; }));
  }
  private async poll() {
    const groups = new Map<string, PixieTaskTarget>();
    for (const task of this.tasks.values()) if (["submitting", "running", "uncertain"].includes(task.state))
      groups.set(JSON.stringify(task.target), task.target);
    await Promise.all([...groups.values()].map(async target => {
      let snapshot: SessionSnapshot | undefined;
      try { snapshot = await this.host(target).snapshot(target); } catch { return; } // Offline targets retain their durable state.
      if (!snapshot) return;
      this.observe(target.project, snapshot);
      for (const task of this.tasks.values()) {
        if (task.target.session !== target.session || projectId(task.target.project) !== projectId(target.project)
          || !["running", "submitting"].includes(task.state) || this.admissions.has(task.id)) continue;
        if (snapshot.graph?.runs.some(run => run.requestId === task.requestId || Boolean(task.runId && run.runId === task.runId))) continue;
        // A reopened/reused mainline can lose its in-memory run identity. Preserve
        // the last known transcript reference and ask for review, never infer success.
        const node = snapshot.projection.nodes.find(node => node.id === task.nodeId);
        this.patch(task.id, { state: "uncertain", notification: "pending", leafId: node?.leafEntryId ?? task.leafId,
          error: "The original run is no longer present (restart, replacement or deletion); inspect its recorded output before continuing" });
      }
    }));
  }

  update(command: CanvasCommand) {
    const task = this.get(command.taskId!);
    const completion = command.completion ?? task.completion ?? "followUp";
    if (completion === (task.completion ?? "followUp") && (command.purpose === undefined || command.purpose === task.purpose)
      && (command.acceptance === undefined || command.acceptance === task.acceptance)
      && (command.taskState === undefined || command.taskState === task.state)) return task;
    const updated = this.patch(task.id, {
      purpose: command.purpose ?? task.purpose, acceptance: command.acceptance ?? task.acceptance,
      completion: completion === "notify" ? completion : undefined,
      revision: task.revision + 1,
      retryAt: undefined, attempts: undefined, lastFailure: undefined, blockedReason: undefined, blockedProvider: undefined,
      ...(command.taskState === "cancelled" ? { state: "cancelled" as const, notification: "delivered" as const }
        : task.notification ? { notification: "pending" as const } : {}),
    });
    if (command.taskState === "cancelled") {
      for (const child of this.tasks.values()) if (child.state !== "cancelled" && this.ancestors(child.id).some(parent => parent.id === task.id))
        this.patch(child.id, { state: "cancelled", revision: child.revision + 1, notification: "delivered", retryAt: undefined });
    }
    return updated;
  }
  pending() {
    return this.ready()[0];
  }
  ready() {
    return this.list().filter(task => task.notification === "pending" && !task.blockedReason
      && task.state !== "cancelled"
      && (task.retryAt === undefined || task.retryAt <= Date.now())
      && !this.ancestors(task.id).some(parent => parent.state === "cancelled"));
  }
  delivery(id: string, revision: number, state: NonNullable<PixieTask["notification"]>, retryAt?: number) {
    const task = this.get(id);
    if (task.revision === revision && task.state !== "cancelled")
      this.patch(id, { notification: state, retryAt: state === "pending" ? retryAt : undefined,
        ...(state === "delivered" ? { attempts: undefined, lastFailure: undefined, blockedReason: undefined, blockedProvider: undefined } : {}) });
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
  async read(id: string, limit?: number) {
    let task = this.get(id), leafId = task.leafId;
    let output: unknown = null;
    try {
      if (task.state === "running" || task.state === "submitting") {
        const snapshot = await this.host(task.target).snapshot(task.target);
        if (snapshot) {
          this.observe(task.target.project, snapshot);
          task = this.get(id);
          const run = snapshot.graph?.runs.find(run => run.runId === task.runId && run.branchId === task.branchId);
          leafId = snapshot.projection.nodes.find(node => node.id === run?.nodeId)?.leafEntryId ?? task.leafId;
        }
      }
      if (leafId) output = await this.host(task.target).read(task.target, leafId, limit);
    } catch (error) {
      // Requirements remain readable even when the execution host is disconnected.
      output = { unavailable: error instanceof Error ? error.message : String(error) };
    }
    return { task, ancestors: this.ancestors(id), output };
  }
  async control(command: CanvasCommand, source: PixieTaskSource) {
    if (this.persistenceError) throw this.persistenceError;
    const task = this.get(command.taskId!);
    if (task.state === "cancelled" && command.action !== "stop") throw new Error("This delegation was cancelled");
    const key = createHash("sha256").update(JSON.stringify([source.id, task.id, command.action,
      command.text ?? "", command.images?.map(image => [image.mimeType, image.data]) ?? []])).digest("hex");
    if (this.receipts.has(key)) return { task, duplicate: true, receipt: this.receipts.get(key) };
    const host = this.host(task.target), snapshot = await host.snapshot(task.target);
    const latest = this.get(task.id);
    if (latest.state === "cancelled" && command.action !== "stop") throw new Error("This delegation was cancelled");
    if (this.receipts.has(key)) return { task: latest, duplicate: true, receipt: this.receipts.get(key) };
    const run = snapshot?.graph?.runs.find(run => run.runId === task.runId && run.branchId === task.branchId);
    if (!run || run.status !== "running") throw new Error("The delegated run has ended; delegate a continuation instead");
    this.receipts.set(key, "started"); this.save();
    const input: AgentControl = command.action === "stop"
      ? { action: "branchAbort", branchId: run.branchId, runId: run.runId }
      : { action: command.action as "steer" | "followUp", graphId: snapshot!.graph!.id,
        branchId: run.branchId, runId: run.runId, text: command.text ?? "", images: command.images };
    let next: SessionSnapshot;
    try {
      next = await host.control(task.target, input);
    } catch (error) {
      // The attempt failed visibly: free the receipt so an identical retry can
      // reach the host again instead of reporting itself as an applied duplicate.
      this.receipts.delete(key); this.save();
      throw error;
    }
    this.receipts.set(key, "done"); this.save();
    this.observe(task.target.project, next);
    return { task: this.get(task.id) };
  }
}

/** Tool-facing results drop journal internals: the admission key and the source's session identity. */
export function taskSummary(task: PixieTask) {
  return { id: task.id, state: task.state, revision: task.revision, parentTaskId: task.parentTaskId,
    completion: task.completion ?? "followUp", nodeId: task.nodeId, error: task.error, notification: task.notification };
}
export function taskDetails(task: PixieTask) {
  return { ...taskSummary(task), target: task.target, purpose: task.purpose,
    acceptance: task.acceptance, instruction: task.instruction, source: { text: task.source.text } };
}
/** Compact, attributable execution evidence. Keep the full report on the task host. */
export function taskResult(task: PixieTask, output: unknown) {
  const page = output as { messages?: { role?: string; text?: string; truncated?: boolean }[]; text?: string; unavailable?: string } | null;
  const last = page?.messages?.slice().reverse().find(message => message.role === "assistant" && message.text);
  const text = last?.text ?? page?.text ?? "";
  return { purpose: task.purpose, acceptance: task.acceptance, report: text.slice(-2000),
    truncated: Boolean(last?.truncated || text.length > 2000), unavailable: page?.unavailable,
    task: { id: task.id, state: task.state, revision: task.revision, error: task.error } };
}
export const taskEventId = (task: PixieTask) => `${task.id}:${task.revision}`;
