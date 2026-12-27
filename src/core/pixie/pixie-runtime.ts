import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import {
  PixieTasks,
  taskEventId,
  taskResult,
  taskSummary,
  taskDetails,
  type PixieTask,
  type PixieTaskHost,
  type PixieTaskSource,
} from "./pixie-tasks.js";
import { basename, join, resolve } from "node:path";
import {
  canvasCommand,
  type CanvasCommand,
  type CanvasScope,
  type PixieReadInput,
  type PixieReadResult,
} from "../../shared/pixie-tools.js";
import type {
  DesktopEvent,
  ImageReference,
  PixiePromptCustomization,
  PixieSettings,
  PromptImage,
  ProjectInfo,
  RawSessionEntry,
  RuntimeState,
  SessionSnapshot,
  SessionSummary,
} from "../../shared/types.js";
import { projectHost, projectId } from "../../shared/types.js";
import { resolvePixieSkillPolicy } from "../../shared/pixie-settings.js";
import { getCurrentSystemMessage, type SystemMessage } from "@earendil-works/pi-ai";
import { clipText, parseSessionJsonl, projectSession, summarizeSession, turnNodeId } from "../../shared/session.js";
import { composeRuntimePixieSystemPrompt } from "./pixie-system-prompt.js";
import { formatPixieSoulOnboardingSection, formatPixieSoulSection, readPixieSoulState } from "./pixie-soul.js";
import { pixieOutputStyles } from "./pixie-sdk.js";
import { durableWrite } from "../durable-write.js";
import { debugLog } from "../debug-log.js";
import {
  canonicalPath,
  legacyPixieWorkspace,
  matchesSessionCwd,
  pixAgentDir,
  pixieWorkspace,
  pixieReviewWorkspace,
} from "../paths.js";
import { isPixieSessionFile, pixieSessionFiles } from "./pixie-session-files.js";
import { PixieRpc, type RpcLine, type PixiePlatform } from "./pixie-rpc.js";
import { isPromptImage } from "../../shared/images.js";

/** Adopt the former workspace configuration while reading its history in place. */
function migrateLegacyWorkspace(): void {
  const legacy = legacyPixieWorkspace();
  try {
    if (existsSync(legacy) && !existsSync(pixieWorkspace()))
      cpSync(legacy, pixieWorkspace(), { recursive: true, filter: (path) => path !== join(legacy, "sessions") });
  } catch (error) {
    debugLog("pixie: workspace migration", error);
  }
}

function fileVersion(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");
}

function deleteToken(path: string, id: string, version: string, project: string) {
  return createHash("sha256")
    .update(JSON.stringify([path, id, version, project]))
    .digest("base64url");
}

