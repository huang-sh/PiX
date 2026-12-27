import { validateNodeLabel } from "./node-label.js";
import type { McpConfigBundle, McpConnectionTest, McpScope } from "./mcp.js";
import type { BootstrapData, DeployedWorkspace } from "./desktop-routes.js";
import type { HostConnectionState } from "./host-protocol.js";
import type { ProjectMemoryIndex } from "./pixie-prompt.js";
import { pixieReadInput, type PixieReadInput, type PixieReadResult } from "./pixie-tools.js";
import type { ProviderBalance } from "./provider-balances.js";
import type { UsageFilters, UsageRange, UsageOverview } from "./usage.js";
import type {
  BrokerModel,
  DirectoryListing,
  ExtensionDialog,
  FileDocument,
  FileNode,
  GitStatus,
  ImageReference,
  PixiePromptCustomization,
  PixieTaskRow,
  ProjectGroup,
  ProjectInfo,
  PromptImage,
  SessionHistoryWindow,
  SessionSnapshot,
  SessionSummary,
  SettingsBundle,
  ShellResult,
  TerminalSession,
  WslDistribution,
} from "./types.js";
type SettingsScope = "app" | "project" | "global";
type LibraryResult = { sessions?: SessionSummary[]; projects: ProjectGroup[] };

import type {
  CustomModelInput,
  CustomModelsInput,
  CustomProviderInput,
  DesktopRoute,
  LayoutState,
  PanelId,
  PersistedNodePosition,
  PersistedViewport,
  PromptOverrideInput,
  SessionGraphLayout,
} from "./types.js";
import { CUSTOM_MODEL_APIS, PANEL_IDS, UTILITY_TABS } from "./types.js";
import { INSTALLABLE_PACKAGE_SOURCES } from "./extensions.js";
import { validatePromptImages } from "./images.js";
import { MAX_SKILL_BYTES } from "./skills.js";
import { THEME_PREFERENCES, type ThemePreference } from "./theme.js";
import type { GraphRequestStatus } from "./request-status.js";
import { usageDateBounds } from "./usage.js";
const obj = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected object payload");
  return value as Record<string, unknown>;
};
function str(value: unknown, name: string): string;
function str(value: unknown, name: string, optional: boolean): string | undefined;
function str(value: unknown, name: string, optional = false): string | undefined {
  if (value === undefined && optional) return undefined;
  if (typeof value !== "string" || (!optional && !value.trim())) throw new Error(`${name} must be a non-empty string`);
  return value;
}
function promptOverrideInput(value: unknown): PromptOverrideInput {
  const v = obj(value);
  if (v.off === true) return { off: true };
  const mode = v.mode;
  if (mode !== "append" && mode !== "replace" && mode !== "strict") throw new Error("Invalid persona override");
  return { mode, name: str(v.name, "name")!, text: str(v.text, "text")! };
}
const externalUrl = (value: unknown) => {
  const url = new URL(str(value, "url")!);
  if (!["https:", "http:", "mailto:"].includes(url.protocol))
    throw new Error(`External protocol is not allowed: ${url.protocol}`);
  return url.href;
};
const integer = (value: unknown, name: string, min: number, max: number) => {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max)
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return value as number;
};
const numberField = (value: unknown, name: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
  return value;
};
const booleanField = (value: unknown, name: string): boolean => {
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
  return value;
};
const objectField = (value: unknown, name: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as Record<string, unknown>;
};

export function customProviderInput(value: unknown): CustomProviderInput {
  const v = obj(value);
  const provider = str(v.provider, "provider")!.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(provider) || ["__proto__", "constructor", "prototype"].includes(provider))
    throw new Error("Invalid provider ID");
  const baseUrl = str(v.baseUrl, "baseUrl")!.trim();
  const url = new URL(baseUrl);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Model endpoint must be an HTTP(S) URL without embedded credentials");
  const api = CUSTOM_MODEL_APIS.find((candidate) => candidate === v.api);
  if (!api) throw new Error("Unsupported model API");
  return {
    provider,
    baseUrl,
    api,
    apiKey: str(v.apiKey, "apiKey", true)?.trim(),
  };
}

/** Shared by agent.control and models.json writes. */
export function customModelInput(value: unknown): CustomModelInput {
  const v = obj(value);
  return {
    ...customProviderInput(v),
    modelId: str(v.modelId, "modelId")!.trim(),
    name: str(v.name, "name", true)?.trim(),
    contextWindow: integer(v.contextWindow, "contextWindow", 1, Number.MAX_SAFE_INTEGER),
    maxTokens: integer(v.maxTokens, "maxTokens", 1, Number.MAX_SAFE_INTEGER),
    reasoning: v.reasoning === true,
    imageInput: v.imageInput === true,
  };
}

export function customModelsInput(value: unknown): CustomModelsInput {
  const v = obj(value);
  if (!Array.isArray(v.models) || !v.models.length || v.models.length > 10000)
    throw new Error("Choose between 1 and 10000 models");
  const models = v.models.map((model) => {
    const m = obj(model);
    return customModelInput({ ...v, modelId: m.modelId, name: m.name });
  });
  if (new Set(models.map((model) => model.modelId)).size !== models.length) throw new Error("Duplicate model IDs");
  const { modelId, name, ...common } = models[0]!;
  return { ...common, models: models.map(({ modelId, name }) => ({ modelId, name })) };
}

/** The persisted workbench layout arrives as one opaque renderer object;
 *  validate its whole shape before it is merged into app settings. PANEL_IDS
 *  and UTILITY_TABS come from types.ts, where the unions are derived from
 *  them, so validation and typing share one list. */
