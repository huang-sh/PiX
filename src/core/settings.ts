import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type {
  AppSettings,
  LayoutState,
  PiSettings,
  ProjectHistory,
  ProjectInfo,
  SessionSummary,
  SettingsBundle,
} from "../shared/types.js";
import { projectId } from "../shared/types.js";
import { migrateShortcutOverrides, validateShortcutOverrides } from "../shared/shortcuts.js";
import { normalizeTheme } from "../shared/theme.js";
import { normalizeNodeCardFields } from "../shared/node-card.js";
import { balanceQuery } from "../shared/provider-balances.js";
import { debugLog } from "./debug-log.js";
import { atomic, readJson } from "./json-file.js";
import { pixAgentDir, pixHome } from "./paths.js";
import { piSettingsSdk } from "./agent/sdk-internals.js";

const appSettingsPath = (home = pixHome()) => join(home, ".pix", "gui.settings.json");
const globalSettingsPath = () => join(pixAgentDir(), "settings.json");

const merge = (a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    // null is the patch language's "remove this key": settings diffs must
    // encode removals in a form JSON transports keep (see settingsDiff).
    if (v === null) {
      delete out[k];
      continue;
    }
    out[k] =
      v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])
        ? merge(out[k] as Record<string, unknown>, v as Record<string, unknown>)
        : v;
  }
  return out;
};

export const DEFAULT_LAYOUT: LayoutState = {
  version: 5,
  navigatorPinned: false,
  activityBarPinned: true,
  widths: { navigator: 248, chat: 356, content: 320, settings: 260 },
  collapsed: { navigator: false, chat: true, content: true },
  minimap: false,
  utility: {
    open: false,
    collapsed: false,
    height: 250,
    activeTab: "terminal",
  },
};
/** A settings file is readable only if it parses to a JSON object. */
function readableSettings(path: string): boolean {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
  } catch {
    return false;
  }
}
/**
 * A missing settings file is fine (defaults apply); a corrupt one is parked
 * beside the fresh file as `<name>.corrupt-<timestamp>` so the next write
 * starts clean without silently destroying what was there.
 */
function quarantineCorruptSettings(path: string) {
  if (!existsSync(path) || readableSettings(path)) return;
  try {
    renameSync(path, `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, "")}`);
  } catch (e) {
    debugLog("settings: quarantine corrupt settings", e);
  }
}
/**
 * One-time bootstrap of a profile: park a corrupt GUI settings file, and on
 * first launch copy an existing pi CLI agent profile — logins, custom models,
 * skills — into the profile's own agent dir so they carry over once.
 */
export function bootstrapPixProfile(home: string) {
  quarantineCorruptSettings(appSettingsPath(home));
  const source = join(home, ".pi", "agent");
  const target = join(home, ".pix", "agent");
  if (existsSync(source) && !existsSync(target)) {
    mkdirSync(target, { recursive: true });
    cpSync(source, target, {
      recursive: true,
      force: false,
      // Keep Pi CLI history separate from PiX's session history.
      filter: (src) => basename(src) !== "sessions",
    });
  }
  migrateAzureProvider(target);
}

