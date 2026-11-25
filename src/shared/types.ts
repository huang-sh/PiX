import type { AnyModel, Api, ImageContent, Model } from "@earendil-works/pi-ai";
import type { ShortcutOverrides } from "./shortcuts.js";
import type { FileChange } from "./file-changes.js";
import type { ThemePreference } from "./theme.js";
import type { NodeCardField } from "./node-card.js";
import type { UsageAmount } from "./usage.js";
import type { BalanceQuery } from "./provider-balances.js";
import type { CompactionRecord, RunTiming } from "./run-timing.js";
import type { DesktopInvoke } from "./desktop-routes.js";

export type PromptImage = ImageContent;
export interface ImageReference {
  session: string;
  entryId: string;
  index: number;
  epoch?: string;
  digest?: string;
}
export type SessionImage = PromptImage | { type: "image"; mimeType: string; reference: ImageReference };

export const CUSTOM_MODEL_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
export interface CustomModelInput {
  provider: string;
  modelId: string;
  name?: string;
  baseUrl: string;
  api: typeof CUSTOM_MODEL_APIS[number];
  apiKey?: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  imageInput: boolean;
}
export type CustomProviderInput = Pick<CustomModelInput, "provider" | "baseUrl" | "api" | "apiKey">;
export type CustomModelsInput = Omit<CustomModelInput, "modelId" | "name"> & {
  models: Array<{ modelId: string; name?: string }>;
};
export interface DiscoveredModel {
  id: string;
  name?: string;
  exists?: boolean;
}
type BrokerFields = "provider" | "id" | "name" | "api" | "input" | "cost";
export type BrokerModel =
  | (Pick<Model<Api>, BrokerFields | "reasoning" | "thinkingLevelMap" | "contextWindow" | "maxTokens"> & { type?: "chat" })
  | Pick<Extract<AnyModel, { type: "image" }>, BrokerFields | "type" | "output">
  | Pick<Extract<AnyModel, { type: "classifier" }>, BrokerFields | "type" | "contextWindow">;

/** Panels whose collapse flag persists; the layout validation and the
 *  PanelId union both derive from this list. */
export const PANEL_IDS = ["navigator", "chat", "content"] as const;
export type PanelId = (typeof PANEL_IDS)[number];
/** Utility tabs that persist as layout.utility.activeTab; the layout
 *  validation and the UtilityTab union both derive from this list. */
export const UTILITY_TABS = ["terminal", "output", "git", "events"] as const;
export type UtilityTab = (typeof UTILITY_TABS)[number];
export interface ProjectInfo {
  name: string;
  path: string;
  sessionDir?: string;
  remote?:
    | { kind: "wsl"; distro: string }
    | { kind: "ssh"; host: string };
}
export interface ProjectHistory {
  id: string;
  project: ProjectInfo;
  sessions: SessionSummary[];
  lastOpened: string;
}
export interface ProjectGroup extends ProjectHistory {
  connected: boolean;
  /** True when the user archived this project out of the navigator. */
  archived?: boolean;
}
export function projectId(project: ProjectInfo) {
  const remote = project.remote;
  return remote
    ? `${remote.kind}:${remote.kind === "ssh" ? remote.host : remote.distro}:${project.path}`
    : `local:${project.path}`;
}
export interface WslDistribution {
  name: string;
  home: string;
}
export interface SessionSummary {
  id: string;
  path: string;
  name?: string;
  cwd: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  /** A run is in flight in this session's live runtime. */
  running?: boolean;
  /** This conversation is the live Pixie session (Pixie listings only). */
  active?: boolean;
  pinned?: boolean;
  archived?: boolean;
}
export interface RawSessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  [key: string]: unknown;
}
export const NODE_FOOTER_CUSTOM_TYPE = "pix.node-footer";
export const PROMPT_DISPLAY_CUSTOM_TYPE = "pix.prompt-display";
export const GIT_BRANCH_CUSTOM_TYPE = "pix.git-branch";
export const PROMPT_OVERRIDE_CUSTOM_TYPE = "pix.prompt-override";
export type PromptOverrideMode = "append" | "replace" | "strict";
/** Data of a `pix.prompt-override` entry: the persona snapshot in force from
 * the entry onward on that branch. `off` restores the desktop's defaults. */