const layoutState = (value: unknown): LayoutState => {
  const v = obj(value);
  const widths = objectField(v.widths, "widths");
  const collapsed = objectField(v.collapsed, "collapsed");
  const utility = objectField(v.utility, "utility");
  const activeTab = UTILITY_TABS.find((tab) => tab === utility.activeTab);
  if (!activeTab) throw new Error("utility.activeTab is not a utility tab");
  const collapsedState = {} as Record<PanelId, boolean>;
  for (const panel of PANEL_IDS) collapsedState[panel] = booleanField(collapsed[panel], `collapsed.${panel}`);
  const layout: LayoutState = {
    widths: {
      navigator: numberField(widths.navigator, "widths.navigator"),
      chat: numberField(widths.chat, "widths.chat"),
      content: numberField(widths.content, "widths.content"),
      settings: numberField(widths.settings, "widths.settings"),
    },
    collapsed: collapsedState,
    minimap: booleanField(v.minimap, "minimap"),
    utility: {
      open: booleanField(utility.open, "utility.open"),
      collapsed: booleanField(utility.collapsed, "utility.collapsed"),
      height: numberField(utility.height, "utility.height"),
      activeTab,
    },
  };
  for (const panel of ["pixie", "pixieSession"] as const) {
    if (widths[panel] === undefined) continue;
    const width = numberField(widths[panel], `widths.${panel}`);
    if (width <= 0) throw new Error(`widths.${panel} must be positive`);
    layout.widths[panel] = width;
  }
  if (v.version !== undefined) layout.version = numberField(v.version, "version");
  if (v.activityBarPinned !== undefined)
    layout.activityBarPinned = booleanField(v.activityBarPinned, "activityBarPinned");
  if (v.navigatorPinned !== undefined) layout.navigatorPinned = booleanField(v.navigatorPinned, "navigatorPinned");
  if (v.chatPinWidth !== undefined) {
    const chatPinWidth = objectField(v.chatPinWidth, "chatPinWidth");
    layout.chatPinWidth = {
      from: numberField(chatPinWidth.from, "chatPinWidth.from"),
      to: numberField(chatPinWidth.to, "chatPinWidth.to"),
    };
  }
  if (v.pixieSprite !== undefined) {
    const pixieSprite = objectField(v.pixieSprite, "pixieSprite");
    layout.pixieSprite = {
      left: numberField(pixieSprite.left, "pixieSprite.left"),
      top: numberField(pixieSprite.top, "pixieSprite.top"),
    };
  }
  if (v.pixieSize === null) layout.pixieSize = null;
  else if (v.pixieSize !== undefined) {
    const size = objectField(v.pixieSize, "pixieSize");
    const width = numberField(size.width, "pixieSize.width"),
      height = numberField(size.height, "pixieSize.height");
    if (width <= 0 || height <= 0) throw new Error("pixieSize dimensions must be positive");
    layout.pixieSize = { width, height };
  }
  if (v.branchOrders !== undefined) {
    const orders = objectField(v.branchOrders, "branchOrders");
    for (const [branch, entries] of Object.entries(orders)) {
      if (!Array.isArray(entries)) throw new Error(`branchOrders.${branch} must be an array of [nodeId, order] pairs`);
      layout.branchOrders ??= {};
      layout.branchOrders[branch] = entries.map((entry) => {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !Number.isFinite(entry[1]))
          throw new Error(`branchOrders.${branch} must contain [nodeId, order] pairs`);
        return [entry[0], entry[1] as number];
      });
    }
  }
  return layout;
};
const FORBIDDEN_LAYOUT_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const isTransientNodeId = (id: string) => id.startsWith("draft:") || id.startsWith("pending:");
export function sessionGraphLayout(raw: unknown): SessionGraphLayout {
  const v = obj(raw);
  if (v.version !== 1) throw new Error("graphLayout.version must be 1");
  const out: SessionGraphLayout = { version: 1 };
  const projectId = str(v.projectId, "graphLayout.projectId", true);
  if (projectId !== undefined) out.projectId = projectId;
  const sessionPath = str(v.sessionPath, "graphLayout.sessionPath", true);
  if (sessionPath !== undefined) out.sessionPath = sessionPath;
  const sessionId = str(v.sessionId, "graphLayout.sessionId", true);
  if (sessionId !== undefined) out.sessionId = sessionId;
  if (v.nodes !== undefined) {
    const rawNodes = objectField(v.nodes, "nodes");
    const nodes: Record<string, PersistedNodePosition> = {};
    for (const [id, entry] of Object.entries(rawNodes)) {
      if (!id.trim() || FORBIDDEN_LAYOUT_KEYS.has(id) || isTransientNodeId(id))
        throw new Error(`Invalid graphLayout node id: ${id}`);
      const pos = objectField(entry, `nodes.${id}`);
      const x = numberField(pos.x, `nodes.${id}.x`);
      const y = numberField(pos.y, `nodes.${id}.y`);
      const branch = pos.branch === undefined ? false : booleanField(pos.branch, `nodes.${id}.branch`);
      nodes[id] = branch ? { x, y, branch: true } : { x, y };
    }
    if (Object.keys(nodes).length) out.nodes = nodes;
  }
  if (v.viewports !== undefined) {
    const rawViewports = objectField(v.viewports, "viewports");
    const viewports: { canvas?: PersistedViewport; pixie?: PersistedViewport } = {};
    for (const [mode, entry] of Object.entries(rawViewports)) {
      if (mode !== "canvas" && mode !== "pixie") throw new Error(`Unknown graphLayout viewport mode: ${mode}`);
      if (entry === undefined) continue;
      const vp = objectField(entry, `viewports.${mode}`);
      const x = numberField(vp.x, `viewports.${mode}.x`);
      const y = numberField(vp.y, `viewports.${mode}.y`);
      const zoom = numberField(vp.zoom, `viewports.${mode}.zoom`);
      if (zoom <= 0) throw new Error(`viewports.${mode}.zoom must be positive`);
      viewports[mode] = { x, y, zoom };
    }
    if (viewports.canvas || viewports.pixie) out.viewports = viewports;
  }
  const focusedNode = str(v.focusedNode, "focusedNode", true);
  if (focusedNode !== undefined) {
    if (!focusedNode.trim() || isTransientNodeId(focusedNode)) throw new Error(`Invalid focusedNode: ${focusedNode}`);
    out.focusedNode = focusedNode;
  }
  if (v.hiddenNodes !== undefined) {
    if (!Array.isArray(v.hiddenNodes)) throw new Error("hiddenNodes must be an array");
    const seen = new Set<string>();
    const hiddenNodes: string[] = [];
    for (const item of v.hiddenNodes) {
      const id = str(item, "hiddenNodes[]");
      if (isTransientNodeId(id)) throw new Error(`Invalid hiddenNodes entry: ${id}`);
      if (!seen.has(id)) {
        seen.add(id);
        hiddenNodes.push(id);
      }
    }
    out.hiddenNodes = hiddenNodes;
  }
  return out;
}
export const graphLayoutTargetInput = (v: Payload) => ({
  projectId: str(v.projectId, "projectId"),
  sessionPath: str(v.sessionPath, "sessionPath"),
});
export const graphLayoutSaveInput = (v: Payload) => ({
  projectId: str(v.projectId, "projectId"),
  sessionPath: str(v.sessionPath, "sessionPath"),
  layout: sessionGraphLayout(v.layout),
});
type Payload = Record<string, unknown>;
const empty = () => ({});
type FileSourceInput = { source?: { session: string; entryId: string } };
function fileSourceInput(v: Payload): FileSourceInput {
  if (v.source === undefined) return {};
  const source = obj(v.source);
  return { source: { session: str(source.session, "session"), entryId: str(source.entryId, "entryId") } };
}
const pathInput = (v: Payload) => ({ path: str(v.path, "path") });
const canvasIdentity = (v: Payload) => (v.canvasId === undefined ? {} : { canvasId: str(v.canvasId, "canvasId") });
const idInput = (v: Payload) => ({ id: str(v.id, "id") });

