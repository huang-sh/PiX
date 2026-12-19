import { SnapshotHistory } from "./snapshot-history.js";
import { isCatalogControl, runCatalogControl, type CatalogAction } from "./catalog-control.js";
import { scanSessionUsage } from "../usage/session-usage.js";
import type { UsageRange, UsageProjectRef, UsageFilters, UsageOverview } from "../../shared/usage.js";
import { mkdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, basename, join, resolve } from "node:path";
import { agentEventForwarder } from "../session/agent-event-forwarder.js";
import type { ExtensionDialogs } from "./extension-dialogs.js";
import { debugLog } from "../debug-log.js";
import { pixFileChangesExtension } from "./extensions/file-changes.js";
import { pixGitBranchExtension, readGitWorktreeContext } from "./extensions/git-branch.js";
import { latestWorktreeCreationFailure } from "../../shared/worktree-context.js";
import { composeSystemPrompt, latestPromptOverride, pixPromptOverrideExtension } from "./extensions/prompt-override.js";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { getSupportedThinkingLevels, type ModelsRefreshResult } from "@earendil-works/pi-ai";
import { resolveBuiltinPackages } from "./builtin-packages.js";
import { SkillControls } from "./skill-controls.js";
import { canonicalPath, coreDir, matchesSessionCwd, pixAgentDir } from "../paths.js";
import { sessionModifiedAt } from "../graph/graph-files.js";
import { durableWrite } from "../durable-write.js";
import { encodeSession } from "../session/session-codec.js";
import { validatePromptImages } from "../../shared/images.js";
import { collectAgentCommands } from "../../shared/commands.js";
import type {
  AgentControl,
  DesktopEvent,
  BrokerModel,
  RawSessionEntry,
  RuntimeState,
  PromptImage,
  QueuedMessage,
  SessionSnapshot,
  SessionSummary,
} from "../../shared/types.js";
import { BROKER_PLACEHOLDER_URL, ModelBrokerOverlay, type BrokeredOperation } from "./model-broker-overlay.js";
import {
  loadPiSdk,
  sessionServicesOptions,
  storedApiKeys,
  type CreateAgentSessionServicesOptions,
  type SessionManager,
} from "./pi-sdk.js";
import {
  NODE_FOOTER_CUSTOM_TYPE,
  PROMPT_DISPLAY_CUSTOM_TYPE,
  PROMPT_OVERRIDE_CUSTOM_TYPE,
} from "../../shared/types.js";
import type { PromptCustomization, SystemPromptPreview } from "../../shared/types.js";
import {
  needsPromptDisplayBoundary,
  promptRecall,
  summarizeSession,
  SNAPSHOT_WINDOW_BYTES,
  searchGraphNodeIds,
} from "../../shared/session.js";
import type { RunTiming } from "../../shared/run-timing.js";

/** A cleanly closed file-backed manager parked for its next open: parsing a
 * large session dominates open time, and an identity-checked unchanged file
 * can skip it entirely. One slot — the most recently closed main session. */
let parkedSession:
  { path: string; dir: string; ino: number; mtimeMs: number; size: number; manager: SessionManager } | undefined;

function fileIdentity(path: string) {
  try {
    const { ino, mtimeMs, size } = statSync(path);
    return { ino, mtimeMs, size };
  } catch {
    return undefined;
  }
}

function parkSessionManager(manager: SessionManager) {
  const file = manager.getSessionFile?.();
  if (!file) return;
  const identity = fileIdentity(file);
  if (identity) parkedSession = { path: file, dir: String(manager.getSessionDir?.() ?? ""), ...identity, manager };
}

/** Takes the parked manager for `path` when the file is unchanged since its runtime closed. */
export function takeParkedSession(path: string, dir: string | null): SessionManager | undefined {
  const parked = parkedSession;
  parkedSession = undefined;
  if (!parked || parked.path !== resolve(path) || parked.dir !== (dir ?? "")) return undefined;
  const identity = fileIdentity(parked.path);
  return identity && identity.ino === parked.ino && identity.mtimeMs === parked.mtimeMs && identity.size === parked.size
    ? parked.manager
    : undefined;
}
// Branches share the services factory; extension callbacks belong to the manager's runtime.
const sessionOwners = new WeakMap<object, PiRuntime>();
export type QueuedInput = QueuedMessage & { images?: PromptImage[]; nodeId?: string | null };
export type QueuedInputState = "queued" | "prepared" | "settled" | "cancelled" | "interrupted";

const READ_ACTIONS = [
  "commands",
  "getState",
  "getModels",
  "getCustomModels",
  "discoverModels",
  "getThinkingLevels",
  "getTools",
  "getProviders",
  "getSkills",
  "getSkill",
  "getExtensions",
  "stats",
  "systemPromptPreview",
] as const satisfies readonly AgentControl["action"][];
/** A control as a runtime executes it. Beyond the wire type, PiX's own code
 *  sets `submittedAt` on a prompt (the time its run reports) and `broker` on
 *  getModels (the catalog shape a remote workspace receives); controlInput
 *  accepts neither from a client. */
type SubmittedPrompt = Extract<AgentControl, { action: "prompt" }> & { submittedAt?: string };
type BrokerModels = Extract<AgentControl, { action: "getModels" }> & { broker?: boolean };
export type RuntimeControl = Exclude<AgentControl, { action: "prompt" | "getModels" }> | SubmittedPrompt | BrokerModels;
type ControlInput<A extends RuntimeControl["action"]> = Extract<RuntimeControl, { action: A }>;
/** Controls only a graph answers: GraphRuntime takes them before a session sees them. */
const GRAPH_ACTIONS = [
  "abortConversationArchive",
  "archiveConversation",
  "branchAbort",
  "deleteNode",
  "exportBranchSession",
  "promptAt",
] as const satisfies readonly RuntimeControl["action"][];
type GraphAction = (typeof GRAPH_ACTIONS)[number];
const isGraphAction = (action: RuntimeControl["action"]): action is GraphAction =>
  (GRAPH_ACTIONS as readonly string[]).includes(action);
/** A control the open session answers itself: every action neither the catalog nor a graph takes. */
type SessionAction = Exclude<RuntimeControl["action"], CatalogAction | GraphAction>;
/** One session control over the SDK's session; one that yields nothing answers with the snapshot. */
type SessionControl<A extends SessionAction> = (input: ControlInput<A>, s: any, epoch: number) => unknown;

/**
 * One agent session, or a project's session-less view of its model catalog:
 * the session's lifecycle, input queue, controls and projections. The SDK is
 * reached through ./pi-sdk and the desktop's model broker through `broker`.
 */