function newestSession(workspace: string): string | undefined {
  return [...pixieSessionFiles(workspace)]
    .map((path) => ({ path, modified: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.modified - a.modified)[0]?.path;
}

/** Profiles created before the active-conversation pointer used file modification times. */
function latestSession(): string | undefined {
  try {
    const path = readFileSync(join(pixieWorkspace(), "last-conversation"), "utf8");
    return isPixieSessionFile(path, pixieWorkspace()) ? path : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return newestSession(pixieWorkspace());
  }
}

/** Open an inactive source conversation to deliver a notification without running a model. */
async function openPixieTaskDestination(path: string, sessionId: string) {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  // A partially written transcript must be recovered before appending another entry.
  if (parseSessionJsonl(readFileSync(path, "utf8")).header?.id !== sessionId)
    throw new Error("Delegation source session identity changed");
  return SessionManager.open(path);
}

/** The project a conversation list names for a recorded cwd and host; a prompt recorded without one names none. */
function conversationProject({ cwd, host }: { cwd?: string; host?: string }) {
  if (!cwd || !host || host === "none") return undefined;
  const remote = /^(ssh|wsl):(.+)$/.exec(host);
  const project: ProjectInfo = {
    name: basename(cwd),
    path: cwd,
    ...(remote
      ? {
          remote:
            remote[1] === "ssh"
              ? { kind: "ssh" as const, host: remote[2]! }
              : { kind: "wsl" as const, distro: remote[2]! },
        }
      : {}),
  };
  return { id: projectId(project), name: project.name, cwd };
}

function delegationReceipt(task: PixieTask, duplicate?: boolean) {
  return {
    canvasId: task.target.canvasId,
    nodeId: task.nodeId,
    task: taskSummary(task),
    ...(duplicate ? { duplicate: true } : {}),
    ...(task.state === "running" || task.state === "submitting"
      ? {
          next:
            task.completion === "notify"
              ? "The worker report will be posted without resuming Pixie."
              : "The completion report will arrive automatically and resume Pixie.",
        }
      : {}),
  };
}

function deliveredEvents(entries: RawSessionEntry[]): Set<string> {
  const delivered = new Set<string>();
  for (const entry of entries) {
    const receipt =
      entry.type === "custom" && entry.customType === "pixie.task-delivered"
        ? entry.data
        : entry.type === "custom_message" && entry.customType === "pixie.task-notice"
          ? entry.details
          : undefined;
    const events = (receipt as { events?: string[] } | undefined)?.events;
    if (Array.isArray(events)) for (const id of events) delivered.add(id);
    // A previous version may have published successfully just before shutdown.
    if (entry.type === "custom_message" && entry.customType === "pixie.task-review")
      for (const match of String(entry.content).matchAll(/^Delegated task review delivered \(event ([^()\n]+)\)\./g))
        delivered.add(match[1]!);
  }
  return delivered;
}

/** Failure causes no retry can fix until the credentials or permissions change. */
const blockedFailure =
  /oauth|invalid_grant|unauthorized|forbidden|unsupported_country|\b40[13]\b|api[ -]?key|credential|authenticat/i;

interface RpcState {
  sessionId: string;
  sessionFile?: string;
  sessionName?: string;
  model?: {
    provider: string;
    id: string;
    name?: string;
    contextWindow?: number;
    reasoning?: boolean;
    input?: Array<"text" | "image">;
  };
  thinkingLevel?: string;
  isStreaming?: boolean;
  isCompacting?: boolean;
  pendingMessageCount?: number;
}

/**
 * The Pixie runtime: one Pi agent in its own subprocess, created through the
 * shared SDK services and controlled through pi's RPC transport. It is app-level
 * and local-only — never a graph session, never re-pointed at the project in
 * view, so remote (WSL/SSH) workspaces leave it running on the local host.
 *
 * The wire protocol streams assistant text as deltas; the renderer consumes
 * cumulative snapshots like every other chat surface, so message_update events
 * are rebuilt cumulatively here before they are forwarded.
 */
type PixieCanvas = (command: CanvasCommand, scope?: CanvasScope) => Promise<unknown>;
interface ProjectSelection {
  project: ProjectInfo | null;
  view?: object;
  id: string;
  cwd?: string;
  host: string;
  memory: () => Promise<string>;
  readFile?: (input: PixieReadInput, conversation?: string) => Promise<PixieReadResult>;
}
interface ConversationTurn {
  sending: boolean;
  canvas?: PixieCanvas;
  project?: ProjectSelection;
  source?: PixieTaskSource;
  parts: Map<number, { kind: "text" | "thinking"; body: string }>;
  idleWaiters: Set<{ resolve: () => void; reject: (error: Error) => void }>;
  timing?: { promptAt: number; firstDeltaAt?: number };
}

/** How the view that selects a project answers for it. */
export interface PixieProjectAccess {
  /** The project archive, as prompt context. */
  memory: () => Promise<string>;
  readFile?: (input: PixieReadInput, conversation?: string) => Promise<PixieReadResult>;
  /** The view selecting; one that moves on while a turn runs has its change held. */
  view?: object;
  /** The project changed under Pixie: its open conversation is no longer its own, even under the same id. */
  switched?: boolean;
  /** A view moved to this project rather than a route confirming it: an idle worker reopens its conversation. */
  viewChange?: boolean;
}

export class PixieRuntime {
  private project?: ProjectSelection;
  private toolWarning?: string;
  private projectChanged = false;
  private pendingView?: () => void;

  private lifecycle = false;
  private reloadPending = false;
  private rpc: PixieRpc;
  private readonly turns = new Map<PixieRpc, ConversationTurn>();
  private readonly sessionWorkers = new Map<string, PixieRpc>();
  private readonly snapshotSource = randomUUID();
  private snapshotSequence = 0;
  private taskJournal?: PixieTasks;
  private readonly taskFile: string;
  private monitor?: ReturnType<typeof setInterval>;
  private checkingTasks = false;
  private closed = false;
  private followUpsPaused = false;
  private journalNoticeShown = false;
  private followUp?: {
    tasks: PixieTask[];
    turnId?: string;
    path: string;
    rpc?: PixieRpc;
    provider?: string;
    barrier: Promise<void>;
    releaseBarrier: () => void;
    created: boolean;
    adopted: boolean;
  };

  get tasks(): PixieTasks {
    return (this.taskJournal ??= new PixieTasks(this.taskFile, (conversationId) => {
      this.emit({ type: "pixie", payload: { type: "tasksChanged", payload: { conversationId } } });
    }));
  }
  registerTaskHost(host: PixieTaskHost) {
    return this.tasks.addHost(host);
  }

  private checkTurnProject(turn: ConversationTurn) {
    if (this.toolWarning || turn.project !== this.project)
      throw new Error(
        "This conversation belongs to another project. Open its project to use tools or start a new conversation here.",
      );
  }

  private async createCanvas(
    canvas: PixieCanvas,
    { sessionName }: Pick<CanvasCommand, "sessionName">,
    source: PixieTaskSource,
    turn: ConversationTurn,
  ) {
    const expectedProjectId = turn.project?.id;
    const name = sessionName ?? (clipText(source.text, 60) || "New canvas session");
    if (!expectedProjectId) throw new Error("Open a project before creating a canvas");
    const view = (await canvas({ action: "newSession", sessionName: name }, { projectId: expectedProjectId })) as {
      canvasId: string;
      project?: ProjectInfo;
      session?: { id: string; path: string };
    };
    this.checkTurnProject(turn);
    const owner = view.project && projectId(view.project);
    if (owner !== expectedProjectId) throw new Error("The target project changed");
    const sessionPath = view.session?.path;
    if (!sessionPath || !view.canvasId || view.canvasId !== view.session?.id)
      throw new Error("Canvas creation did not return a stable session identity");
    this.tasks.addCanvas(source.sessionId, { projectId: owner, sessionPath });
    return view;
  }

  private async canvasCommand(
    input: CanvasCommand,
    followUp: typeof this.followUp = undefined,
    rpc = this.rpc,
  ): Promise<unknown> {
    const command = canvasCommand(input);
    followUp ??= this.followUp?.rpc === rpc ? this.followUp : undefined;
    const turn = this.turn(rpc);
    const { source: turnSource, canvas } = turn;
    const origin = followUp?.tasks[0];
    const owner = origin?.source.sessionId ?? turnSource?.sessionId;
    const project = origin?.target.project ?? turn.project?.project;
    const cause =
      followUp?.tasks.find(
        (task) => command.nodeId && task.nodeId === command.nodeId && task.target.canvasId === command.canvasId,
      ) ?? origin;
    const check = () => {
      if (!cause) {
        this.checkTurnProject(turn);
        if (turn.source !== turnSource || turn.canvas !== canvas) throw new Error("The Pixie conversation changed");
      } else {
        const latest = this.tasks.get(cause.requestId);
        if (latest.revision !== cause.revision || latest.state !== cause.state)
          throw new Error("The delegation changed during follow-up");
      }
    };
    check();
    if (command.action === "tasks" && !command.nodeId) {
      if (!owner) throw new Error("No Pixie conversation is active");
      if (project) await this.tasks.restoreCanvasIds(owner, project, check);
      check();
      const tasks = this.tasks
        .list()
        .reverse()
        .filter(
          (task) => task.source.sessionId === owner && project && projectId(task.target.project) === projectId(project),
        );
      const offset = command.offset ?? 0,
        limit = command.limit ?? 30;
      return {
        tasks: tasks.slice(offset, offset + limit).map((task) => ({
          ...taskSummary(task),
          purpose: task.purpose,
        })),
        total: tasks.length,
        nextOffset: offset + limit < tasks.length ? offset + limit : null,
      };
    }
    const source = cause ? { ...cause.source, id: `task:${taskEventId(cause)}` } : turnSource;
    if (command.canvasId && !project) throw new Error("Open the originating project before using this canvas");
    const tracked = command.action === "read" || command.action === "updateTask" || command.action === "tasks";
    const queue =
      command.action === "editQueued" ||
      command.action === "steerQueued" ||
      command.action === "removeQueued" ||
      command.action === "clearQueue";
    const work =
      queue ||
      tracked ||
      command.action === "delegate" ||
      command.action === "steer" ||
      command.action === "followUp" ||
      command.action === "stop";
    if (work && !owner) throw new Error("No Pixie conversation is active");
    const recorded =
      work && command.nodeId && command.canvasId
        ? this.tasks.findNode({ canvasId: command.canvasId, nodeId: command.nodeId }, project!, owner)
        : undefined;
    if ((tracked || followUp) && !recorded)
      throw new Error("Delegation unavailable: no verified binding for this canvasId and nodeId");
    const target = command.canvasId ? await this.tasks.resolveCanvas(project!, command.canvasId) : undefined;
    check();
    if (command.action === "tasks") return this.tasks.details(command.nodeId, target!);
    if (command.action === "read") {
      const { task, ancestors, output } = await this.tasks.read(
        recorded!.requestId,
        command.limit ?? 10,
        target!,
        check,
      );
      check();
      return {
        canvasId: command.canvasId,
        nodeId: command.nodeId,
        task: taskDetails(task),
        ancestors: ancestors.map((parent) => ({
          ...taskSummary(parent),
          purpose: parent.purpose,
          acceptance: parent.acceptance,
        })),
        output,
      };
    }
    if (command.action === "updateTask") {
      const task = this.tasks.update(command, target!);
      return { ...taskSummary(task), purpose: task.purpose, acceptance: task.acceptance };
    }
    if (command.action === "delegate") {
      if (!source) throw new Error("No Pixie request is active");
      const { task: delegated, duplicate } = await this.tasks.delegate(command, source, target!, check);
      if (delegated.state === "cancelled" || !delegated.nodeId || delegated.nodeId === command.nodeId)
        throw new Error(delegated.error || "No execution node was confirmed. Check canvas_tasks before retrying.");
      if (
        this.tasks.findNode({ canvasId: command.canvasId, nodeId: delegated.nodeId }, project!, owner, target!.session)
          ?.requestId !== delegated.requestId
      )
        throw new Error("Cannot confirm the delegated node on this canvas");
      if (!followUp && source === turn.source && !duplicate) {
        const destination = this.tasks.destination(delegated.requestId, source.sessionId);
        if (destination)
          this.emit({
            type: "pixie",
            payload: { type: "delegation", payload: { conversationId: source.sessionId, destination } },
          });
      }
      return delegationReceipt(delegated, duplicate);
    }
    if (command.action === "steer" || command.action === "followUp" || command.action === "stop") {
      if (!source) throw new Error("No Pixie request is active");
      if (!recorded) return this.tasks.controlNode(command, target!, check);
      const result = await this.tasks.control(command, source, check, target!);
      return { ...result, canvasId: command.canvasId, nodeId: command.nodeId, task: taskSummary(result.task) };
    }
    if (followUp || !canvas)
      throw new Error("This background turn has no live canvas; use canvasId and nodeId for the original delegation");
    if (command.action === "newSession") {
      if (!source) throw new Error("No Pixie request is active");
      return this.createCanvas(canvas, command, source, turn);
    }
    const scope = project ? { projectId: projectId(project), path: target?.session } : undefined;
    if (queue || (command.action === "inspect" && command.include?.includes("queue"))) {
      if (!source) throw new Error("No Pixie request is active");
      const visible = async () => {
        check();
        const view = (await canvas(
          queue ? { action: "inspect", canvasId: command.canvasId, limit: 1 } : command,
          scope,
        )) as {
          canvasId: string | null;
          session?: { id: string; path: string };
          project?: ProjectInfo;
          available: boolean;
        };
        check();
        if (!queue && !view.canvasId) return view;
        if (!project || !view.project || projectId(view.project) !== projectId(project))
          throw new Error("The canvas project changed");
        if (
          !view.canvasId ||
          view.session?.id !== view.canvasId ||
          (target && (view.canvasId !== target.canvasId || view.session.path !== target.session))
        )
          throw new Error("The canvas session changed");
        if (queue && !view.available) throw new Error("Canvas is read-only or unavailable");
        return view;
      };
      if (queue)
        return this.tasks.queue(command, target!, source.sessionId, async () => {
          await visible();
        });
      const view = await visible();
      if (!view.canvasId) return { ...view, runs: [] };
      const resolved = target ?? (await this.tasks.resolveCanvas(project!, view.canvasId));
      check();
      if (view.session?.path !== resolved.session) throw new Error("The canvas session changed");
      return { ...view, runs: await this.tasks.queue(command, resolved, source.sessionId, check) };
    }
    return canvas(command, scope);
  }

  private startMonitoring() {
    if (this.monitor || this.closed) return;
    this.monitor = setInterval(() => {
      void this.checkTasks();
    }, 2_000);
    this.monitor.unref();
  }

  /** One notice when the saved journal was quarantined: its follow-ups were lost with it. */
  private reportJournalProblem() {
    if (this.journalNoticeShown) return;
    const error = this.tasks.loadError;
    if (!error) return;
    this.journalNoticeShown = true;
    this.emit({
      type: "pixie",
      payload: {
        type: "notice",
        payload: {
          level: "error",
          message: `Pixie delegations were reset after a journal read failure (${error.message}); tracked follow-ups will not resume. The previous file was kept as delegations.json.corrupt`,
        },
      },
    });
  }

  /** A source conversation handles its returns only between its own model turns. */
  private async checkTasks() {
    if (this.closed || this.checkingTasks) return;
    this.checkingTasks = true;
    try {
      this.reportJournalProblem();
      if (!this.busy) this.pendingView?.();
      await this.flushReload();
      if (this.projectChanged && this.rpc.running && !this.busy) await this.ensure();
      await this.tasks.reconcile();
      if (this.closed || this.followUpsPaused || this.lifecycle || this.starting) return;
      // Boot/admission can briefly be busy before it knows its session. Keep
      // the former global gate for that unattributed interval.
      if ([...this.turns.values()].some((turn) => (turn.sending || turn.timing) && !turn.source)) return;
      // Every live conversation owns its admission gate. Looking only at the
      // foreground would let a completion enter A while A's user turn keeps
      // running in the background behind an idle B.
      const pending = this.tasks.ready().filter((task) => !this.sourceBusy(task.source));
      const ready = await this.tasks.verifiedTasks(pending);
      const candidates = ready.length ? ready : pending;
      const first = candidates[0];
      if (!first) return;
      // Coalesce only siblings from the same request. An unrelated task must keep its own intent.
      const batch = candidates
        .filter(
          (task) =>
            task.source.id === first.source.id &&
            task.source.sessionId === first.source.sessionId &&
            projectId(task.target.project) === projectId(first.target.project) &&
            task.completion === first.completion,
        )
        .slice(0, 8);
      const stillDelivering = (task: PixieTask) => {
        const latest = this.tasks.get(task.requestId);
        return latest.revision === task.revision && latest.state === task.state && latest.notification === "delivering";
      };
      let deliveryRpc: PixieRpc | undefined;
      let deliveryTurn: ConversationTurn | undefined;
      let activeFollowUp: typeof this.followUp;
      try {
        const saved = first.source.sessionFile;
        const path =
          saved && isPixieSessionFile(saved, pixieWorkspace(), first.source.sessionId)
            ? saved
            : this.listSessionFiles().find((row) => row.id === first.source.sessionId)?.path;
        if (!path) throw new Error("The originating Pixie conversation is unavailable");
        deliveryRpc = await this.workerHolding(path);
        deliveryTurn = deliveryRpc && first.completion !== "notify" ? this.turn(deliveryRpc) : undefined;
        // A send or lifecycle change during worker lookup keeps this completion pending.
        if (this.lifecycle || this.sourceBusy(first.source) || deliveryTurn?.sending || deliveryTurn?.timing) return;
        const transcript = () => {
          const stored = parseSessionJsonl(readFileSync(path, "utf8"));
          if (stored.header?.id !== first.source.sessionId)
            throw new Error("Delegation source session identity changed");
          return deliveredEvents(stored.entries);
        };
        const delivered = transcript();
        const tasks = batch.filter((task) => !delivered.has(taskEventId(task)));
        for (const task of batch)
          if (delivered.has(taskEventId(task))) this.tasks.delivery(task.requestId, task.revision, "delivered");
        if (!ready.length || !tasks.length) return;
        if (deliveryTurn) deliveryTurn.sending = true;
        for (const task of tasks) this.tasks.delivery(task.requestId, task.revision, "delivering");
        const reserve = (selected: PixieTask[], rpc?: PixieRpc) => {
          let releaseBarrier!: () => void;
          const barrier = new Promise<void>((resolve) => {
            releaseBarrier = resolve;
          });
          activeFollowUp = this.followUp = {
            tasks: selected,
            path,
            rpc,
            barrier,
            releaseBarrier,
            created: false,
            adopted: false,
          };
          if (rpc) releaseBarrier();
          return activeFollowUp;
        };
        if (first.completion !== "notify") {
          const followUp = reserve(tasks, deliveryRpc);
          if (!deliveryRpc) {
            deliveryRpc = this.createRpc(false);
            deliveryTurn = this.turn(deliveryRpc);
            deliveryTurn.sending = true;
            followUp.rpc = deliveryRpc;
            followUp.created = true;
            await this.startAgent(path, deliveryRpc);
            this.sessionWorkers.set(canonicalPath(path), deliveryRpc);
            followUp.releaseBarrier();
          }
        }
        const reports = await Promise.all(
          tasks.map(async (requested) => ({ requested, ...(await this.tasks.read(requested.requestId, "report")) })),
        );
        if (this.closed || this.followUpsPaused) return;
        // A status refresh can resolve uncertainty and release this delivery while the report is being read.
        const deliverable = reports.filter(
          ({ requested, task }) =>
            requested.revision === task.revision && requested.state === task.state && stillDelivering(task),
        );
        const current = deliverable.map(({ task }) => task);
        if (!current.length) return;
        const events = current.map(taskEventId);
        const results = deliverable.map(({ task, output }) => taskResult(task, output));
        if (first.completion === "notify") {
          if (this.lifecycle || this.starting) return;
          deliveryRpc = await this.workerHolding(path);
          deliveryTurn = deliveryRpc ? this.turn(deliveryRpc) : undefined;
          if (
            this.closed ||
            this.followUpsPaused ||
            this.lifecycle ||
            this.starting ||
            this.sourceBusy(first.source) ||
            deliveryTurn?.sending ||
            deliveryTurn?.timing ||
            !current.every(stillDelivering)
          )
            return;
          if (deliveryTurn) deliveryTurn.sending = true;
          const notification = reserve(current, deliveryRpc);
          const content = results
            .map(
              (r) =>
                `${r.purpose} [${r.task.state}] ${JSON.stringify({ canvasId: r.task.canvasId, nodeId: r.task.nodeId })}\n${r.report || r.unavailable || r.task.error || "No execution report."}`,
            )
            .join("\n\n");
          if (deliveryRpc) await deliveryRpc.request({ type: "pixie.task.publish", content, events });
          else {
            const origin = await openPixieTaskDestination(path, first.source.sessionId);
            if (!current.every(stillDelivering)) return;
            origin.appendCustomMessageEntry("pixie.task-notice", content, true, { events });
            notification.releaseBarrier();
          }
        } else {
          this.followUp!.tasks = current;
          await this.runFollowUp(JSON.stringify(results), events);
        }
        const recorded = transcript();
        for (const task of current) {
          if (!recorded.has(taskEventId(task))) throw new Error("The source conversation did not record task delivery");
          if (stillDelivering(task)) this.tasks.delivery(task.requestId, task.revision, "delivered");
        }
        if (activeFollowUp?.provider) this.tasks.unblockAll(activeFollowUp.provider);
        if (deliveryTurn) deliveryTurn.sending = false;
        if (deliveryRpc === this.rpc)
          this.emit({ type: "pixie", payload: { type: "snapshot", payload: await this.snapshot(deliveryRpc) } });
        else
          this.emit({
            type: "pixie",
            payload: { type: "sessionsChanged", payload: { conversationId: first.source.sessionId } },
          });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const task of batch) {
          if (!stillDelivering(task)) continue;
          const attempts = this.tasks.failure(task.requestId, task.revision, message);
          if (blockedFailure.test(message))
            this.tasks.block(task.requestId, task.revision, message, this.followUp?.provider);
          else
            this.tasks.delivery(
              task.requestId,
              task.revision,
              "pending",
              Date.now() + Math.min(60_000 * 2 ** (attempts - 1), 30 * 60_000),
            );
          if (attempts === 1 && !this.closed)
            this.emit({
              type: "pixie",
              payload: {
                type: "notice",
                payload: { level: "error", message: `Pixie task follow-up pending: ${message}` },
              },
            });
        }
      } finally {
        activeFollowUp?.releaseBarrier();
        if (activeFollowUp?.created && !activeFollowUp.adopted && activeFollowUp.rpc) {
          await activeFollowUp.rpc.stop();
          this.turns.delete(activeFollowUp.rpc);
          for (const [session, worker] of this.sessionWorkers)
            if (worker === activeFollowUp.rpc) this.sessionWorkers.delete(session);
        }
        if (this.followUp === activeFollowUp) this.followUp = undefined;
        for (const task of batch)
          if (stillDelivering(task)) this.tasks.delivery(task.requestId, task.revision, "pending");
        if (deliveryTurn) deliveryTurn.sending = false;
        if (!this.closed)
          this.emit({
            type: "pixie",
            payload: { type: "sessionsChanged", payload: { conversationId: first.source.sessionId } },
          });
        if (!this.closed && !this.busy) this.pendingView?.();
        await this.flushReload();
      }
    } catch (error) {
      debugLog("pixie: task reconciliation", error);
    } finally {
      this.checkingTasks = false;
    }
  }

  private async runFollowUp(content: string, events: string[]) {
    const turn = this.followUp!;
    const rpc = turn.rpc;
    if (!rpc) throw new Error("Pixie task follow-up has no conversation worker");
    if (this.closed || this.followUpsPaused) throw new Error("Pixie task follow-up was stopped");
    let state = (await rpc.request({ type: "get_state" })) as RpcState;
    if (state.sessionId !== turn.tasks[0]!.source.sessionId)
      throw new Error("Delegation source session identity changed");
    this.emit({ type: "pixie", payload: { type: "sessionsChanged", payload: { conversationId: state.sessionId } } });
    if (!state.model || state.model.provider === "unknown") {
      await this.applyNewSessionSettings(rpc);
      state = (await rpc.request({ type: "get_state" })) as RpcState;
    }
    turn.provider = state.model?.provider;
    turn.turnId = randomUUID();
    let offEvent: () => void = () => {},
      offExit: () => void = () => {};
    const idle = new Promise<void>((resolve, reject) => {
      offExit = rpc.onExit(reject);
      offEvent = rpc.onEvent((event) => {
        if (event.type === "agent_settled") resolve();
        if (event.type === "extension_error" && event.event === "send_message") reject(new Error(String(event.error)));
        if (rpc !== this.rpc && event.type === "extension_ui_request")
          rpc.write({ type: "extension_ui_response", id: event.id, cancelled: true });
      });
    });
    try {
      await Promise.all([rpc.request({ type: "pixie.task.event", content, events }), idle]);
      const { entries } = (await rpc.request({ type: "get_entries" })) as { entries: RawSessionEntry[] };
      const reply = [...entries]
        .reverse()
        .find((e) => e.type === "message" && (e.message as { role?: string })?.role === "assistant")?.message as
        { stopReason?: string; errorMessage?: string } | undefined;
      if (reply?.stopReason === "error" || reply?.stopReason === "aborted")
        throw new Error(reply.errorMessage || "Pixie task follow-up interrupted");
    } finally {
      offEvent();
      offExit();
    }
  }
  private starting?: Promise<SessionSnapshot>;

  private turn(rpc = this.rpc): ConversationTurn {
    let turn = this.turns.get(rpc);
    if (!turn) {
      turn = { sending: false, parts: new Map(), idleWaiters: new Set() };
      this.turns.set(rpc, turn);
    }
    return turn;
  }

  private sourceBusy(source: Pick<PixieTaskSource, "sessionId" | "sessionFile">): boolean {
    const sourcePath = source.sessionFile ? canonicalPath(source.sessionFile) : undefined;
    for (const [rpc, turn] of this.turns) {
      if (!turn.sending && !turn.timing) continue;
      if (turn.source?.sessionId === source.sessionId) return true;
      if (sourcePath && this.sessionWorkers.get(sourcePath) === rpc) return true;
    }
    return false;
  }

  // Compatibility accessors keep focused unit tests able to arrange the
  // foreground worker directly while turn state is now worker-scoped.
  get sending() {
    return this.turn().sending;
  }
  set sending(value: boolean) {
    this.turn().sending = value;
  }
  get source() {
    return this.turn().source;
  }
  set source(value: PixieTaskSource | undefined) {
    this.turn().source = value;
  }
  get canvas() {
    return this.turn().canvas;
  }
  set canvas(value: PixieCanvas | undefined) {
    this.turn().canvas = value;
  }
  get turnProject() {
    return this.turn().project;
  }
  set turnProject(value: ProjectSelection | undefined) {
    this.turn().project = value;
  }
  get turnTiming() {
    return this.turn().timing;
  }
  set turnTiming(value: ConversationTurn["timing"]) {
    this.turn().timing = value;
  }
  get idleWaiters() {
    return this.turn().idleWaiters;
  }

  private createRpc(inheritProject = true): PixieRpc {
    let rpc!: PixieRpc;
    rpc = new PixieRpc((command) => this.canvasCommand(command, undefined, rpc), {
      ...this.platform,
      projectContext: async () => {
        const project = this.turn(rpc).project ?? (inheritProject ? this.project : undefined);
        const settings = this.settings();
        const skills = resolvePixieSkillPolicy(settings);
        const [systemPrompt, memory, soul] = await Promise.all([
          composeRuntimePixieSystemPrompt(settings.prompt, skills.enabled),
          project?.memory(),
          readPixieSoulState(pixAgentDir()),
        ]);
        return {
          systemPrompt,
          cwd: project?.cwd,
          host: project?.host,
          memory,
          soul,
          skills,
        };
      },
      readFile: async (input) => {
        const turn = this.turn(rpc);
        this.checkTurnProject(turn);
        if (!turn.project?.readFile) throw new Error("Project file reader is unavailable");
        const result = await turn.project.readFile(input, turn.source?.sessionId);
        this.checkTurnProject(turn);
        return result;
      },
    });
    this.turn(rpc);
    rpc.onEvent((event) => this.onWireEvent(rpc, event));
    rpc.onExit((error) => {
      const turn = this.turn(rpc);
      turn.timing = undefined;
      turn.parts.clear();
      for (const waiter of turn.idleWaiters) waiter.reject(error);
      turn.idleWaiters.clear();
      for (const [session, worker] of this.sessionWorkers) if (worker === rpc) this.sessionWorkers.delete(session);
    });
    return rpc;
  }

  get busy(): boolean {
    const turn = this.turn();
    return Boolean(this.starting || turn.sending || turn.timing || this.lifecycle);
  }
  /** Work a host shutdown would interrupt. A cold start alone can drain on close. */
  get hasPendingWork(): boolean {
    return Boolean(
      this.lifecycle || this.followUp || [...this.turns.values()].some((turn) => turn.sending || turn.timing),
    );
  }

  constructor(
    private readonly emit: (event: DesktopEvent) => void,
    private readonly settings: () => PixieSettings,
    private readonly platform: PixiePlatform = {},
  ) {
    this.rpc = this.createRpc();
    migrateLegacyWorkspace();
    this.taskFile = join(pixieWorkspace(), "delegations.json");
  }

  private onWireEvent(rpcOrEvent: PixieRpc | RpcLine, wireEvent?: RpcLine) {
    const rpc = wireEvent ? (rpcOrEvent as PixieRpc) : this.rpc;
    const event = wireEvent ?? (rpcOrEvent as RpcLine);
    const turn = this.turn(rpc);
    if (event.type === "extension_error" && event.event === "send_message") {
      for (const waiter of turn.idleWaiters) waiter.reject(new Error(String(event.error)));
      turn.idleWaiters.clear();
    }
    if (event.type === "message_update") {
      if (turn.timing && !turn.timing.firstDeltaAt) turn.timing.firstDeltaAt = Date.now();
      this.accumulateDelta(turn, event);
      if (rpc === this.rpc) this.emitProgress();
      return;
    }
    if (event.type === "message_start" || event.type === "message_end") {
      const message = event.message as { role?: string; display?: boolean } | undefined;
      if (message?.role === "custom" && message.display === false) return;
      const role = message?.role;
      if (role === "assistant") turn.parts.clear();
    } else if (event.type === "agent_settled" || event.type === "agent_start") {
      turn.parts.clear();
    } else if (event.type === "extension_ui_request") {
      // Pixie does not render extension dialogs; answer immediately so an
      // extension fails fast with a visible reason instead of hanging.
      rpc.write({ type: "extension_ui_response", id: String(event.id), cancelled: true });
      const title =
        typeof event.title === "string" ? event.title : typeof event.message === "string" ? event.message : "";
      this.emit({
        type: "pixie",
        payload: {
          type: "notice",
          payload: {
            level: "warning",
            message: `Extension dialog unsupported: ${title || String(event.method ?? "")}`,
          },
        },
      });
      return;
    }
    if (event.type === "agent_settled") {
      for (const waiter of turn.idleWaiters) waiter.resolve();
      turn.idleWaiters.clear();
    }
    if (rpc === this.rpc) this.emitAgent(event);
    else if (event.type === "agent_settled") {
      void this.snapshot(rpc).then((snapshot) => {
        if (rpc === this.rpc) this.emit({ type: "pixie", payload: { type: "snapshot", payload: snapshot } });
      });
    }
  }

  private accumulateDelta({ parts }: ConversationTurn, event: RpcLine) {
    const delta = event.assistantMessageEvent as { type?: string; contentIndex?: number; delta?: string } | undefined;
    const index = typeof delta?.contentIndex === "number" ? delta.contentIndex : 0;
    if (delta?.type === "text_delta" || delta?.type === "thinking_delta") {
      const kind = delta.type === "text_delta" ? "text" : "thinking";
      const part = parts.get(index);
      if (part && part.kind === kind) part.body += delta.delta ?? "";
      else parts.set(index, { kind, body: delta.delta ?? "" });
    }
  }

  private emitProgress() {
    const content = [...this.turn().parts.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, part]) =>
        part.kind === "text" ? { type: "text", text: part.body } : { type: "thinking", thinking: part.body },
      );
    this.emitAgent({ type: "message_update", message: { role: "assistant", content } });
  }

  private activitySource(rpc: PixieRpc) {
    const source = this.turn(rpc).source;
    const review = this.followUp?.rpc === rpc ? this.followUp : undefined;
    return {
      conversationId: source?.sessionId ?? review?.tasks[0]?.source.sessionId,
      pixieTurnId: source?.id ?? review?.turnId,
    };
  }

  private emitAgent(event: unknown) {
    this.emit({ type: "pixie", payload: { type: "agent", ...this.activitySource(this.rpc), payload: event } });
  }

  private whenIdle(rpc: PixieRpc): Promise<void> {
    return new Promise((resolve, reject) => {
      this.turn(rpc).idleWaiters.add({ resolve, reject });
    });
  }

  /** Points Pixie at the project a view shows; a view that moves on while a turn runs has its change held until it ends. */
  selectProject(project: ProjectInfo | null, access: PixieProjectAccess) {
    const { memory, readFile, view, switched = false, viewChange = false } = access;
    const id = project ? projectId(project) : "";
    if (viewChange && this.busy && this.project?.view !== view) {
      this.pendingView =
        id === this.project?.id
          ? undefined
          : () => this.selectProject(project, { ...access, switched: false, viewChange: true });
      return;
    }
    this.pendingView = undefined;
    if (!switched && this.project?.id === id) {
      if (viewChange && this.busy) return;
      this.project.view = view;
      this.project.memory = memory;
      this.project.readFile = readFile;
      this.project.project = project;
      return;
    }
    this.projectChanged = switched || this.project !== undefined;
    const host = project ? projectHost(project) : "none";
    this.project = { project, view, id, cwd: project?.path, host, memory, readFile };
    if (viewChange && this.rpc.running && !this.busy)
      void this.ensure().catch((error) => {
        this.emit({ type: "pixie", payload: { type: "notice", payload: { level: "error", message: String(error) } } });
      });
  }

  ensureForProject(project: ProjectInfo | null, select: () => void, prewarm: boolean) {
    if (this.lifecycle) throw new Error("Pixie is changing conversations");
    if (this.busy || (prewarm && this.rpc.running)) {
      if (this.project?.id !== (project ? projectId(project) : ""))
        throw new Error("Pixie is finishing the previous project's turn");
    } else select();
    return this.ensure();
  }

  /** A switch during boot or session creation is coalesced before callers can send. */
  ensure(fresh = false): Promise<SessionSnapshot> {
    this.startMonitoring();
    if (this.starting) return this.starting;
    if (!this.rpc.running && this.followUp)
      return Promise.reject(new Error("Pixie is finishing a task in its saved conversation"));
    if (this.rpc.running && !this.projectChanged) return this.snapshot();
    if (this.rpc.running && this.busy)
      return Promise.reject(new Error("Pixie is finishing the previous project's turn"));
    return (this.starting = this.ensureProject(fresh).finally(() => {
      this.starting = undefined;
    }));
  }

  private async ensureProject(fresh: boolean): Promise<SessionSnapshot> {
    let snapshot: SessionSnapshot;
    do {
      const changed = this.projectChanged;
      this.projectChanged = false;
      try {
        if (this.rpc.running && this.toolWarning) {
          // Keep the chosen history open while navigating to its project, even
          // if an older conversation lacks the context needed to enable tools.
          snapshot = await this.snapshot();
          if (!this.projectChanged && this.matchesProject(snapshot.entries)) {
            this.toolWarning = undefined;
            delete snapshot.toolWarning;
          }
        } else {
          snapshot = this.rpc.running ? await this.replaceSession() : await this.boot(changed || fresh);
        }
      } catch (error) {
        this.projectChanged ||= changed;
        throw error;
      }
      if (changed && !this.projectChanged)
        this.emit({ type: "pixie", payload: { type: "snapshot", payload: snapshot } });
    } while (this.projectChanged && !this.closed);
    return snapshot;
  }

  private async startAgent(sessionPath?: string, rpc = this.rpc): Promise<void> {
    await rpc.start(
      pixieWorkspace(),
      { PI_CODING_AGENT_DIR: pixAgentDir() },
      {
        sessionPath,
        skills: resolvePixieSkillPolicy(this.settings()),
      },
    );
  }

  outputStyles() {
    return pixieOutputStyles();
  }

  /**
   * Preview the configured role for a new session. The worker adds its startup context.
   */
  async promptPreview(customization?: PixiePromptCustomization): Promise<string> {
    const settings = this.settings();
    const [prompt, soul] = await Promise.all([
      composeRuntimePixieSystemPrompt(customization ?? settings.prompt, resolvePixieSkillPolicy(settings).enabled),
      readPixieSoulState(pixAgentDir()),
    ]);
    if (soul.kind === "ready") return `${prompt}\n\n<soul>\n${formatPixieSoulSection(soul.snapshot)}\n</soul>`;
    if (soul.kind === "missing")
      return `${prompt}\n\n<soul_onboarding>\n${formatPixieSoulOnboardingSection(soul)}\n</soul_onboarding>`;
    return prompt;
  }

  private async boot(fresh = false): Promise<SessionSnapshot> {
    const startedAt = Date.now();
    mkdirSync(join(pixieWorkspace(), "sessions"), { recursive: true });
    // A restored conversation keeps its own model; a fresh boot starts from
    // the Pixie default when one is set.
    const config = this.settings();
    this.toolWarning = undefined;
    let latest = fresh || config.restoreLastConversation === false ? undefined : latestSession();
    if (latest) {
      try {
        const { header, entries } = parseSessionJsonl(readFileSync(latest, "utf8"));
        if (!header || !this.matchesProject(entries)) latest = undefined;
      } catch (error) {
        debugLog("pixie: skipping unreadable saved conversation", error);
        latest = undefined;
      }
    }
    await this.startAgent(latest);
    if (!latest) await this.applyNewSessionSettings();
    const snapshot = await this.activeSnapshot();
    debugLog(`pixie: booted in ${Date.now() - startedAt}ms`);
    return snapshot;
  }

  /** The cwd and project_host sections a conversation's prompt was recorded for. */
  private recordedProject(entries: RawSessionEntry[]): { cwd?: string; host?: string } {
    const messages = entries.flatMap(({ message }) => {
      const system = message as SystemMessage | undefined;
      return system?.role === "system"
        ? [{ role: "system", content: "", sections: system.sections, timestamp: 0 }]
        : [];
    });
    const sections = getCurrentSystemMessage(messages)?.sections;
    // The SDK stores each section with its tags.
    const section = (tag: string) => {
      const value = sections?.[tag];
      return typeof value === "string"
        ? new RegExp(`^<${tag}>\\n([\\s\\S]*)\\n</${tag}>$`).exec(value)?.[1]
        : undefined;
    };
    return { cwd: section("cwd"), host: section("project_host") };
  }

  /** A conversation is the project's own when its prompt recorded that project's host and cwd. */
  private inProject(recorded: { cwd?: string; host?: string }) {
    const project = this.project;
    return (
      !project ||
      (recorded.host === project.host && (!project.cwd || recorded.cwd === project.cwd.replaceAll("\\", "/")))
    );
  }

  private matchesProject(entries: RawSessionEntry[]) {
    return this.inProject(this.recordedProject(entries));
  }

  /** Apply composer choices to a fresh conversation; saved conversations restore their own configuration. */
  private async applyNewSessionSettings(rpc: PixieRpc = this.rpc): Promise<void> {
    const settings = this.settings();
    const saved = settings.lastModel;
    if (saved) await rpc.request({ type: "set_model", provider: saved.provider, modelId: saved.id });
    else {
      // "provider/modelId" — the first slash splits; model ids may contain more.
      const id = settings.defaultModel;
      if (id && id !== "default") {
        const slash = id.indexOf("/");
        if (slash > 0)
          await rpc.request({ type: "set_model", provider: id.slice(0, slash), modelId: id.slice(slash + 1) });
      }
    }
    if (settings.lastThinkingLevel)
      await rpc.request({ type: "set_thinking_level", level: settings.lastThinkingLevel });
  }

  private async activeSnapshot(rpc = this.rpc) {
    const snapshot = await this.snapshot(rpc);
    if (snapshot.session.path) {
      for (const [session, worker] of this.sessionWorkers) if (worker === rpc) this.sessionWorkers.delete(session);
      this.sessionWorkers.set(canonicalPath(snapshot.session.path), rpc);
      if (rpc === this.rpc) durableWrite(join(pixieWorkspace(), "last-conversation"), snapshot.session.path);
    }
    return snapshot;
  }

  /** Reads image bytes only from the conversation currently held by Pixie's worker. */
  async image(reference: ImageReference): Promise<PromptImage | undefined> {
    if (!this.rpc.running) return;
    const before = (await this.rpc.request({ type: "get_state" })) as RpcState;
    if (!before.sessionFile || canonicalPath(before.sessionFile) !== canonicalPath(reference.session)) return;
    const value = (await this.rpc.request({ type: "get_entries" })) as { entries?: RawSessionEntry[] };
    const after = (await this.rpc.request({ type: "get_state" })) as RpcState;
    if (
      before.sessionId !== after.sessionId ||
      !after.sessionFile ||
      canonicalPath(after.sessionFile) !== canonicalPath(reference.session)
    )
      throw new Error("Session changed; reopen the image");
    const entry = value.entries?.find((item) => item.id === reference.entryId);
    const message = entry?.message as { content?: unknown } | undefined;
    const image = Array.isArray(message?.content) ? message.content[reference.index] : undefined;
    return isPromptImage(image) ? image : undefined;
  }

  private async snapshot(rpc: PixieRpc = this.rpc): Promise<SessionSnapshot> {
    const pixieOrder = { source: this.snapshotSource, sequence: ++this.snapshotSequence };
    const { pixieTurnId } = this.activitySource(rpc);
    const [state, entries] = await Promise.all([
      rpc.request({ type: "get_state" }) as Promise<RpcState>,
      rpc.request({ type: "get_entries" }) as Promise<{ entries: RawSessionEntry[]; leafId: string | null }>,
    ]);
    // A reply that lost its payload (a substrate or protocol mismatch) must
    // fail loudly instead of crashing with an opaque TypeError.
    if (!entries || typeof entries !== "object") throw new Error("Pixie's session substrate returned no entries");
    const list = entries.entries ?? [];
    const projection = projectSession(list, entries.leafId ?? null);
    const byId = new Map(list.map((entry) => [entry.id, entry]));
    // Hidden events start their own reply, rather than merging it into the
    // user's most recent (possibly unrelated) question.
    let eventTurn: string | undefined;
    projection.messages = projection.messages.flatMap((message) => {
      const entry = byId.get(message.entryId);
      if (entry?.type === "custom_message" && entry.display === false) {
        eventTurn = turnNodeId(entry.id);
        return [];
      }
      if (message.role === "user") eventTurn = undefined;
      if (message.role === "tool" && message.toolName === "canvas_delegate" && !message.isError) {
        try {
          const receipt = JSON.parse(message.text)?.task;
          if (typeof receipt?.id === "string") message.delegation = this.tasks.destination(receipt.id, state.sessionId);
          else if (typeof receipt?.canvasId === "string" && typeof receipt.nodeId === "string") {
            const match = this.tasks.findNode(receipt, undefined, state.sessionId);
            if (match) message.delegation = this.tasks.destination(match.requestId, state.sessionId);
          }
        } catch {
          message.delegation = undefined;
        }
      }
      return [{ ...message, ...(eventTurn ? { turnId: eventTurn } : {}) }];
    });
    return {
      pixieOrder,
      pixieTurnId,
      session: {
        ...summarizeSession(state.sessionFile ?? "", null, list, new Date().toISOString()),
        id: state.sessionId,
        name: state.sessionName,
        cwd: pixieWorkspace(),
      },
      ...(rpc === this.rpc && this.toolWarning ? { toolWarning: this.toolWarning } : {}),
      entries: list,
      projection,
      runtime: this.runtimeState(state),
    };
  }

  private runtimeState(state: RpcState): RuntimeState {
    const model = state.model;
    return {
      available: true,
      model: model
        ? {
            provider: String(model.provider),
            id: String(model.id),
            name: model.name,
            contextWindow: model.contextWindow,
            reasoning: Boolean(model.reasoning),
            ...(model.input ? { input: model.input } : {}),
          }
        : null,
      thinkingLevel: String(state.thinkingLevel ?? "off"),
      availableThinkingLevels: [String(state.thinkingLevel ?? "off")],
      isStreaming: Boolean(state.isStreaming),
      isCompacting: Boolean(state.isCompacting),
      isRetrying: false,
      autoCompactionEnabled: true,
      autoRetryEnabled: true,
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
      pendingMessageCount: Number(state.pendingMessageCount ?? 0),
    };
  }

  async send(
    input: {
      expectedSessionId?: string;
      text: string;
      images?: PromptImage[];
      provider?: string;
      modelId?: string;
      thinkingLevel?: string;
    },
    canvas?: PixieCanvas | { forSession(snapshot: SessionSnapshot): PixieCanvas },
    selectProject?: () => void,
  ): Promise<SessionSnapshot> {
    const rpc = this.rpc;
    const turn = this.turn(rpc);
    if (turn.sending || turn.timing || this.lifecycle)
      throw new Error("Pixie is already answering another message or changing conversations");
    selectProject?.();
    const project = this.project;
    const ready = this.ensure();
    turn.sending = true;
    this.followUpsPaused = false;
    turn.project = project;
    try {
      const snapshot = await ready;
      if (input.expectedSessionId !== undefined && input.expectedSessionId !== snapshot.session.id) {
        this.emit({ type: "pixie", payload: { type: "snapshot", payload: snapshot } });
        throw new Error("The Pixie conversation changed. Check the conversation before sending again.");
      }
      turn.canvas = typeof canvas === "function" ? canvas : canvas?.forSession(snapshot);
      if (project !== this.project) throw new Error("Project changed before Pixie could send");
      const settled = await this.sendTurn(rpc, input);
      // The caller's reply does not update other attached surfaces. Publish
      // settled history only while this conversation remains in view.
      if (!this.closed && rpc === this.rpc)
        this.emit({ type: "pixie", payload: { type: "snapshot", payload: settled } });
      // A delivered chat turn proves its own provider works: resume the
      // reviews paused under that provider.
      this.tasks.unblockAll(settled.runtime?.model?.provider);
      return settled;
    } finally {
      const conversationId = turn.source?.sessionId;
      turn.canvas = undefined;
      turn.project = undefined;
      turn.source = undefined;
      turn.sending = false;
      if (!this.closed && conversationId)
        this.emit({ type: "pixie", payload: { type: "sessionsChanged", payload: { conversationId } } });
      if (!this.closed && rpc === this.rpc) this.pendingView?.();
      await this.flushReload();
    }
  }

  private async sendTurn(
    rpc: PixieRpc,
    input: {
      text: string;
      images?: PromptImage[];
      provider?: string;
      modelId?: string;
      thinkingLevel?: string;
    },
  ): Promise<SessionSnapshot> {
    // Session-scoped switches, like the plain chat's promptAt: the profile
    // default stays put, so changing the Pixie model never leaks into new
    // graph sessions.
    const turn = this.turn(rpc);
    const state = (await rpc.request({ type: "get_state" })) as RpcState;
    turn.source = { id: randomUUID(), text: input.text, sessionId: state.sessionId, sessionFile: state.sessionFile };
    // A session replacement can briefly leave the restored model unresolved;
    // a turn dispatched in that window substitutes pi's "unknown" placeholder
    // and fails. Resolve the configured default first — a restored session
    // with its own model is never touched, and an explicit model below wins.
    if (!input.provider && (!state.model || state.model.provider === "unknown"))
      await this.applyNewSessionSettings(rpc);
    if (
      input.provider &&
      input.modelId &&
      (state.model?.provider !== input.provider || state.model?.id !== input.modelId)
    )
      await rpc.request({ type: "set_model", provider: input.provider, modelId: input.modelId });
    if (input.thinkingLevel && state.thinkingLevel !== input.thinkingLevel)
      await rpc.request({ type: "set_thinking_level", level: input.thinkingLevel });
    const timing: { promptAt: number; firstDeltaAt?: number } = { promptAt: Date.now() };
    turn.timing = timing;
    const idle = this.whenIdle(rpc);
    try {
      await Promise.all([
        rpc.request({
          type: "prompt",
          message: input.text,
          ...(input.images?.length ? { images: input.images } : {}),
        }),
        idle,
      ]);
    } catch (error) {
      // Neither failed admission nor a failed event turn may retain a busy waiter.
      turn.idleWaiters.clear();
      turn.timing = undefined;
      throw error;
    }
    turn.timing = undefined;
    const first = timing.firstDeltaAt ? `, first delta ${timing.firstDeltaAt - timing.promptAt}ms` : "";
    debugLog(`pixie: turn ${Date.now() - timing.promptAt}ms${first}`);
    return this.snapshot(rpc);
  }

  async stop(): Promise<void> {
    // Stop means the conversation in view. Other conversations may be running
    // in their own workers after a sidebar switch and must keep going.
    if (this.rpc.running) await this.rpc.request({ type: "abort" });
  }

  async newSession(select?: () => void): Promise<SessionSnapshot> {
    if (this.starting) await this.starting;
    if (this.busy) throw new Error("Stop Pixie before starting a new conversation");
    select?.();
    const changed = this.projectChanged;
    this.projectChanged = false;
    this.lifecycle = true;
    try {
      const snapshot = this.rpc.running ? await this.replaceSession() : await this.ensure(true);
      // Every attached surface (desktop card, terminal) follows the switch.
      this.emit({ type: "pixie", payload: { type: "snapshot", payload: snapshot } });
      return snapshot;
    } catch (error) {
      this.projectChanged ||= changed;
      throw error;
    } finally {
      this.lifecycle = false;
    }
  }

  private async replaceSession() {
    await this.rpc.request({ type: "new_session" });
    this.toolWarning = undefined;
    await this.applyNewSessionSettings();
    return this.activeSnapshot();
  }

  /** Pixie's saved conversations, newest first, with the live one marked. */
  async sessions(project = ""): Promise<SessionSummary[]> {
    const rows = this.listSessionFiles(project);
    if (!rows.length) return rows;
    // A wedged subprocess must degrade to unmarked rows in seconds, not hold
    // the listing for the protocol's full timeout. Every live worker contributes
    // its own running marker; only the foreground worker is active.
    const states = await Promise.all(
      [...this.turns.keys()]
        .filter((rpc) => rpc.running)
        .map(async (rpc) => ({
          rpc,
          state: (await rpc.request({ type: "get_state" }, 2_000).catch(() => undefined)) as RpcState | undefined,
        })),
    );
    const activeState = states.find(({ rpc }) => rpc === this.rpc)?.state;
    const active = activeState?.sessionFile ? canonicalPath(activeState.sessionFile) : undefined;
    const running = new Set(
      states
        .filter(({ rpc, state }) => Boolean(state?.isStreaming || this.turn(rpc).sending || this.turn(rpc).timing))
        .map(({ state }) => (state?.sessionFile ? canonicalPath(state.sessionFile) : ""))
        .filter(Boolean),
    );
    return rows.map((row) => {
      const path = canonicalPath(row.path);
      return { ...row, active: path === active || undefined, running: running.has(path) || undefined };
    });
  }

  /** A replacement can preserve the previous transcript's modification time. */
  private summaryCache = new Map<
    string,
    { version: string; summary: SessionSummary; recorded: { cwd?: string; host?: string } }
  >();

  private conversationSummary(path: string) {
    const stat = lstatSync(path, { bigint: true });
    const version = fileVersion(stat);
    let cached = this.summaryCache.get(path);
    if (!cached || cached.version !== version) {
      const x = parseSessionJsonl(readFileSync(path, "utf8"));
      cached = {
        version,
        summary: summarizeSession(path, x.header, x.entries, new Date(Number(stat.mtimeMs)).toISOString()),
        recorded: this.recordedProject(x.entries),
      };
      this.summaryCache.set(path, cached);
    }
    return cached;
  }

  /** Every session file across the workspace's dir spellings, newest first, each with the project its prompt recorded. */
  private listSessionFiles(viewProject?: string): SessionSummary[] {
    const rows: SessionSummary[] = [];
    const listed = new Set<string>();
    for (const path of pixieSessionFiles(pixieWorkspace())) {
      try {
        listed.add(path);
        const cached = this.conversationSummary(path);
        // Which project is in view changes without the file changing, so it is judged per listing.
        const { recorded } = cached;
        const project = conversationProject(recorded);
        rows.push({
          ...cached.summary,
          deleteToken:
            viewProject === undefined ? undefined : deleteToken(path, cached.summary.id, cached.version, viewProject),
          ...(project ? { project } : {}),
          foreign: !this.inProject(recorded) || undefined,
        });
      } catch {
        /* raced deletion or unreadable file */
      }
    }
    for (const path of this.summaryCache.keys()) if (!listed.has(path)) this.summaryCache.delete(path);
    return rows.sort((a, b) => b.modified.localeCompare(a.modified));
  }

  /** Re-points the live conversation at one of Pixie's saved session files. */
  async switchSession(path: string, select?: () => void): Promise<SessionSnapshot> {
    // A failed implicit boot may still be winding down when history is opened.
    if (this.starting) await this.starting.catch(() => {});
    const target = this.conversationPath(path);
    const { summary } = this.conversationSummary(target);
    const pending =
      this.followUp && canonicalPath(target) === canonicalPath(this.followUp.path) ? this.followUp : undefined;
    if (pending) await pending.barrier;
    if (this.starting || this.lifecycle) throw new Error("Pixie is changing conversations");
    if (pending && this.followUp === pending && pending.rpc?.running) pending.adopted = true;
    select?.();
    const changed = this.projectChanged;
    const foregroundBusy = this.busy;
    this.projectChanged = false;
    this.lifecycle = true;
    try {
      this.startMonitoring();
      const key = canonicalPath(target);
      const held = this.sessionWorkers.get(key);
      if (held?.running) {
        const returning = held !== this.rpc;
        this.rpc = held;
        if (returning && this.turn().parts.size && this.activitySource(held).conversationId === summary.id)
          this.emitProgress();
      } else if (foregroundBusy) {
        this.rpc = this.createRpc();
        mkdirSync(join(pixieWorkspace(), "sessions"), { recursive: true });
        await this.startAgent(target, this.rpc);
      } else {
        for (const [session, worker] of this.sessionWorkers)
          if (worker === this.rpc) this.sessionWorkers.delete(session);
        // Old assistant headers can name a workspace that was renamed. Resume them
        // with the current orchestrator cwd, including when another chat is already open.
        if (this.rpc.running && matchesSessionCwd(legacyPixieWorkspace(), summary.cwd)) await this.rpc.stop();
        if (this.rpc.running) await this.rpc.request({ type: "switch_session", sessionPath: target });
        else {
          mkdirSync(join(pixieWorkspace(), "sessions"), { recursive: true });
          await this.startAgent(target);
        }
      }
      const snapshot = await this.activeSnapshot();
      this.toolWarning = this.matchesProject(snapshot.entries)
        ? undefined
        : "This conversation's project could not be matched. Canvas and memory tools are unavailable here.";
      if (this.toolWarning) snapshot.toolWarning = this.toolWarning;
      else delete snapshot.toolWarning;
      // Every attached surface (desktop card, terminal) follows the switch.
      this.emit({ type: "pixie", payload: { type: "snapshot", payload: snapshot } });
      return snapshot;
    } catch (error) {
      this.projectChanged ||= changed;
      throw error;
    } finally {
      this.lifecycle = false;
    }
  }

  /** A saved conversation's file; anything outside Pixie's own session directories is refused. */
  conversationPath(path: string) {
    const target = resolve(path);
    if (!isPixieSessionFile(target, pixieWorkspace()))
      throw new Error("Not a saved Pixie conversation; pixie sessions lists them");
    return target;
  }

  /** A saved conversation file with its session header. */
  private savedConversation(path: string) {
    const target = this.conversationPath(path);
    const original = lstatSync(target, { bigint: true });
    const contents = readFileSync(target);
    return { target, original, contents, header: parseSessionJsonl(contents.toString("utf8")).header! };
  }

  /** Deletion needs a confirmed idle owner; a failed lookup cannot establish that. */
  private async workerHolding(target: string, deletingId?: string): Promise<PixieRpc | undefined> {
    const key = canonicalPath(target);
    const known = this.sessionWorkers.get(key);
    const candidates = new Set(known ? [known] : this.turns.keys());
    // Before a send has a source, its worker may already be bound to another file.
    if (deletingId && !known) for (const held of this.sessionWorkers.values()) candidates.delete(held);
    for (const rpc of candidates) {
      if (!rpc.running) continue;
      const source = this.turns.get(rpc)?.source;
      if (deletingId && !known && source?.sessionFile && canonicalPath(source.sessionFile) !== key) continue;
      const request = rpc.request({ type: "get_state" }, 2_000);
      const state = (await (deletingId ? request : request.catch(() => undefined))) as RpcState | undefined;
      const matchesPath = state?.sessionFile && canonicalPath(state.sessionFile) === key;
      if (
        deletingId &&
        (known || matchesPath || state?.sessionId === deletingId || (!state?.sessionId && !state?.sessionFile))
      ) {
        if (!matchesPath || state?.sessionId !== deletingId)
          throw new Error("Cannot confirm Pixie conversation identity");
        if (state.isStreaming || state.isCompacting || state.pendingMessageCount)
          throw new Error("Stop Pixie before deleting a conversation");
      }
      if (matchesPath) return rpc;
    }
    return undefined;
  }

  /** Names a saved conversation: the worker names the one it holds, an idle file gets the rename appended. */
  async renameSession(path: string, name: string): Promise<SessionSnapshot | undefined> {
    if (this.starting) await this.starting.catch(() => {});
    if (this.lifecycle) throw new Error("Pixie is changing conversations");
    const { target } = this.savedConversation(path);
    if (this.followUp && canonicalPath(target) === canonicalPath(this.followUp.path))
      throw new Error("Pixie is finishing a task in that conversation");
    const clean = name.replace(/[\r\n]+/g, " ").trim();
    if (!clean) throw new Error("Session name cannot be empty");
    const worker = await this.workerHolding(target);
    if (!worker) {
      const { SessionManager } = await import("@earendil-works/pi-coding-agent");
      SessionManager.open(target).appendSessionInfo(clean);
      return undefined;
    }
    await worker.request({ type: "set_session_name", name: clean });
    if (worker !== this.rpc) return undefined;
    const snapshot = await this.snapshot(worker);
    // Every attached surface follows the rename, not just the caller.
    this.emit({ type: "pixie", payload: { type: "snapshot", payload: snapshot } });
    return snapshot;
  }

  /** Deletes one saved conversation and the follow-ups it still owes; graph agents are left alone. */
  async deleteSession(
    path: string,
    confirm?: () => boolean | Promise<boolean>,
    selection?: { token?: string; currentProject: () => string },
  ): Promise<SessionSnapshot | undefined | null> {
    if (this.lifecycle) throw new Error("Pixie is changing conversations");
    // Bind the file and the requesting view's project before confirmation or startup can yield.
    const project = selection?.currentProject();
    const { target, original, contents, header } = this.savedConversation(path);
    const sessionId = String(header.id);
    const version = fileVersion(original);
    const checkSelection = () => {
      if (!selection) return;
      const current = selection.currentProject();
      if (
        current !== project ||
        ("token" in selection && selection.token !== deleteToken(target, sessionId, version, current))
      )
        throw new Error("Pixie conversation or project changed. Select the conversation again.");
    };
    const checkIdle = () => {
      checkSelection();
      // A notify report is already in delivery while it is read, before it reserves a turn.
      if (
        this.tasks.isDeliveringTo(sessionId) ||
        (this.followUp && canonicalPath(target) === canonicalPath(this.followUp.path))
      )
        throw new Error("Pixie is finishing a task in that conversation");
      if (this.sourceBusy({ sessionId, sessionFile: target }))
        throw new Error("Stop Pixie before deleting a conversation");
    };
    // The same path and ID can name a replacement, or the recorded project can change in place.
    const revalidate = () => {
      checkIdle();
      const unchanged =
        isPixieSessionFile(target, pixieWorkspace(), sessionId) && readFileSync(target).equals(contents);
      const current = lstatSync(target, { bigint: true, throwIfNoEntry: false });
      if (!unchanged || !current || fileVersion(current) !== version)
        throw new Error("Pixie conversation changed during deletion");
    };
    // Workers hold files, but delegations and canvas bindings are removed by ID.
    // Check live history before detaching a worker and again after the last await.
    const verifyOwner = () => {
      const matches = [...pixieSessionFiles(pixieWorkspace(), sessionId)];
      const unique = matches.length === 1 && canonicalPath(matches[0]!) === canonicalPath(target);
      const conflict = this.tasks.hasConflictingSource(sessionId, target);
      revalidate();
      if (!unique || conflict) throw new Error("Cannot confirm Pixie conversation identity");
    };
    const approval = confirm ? confirm() : true;
    if (approval !== true && !(await approval)) return null;
    const startup = this.starting;
    if (startup) {
      checkSelection();
      await startup.catch(() => {});
    }
    if (this.starting || this.lifecycle) throw new Error("Pixie is changing conversations");
    if (startup || approval !== true) revalidate();
    else checkIdle();
    this.lifecycle = true;
    try {
      let snapshot: SessionSnapshot | undefined;
      const worker = await this.workerHolding(target, sessionId);
      if (worker) {
        verifyOwner();
        const turn = this.turn(worker);
        if (turn.sending || turn.timing) throw new Error("Stop Pixie before deleting a conversation");
        // Left on the deleted file, a worker would recreate it at its next append.
        if (worker === this.rpc) {
          snapshot = await this.replaceSession();
          this.emit({ type: "pixie", payload: { type: "snapshot", payload: snapshot } });
        } else {
          await worker.stop();
          this.turns.delete(worker);
          for (const [session, held] of this.sessionWorkers) if (held === worker) this.sessionWorkers.delete(session);
        }
      }
      const restored = latestSession();
      const clearPointer = restored && canonicalPath(restored) === canonicalPath(target);
      verifyOwner();
      unlinkSync(target);
      this.tasks.forget(sessionId);
      rmSync(target + ".canvas", { force: true });
      if (clearPointer) rmSync(join(pixieWorkspace(), "last-conversation"), { force: true });
      return snapshot;
    } finally {
      this.lifecycle = false;
    }
  }

  /** Deletes Pixie conversations and pending follow-ups, leaving graph agents alone. */
  async clearHistory(select?: () => void): Promise<SessionSnapshot> {
    if (this.hasPendingWork || this.followUp) throw new Error("Stop Pixie before clearing its conversations");
    select?.();
    this.lifecycle = true;
    this.followUpsPaused = true;
    try {
      for (const [rpc, turn] of this.turns) {
        if (!rpc.running) continue;
        const state = (await rpc.request({ type: "get_state" }).catch(() => undefined)) as RpcState | undefined;
        if (turn.sending || turn.timing || state?.isStreaming || state?.isCompacting)
          throw new Error("Stop Pixie before clearing its conversations");
        await rpc.stop();
      }
      this.turns.clear();
      this.sessionWorkers.clear();
      this.rpc = this.createRpc();
      this.tasks.clear();
      for (const workspace of [pixieWorkspace(), pixieReviewWorkspace()]) {
        for (const path of pixieSessionFiles(workspace)) {
          rmSync(path + ".canvas", { force: true });
          rmSync(path, { force: true });
        }
      }
      rmSync(join(pixieWorkspace(), "last-conversation"), { force: true });
      return await this.ensure(true);
    } finally {
      this.lifecycle = false;
    }
  }

  private async flushReload() {
    if (!this.reloadPending || this.busy || this.closed) return;
    try {
      await this.reload();
    } catch (error) {
      this.emit({
        type: "pixie",
        payload: { type: "notice", payload: { level: "error", message: `Pixie reload failed: ${String(error)}` } },
      });
    }
  }

  /** Reload the catalog when idle, preserving the conversation and its startup prompt. */
  async reload(): Promise<void> {
    if (this.closed) return;
    this.reloadPending = true;
    if (this.busy) return;
    this.reloadPending = false;
    if (!this.rpc.running) return; // The next boot already reads the latest settings.
    this.lifecycle = true;
    try {
      const state = (await this.rpc.request({ type: "get_state" })) as RpcState;
      if (state.isStreaming || state.isCompacting) {
        this.reloadPending = true;
        return;
      }
      const resume = state.sessionFile;
      // The SDK keeps a new conversation in memory until its first message.
      // Restarting before that would discard the session and its startup context.
      if (!resume || !existsSync(resume)) {
        this.reloadPending = true;
        return;
      }
      await this.rpc.stop();
      if (this.closed) return;
      await this.startAgent(resume);
      if (this.closed) {
        await this.rpc.stop();
        return;
      }
      await this.activeSnapshot();
    } finally {
      this.lifecycle = false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.monitor);
    this.monitor = undefined;
    await this.starting?.catch(() => {});
    for (const [rpc, turn] of this.turns) {
      rpc.write({ type: "abort" });
      await rpc.stop();
      turn.timing = undefined;
      for (const waiter of turn.idleWaiters) waiter.reject(new Error("Pixie was stopped"));
      turn.idleWaiters.clear();
    }
  }
}