function brokerCost(value: unknown): BrokerModel["cost"] {
  const cost = obj(value);
  const rates = (row: Payload) => ({
    input: numberField(row.input ?? 0, "input"),
    output: numberField(row.output ?? 0, "output"),
    cacheRead: numberField(row.cacheRead ?? 0, "cacheRead"),
    cacheWrite: numberField(row.cacheWrite ?? 0, "cacheWrite"),
  });
  if (cost.tiers === undefined) return rates(cost);
  if (!Array.isArray(cost.tiers)) throw new Error("Invalid model cost tiers");
  return {
    ...rates(cost),
    tiers: cost.tiers.map((value) => {
      const tier = obj(value);
      return { ...rates(tier), inputTokensAbove: numberField(tier.inputTokensAbove, "inputTokensAbove") };
    }),
  };
}

/** `value` when it is `accepted`, else `fallback`. */
const either = <T extends string>(value: unknown, accepted: T, fallback: T): T =>
  value === accepted ? accepted : fallback;
/** `value` when it is one of `allowed`; anything else throws `message`. */
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], message: string): T => {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw new Error(message);
  return value as T;
};
const themePreference = (value: unknown) =>
  oneOf(value, THEME_PREFERENCES, `theme must be ${THEME_PREFERENCES.join(", ")}`);
const graphInput = (v: Payload) => ({ graphId: str(v.graphId, "graphId") });
const entryInput = (v: Payload) => ({ entryId: str(v.entryId, "entryId") });
const enabledInput = (v: Payload) => ({ enabled: v.enabled === true });
const reloadInput = (v: Payload) => ({ ...(v.reload !== undefined ? { reload: v.reload === true } : {}) });
/** A queue target names its run: all three identify it, or none was sent. */
const queueTarget = (v: Payload) => ({
  ...(v.graphId !== undefined || v.branchId !== undefined || v.runId !== undefined
    ? { graphId: str(v.graphId, "graphId"), branchId: str(v.branchId, "branchId"), runId: str(v.runId, "runId") }
    : {}),
});
const promptInput = (v: Payload) => {
  const images = v.images === undefined ? undefined : validatePromptImages(v.images);
  return { text: str(v.text, "text", !!images?.length) ?? "", ...(images?.length ? { images } : {}) };
};
const queuedInput = (v: Payload) => ({ ...promptInput(v), ...queueTarget(v) });
const skillBody = (v: Payload) => {
  const body = str(v.body, "body")!;
  if (new TextEncoder().encode(body).length > MAX_SKILL_BYTES) throw new Error("body exceeds the skill size limit");
  return {
    name: str(v.name, "name")!,
    description: str(v.description, "description")!,
    body,
    disableModelInvocation: v.disableModelInvocation === true,
  };
};
const extensionSource = (v: Payload) => {
  const source = str(v.source, "source")!;
  if (!INSTALLABLE_PACKAGE_SOURCES.includes(source))
    throw new Error("Source is not an installable recommended extension");
  return { source };
};

/** The fields each agent.control action accepts, one validator per action.
 *  AgentControl (types.ts) is derived from this table, so the wire type and
 *  its validation cannot drift: an optional field is in the type exactly when
 *  its validator emits it, which is only when the client sent it. */
