import { validateNodeLabel } from "../../shared/node-label.js";
import { refreshesSessionSnapshot } from "../session/agent-event-forwarder.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { GitService, type GitWorktreePlan } from "../git-service.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { GIT_WORKTREE_FAILURE_CUSTOM_TYPE, type GitWorktreeCreationFailure } from "../../shared/worktree-context.js";
import { Worker as ExportWorker } from "node:worker_threads";
import { sessionModifiedAt } from "./graph-files.js";
import { PiRuntime, type QueuedInput, type QueuedInputState, takeParkedSession } from "../agent/pi-runtime.js";
import type { SessionManager } from "../agent/pi-sdk.js";
import { debugLog } from "../debug-log.js";
import { GraphSnapshotCache } from "./graph-snapshot.js";
import { descendantIds } from "./graph-export.js";
import { requestConversationArchive } from "../archive/conversation-archive-client.js";
import type { ArchiveMode } from "../archive/conversation-archive-service.js";
import { BackgroundArchive, pixConversationArchiveExtension } from "../archive/extensions/conversation-archive.js";
import { GraphFiles, type BranchRecord, type GraphRequestReceipt } from "./graph-files.js";
import { durableWrite } from "../durable-write.js";
import {
  encodeSession,
  parseStrict,
  readStrict,
  validateSessionData,
  type SessionData,
} from "../session/session-codec.js";
import {
  modelForContinuation,
  projectSessionGraph,
  promptRecall,
  SNAPSHOT_WINDOW_BYTES,
  searchGraphNodeIds,
  turnNodeId,
  userEntryOf,
  windowEntries,
} from "../../shared/session.js";
import { PromptAdmissionRejected, type GraphRequestStatus } from "../../shared/request-status.js";
import type {
  AgentControl,
  DesktopEvent,
  GraphNode,
  GraphRequestOrigin,
  RawSessionEntry,
  RuntimeModel,
  RuntimeState,
  SessionProjection,
  SessionSnapshot,
} from "../../shared/types.js";
import { PROMPT_DISPLAY_CUSTOM_TYPE, PROMPT_OVERRIDE_CUSTOM_TYPE } from "../../shared/types.js";

type PromptAt = Extract<AgentControl, { action: "promptAt" }> & {
  requestOrigin: GraphRequestOrigin;
  timestamp?: string;
  worktreePlan?: GitWorktreePlan;
};
// Internal correlation only; the public agent.control validator intentionally
// does not accept requestId on direct prompt actions.
type CorrelatedPrompt = Extract<AgentControl, { action: "prompt" }> & { requestId: string; label?: string };
type Worker = {
  pi: PiRuntime;
  work?: Promise<void>;
  snapshot?: SessionSnapshot;
  before?: Set<string>;
  loadFailed?: boolean;
};
function pendingPrompt(request: BranchRecord["request"], parentNodeId: string | null, runtime: RuntimeState) {
  const model =
    request.provider && request.modelId
      ? runtime.model?.provider === request.provider && runtime.model.id === request.modelId
        ? runtime.model
        : { provider: request.provider, id: request.modelId }
      : runtime.model;
  return {
    text: request.text,
    ...(request.label ? { label: request.label } : {}),
    parentNodeId,
    images: request.images,
    timestamp: request.timestamp,
    model,
    thinkingLevel: request.thinkingLevel ?? runtime.thinkingLevel,
  };
}
/** Persona switches land on the interturn tail after a node's last assistant
 * reply. Forking rewinds to the node's own state, so those switches are dropped
 * from the copied history and the chain re-links through them; switches from
 * the node's ancestry stay, which is exactly the inherited persona at fork. */
/** Reverse of `graph.canonical`: the branch-local id behind a canonical one. */
function localIdOf(record: BranchRecord, canonicalId: string): string {
  for (const [local, canonical] of Object.entries(record.inherited)) if (canonical === canonicalId) return local;
  return canonicalId;
}
function trimInterturnOverrides(
  entries: RawSessionEntry[],
  node: { rawEntryIds: string[] } | undefined,
): RawSessionEntry[] {
  if (!node) return entries;
  const byId = new Map(entries.map((e) => [e.id, e]));
  let boundaryIndex = -1;
  for (const id of node.rawEntryIds) {
    const entry = byId.get(id);
    if (!entry) continue;
    const index = entries.indexOf(entry);
    // The conversation body ends at the last assistant reply; a turn without
    // one (failed or interrupted) still owns its tail from the user entry on.
    if (
      (entry as { message?: { role?: string } }).message?.role === "assistant" ||
      (entry as { message?: { role?: string } }).message?.role === "user"
    )
      boundaryIndex = Math.max(boundaryIndex, index);
  }
  if (boundaryIndex === -1) return entries;
  const removed = new Set(
    entries
      .slice(boundaryIndex + 1)
      .filter((e) => e.type === "custom" && e.customType === PROMPT_OVERRIDE_CUSTOM_TYPE)
      .map((e) => e.id),
  );
  if (!removed.size) return entries;
  const resolve = (id: string | null): string | null => {
    while (id && removed.has(id)) id = byId.get(id)?.parentId ?? null;
    return id;
  };
  return entries.filter((e) => !removed.has(e.id)).map((e) => ({ ...e, parentId: resolve(e.parentId) }));
}
function snapshotParent(id: string, entries: Map<string, RawSessionEntry>): string | null {
  const seen = new Set<string>();
  let entry = entries.get(id);
  while (entry && !seen.has(entry.id)) {
    seen.add(entry.id);
    if (entry.type === "message" && (entry.message as { role?: string })?.role === "user") return turnNodeId(entry.id);
    entry = entry.parentId ? entries.get(entry.parentId) : undefined;
  }
  return null;
}