export interface PromptOverrideRecord {
  mode: PromptOverrideMode;
  /** Persona display name; absent on `off` records. */
  name?: string;
  /** Persona contents captured when applied, preserving history after edits. */
  text?: string;
  off?: true;
}
/** The override a node ran under, resolved by ancestry (absent = defaults). */
export interface NodePromptOverride {
  mode: PromptOverrideMode;
  name: string;
}
/** A named system prompt (persona) managed on the settings page. The text is
 * snapshotted into the session record when applied, so history stays accurate
 * and remote hosts need no persona definitions of their own. */
export interface PersonaDefinition {
  name: string;
  text: string;
}
/** Desktop-level overrides for pi's stock prompt sections. Absent or empty
 * sections keep their dynamically generated content; remote hosts receive the
 * text through a runtime sync, so they need no settings of their own. */
export interface PromptCustomization {
  preamble?: string;
  /** Desktop picker provenance: null means explicitly custom; absent is legacy. */
  preamblePersona?: string | null;
  rules?: string;
  docs?: string;
}
export type PromptOverrideInput = { off: true } | { mode: PromptOverrideMode; name: string; text: string };
export interface SystemPromptPreview {
  text: string;
  preamble: string;
  sections: Array<{ name: string; content: string }>;
}
export interface ContextUsageSnapshot {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}
export interface NodeFooterState {
  contextUsage?: ContextUsageSnapshot;
  model: RuntimeModel | null;
  thinkingLevel: string;
}
export interface GraphNode {
  /** User bookmark stored as a native Pi label on this turn's user entry. */
  label?: string;
  /** Git branch at turn start, recorded as the pix.git-branch entry the user message hangs off. */
  gitBranch?: string;
  /** Full HEAD commit SHA at turn start; absent for unborn branches and legacy records. */
  gitCommit?: string;
  /** System-prompt override this turn ran under, resolved by ancestry. */
  promptOverride?: NodePromptOverride;
  fileChanges?: FileChange[];
  id: string;
  userEntryId: string;
  parentId: string | null;
  title: string;
  preview: string;
  timestamp: string;
  rawEntryIds: string[];
  leafEntryId: string;
  toolCallCount: number;
  hasError: boolean;
  depth: number;
  imageCount?: number;
  footer?: NodeFooterState;
  metrics?: Partial<RunTiming> & {
    usage?: UsageAmount;
    /** Saved SDK costs by provider; null means that some costs are missing. */
    costs?: Record<string, number | null>;
    /** Submission to completion, including preparation and compaction. */
    durationMs?: number;
    compactionDurationMs?: number;
    agentDurationMs?: number;
  };
  branchId?: string;
  running?: boolean;
  forkable?: boolean;
  /** False when this node cannot continue its branch in place — composing
   * there always forks. Plain sessions leave it unset: they continue anywhere. */
  continuable?: boolean;
}
export type GraphFilter = "all" | "labeled" | "running" | "errors";
export interface GraphEdge {
  id: string;
  source: string;
  target: string;
}
export interface DelegationDestination {
  taskId: string;
  projectId: string;
  sessionPath: string;
  nodeId?: string;
  purpose: string;
}
export interface PixieTaskRow {
  id: string;
  state: "submitting" | "running" | "settled" | "interrupted" | "uncertain" | "cancelled";
  revision: number;
  parentTaskId?: string;
  nodeId?: string;
  error?: string;
  notification?: "pending" | "delivering" | "delivered";
  purpose: string;
  createdAt: string;
  updatedAt: string;
  destination?: DelegationDestination;
}
export interface BranchMessage {
  delegation?: DelegationDestination;
  compaction?: CompactionRecord;
  entryId: string;
  turnId: string;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  images?: SessionImage[];
  thinking?: string;
  timestamp: string;
  toolName?: string;
  toolInput?: string;
  durationMs?: number;
  nestedCalls?: Array<{ id: string; name: string; input: string; status: string; error?: string; durationMs?: number }>;
  nestedCallsComplete?: boolean;
  isError?: boolean;
  errorMessage?: string;
  contextStatus?: "excluded" | "modified";
}
export interface AgentActivityItem {
  id: string;
  kind: "assistant" | "tool";
  text: string;
  thinking?: string;
  title?: string;
  input?: string;
  parentToolCallId?: string;
  images?: SessionImage[];
  timestamp?: string;
  durationMs?: number;
  status: "running" | "complete" | "error";
  pass: number;
  errorMessage?: string;
}
export interface AgentActivity {
  /** The view joined mid-run; persisted history still contains its earlier output. */
  partial?: boolean;
  /** This pass has already consumed its opening user message (Pi echoes the
   * prompt right after agent_start); a later user message in the same pass
   * is a steered turn. */
  promptEchoed?: boolean;
  startedAt: string;
  pass: number;
  active: boolean;
  currentAssistantId?: string;
  items: AgentActivityItem[];
}
export interface SessionProjection {
  nodes: GraphNode[];
  edges: GraphEdge[];
  activeBranchNodeIds: string[];
  activeBranchEntryIds: string[];
  messages: BranchMessage[];
  /** True when older turns than the snapshot window exist; they load on demand. */
  messagesHasEarlier?: boolean;
  leafId: string | null;
  activeNodeId: string | null;
  /** Override in force at the active leaf, null once an `off` record is set, undefined before any record. */
  activePromptOverride?: NodePromptOverride | null;
}
export interface RuntimeModel {
  type?: "chat" | "image" | "classifier";
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevels?: string[];
  input?: ("text" | "image")[];
}

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export interface RuntimeProvider {
  id: string;
  name: string;
  modelTypes?: Array<NonNullable<RuntimeModel["type"]>>;
  authTypes: Array<"api_key" | "oauth">;
  status?: { type: "api_key" | "oauth"; source?: string };
}
export interface QueuedMessage {
  id: string;
  kind: "steer" | "followUp";
  text: string;
  imageCount: number;
  delivering?: boolean;
  error?: string;
}
export interface RuntimeState {
  timing?: RunTiming;
  available: boolean;
  model: RuntimeModel | null;
  thinkingLevel: string;
  availableThinkingLevels: string[];
  isStreaming: boolean;
  isCompacting: boolean;
  isRetrying: boolean;
  sessionId?: string;
  sessionFile?: string;
  sessionName?: string;
  autoCompactionEnabled: boolean;
  autoRetryEnabled: boolean;
  steeringMode: "all" | "one-at-a-time";
  followUpMode: "all" | "one-at-a-time";
  pendingMessageCount: number;
  queuedMessages?: QueuedMessage[];
}
/** Identity is optional for compatibility with older remote hosts. */
export interface SessionHistoryWindow {
  entries: RawSessionEntry[];
  hasEarlier: boolean;
  session?: string;
  epoch?: string;
}