const controlInputs = {
  // Nothing to validate: these actions carry their name alone.
  abort: empty,
  abortBash: empty,
  abortCompaction: empty,
  abortRetry: empty,
  clone: empty,
  commands: empty,
  cycleModel: empty,
  cycleThinking: empty,
  exportJsonl: (v) => ({
    ...(v.outputPath !== undefined ? { outputPath: str(v.outputPath, "outputPath", true)! } : {}),
  }),
  getCustomModels: empty,
  getProviders: empty,
  getState: empty,
  getThinkingLevels: empty,
  getTools: empty,
  refreshModels: (v) => ({
    ...(v.allowNetwork !== undefined ? { allowNetwork: booleanField(v.allowNetwork, "allowNetwork") } : {}),
  }),
  reload: empty,
  stats: empty,
  systemPromptPreview: empty,
  abortConversationArchive: graphInput,
  addCustomModel: customModelInput,
  addCustomModels: customModelsInput,
  archiveConversation: graphInput,
  bash: (v) => ({
    command: str(v.command, "command"),
    ...(v.excludeFromContext !== undefined ? { excludeFromContext: v.excludeFromContext === true } : {}),
  }),
  branchAbort: (v) => ({ branchId: str(v.branchId, "branchId"), runId: str(v.runId, "runId") }),
  clearQueue: queueTarget,
  compact: (v) => ({
    ...(v.instructions !== undefined ? { instructions: str(v.instructions, "instructions", true)! } : {}),
  }),
  createSkill: (v) => ({ ...skillBody(v), scope: either(v.scope, "project", "user") }),
  newSession: (v) => (v.sessionName === undefined ? {} : { sessionName: str(v.sessionName, "sessionName") }),
  deleteNode: (v) => ({ nodeId: str(v.nodeId, "nodeId"), graphId: str(v.graphId, "graphId") }),
  deleteSkill: pathInput,
  discoverModels: customProviderInput,
  exportBranchSession: (v) => {
    const direction =
      v.direction === undefined
        ? {}
        : { direction: oneOf(v.direction, ["ancestors", "descendants"], "Invalid export direction") };
    return { nodeId: str(v.nodeId, "nodeId"), graphId: str(v.graphId, "graphId"), ...direction };
  },
  exportHtml: (v) => ({
    ...(v.outputPath !== undefined ? { outputPath: str(v.outputPath, "outputPath", true)! } : {}),
  }),
  followUp: queuedInput,
  fork: entryInput,
  getExtensions: reloadInput,
  getModels: (v) => ({ ...(v.allTypes !== undefined ? { allTypes: booleanField(v.allTypes, "allTypes") } : {}) }),
  getSkill: pathInput,
  getSkills: reloadInput,
  // name is the fallback when the document has no frontmatter name.
  importSkill: (v) => {
    const content = str(v.content, "content")!;
    if (new TextEncoder().encode(content).length > MAX_SKILL_BYTES)
      throw new Error("content exceeds the skill size limit");
    return { scope: either(v.scope, "project", "user"), name: str(v.name, "name")!, content };
  },
  installExtension: extensionSource,
  loginApiKey: (v) => ({ provider: str(v.provider, "provider"), apiKey: str(v.apiKey, "apiKey") }),
  loginOAuth: (v) => ({ provider: str(v.provider, "provider"), method: either(v.method, "device-code", "browser") }),
  logout: (v) => ({ provider: str(v.provider, "provider") }),
  navigateTree: entryInput,
  prompt: promptInput,
  promptAt: (v) => {
    const requestId = str(v.requestId, "requestId")!;
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(requestId)) throw new Error("Invalid request ID");
    const images = v.images === undefined ? undefined : validatePromptImages(v.images);
    if (v.worktreeBranch !== undefined && v.worktree !== true) throw new Error("worktreeBranch requires worktree=true");
    return {
      requestId,
      ...(v.label !== undefined ? { label: validateNodeLabel(v.label) } : {}),
      nodeId: v.nodeId === null ? null : str(v.nodeId, "nodeId"),
      ...(v.forceFork !== undefined ? { forceFork: booleanField(v.forceFork, "forceFork") } : {}),
      ...(v.worktree !== undefined ? { worktree: booleanField(v.worktree, "worktree") } : {}),
      ...(v.worktreeBranch !== undefined ? { worktreeBranch: str(v.worktreeBranch, "worktreeBranch") } : {}),
      ...(v.requireEmptySession !== undefined
        ? { requireEmptySession: booleanField(v.requireEmptySession, "requireEmptySession") }
        : {}),
      text: str(v.text, "text", !!images?.length) ?? "",
      ...(images?.length ? { images } : {}),
      ...(v.provider !== undefined ? { provider: str(v.provider, "provider", true)! } : {}),
      ...(v.modelId !== undefined ? { modelId: str(v.modelId, "modelId", true)! } : {}),
      ...(v.thinkingLevel !== undefined ? { thinkingLevel: str(v.thinkingLevel, "thinkingLevel", true)! } : {}),
      ...(v.promptOverride !== undefined ? { promptOverride: promptOverrideInput(v.promptOverride) } : {}),
    };
  },
  removeExtension: extensionSource,
  setAutoCompaction: enabledInput,
  setAutoRetry: enabledInput,
  setBrokerProviders: (v) => ({
    providers: Array.isArray(v.providers) ? v.providers.map((x) => str(x, "provider")) : [],
    ...(Array.isArray(v.models)
      ? {
          models: v.models.map((value): BrokerModel => {
            const m = obj(value);
            if (m.type !== undefined && !["chat", "image", "classifier"].includes(String(m.type)))
              throw new Error("Invalid model type");
            const input: BrokerModel["input"] =
              Array.isArray(m.input) && m.input.includes("image") ? ["text", "image"] : ["text"];
            const base = {
              provider: str(m.provider, "provider"),
              id: str(m.id, "id"),
              name: str(m.name, "name"),
              api: str(m.api, "api"),
              input,
              cost: brokerCost(m.cost),
            };
            if (m.type === "image")
              return {
                ...base,
                type: "image",
                output: Array.isArray(m.output) && m.output.includes("text") ? ["text", "image"] : ["image"],
              };
            if (m.type === "classifier")
              return {
                ...base,
                type: "classifier",
                contextWindow: integer(m.contextWindow, "contextWindow", 1, Number.MAX_SAFE_INTEGER),
              };
            return {
              ...base,
              reasoning: m.reasoning === true,
              thinkingLevelMap: m.thinkingLevelMap === undefined ? undefined : obj(m.thinkingLevelMap),
              contextWindow: integer(m.contextWindow, "contextWindow", 1, Number.MAX_SAFE_INTEGER),
              maxTokens: integer(m.maxTokens, "maxTokens", 1, Number.MAX_SAFE_INTEGER),
            };
          }),
        }
      : {}),
  }),
  setLabel: (v) => ({
    entryId: str(v.entryId, "entryId"),
    ...(v.label !== undefined ? { label: validateNodeLabel(v.label) } : {}),
  }),
  setModel: (v) => ({
    provider: str(v.provider, "provider"),
    modelId: str(v.modelId, "modelId"),
    ...(v.persist !== undefined ? { persist: v.persist === true } : {}),
  }),
  setName: (v) => ({ name: str(v.name, "name") }),
  setPromptCustomization: (v) => {
    const section = (value: unknown): string | undefined => {
      const text = typeof value === "string" ? value.trim() && value : undefined;
      return text || undefined;
    };
    const c =
      v.customization && typeof v.customization === "object" && !Array.isArray(v.customization)
        ? (v.customization as Record<string, unknown>)
        : {};
    const customization = {
      ...(section(c.preamble) !== undefined ? { preamble: section(c.preamble)! } : {}),
      ...(section(c.rules) !== undefined ? { rules: section(c.rules)! } : {}),
      ...(section(c.docs) !== undefined ? { docs: section(c.docs)! } : {}),
    };
    return { customization };
  },
  setPromptOverride: promptOverrideInput,
  setQueueMode: (v) => ({ kind: either(v.kind, "followUp", "steering"), mode: either(v.mode, "all", "one-at-a-time") }),
  setSkillManualOnly: (v) => ({ path: str(v.path, "path"), manualOnly: v.manualOnly === true }),
  setThinking: (v) => ({ level: str(v.level, "level") }),
  setTools: (v) => ({
    names: Array.isArray(v.names) ? v.names.filter((x): x is string => typeof x === "string") : [],
  }),
  steer: queuedInput,
  updateCustomModel: customModelInput,
  updateQueuedMessage: (v) => {
    const operation = oneOf(v.operation, ["edit", "steer", "remove"], "Invalid queued message operation");
    if (operation === "edit") {
      if (typeof v.text !== "string") throw new Error("text must be a string");
      return { id: str(v.id, "id"), operation, text: v.text, ...queueTarget(v) };
    }
    return { id: str(v.id, "id"), operation, ...queueTarget(v) };
  },
  updateSkill: (v) => ({ ...skillBody(v), path: str(v.path, "path") }),
} satisfies Record<string, (v: Payload) => object>;