export class PiRuntime {
  /** The loaded SDK module; a fork starts from the same one. */
  mod: any;
  runtime: any;
  cwd: string | null;
  dir: string | null;
  emit: (e: DesktopEvent) => void;
  unsubscribe?: () => void;
  modelServices: any;
  /** The desktop's model broker over this runtime's model runtimes. */
  broker = new ModelBrokerOverlay();
  openExternal: (url: string) => Promise<void>;
  private closing = false;
  private pendingControls = new Set<Promise<unknown>>();
  private pendingPrompts = 0;
  private promptEpoch?: number;
  private queueAdmissions = new Set<Promise<void>>();
  private queueEpoch = 0;
  private queuedMessages: QueuedInput[] = [];
  private deliveredInputs = new Map<string, QueuedInput>();
  onQueuedInput?: (message: QueuedInput, state: QueuedInputState) => void;
  extensionStartup: Promise<void> = Promise.resolve();
  private extensionSession?: object;
  private stopStartupDialogs?: () => void;
  private controlEpoch = 0;
  private closeTask?: Promise<void>;
  private projectionCache?: { manager: WeakRef<object>; generation?: WeakRef<object>; history: SnapshotHistory };
  /** Standalone defaults; controller-owned sessions and graph workers share
   * their owner's accessor so background runs always see current settings. */
  promptCustomization: PromptCustomization | undefined;
  getPromptCustomization = (): PromptCustomization | undefined => this.promptCustomization;
  private promptTiming?: RunTiming;
  private promptUserSeen = false;
  eventScope?: { graphId: string; branchId: string; runId: string };
  /** The settings page's skill management; every SDK touch stays behind live accessors. */
  readonly skillControls = new SkillControls({
    pi: () => this.pi(),
    agentDir: () => this.agentDir(),
    cwd: () => this.cwd,
    session: () => this.session,
    modelServices: () => this.modelServices,
    ensureModelServices: async () => {
      await this.modelRuntime();
    },
  });
  constructor(
    cwd: string | null,
    dir: string | null,
    emit: (e: DesktopEvent) => void,
    openExternal: (url: string) => Promise<void>,
    readonly dialogs?: ExtensionDialogs,
  ) {
    this.cwd = cwd;
    this.dir = dir;
    this.emit = emit;
    this.openExternal = openExternal;
  }
  /**
   * A worker for the same project, as a graph's branch runtimes are. It shares
   * the loaded SDK and the prompt defaults, starts from this runtime's broker
   * catalog, and builds its sessions through this runtime's services factory,
   * so the owner's extensions and file-change snapshots apply to it; its
   * session, input queue and events remain its own. Workers close constantly,
   * so a fork never parks its session manager: the single park slot serves
   * the runtime that outlives it.
   */
  fork(emit: (e: DesktopEvent) => void, cwd = this.cwd): PiRuntime {
    const fork = new PiRuntime(cwd, this.dir, emit, this.openExternal, this.dialogs);
    fork.mod = this.mod;
    fork.factory = this.factory.bind(this);
    fork.broker.adopt(this.broker);
    fork.getPromptCustomization = () => this.getPromptCustomization();
    fork.parkSessionManagers = false;
    return fork;
  }
  setProject(cwd: string | null, dir: string | null) {
    this.dispose();
    this.modelServices = undefined;
    this.cwd = cwd;
    this.dir = dir;
  }
  async pi() {
    return (this.mod ??= await loadPiSdk(this.agentDir()));
  }
  /** The open session, when one is open. */
  get session(): any | undefined {
    return this.runtime?.session;
  }
  /** The loader behind the settings lists: the open session's, or the session-less services'. */
  get resourceLoader(): any | undefined {
    return this.runtime?.session?.resourceLoader ?? this.modelServices?.resourceLoader;
  }
  /** The settings manager backing the model runtime: the open session's, or the session-less services'. */
  get settingsManager(): any | undefined {
    return this.runtime?.session?.settingsManager ?? this.modelServices?.settingsManager;
  }
  agentDir() {
    return pixAgentDir();
  }
  /** This machine's stored API keys, for deployment to a remote host the user opted in. */
  listApiKeys(): Record<string, string> {
    return storedApiKeys(this.agentDir());
  }
  async modelRuntime() {
    if (this.runtime?.session?.modelRuntime) return this.runtime.session.modelRuntime;
    const pi = await this.pi();
    // Project-less model actions (settings, login) still need a real cwd for
    // the agent services; the home directory carries no project state. The
    // services' resource loader also backs the settings page's skills and
    // extensions lists before any session opens, so bundled packages load
    // here too.
    this.modelServices ??= await pi.createAgentSessionServices(this.sessionServicesOptions(pi, this.cwd ?? homedir()));
    return this.modelServices.modelRuntime;
  }
  setModelBroker(broker?: BrokeredOperation) {
    this.broker.forward = broker;
  }
  /**
   * The system prompt the next run would send. An open session answers with
   * its own rendering (live tool set, project context, skills); without one, a
   * throwaway in-memory session is built from fresh project services, so the
   * settings page can show the prompt before any session exists. The in-memory
   * session never touches disk or an extension UI.
   */
  async previewSystemPrompt(): Promise<SystemPromptPreview> {
    const session = this.runtime?.session;
    const preview = async (s: typeof session) => {
      const options = s.extensionRunner.createCommandContext().getSystemPromptOptions();
      return composeSystemPrompt(
        options,
        this.getPromptCustomization(),
        latestPromptOverride(s.sessionManager.getBranch()),
        await readGitWorktreeContext(options.cwd),
        latestWorktreeCreationFailure(s.sessionManager.getBranch(), options.cwd),
      );
    };
    if (session) return preview(session);
    const pi = await this.pi();
    const cwd = this.cwd ?? homedir();
    // Catalog services can predate settings changes. Keep preview resources
    // fresh without reloading a loader another catalog request may be using.
    const services = await pi.createAgentSessionServices(this.sessionServicesOptions(pi, cwd));
    await this.applyModelBroker(services.modelRuntime);
    const created = await pi.createAgentSessionFromServices({
      services,
      sessionManager: pi.SessionManager.inMemory(cwd),
    });
    try {
      return await preview(created.session);
    } finally {
      created.session.dispose();
    }
  }

  async refreshModelCatalog(provider?: string) {
    const signal = AbortSignal.timeout(15_000);
    const modelRuntime = await this.modelRuntime();
    const result: ModelsRefreshResult = await modelRuntime.refresh({
      allowNetwork: true,
      force: true,
      signal,
      ...(provider ? { providers: [provider] } : {}),
    });
    if (result.aborted || signal.aborted) throw new Error("Model catalog refresh timed out. Please try again.");
    if (result.errors.size) {
      const details = Array.from(result.errors, ([id, error]) => `${id}: ${error.message}`).join("; ");
      throw new Error(`Could not refresh model catalogs: ${details}`);
    }
  }