export interface SessionSnapshot {
  toolWarning?: string;
  session: SessionSummary;
  entries: RawSessionEntry[];
  /** Set only by a full-history source; a wire window cannot certify completeness. */
  entriesComplete?: true;
  projection: SessionProjection;
  runtime: RuntimeState;
  graph?: {
    id: string;
    revision: number;
    epoch?: string;
    /** Persisted branches, including transcripts not hydrated yet. */
    branchCount?: number;
    runs: Array<{
      branchId: string;
      runId: string;
      requestId?: string;
      nodeId: string | null;
      /** The original request's turn, independent of the moving branch tip. */
      requestNodeId?: string | null;
      requestLeafId?: string;
      pending?: {
        text: string; parentNodeId: string | null; images?: PromptImage[];
        timestamp?: string; model?: RuntimeModel | null; thinkingLevel?: string;
      };
      status: "running" | "idle" | "interrupted";
      error?: string;
      runtime?: RuntimeState;
    }>;
    storageError?: string;
    recoveredInputs?: Array<{ requestId: string; text: string; nodeId?: string | null; images?: PromptImage[] }>;
  };
}
export interface FileNode {
  name: string;
  path: string;
  kind: "file" | "directory";
  children?: FileNode[];
  size?: number;
  modified?: string;
}
export interface DirectoryListing {
  path: string;
  entries: FileNode[];
}
export interface FileDocument {
  path: string;
  name: string;
  content: string;
  dataUrl?: string;
  language: string;
  readonly: boolean;
  truncated: boolean;
}
export interface GitFileChange {
  path: string;
  status: string;
  staged: boolean;
}
export interface GitStatus {
  available: boolean;
  branch?: string;
  ahead: number;
  behind: number;
  changes: GitFileChange[];
  clean: boolean;
  error?: string;
}
export interface ShellResult {
  id: string;
  command: string;
  output: string;
  exitCode: number | null;
  cancelled: boolean;
  truncated: boolean;
}
export interface TerminalSession {
  id: string;
  cancelled?: boolean;
}
export interface TerminalEvent {
  id: string;
  data?: string;
  exitCode?: number;
}
export interface PiSettings {
  /** Conversation summaries; global execution-host scope. */
  conversationArchive?: { enabled?: boolean; model?: string };
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  modelThinkingLevels?: Record<string, string>;
  theme?: string;
  defaultProjectTrust?: "ask" | "always" | "never";
  treeFilterMode?:
    | "default"
    | "no-tools"
    | "user-only"
    | "labeled-only"
    | "all";
  doubleEscapeAction?: "tree" | "fork" | "none";
  steeringMode?: "all" | "one-at-a-time";
  followUpMode?: "all" | "one-at-a-time";
  transport?: "sse" | "websocket" | "websocket-cached" | "auto";
  httpIdleTimeoutMs?: number;
  websocketConnectTimeoutMs?: number;
  httpProxy?: string;
  shellPath?: string;
  shellCommandPrefix?: string;
  externalEditor?: string;
  npmCommand?: string[];
  sessionDir?: string;
  enabledModels?: string[];
  defaultTools?: string[];
  /** The chosen output style; names a skill whose frontmatter opts in. */
  outputStyle?: string;
  compaction?: {
    enabled?: boolean;
    reserveTokens?: number;
    keepRecentTokens?: number;
  };
  branchSummary?: { reserveTokens?: number; skipPrompt?: boolean };
  retry?: {
    enabled?: boolean;
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    providerRetryTimeoutMs?: number;
    providerMaxRetries?: number;
  };
  images?: { autoResize?: boolean; blockImages?: boolean };
  markdown?: { mermaid?: string; codeBlockIndent?: string };
  terminal?: {
    showImages?: boolean;
    imageWidthCells?: number;
    clearOnShrink?: boolean;
    showTerminalProgress?: boolean;
    hyperlinks?: boolean | "auto";
    images?: "kitty" | "iterm2" | "auto" | false;
    trueColor?: boolean | "auto";
  };
  hideThinkingBlock?: boolean;
  showCacheMissNotices?: boolean;
  quietStartup?: boolean;
  collapseChangelog?: boolean;
  enableInstallTelemetry?: boolean;
  enableSkillCommands?: boolean;
  showHardwareCursor?: boolean;
  editorPaddingX?: number;
  outputPad?: number;
  autocompleteMaxVisible?: number;
  tuiMode?: "regular" | "fullscreen";
  fullscreenExitOutput?: "transcript" | "resume-hint";
  fullscreenScrollbar?: "auto" | "always" | "hidden";
  fullscreenCopyOnSelect?: boolean;
  warnings?: { anthropicExtraUsage?: boolean };
  [key: string]: unknown;
}
/** Pixie's system prompt customization; every part is optional and falls back to the built-in prompt. */
export interface PixiePromptCustomization {
  /** Replaces the built-in identity line. */
  identity?: string;
  /** Replaces the built-in coordination rules section. */
  rules?: string;
  /** Replaces the built-in delegation documentation section. */
  docs?: string;
  /** When set, used verbatim as the entire system prompt — nothing else is added. */
  full?: string;
}
/** Pixie (the app-level assistant) preferences, stored in app settings. */
export interface PixieSettings {
  /** False hides the floating Pixie sprite from the window. */
  sprite?: boolean;
  /** False boots a fresh conversation each launch instead of restoring the latest. */
  restoreLastConversation?: boolean;
  /** "provider/modelId" applied to new conversations; unset follows the Pi profile default. */
  defaultModel?: string;
  /** Fully customizable prompt, like the agent prompt customization. */
  prompt?: PixiePromptCustomization;
}
export interface AppSettings {
  keyboardShortcuts?: ShortcutOverrides;
  language: "system" | "zh-CN" | "en";
  theme: ThemePreference;
  density: "comfortable" | "compact";
  lastProject?: string;
  recentProjects?: ProjectHistory[];
  confirmDestructiveActions: boolean;
  browserHome: string;
  openLastSessionOnStartup: boolean;
  enterToSend: boolean;
  openLinksInApp: boolean;
  closeToTray: boolean;
  preventSleepDuringTasks: boolean;
  keepScreenOnDuringTasks: boolean;
  canvasDotGrid: boolean;
  canvasDotGridSpacing: number;
  canvasDotGridDotSize: number;
  /** Optional footer fields in priority order; model and thinking always appear. */
  nodeCardFields?: NodeCardField[];
  /** Show a short commit SHA beside the branch in node footers; defaults to false. */
  nodeCardShowCommit?: boolean;
  /**
   * Deploys this desktop's model API keys and custom models to remote hosts,
   * so remote work runs without the desktop. Off by default; the host only
   * accepts them when started with this authorization.
   */
  deployModelCredentialsToRemote: boolean;
  /** Experimental features are opt-in, default off, and may change or disappear. */
  experimentalHistory: boolean;
  pixie?: PixieSettings;
  /** Latest release the user chose to stop being notified about. */
  updateSkippedVersion?: string;
  usage?: {
    /** Flat subscriptions whose per-token costs should not count as billed. */
    unbilledProviders?: string[];
    balanceQueries?: Record<string, BalanceQuery>;
  };
  /** Named system prompts offered in the composer's persona picker. */
  personas?: PersonaDefinition[];
  /** Overrides for pi's stock prompt sections; empty sections stay dynamic. */
  promptCustomization?: PromptCustomization;
}
export interface SettingsBundle {
  app: AppSettings;
  piGlobal: PiSettings;
  piProject: PiSettings;
  effective: PiSettings;
  paths: { app: string; global: string; project: string | null };
}
export interface LayoutState {
  version?: number;
  branchOrders?: Record<string, Array<[string, number]>>;
  /** Keep the projects and sessions navigator open instead of auto-hiding it. */
  navigatorPinned?: boolean;
  /** Keep the activity bar visible; false reveals it at the left edge. */
  activityBarPinned?: boolean;
  widths: { navigator: number; chat: number; content: number; settings: number; pixie?: number };
  /** The width chat pins widened the slot from/to, so a pinless boot restores it. */
  chatPinWidth?: { from: number; to: number };
  /** The floating Pixie sprite's pinned window position; unset = default corner. */
  pixieSprite?: { left: number; top: number };
  /** Legacy floating chat size, retained for saved-layout compatibility. */
  pixieSize?: { width: number; height: number } | null;
  collapsed: Record<PanelId, boolean>;
  minimap: boolean;
  utility: {
    open: boolean;
    collapsed: boolean;
    height: number;
    activeTab: UtilityTab;
  };
}
export interface RuntimeCommand {
  name: string;
  description?: string;
  source: "builtin" | "extension" | "prompt" | "skill" | "app";
  argumentHint?: string;
}
export interface RuntimeSkill {
  name: string;
  description: string;
  path: string;
  source: string;
  scope: "user" | "project" | "temporary" | "builtin";
  disableModelInvocation: boolean;
  /** True when the skill's frontmatter opts in as an output style. */
  outputStyle: boolean;
  /** True when the file sits in a skills folder PiX may rewrite. */
  editable: boolean;
  /** Path of the bundled skill this one shadows by name, when it does. */
  shadowsBuiltin?: string;
}
export interface RuntimeSkillDocument {
  path: string;
  name: string;
  description: string;
  body: string;
  disableModelInvocation: boolean;
}
export interface RuntimeExtension {
  path: string;
  resolvedPath: string;
  source: string;
  scope: "user" | "project" | "temporary";
  /** Distribution hint for the UI; source and scope retain pi's metadata. */
  bundled?: boolean;
  tools: Array<{ name: string; label?: string; description?: string }>;
  commands: Array<{ name: string; description?: string }>;
}
export type AgentControl =
  | { action: "archiveConversation" | "abortConversationArchive"; graphId: string }
  | { action: "deleteNode"; nodeId: string; graphId: string }
  | { action: "exportBranchSession"; nodeId: string; graphId: string; direction?: "ancestors" | "descendants" }
  | { action: "promptAt"; requestId: string; nodeId: string | null; forceFork?: boolean; requireEmptySession?: boolean; text: string; images?: PromptImage[]; provider?: string; modelId?: string; thinkingLevel?: string; promptOverride?: PromptOverrideInput }
  | { action: "branchAbort"; branchId: string; runId: string }
  | { action: "prompt"; text: string; images?: PromptImage[]; submittedAt?: string }
  | { action: "steer" | "followUp"; text: string; images?: PromptImage[]; graphId?: string; branchId?: string; runId?: string }
  | { action: "clearQueue"; graphId?: string; branchId?: string; runId?: string }
  | ({ action: "updateQueuedMessage"; id: string; graphId?: string; branchId?: string; runId?: string } & (
      { operation: "steer" | "remove" } | { operation: "edit"; text: string }
    ))
  | {
      action:
        | "abort"
        | "getState"
        | "refreshModels"
        | "cycleModel"
        | "getThinkingLevels"
        | "cycleThinking"
        | "abortRetry"
        | "abortBash"
        | "abortCompaction"
        | "stats"
        | "commands"
        | "getTools"
        | "getProviders"
        | "getCustomModels"
        | "exportJsonl"
        | "newSession"
        | "clone"
        | "reload";
    }
  | { action: "getSkills"; reload?: boolean }
  | { action: "getSkill"; path: string }
  | {
      action: "createSkill";
      scope: "user" | "project";
      name: string;
      description: string;
      body: string;
      disableModelInvocation: boolean;
    }
  | {
      action: "importSkill";
      scope: "user" | "project";
      /** Fallback name when the document has no frontmatter name. */
      name: string;
      content: string;
    }
  | {
      action: "updateSkill";
      path: string;
      name: string;
      description: string;
      body: string;
      disableModelInvocation: boolean;
    }
  | { action: "deleteSkill"; path: string }
  | { action: "setSkillManualOnly"; path: string; manualOnly: boolean }
  | { action: "getModels"; broker?: boolean; allTypes?: boolean }
  | { action: "getExtensions"; reload?: boolean }
  | { action: "installExtension" | "removeExtension"; source: string }
  | { action: "setModel"; provider: string; modelId: string; persist?: boolean }
  | { action: "setThinking"; level: string }
  | {
      action: "setQueueMode";
      kind: "steering" | "followUp";
      mode: "all" | "one-at-a-time";
    }
  | { action: "compact"; instructions?: string }
  | { action: "setAutoCompaction" | "setAutoRetry"; enabled: boolean }
  | { action: "bash"; command: string; excludeFromContext?: boolean }
  | { action: "exportHtml"; outputPath?: string }
  | { action: "setName"; name: string }
  | { action: "setTools"; names: string[] }
  | { action: "setBrokerProviders"; providers: string[]; models?: BrokerModel[] }
  | ({ action: "addCustomModel" | "updateCustomModel" } & CustomModelInput)
  | ({ action: "addCustomModels" } & CustomModelsInput)
  | ({ action: "discoverModels" } & CustomProviderInput)
  | { action: "loginApiKey"; provider: string; apiKey: string }
  | { action: "loginOAuth"; provider: string; method: "browser" | "device-code" }
  | { action: "logout"; provider: string }
  | { action: "setLabel"; entryId: string; label?: string }
  | ({ action: "setPromptOverride" } & PromptOverrideInput)
  | { action: "setPromptCustomization"; customization: PromptCustomization }
  | { action: "systemPromptPreview" }
  | { action: "navigateTree" | "fork"; entryId: string };