/** What agent.control accepts: every action with exactly the fields its
 *  validator emits. */
export type AgentControl = {
  [A in keyof typeof controlInputs]: ReturnType<(typeof controlInputs)[A]> & { action: A };
}[keyof typeof controlInputs];

export type SkillControl = Extract<
  AgentControl,
  {
    action:
      "getSkills" | "getSkill" | "createSkill" | "importSkill" | "updateSkill" | "deleteSkill" | "setSkillManualOnly";
  }
>;

export function skillControlInput(value: unknown): SkillControl {
  const input = controlInput(obj(value));
  switch (input.action) {
    case "getSkills":
    case "getSkill":
    case "createSkill":
    case "importSkill":
    case "updateSkill":
    case "deleteSkill":
    case "setSkillManualOnly":
      return input;
    default:
      throw new Error("Expected a skill management action");
  }
}

function controlInput(v: Payload): AgentControl {
  const action = str(v.action, "action")!;
  // The same string selects the validator and names the action.
  if (!Object.hasOwn(controlInputs, action)) throw new Error("Unknown agent control action");
  return { action, ...controlInputs[action as keyof typeof controlInputs](v) } as AgentControl;
}
type RouteScope = "app" | "project" | "localProject";
function settingsScope(scope: unknown): SettingsScope {
  return scope === "project" || scope === "global" ? scope : "app";
}

declare const wire: unique symbol;
function defineRoute<const Remote extends boolean>(remote: Remote) {
  return <Input, Output>() =>
    <const T extends "client" | "desktop" | "host" | "forward", V extends (v: Payload) => object>(
      target: T,
      scope: RouteScope,
      validate: V,
    ): { target: T; scope: RouteScope; validate: V; remote: Remote; [wire]?: { input: Input; output: Output } } => ({
      target,
      scope,
      validate,
      remote,
    });
}
const route = defineRoute(false);
// Running on the local host does not grant access through the remote workspace protocol.
const remoteRoute = defineRoute(true);
export type WireContract<R extends DesktopRoute> = NonNullable<(typeof desktopRoutes)[R][typeof wire]>;