  async refreshLoginCatalog(provider: string) {
    // Strip broker placeholders before OpenRouter looks up the new key's models.
    await this.refreshBrokerAuth();
    if (provider !== "openrouter") return;
    try {
      await this.refreshModelCatalog(provider);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async configureBrokerProviders(providers: string[], models: BrokerModel[] = []) {
    await this.replaceBrokerCatalog(await this.modelRuntime(), new Set(providers), models);
  }

  /**
   * Re-points this runtime at another runtime's broker catalog. Remote hosts
   * hand every catalog change to the project runtime, while an open session
   * holds its own copy — without this it would never see a newly added model.
   */
  async adoptBroker(source: PiRuntime) {
    const { broker } = source,
      modelRuntime = this.runtime?.session?.modelRuntime;
    if (modelRuntime) {
      this.broker.forward = broker.forward;
      await this.replaceBrokerCatalog(modelRuntime, new Set(broker.providers), [...broker.models]);
    } else this.broker.adopt(broker);
  }

  /**
   * Pulls a catalog or credential change another runtime already applied into
   * this one. Every runtime's model catalog is its own in-memory copy, so an
   * open session never sees a model added, updated, or logged in elsewhere
   * until it re-reads it. A session running the updated model adopts the new
   * definition; a streaming one keeps it for its current response only.
   */
  async adoptCatalog(input: AgentControl) {
    const modelRuntime = await this.modelRuntime();
    await modelRuntime.refresh({ allowNetwork: false });
    const s = this.runtime?.session;
    if (
      input.action === "updateCustomModel" &&
      s?.model &&
      !s.isStreaming &&
      s.model.provider === input.provider &&
      s.model.id === input.modelId
    )
      await s.setModel(modelRuntime.getModel(input.provider, input.modelId));
  }

  /** Switches one model runtime over to a catalog, dropping the providers that left it. */
  private async replaceBrokerCatalog(modelRuntime: any, providers: Set<string>, models: BrokerModel[]) {
    await this.broker.replace(modelRuntime, providers, models);
    await this.resolveHeldModel(modelRuntime);
  }

  private async applyModelBroker(modelRuntime: any) {
    await this.broker.apply(modelRuntime);
    await this.resolveHeldModel(modelRuntime);
  }
  /** A session still holding a model resolved from the broker overlay must
   * re-resolve once that provider gains local credentials: the overlay
   * object's placeholder URL is something a direct call would dial. */
  private async resolveHeldModel(modelRuntime: any) {
    const session = this.runtime?.session;
    const held = session?.model;
    if (
      !held ||
      String(held.baseUrl) !== BROKER_PLACEHOLDER_URL ||
      session.isStreaming ||
      !this.broker.servesLocally(String(held.provider))
    )
      return;
    try {
      const resolved = modelRuntime.getModel(held.provider, held.id);
      if (resolved) await session.setModel(resolved);
    } catch {
      /* keep the held model; the broker still serves it */
    }
  }
  /** Re-evaluates which brokered providers this machine serves by itself. */
  async refreshBrokerAuth() {
    if (!this.broker.providers.size) return;
    await this.replaceBrokerCatalog(await this.modelRuntime(), new Set(this.broker.providers), [...this.broker.models]);
  }
  /**
   * Options shared by every createAgentSessionServices call, so session and
   * session-less services behave the same.
   */
  private sessionServicesOptions(pi: any, cwd: string): CreateAgentSessionServicesOptions {
    const options = sessionServicesOptions(pi, cwd, this.agentDir(), this.openExternal);
    // Execution packages belong to canvas agents; Pixie exposes orchestration tools.
    options.resourceLoaderOptions!.additionalExtensionPaths = resolveBuiltinPackages(
      coreDir(),
      options.settingsManager,
    );
    options.resourceLoaderOptions!.extensionFactories!.push(
      pixFileChangesExtension(() => this.runtime?.session.sessionManager.getSessionFile()),
      pixGitBranchExtension,
      pixPromptOverrideExtension(() => this.getPromptCustomization()),
      {
        name: "pix-runtime",
        factory: (extension) => {
          extension.events.on("pix:invalidate-projection", (manager) => {
            if (manager && typeof manager === "object") sessionOwners.get(manager)?.invalidateProjection();
          });
          extension.on("turn_end", (_event, context) =>
            sessionOwners.get(context.sessionManager)?.deliverQueuedMessages("steer"),
          );
          extension.on("agent_before_settle", async (_event, context) => {
            const owner = sessionOwners.get(context.sessionManager);
            await owner?.deliverQueuedMessages("steer");
            await owner?.deliverQueuedMessages("followUp");
            // Follow-up input handlers may await while the user adds or
            // promotes a Steer. Admit it before the SDK chooses its next turn.
            await owner?.deliverQueuedMessages("steer");
          });
        },
      },
    );
    return options;
  }

  /** Runtime-specific inline extensions join the SDK's normal resource lifecycle. */
  configureSessionResources?: (pi: any, options: CreateAgentSessionServicesOptions) => void;

  factory(pi: any) {
    return async ({ cwd, sessionManager, sessionStartEvent }: any) => {
      const options = this.sessionServicesOptions(pi, cwd);
      this.configureSessionResources?.(pi, options);
      const services = await pi.createAgentSessionServices(options);
      await this.applyModelBroker(services.modelRuntime);
      const created = await pi.createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
      });
      return {
        ...created,
        services,
        diagnostics: services.diagnostics ?? [],
      };
    };
  }
  private startExtensions(session: any, cwd: string) {
    let signInMessage: string | undefined;
    const notify = (message: string, level = "info") => {
      if (/https?:\/\//.test(message)) signInMessage = message;
      this.emit({ type: "notice", payload: { message, level, source: "extension" } });
    };
    const unsupported = async () => {
      throw new Error("This command requires a Pi terminal dialog, which PiX does not support yet.");
    };
    // Session-start hooks may build large search indexes. Show the session
    // immediately; controls still wait for these hooks before using it.
    let active = true;
    this.stopStartupDialogs = () => {
      active = false;
    };
    const startup: Promise<void> = session.bindExtensions({
      mode: "rpc",
      uiContext: {
        ...session.extensionRunner.getUIContext(),
        notify,
        select: (title: string, options: string[], opts?: { signal?: AbortSignal; timeout?: number }) =>
          !active || this.closing
            ? Promise.resolve(undefined)
            : (this.dialogs?.request(
                session,
                { kind: "select", title, options, source: cwd, sessionPath: session.sessionFile },
                opts,
              ) ?? unsupported()),
        confirm: async (title: string, message: string, opts?: { signal?: AbortSignal; timeout?: number }) =>
          active &&
          !this.closing &&
          (await (this.dialogs?.request(
            session,
            { kind: "confirm", title, message, options: ["yes"], source: cwd, sessionPath: session.sessionFile },
            opts,
          ) ?? unsupported())) === "yes",
        input: (title: string, placeholder?: string, opts?: { signal?: AbortSignal; timeout?: number }) => {
          if (!active || this.closing) return Promise.resolve(undefined);
          const message = signInMessage;
          signInMessage = undefined;
          return (
            this.dialogs?.request(
              session,
              { kind: "input", title, placeholder, message, source: cwd, sessionPath: session.sessionFile },
              opts,
            ) ?? unsupported()
          );
        },
        editor: unsupported,
        custom: unsupported,
      },
      onError: (error: { extensionPath: string; error: string }) =>
        notify(`${error.extensionPath}: ${error.error}`, "error"),
    });
    this.extensionStartup = startup;
    const settled = (error?: unknown) => {
      setImmediate(() => {
        if (this.runtime?.session !== session || this.closing) return;
        try {
          if (error !== undefined) notify(error instanceof Error ? error.message : String(error), "error");
          this.emit({ type: "sessions", payload: { current: this.snapshot() } });
        } catch (error) {
          debugLog("pi-runtime: startup notification", error);
        }
      });
    };
    void startup.then(
      () => settled(),
      (error) => {
        debugLog("pi-runtime: extension startup", error);
        settled(error);
      },
    );
  }
  bind() {
    this.unsubscribe?.();
    sessionOwners.set(this.runtime.session.sessionManager, this);
    const forwarder = agentEventForwarder((payload) => {
      if (!this.closing) this.emit({ type: "agent", payload });
    });
    const unsubscribe = this.runtime.session.subscribe((payload: unknown) => {
      // SDK emits message_end BEFORE persisting it. A UI listener must never
      // throw into that call stack, or the message would not be saved.
      try {
        if (
          (payload as { type?: string }).type === "agent_start" &&
          this.promptEpoch !== undefined &&
          (this.closing || this.promptEpoch !== this.controlEpoch)
        )
          void this.runtime.session
            .abort()
            .catch((error: unknown) => debugLog("pi-runtime: cancelled prompt startup", error));
        this.recordTiming(payload);
        forwarder.push({ ...(payload as object), ...this.eventScope });
      } catch (e) {
        debugLog("pi-runtime: event push", e);
      }
    });
    this.unsubscribe = () => {
      unsubscribe();
      forwarder.dispose();
    };
    const session = this.runtime.session;
    if (this.extensionSession !== session) {
      this.promptTiming = undefined;
      this.queuedMessages = [];
      this.deliveredInputs.clear();
      this.extensionSession = session;
      this.startExtensions(session, this.cwd!);
    }
  }
  private recordTiming(payload: unknown) {
    if (!this.promptTiming) return;
    const event = payload as {
      type?: string;
      aborted?: boolean;
      errorMessage?: string;
      message?: { role?: string; timestamp?: number };
      result?: { tokensBefore?: number; estimatedTokensAfter?: number };
    };
    const now = new Date().toISOString();
    if (event.type === "message_start" && event.message?.role === "user") {
      if (this.promptUserSeen) {
        this.savePromptFooter(this.promptTiming);
        // Keep the timing object owned by the original prompt control, while
        // starting fresh measurements for the queued user turn.
        this.promptTiming.startedAt =
          typeof event.message.timestamp === "number" ? new Date(event.message.timestamp).toISOString() : now;
        this.promptTiming.agentStartedAt = now;
        this.promptTiming.compactions = [];
      }
      this.promptUserSeen = true;
    }
    if (event.type === "agent_start") this.promptTiming.agentStartedAt ??= now;
    if (event.type === "compaction_start") this.promptTiming.compactions.push({ status: "running", startedAt: now });
    if (event.type !== "compaction_end") return;
    const current = this.promptTiming.compactions.at(-1);
    if (!current || current.status !== "running") return;
    const entry =
      event.result &&
      [...this.runtime.session.sessionManager.getEntries()].reverse().find((entry) => entry.type === "compaction");
    this.promptTiming.compactions[this.promptTiming.compactions.length - 1] = {
      ...current,
      endedAt: now,
      durationMs: Math.max(0, Date.parse(now) - Date.parse(current.startedAt!)),
      status: event.aborted ? "aborted" : event.errorMessage ? "error" : "complete",
      ...(entry ? { entryTimestamp: entry.timestamp } : {}),
      tokensBefore: event.result?.tokensBefore,
      tokensAfter: event.result?.estimatedTokensAfter,
      ...(event.errorMessage ? { error: event.errorMessage } : {}),
    };
  }
  async waitForWrites() {
    await this.runtime?.session.waitForIdle?.();
    await Promise.allSettled([...this.pendingControls]);
    if (this.runtime?.session.isBashRunning) throw new Error("Session bash is still running");
  }
  /** Child and failed runtimes never park; their managers must not be reused. */
  private parkSessionManagers = true;
  /** Memory no longer matches the session file, so closing must not park its manager for reuse. */
  neverPark() {
    this.parkSessionManagers = false;
  }

  /** `manager` reuses entries the caller already parsed and validated, so the file is read once. */
  async openAt(path: string, leafId: string | null, manager?: SessionManager) {
    const pi = await this.pi();
    const session = manager ?? takeParkedSession(path, this.dir) ?? pi.SessionManager.open(path, this.dir, this.cwd);
    if (leafId === null) session.resetLeaf();
    else session.branch(leafId);
    this.runtime = await pi.createAgentSessionRuntime(this.factory(pi), {
      cwd: this.cwd,
      agentDir: this.agentDir(),
      sessionManager: session,
    });
    this.bind();
  }
  /**
   * Every transcript a directory holds for this project's cwd, newest
   * modification first. Which rows are the view's history is not decided here:
   * session-files applies one filter to every listing of a directory.
   */
  async list(dir = this.dir): Promise<SessionSummary[]> {
    const { cwd } = this;
    const pi = await this.pi(),
      // The SDK's cwd filter compares path spellings. Compare real paths here so
      // an alias and its target discover the same history in a shared directory.
      all = dir ? await pi.SessionManager.listAll(dir) : await pi.SessionManager.list(cwd);
    // Registry entries key on the canonical file, so rows have to spell it the
    // same way or a running marker would never match its own session. The
    // listing comes from one directory of plain session files, so
    // canonicalizing that directory once spells every row without a realpath
    // per file.
    const root = all.length ? canonicalPath(dirname(String(all[0].path))) : "";
    // The SDK lists sessions in creation order; the panel's contract is newest
    // modification first, matching the SessionFiles fallback list(). Modified
    // is the mtime side of the session tree (branch sidecars included), so a
    // branch run floats its session here too.
    return all
      .filter((s: { path: string; cwd?: unknown }) => matchesSessionCwd(cwd, s.cwd))
      .map((s: any) => {
        const path = root ? join(root, basename(String(s.path))) : String(s.path);
        return {
          id: s.id,
          path,
          name: s.name,
          cwd: s.cwd || "",
          created: new Date(s.created).toISOString(),
          modified: sessionModifiedAt(path, new Date(s.modified).toISOString()),
          messageCount: s.messageCount,
          firstMessage: s.firstMessage,
        };
      })
      .sort((a: SessionSummary, b: SessionSummary) => b.modified.localeCompare(a.modified));
  }
  /**
   * Aggregated usage across session files, for the settings page's usage
   * panel. Read-only: each file is opened through the SDK's SessionManager
   * (cached by mtime) and reduced in place; an unreadable file is skipped
   * like the session list skips it. Costs the provider did not report are
   * estimated from the cached public price table while the scan runs;
   * subscription-billed providers the user marked cost nothing. Scans default
   * to this runtime's project; the controller passes one entry per local
   * project for the all-projects scope.
   */
  async usageOverview(
    range: UsageRange,
    unbilledProviders: readonly string[] = [],
    scans?: Array<{ project?: UsageProjectRef; dir: string }>,
    filters: UsageFilters = {},
  ): Promise<UsageOverview> {
    const { cwd, dir } = this;
    if (!cwd || !dir) throw new Error("Open a project first");
    const pi = await this.pi();
    return scanSessionUsage(pi, cwd, dir, range, unbilledProviders, scans, filters);
  }
  async open(path: string) {
    if (this.closing) throw new Error("Session is closing");
    const pi = await this.pi();
    // Callers only ever open into a fresh runtime: settled branch workers are
    // closed (their runtime cleared) before any continuation, so every open
    // builds the session manager directly.
    const manager = pi.SessionManager.open(path, this.dir, this.cwd);
    this.runtime = await pi.createAgentSessionRuntime(this.factory(pi), {
      cwd: this.cwd,
      agentDir: this.agentDir(),
      sessionManager: manager,
    });
    this.bind();
    return this.snapshot();
  }
  async create(sessionName?: string) {
    if (this.closing) throw new Error("Session is closing");
    const pi = await this.pi();
    if (this.runtime) {
      await this.extensionStartup;
      await this.runtime.newSession(
        sessionName === undefined
          ? undefined
          : {
              setup: async (manager: SessionManager) => {
                manager.appendSessionInfo(sessionName);
              },
            },
      );
    } else {
      const manager = pi.SessionManager.create(this.cwd, this.dir);
      if (sessionName !== undefined) manager.appendSessionInfo(sessionName);
      this.runtime = await pi.createAgentSessionRuntime(this.factory(pi), {
        cwd: this.cwd,
        agentDir: this.agentDir(),
        sessionManager: manager,
      });
    }
    this.bind();
    return this.snapshot();
  }
  /**
   * Creates a session file without holding any runtime on it, so the
   * registry can hand the file to a runtime of its own choosing.
   */
  async createSessionFile(sessionName?: string): Promise<string> {
    const { cwd, dir } = this;
    const pi = await this.pi();
    const manager = pi.SessionManager.create(cwd, dir);
    const path = manager.getSessionFile();
    if (sessionName !== undefined) manager.appendSessionInfo(sessionName);
    // Pi creates the directory on its first write, but the registry needs the file sooner.
    mkdirSync(dirname(path), { recursive: true });
    durableWrite(
      path,
      encodeSession({ header: { ...manager.getHeader(), pixOwner: "canvas" }, entries: manager.getEntries() }),
    );
    return path;
  }
  private queueSnapshot(): QueuedMessage[] {
    return this.queuedMessages.map(({ images: _images, nodeId: _nodeId, ...message }) => ({ ...message }));
  }
  private notifyQueue() {
    setImmediate(() => {
      if (this.closing || !this.runtime) return;
      try {
        this.emit({ type: "sessions", payload: { current: this.snapshot() } });
      } catch (error) {
        debugLog("pi-runtime: queue notification", error);
      }
    });
  }
  private requireActiveQueue() {
    if (this.promptEpoch !== undefined ? this.promptEpoch !== this.controlEpoch : !this.runtime?.session.isStreaming)
      throw new Error("This task has finished. Send the message again to start a new turn.");
  }
  updateQueuedMessage(id: string, operation: "steer" | "remove" | "edit", text?: string) {
    const message = this.queuedMessages.find((message) => message.id === id);
    if (!message || message.delivering) throw new Error("This message is already being processed");
    if (operation === "remove") {
      this.onQueuedInput?.(message, "cancelled");
      this.queuedMessages = this.queuedMessages.filter((message) => message.id !== id);
    } else if (operation === "edit") {
      if (typeof text !== "string") throw new Error("text must be a string");
      const edited = text.trim();
      if (!edited && !message.images?.length) throw new Error("A queued message must contain text or images");
      if (edited.startsWith("/") && this.runtime.session.extensionRunner.getCommand(edited.slice(1).split(/\s/)[0]))
        throw new Error("Extension commands cannot be queued. Run the command after the task finishes.");
      this.onQueuedInput?.({ ...message, text: edited }, "queued");
      message.text = edited;
      delete message.error;
    } else {
      this.onQueuedInput?.({ ...message, kind: "steer" }, "queued");
      message.kind = "steer";
      delete message.error;
    }
    this.notifyQueue();
  }
  private async deliverQueuedMessages(kind: "steer" | "followUp") {
    const session = this.runtime?.session;
    if (!session || this.closing || (this.promptEpoch !== undefined && this.promptEpoch !== this.controlEpoch)) return;
    const mode = kind === "steer" ? session.steeringMode : session.followUpMode;
    const epoch = this.queueEpoch;
    const pending = this.queuedMessages.filter(
      (message) => message.kind === kind && !message.delivering && !message.error,
    );
    for (const message of mode === "all" ? pending : pending.slice(0, 1)) {
      if (this.closing || epoch !== this.queueEpoch) break;
      if (!this.queuedMessages.includes(message) || message.kind !== kind) continue;
      message.delivering = true;
      const admission = (async () => {
        try {
          this.onQueuedInput?.(message, "prepared");
          await session[kind](message.text, message.images);
          this.deliveredInputs.set(message.id, message);
          this.queuedMessages = this.queuedMessages.filter((item) => item !== message);
        } catch (error) {
          message.error = error instanceof Error ? error.message : String(error);
          message.delivering = false;
        }
      })();
      this.queueAdmissions.add(admission);
      try {
        await admission;
      } finally {
        this.queueAdmissions.delete(admission);
        this.notifyQueue();
      }
    }
  }
  private cancelQueuedInputs() {
    const cancelled = new Map([
      ...this.deliveredInputs,
      ...this.queuedMessages.map((message) => [message.id, message] as const),
    ]);
    this.queuedMessages = [];
    this.deliveredInputs.clear();
    for (const message of cancelled.values()) this.onQueuedInput?.(message, "cancelled");
  }
  state(summary?: Pick<SessionSummary, "name">): RuntimeState {
    const s = this.runtime?.session;
    if (!s)
      return {
        available: true,
        model: null,
        thinkingLevel: "off",
        availableThinkingLevels: ["off"],
        isStreaming: false,
        isCompacting: false,
        isRetrying: false,
        autoCompactionEnabled: true,
        autoRetryEnabled: true,
        steeringMode: "one-at-a-time",
        followUpMode: "one-at-a-time",
        pendingMessageCount: this.queuedMessages.length,
        queuedMessages: this.queueSnapshot(),
      };
    return {
      ...(this.promptTiming ? { timing: structuredClone(this.promptTiming) } : {}),
      available: true,
      model: s.model
        ? {
            provider: String(s.model.provider),
            id: String(s.model.id),
            name: s.model.name,
            contextWindow: s.model.contextWindow,
            reasoning: Boolean(s.model.reasoning),
            ...(s.model.input ? { input: s.model.input } : {}),
            thinkingLevels: s.getAvailableThinkingLevels?.() ?? getSupportedThinkingLevels(s.model),
          }
        : null,
      thinkingLevel: String(s.thinkingLevel ?? "off"),
      availableThinkingLevels: s.getAvailableThinkingLevels?.() ?? ["off"],
      isStreaming: Boolean(s.isStreaming),
      isCompacting: Boolean(s.isCompacting),
      isRetrying: Boolean(s.isRetrying),
      sessionId: s.sessionId,
      sessionFile: s.sessionFile,
      // The SDK getter scans the transcript for the last session_info. A snapshot
      // already has that name; standalone state queries still read the live SDK.
      sessionName: summary ? summary.name : s.sessionName,
      autoCompactionEnabled: Boolean(s.autoCompactionEnabled),
      autoRetryEnabled: Boolean(s.autoRetryEnabled),
      steeringMode: s.steeringMode ?? "one-at-a-time",
      followUpMode: s.followUpMode ?? "one-at-a-time",
      pendingMessageCount:
        Number(s.pendingMessageCount ?? 0) + this.queuedMessages.filter((message) => !message.delivering).length,
      queuedMessages: this.queueSnapshot(),
    };
  }
  /** Opt in to importing an intentional historical edit made through an SDK alias. */
  invalidateProjection() {
    this.projectionCache = undefined;
  }

  private projectionHistory(m: any): SnapshotHistory {
    const readAll = (): RawSessionEntry[] => m.getEntries();
    const list = m.getEntryCount ? undefined : readAll();
    const count = list?.length ?? m.getEntryCount();
    const leaf: string | null = m.getLeafId();
    // SDK setSessionFile replaces the parsed header even when count, ids and leaf
    // are identical. Legacy entry-list adapters use the first record as the token.
    const generation = list ? list[0] : m.getHeader();
    const cache = this.projectionCache;
    if (
      !cache ||
      cache.manager.deref() !== m ||
      cache.generation?.deref() !== generation ||
      count < cache.history.all.length
    ) {
      const history = new SnapshotHistory(list ?? readAll(), leaf);
      this.projectionCache = {
        manager: new WeakRef(m),
        generation: generation ? new WeakRef(generation) : undefined,
        history,
      };
      return history;
    }
    const history = cache.history;
    const admitted = history.all.length;
    if (count === admitted) {
      if (leaf !== history.wire.leafId) history.update([], leaf);
    } else {
      // The new record need not be the selected leaf (append followed by navigation).
      const tip =
        count === admitted + 1 && leaf && !history.has(leaf) ? (list?.at(-1) ?? m.getLeafEntry?.()) : undefined;
      history.update(tip && tip.id === leaf ? [tip] : (list ?? readAll()).slice(admitted), leaf);
    }
    return history;
  }

  snapshot(): SessionSnapshot {
    const s = this.runtime?.session;
    if (!s) throw new Error("No Pi session open");
    const m = s.sessionManager,
      history = this.projectionHistory(m),
      entries = history.all;
    return {
      session: {
        ...summarizeSession(
          s.sessionFile ?? "",
          m.getHeader?.() ?? null,
          entries,
          sessionModifiedAt(s.sessionFile ?? "", String(entries.at(-1)?.timestamp ?? new Date().toISOString())),
          history.summary,
        ),
        id: s.sessionId,
        cwd: m.getCwd(),
      },
      // Snapshots carry a bounded window; older history arrives through
      // session.branchWindow so large sessions stop crossing the wire whole.
      entries: history.entries,
      projection: history.wire,
      runtime: this.state(history.summary),
    };
  }
  /** A turn-complete window of one branch's history, fetched on demand. */
  branchWindow(leafId: string | null, limit: number, byteLimit = SNAPSHOT_WINDOW_BYTES) {
    const s = this.runtime?.session;
    if (!s) throw new Error("No Pi session open");
    return {
      ...this.projectionHistory(s.sessionManager).page(leafId ?? s.sessionManager.getLeafId(), limit, byteLimit),
      session: String(s.sessionFile ?? ""),
    };
  }
  /** Looks up an entry in the full in-memory session, beyond the snapshot window. */
  entryById(id: string): RawSessionEntry | undefined {
    return this.runtime?.session.sessionManager.getEntry?.(id) as RawSessionEntry | undefined;
  }
  /** Live manager values, not admitted projection copies: branch integrity checks and child forks require these. */
  fullEntries(): RawSessionEntry[] {
    return this.runtime ? (this.runtime.session.sessionManager.getEntries() as RawSessionEntry[]) : [];
  }
  /** Graph search over the full in-memory history; the wire window cannot serve it. */
  searchEntries(query: string): string[] {
    const s = this.runtime?.session;
    const snapshot = this.snapshot();
    return searchGraphNodeIds(
      snapshot.projection,
      s ? this.projectionHistory(s.sessionManager).all : snapshot.entries,
      query,
    );
  }
  /** Composer recall over the full in-memory history, not just the window. */
  promptRecall(): string[] {
    return promptRecall(
      this.runtime ? this.projectionHistory(this.runtime.session.sessionManager).all : this.snapshot().entries,
    );
  }
  async validate(path: string) {
    const pi = await this.pi();
    pi.SessionManager.open(path, undefined, this.cwd).getTree();
  }
  async rename(path: string, name: string) {
    const pi = await this.pi();
    pi.SessionManager.open(path, this.dir, this.cwd).appendSessionInfo(name);
  }
  control(input: RuntimeControl): Promise<unknown> {
    if (this.closing) return Promise.reject(new Error("Session is closing"));
    const prompt = input.action === "prompt";
    if (input.action === "prompt") {
      input = { ...input, submittedAt: input.submittedAt ?? new Date().toISOString() };
      if (!this.pendingPrompts) this.promptEpoch = this.controlEpoch;
      this.pendingPrompts++;
    }
    const pending = this.runControl(input);
    this.pendingControls.add(pending);
    return pending.finally(() => {
      this.pendingControls.delete(pending);
      if (prompt && --this.pendingPrompts === 0) this.promptEpoch = undefined;
    });
  }
  private preparePromptDisplay(text: string, hasImages: boolean, requestId?: string, label?: string) {
    const manager = this.runtime.session.sessionManager;
    if (hasImages || requestId || label) {
      manager.appendCustomEntry(PROMPT_DISPLAY_CUSTOM_TYPE, {
        ...(hasImages ? { text } : {}),
        ...(requestId ? { requestId } : {}),
        ...(label ? { label } : {}),
      });
      return;
    }
    const branch = (
      typeof manager.getBranch === "function" ? manager.getBranch() : manager.getEntries()
    ) as RawSessionEntry[];
    const leafId = typeof manager.getLeafId === "function" ? manager.getLeafId() : (branch.at(-1)?.id ?? null);
    if (needsPromptDisplayBoundary(branch, leafId))
      manager.appendCustomEntry(PROMPT_DISPLAY_CUSTOM_TYPE, { boundary: true });
  }
  private savePromptFooter(timing: RunTiming) {
    const s = this.runtime.session;
    s.sessionManager.appendCustomEntry(NODE_FOOTER_CUSTOM_TYPE, {
      timing: structuredClone(timing),
      contextUsage: s.getContextUsage() ?? null,
      model: s.model
        ? {
            provider: String(s.model.provider),
            id: String(s.model.id),
            name: s.model.name,
            contextWindow: s.model.contextWindow,
            reasoning: Boolean(s.model.reasoning),
            ...(s.model.input ? { input: s.model.input } : {}),
          }
        : null,
      thinkingLevel: String(s.thinkingLevel ?? "off"),
    });
  }
  private async runControl(input: RuntimeControl): Promise<unknown> {
    const epoch = this.controlEpoch;
    if (input.action === "abort") ++this.controlEpoch;
    else if (!["abortBash", "abortCompaction", "abortRetry"].includes(input.action)) {
      await this.extensionStartup;
      if (this.closing || (epoch !== this.controlEpoch && !(READ_ACTIONS as readonly string[]).includes(input.action)))
        throw new Error("Session operation cancelled");
    }
    const s = this.runtime?.session;
    if (isCatalogControl(input)) return runCatalogControl(this, input);
    if (isGraphAction(input.action)) throw new Error(`${input.action} needs a graph runtime`);
    if (!this.cwd && input.action !== "systemPromptPreview") throw new Error("Open a project first");
    if (!s && input.action !== "newSession" && input.action !== "systemPromptPreview")
      throw new Error("Open a session first");
    // Broker updates can replace a model while the remote session still holds its old definition.
    if (input.action === "prompt" && s?.model && this.broker.providers.has(s.model.provider) && !s.isStreaming) {
      const latest = s.modelRuntime.getModel(s.model.provider, s.model.id);
      if (latest && !isDeepStrictEqual(latest, s.model)) await s.setModel(latest);
    }
    if (
      (input.action === "prompt" || input.action === "steer" || input.action === "followUp") &&
      input.images?.length
    ) {
      input = { ...input, images: validatePromptImages(input.images) };
      if (!s.model?.input?.includes("image"))
        throw new Error(
          "This model does not support image input. Choose a model that supports images or remove the attachments.",
        );
    }
    // The catalog and graph guards above leave exactly the controls the table holds.
    const result = await this.sessionControl(
      input.action as SessionAction,
      input as ControlInput<SessionAction>,
      s,
      epoch,
    );
    // A control that yields nothing answers with the session it produced.
    return result === undefined ? this.snapshot() : result;
  }
  private sessionControl<A extends SessionAction>(action: A, input: ControlInput<A>, s: any, epoch: number) {
    return this.sessionControls[action](input, s, epoch);
  }
  /** The controls an open session answers itself. One entry per action: a new
   *  action without one fails to compile instead of silently answering with a snapshot. */
  private readonly sessionControls: { [A in SessionAction]: SessionControl<A> } = {
    prompt: (input, s, epoch) => this.runPrompt(input, s, epoch),
    steer: (input, s) => this.queueInput(input, s),
    followUp: (input, s) => this.queueInput(input, s),
    updateQueuedMessage: (input, _s) => {
      if (input.operation !== "remove") this.requireActiveQueue();
      this.updateQueuedMessage(input.id, input.operation, input.operation === "edit" ? input.text : undefined);
    },
    abort: async (_input, s) => {
      this.dialogs?.cancel(s);
      ++this.queueEpoch;
      await Promise.allSettled([...this.queueAdmissions]);
      try {
        this.cancelQueuedInputs();
      } finally {
        s.clearQueue();
        await s.abort();
        s.clearQueue();
      }
    },
    clearQueue: async (_input, s) => {
      ++this.queueEpoch;
      await Promise.allSettled([...this.queueAdmissions]);
      try {
        this.cancelQueuedInputs();
      } finally {
        s.clearQueue();
      }
    },
    getState: () => this.state(),
    setModel: async (input, s) => {
      const m = s.modelRuntime.getModel(input.provider, input.modelId);
      if (!m) throw new Error("Model not found");
      // A switch belongs to this session's transcript, like the TUI's /model;
      // only an explicit "set as default" writes the profile defaults.
      await s.setModel(m, { persist: input.persist });
    },
    cycleModel: async (_input, s) => {
      await s.cycleModel();
    },
    getThinkingLevels: (_input, s) => s.getAvailableThinkingLevels(),
    setThinking: (input, s) => {
      s.setThinkingLevel(input.level);
    },
    cycleThinking: async (_input, s) => {
      await s.cycleThinkingLevel();
    },
    setQueueMode: (input, s) => {
      input.kind === "steering" ? s.setSteeringMode(input.mode) : s.setFollowUpMode(input.mode);
    },
    compact: async (input, s) => {
      await s.compact(input.instructions);
    },
    setAutoCompaction: (input, s) => {
      s.setAutoCompactionEnabled(input.enabled);
    },
    setAutoRetry: (input, s) => {
      s.setAutoRetryEnabled(input.enabled);
    },
    abortRetry: (_input, s) => {
      s.abortRetry();
    },
    abortCompaction: (_input, s) => {
      s.abortCompaction();
    },
    bash: (input, s) =>
      s.executeBash(input.command, undefined, {
        excludeFromContext: input.excludeFromContext,
      }),
    abortBash: (_input, s) => {
      s.abortBash();
    },
    stats: (_input, s) => s.getSessionStats(),
    exportJsonl: (input, s) => ({ path: s.exportToJsonl(input.outputPath) }),
    exportHtml: async (input, s) => ({ path: await s.exportToHtml(input.outputPath) }),
    setName: (input, s) => {
      s.setSessionName(input.name);
    },
    commands: (_input, s) => collectAgentCommands(s),
    getTools: (_input, s) => ({ active: s.getActiveToolNames(), all: s.getAllTools() }),
    setTools: (input, s) => {
      s.setActiveToolsByName(input.names);
    },
    setPromptCustomization: (input, _s) => {
      // Pure runtime memory: the desktop owns the persisted copy in app
      // settings and re-syncs after every save, so nothing lands on disk here.
      this.promptCustomization = input.customization;
    },
    systemPromptPreview: () => this.previewSystemPrompt(),
    setLabel: (input, s) => {
      s.sessionManager.appendLabelChange(input.entryId, input.label);
    },
    setPromptOverride: (input, s) => {
      // The persona text arrives with the action (settings live on the
      // desktop), and the record snapshots it, so history stays faithful
      // after the definition changes or disappears.
      if ("off" in input) {
        s.sessionManager.appendCustomEntry(PROMPT_OVERRIDE_CUSTOM_TYPE, { off: true });
        return;
      }
      if (!input.text.trim()) throw new Error("Persona text is empty");
      s.sessionManager.appendCustomEntry(PROMPT_OVERRIDE_CUSTOM_TYPE, {
        mode: input.mode,
        name: input.name,
        text: input.text,
      });
    },
    navigateTree: (input, s) => s.navigateTree(input.entryId, { summarize: false }),
    newSession: (input) => this.create(input.sessionName),
    fork: async (input, _s) => {
      await this.runtime.fork(input.entryId, { position: "before" });
      this.bind();
    },
    clone: async (_input, s) => {
      const leaf = s.sessionManager.getLeafId();
      if (!leaf) throw new Error("Empty session");
      await this.runtime.fork(leaf, { position: "at" });
      this.bind();
    },
    reload: (_input, s) => s.reload(),
  };
  private async runPrompt(input: ControlInput<"prompt">, s: any, epoch: number) {
    // Broker model selection can await auth or extension hooks after the startup check.
    if (this.closing || epoch !== this.controlEpoch) throw new Error("Session operation cancelled");
    // prompt() also resolves without a turn for handled extension
    // commands and throws before appending anything (busy, no model, no
    // auth) — the footer may only be recorded when this call created one.
    const before = s.sessionManager.getEntries().length;
    const timing: RunTiming = { startedAt: input.submittedAt ?? new Date().toISOString(), compactions: [] };
    if (!s.isStreaming && !s.isCompacting) {
      this.promptTiming = timing;
      this.promptUserSeen = false;
    }
    let completed = false;
    try {
      await s.prompt(input.text, {
        source: "interactive",
        ...(input.images?.length ? { images: input.images } : {}),
        preflightResult: (result: "handled" | "queued" | "started") => {
          const { requestId, label } = input as typeof input & { requestId?: string; label?: string };
          if (result === "started")
            this.preparePromptDisplay(input.text, Boolean(input.images?.length), requestId, label);
        },
      });
      // Inputs can arrive while another extension awaits its final settle
      // hook, after our delivery hook already ran. Keep those continuations
      // inside this control's lifetime, including handled or failed inputs.
      while (!this.closing && epoch === this.controlEpoch) {
        const ready = this.queuedMessages.filter((message) => !message.error && !message.delivering);
        const message = ready.find((message) => message.kind === "steer") ?? ready[0];
        if (!message) break;
        this.onQueuedInput?.(message, "prepared");
        message.delivering = true;
        const queueEpoch = this.queueEpoch;
        try {
          await s.prompt(message.text, {
            images: message.images,
            source: "interactive",
            preflightResult: (result: "handled" | "queued" | "started") => {
              if (result === "started")
                this.preparePromptDisplay(message.text, Boolean(message.images?.length), message.id);
              if (epoch === this.controlEpoch) this.deliveredInputs.set(message.id, message);
              this.queuedMessages = this.queuedMessages.filter((item) => item !== message);
              this.notifyQueue();
            },
          });
        } catch (error) {
          if (!this.closing && epoch === this.controlEpoch && queueEpoch === this.queueEpoch) {
            // Preflight can remove the input before Agent.prompt rejects.
            // Keep that failure recoverable unless the user cancelled it.
            this.deliveredInputs.delete(message.id);
            if (!this.queuedMessages.includes(message)) this.queuedMessages.unshift(message);
          }
          message.delivering = false;
          message.error = error instanceof Error ? error.message : String(error);
          this.notifyQueue();
        }
      }
      completed = true;
    } finally {
      if (this.promptEpoch === epoch) this.promptEpoch = undefined;
      // The SDK retains footer data by reference; stop recording before saving it.
      if (this.promptTiming === timing) this.promptTiming = undefined;
      const createdTurn = s.sessionManager
        .getEntries()
        .slice(before)
        .some(
          (e: RawSessionEntry) => e.type === "message" && (e.message as { role?: string } | undefined)?.role === "user",
        );
      if (createdTurn) this.savePromptFooter(timing);
      if (completed && !this.closing) {
        for (const message of this.deliveredInputs.values()) this.onQueuedInput?.(message, "settled");
        this.deliveredInputs.clear();
      }
      for (const message of this.queuedMessages) {
        message.delivering = false;
        message.error ??= "The task ended before this message could be processed. Remove it and send again.";
      }
      if (!this.closing && this.onQueuedInput) {
        const unfinished = new Map([
          ...(!completed ? this.deliveredInputs : []),
          ...this.queuedMessages.map((message) => [message.id, message] as const),
        ]);
        for (const message of unfinished.values()) this.onQueuedInput(message, "interrupted");
        this.queuedMessages = [];
        this.deliveredInputs.clear();
        if (!completed) s.clearQueue();
      }
    }
  }
  private queueInput(input: ControlInput<"steer" | "followUp">, s: any) {
    this.requireActiveQueue();
    if (input.text.startsWith("/") && s.extensionRunner.getCommand(input.text.slice(1).split(/\s/)[0]))
      throw new Error("Extension commands cannot be queued. Run the command after the task finishes.");
    {
      const message: QueuedInput = {
        id: randomUUID(),
        kind: input.action,
        text: input.text,
        imageCount: input.images?.length ?? 0,
        images: input.images,
      };
      this.onQueuedInput?.(message, "queued");
      this.queuedMessages.push(message);
    }
    this.notifyQueue();
  }
  close(): Promise<void> {
    return (this.closeTask ??= this.closeRuntime().finally(() => {
      this.closeTask = undefined;
    }));
  }
  private async closeRuntime() {
    const runtime = this.runtime;
    this.dialogs?.cancel(this);
    if (!runtime) return;
    this.dialogs?.cancel(runtime.session);
    this.closing = true;
    ++this.queueEpoch;
    this.stopStartupDialogs?.();
    ++this.controlEpoch;
    try {
      if (runtime.session.isStreaming) this.queuedMessages = [];
      await Promise.allSettled([...this.queueAdmissions]);
      runtime.session.clearQueue();
      runtime.session.abortBash();
      // Keep internal timing subscribed until abort and footer persistence finish.
      await runtime.session.abort();
      // A prompt can still be in preflight, or writing its footer after abort.
      // Drain controller calls before unlinking the session file.
      await Promise.allSettled([this.extensionStartup, ...this.pendingControls]);
      await runtime.dispose();
      if (this.runtime === runtime) {
        this.invalidateProjection();
        this.runtime = undefined;
        if (this.parkSessionManagers) parkSessionManager(runtime.session.sessionManager);
      }
    } finally {
      this.unsubscribe?.();
      this.extensionSession = undefined;
      this.extensionStartup = Promise.resolve();
      this.closing = false;
    }
  }
  dispose() {
    this.stopStartupDialogs?.();
    this.dialogs?.cancel(this);
    if (this.runtime) this.dialogs?.cancel(this.runtime.session);
    this.unsubscribe?.();
    const runtime = this.runtime;
    ++this.controlEpoch;
    void this.extensionStartup
      .then(
        () => runtime?.session?.dispose?.(),
        () => runtime?.session?.dispose?.(),
      )
      .catch((error) => debugLog("pi-runtime: dispose", error));
    this.extensionStartup = Promise.resolve();
    this.extensionSession = undefined;
    this.invalidateProjection();
    this.runtime = undefined;
  }
}