export type DesktopRoute = keyof typeof import("./contracts.js").desktopRoutes;
interface DesktopEventPayloads {
  agent: Record<string, unknown> & { type?: string; graphId?: string; branchId?: string };
  pixie:
    | { type: "agent"; payload: unknown }
    | { type: "snapshot"; payload: SessionSnapshot }
    | { type: "notice"; payload: { level: string; message: string } }
    | { type: "delegation"; payload: { conversationId: string; destination: DelegationDestination } }
    | { type: "tasksChanged"; payload: { conversationId: string } };
  "canvas.request": { id: string; command: import("./pixie-tools.js").CanvasCommand };
  shell: { id: string; chunk: string };
  terminal: TerminalEvent;
  sessions: import("./session-updates.js").SessionUpdate & { sessions?: SessionSummary[]; projects?: ProjectGroup[]; deletedPath?: string };
  notice: { level?: string; message: string; source?: string };
  "host.connection": { connected: boolean; reconnecting?: boolean };
  "host.shutdown": Record<string, never>;
  "remote.progress": { stage: RemoteConnectStage };
  "remote.connection": { projectId: string; connected: boolean; reconnecting?: boolean; message?: string };
  "update.available": { version: string; url: string };
  "ui.request": ExtensionDialog;
  "ui.dismiss": { id: string; projectId?: string };
}
export type DesktopEvent = {
  [K in keyof DesktopEventPayloads]: { type: K; payload: DesktopEventPayloads[K] }
}[keyof DesktopEventPayloads];
export interface ExtensionDialog {
  /** Execution file, used to route terminal input to the correct run. */
  sessionPath?: string;
  id: string;
  title: string;
  source: string;
  kind: "select" | "input" | "confirm" | "oauth";
  options?: string[];
  placeholder?: string;
  message?: string;
  /** Assigned by the desktop when the request comes from a remote host. */
  projectId?: string;
}
export type RemoteConnectStage = "checking" | "runtime" | "upload" | "install" | "starting" | "handshake" | "loading";
export interface DesktopApi {
  initialTheme?: ThemePreference;
  invoke: DesktopInvoke;
  onEvent(listener: (event: DesktopEvent) => void): () => void;
  filePath(file: File): string;
}