export const desktopRoutes = {
  "agent.control": remoteRoute<AgentControl, unknown>()("forward", "app", controlInput),
  "app.bootstrap": route<undefined, BootstrapData>()("desktop", "app", empty),
  "app.forgetProject": route<{ id: string }, ProjectGroup[]>()("desktop", "app", idInput),
  "app.hostRestart": route<{ id: string; force: boolean }, { stopped: boolean }>()("client", "app", (v) => ({
    id: str(v.id, "id"),
    force: booleanField(v.force, "force"),
  })),
  "app.hostStatus": route<undefined, HostConnectionState>()("client", "app", empty),
  "app.openConfigDirectory": route<undefined, { ok: boolean }>()("client", "app", empty),
  "app.openExternal": route<{ url: string }, { ok: boolean }>()("desktop", "app", (v) => ({ url: externalUrl(v.url) })),
  "app.openFileLink": route<{ href: string }, void>()("desktop", "app", (v) => ({ href: str(v.href, "href") })),
  "app.openPath": route<{ path: string }, void>()("desktop", "app", pathInput),
  "app.openProject": route<{ id: string }, BootstrapData>()("desktop", "app", idInput),
  "app.openWith": route<{ path: string }, void>()("desktop", "app", pathInput),
  "app.openWithApp": route<{ path: string; appId: string }, void>()("desktop", "app", (v) => ({
    path: str(v.path, "path"),
    appId: str(v.appId, "appId"),
  })),
  "app.openWithApps": route<{ path: string }, { id: string; name: string }[]>()("desktop", "app", pathInput),
  "app.pickProject": route<undefined, BootstrapData | null>()("desktop", "app", empty),
  "app.quit": route<undefined, { ok: boolean }>()("client", "app", empty),
  "app.revealLogs": route<undefined, { ok: boolean }>()("client", "app", empty),
  "app.revealSession": route<{ id: string; path: string }, void>()("desktop", "app", (v) => ({
    id: str(v.id, "id"),
    path: str(v.path, "path"),
  })),
  "canvas.respond": route<{ id: string; result?: unknown; error?: string }, { ok: boolean }>()(
    "client",
    "app",
    (v) => ({ id: str(v.id, "id"), result: v.result, error: str(v.error, "error", true) }),
  ),
  "changes.read": remoteRoute<{ session: string; ref: string }, string>()("forward", "project", (v) => ({
    session: str(v.session, "session"),
    ref: str(v.ref, "ref"),
  })),
  "git.branches": remoteRoute<undefined, string[]>()("forward", "project", empty),
  "git.diff": remoteRoute<{ path?: string; staged?: boolean } | undefined, string>()("forward", "project", (v) => ({
    path: str(v.path, "path", true),
    staged: v.staged === true,
  })),
  "git.status": remoteRoute<undefined, GitStatus>()("forward", "project", empty),
  "git.switch": remoteRoute<{ cwd: string; branch: string }, GitStatus>()("forward", "project", (v) => ({
    branch: str(v.branch, "branch"),
    cwd: str(v.cwd, "cwd"),
  })),
  "graphLayout.delete": route<{ projectId: string; sessionPath: string }, { ok: boolean }>()(
    "desktop",
    "app",
    graphLayoutTargetInput,
  ),
  "graphLayout.get": route<{ projectId: string; sessionPath: string }, SessionGraphLayout | null>()(
    "desktop",
    "app",
    graphLayoutTargetInput,
  ),
  "graphLayout.save": route<{ projectId: string; sessionPath: string; layout: SessionGraphLayout }, { ok: boolean }>()(
    "desktop",
    "app",
    graphLayoutSaveInput,
  ),
  "layout.save": route<{ layout: LayoutState }, { ok: boolean }>()("desktop", "app", (v) => ({
    layout: layoutState(v.layout),
  })),
  "library.archiveProject": route<{ id: string; archived: boolean }, LibraryResult>()("desktop", "app", (v) => ({
    id: str(v.id, "id"),
    archived: v.archived === true,
  })),
  "library.archiveSession": route<{ path: string; archived: boolean }, LibraryResult>()("desktop", "app", (v) => ({
    path: str(v.path, "path"),
    archived: v.archived === true,
  })),
  "library.pin": route<{ path: string; pinned: boolean }, LibraryResult>()("desktop", "app", (v) => ({
    path: str(v.path, "path"),
    pinned: v.pinned === true,
  })),
  "memory.indexes": remoteRoute<undefined, ProjectMemoryIndex[]>()("forward", "localProject", empty),
  "memory.read": remoteRoute<PixieReadInput, PixieReadResult>()("forward", "localProject", pixieReadInput),
  "pixie.clearHistory": route<{ confirmed?: boolean } | undefined, SessionSnapshot | { cancelled: true }>()(
    "desktop",
    "app",
    (v) => (v.confirmed === true ? { confirmed: true } : {}),
  ),
  "pixie.delete": route<{ path: string; confirmed?: boolean }, { snapshot?: SessionSnapshot } | { cancelled: true }>()(
    "desktop",
    "app",
    (v) => ({ path: str(v.path, "path"), ...(v.confirmed === true ? { confirmed: true } : {}) }),
  ),
  "pixie.ensure": route<{ prewarm?: boolean } | undefined, SessionSnapshot>()("host", "app", (v) => ({
    prewarm: v.prewarm === true,
  })),
  "pixie.newSession": route<undefined, SessionSnapshot>()("host", "app", empty),
  "pixie.skills": route<SkillControl, unknown>()("desktop", "app", skillControlInput),
  "pixie.outputStyles": route<undefined, { styles: Array<{ name: string; description: string }> }>()(
    "desktop",
    "app",
    empty,
  ),
  "pixie.previewPrompt": route<PixiePromptCustomization | undefined, { text: string }>()("desktop", "app", (v) => ({
    identity: str(v.identity, "identity", true),
    rules: str(v.rules, "rules", true),
    docs: str(v.docs, "docs", true),
    full: str(v.full, "full", true),
  })),
  "pixie.reload": route<undefined, void>()("desktop", "app", empty),
  "pixie.rename": route<{ path: string; name: string }, SessionSnapshot | null>()("desktop", "app", (v) => ({
    path: str(v.path, "path"),
    name: str(v.name, "name"),
  })),
  "pixie.reveal": route<{ path?: string }, void>()("desktop", "app", (v) => ({ path: str(v.path, "path", true) })),
  "pixie.send": route<
    ({ text: string; images?: PromptImage[] } | { text?: string; images: PromptImage[] }) & {
      expectedSessionId?: string;
      provider?: string;
      modelId?: string;
      thinkingLevel?: string;
      /** live drives the desktop's visible canvas; headless addresses the host's sessions directly. */
      canvas?: "headless" | "live";
    },
    SessionSnapshot
  >()("host", "app", (v) => {
    const images = v.images === undefined ? undefined : validatePromptImages(v.images);
    if (v.canvas !== undefined && v.canvas !== "headless" && v.canvas !== "live")
      throw new Error("canvas must be headless or live");
    return {
      text: str(v.text, "text", !!images?.length) ?? "",
      ...(v.expectedSessionId !== undefined
        ? { expectedSessionId: str(v.expectedSessionId, "expectedSessionId") }
        : {}),
      ...(images?.length ? { images } : {}),
      provider: str(v.provider, "provider", true),
      modelId: str(v.modelId, "modelId", true),
      thinkingLevel: str(v.thinkingLevel, "thinkingLevel", true),
      ...(v.canvas !== undefined ? { canvas: v.canvas } : {}),
    };
  }),
  "pixie.sessions": route<undefined, { sessions: SessionSummary[] }>()("desktop", "app", empty),
  "pixie.stop": route<undefined, void>()("host", "app", empty),
  "pixie.switchSession": route<{ path: string }, SessionSnapshot>()("desktop", "app", pathInput),
  "pixie.tasks": route<{ conversationId: string } | undefined, { tasks: PixieTaskRow[] }>()("host", "app", (v) => ({
    conversationId: v.conversationId === undefined ? undefined : str(v.conversationId, "conversationId"),
  })),
  "remote.cancel": route<undefined, { cancelled: boolean }>()("desktop", "app", empty),
  "remote.deployed": route<undefined, DeployedWorkspace[]>()("desktop", "app", empty),
  "remote.directories": route<{ path: string }, DirectoryListing>()("desktop", "app", pathInput),
  "remote.disconnect": route<undefined, BootstrapData>()("desktop", "app", empty),
  "remote.openProject": route<{ path: string }, BootstrapData>()("desktop", "app", pathInput),
  "remote.revoke": route<{ id: string }, { revoked: string[] }>()("desktop", "app", idInput),
  "session.branchWindow": remoteRoute<
    { session: string; leafId?: string; limit: number; bytes: number; cold?: true; canvasId?: string },
    SessionHistoryWindow
  >()("forward", "app", (v) => {
    const leafId = str(v.leafId, "leafId", true);
    return {
      session: str(v.session, "session"),
      ...canvasIdentity(v),
      leafId,
      limit: integer(v.limit, "limit", 1, 500),
      bytes: integer(v.bytes, "bytes", 4 << 20, 64 << 20),
      ...(v.cold === true ? { cold: true as const } : {}),
    };
  }),
  "session.delete": remoteRoute<
    { path: string; confirmed?: boolean; pristineOnly?: boolean },
    { sessions: SessionSummary[]; cancelled?: true; skipped?: true }
  >()("forward", "project", (v) => ({
    path: str(v.path, "path"),
    // Set when the renderer already collected an in-app confirmation.
    ...(v.confirmed === true ? { confirmed: true } : {}),
    // Set by undo of "create session": refuse to unlink a file that
    // grew message entries behind the journal's back.
    ...(v.pristineOnly === true ? { pristineOnly: true } : {}),
  })),
  "session.image": route<ImageReference & { thumbnail?: boolean }, PromptImage>()("desktop", "app", (v) => {
    const digest = str(v.digest, "digest", true);
    if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid image digest");
    return {
      session: str(v.session, "session"),
      entryId: str(v.entryId, "entryId"),
      index: integer(v.index, "index", 0, Number.MAX_SAFE_INTEGER),
      epoch: str(v.epoch, "epoch", true),
      digest,
      thumbnail: v.thumbnail === true,
    };
  }),
  "session.import": route<{ path?: string } | undefined, { imported: string; sessions: SessionSummary[] } | null>()(
    "desktop",
    "project",
    (v) => ({ ...(v.path !== undefined ? { path: str(v.path, "path") } : {}) }),
  ),
  "session.list": remoteRoute<undefined, SessionSummary[]>()("forward", "project", empty),
  "session.open": remoteRoute<{ path: string; projectOnly?: boolean; canvasId?: string }, SessionSnapshot>()(
    "forward",
    "project",
    (v) => ({
      path: str(v.path, "path"),
      ...(v.projectOnly === true ? { projectOnly: true } : {}),
      ...canvasIdentity(v),
    }),
  ),
  "session.prepare": remoteRoute<{ path: string; canvasId?: string }, { path: string }>()(
    "forward",
    "localProject",
    (v) => ({ ...pathInput(v), ...canvasIdentity(v) }),
  ),
  "session.requestStatus": remoteRoute<
    { session: string; requestId: string; canvasId?: string; waitForNode?: boolean },
    GraphRequestStatus | undefined
  >()("forward", "localProject", (v) => ({
    session: str(v.session, "session"),
    ...canvasIdentity(v),
    requestId: str(v.requestId, "requestId"),
    ...(v.waitForNode === true ? { waitForNode: true } : {}),
  })),
  "session.prompts": remoteRoute<{ session: string }, { prompts: string[] }>()("forward", "app", (v) => ({
    session: str(v.session, "session"),
  })),
  "session.rename": remoteRoute<
    { path: string; name: string },
    { sessions: SessionSummary[]; current?: SessionSnapshot }
  >()("forward", "project", (v) => ({ path: str(v.path, "path"), name: str(v.name, "name") })),
  "session.search": remoteRoute<{ session: string; query: string }, { nodeIds: string[] }>()("forward", "app", (v) => ({
    session: str(v.session, "session"),
    query: str(v.query, "query"),
  })),
  "session.snapshot": remoteRoute<{ nodeId?: string; cold?: boolean } | undefined, SessionSnapshot | undefined>()(
    "forward",
    "app",
    (v) => ({
      ...(v.nodeId === undefined ? {} : { nodeId: str(v.nodeId, "nodeId") }),
      ...(v.cold === true ? { cold: true } : {}),
    }),
  ),
  "session.stop": remoteRoute<{ path: string; projectId?: string }, { stopped: boolean }>()("host", "app", (v) => ({
    path: str(v.path, "path"),
    ...(v.projectId === undefined ? {} : { projectId: str(v.projectId, "projectId") }),
  })),
  "mcp.get": remoteRoute<undefined, McpConfigBundle>()("forward", "app", empty),
  "mcp.save": remoteRoute<{ scope: McpScope; text: string; revision: string | null }, McpConfigBundle>()(
    "forward",
    "app",
    (v) => {
      const text = str(v.text, "text");
      if (new TextEncoder().encode(text).length > 256 * 1024) throw new Error("MCP config exceeds 256 KiB");
      return {
        scope: oneOf(v.scope, ["global", "project"], "Invalid MCP config scope"),
        text,
        revision: v.revision === null ? null : str(v.revision, "revision"),
      };
    },
  ),
  "mcp.test": remoteRoute<{ name: string }, McpConnectionTest>()("forward", "app", (v) => ({
    name: str(v.name, "name"),
  })),
  "mcp.login": remoteRoute<{ name: string }, { ok: true }>()("forward", "app", (v) => ({ name: str(v.name, "name") })),
  "mcp.logout": remoteRoute<{ name: string }, { ok: true }>()("forward", "app", (v) => ({ name: str(v.name, "name") })),
  "settings.get": remoteRoute<undefined, SettingsBundle>()("forward", "app", empty),
  "settings.reset": remoteRoute<{ scope: SettingsScope }, SettingsBundle>()("forward", "app", (v) => ({
    scope: settingsScope(v.scope),
  })),
  "settings.update": remoteRoute<{ scope: SettingsScope; patch: Record<string, unknown> }, SettingsBundle>()(
    "forward",
    "app",
    (v) => {
      const patch = obj(v.patch);
      if (Object.hasOwn(patch, "conversationArchive")) {
        if (v.scope !== "global") throw new Error("conversationArchive is a global setting");
        if (patch.conversationArchive != null) {
          const archive = obj(patch.conversationArchive);
          if (archive.enabled != null && typeof archive.enabled !== "boolean")
            throw new Error("conversationArchive.enabled must be boolean");
          if (
            archive.model != null &&
            (typeof archive.model !== "string" ||
              (archive.model !== "session" && !/^[^/\s]+\/\S+$/.test(archive.model)))
          )
            throw new Error("conversationArchive.model must be session or provider/modelId");
        }
      }
      if (v.scope !== "project" && v.scope !== "global" && Object.hasOwn(patch, "theme")) themePreference(patch.theme);
      return { scope: settingsScope(v.scope), patch };
    },
  ),
  "shell.abort": remoteRoute<{ id: string }, { aborted: boolean }>()("forward", "project", idInput),
  "shell.run": remoteRoute<{ command: string; confirmed?: boolean }, ShellResult>()("forward", "project", (v) => ({
    command: str(v.command, "command"),
    // The desktop's decision, for a host that has nobody to ask.
    ...(v.confirmed === true ? { confirmed: true } : {}),
  })),
  "ssh.connect": route<{ host: string; cwd: string; browse?: boolean }, BootstrapData | { project: ProjectInfo }>()(
    "desktop",
    "app",
    (v) => ({
      host: str(v.host, "host"),
      cwd: str(v.cwd, "cwd"),
      ...(v.browse === true ? { browse: true } : {}),
    }),
  ),
  "ssh.list": route<undefined, string[]>()("desktop", "app", empty),
  "terminal.create": remoteRoute<{ cols: number; rows: number }, TerminalSession>()("forward", "project", (v) => ({
    cols: integer(v.cols, "cols", 2, 500),
    rows: integer(v.rows, "rows", 1, 200),
  })),
  "terminal.kill": remoteRoute<{ id: string }, { killed: boolean }>()("forward", "project", idInput),
  "terminal.resize": remoteRoute<{ id: string; cols: number; rows: number }, { ok: boolean }>()(
    "forward",
    "project",
    (v) => ({
      id: str(v.id, "id"),
      cols: integer(v.cols, "cols", 2, 500),
      rows: integer(v.rows, "rows", 1, 200),
    }),
  ),
  "terminal.write": remoteRoute<{ id: string; data: string }, { ok: boolean }>()("forward", "project", (v) => ({
    id: str(v.id, "id"),
    data: str(v.data, "data", true) ?? "",
  })),
  "theme.syncOverlay": route<{ theme: ThemePreference }, null>()("client", "app", (v) => ({
    theme: themePreference(v.theme),
  })),
  "ui.pending": remoteRoute<undefined, ExtensionDialog[]>()("host", "app", empty),
  "ui.respond": remoteRoute<{ id: string; projectId?: string; value?: string }, boolean>()("host", "app", (v) => ({
    id: str(v.id, "id"),
    value: str(v.value, "value", true),
    projectId: str(v.projectId, "projectId", true),
  })),
  "usage.balances": route<{ provider?: string; refresh?: boolean } | undefined, ProviderBalance[]>()(
    "desktop",
    "app",
    (v) => ({ provider: str(v.provider, "provider", true), refresh: v.refresh === true }),
  ),
  "usage.overview": remoteRoute<
    (UsageFilters & { range?: UsageRange; scope?: "all" | "project" }) | undefined,
    UsageOverview
  >()("forward", "project", (v) => {
    if (v.range === "custom") usageDateBounds(str(v.from, "from"), str(v.to, "to"));
    if (
      v.source !== undefined &&
      (typeof v.source !== "string" || !["all", "canvas", "pixie", "summary"].includes(v.source))
    )
      throw new Error("Invalid usage source");
    return {
      range:
        v.range === "today" || v.range === "7d" || v.range === "30d" || v.range === "all" || v.range === "custom"
          ? v.range
          : "30d",
      scope: v.scope === "all" ? "all" : "project",
      ...(v.projectId !== undefined ? { projectId: str(v.projectId, "projectId") } : {}),
      ...(v.sessionKey !== undefined ? { sessionKey: str(v.sessionKey, "sessionKey") } : {}),
      ...(v.source !== undefined ? { source: v.source } : {}),
      ...(v.range === "custom" ? { from: v.from, to: v.to } : {}),
    };
  }),
  "workspace.directories": remoteRoute<{ path: string }, DirectoryListing>()("forward", "app", pathInput),
  "workspace.open": remoteRoute<{ path: string }, { path: string }>()("forward", "app", pathInput),
  "workspace.read": remoteRoute<{ path: string }, FileDocument>()("forward", "project", pathInput),
  "workspace.resolvePath": remoteRoute<{ session: string; entryId: string; path: string }, string>()(
    "forward",
    "project",
    (v) => ({ session: str(v.session, "session"), entryId: str(v.entryId, "entryId"), path: str(v.path, "path") }),
  ),
  "workspace.readProjectFile": remoteRoute<{ path: string } & FileSourceInput, FileDocument>()(
    "forward",
    "project",
    (v) => ({
      ...pathInput(v),
      ...fileSourceInput(v),
    }),
  ),
  "workspace.projectFiles": remoteRoute<{ paths: string[] } & FileSourceInput, string[]>()(
    "forward",
    "project",
    (v) => {
      if (!Array.isArray(v.paths) || v.paths.length > 256) throw new Error("Expected at most 256 paths");
      return { paths: v.paths.map((path) => str(path, "path")), ...fileSourceInput(v) };
    },
  ),
  "workspace.tree": remoteRoute<{ path?: string } | undefined, FileNode[]>()("forward", "project", (v) => ({
    path: str(v.path, "path", true) ?? "",
  })),
  "workspace.write": remoteRoute<{ path: string; content: string }, FileDocument>()("forward", "project", (v) => ({
    path: str(v.path, "path"),
    content: str(v.content, "content", true) ?? "",
  })),
  "wsl.connect": route<{ distro: string; cwd: string; browse?: boolean }, BootstrapData | { project: ProjectInfo }>()(
    "desktop",
    "app",
    (v) => ({
      distro: str(v.distro, "distro"),
      cwd: v.browse === true ? (str(v.cwd, "cwd", true) ?? "") : str(v.cwd, "cwd"),
      ...(v.browse === true ? { browse: true } : {}),
    }),
  ),
  "wsl.list": route<undefined, WslDistribution[]>()("desktop", "app", empty),
  "wsl.names": route<undefined, string[]>()("desktop", "app", empty),
};