/** One owner per graph; SDK runtimes themselves remain independent. */
export class GraphRuntime {
  readonly main: PiRuntime;
  emit: PiRuntime["emit"];
  constructor(...args: ConstructorParameters<typeof PiRuntime>) {
    this.emit = args[2];
    this.main = new PiRuntime(args[0], args[1], (event) => this.publish(event), args[3], args[4]);
    this.main.configureSessionResources = (pi, options) => this.configureSessionResources(pi, options);
    this.main.onQueuedInput = (message, state) => this.saveQueuedInput("main", message, state);
  }
  private readonly nodeWaiters = new Map<string, () => void>();
  private publish(event: DesktopEvent) {
    if (
      event.type === "agent" &&
      event.payload.type === "message_end" &&
      typeof event.payload.runId === "string" &&
      (event.payload.message as { role?: string } | undefined)?.role === "user"
    )
      this.nodeWaiters.get(event.payload.runId)?.();
    if (
      this.archive?.enabled &&
      !this.archive.disposed &&
      event.type === "agent" &&
      event.payload.type === "entry_appended" &&
      ["message", "custom_message", "context_edit", "label_change", "session_info"].includes(
        (event.payload.entry as { type?: string } | undefined)?.type ?? "",
      ) &&
      !this.archiveBranchRunning(event.payload.branchId ?? "main")
    )
      this.scheduleArchive();
    this.emit(
      event.type === "sessions" && this.graph ? { type: "sessions", payload: { current: this.snapshot() } } : event,
    );
  }
  state() {
    return this.main.state();
  }
  adoptCatalog(input: AgentControl) {
    return this.main.adoptCatalog(input);
  }
  adoptBroker(source: PiRuntime) {
    return this.main.adoptBroker(source);
  }
  graph?: GraphFiles;
  private workers = new Map<string, Worker>();
  private admission: Promise<unknown> = Promise.resolve();
  private mainWork?: Promise<void>;
  private preparations = new Map<string, AbortController>();
  private accepted = new Map<string, Promise<SessionSnapshot>>();
  private storageError?: string;
  private writeFailure?: string;
  private revision = 0;
  private epoch = randomUUID();
  private stopping = false;
  private deleting = false;
  private deletionRecovery?: { snapshot: SessionSnapshot; tools: string[] };
  private lastMain?: SessionSnapshot;
  private rootRunId = "";
  private rootError?: string;
  private rootBefore = new Set<string>();
  private rootRequest?: PromptAt;
  private snapshotCache = new GraphSnapshotCache();
  private requestNodes = new WeakMap<SessionProjection, { requestId: string; node?: GraphNode }>();

  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    const result = this.admission.then(job, job);
    this.admission = result.catch(() => {});
    return result;
  }
  /** True while a failed node deletion waits for a reopen or fresh session to recover. */
  get recovering() {
    return Boolean(this.deletionRecovery);
  }
  /** A failed persistence check requires rebuilding this session from disk. */
  get needsReopen() {
    return Boolean(this.writeFailure);
  }
  private failStorage(error: unknown) {
    this.writeFailure ??= `Reopen this session to recover a storage failure: ${String(error)}`;
    this.storageError = this.writeFailure;
    this.main.neverPark();
    this.archive?.cancel();
    this.notify();
  }
  private persist<T>(write: () => T): T {
    try {
      return write();
    } catch (error) {
      this.failStorage(error);
      throw error;
    }
  }
  /** Cheap liveness probe for list decoration and guards; never bumps the snapshot revision. */
  get busy() {
    const state = this.state();
    return Boolean(
      state.isStreaming ||
      state.isCompacting ||
      state.isRetrying ||
      state.pendingMessageCount ||
      this.accepted.size ||
      this.mainWork ||
      [...this.workers.values()].some((worker) => worker.work),
    );
  }
  private notify(current?: SessionSnapshot) {
    if (!this.main.runtime && !this.lastMain && !this.deletionRecovery) return;
    try {
      this.emit({ type: "sessions", payload: { current: current ?? this.snapshot() } });
    } catch (e) {
      debugLog("graph-runtime: notify emit", e);
    }
  }
  private saveQueuedInput(branchId: string, message: QueuedInput, state: QueuedInputState) {
    const graph = this.graph;
    if (!graph) return;
    const record = graph.records.get(branchId);
    message.nodeId ??= this.snapshot().graph?.runs.find((run) => run.branchId === branchId)?.nodeId ?? null;
    const storedState = state === "interrupted" ? "prepared" : state;
    const receipt: GraphRequestReceipt =
      state === "settled" || state === "cancelled"
        ? { requestId: message.id, state }
        : {
            requestId: message.id,
            nodeId: message.nodeId,
            text: message.text,
            images: message.images,
            kind: message.kind,
            branchId,
            runId: record?.runId ?? this.rootRunId,
            state: storedState,
          };
    this.persist(() => graph.saveRequest(receipt));
    if (state === "interrupted" && !graph.recoveredInputs.some((input) => input.requestId === message.id))
      graph.recoveredInputs.push({
        requestId: message.id,
        text: message.text,
        nodeId: message.nodeId,
        images: message.images,
      });
  }
  private data(pi: PiRuntime): SessionData {
    const manager = pi.runtime.session.sessionManager;
    return structuredClone({ header: manager.getHeader(), entries: manager.getEntries() });
  }
  /** A branch's full transcript. Snapshots carry only a bounded window, so
   * read the live runtime's entries, falling back to the worker's file
   * snapshot (or the window itself before the main runtime opens). */
  private fullEntriesOf(id: string, windowed: SessionSnapshot): RawSessionEntry[] {
    if (id === "main") return this.main.runtime ? this.main.fullEntries() : windowed.entries;
    const worker = this.workers.get(id);
    return worker?.pi.runtime ? worker.pi.fullEntries() : (worker?.snapshot?.entries ?? []);
  }
  open(path: string): Promise<SessionSnapshot> {
    return this.exclusive(() => this.openInternal(path));
  }
  private async openInternal(path: string) {
    if (this.graph?.main === path && this.main.runtime && !this.deletionRecovery && !this.writeFailure)
      return this.snapshot();
    const recovery = this.deletionRecovery?.snapshot.session.path === path ? this.deletionRecovery : undefined;
    await this.closeInternal();
    // Reopening can recover or replace persisted history in the same runtime.
    // Only the unchanged, already-open fast path keeps its entry-pool epoch.
    this.epoch = randomUUID();
    this.deletionRecovery = recovery;
    this.stopping = false;
    const graph = new GraphFiles(path);
    graph.acquire();
    try {
      graph.load({ lazyBranchBytes: this.lazyBranchBytes });
      const pi = await this.main.pi();
      // Parse the main file once, through the same SDK manager openAt will run
      // on: validate its entries in place instead of a second strict parse of
      // identical bytes whose result would only be discarded. The SDK parser
      // silently skips bad lines, so the disk line count must still match. A
      // parked manager already validated these exact bytes and the file
      // identity proves they are unchanged, so both steps are skipped.
      let manager: SessionManager | undefined, entries: RawSessionEntry[] | undefined;
      const parked = takeParkedSession(path, this.main.dir);
      if (parked) {
        manager = parked;
        entries = manager.getEntries() as RawSessionEntry[];
      } else
        try {
          const lineCount = graph.countMainLines();
          const opened: SessionManager = pi.SessionManager.open(path, this.main.dir, this.main.cwd);
          const parsed = opened.getEntries() as RawSessionEntry[];
          validateSessionData({ header: (opened.getHeader?.() ?? {}) as Record<string, unknown>, entries: parsed });
          if (lineCount !== null && parsed.length + 1 !== lineCount)
            throw new Error("Some session records failed to load");
          manager = opened;
          entries = parsed;
        } catch (error) {
          debugLog("graph-runtime: strict main load after SDK parse", error);
          manager = undefined;
          entries = undefined;
        }
      if (!manager || !entries)
        entries = graph.readMain((list) => {
          const memory = pi.SessionManager.inMemory(this.main.cwd, undefined, list);
          return { header: memory.getHeader(), entries: memory.getEntries() };
        }).entries;
      const leaf =
        graph.hasSavedLeaf && (graph.leafId === null || entries.some((e) => e.id === graph.leafId))
          ? graph.leafId
          : (entries.at(-1)?.id ?? null);
      this.graph = graph;
      await this.main.openAt(path, leaf, manager);
      if (recovery) this.main.runtime.session.setActiveToolsByName(recovery.tools);
      for (const record of graph.records.values()) {
        this.workers.set(record.id, { pi: this.child(record) });
        this.hydrate(record, true);
      }
      this.storageError = undefined;
      this.writeFailure = undefined;
      this.deletionRecovery = undefined;
      if (graph.pendingOrigins.size) void this.hydrateBranches(graph);
      else if (graph.records.size || entries.some((entry) => entry.type === "message")) this.scheduleArchive();
      return this.snapshot();
    } catch (error) {
      await this.main.close().catch(() => {});
      graph.release();
      this.graph = undefined;
      throw error;
    }
  }
  create(sessionName?: string): Promise<SessionSnapshot> {
    return this.exclusive(async () => {
      await this.closeInternal();
      this.stopping = false;
      return this.openInternal(await this.main.createSessionFile(sessionName));
    });
  }
  private lazyBranchBytes = 4 << 20;
  private loadRecord(graph: GraphFiles, id: string) {
    const load = graph.pendingOrigins.get(id);
    if (!load) return graph.records.get(id);
    graph.pendingOrigins.delete(id);
    const record = this.persist(load);
    if (record) this.workers.set(id, { pi: this.child(record) });
    return record;
  }
  /** Writes, exports and indexing must see every fork and recovery error. */
  private loadOrigins(graph: GraphFiles) {
    for (const id of graph.pendingOrigins.keys()) this.loadRecord(graph, id);
  }
  /** Reads an idle branch transcript once, on demand. Running branches get
   * their snapshot from their own event stream; a failed read never retries. */
  private hydrate(record: BranchRecord | undefined, silent = false) {
    if (!record) return false;
    const worker = this.workers.get(record.id),
      graph = this.graph;
    if (
      !worker ||
      worker.snapshot ||
      worker.work ||
      worker.loadFailed ||
      this.stopping ||
      !graph ||
      graph.records.get(record.id) !== record
    )
      return false;
    try {
      worker.snapshot = this.fileSnapshot(record, graph.readBranch(record));
    } catch (error) {
      worker.loadFailed = true;
      record.error = String(error);
    }
    if (!silent) this.notify();
    return true;
  }
  /** Yield between branches so switching away cancels the remaining reads. */
  private async hydrateBranches(graph: GraphFiles) {
    // A prompt or export can read the remaining metadata while we yield.
    // Keep the initial IDs so their transcripts still join the canvas.
    const ids = [...graph.pendingOrigins.keys()];
    let index = 0;
    while (index < ids.length) {
      // Leave time for IPC round trips between synchronous reads. A chain of
      // immediates otherwise blocks each request behind another large branch.
      await delay(8);
      if (this.graph !== graph || this.stopping || this.deleting || this.writeFailure) return;
      try {
        const deadline = performance.now() + 8;
        let changed = false;
        do {
          const record = this.loadRecord(graph, ids[index++]!);
          if (!record || this.hydrate(record, true)) changed = true;
        } while (index < ids.length && performance.now() < deadline);
        if (changed) this.notify();
      } catch (error) {
        if (!this.writeFailure) this.failStorage(error);
        return;
      }
    }
    this.scheduleArchive();
  }
  /** SDK fork semantics without moving the runtime other clients are using. */
  copySession(entryId?: string): Promise<string> {
    return this.exclusive(async () => {
      if (!this.graph || !this.main.runtime) throw new Error("Open a writable graph first");
      if (this.mainWork || this.main.runtime.session.isStreaming)
        throw new Error("Wait for the main session to finish before copying it");
      const pi = await this.main.pi();
      const source = this.data(this.main);
      const manager = pi.SessionManager.inMemory(this.main.cwd, undefined, [source.header, ...source.entries]);
      let leaf = this.main.runtime.session.sessionManager.getLeafId();
      if (entryId) {
        const entry = source.entries.find((entry) => entry.id === entryId);
        if (!entry) throw new Error("Fork entry was not found in the main session");
        leaf = entry.parentId;
      } else if (!leaf) throw new Error("Empty session");
      if (leaf) manager.createBranchedSession(leaf);
      else manager.newSession();
      const output = {
        header: { ...manager.getHeader(), parentSession: this.graph.main },
        entries: manager.getEntries(),
      };
      const text = encodeSession(output);
      parseStrict(text);
      const path = join(this.main.dir ?? dirname(this.graph.main), `pix-fork-${randomUUID()}.jsonl`);
      durableWrite(path, text);
      return path;
    });
  }
  private child(record: BranchRecord) {
    const child = this.main.fork(
      (event) => {
        if (this.stopping) return;
        // A worker finishing initialization updates its branch inside this graph;
        // its private session file must never become the client's current view.
        if (event.type === "sessions") {
          const worker = this.workers.get(record.id);
          if (worker?.pi.runtime) {
            worker.snapshot = worker.pi.snapshot();
            this.notify();
          }
          return;
        }
        try {
          this.publish(event);
        } catch (e) {
          debugLog("graph-runtime: worker event emit", e);
        }
        if (event.type === "agent" && refreshesSessionSnapshot(event.payload.type)) {
          const worker = this.workers.get(record.id);
          if (worker?.pi.runtime) {
            try {
              worker.snapshot = worker.pi.snapshot();
              this.notify();
            } catch (e) {
              debugLog("graph-runtime: worker snapshot refresh", e);
            }
          }
        }
      },
      typeof record.header.cwd === "string" ? record.header.cwd : this.main.cwd,
    );
    child.onQueuedInput = (message, state) => this.saveQueuedInput(record.id, message, state);
    child.eventScope = { graphId: this.graph!.main, branchId: record.id, runId: record.runId };
    return child;
  }
  private fileSnapshot(record: BranchRecord, data: SessionData): SessionSnapshot {
    const path = this.graph!.path(record.id);
    const worker = this.workers.get(record.id);
    const runtime = worker?.snapshot?.runtime ?? this.state();
    const queue = worker?.pi.state();
    return {
      session: {
        id: String(data.header.id),
        path,
        cwd: String(data.header.cwd),
        created: String(data.header.timestamp),
        modified: sessionModifiedAt(path, String(data.header.timestamp)),
        messageCount: data.entries.length,
        firstMessage: record.request.text,
      },
      entries: data.entries,
      projection: projectSessionGraph(data.entries),
      runtime: {
        ...runtime,
        pendingMessageCount: queue?.pendingMessageCount ?? 0,
        queuedMessages: queue?.queuedMessages ?? [],
        isStreaming: false,
        isCompacting: false,
        isRetrying: false,
      },
    };
  }
  /** The merged history every read-side route walks. Before the first snapshot
   * the cache is empty; fall back to the base session so a caller that arrives
   * early sees history instead of an empty session. */
  private historyEntries(): RawSessionEntry[] {
    const cached = this.graph ? this.snapshotCache.fullHistory() : [];
    return cached.length ? cached : this.main.fullEntries();
  }
  private entryOwner(entryId: string) {
    const separator = entryId.indexOf(":");
    return separator > 0 && this.graph ? this.loadRecord(this.graph, entryId.slice(0, separator)) : undefined;
  }
  branchWindow(leafId: string | null, limit: number, byteLimit = SNAPSHOT_WINDOW_BYTES) {
    // Branch transcripts arrive lazily; the merged canonical entries carry both
    // the live branch's turns and the ones forked into their own files.
    if (!this.graph) return this.main.branchWindow(leafId, limit, byteLimit);
    let page = windowEntries(this.historyEntries(), leafId, limit, byteLimit);
    // A known canonical ID may arrive before its source's background hydrate,
    // including an ancestor of an already-visible child branch.
    while (!page.hasEarlier && !this.stopping) {
      const missing = page.entries.length ? page.entries[0]!.parentId : leafId;
      if (!missing || this.snapshotCache.entriesById.has(missing) || !this.hydrate(this.entryOwner(missing))) break;
      page = windowEntries(this.historyEntries(), leafId, limit, byteLimit);
    }
    return { ...page, session: this.graph.main, epoch: this.epoch };
  }
  entryById(id: string): RawSessionEntry | undefined {
    return (this.graph ? this.snapshotCache.entriesById.get(id) : undefined) ?? this.main.entryById(id);
  }
  resolveEntryPath(entryId: string, path: string): string {
    if (!this.entryById(entryId)) throw new Error("The source session entry is unavailable");
    const owner = this.entryOwner(entryId);
    const cwd = typeof owner?.header.cwd === "string" ? owner.header.cwd : this.main.cwd;
    if (!cwd) throw new Error("The source working directory is unavailable");
    return resolve(cwd, path);
  }
  private requestEvidence(pi: PiRuntime, projection: SessionProjection, requestId: string, record?: BranchRecord) {
    const canonical = (id: string) => (record ? this.graph!.canonical(record, id) : id);
    let cached = this.requestNodes.get(projection);
    if (cached?.requestId !== requestId) {
      let node: GraphNode | undefined;
      for (let i = projection.nodes.length - 1; i >= 0; i--) {
        const candidate = projection.nodes[i]!;
        if (record && Object.hasOwn(record.inherited, candidate.userEntryId)) continue;
        if (
          candidate.rawEntryIds.some((id) => {
            const entry = pi.entryById(id) ?? this.snapshotCache.entriesById.get(canonical(id));
            return (
              entry?.type === "custom" &&
              entry.customType === PROMPT_DISPLAY_CUSTOM_TYPE &&
              (entry.data as { requestId?: string } | undefined)?.requestId === requestId
            );
          })
        ) {
          node = candidate;
          break;
        }
      }
      cached = { requestId, node };
      this.requestNodes.set(projection, cached);
    }
    const node = cached.node;
    return node ? { nodeId: turnNodeId(canonical(node.userEntryId)), leafId: canonical(node.leafEntryId) } : {};
  }
  async waitForRequestNode(requestId: string) {
    const status = this.requestStatus(requestId);
    if (!status?.runId || status.status !== "running" || status.nodeId) return status;
    const work =
      status.branchId && status.branchId !== "main" ? this.workers.get(status.branchId)?.work : this.mainWork;
    if (!work) return status;
    const { runId } = status;
    const appended = new Promise<void>((resolve) => {
      const previous = this.nodeWaiters.get(runId);
      this.nodeWaiters.set(runId, () => {
        previous?.();
        resolve();
      });
    });
    try {
      await Promise.race([appended, work]);
      return this.requestStatus(requestId);
    } finally {
      this.nodeWaiters.delete(runId);
    }
  }
  requestStatus(requestId: string): GraphRequestStatus | undefined {
    const graph = this.graph;
    if (!graph) return;
    const running = (pi: PiRuntime, worker?: Worker, record?: BranchRecord) => {
      if (!pi.runtime) return { status: "running" as const };
      const snapshot = pi.snapshot();
      const evidence = this.requestEvidence(pi, snapshot.projection, requestId, record);
      // Entry events are deferred. Make an exact live leaf readable even if
      // this status query precedes the event that would refresh its history.
      if (evidence.leafId && !this.snapshotCache.entriesById.has(evidence.leafId)) {
        if (worker) worker.snapshot = snapshot;
        this.snapshot();
      }
      return { status: "running" as const, ...evidence };
    };
    return graph.requestStatus(
      requestId,
      this.writeFailure
        ? undefined
        : (branchId) => {
            if (branchId && branchId !== "main") {
              const record = graph.records.get(branchId);
              const worker = this.workers.get(branchId);
              if (record?.requestId === requestId && worker && (worker.work || this.preparations.has(record.runId)))
                return running(worker.pi, worker, record);
            } else if (this.rootRequest?.requestId === requestId && this.mainWork) return running(this.main);
            return { status: this.accepted.has(graph.requestFile(requestId)) ? "queued" : "idle" };
          },
    );
  }
  fullEntries(): RawSessionEntry[] {
    return this.graph ? this.historyEntries() : this.main.fullEntries();
  }
  searchEntries(query: string): string[] {
    if (!this.graph) return this.main.searchEntries(query);
    // Reuse the view's projection identity so the blob cache survives: a fresh
    // snapshot() object would rebuild every node's search text on each query.
    const projection = this.snapshotCache.projection ?? this.snapshot().projection;
    return searchGraphNodeIds(projection, this.historyEntries(), query);
  }
  promptRecall(): string[] {
    return promptRecall(this.historyEntries());
  }
  snapshot(nodeId?: string | null): SessionSnapshot {
    if (this.deletionRecovery) {
      const snapshot = this.deletionRecovery.snapshot;
      return { ...snapshot, graph: { ...snapshot.graph!, revision: ++this.revision } };
    }
    const main = this.main.runtime ? this.main.snapshot() : this.lastMain;
    if (!main || !this.graph) return main ?? this.main.snapshot();
    this.lastMain = main;
    const branchChanged = nodeId && this.hydrate(this.entryOwner(userEntryOf(nodeId)), true);
    this.snapshotCache.update(this.graph, main, this.workers, (id) => this.fullEntriesOf(id, main));
    const entries = this.snapshotCache.entriesById;
    const runs: NonNullable<SessionSnapshot["graph"]>["runs"] = [];
    const mainNode = main.projection.nodes.find((n) => n.id === main.projection.activeNodeId);
    const mainPending = Boolean(this.mainWork && (!mainNode || this.rootBefore.has(mainNode.userEntryId)));
    const mainRequest =
      this.rootRequest && this.requestEvidence(this.main, main.projection, this.rootRequest.requestId);
    runs.push({
      branchId: "main",
      runId: this.rootRunId,
      requestId: this.rootRequest?.requestId,
      requestOrigin: this.rootRequest ? this.rootRequest.requestOrigin : "direct",
      nodeId: mainPending ? null : main.projection.activeNodeId,
      ...(mainRequest && { requestNodeId: mainRequest.nodeId ?? null, requestLeafId: mainRequest.leafId }),
      ...(mainPending && this.rootRequest
        ? { pending: pendingPrompt(this.rootRequest, this.rootRequest.nodeId, main.runtime) }
        : {}),
      status: this.mainWork || main.runtime.isStreaming ? "running" : "idle",
      error: this.rootError,
      runtime: main.runtime,
    });
    const active = new Set<string>();
    if (this.mainWork || main.runtime.isStreaming) {
      const current = main.projection.nodes.find((n) => n.id === main.projection.activeNodeId);
      if (current && !this.rootBefore.has(current.userEntryId)) active.add(current.id);
    }
    for (const record of this.graph.records.values()) {
      const worker = this.workers.get(record.id);
      const snap = worker?.snapshot;
      if (!snap) continue;
      const error = this.snapshotCache.error(record.id);
      if (error) {
        runs.push({
          branchId: record.id,
          runId: record.runId,
          requestId: record.requestId,
          requestOrigin: record.request.requestOrigin,
          nodeId: null,
          ...(record.requestId && { requestNodeId: null }),
          status: "interrupted",
          error,
        });
        continue;
      }
      const node = snap.projection.activeNodeId;
      const ownNode =
        record.status !== "prepared" &&
        node &&
        !Object.hasOwn(record.inherited, userEntryOf(node)) &&
        (!worker.work || !worker.before?.has(userEntryOf(node)));
      const nodeId = ownNode ? turnNodeId(this.graph.canonical(record, userEntryOf(node!))) : null;
      const running = Boolean(worker?.work || record.status === "prepared");
      if (running && nodeId) active.add(nodeId);
      const request = record.requestId && this.requestEvidence(worker.pi, snap.projection, record.requestId, record);
      runs.push({
        branchId: record.id,
        runId: record.runId,
        requestId: record.requestId,
        requestOrigin: record.request.requestOrigin,
        nodeId,
        ...(request && { requestNodeId: request.nodeId ?? null, requestLeafId: request.leafId }),
        ...(!nodeId && running
          ? {
              pending: pendingPrompt(
                record.request,
                record.request.nodeId ?? (record.forkEntryId ? snapshotParent(record.forkEntryId, entries) : null),
                snap.runtime,
              ),
            }
          : {}),
        status: running ? "running" : record.status === "interrupted" ? "interrupted" : "idle",
        error: record.error,
        runtime: snap.runtime,
      });
    }
    // Tips of idle branches are the only nodes that continue in place — every
    // other compose forks. The projection carries this so the renderer never
    // re-derives it from run states.
    const continuable = new Set<string>();
    for (const run of runs) if (run.nodeId && run.status === "idle" && !run.error) continuable.add(run.nodeId);
    const { entries: values, projection } = this.snapshotCache.view(main, active, continuable);
    // The SDK appends the user entry after pre-prompt compaction. Keep the
    // admission clock through that handoff until the completion footer saves it.
    const timings = new Map(
      runs
        .filter((run) => run.status === "running" && run.nodeId)
        .map((run) => {
          const startedAt =
            run.branchId === "main"
              ? this.rootRequest?.timestamp
              : this.graph!.records.get(run.branchId)?.request.timestamp;
          const timing = run.runtime?.timing;
          return [run.nodeId, timing ?? (startedAt ? { startedAt, compactions: [] } : undefined)] as const;
        }),
    );
    const timedProjection = timings.size
      ? {
          ...projection,
          nodes: projection.nodes.map((node) => {
            const timing = timings.get(node.id);
            return timing ? { ...node, metrics: { ...node.metrics, ...timing } } : node;
          }),
        }
      : projection;
    const current = {
      ...main,
      runtime: this.writeFailure ? { ...main.runtime, available: false } : main.runtime,
      entries: values,
      projection: timedProjection,
      graph: {
        id: this.graph.main,
        epoch: this.epoch,
        revision: ++this.revision,
        branchCount: this.graph.records.size + this.graph.pendingOrigins.size,
        runs,
        storageError: this.storageError || this.graph.recoveryMessages.join("; ") || undefined,
        recoveredInputs: [...this.graph.recoveredInputs],
      },
    };
    if (branchChanged) this.notify(current);
    return current;
  }
  control(input: AgentControl, origin: GraphRequestOrigin = "direct"): Promise<unknown> {
    if (input.action === "abortConversationArchive") {
      if (input.graphId !== this.graph?.main) return Promise.reject(new Error("Open the same graph before cancelling"));
      this.archive?.cancel();
      return Promise.resolve();
    }
    if (
      this.writeFailure &&
      !["abort", "branchAbort", "newSession", "getModels", "getProviders", "commands", "promptAt"].includes(
        input.action,
      )
    )
      return Promise.reject(new Error(this.writeFailure));
    if (this.deleting) return Promise.reject(new Error("Node deletion is in progress"));
    if (this.deletionRecovery && input.action !== "newSession")
      return Promise.reject(new Error("Reopen this session to recover the failed node deletion"));
    if (input.action === "archiveConversation")
      return this.exclusive(async () => ({ work: this.archiveConversation(input.graphId) })).then(({ work }) => work);
    if (input.action === "deleteNode") return this.exclusive(() => this.deleteNode(input));
    if (input.action === "setLabel") return this.exclusive(() => this.setLabel(input));
    if (input.action === "setPromptOverride") return this.exclusive(() => this.setPromptOverride(input));
    if (input.action === "setPromptCustomization") {
      // Workers resolve their graph owner's current defaults before each run.
      this.main.promptCustomization = input.customization;
      this.notify();
      return Promise.resolve(this.snapshot());
    }
    if (input.action === "newSession") return this.create(input.sessionName);
    if (this.stopping && this.main.runtime && !["abort", "branchAbort", "promptAt"].includes(input.action))
      return Promise.reject(new Error("Session is closing"));
    if (
      input.action === "steer" ||
      input.action === "followUp" ||
      input.action === "clearQueue" ||
      input.action === "updateQueuedMessage"
    )
      return this.exclusive(async () => {
        const branchId = input.branchId ?? "main";
        const worker = this.workers.get(branchId);
        const runId = branchId === "main" ? this.rootRunId : this.graph?.records.get(branchId)?.runId;
        if (
          (input.graphId !== undefined && input.graphId !== this.graph?.main) ||
          (input.runId !== undefined && input.runId !== runId)
        )
          throw new Error("This run has already ended");
        const pi = branchId === "main" ? this.main : worker?.pi;
        if (!pi?.runtime || (branchId !== "main" && !worker?.work)) throw new Error("This run has already ended");
        await pi.control(input);
        if (worker) worker.snapshot = pi.snapshot();
        this.notify();
        return this.snapshot();
      });
    if (input.action === "branchAbort") {
      if (input.branchId === "main") {
        if (input.runId !== this.rootRunId) return Promise.reject(new Error("This run has already ended"));
        this.preparations.get(input.runId)?.abort(new Error("Session operation cancelled"));
        const settled = this.mainWork;
        return this.main.control({ action: "abort" }).then(async () => {
          await settled?.catch(() => {});
          if (this.writeFailure) throw new Error(this.writeFailure);
          return this.snapshot();
        });
      }
      const record = this.graph?.records.get(input.branchId);
      if (!record || record.runId !== input.runId) return Promise.reject(new Error("Unknown or stale run"));
      const worker = this.workers.get(record.id);
      if (!worker) return Promise.resolve(this.snapshot());
      this.preparations.get(input.runId)?.abort(new Error("Session operation cancelled"));
      const settled =
        worker.work ?? (record.requestId ? this.accepted.get(this.graph!.requestFile(record.requestId)) : undefined);
      const abort = worker.pi.runtime ? worker.pi.control({ action: "abort" }) : Promise.resolve();
      return abort.then(async () => {
        await settled?.catch(() => {});
        if (this.writeFailure) throw new Error(this.writeFailure);
        return this.snapshot();
      });
    }
    if (input.action === "promptAt") return this.acceptAt({ ...input, requestOrigin: origin });
    if (input.action === "exportJsonl" || input.action === "exportHtml")
      return this.exclusive(async () => ({
        work: this.exportTree(input),
      })).then(({ work }) => work);
    if (input.action === "exportBranchSession")
      return this.exclusive(async () => ({ work: this.exportBranch(input) })).then(({ work }) => work);
    if (input.action === "abort")
      this.preparations.get(this.rootRunId)?.abort(new Error("Session operation cancelled"));
    if (
      [
        "abort",
        "abortBash",
        "abortCompaction",
        "abortRetry",
        "getModels",
        "getProviders",
        "commands",
        "systemPromptPreview",
      ].includes(input.action)
    )
      return this.main
        .control(input)
        .then((result) => (result && typeof result === "object" && "projection" in result ? this.snapshot() : result));
    // Prompt lifetime stays outside admission, so creating a sibling never waits for it.
    if (input.action === "prompt")
      return this.exclusive(async () => {
        if (this.mainWork) throw new Error("Main session is already running");
        this.beginMainRun();
        const work = this.main.control(input).then(() => this.snapshot());
        this.mainWork = work.then(
          () => {},
          () => {},
        );
        void work
          .finally(() => {
            this.mainWork = undefined;
            this.scheduleArchive();
          })
          .catch(() => {});
        return { work };
      }).then(({ work }) => work);
    return this.exclusive(async () => {
      const result = await this.main.control(input);
      if ((input.action === "fork" || input.action === "clone") && this.main.runtime)
        return this.openInternal(this.main.runtime.session.sessionFile);
      if (this.graph && this.main.runtime)
        this.persist(() => this.graph!.saveLeaf(this.main.runtime.session.sessionManager.getLeafId()));
      this.scheduleArchive();
      return result && typeof result === "object" && "projection" in result ? this.snapshot() : result;
    });
  }
  private async setLabel(input: Extract<AgentControl, { action: "setLabel" }>) {
    const graph = this.graph;
    if (!graph || !this.main.runtime) throw new Error("Open a writable graph first");
    const node = this.snapshot().projection.nodes.find((node) => node.rawEntryIds.includes(input.entryId));
    if (!node) throw new Error("Label target was not found in this graph");
    const label = input.label === undefined ? undefined : validateNodeLabel(input.label) || undefined;
    const branchId = node.branchId ?? "main";
    const worker = this.workers.get(branchId);
    if (branchId === "main" ? this.mainWork || this.state().isStreaming : worker?.work)
      throw new Error("Wait for this branch to finish before editing labels");
    if (branchId === "main") {
      try {
        await this.main.control({ ...input, label });
      } catch (error) {
        this.failStorage(error);
        throw error;
      }
      this.persist(() => graph.sealMain(this.data(this.main)));
      this.persist(() => graph.saveLeaf(this.main.runtime.session.sessionManager.getLeafId()));
    } else {
      const record = graph.records.get(branchId);
      if (record) this.hydrate(record);
      if (!record || !worker?.snapshot) throw new Error("Branch source is unavailable");
      const pi = await this.main.pi();
      const manager = pi.SessionManager.open(graph.path(branchId), this.main.dir, this.main.cwd);
      const local = manager
        .getEntries()
        .find((entry: RawSessionEntry) => graph.canonical(record, entry.id) === input.entryId);
      if (!local || Object.hasOwn(record.inherited, local.id))
        throw new Error("Label target is not owned by this branch");
      this.persist(() => manager.appendLabelChange(local.id, label));
      const data = this.persist(() =>
        graph.seal(record, { header: manager.getHeader(), entries: manager.getEntries() }),
      );
      worker.snapshot = this.fileSnapshot(record, data);
    }
    this.notify();
    this.scheduleArchive();
    return this.snapshot();
  }
  // The override lands on the active branch's tip: the next prompt on that
  // branch runs under it, and forks inherit it from the ancestry.
  private async setPromptOverride(input: Extract<AgentControl, { action: "setPromptOverride" }>) {
    const graph = this.graph;
    if (!graph || !this.main.runtime) throw new Error("Open a writable graph first");
    if (this.mainWork || this.state().isStreaming)
      throw new Error("Wait for this branch to finish before changing personas");
    try {
      await this.main.control(input);
    } catch (error) {
      this.failStorage(error);
      throw error;
    }
    this.persist(() => graph.sealMain(this.data(this.main)));
    this.persist(() => graph.saveLeaf(this.main.runtime.session.sessionManager.getLeafId()));
    this.notify();
    this.scheduleArchive();
    return this.snapshot();
  }
  private acceptAt(input: PromptAt): Promise<SessionSnapshot> {
    try {
      const graph = this.graph;
      if (!graph) throw new Error("Open a writable graph first");
      const file = graph.requestFile(input.requestId);
      const pending = this.accepted.get(file);
      if (this.stopping || this.writeFailure) {
        const reason = this.stopping ? "Session is closing" : this.writeFailure!;
        if (!pending && graph.requestStatus(input.requestId) === undefined) throw new PromptAdmissionRejected(reason);
        throw new Error(reason);
      }
      if (pending) return pending;
      input = { ...input, timestamp: new Date().toISOString() };
      if (existsSync(file)) {
        const saved = JSON.parse(readFileSync(file, "utf8"));
        if (saved.state === "rejected")
          throw new PromptAdmissionRejected(saved.result?.error ?? "Prompt was rejected before admission");
        if (saved.state !== "queued") return Promise.resolve(this.snapshot());
        // A retry must preserve the input already acknowledged on disk.
        input = { ...saved, action: "promptAt", timestamp: saved.timestamp ?? input.timestamp };
      } else {
        this.persist(() => graph.saveRequest({ ...input, state: "queued" }));
      }
      const request = this.exclusive(async () => {
        if (this.graph !== graph) throw new Error("Session changed; submitted input has been retained");
        return this.startAt(input);
      });
      this.accepted.set(file, request);
      void request.finally(() => this.accepted.delete(file)).catch(() => {});
      return request;
    } catch (error) {
      return Promise.reject(error);
    }
  }
  private async deleteNode(input: Extract<AgentControl, { action: "deleteNode" }>) {
    const graph = this.graph;
    if (!graph || !this.main.runtime || this.stopping || input.graphId !== graph.main)
      throw new Error("Open the same writable graph before deleting a node");
    const state = this.state();
    if (
      this.mainWork ||
      this.accepted.size ||
      [...this.workers.values()].some((worker) => worker.work) ||
      state.isStreaming ||
      state.isCompacting ||
      state.isRetrying ||
      state.pendingMessageCount ||
      this.main.runtime.session.isBashRunning
    )
      throw new Error("Stop running tasks before deleting a node");
    this.loadOrigins(graph);
    const before = this.snapshot();
    const node = before.projection.nodes.find((node) => node.id === input.nodeId);
    if (!node) throw new Error("Node no longer exists");
    if (graph.recoveryMessages.length) throw new Error("Resolve the session storage errors before deleting a node");
    this.deleting = true;
    const manager = this.main.runtime.session.sessionManager;
    const activeTools: string[] = this.main.runtime.session.getActiveToolNames();
    let failure: unknown;
    try {
      // Dispose writers before rewriting their files. Shutdown extensions may append
      // entries, so GraphFiles reads the final disk state after disposal.
      const closed = await Promise.allSettled([
        this.main.close(),
        ...[...this.workers.values()].map((worker) => worker.pi.close()),
      ]);
      const failed = closed.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      try {
        graph.deleteNode(node.userEntryId, manager.getLeafId());
      } catch (error) {
        if (existsSync(join(graph.dir, "delete-pending.json"))) graph.finishDeletion();
        else failure = error;
      }
      graph.records.clear();
      graph.recoveredInputs.length = 0;
      graph.load();
      this.workers.clear();
      this.snapshotCache = new GraphSnapshotCache();
      this.lastMain = undefined;
      // Deletion breaks append-only history: invalidate renderer pools and
      // in-flight reads before publishing any snapshot of the rebuilt sources.
      this.epoch = randomUUID();
      this.rootRunId = "";
      this.rootRequest = undefined;
      this.rootBefore.clear();
      this.main.eventScope = undefined;
      await this.main.openAt(
        graph.main,
        failure ? manager.getLeafId() : graph.hasSavedLeaf ? graph.leafId : manager.getLeafId(),
      );
      this.main.runtime.session.setActiveToolsByName(activeTools);
      for (const record of graph.records.values()) {
        const data = graph.readBranch(record);
        this.workers.set(record.id, { pi: this.child(record), snapshot: this.fileSnapshot(record, data) });
      }
      if (!this.snapshot().projection.nodes.length && before.runtime.model) {
        const model = this.main.runtime.session.modelRuntime.getModel(
          before.runtime.model.provider,
          before.runtime.model.id,
        );
        if (model) {
          await this.main.runtime.session.setModel(model);
          this.main.runtime.session.setThinkingLevel(before.runtime.thinkingLevel);
          graph.saveLeaf(this.main.runtime.session.sessionManager.getLeafId());
        }
      }
      this.notify();
    } catch (error) {
      // A partially committed journal must finish before any new session writes.
      // Publish an explicitly unavailable snapshot instead of advertising a dead runtime.
      await this.main.close().catch(() => {});
      this.deletionRecovery = {
        tools: activeTools,
        snapshot: {
          ...before,
          runtime: { ...before.runtime, available: false },
          graph: {
            ...before.graph!,
            storageError: `Reopen this session to recover the failed node deletion: ${String(error)}`,
          },
        },
      };
      this.notify();
      throw error;
    } finally {
      this.deleting = false;
      this.scheduleArchive();
    }
    if (failure) throw failure;
    return this.snapshot();
  }
  private beginMainRun(request?: PromptAt) {
    this.rootRequest = request;
    this.rootBefore = new Set(this.main.fullEntries().map((entry) => entry.id));
    this.rootError = undefined;
    if (this.graph) {
      this.rootRunId = randomUUID();
      this.main.eventScope = { graphId: this.graph.main, branchId: "main", runId: this.rootRunId };
    }
  }
  private async startAt(input: PromptAt) {
    if (this.stopping || !this.graph || !this.main.runtime) throw new Error("Open a writable graph first");
    if (this.writeFailure) throw new Error(this.writeFailure);
    const graph = this.graph;
    this.loadOrigins(graph);
    const duplicate = [...graph.records.values()].find((r) => r.requestId === input.requestId);
    if (duplicate) {
      if (!input.worktree) return this.snapshot();
      this.hydrate(duplicate);
      if (!this.workers.has(duplicate.id))
        this.workers.set(duplicate.id, {
          pi: this.child(duplicate),
          snapshot: this.fileSnapshot(duplicate, graph.readBranch(duplicate)),
        });
      delete duplicate.error;
      return this.launchBranch(duplicate, input, undefined, this.state().thinkingLevel);
    }
    const rejectAdmission = (error: string): never => {
      this.persist(() =>
        graph.saveRequest({
          requestId: input.requestId,
          requestOrigin: input.requestOrigin,
          state: "rejected",
          result: { error },
        }),
      );
      throw new PromptAdmissionRejected(error);
    };
    const snapshot = this.snapshot(input.nodeId);
    if (
      input.requireEmptySession &&
      (snapshot.projection.nodes.length || snapshot.graph?.runs.some((run) => run.status === "running"))
    )
      rejectAdmission(
        "This session already has a root or a running prompt. Select a relevant settled nodeId to continue or fork. A new session is appropriate only when its work needs a separate root.",
      );
    const node = input.nodeId ? snapshot.projection.nodes.find((n) => n.id === input.nodeId) : undefined;
    if (input.nodeId && (!node || !node.forkable)) rejectAdmission("Choose a node that is not running to branch from");
    if (input.forceFork && !node) rejectAdmission("Choose an existing node to create a branch");
    const limit = Math.min(64, Math.max(1, Number.parseInt(process.env.PIX_MAX_PARALLEL_RUNS ?? "8", 10) || 8));
    if ([...this.workers.values()].filter((w) => w.work).length + (this.mainWork ? 1 : 0) >= limit)
      rejectAdmission(`${limit} branches are running. Stop one before starting another.`);
    const root = this.main.snapshot();
    const onMain =
      !input.forceFork &&
      !input.worktree &&
      !this.mainWork &&
      !root.runtime.isStreaming &&
      (input.nodeId === root.projection.activeNodeId ||
        (!input.nodeId && !root.entries.some((e) => e.type === "message")));
    if (onMain) {
      this.beginMainRun(input);
      const receipt = { ...input, branchId: "main", runId: this.rootRunId, state: "prepared" as const };
      this.persist(() => graph.saveRequest(receipt));
      const abort = new AbortController();
      this.preparations.set(this.rootRunId, abort);
      this.mainWork = this.preparePrompt(this.main, input, abort.signal);
      try {
        await this.mainWork;
        abort.signal.throwIfAborted();
      } catch (error) {
        this.mainWork = undefined;
        this.rootError = String(error);
        this.persist(() => graph.finishRequest(receipt, "interrupted", this.main.fullEntries(), this.rootError));
        this.notify();
        throw error;
      } finally {
        this.preparations.delete(this.rootRunId);
      }
      const work = this.main.control({
        action: "prompt",
        text: input.text,
        images: input.images,
        submittedAt: input.timestamp,
        requestId: input.requestId,
        label: input.label,
      } as CorrelatedPrompt);
      const settled = work
        .then(
          () => {
            const data = this.data(this.main);
            this.persist(() => graph.sealMain(data));
            this.persist(() => graph.finishRequest(receipt, "settled", data.entries));
          },
          (error) => {
            this.rootError = String(error);
            this.persist(() => graph.finishRequest(receipt, "interrupted", this.main.fullEntries(), this.rootError));
          },
        )
        .finally(() => {
          try {
            if (this.main.runtime)
              this.persist(() => graph.saveLeaf(this.main.runtime.session.sessionManager.getLeafId()));
          } finally {
            if (this.mainWork === settled) this.mainWork = undefined;
            this.notify();
            this.scheduleArchive();
          }
        })
        .catch((error) => {
          if (!this.writeFailure) this.storageError = String(error);
        });
      this.mainWork = settled;
      return this.snapshot();
    }
    const parentId = node?.branchId ?? "main";
    const parent = parentId === "main" ? root : this.workers.get(parentId)?.snapshot;
    if (!parent) return rejectAdmission("Branch source is unavailable");
    const parentRecord = graph.records.get(parentId);
    // The fork point can sit beyond the snapshot's bounded window; scan and
    // copy the parent's full transcript, not the window the wire carries.
    const parentEntries = this.fullEntriesOf(parentId, parent);
    if (
      !input.forceFork &&
      !input.worktree &&
      parentRecord &&
      !parentRecord.error &&
      !this.workers.get(parentId)?.work &&
      parent.projection.activeNodeId &&
      input.nodeId === turnNodeId(graph.canonical(parentRecord, userEntryOf(parent.projection.activeNodeId)))
    ) {
      parentRecord.requestId = input.requestId;
      parentRecord.request = input;
      parentRecord.runId = randomUUID();
      return this.launchBranch(
        parentRecord,
        input,
        modelForContinuation(node?.footer) ?? parent.runtime.model,
        node?.footer?.thinkingLevel ?? parent.runtime.thinkingLevel,
      );
    }
    const localLeaf = node
      ? parentEntries.find((e) => (parentRecord ? graph.canonical(parentRecord, e.id) : e.id) === node.leafEntryId)?.id
      : null;
    if (node && !localLeaf) rejectAdmission("Branch point was not found in source session");
    const pi = await this.main.pi();
    const branchId = input.worktreePlan?.id ?? randomUUID();
    let cwd = typeof parentRecord?.header.cwd === "string" ? parentRecord.header.cwd : this.main.cwd;
    let worktreeFailure: GitWorktreeCreationFailure | undefined;
    if (input.worktree) {
      const git = new GitService(cwd);
      let plan = input.worktreePlan;
      const attemptedSourceCwd = cwd ?? homedir();
      const failure = (error: unknown): GitWorktreeCreationFailure => {
        const available = (path: string) => {
          try {
            return statSync(path).isDirectory();
          } catch {
            return false;
          }
        };
        const sourceCwd = available(attemptedSourceCwd)
          ? attemptedSourceCwd
          : this.main.cwd && available(this.main.cwd)
            ? this.main.cwd
            : homedir();
        return {
          branch: plan?.branch ?? input.worktreeBranch ?? `pix/${branchId}`,
          sourceCwd,
          ...(sourceCwd !== attemptedSourceCwd ? { attemptedSourceCwd } : {}),
          ...(plan ? { targetPath: plan.path, revision: plan.revision } : {}),
          error: error instanceof Error ? error.message : String(error),
        };
      };
      if (!plan) {
        try {
          plan = await git.planWorktree(branchId, input.worktreeBranch);
        } catch (error) {
          worktreeFailure = failure(error);
          cwd = worktreeFailure.sourceCwd;
        }
        if (plan) {
          input = { ...input, worktreePlan: plan };
          this.persist(() => graph.saveRequest({ ...input, state: "queued" }));
        }
      }
      if (plan) {
        try {
          cwd = await git.ensureWorktree(plan);
        } catch (error) {
          worktreeFailure = failure(error);
          cwd = worktreeFailure.sourceCwd;
        }
      }
    }
    const sourceData: SessionData =
      parentId === "main"
        ? this.data(this.main)
        : {
            header: {
              type: "session",
              version: 3,
              id: parent.session.id,
              cwd,
              timestamp: parent.session.created,
            },
            entries: parentEntries,
          };
    const manager = pi.SessionManager.inMemory(
      cwd,
      undefined,
      structuredClone([sourceData.header, ...sourceData.entries]),
    );
    if (localLeaf) manager.createBranchedSession(localLeaf);
    else manager.newSession({ parentSession: graph.main });
    // Pi regenerates bookmark records when copying a path. They have no source
    // identity: the graph already gets inherited labels from their owning source.
    // The SDK places these records after the copied conversation, so omitting
    // them leaves all conversation parents and canonical IDs intact.
    const copied = manager.getEntries().filter((entry: RawSessionEntry) => entry.type !== "label");
    // Node ids are canonical in the graph projection; the copied entries carry
    // this branch's local ids, so translate before locating the conversation
    // boundary that bounds the interturn override records.
    const localNode =
      node && parentRecord ? { rawEntryIds: node.rawEntryIds.map((id) => localIdOf(parentRecord, id)) } : node;
    const data: SessionData = {
      header: { ...manager.getHeader(), cwd, parentSession: parent.session.path },
      entries: trimInterturnOverrides(copied, localNode),
    };
    const inherited: Record<string, string> = {};
    const sourceIds = new Set(parentEntries.map((e) => e.id));
    for (const entry of data.entries) {
      if (!sourceIds.has(entry.id)) throw new Error("Copied history has no source identity");
      inherited[entry.id] = parentRecord ? graph.canonical(parentRecord, entry.id) : entry.id;
    }
    if (worktreeFailure) {
      const failed = pi.SessionManager.inMemory(cwd, undefined, structuredClone([data.header, ...data.entries]));
      failed.appendCustomEntry(GIT_WORKTREE_FAILURE_CUSTOM_TYPE, worktreeFailure);
      data.entries = failed.getEntries();
    }
    const record: BranchRecord = {
      id: branchId,
      parentId,
      forkEntryId: node?.leafEntryId ?? "",
      requestId: input.requestId,
      request: input,
      inherited,
      header: data.header,
      baseline: structuredClone(data.entries),
      status: "prepared",
      runId: randomUUID(),
    };
    this.persist(() => graph.create(record, data));
    const child = this.child(record);
    const worker: Worker = { pi: child, snapshot: this.fileSnapshot(record, data) };
    this.workers.set(record.id, worker);
    return this.launchBranch(
      record,
      input,
      modelForContinuation(node?.footer) ?? parent.runtime.model,
      node?.footer?.thinkingLevel ?? parent.runtime.thinkingLevel,
    );
  }
  private async launchBranch(
    record: BranchRecord,
    input: PromptAt,
    model: RuntimeModel | null | undefined,
    thinkingLevel: string,
  ) {
    const graph = this.graph!;
    const worker = this.workers.get(record.id)!;
    const child = worker.pi;
    record.status = "prepared";
    this.persist(() => graph.save(record));
    const receipt = { ...input, branchId: record.id, runId: record.runId, state: "prepared" as const };
    this.persist(() => graph.saveRequest(receipt));
    const abort = new AbortController();
    this.preparations.set(record.runId, abort);
    try {
      child.eventScope = { graphId: graph.main, branchId: record.id, runId: record.runId };
      await this.preparePrompt(
        child,
        {
          ...input,
          provider: input.provider ?? model?.provider,
          modelId: input.modelId ?? model?.id,
          thinkingLevel: input.thinkingLevel ?? thinkingLevel,
        },
        abort.signal,
        graph.path(record.id),
      );
      abort.signal.throwIfAborted();
      worker.before = new Set(child.runtime.session.sessionManager.getEntries().map((e: RawSessionEntry) => e.id));
      record.status = "running";
      this.persist(() => graph.save(record));
      worker.work = this.executeBranch(worker, record, receipt);
      void worker.work.catch((error) => {
        if (!this.writeFailure) this.storageError = String(error);
        this.notify();
      });
      return this.snapshot();
    } catch (error) {
      try {
        await child.close();
      } catch (e) {
        debugLog("graph-runtime: worker close after start failure", e);
      }
      record.status = "interrupted";
      record.error = String(error);
      this.persist(() => graph.save(record));
      this.persist(() => graph.finishRequest(receipt, "interrupted", [], record.error));
      this.notify();
      throw error;
    } finally {
      this.preparations.delete(record.runId);
    }
  }
  private async preparePrompt(pi: PiRuntime, input: PromptAt, signal: AbortSignal, path?: string) {
    if (path) await pi.open(path);
    signal.throwIfAborted();
    // Extension commands run before model validation in Pi; status/config
    // commands must also work when a restored model is unavailable.
    if (input.text.startsWith("/") && pi.runtime.session.extensionRunner.getCommand(input.text.slice(1).split(" ")[0]))
      return;
    if (input.provider && input.modelId) {
      await pi.control({ action: "setModel", provider: input.provider, modelId: input.modelId });
      signal.throwIfAborted();
    }
    if (input.thinkingLevel) {
      await pi.control({ action: "setThinking", level: input.thinkingLevel });
      signal.throwIfAborted();
    }
    if (input.promptOverride) {
      await pi.control({ action: "setPromptOverride", ...input.promptOverride });
      signal.throwIfAborted();
    }
  }
  private async executeBranch(worker: Worker, record: BranchRecord, receipt: GraphRequestReceipt) {
    const graph = this.graph!;
    try {
      await worker.pi.control({
        action: "prompt",
        text: record.request.text,
        images: record.request.images,
        submittedAt: record.request.timestamp,
        requestId: record.requestId,
        label: record.request.label,
      } as CorrelatedPrompt);
      await worker.pi.waitForWrites();
      const manager = worker.pi.runtime.session.sessionManager;
      this.persist(() => graph.seal(record, this.data(worker.pi)));
      worker.snapshot = worker.pi.snapshot();
      await worker.pi.close();
      // Shutdown extensions can append records; seal the final on-disk state.
      const data = this.persist(() =>
        graph.seal(record, structuredClone({ header: manager.getHeader(), entries: manager.getEntries() })),
      );
      worker.snapshot = this.fileSnapshot(record, data);
      record.status = "idle";
      this.persist(() => graph.finishRequest(receipt, "settled", data.entries));
    } catch (error) {
      record.status = "interrupted";
      record.error = String(error);
      try {
        // Retain the branch's full history, not the window the live snapshot
        // carried: a windowed snapshot would truncate branchWindow, search
        // and prompts for this branch until the next reopen.
        const data = this.data(worker.pi);
        await worker.pi.close();
        worker.snapshot = this.fileSnapshot(record, data);
      } catch (e) {
        debugLog("graph-runtime: worker close after failure", e);
      }
      if (!this.writeFailure)
        this.persist(() => graph.finishRequest(receipt, "interrupted", worker.snapshot?.entries ?? [], record.error));
    } finally {
      worker.work = undefined;
      try {
        this.persist(() => graph.save(record));
      } finally {
        this.notify();
        this.scheduleArchive();
      }
    }
  }
  // Capture completed SDK entries in one synchronous turn. Streaming partial
  // tokens are not session records yet. No runtime is closed or source rewritten.
  private async exportSources(records: Iterable<BranchRecord> = this.graph!.records.values()) {
    const list = [...records];
    // Export needs every source readable; hydrate before checking availability.
    for (const record of list) this.hydrate(record);
    return list.map((record) => {
      const worker = this.workers.get(record.id);
      if (!worker?.snapshot) throw new Error(`Branch source unavailable: ${record.id}`);
      // An idle snapshot can be a recovered prefix or checkpoint. Export only
      // the strictly validated source, never silently substitute that preview.
      return { record, data: worker.pi.runtime ? this.data(worker.pi) : readStrict(this.graph!.path(record.id)) };
    });
  }
  private runExportWorker(workerData: Record<string, unknown>) {
    return new Promise<{ path: string }>((resolve, reject) => {
      const worker = new ExportWorker(new URL("./graph-export-worker.js", import.meta.url), { workerData });
      let delivered = false;
      worker.once("message", (message) => {
        delivered = true;
        if (message.error) reject(new Error(message.error));
        else resolve(message.result);
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (!delivered) reject(new Error(`Export worker exited (${code})`));
      });
    });
  }
  private async exportTree(input: Extract<AgentControl, { action: "exportHtml" | "exportJsonl" }>) {
    const graph = this.graph;
    if (!graph || !this.main.runtime) throw new Error("Open a session before exporting");
    this.loadOrigins(graph);
    if (graph.recoveryMessages.length || [...graph.records.values()].some((r) => r.error))
      throw new Error(
        "Some source data needs recovery; export cancelled to avoid omitting data. Original files are retained.",
      );
    const branches = await this.exportSources();
    const outputPath = input.outputPath
      ? resolve(this.main.cwd ?? ".", input.outputPath)
      : join(
          this.main.cwd ?? resolve(graph.main, ".."),
          `pix-tree-${randomUUID()}.${input.action === "exportHtml" ? "html" : "jsonl"}`,
        );
    if (existsSync(outputPath)) throw new Error("Export destination already exists; choose a new file");
    return this.runExportWorker({
      main: graph.main,
      data: this.data(this.main),
      branches,
      leafId: this.main.runtime.session.sessionManager.getLeafId(),
      outputPath,
      html: input.action === "exportHtml",
    });
  }
  private archive?: BackgroundArchive;
  private archiveEnabled?: boolean;
  /** The controller supplies current persisted settings, including during session startup. */
  getConversationArchiveEnabled = (): boolean | undefined => undefined;
  setConversationArchiveEnabled(enabled: boolean) {
    this.archiveEnabled = enabled;
    this.archive?.setEnabled(enabled);
  }
  private configureSessionResources(
    _pi: any,
    options: Parameters<NonNullable<PiRuntime["configureSessionResources"]>>[1],
  ) {
    const resources = (options.resourceLoaderOptions ??= {});
    (resources.extensionFactories ??= []).push(
      pixConversationArchiveExtension({
        start: (sessionFile) => {
          const graph = this.graph;
          // Child runtimes load the same inline extension; only main owns its job.
          if (!graph || sessionFile !== graph.main || this.stopping) return;
          this.archive?.dispose();
          this.archive = new BackgroundArchive({
            canRun: () =>
              this.graph === graph && !this.stopping && !this.writeFailure && !this.deletionRecovery && !this.deleting,
            generate: (signal, mode) => this.generateArchive(graph.main, signal, mode),
            onError: (error) => {
              if (this.graph !== graph || this.stopping) return;
              debugLog("graph-runtime: conversation indexing", error);
              this.emit({
                type: "notice",
                payload: { level: "error", message: `Conversation indexing failed: ${String(error)}` },
              });
            },
          });
          const stored = options.settingsManager?.getGlobalSettings() as
            { conversationArchive?: { enabled?: boolean } } | undefined;
          this.archive.setEnabled(
            this.getConversationArchiveEnabled() ??
              this.archiveEnabled ??
              stored?.conversationArchive?.enabled !== false,
          );
          return this.archive;
        },
        changed: () => this.scheduleArchive(),
      }),
    );
  }
  private archiveBranchRunning(branchId: string) {
    if (branchId === "main") {
      const state = this.state();
      return Boolean(
        this.mainWork ||
        state.isStreaming ||
        state.isCompacting ||
        state.isRetrying ||
        this.main.runtime?.session.isBashRunning,
      );
    }
    const worker = this.workers.get(branchId);
    return Boolean(
      worker?.work ||
      this.graph?.records.get(branchId)?.status === "prepared" ||
      worker?.pi.runtime?.session.isStreaming,
    );
  }
  private scheduleArchive() {
    // Background indexing needs all origins. The loader schedules it on completion.
    if (!this.graph || this.graph.pendingOrigins.size || this.stopping || this.writeFailure || this.deletionRecovery)
      return;
    this.archive?.schedule();
  }
  private async archiveConversation(graphId: string) {
    await this.main.extensionStartup;
    if (graphId !== this.graph?.main)
      return Promise.reject(new Error("Open the same session before generating summaries"));
    if (!this.archive || this.archive.disposed)
      return Promise.reject(new Error("Conversation summary extension is not ready"));
    return this.archive.run();
  }
  private async generateArchive(graphId: string, signal: AbortSignal, mode: ArchiveMode) {
    const graph = this.graph;
    if (!graph || graphId !== graph.main || !this.main.cwd)
      throw new Error("Open the same session before updating the archive");
    if (this.stopping || this.deleting || this.writeFailure || this.deletionRecovery)
      throw new Error("Conversation is closing or requires storage recovery");
    this.loadOrigins(graph);
    if (graph.recoveryMessages.length || graph.unavailableBranchMetadata.length)
      throw new Error("Recover the conversation sources before updating the archive");
    signal.throwIfAborted();
    // The service reads persisted sources. Only explicit summaries need model services.
    const activeFiles = [...graph.records.values()]
      .filter((record) => this.archiveBranchRunning(record.id))
      .map((record) => graph.path(record.id));
    if (this.archiveBranchRunning("main")) activeFiles.push(graph.main);
    return requestConversationArchive(
      { projectPath: this.main.cwd, sessionPath: graph.main, agentDir: this.main.agentDir(), activeFiles, mode },
      signal,
    );
  }

  /** Copy the selected conversation range into a new standalone graph. */
  private async exportBranch(input: Extract<AgentControl, { action: "exportBranchSession" }>) {
    const graph = this.graph;
    if (!graph || !this.main.runtime) throw new Error("Open a session before exporting");
    if (input.graphId !== graph.main) throw new Error("Open the same graph before exporting");
    this.loadOrigins(graph);
    // A nested fork can depend on a transcript that has not reached the canvas yet.
    let changed = false;
    for (const record of graph.records.values()) if (this.hydrate(record, true)) changed = true;
    const snapshot = this.snapshot();
    if (changed) this.notify(snapshot);
    const node = snapshot.projection.nodes.find((n) => n.id === input.nodeId);
    if (!node) throw new Error("Node no longer exists");
    const direction = input.direction ?? "descendants";
    // Without origin metadata we cannot determine whether the hidden branch
    // belongs to this subtree. Refuse rather than export an incomplete graph.
    if (direction === "descendants" && graph.unavailableBranchMetadata.length)
      throw new Error(
        `Branch metadata unavailable; export cancelled to avoid omitting descendants: ${graph.unavailableBranchMetadata.join(", ")}`,
      );
    const descendants =
      direction === "descendants" ? descendantIds(snapshot.projection.nodes, node.id) : new Set([node.id]);
    if (
      snapshot.projection.nodes.some((node) => descendants.has(node.id) && node.running) ||
      (direction === "descendants" &&
        snapshot.graph?.runs.some(
          (run) => run.status === "running" && run.pending?.parentNodeId && descendants.has(run.pending.parentNodeId),
        ))
    )
      throw new Error("Wait for all turns in this subtree to finish before exporting it");
    // Compose only contributing sources, then cut the selected range in the
    // worker. Unrelated branch errors do not veto this export.
    const records = new Map<string, BranchRecord>();
    const nodes = new Map(snapshot.projection.nodes.map((node) => [node.id, node]));
    const visited = new Set<string>();
    for (const descendant of snapshot.projection.nodes)
      if (descendants.has(descendant.id) && descendant.branchId !== "main") {
        const record = graph.records.get(descendant.branchId!);
        if (record) records.set(record.id, record);
      }
    // A damaged descendant can be absent from the projection. Its fork still
    // identifies it as required, so exportSources must refuse a missing source.
    // The snapshot's entries are a bounded window; descendant detection
    // needs the full merged history the runtime keeps in memory.
    const rawDescendants =
      direction === "descendants"
        ? descendantIds(this.snapshotCache.fullHistory(), node.userEntryId)
        : new Set<string>();
    for (const record of graph.records.values())
      if (rawDescendants.has(record.forkEntryId)) records.set(record.id, record);
    // Follow the current conversation path: deletion can reparent a branch
    // while its origin record still names the original parent session.
    for (let id: string | null = node.id; id;) {
      const ancestor = nodes.get(id);
      if (!ancestor || visited.has(id)) throw new Error(`Missing or cyclic export ancestor: ${id}`);
      visited.add(id);
      if (ancestor.branchId && ancestor.branchId !== "main") {
        const record = graph.records.get(ancestor.branchId);
        if (!record) throw new Error(`Branch source unavailable: ${ancestor.branchId}`);
        records.set(record.id, record);
      }
      id = ancestor.parentId;
    }
    const branches = await this.exportSources(records.values());
    const outputPath = join(this.main.dir ?? dirname(graph.main), `pix-branch-${randomUUID()}.jsonl`);
    if (existsSync(outputPath)) throw new Error("Export destination already exists; choose a new file");
    return this.runExportWorker({
      main: graph.main,
      data: this.data(this.main),
      branches,
      leafId: this.main.runtime.session.sessionManager.getLeafId(),
      outputPath,
      html: false,
      ...(direction === "ancestors" ? { targetLeafId: node.leafEntryId } : { rootEntryId: node.userEntryId }),
      exportTitle: node.label || node.title,
    });
  }
  close(): Promise<void> {
    void this.archive?.dispose();
    this.stopping = true;
    for (const preparation of this.preparations.values()) preparation.abort(new Error("Session operation cancelled"));
    return this.exclusive(() => this.closeInternal());
  }
  private async closeInternal() {
    this.stopping = true;
    await this.archive?.dispose();
    this.archive = undefined;
    await Promise.allSettled(
      [...this.workers.values()].map(async (worker) => {
        await worker.pi.close();
        await worker.work;
      }),
    );
    let failure: unknown;
    try {
      if (this.graph && this.main.runtime) this.graph.saveLeaf(this.main.runtime.session.sessionManager.getLeafId());
    } catch (error) {
      failure = error;
    }
    try {
      await this.main.close();
    } catch (error) {
      failure ??= error;
    }
    try {
      await this.mainWork;
    } catch (error) {
      failure ??= error;
    }
    this.mainWork = undefined;
    try {
      this.graph?.release();
    } finally {
      this.graph = undefined;
      this.workers.clear();
      this.lastMain = undefined;
      this.snapshotCache = new GraphSnapshotCache();
      this.deletionRecovery = undefined;
      this.rootRunId = "";
      this.rootRequest = undefined;
      this.rootBefore.clear();
      this.main.eventScope = undefined;
    }
    if (failure) throw failure;
  }
  dispose() {
    void this.close().catch(() => {});
  }
}