/** Pi 1.1 renamed the built-in Azure provider, but kept its API ID unchanged. */
function migrateAzureProvider(agentDir: string) {
  const oldId = "azure-openai-responses";
  const newId = "azure";
  const migrate = (name: string, update: (data: Record<string, unknown>) => boolean) => {
    const path = join(agentDir, name);
    if (!existsSync(path)) return;
    let temp: string | undefined;
    try {
      const data = JSON.parse(readFileSync(path, "utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data) || !update(data)) return;
      temp = `${path}.${randomUUID()}.tmp`;
      writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", {
        flag: "wx",
        mode: name === "auth.json" ? 0o600 : statSync(path).mode & 0o777,
      });
      renameSync(temp, path);
    } catch (error) {
      debugLog(`settings: migrate ${name} Azure provider`, error);
    } finally {
      if (temp)
        try {
          rmSync(temp, { force: true });
        } catch (error) {
          debugLog(`settings: remove ${name} migration temp file`, error);
        }
    }
  };
  migrate("auth.json", (data) => {
    if (!Object.hasOwn(data, oldId)) return false;
    if (!Object.hasOwn(data, newId)) data[newId] = data[oldId];
    delete data[oldId];
    return true;
  });
  migrate("settings.json", (data) => {
    let changed = false;
    if (data.defaultProvider === oldId) {
      data.defaultProvider = newId;
      changed = true;
    }
    const patterns = data.enabledModels;
    if (Array.isArray(patterns)) {
      const updated = patterns.map((pattern: unknown) =>
        typeof pattern === "string" && pattern.startsWith(`${oldId}/`)
          ? `${newId}/${pattern.slice(oldId.length + 1)}`
          : pattern,
      );
      if (updated.some((pattern, index) => pattern !== patterns[index])) {
        data.enabledModels = updated;
        changed = true;
      }
    }
    return changed;
  });
  migrate("models.json", (data) => {
    const providers = data.providers;
    if (
      !providers ||
      typeof providers !== "object" ||
      Array.isArray(providers) ||
      !Object.hasOwn(providers, oldId) ||
      Object.hasOwn(providers, newId)
    )
      return false;
    const catalog = providers as Record<string, unknown>;
    catalog[newId] = catalog[oldId];
    delete catalog[oldId];
    return true;
  });
}
/**
 * Value-level fault tolerance for the GUI settings: known keys with a wrong
 * type or out-of-range value are dropped so the defaults apply, while unknown
 * keys (a newer version wrote them) survive untouched. Runs on every read
 * and before every write, so neither a hand-edited file nor a bad patch can
 * push an unusable value into the app.
 */