export type ValidatedInput<R extends DesktopRoute> = ReturnType<(typeof desktopRoutes)[R]["validate"]>;
export type RouteRequest<R extends DesktopRoute = DesktopRoute> = {
  [K in R]: { route: K; input: ValidatedInput<K> };
}[R];
export type RoutesFor<T extends (typeof desktopRoutes)[DesktopRoute]["target"]> = {
  [R in DesktopRoute]: (typeof desktopRoutes)[R]["target"] extends T ? R : never;
}[DesktopRoute];
export type RemoteDesktopRoute = {
  [R in DesktopRoute]: (typeof desktopRoutes)[R]["remote"] extends true ? R : never;
}[DesktopRoute];
export type HostRoute = Exclude<DesktopRoute, RoutesFor<"client">>;
export type RouteHandlers = {
  [R in HostRoute]: (
    input: ValidatedInput<R>,
    request: number,
    sessionPath?: string,
  ) => Promise<WireContract<R>["output"]>;
};
export function runsOnHost(request: RouteRequest): request is RouteRequest<HostRoute> {
  return desktopRoutes[request.route].target !== "client";
}
export type ForwardRoute = RoutesFor<"forward">;
export function shouldForward(request: RouteRequest): request is RouteRequest<ForwardRoute> {
  return desktopRoutes[request.route].target === "forward";
}
export function parseRoute<R extends DesktopRoute>(route: R, raw: unknown): RouteRequest<R> {
  // The same key selects the validator and discriminates the result.
  return { route, input: validateRouteInput(route, raw) } as RouteRequest<R>;
}

export function validateRouteInput<R extends DesktopRoute>(
  route: R,
  input: unknown,
): ReturnType<(typeof desktopRoutes)[R]["validate"]>;
export function validateRouteInput(route: DesktopRoute, input: unknown): object {
  if (!Object.hasOwn(desktopRoutes, route)) throw new Error("Unknown desktop route");
  return desktopRoutes[route].validate(input === undefined ? {} : obj(input));
}
