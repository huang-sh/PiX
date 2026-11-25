import type { BootstrapData, DeployedWorkspace } from "./desktop-routes.js";
import type { HostConnectionState } from "./host-protocol.js";
import type { MemoryRead, ProjectMemoryIndex } from "./pixie-prompt.js";
import type { ProviderBalance } from "./provider-balances.js";
import type { UsageFilters, UsageRange, UsageOverview } from "./usage.js";
import type { AgentControl, BrokerModel, DirectoryListing, ExtensionDialog, FileDocument, FileNode, GitStatus, ImageReference,
  PixiePromptCustomization, PixieTaskRow, ProjectGroup, ProjectInfo, PromptImage, SessionHistoryWindow, SessionSnapshot,
  SessionSummary, SettingsBundle, ShellResult, TerminalSession, WslDistribution } from "./types.js";
type SettingsScope = "app" | "project" | "global";
type LibraryResult = { sessions?: SessionSummary[]; projects: ProjectGroup[] };

import type {
  CustomModelInput,
  CustomModelsInput,
  CustomProviderInput,
  DesktopRoute,
  LayoutState,
  PanelId,
  PromptOverrideInput,
} from "./types.js";
import { CUSTOM_MODEL_APIS, PANEL_IDS, UTILITY_TABS } from "./types.js";
import { INSTALLABLE_PACKAGE_SOURCES } from "./extensions.js";
import { validatePromptImages } from "./images.js";
import { MAX_SKILL_BYTES } from "./skills.js";
import type { ThemePreference } from "./theme.js";
import type { GraphRequestStatus } from "./request-status.js";
import { usageDateBounds } from "./usage.js";
const obj = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected object payload");
  return value as Record<string, unknown>;
};
function str(value: unknown, name: string): string;
function str(value: unknown, name: string, optional: boolean): string | undefined;
function str(
  value: unknown,
  name: string,
  optional = false,
): string | undefined {
  if (value === undefined && optional) return undefined;
  if (typeof value !== "string" || (!optional && !value.trim()))
    throw new Error(`${name} must be a non-empty string`);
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
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`${name} must be a finite number`);
  return value;
};
const booleanField = (value: unknown, name: string): boolean => {
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
  return value;
};
const objectField = (value: unknown, name: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${name} must be an object`);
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
  if (new Set(models.map(model => model.modelId)).size !== models.length)
    throw new Error("Duplicate model IDs");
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
  for (const panel of PANEL_IDS)
    collapsedState[panel] = booleanField(collapsed[panel], `collapsed.${panel}`);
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
  if (widths.pixie !== undefined) {
    const width = numberField(widths.pixie, "widths.pixie");
    if (width <= 0) throw new Error("widths.pixie must be positive");
    layout.widths.pixie = width;
  }
  if (v.version !== undefined) layout.version = numberField(v.version, "version");
  if (v.activityBarPinned !== undefined)
    layout.activityBarPinned = booleanField(v.activityBarPinned, "activityBarPinned");
  if (v.navigatorPinned !== undefined)
    layout.navigatorPinned = booleanField(v.navigatorPinned, "navigatorPinned");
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
    const width = numberField(size.width, "pixieSize.width"), height = numberField(size.height, "pixieSize.height");
    if (width <= 0 || height <= 0) throw new Error("pixieSize dimensions must be positive");
    layout.pixieSize = { width, height };
  }
  if (v.branchOrders !== undefined) {
    const orders = objectField(v.branchOrders, "branchOrders");
    for (const [branch, entries] of Object.entries(orders)) {
      if (!Array.isArray(entries))
        throw new Error(`branchOrders.${branch} must be an array of [nodeId, order] pairs`);
      layout.branchOrders ??= {};
      layout.branchOrders[branch] = entries.map((entry) => {
        if (!Array.isArray(entry) || entry.length !== 2 ||
            typeof entry[0] !== "string" || !Number.isFinite(entry[1]))
          throw new Error(`branchOrders.${branch} must contain [nodeId, order] pairs`);
        return [entry[0], entry[1] as number];
      });
    }
  }
  return layout;
};
type Payload = Record<string, unknown>;
const empty = () => ({});
const pathInput = (v: Payload) => ({ path: str(v.path, "path") });
const idInput = (v: Payload) => ({ id: str(v.id, "id") });

function brokerCost(value: unknown): BrokerModel["cost"] {
  const cost = obj(value);
  const rates = (row: Payload) => ({
    input: numberField(row.input ?? 0, "input"), output: numberField(row.output ?? 0, "output"),
    cacheRead: numberField(row.cacheRead ?? 0, "cacheRead"), cacheWrite: numberField(row.cacheWrite ?? 0, "cacheWrite"),
  });
  if (cost.tiers === undefined) return rates(cost);
  if (!Array.isArray(cost.tiers)) throw new Error("Invalid model cost tiers");
  return { ...rates(cost), tiers: cost.tiers.map(value => {
    const tier = obj(value);
    return { ...rates(tier), inputTokensAbove: numberField(tier.inputTokensAbove, "inputTokensAbove") };
  }) };
}

function controlInput(v: Payload): AgentControl {
  const action = str(v.action, "action")!;
  if (action === "archiveConversation" || action === "abortConversationArchive")
    return { action, graphId: str(v.graphId, "graphId") };
  if (action === "getModels")
    return { action, ...(v.allTypes === undefined ? {} : { allTypes: booleanField(v.allTypes, "allTypes") }) };
  if (action === "deleteNode")
    return { action, nodeId: str(v.nodeId, "nodeId"), graphId: str(v.graphId, "graphId") };
  if (action === "exportBranchSession") {
    if (v.direction !== undefined && v.direction !== "ancestors" && v.direction !== "descendants")
      throw new Error("Invalid export direction");
    return { action, nodeId: str(v.nodeId, "nodeId"), graphId: str(v.graphId, "graphId"), direction: v.direction };
  }
  if (action === "promptAt") {
    const requestId = str(v.requestId, "requestId")!;
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(requestId)) throw new Error("Invalid request ID");
    const images = v.images === undefined ? undefined : validatePromptImages(v.images);
    return { action, requestId, nodeId: v.nodeId === null ? null : str(v.nodeId, "nodeId"),
      ...(v.forceFork !== undefined ? { forceFork: booleanField(v.forceFork, "forceFork") } : {}),
      ...(v.requireEmptySession !== undefined ? { requireEmptySession: booleanField(v.requireEmptySession, "requireEmptySession") } : {}),
      text: str(v.text, "text", !!images?.length) ?? "", ...(images?.length ? { images } : {}),
      provider: str(v.provider, "provider", true), modelId: str(v.modelId, "modelId", true),
      thinkingLevel: str(v.thinkingLevel, "thinkingLevel", true),
      ...(v.promptOverride !== undefined ? { promptOverride: promptOverrideInput(v.promptOverride) } : {}) };
  }
  if (action === "branchAbort") return { action, branchId: str(v.branchId, "branchId"), runId: str(v.runId, "runId") };
  const queueTarget = () => v.graphId !== undefined || v.branchId !== undefined || v.runId !== undefined
    ? { graphId: str(v.graphId, "graphId"), branchId: str(v.branchId, "branchId"), runId: str(v.runId, "runId") } : {};
  if (action === "clearQueue") return { action, ...queueTarget() };
  if (action === "updateQueuedMessage") {
    if (v.operation === "edit") {
      if (typeof v.text !== "string") throw new Error("text must be a string");
      return { action, id: str(v.id, "id"), operation: v.operation, text: v.text, ...queueTarget() };
    }
    if (v.operation !== "steer" && v.operation !== "remove") throw new Error("Invalid queued message operation");
    return { action, id: str(v.id, "id"), operation: v.operation, ...queueTarget() };
  }
  if (action === "prompt" || action === "steer" || action === "followUp") {
    const images = v.images === undefined ? undefined : validatePromptImages(v.images);
    return { action, text: str(v.text, "text", !!images?.length) ?? "", ...(images?.length ? { images } : {}),
      ...(action === "prompt" ? {} : queueTarget()) };
  }
  if (action === "setModel")
    return {
      action,
      provider: str(v.provider, "provider"),
      modelId: str(v.modelId, "modelId"),
      persist: v.persist === true,
    };
  if (action === "addCustomModel" || action === "updateCustomModel")
    return { action, ...customModelInput(v) };
  if (action === "addCustomModels")
    return { action, ...customModelsInput(v) };
  if (action === "discoverModels")
    return { action, ...customProviderInput(v) };
  if (action === "setThinking")
    return { action, level: str(v.level, "level") };
  if (action === "setQueueMode")
    return {
      action,
      kind: v.kind === "followUp" ? "followUp" : "steering",
      mode: v.mode === "all" ? "all" : "one-at-a-time",
    };
  if (action === "compact")
    return {
      action,
      instructions: str(v.instructions, "instructions", true),
    };
  if (action === "setAutoCompaction" || action === "setAutoRetry")
    return { action, enabled: v.enabled === true };
  if (action === "bash")
    return {
      action,
      command: str(v.command, "command"),
      excludeFromContext: v.excludeFromContext === true,
    };
  if (action === "exportHtml")
    return { action, outputPath: str(v.outputPath, "outputPath", true) };
  if (action === "setName") return { action, name: str(v.name, "name") };
  if (action === "setTools")
    return {
      action,
      names: Array.isArray(v.names)
        ? v.names.filter((x) => typeof x === "string")
        : [],
    };
  if (action === "getSkills" || action === "getExtensions")
    return { action, reload: v.reload === true };
  if (action === "installExtension" || action === "removeExtension") {
    const source = str(v.source, "source")!;
    if (!INSTALLABLE_PACKAGE_SOURCES.includes(source))
      throw new Error("Source is not an installable recommended extension");
    return { action, source };
  }
  if (action === "getSkill" || action === "deleteSkill")
    return { action, path: str(v.path, "path") };
  if (action === "setSkillManualOnly")
    return { action, path: str(v.path, "path"), manualOnly: v.manualOnly === true };
  if (action === "createSkill" || action === "updateSkill") {
    const body = str(v.body, "body")!;
    if (new TextEncoder().encode(body).length > MAX_SKILL_BYTES)
      throw new Error("body exceeds the skill size limit");
    const skill = {
      name: str(v.name, "name")!,
      description: str(v.description, "description")!,
      body,
      disableModelInvocation: v.disableModelInvocation === true,
    };
    return action === "createSkill"
      ? { action, ...skill, scope: v.scope === "project" ? "project" : "user" }
      : { action, ...skill, path: str(v.path, "path") };
  }
  if (action === "importSkill") {
    const content = str(v.content, "content")!;
    if (new TextEncoder().encode(content).length > MAX_SKILL_BYTES)
      throw new Error("content exceeds the skill size limit");
    return {
      action,
      scope: v.scope === "project" ? "project" : "user",
      name: str(v.name, "name")!,
      content,
    };
  }
  if (action === "loginApiKey")
    return {
      action,
      provider: str(v.provider, "provider"),
      apiKey: str(v.apiKey, "apiKey"),
    };
  if (action === "loginOAuth")
    return {
      action,
      provider: str(v.provider, "provider"),
      method: v.method === "device-code" ? "device-code" : "browser",
    };
  if (action === "logout")
    return { action, provider: str(v.provider, "provider") };
  if (action === "setBrokerProviders")
    return {
      action,
      providers: Array.isArray(v.providers)
        ? v.providers.map((x) => str(x, "provider"))
        : [],
      ...(Array.isArray(v.models) ? { models: v.models.map((value): BrokerModel => {
        const m = obj(value);
        if (m.type !== undefined && !["chat", "image", "classifier"].includes(String(m.type)))
          throw new Error("Invalid model type");
        const input: BrokerModel["input"] = Array.isArray(m.input) && m.input.includes("image") ? ["text", "image"] : ["text"];
        const base = { provider: str(m.provider, "provider"), id: str(m.id, "id"),
          name: str(m.name, "name"), api: str(m.api, "api"),
          input, cost: brokerCost(m.cost) };
        if (m.type === "image") return { ...base, type: "image", output: Array.isArray(m.output) && m.output.includes("text") ? ["text", "image"] : ["image"] };
        if (m.type === "classifier") return { ...base, type: "classifier", contextWindow: integer(m.contextWindow, "contextWindow", 1, Number.MAX_SAFE_INTEGER) };
        return {
          ...base,
          reasoning: m.reasoning === true,
          thinkingLevelMap: m.thinkingLevelMap === undefined ? undefined : obj(m.thinkingLevelMap),
          contextWindow: integer(m.contextWindow, "contextWindow", 1, Number.MAX_SAFE_INTEGER),
          maxTokens: integer(m.maxTokens, "maxTokens", 1, Number.MAX_SAFE_INTEGER),
        };
      }) } : {}),
    };
  if (action === "setLabel")
    return {
      action,
      entryId: str(v.entryId, "entryId"),
      label: str(v.label, "label", true),
    };
  if (action === "setPromptOverride") {
    return { action, ...promptOverrideInput(v) };
  }
  if (action === "setPromptCustomization") {
    const section = (value: unknown): string | undefined => {
      const text = typeof value === "string" ? value.trim() && value : undefined;
      return text || undefined;
    };
    const c = v.customization && typeof v.customization === "object" && !Array.isArray(v.customization)
      ? v.customization as Record<string, unknown> : {};
    const customization = {
      ...(section(c.preamble) !== undefined ? { preamble: section(c.preamble)! } : {}),
      ...(section(c.rules) !== undefined ? { rules: section(c.rules)! } : {}),
      ...(section(c.docs) !== undefined ? { docs: section(c.docs)! } : {}),
    };
    return { action, customization };
  }
  if (action === "systemPromptPreview")
    return { action };
  if (action === "navigateTree" || action === "fork")
    return { action, entryId: str(v.entryId, "entryId") };
  switch (action) {
    case "abort": case "getState": case "refreshModels": case "cycleModel": case "getThinkingLevels":
    case "cycleThinking": case "abortRetry": case "abortBash": case "abortCompaction": case "stats":
    case "commands": case "getTools": case "getProviders": case "getCustomModels": case "exportJsonl":
    case "newSession": case "clone": case "reload":
      return { action };
    default: throw new Error("Unknown agent control action");
  }
}

type RouteScope = "app" | "project" | "localProject";
function settingsScope(scope: unknown): SettingsScope {
  return scope === "project" || scope === "global" ? scope : "app";
}

declare const wire: unique symbol;
function defineRoute<const Remote extends boolean>(remote: Remote) {
  return <Input, Output>() => <const T extends "client" | "desktop" | "host" | "forward", V extends (v: Payload) => object>(
    target: T, scope: RouteScope, validate: V,
  ): { target: T; scope: RouteScope; validate: V; remote: Remote; [wire]?: { input: Input; output: Output } } =>
    ({ target, scope, validate, remote });
}
const route = defineRoute(false);
// Running on the local host does not grant access through the remote workspace protocol.
const remoteRoute = defineRoute(true);
export type WireContract<R extends DesktopRoute> = NonNullable<typeof desktopRoutes[R][typeof wire]>;

export const desktopRoutes = {
  "agent.control": remoteRoute<AgentControl, unknown>()("forward", "app", controlInput),
  "app.bootstrap": route<undefined, BootstrapData>()("desktop", "app", empty),
  "app.forgetProject": route<{ id: string }, ProjectGroup[]>()("desktop", "app", idInput),
  "app.hostRestart": route<{ id: string; force: boolean }, { stopped: boolean }>()("client", "app", v => ({ id: str(v.id, "id"), force: booleanField(v.force, "force") })),
  "app.hostStatus": route<undefined, HostConnectionState>()("client", "app", empty),
  "app.openExternal": route<{ url: string }, { ok: boolean }>()("desktop", "app", (v) => {
    return { url: externalUrl(v.url) };
  }),
  "app.openFileLink": route<{ href: string }, void>()("desktop", "app", (v) => {
    return { href: str(v.href, "href") };
  }),
  "app.openPath": route<{ path: string }, void>()("desktop", "app", pathInput),
  "app.openProject": route<{ id: string }, BootstrapData>()("desktop", "app", idInput),
  "app.openWith": route<{ path: string }, void>()("desktop", "app", pathInput),
  "app.openWithApp": route<{ path: string; appId: string }, void>()("desktop", "app", (v) => {
    return { path: str(v.path, "path"), appId: str(v.appId, "appId") };
  }),
  "app.openWithApps": route<{ path: string }, { id: string; name: string }[]>()("desktop", "app", pathInput),
  "app.pickProject": route<undefined, BootstrapData | null>()("desktop", "app", empty),
  "app.quit": route<undefined, { ok: boolean }>()("desktop", "app", empty),
  "app.revealLogs": route<undefined, { ok: boolean } | void>()("desktop", "app", empty),
  "app.revealSession": route<{ id: string; path: string }, void>()("desktop", "app", (v) => {
    return { id: str(v.id, "id"), path: str(v.path, "path") };
  }),
  "canvas.respond": route<{ id: string; result?: unknown; error?: string }, { ok: boolean }>()("client", "app", v => ({ id: str(v.id, "id"), result: v.result, error: str(v.error, "error", true) })),
  "changes.read": remoteRoute<{ session: string; ref: string }, string>()("forward", "project", (v) => {
    return { session: str(v.session, "session"), ref: str(v.ref, "ref") };
  }),
  "git.branches": remoteRoute<undefined, string[]>()("forward", "project", empty),
  "git.diff": remoteRoute<{ path?: string; staged?: boolean } | undefined, string>()("forward", "project", (v) => {
    return { path: str(v.path, "path", true), staged: v.staged === true };
  }),
  "git.status": remoteRoute<undefined, GitStatus>()("forward", "project", empty),
  "git.switch": remoteRoute<{ cwd: string; branch: string }, GitStatus>()("forward", "project", (v) => {
    return { branch: str(v.branch, "branch"), cwd: str(v.cwd, "cwd") };
  }),
  "layout.save": route<{ layout: LayoutState }, { ok: boolean }>()("desktop", "app", (v) => {
    return { layout: layoutState(v.layout) };
  }),
  "library.archiveProject": route<{ id: string; archived: boolean }, LibraryResult>()("desktop", "app", (v) => {
    return { id: str(v.id, "id"), archived: v.archived === true };
  }),
  "library.archiveSession": route<{ path: string; archived: boolean }, LibraryResult>()("desktop", "app", (v) => {
    return { path: str(v.path, "path"), archived: v.archived === true };
  }),
  "library.pin": route<{ path: string; pinned: boolean }, LibraryResult>()("desktop", "app", (v) => {
    return { path: str(v.path, "path"), pinned: v.pinned === true };
  }),
  "memory.indexes": remoteRoute<undefined, ProjectMemoryIndex[]>()("forward", "localProject", empty),
  "memory.read": remoteRoute<MemoryRead, string>()("forward", "localProject", (v) => {
    return { path: str(v.path, "path"), ...(v.column === undefined ? {} : { column: integer(v.column, "column", 1, Number.MAX_SAFE_INTEGER) }),
      offset: v.offset === undefined ? 1 : integer(v.offset, "offset", 1, Number.MAX_SAFE_INTEGER),
      limit: v.limit === undefined ? 2000 : integer(v.limit, "limit", 1, Number.MAX_SAFE_INTEGER) };
  }),
  "pixie.clearHistory": route<undefined, SessionSnapshot | { cancelled: true }>()("desktop", "app", empty),
  "pixie.ensure": route<{ prewarm?: boolean } | undefined, SessionSnapshot>()("host", "app", (v) => {
    return { prewarm: v.prewarm === true };
  }),
  "pixie.newSession": route<undefined, SessionSnapshot>()("host", "app", empty),
  "pixie.previewPrompt": route<PixiePromptCustomization | undefined, { text: string }>()("desktop", "app", (v) => {
    return {
      identity: str(v.identity, "identity", true),
      rules: str(v.rules, "rules", true),
      docs: str(v.docs, "docs", true),
      full: str(v.full, "full", true),
    };
  }),
  "pixie.reload": route<undefined, void>()("desktop", "app", empty),
  "pixie.reveal": route<undefined, void>()("desktop", "app", empty),
  "pixie.send": route<({ text: string; images?: PromptImage[] } | { text?: string; images: PromptImage[] }) & {
      expectedSessionId?: string;
      provider?: string; modelId?: string; thinkingLevel?: string;
      /** live drives the desktop's visible canvas; headless addresses the host's sessions directly. */
      canvas?: "headless" | "live";
    }, SessionSnapshot>()("host", "app", (v) => {
    const images = v.images === undefined ? undefined : validatePromptImages(v.images);
    if (v.canvas !== undefined && v.canvas !== "headless" && v.canvas !== "live")
      throw new Error("canvas must be headless or live");
    return {
      text: str(v.text, "text", !!images?.length) ?? "",
      ...(v.expectedSessionId !== undefined ? { expectedSessionId: str(v.expectedSessionId, "expectedSessionId") } : {}),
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
  "pixie.tasks": route<{ conversationId: string } | undefined, { tasks: PixieTaskRow[] }>()("host", "app", v =>
    ({ conversationId: v.conversationId === undefined ? undefined : str(v.conversationId, "conversationId") })),
  "remote.cancel": route<undefined, { cancelled: boolean }>()("desktop", "app", empty),
  "remote.deployed": route<undefined, DeployedWorkspace[]>()("desktop", "app", empty),
  "remote.directories": route<{ path: string }, DirectoryListing>()("desktop", "app", pathInput),
  "remote.disconnect": route<undefined, BootstrapData>()("desktop", "app", empty),
  "remote.openProject": route<{ path: string }, BootstrapData>()("desktop", "app", pathInput),
  "remote.revoke": route<{ id: string }, { revoked: string[] }>()("desktop", "app", idInput),
  "session.branchWindow": remoteRoute<{ session: string; leafId?: string; limit: number; bytes: number; cold?: true }, SessionHistoryWindow>()("forward", "app", (v) => {
    const leafId = str(v.leafId, "leafId", true);
    return { session: str(v.session, "session"), leafId, limit: integer(v.limit, "limit", 1, 500),
      bytes: integer(v.bytes, "bytes", 4 << 20, 64 << 20), ...(v.cold === true ? { cold: true as const } : {}) };
  }),
  "session.delete": remoteRoute<{ path: string; confirmed?: boolean; pristineOnly?: boolean }, { sessions: SessionSummary[]; cancelled?: true; skipped?: true }>()("forward", "project", (v) => {
    return {
      path: str(v.path, "path"),
      // Set when the renderer already collected an in-app confirmation.
      ...(v.confirmed === true ? { confirmed: true } : {}),
      // Set by undo of "create session": refuse to unlink a file that
      // grew message entries behind the journal's back.
      ...(v.pristineOnly === true ? { pristineOnly: true } : {}),
    };
  }),
  "session.image": route<ImageReference & { thumbnail?: boolean }, PromptImage>()("desktop", "app", (v) => {
    const digest = str(v.digest, "digest", true);
    if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid image digest");
    return { session: str(v.session, "session"), entryId: str(v.entryId, "entryId"),
      index: integer(v.index, "index", 0, Number.MAX_SAFE_INTEGER), epoch: str(v.epoch, "epoch", true), digest, thumbnail: v.thumbnail === true };
  }),
  "session.import": route<undefined, { imported: string; sessions: SessionSummary[] } | null>()("desktop", "project", empty),
  "session.list": remoteRoute<undefined, SessionSummary[]>()("forward", "project", empty),
  "session.open": remoteRoute<{ path: string; projectOnly?: boolean }, SessionSnapshot>()("forward", "project", (v) => {
    return { path: str(v.path, "path"), ...(v.projectOnly === true ? { projectOnly: true } : {}) };
  }),
  "session.prepare": remoteRoute<{ path: string }, { path: string }>()("forward", "localProject", pathInput),
  "session.requestStatus": remoteRoute<{ session: string; requestId: string }, GraphRequestStatus | undefined>()("forward", "localProject", v => ({
    session: str(v.session, "session"), requestId: str(v.requestId, "requestId"),
  })),
  "session.prompts": remoteRoute<{ session: string }, { prompts: string[] }>()("forward", "app", (v) => {
    return { session: str(v.session, "session") };
  }),
  "session.rename": remoteRoute<{ path: string; name: string }, { sessions: SessionSummary[]; current?: SessionSnapshot }>()("forward", "project", (v) => {
    return { path: str(v.path, "path"), name: str(v.name, "name") };
  }),
  "session.search": remoteRoute<{ session: string; query: string }, { nodeIds: string[] }>()("forward", "app", (v) => {
    return { session: str(v.session, "session"), query: str(v.query, "query") };
  }),
  "session.snapshot": remoteRoute<undefined, SessionSnapshot | undefined>()("forward", "app", empty),
  "session.stop": remoteRoute<{ path: string; projectId?: string }, { stopped: boolean }>()("host", "app", (v) => {
    return { path: str(v.path, "path"),
      ...(v.projectId === undefined ? {} : { projectId: str(v.projectId, "projectId") }),
    };
  }),
  "settings.get": remoteRoute<undefined, SettingsBundle>()("forward", "app", empty),
  "settings.reset": remoteRoute<{ scope: SettingsScope }, SettingsBundle>()("forward", "app", v => ({ scope: settingsScope(v.scope) })),
  "settings.update": remoteRoute<{ scope: SettingsScope; patch: Record<string, unknown> }, SettingsBundle>()("forward", "app", (v) => {
    const patch = obj(v.patch);
    if (Object.hasOwn(patch, "conversationArchive")) {
      if (v.scope !== "global") throw new Error("conversationArchive is a global setting");
      if (patch.conversationArchive != null) {
        const archive = obj(patch.conversationArchive);
        if (archive.enabled != null && typeof archive.enabled !== "boolean")
          throw new Error("conversationArchive.enabled must be boolean");
        if (archive.model != null && (typeof archive.model !== "string" ||
            (archive.model !== "session" && !/^[^/\s]+\/\S+$/.test(archive.model))))
          throw new Error("conversationArchive.model must be session or provider/modelId");
      }
    }
    if (v.scope !== "project" && v.scope !== "global" && Object.hasOwn(patch, "theme") &&
        patch.theme !== "light" && patch.theme !== "dark" && patch.theme !== "system" && patch.theme !== "teal" && patch.theme !== "peach" && patch.theme !== "paper" && patch.theme !== "graphite")
      throw new Error("theme must be light, dark, teal, peach, paper, graphite or system");
    return { scope: settingsScope(v.scope), patch };
  }),
  "shell.abort": remoteRoute<{ id: string }, { aborted: boolean }>()("forward", "project", idInput),
  "shell.run": remoteRoute<{ command: string; confirmed?: boolean }, ShellResult>()("forward", "project", (v) => {
    return {
      command: str(v.command, "command"),
      // The desktop's decision, for a host that has nobody to ask.
      ...(v.confirmed === true ? { confirmed: true } : {}),
    };
  }),
  "ssh.connect": route<{ host: string; cwd: string; browse?: boolean }, BootstrapData | { project: ProjectInfo }>()("desktop", "app", (v) => {
    return {
      host: str(v.host, "host"),
      cwd: str(v.cwd, "cwd"),
      ...(v.browse === true ? { browse: true } : {}),
    };
  }),
  "ssh.list": route<undefined, string[]>()("desktop", "app", empty),
  "terminal.create": remoteRoute<{ cols: number; rows: number }, TerminalSession>()("forward", "project", (v) => {
    return {
      cols: integer(v.cols, "cols", 2, 500),
      rows: integer(v.rows, "rows", 1, 200),
    };
  }),
  "terminal.kill": remoteRoute<{ id: string }, { killed: boolean }>()("forward", "project", idInput),
  "terminal.resize": remoteRoute<{ id: string; cols: number; rows: number }, { ok: boolean }>()("forward", "project", (v) => {
    return {
      id: str(v.id, "id"),
      cols: integer(v.cols, "cols", 2, 500),
      rows: integer(v.rows, "rows", 1, 200),
    };
  }),
  "terminal.write": remoteRoute<{ id: string; data: string }, { ok: boolean }>()("forward", "project", (v) => {
    return {
      id: str(v.id, "id"),
      data: str(v.data, "data", true) ?? "",
    };
  }),
  "theme.syncOverlay": route<{ theme: ThemePreference }, null>()("client", "app", (v) => {
    if (v.theme !== "light" && v.theme !== "dark" && v.theme !== "system" && v.theme !== "teal" && v.theme !== "peach" && v.theme !== "paper" && v.theme !== "graphite")
      throw new Error("theme must be light, dark, teal, peach, paper, graphite or system");
    return { theme: v.theme as ThemePreference };
  }),
  "ui.pending": remoteRoute<undefined, ExtensionDialog[]>()("host", "app", empty),
  "ui.respond": remoteRoute<{ id: string; projectId?: string; value?: string }, boolean>()("host", "app", (v) => {
    return { id: str(v.id, "id"), value: str(v.value, "value", true), projectId: str(v.projectId, "projectId", true) };
  }),
  "usage.balances": route<{ provider?: string; refresh?: boolean } | undefined, ProviderBalance[]>()("desktop", "app", (v) => {
    return { provider: str(v.provider, "provider", true), refresh: v.refresh === true };
  }),
  "usage.overview": remoteRoute<(UsageFilters & { range?: UsageRange; scope?: "all" | "project" }) | undefined, UsageOverview>()("forward", "project", (v) => {
    if (v.range === "custom") usageDateBounds(str(v.from, "from"), str(v.to, "to"));
    if (v.source !== undefined && (typeof v.source !== "string" || !["all", "canvas", "pixie", "summary"].includes(v.source)))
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
  "workspace.tree": remoteRoute<{ path?: string } | undefined, FileNode[]>()("forward", "project", (v) => {
    return { path: str(v.path, "path", true) ?? "" };
  }),
  "workspace.write": remoteRoute<{ path: string; content: string }, FileDocument>()("forward", "project", (v) => {
    return {
      path: str(v.path, "path"),
      content: str(v.content, "content", true) ?? "",
    };
  }),
  "wsl.connect": route<{ distro: string; cwd: string; browse?: boolean }, BootstrapData | { project: ProjectInfo }>()("desktop", "app", (v) => {
    return {
      distro: str(v.distro, "distro"),
      cwd: v.browse === true ? str(v.cwd, "cwd", true) ?? "" : str(v.cwd, "cwd"),
      ...(v.browse === true ? { browse: true } : {}),
    };
  }),
  "wsl.disconnect": route<undefined, BootstrapData>()("desktop", "app", empty),
  "wsl.list": route<undefined, WslDistribution[]>()("desktop", "app", empty),
  "wsl.names": route<undefined, string[]>()("desktop", "app", empty),
};

export type ValidatedInput<R extends DesktopRoute> = ReturnType<typeof desktopRoutes[R]["validate"]>;
export type RouteRequest<R extends DesktopRoute = DesktopRoute> = {
  [K in R]: { route: K; input: ValidatedInput<K> }
}[R];
export type RoutesFor<T extends typeof desktopRoutes[DesktopRoute]["target"]> = {
  [R in DesktopRoute]: typeof desktopRoutes[R]["target"] extends T ? R : never
}[DesktopRoute];
export type RemoteDesktopRoute = {
  [R in DesktopRoute]: typeof desktopRoutes[R]["remote"] extends true ? R : never
}[DesktopRoute];
export type HostRoute = Exclude<DesktopRoute, RoutesFor<"client">>;
export type RouteHandlers = {
  [R in HostRoute]: (input: ValidatedInput<R>, request: number, sessionPath?: string) => Promise<WireContract<R>["output"]>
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

export function validateRouteInput<R extends DesktopRoute>(route: R, input: unknown): ReturnType<typeof desktopRoutes[R]["validate"]>;
export function validateRouteInput(route: DesktopRoute, input: unknown): object {
  if (!Object.hasOwn(desktopRoutes, route)) throw new Error("Unknown desktop route");
  return desktopRoutes[route].validate(input === undefined ? {} : obj(input));
}