function normalizeAppSettings(raw: Record<string, unknown>): Record<string, unknown> {
  const out = { ...raw };
  const drop = (key: string) => delete out[key];
  const expectBoolean = (key: string) => {
    if (typeof out[key] !== "boolean") drop(key);
  };
  const expectNumber = (key: string, min: number, max: number) => {
    const value = out[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) drop(key);
  };
  if (out.language !== "system" && out.language !== "zh-CN" && out.language !== "en") drop("language");
  if (out.density !== "comfortable" && out.density !== "compact") drop("density");
  out.theme = normalizeTheme(out.theme);
  if (typeof out.browserHome !== "string" || !out.browserHome) drop("browserHome");
  if (out.lastProject !== undefined && typeof out.lastProject !== "string") drop("lastProject");
  if (out.updateSkippedVersion !== undefined && typeof out.updateSkippedVersion !== "string")
    drop("updateSkippedVersion");
  for (const key of [
    "confirmDestructiveActions",
    "openLastSessionOnStartup",
    "enterToSend",
    "openLinksInApp",
    "closeToTray",
    "preventSleepDuringTasks",
    "keepScreenOnDuringTasks",
    "canvasDotGrid",
    "nodeCardShowCommit",
    "deployModelCredentialsToRemote",
    "experimentalHistory",
  ])
    expectBoolean(key);
  expectNumber("canvasDotGridSpacing", 8, 96);
  expectNumber("canvasDotGridDotSize", 1, 6);
  // The Pixie shortcut id was "assistant" before the rename; carry a saved
  // binding over so the rename never resets the user's customization.
  const shortcuts = out.keyboardShortcuts as Record<string, unknown> | undefined;
  if (shortcuts && shortcuts.assistant !== undefined) {
    const { assistant, ...rest } = shortcuts;
    out.keyboardShortcuts = rest.pixie === undefined ? { ...rest, pixie: assistant } : rest;
  }
  // The Pixie prompt became fully customizable; the old identity-only
  // "systemPrompt" string becomes prompt.identity so the upgrade never
  // resets a saved identity. Only non-blank string sections survive.
  if (out.pixie !== null && typeof out.pixie === "object" && !Array.isArray(out.pixie)) {
    const asRecord = (value: unknown): Record<string, unknown> | undefined =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    const pixie = { ...(out.pixie as Record<string, unknown>) };
    if (typeof pixie.systemPrompt === "string") {
      const prompt: Record<string, unknown> = { ...asRecord(pixie.prompt) };
      if (pixie.systemPrompt.trim() && typeof prompt.identity !== "string") prompt.identity = pixie.systemPrompt;
      pixie.prompt = prompt;
    }
    delete pixie.systemPrompt;
    for (const key of ["sprite", "restoreLastConversation"])
      if (pixie[key] !== undefined && typeof pixie[key] !== "boolean") delete pixie[key];
    if (pixie.defaultModel !== undefined && (typeof pixie.defaultModel !== "string" || !pixie.defaultModel.trim()))
      delete pixie.defaultModel;
    const lastModel = asRecord(pixie.lastModel);
    if (
      !lastModel ||
      typeof lastModel.provider !== "string" ||
      !lastModel.provider.trim() ||
      typeof lastModel.id !== "string" ||
      !lastModel.id.trim()
    )
      delete pixie.lastModel;
    else pixie.lastModel = { provider: lastModel.provider, id: lastModel.id };
    if (
      pixie.lastThinkingLevel !== undefined &&
      (typeof pixie.lastThinkingLevel !== "string" || !pixie.lastThinkingLevel.trim())
    )
      delete pixie.lastThinkingLevel;
    const savedSkills = asRecord(pixie.skills);
    if (savedSkills) {
      const skills: Record<string, unknown> = {};
      if (typeof savedSkills.enabled === "boolean") skills.enabled = savedSkills.enabled;
      if (typeof savedSkills.outputStyle === "string" && savedSkills.outputStyle.trim())
        skills.outputStyle = savedSkills.outputStyle.trim();
      if (Object.keys(skills).length) pixie.skills = skills;
      else delete pixie.skills;
    } else delete pixie.skills;
    const saved = asRecord(pixie.prompt);
    if (saved) {
      const prompt: Record<string, string> = {};
      for (const key of ["identity", "rules", "docs", "full"])
        if (typeof saved[key] === "string" && saved[key]!.trim()) prompt[key] = saved[key] as string;
      if (Object.keys(prompt).length) pixie.prompt = prompt;
      else delete pixie.prompt;
    } else delete pixie.prompt;
    out.pixie = pixie;
  }
  if (out.nodeCardFields !== undefined) out.nodeCardFields = normalizeNodeCardFields(out.nodeCardFields);
  try {
    if (out.keyboardShortcuts !== undefined) out.keyboardShortcuts = migrateShortcutOverrides(out.keyboardShortcuts);
  } catch {
    drop("keyboardShortcuts");
  }
  if (out.usage !== undefined) {
    const usage = out.usage && typeof out.usage === "object" ? (out.usage as Record<string, unknown>) : {};
    const providers = usage.unbilledProviders;
    const unbilled = [
      ...new Set(
        (Array.isArray(providers) ? providers : []).filter(
          (p): p is string => typeof p === "string" && /^[^/\s]+$/u.test(p),
        ),
      ),
    ];
    const queries = usage.balanceQueries;
    const balanceQueries = Object.fromEntries(
      (queries && typeof queries === "object" && !Array.isArray(queries) ? Object.entries(queries) : []).flatMap(
        ([id, value]) => {
          if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) || ["__proto__", "prototype", "constructor"].includes(id))
            return [];
          try {
            return [[id, balanceQuery(value)]];
          } catch {
            return [];
          }
        },
      ),
    );
    if (unbilled.length || Object.keys(balanceQueries).length)
      out.usage = {
        ...(unbilled.length ? { unbilledProviders: unbilled } : {}),
        ...(Object.keys(balanceQueries).length ? { balanceQueries } : {}),
      };
    else drop("usage");
  }
  if (out.personas !== undefined) {
    const seen = new Set<string>();
    const personas = (Array.isArray(out.personas) ? out.personas : []).flatMap((item) => {
      const persona = item as { name?: unknown; text?: unknown };
      if (typeof persona?.name !== "string" || typeof persona?.text !== "string") return [];
      const name = persona.name.trim().slice(0, 60);
      const text = persona.text.slice(0, 100_000);
      if (!name || !text.trim() || seen.has(name)) return [];
      seen.add(name);
      return [{ name, text }];
    });
    if (personas.length) out.personas = personas;
    else drop("personas");
  }
  if (out.promptCustomization !== undefined) {
    const raw = out.promptCustomization as Record<string, unknown>;
    const section = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim() ? value.slice(0, 100_000) : undefined;
    const preamble = section(raw?.preamble);
    const preamblePersona =
      raw?.preamblePersona === null
        ? null
        : typeof raw?.preamblePersona === "string"
          ? raw.preamblePersona.trim().slice(0, 60) || undefined
          : undefined;
    const customization = {
      ...(preamble !== undefined ? { preamble } : {}),
      ...(preamble !== undefined && preamblePersona !== undefined ? { preamblePersona } : {}),
      ...(section(raw?.rules) !== undefined ? { rules: section(raw.rules) } : {}),
      ...(section(raw?.docs) !== undefined ? { docs: section(raw.docs) } : {}),
    };
    if (Object.keys(customization).length) out.promptCustomization = customization;
    else drop("promptCustomization");
  }
  return out;
}

