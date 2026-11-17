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
import { usageDateBounds } from "./usage.js";
const obj = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected object payload");
  return value as Record<string, unknown>;
};
const str = (
  value: unknown,
  name: string,
  optional = false,
): string | undefined => {
  if (value === undefined && optional) return undefined;
  if (typeof value !== "string" || (!optional && !value.trim()))
    throw new Error(`${name} must be a non-empty string`);
  return value;
};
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
export function validateRouteInput(
  route: DesktopRoute,
  input: unknown,
): Record<string, unknown> {
  const v = input === undefined ? {} : obj(input);
  switch (route) {
    case "pixie.ensure":
    case "pixie.stop":
    case "pixie.newSession":
    case "pixie.sessions":
    case "pixie.tasks":
    case "pixie.clearHistory":
    case "pixie.reveal":
    case "pixie.reload":
      return {};
    case "pixie.send": {
      const images = v.images === undefined ? undefined : validatePromptImages(v.images);
      if (v.canvas !== undefined && v.canvas !== "headless" && v.canvas !== "live")
        throw new Error("canvas must be headless or live");
      return {
        text: str(v.text, "text", !!images?.length) ?? "",
        ...(images?.length ? { images } : {}),
        provider: str(v.provider, "provider", true),
        modelId: str(v.modelId, "modelId", true),
        thinkingLevel: str(v.thinkingLevel, "thinkingLevel", true),
        ...(v.canvas !== undefined ? { canvas: v.canvas } : {}),
      };
    }
    case "pixie.switchSession":
      return { path: str(v.path, "path") };
    case "pixie.previewPrompt":
      return {
        identity: str(v.identity, "identity", true),
        rules: str(v.rules, "rules", true),
        docs: str(v.docs, "docs", true),
        full: str(v.full, "full", true),
      };
    case "ui.pending":
      return {};
    case "ui.respond":
      return { id: str(v.id, "id"), value: str(v.value, "value", true), projectId: str(v.projectId, "projectId", true) };
    case "wsl.connect":
      return {
        distro: str(v.distro, "distro"),
        cwd: v.browse === true ? str(v.cwd, "cwd", true) ?? "" : str(v.cwd, "cwd"),
        ...(v.browse === true ? { browse: true } : {}),
      };
    case "ssh.connect":
      return {
        host: str(v.host, "host"),
        cwd: str(v.cwd, "cwd"),
        ...(v.browse === true ? { browse: true } : {}),
      };
    case "remote.openProject":
    case "remote.directories":
    case "workspace.directories":
    case "workspace.open":
      return { path: str(v.path, "path") };
    case "remote.deployed":
      return {};
    case "remote.revoke":
      return { id: str(v.id, "id") };
    case "app.openExternal":
      return { url: externalUrl(v.url) };
    case "app.openPath":
      return { path: str(v.path, "path") };
    case "app.openFileLink":
      return { href: str(v.href, "href") };
    case "app.openWith":
      return { path: str(v.path, "path") };
    case "app.openWithApps":
      return { path: str(v.path, "path") };
    case "app.openWithApp":
      return { path: str(v.path, "path"), appId: str(v.appId, "appId") };
    case "app.revealSession":
      return { id: str(v.id, "id"), path: str(v.path, "path") };
    case "app.openProject":
      return { id: str(v.id, "id") };
    case "app.revealLogs":
      return {};
    case "app.forgetProject":
      return { id: str(v.id, "id") };
    case "session.open":
      return { path: str(v.path, "path") };
    case "session.stop":
      return { path: str(v.path, "path"),
        ...(v.projectId === undefined ? {} : { projectId: str(v.projectId, "projectId") }),
      };
    case "session.import":
      return {};
    case "session.rename":
      return { path: str(v.path, "path"), name: str(v.name, "name") };
    case "session.delete":
      return {
        path: str(v.path, "path"),
        // Set when the renderer already collected an in-app confirmation.
        ...(v.confirmed === true ? { confirmed: true } : {}),
        // Set by undo of "create session": refuse to unlink a file that
        // grew message entries behind the journal's back.
        ...(v.pristineOnly === true ? { pristineOnly: true } : {}),
      };
    case "usage.overview": {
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
    }
    case "usage.balances":
      return { provider: str(v.provider, "provider", true), refresh: v.refresh === true };
    case "library.pin":
      return { path: str(v.path, "path"), pinned: v.pinned === true };
    case "library.archiveSession":
      return { path: str(v.path, "path"), archived: v.archived === true };
    case "library.archiveProject":
      return { id: str(v.id, "id"), archived: v.archived === true };
    case "workspace.read":
      return { path: str(v.path, "path") };
    case "workspace.tree":
      return { path: str(v.path, "path", true) ?? "" };
    case "workspace.write":
      return {
        path: str(v.path, "path"),
        content: str(v.content, "content", true) ?? "",
      };
    case "git.diff":
      return { path: str(v.path, "path", true), staged: v.staged === true };
    case "git.switch":
      return { branch: str(v.branch, "branch"), cwd: str(v.cwd, "cwd") };
    case "session.image": {
      const digest = str(v.digest, "digest", true);
      if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid image digest");
      return { session: str(v.session, "session"), entryId: str(v.entryId, "entryId"),
        index: integer(v.index, "index", 0, Number.MAX_SAFE_INTEGER), epoch: str(v.epoch, "epoch", true), digest, thumbnail: v.thumbnail === true };
    }
    case "session.branchWindow": {
      const leafId = str(v.leafId, "leafId", true);
      return { session: str(v.session, "session"), leafId, limit: integer(v.limit, "limit", 1, 500),
        bytes: integer(v.bytes, "bytes", 4 << 20, 64 << 20) };
    }
    case "session.search": {
      return { session: str(v.session, "session"), query: str(v.query, "query") };
    }
    case "session.prompts":
      return { session: str(v.session, "session") };
    case "changes.read":
      return { session: str(v.session, "session"), ref: str(v.ref, "ref") };
    case "shell.run":
      return { command: str(v.command, "command") };
    case "shell.abort":
      return { id: str(v.id, "id") };
    case "terminal.create":
      return {
        cols: integer(v.cols, "cols", 2, 500),
        rows: integer(v.rows, "rows", 1, 200),
      };
    case "terminal.write":
      return {
        id: str(v.id, "id"),
        data: str(v.data, "data", true) ?? "",
      };
    case "terminal.resize":
      return {
        id: str(v.id, "id"),
        cols: integer(v.cols, "cols", 2, 500),
        rows: integer(v.rows, "rows", 1, 200),
      };
    case "terminal.kill":
      return { id: str(v.id, "id") };
    case "settings.update": {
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
      return {
        scope:
          v.scope === "project"
            ? "project"
            : v.scope === "global"
              ? "global"
              : "app",
        patch,
      };
    }
    case "settings.reset":
      return {
        scope:
          v.scope === "project"
            ? "project"
            : v.scope === "global"
              ? "global"
              : "app",
      };
    case "theme.syncOverlay":
      if (v.theme !== "light" && v.theme !== "dark" && v.theme !== "system" && v.theme !== "teal" && v.theme !== "peach" && v.theme !== "paper" && v.theme !== "graphite")
        throw new Error("theme must be light, dark, teal, peach, paper, graphite or system");
      return { theme: v.theme as ThemePreference };
    case "layout.save":
      return { layout: layoutState(v.layout) };
    case "agent.control": {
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
      if (["prompt", "steer", "followUp"].includes(action)) {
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
          action,
          name: str(v.name, "name")!,
          description: str(v.description, "description")!,
          body,
          disableModelInvocation: v.disableModelInvocation === true,
        };
        return action === "createSkill"
          ? { ...skill, scope: v.scope === "project" ? "project" : "user" }
          : { ...skill, path: str(v.path, "path")! };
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
          ...(Array.isArray(v.models) ? { models: v.models.map((value) => {
            const m = obj(value);
            if (m.type !== undefined && !["chat", "image", "classifier"].includes(String(m.type)))
              throw new Error("Invalid model type");
            const base = { provider: str(m.provider, "provider"), id: str(m.id, "id"),
              name: str(m.name, "name"), api: str(m.api, "api"),
              input: Array.isArray(m.input) && m.input.includes("image") ? ["text", "image"] : ["text"], cost: obj(m.cost) };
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
      return { action };
    }
    default:
      return v;
  }
}