export function readAppSettings(path = appSettingsPath()): AppSettings {
  const defaults: AppSettings = {
    language: "system",
    theme: "light",
    density: "comfortable",
    confirmDestructiveActions: true,
    browserHome: "https://pi.dev",
    openLastSessionOnStartup: false,
    enterToSend: true,
    openLinksInApp: true,
    closeToTray: true,
    preventSleepDuringTasks: true,
    keepScreenOnDuringTasks: false,
    canvasDotGrid: true,
    nodeCardShowCommit: false,
    canvasDotGridSpacing: 24,
    canvasDotGridDotSize: 4,
    deployModelCredentialsToRemote: false,
    experimentalHistory: false,
  };
  // Normalize the raw file before merging so invalid values fall back to defaults.
  return merge(
    defaults as unknown as Record<string, unknown>,
    normalizeAppSettings(readJson(path)),
  ) as unknown as AppSettings;
}

export function readPiGlobalSettings(path = globalSettingsPath()): PiSettings {
  return readJson<PiSettings>(path);
}

export class SettingsService {
  project: string | null;
  appPath = appSettingsPath();
  globalPath = globalSettingsPath();
  constructor(project: string | null) {
    this.project = project ? resolve(project) : null;
  }
  setProject(p: string | null) {
    this.project = p ? resolve(p) : null;
  }
  // The Windows installer records the setup-wizard language under
  // HKCU\Software\PiX. Adopt it once as the interface language; the value is
  // consumed here so later changes in Settings are never overridden.
  applyInstallerLanguage() {
    if (process.platform !== "win32") return;
    const query = spawnSync("reg", ["query", "HKCU\\Software\\PiX", "/v", "installerLanguage"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (query.status !== 0) return;
    const lcid = /REG_SZ\s+(\d+)/.exec(query.stdout)?.[1];
    const language = lcid === "2052" ? "zh-CN" : lcid === "1033" ? "en" : null;
    if (!language) return;
    spawnSync("reg", ["delete", "HKCU\\Software\\PiX", "/v", "installerLanguage", "/f"], { windowsHide: true });
    this.update({ language });
  }
  bundle(project = this.project): SettingsBundle {
    const projectPath = project ? resolve(project, ".pi", "settings.json") : null;
    const piGlobal = readPiGlobalSettings(this.globalPath);
    const piProject = projectPath ? readJson<PiSettings>(projectPath) : {};
    return {
      app: readAppSettings(this.appPath),
      piGlobal,
      piProject,
      effective: merge(piGlobal, piProject) as PiSettings,
      paths: {
        app: this.appPath,
        global: this.globalPath,
        project: projectPath,
      },
    };
  }
  update(patch: Record<string, unknown>) {
    const next = merge(readJson(this.appPath), patch);
    if (Object.hasOwn(patch, "keyboardShortcuts")) {
      validateShortcutOverrides(patch.keyboardShortcuts);
      // This map is a complete set of overrides: merging would resurrect reset bindings.
      next.keyboardShortcuts = patch.keyboardShortcuts;
    }
    // The editor sends a complete snapshot: omitted sections reset to dynamic
    // content, and null provenance must survive the merge's deletion semantics.
    if (Object.hasOwn(patch, "promptCustomization")) next.promptCustomization = patch.promptCustomization;
    // App writes persist only values the app can read back.
    atomic(this.appPath, normalizeAppSettings(next));
    return this.bundle();
  }
  reset() {
    atomic(this.appPath, {});
    return this.bundle();
  }
  /**
   * Pi agent settings files belong to the pi SDK: reads for display stay in
   * bundle(), but writes go through the SDK's own storage so they take the
   * same file lock the CLI uses, a corrupt file freezes saves instead of
   * being overwritten, and loaded values keep the SDK's format migrations.
   */
  async updatePi(scope: "global" | "project", patch: Record<string, unknown>, project = this.project) {
    if (scope === "project" && !project) throw new Error("Open a project first");
    const target = project ? resolve(project) : null;
    const cwd = target ?? join(pixHome(), ".pix");
    const agentDir = pixAgentDir();
    const { FileSettingsStorage, SettingsManager } = await piSettingsSdk();
    // Freeze: a file the SDK cannot load is never overwritten. The user gets
    // the path and can fix it, remove it, or reset it from Settings.
    const probe = SettingsManager.create(cwd, agentDir);
    const loadError = probe.drainErrors().find((e) => e.scope === scope);
    if (loadError)
      throw new Error(
        `The ${scope} settings file at ${loadError.path ?? "?"} is unreadable (${loadError.error.message}); fix or remove it, or reset it in Settings`,
      );
    new FileSettingsStorage(cwd, agentDir).withLock(scope, (current) => {
      let base: Record<string, unknown> = {};
      if (current !== undefined) {
        try {
          const parsed = JSON.parse(current.replace(/^\uFEFF/, ""));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
        } catch {
          // The probe above already rejects a corrupt file; this guards the
          // tiny window where the file changed between probe and lock.
          throw new Error(`The ${scope} settings file changed and is unreadable; retry after fixing it`);
        }
      }
      return JSON.stringify(merge(base, patch), null, 2);
    });
    return this.bundle(target);
  }
  /** Reset is the remedy a frozen (corrupt) file needs, so it bypasses the save freeze. */
  async resetPi(scope: "global" | "project", project = this.project) {
    if (scope === "project" && !project) throw new Error("Open a project first");
    const target = project ? resolve(project) : null;
    const cwd = target ?? join(pixHome(), ".pix");
    const agentDir = pixAgentDir();
    const { FileSettingsStorage } = await piSettingsSdk();
    new FileSettingsStorage(cwd, agentDir).withLock(scope, () => "{}");
    return this.bundle(target);
  }
  layout() {
    return merge(
      DEFAULT_LAYOUT as unknown as Record<string, unknown>,
      (readJson(this.appPath).layout as Record<string, unknown>) ?? {},
    ) as unknown as LayoutState;
  }
  saveLayout(layout: LayoutState) {
    atomic(this.appPath, merge(readJson(this.appPath), { layout }));
  }
  lastProject(p: string) {
    this.update({ lastProject: resolve(p) });
  }
  projectHistory() {
    const value = readJson(this.appPath).recentProjects;
    return Array.isArray(value)
      ? value.filter((item): item is ProjectHistory =>
          Boolean(
            item &&
            typeof item === "object" &&
            typeof (item as ProjectHistory).id === "string" &&
            typeof (item as ProjectHistory).project?.path === "string" &&
            Array.isArray((item as ProjectHistory).sessions),
          ),
        )
      : [];
  }
  rememberProject(project: ProjectInfo, sessions: SessionSummary[]) {
    const id = projectId(project);
    const record: ProjectHistory = {
      id,
      project,
      sessions,
      lastOpened: new Date().toISOString(),
    };
    const recentProjects = [record, ...this.projectHistory().filter((item) => item.id !== id)];
    this.update({ recentProjects });
    return recentProjects;
  }
  forgetProject(id: string) {
    const recentProjects = this.projectHistory().filter((item) => item.id !== id);
    this.update({ recentProjects });
    return recentProjects;
  }
}
