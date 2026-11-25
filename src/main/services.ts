import {
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { debugLog } from "./debug-log.js";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { spawn as spawnPty, type IPty } from "node-pty";
import type {
  AppSettings,
  DirectoryListing,
  FileDocument,
  FileNode,
  GitStatus,
  LayoutState,
  PiSettings,
  ProjectHistory,
  ProjectInfo,
  SessionSummary,
  SettingsBundle,
  ShellResult,
} from "../shared/types.js";
import { projectId, type DesktopEvent } from "../shared/types.js";
import { migrateShortcutOverrides, validateShortcutOverrides } from "../shared/shortcuts.js";
import { normalizeTheme } from "../shared/theme.js";
import { normalizeNodeCardFields } from "../shared/node-card.js";
import { balanceQuery } from "../shared/provider-balances.js";
import { parseSessionJsonl, summarizeSession } from "../shared/session.js";
import { sessionModifiedAt } from "./graph-files.js";
import { fileChangeDir } from "./file-changes.js";
import { graphDir } from "./graph-files.js";
import { isOwnedPixieTranscript, isPixieSessionFile, pixieHistoryWorkspace } from "./pixie-session-files.js";
import { canonicalPath, matchesSessionCwd, pixAgentDir, pixHome, pixSessionDir } from "./paths.js";
import { piSettingsSdk } from "./pi-runtime.js";
/**
 * Parsed JSON memoized by file identity (inode/mtime/size), like the branch
 * sidecars in graph-files.ts. Settings are read on nearly every event, while
 * the pi CLI, the SDK and other PiX processes may rewrite their files at any
 * moment: the stat on every read keeps such a change visible. A cached value
 * is shared by every caller and must be treated as read-only.
 */
const parsedJson = new Map<string, { ino: number; mtimeMs: number; size: number; value: Record<string, unknown> }>();
const PARSED_JSON_LIMIT = 64;
/**
 * Linux stamps a file with the scheduler tick's time, and the pi SDK rewrites
 * its settings in place: two same-length writes inside one tick are identical
 * in inode, mtime and size. A file changed this recently is re-read until
 * that window has certainly passed.
 */
const SETTLED_MS = 20;
export const readJson = <T extends Record<string, unknown>>(p: string): T => {
  let identity: { ino: number; mtimeMs: number; size: number };
  try {
    const { ino, mtimeMs, size } = statSync(p);
    identity = { ino, mtimeMs, size };
  } catch { parsedJson.delete(p); return {} as T; }
  const cached = parsedJson.get(p);
  if (cached && cached.ino === identity.ino && cached.mtimeMs === identity.mtimeMs && cached.size === identity.size
    && Date.now() - identity.mtimeMs > SETTLED_MS) {
    // Most recently used last: a scan over many other files cannot evict one read on every event.
    parsedJson.delete(p);
    parsedJson.set(p, cached);
    return cached.value as T;
  }
  try {
    const value = JSON.parse(readFileSync(p, "utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {} as T;
    parsedJson.delete(p);
    parsedJson.set(p, { ...identity, value: value as Record<string, unknown> });
    while (parsedJson.size > PARSED_JSON_LIMIT) parsedJson.delete(parsedJson.keys().next().value!);
    return value as T;
  } catch {
    // Unreadable or malformed: never cached, so a repaired file is seen at once.
    parsedJson.delete(p);
    return {} as T;
  }
};
const merge = (
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Record<string, unknown> => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    // null is the patch language's "remove this key": settings diffs must
    // encode removals in a form JSON transports keep (see settingsDiff).
    if (v === null) {
      delete out[k];
      continue;
    }
    out[k] =
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      out[k] &&
      typeof out[k] === "object" &&
      !Array.isArray(out[k])
        ? merge(out[k] as Record<string, unknown>, v as Record<string, unknown>)
        : v;
  }
  return out;
};
export const atomic = (p: string, v: unknown) => {
  mkdirSync(dirname(p), { recursive: true });
  const t = `${p}.tmp`;
  parsedJson.delete(p);
  writeFileSync(t, JSON.stringify(v, null, 2) + "\n");
  renameSync(t, p);
};
export const DEFAULT_LAYOUT: LayoutState = {
  version: 4,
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
    renameSync(
      path,
      `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, "")}`,
    );
  } catch (e) { debugLog("services: quarantine corrupt settings", e); }
}
/**
 * One-time bootstrap of a profile: park a corrupt GUI settings file, and on
 * first launch copy an existing pi CLI agent profile — logins, custom models,
 * skills — into the profile's own agent dir so they carry over once.
 */
export function bootstrapPixProfile(home: string) {
  quarantineCorruptSettings(join(home, ".pix", "gui.settings.json"));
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
        flag: "wx", mode: name === "auth.json" ? 0o600 : statSync(path).mode & 0o777,
      });
      renameSync(temp, path);
    } catch (error) { debugLog(`services: migrate ${name} Azure provider`, error); }
    finally {
      if (temp) try { rmSync(temp, { force: true }); }
      catch (error) { debugLog(`services: remove ${name} migration temp file`, error); }
    }
  };
  migrate("auth.json", data => {
    if (!Object.hasOwn(data, oldId)) return false;
    if (!Object.hasOwn(data, newId)) data[newId] = data[oldId];
    delete data[oldId];
    return true;
  });
  migrate("settings.json", data => {
    let changed = false;
    if (data.defaultProvider === oldId) { data.defaultProvider = newId; changed = true; }
    const patterns = data.enabledModels;
    if (Array.isArray(patterns)) {
      const updated = patterns.map((pattern: unknown) =>
        typeof pattern === "string" && pattern.startsWith(`${oldId}/`)
          ? `${newId}/${pattern.slice(oldId.length + 1)}` : pattern);
      if (updated.some((pattern, index) => pattern !== patterns[index])) {
        data.enabledModels = updated;
        changed = true;
      }
    }
    return changed;
  });
  migrate("models.json", data => {
    const providers = data.providers;
    if (!providers || typeof providers !== "object" || Array.isArray(providers)
      || !Object.hasOwn(providers, oldId) || Object.hasOwn(providers, newId)) return false;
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
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max)
      drop(key);
  };
  if (out.language !== "system" && out.language !== "zh-CN" && out.language !== "en")
    drop("language");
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
        ? value as Record<string, unknown> : undefined;
    const pixie = { ...(out.pixie as Record<string, unknown>) };
    if (typeof pixie.systemPrompt === "string") {
      const prompt: Record<string, unknown> = { ...asRecord(pixie.prompt) };
      if (pixie.systemPrompt.trim() && typeof prompt.identity !== "string") prompt.identity = pixie.systemPrompt;
      pixie.prompt = prompt;
    }
    delete pixie.systemPrompt;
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
    const usage = out.usage && typeof out.usage === "object" ? out.usage as Record<string, unknown> : {};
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
      (queries && typeof queries === "object" && !Array.isArray(queries) ? Object.entries(queries) : []).flatMap(([id, value]) => {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) || ["__proto__", "prototype", "constructor"].includes(id)) return [];
        try { return [[id, balanceQuery(value)]]; } catch { return []; }
      }),
    );
    if (unbilled.length || Object.keys(balanceQueries).length) out.usage = {
      ...(unbilled.length ? { unbilledProviders: unbilled } : {}),
      ...(Object.keys(balanceQueries).length ? { balanceQueries } : {}),
    };
    else drop("usage");
  }
  if (out.personas !== undefined) {
    const seen = new Set<string>();
    const personas = (Array.isArray(out.personas) ? out.personas : []).flatMap(item => {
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
    const preamblePersona = raw?.preamblePersona === null ? null
      : typeof raw?.preamblePersona === "string" ? raw.preamblePersona.trim().slice(0, 60) || undefined : undefined;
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

export class SettingsService {
  project: string | null;
  appPath = join(pixHome(), ".pix", "gui.settings.json");
  globalPath = join(pixAgentDir(), "settings.json");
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
    const query = spawnSync(
      "reg",
      ["query", "HKCU\\Software\\PiX", "/v", "installerLanguage"],
      { encoding: "utf8", windowsHide: true },
    );
    if (query.status !== 0) return;
    const lcid = /REG_SZ\s+(\d+)/.exec(query.stdout)?.[1];
    const language = lcid === "2052" ? "zh-CN" : lcid === "1033" ? "en" : null;
    if (!language) return;
    spawnSync(
      "reg",
      ["delete", "HKCU\\Software\\PiX", "/v", "installerLanguage", "/f"],
      { windowsHide: true },
    );
    this.update({ language });
  }
  get projectPath() {
    return this.project ? join(this.project, ".pi", "settings.json") : null;
  }
  bundle(): SettingsBundle {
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
    // Normalize the raw file before the defaults merge, so a dropped key is
    // filled by its default instead of surfacing as undefined.
    const app = merge(
      defaults as unknown as Record<string, unknown>,
      normalizeAppSettings(readJson(this.appPath)),
    ) as unknown as AppSettings;
    const piGlobal = readJson<PiSettings>(this.globalPath),
      piProject = this.project && this.projectPath
        ? readJson<PiSettings>(this.projectPath)
        : {};
    return {
      app,
      piGlobal,
      piProject,
      effective: merge(piGlobal, piProject) as PiSettings,
      paths: {
        app: this.appPath,
        global: this.globalPath,
        project: this.projectPath,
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
  async updatePi(
    scope: "global" | "project",
    patch: Record<string, unknown>,
  ) {
    if (scope === "project" && !this.project)
      throw new Error("Open a project first");
    const { FileSettingsStorage, SettingsManager } = await piSettingsSdk();
    const cwd = this.project ?? join(pixHome(), ".pix");
    const agentDir = pixAgentDir();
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
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            base = parsed as Record<string, unknown>;
        } catch {
          // The probe above already rejects a corrupt file; this guards the
          // tiny window where the file changed between probe and lock.
          throw new Error(
            `The ${scope} settings file changed and is unreadable; retry after fixing it`,
          );
        }
      }
      return JSON.stringify(merge(base, patch), null, 2);
    });
    return this.bundle();
  }
  /** Reset is the remedy a frozen (corrupt) file needs, so it bypasses the save freeze. */
  async resetPi(scope: "global" | "project") {
    if (scope === "project" && !this.project)
      throw new Error("Open a project first");
    const { FileSettingsStorage } = await piSettingsSdk();
    const cwd = this.project ?? join(pixHome(), ".pix");
    new FileSettingsStorage(cwd, pixAgentDir()).withLock(scope, () => "{}");
    return this.bundle();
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
    const recentProjects = [
      record,
      ...this.projectHistory().filter((item) => item.id !== id),
    ];
    this.update({ recentProjects });
    return recentProjects;
  }
  forgetProject(id: string) {
    const recentProjects = this.projectHistory().filter((item) => item.id !== id);
    this.update({ recentProjects });
    return recentProjects;
  }
}
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
export const MAX_BINARY_PREVIEW_BYTES = 20 * 1024 * 1024;
function readBounded(path: string, max: number): { bytes: Buffer; truncated: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, max);
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, bytes, offset, length - offset, offset);
      if (!read) break;
      offset += read;
    }
    return { bytes, truncated: size > max };
  } finally {
    closeSync(fd);
  }
}
export class WorkspaceService {
  root: string | null;
  constructor(p: string | null) {
    this.root = p ? resolve(p) : null;
  }
  setRoot(p: string | null) {
    this.root = p ? resolve(p) : null;
  }
  safe(p: string) {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const target = resolve(root, p),
      r = relative(root, target);
    if (r === ".." || r.startsWith(`..${sep}`))
      throw new Error("Path escapes project");
    const realRoot = realpathSync(root),
      resolved = realpathSync(existsSync(target) ? target : dirname(target)),
      real = relative(realRoot, resolved);
    if (real === ".." || real.startsWith(`..${sep}`))
      throw new Error("Path escapes project through a symbolic link");
    return target;
  }
  tree(p = "") {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const directory = this.safe(p);
    if (!statSync(directory).isDirectory()) throw new Error("Directory not found");
    return readdirSync(directory)
      .sort()
      .flatMap((name): FileNode[] => {
        const entry = join(directory, name);
        let stat;
        try {
          stat = statSync(entry);
        } catch {
          return [];
        }
        const path = relative(root, entry).split(sep).join("/");
        return stat.isDirectory()
          ? [{ name, path, kind: "directory", modified: stat.mtime.toISOString() }]
          : [{ name, path, kind: "file", size: stat.size, modified: stat.mtime.toISOString() }];
      });
  }
  directories(path: string): DirectoryListing {
    const target = realpathSync(resolve(path));
    if (!statSync(target).isDirectory()) throw new Error("Directory not found");
    const entries = readdirSync(target)
      .sort((a, b) => a.localeCompare(b))
      .flatMap((name): FileNode[] => {
        const entry = join(target, name);
        try {
          return statSync(entry).isDirectory()
            ? [{ name, path: entry.split(sep).join("/"), kind: "directory" }]
            : [];
        } catch {
          return [];
        }
      });
    return { path: target.split(sep).join("/"), entries };
  }
  read(p: string): FileDocument {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const a = this.safe(p),
      ext = extname(a).toLowerCase(),
      binaries: Record<string, { mime: string; language: string }> = {
        ".avif": { mime: "image/avif", language: "image" },
        ".bmp": { mime: "image/bmp", language: "image" },
        ".gif": { mime: "image/gif", language: "image" },
        ".ico": { mime: "image/x-icon", language: "image" },
        ".jpeg": { mime: "image/jpeg", language: "image" },
        ".jpg": { mime: "image/jpeg", language: "image" },
        ".pdf": { mime: "application/pdf", language: "pdf" },
        ".png": { mime: "image/png", language: "image" },
        ".svg": { mime: "image/svg+xml", language: "image" },
        ".webp": { mime: "image/webp", language: "image" },
      };
    const binary = binaries[ext];
    if (binary) {
      const { bytes, truncated } = readBounded(a, MAX_BINARY_PREVIEW_BYTES);
      return {
        path: relative(root, a).split(sep).join("/"),
        name: basename(a),
        content: "",
        dataUrl: truncated ? undefined : `data:${binary.mime};base64,${bytes.toString("base64")}`,
        language: binary.language,
        readonly: true,
        truncated,
      };
    }
    const { bytes: s, truncated } = readBounded(a, MAX_PREVIEW_BYTES);
    if (s.includes(0)) throw new Error("Binary file");
    const language: Record<string, string> = {
      ".ts": "typescript",
      ".js": "javascript",
      ".json": "json",
      ".css": "css",
      ".html": "html",
      ".md": "markdown",
      ".py": "python",
      ".rs": "rust",
      ".go": "go",
      ".yml": "yaml",
      ".yaml": "yaml",
    };
    return {
      path: relative(root, a).split(sep).join("/"),
      name: basename(a),
      content: s.toString("utf8"),
      language: language[ext] ?? "text",
      readonly: truncated,
      truncated,
    };
  }
  write(p: string, c: string) {
    const a = this.safe(p);
    writeFileSync(a, c, "utf8");
    return this.read(p);
  }
}
const git = promisify(execFile);
export class GitService {
  root: string | null;
  constructor(p: string | null) {
    this.root = p;
  }
  setRoot(p: string | null) {
    this.root = p;
  }
  async status(): Promise<GitStatus> {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    let stdout: string;
    try {
        ({ stdout } = await git(
          "git",
          [
            "-c",
            `safe.directory=${root}`,
            "status",
            "--porcelain=v1",
            "-b",
          ],
          {
            cwd: root,
            encoding: "utf8",
            windowsHide: true,
          },
        ));
    } catch (error) {
      return {
        available: false,
        ahead: 0,
        behind: 0,
        changes: [],
        clean: true,
        error: String(
          (error as Error & { stderr?: string }).stderr ?? "Not a Git repository",
        ).trim(),
      };
    }
    const lines = stdout
        .split(/\r?\n/)
        .filter(Boolean),
      head = lines.shift() ?? "";
    const changes = lines.map((line) => ({
      path: line.slice(3).split(" -> ").at(-1) ?? line.slice(3),
      status: line.slice(0, 2).trim() || "M",
      staged: (line[0] ?? " ") !== " " && (line[0] ?? " ") !== "?",
    }));
    return {
      available: true,
      branch: head.slice(3).replace(/^(?:No commits yet on |Initial commit on )/, "").split("...")[0]?.split(" [")[0] || "HEAD",
      ahead: Number(head.match(/ahead (\d+)/)?.[1] ?? 0),
      behind: Number(head.match(/behind (\d+)/)?.[1] ?? 0),
      changes,
      clean: changes.length === 0,
    };
  }
  async diff(p?: string, staged = false) {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const a = ["diff", "--no-ext-diff", "--minimal"];
    if (staged) a.push("--cached");
    if (p) a.push("--", p);
    const { stdout } = await git("git", [
      "-c",
      `safe.directory=${root}`,
      ...a,
    ], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
    return stdout || "No changes.";
  }
  async branches(): Promise<string[]> {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const { stdout } = await git("git", ["-c", `safe.directory=${root}`, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/"],
      { cwd: root, encoding: "utf8", windowsHide: true, timeout: 10000 });
    return stdout.trim().split(/\r?\n/).filter(Boolean);
  }
  async switchBranch(branch: string): Promise<GitStatus> {
    const root = this.root;
    if (!root) throw new Error("Open a project first");
    const repository = new GitService(root);
    // Accept exact local branch names, never revision expressions or Git options.
    if (!(await repository.branches()).includes(branch)) throw new Error("Choose an existing local Git branch");
    try {
      await git("git", ["-c", `safe.directory=${root}`, "switch", "--no-guess", "--", branch],
        { cwd: root, encoding: "utf8", windowsHide: true, timeout: 30000 });
    } catch (error) {
      throw new Error(String((error as { stderr?: string }).stderr || (error as Error).message).trim());
    }
    return repository.status();
  }
}
export class ShellService {
  root: string | null;
  running = new Map<string, { kill(): void }>();
  terminals = new Map<string, IPty>();
  terminalRevision = 0;
  /** Like a terminal close warning, this checks child processes, not shell input. */
  async terminalWork() {
    const revision = this.terminalRevision;
    const pids = [...this.terminals.values()].map(terminal => terminal.pid);
    const valid = pids.filter(pid => Number.isSafeInteger(pid) && pid > 0);
    const unknown = pids.length - valid.length;
    if (!valid.length) return { commands: 0, unknown };
    const win = process.platform === "win32";
    const args = win
      ? ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter '" +
        valid.map(pid => `ParentProcessId=${pid}`).join(" OR ") +
        "' | Where-Object { $_.Name -notin @('conhost.exe', 'OpenConsole.exe') } | Select-Object -ExpandProperty ParentProcessId"]
      : ["-A", "-o", "ppid=", "-o", "stat="];
    try {
      const { stdout } = await promisify(execFile)(win ? "powershell.exe" : "ps", args,
        { encoding: "utf8", windowsHide: true, timeout: 1500 });
      if (revision !== this.terminalRevision) return { commands: 0, unknown: this.terminals.size };
      const parents = new Set(stdout.trim().split(/\r?\n/).flatMap(line => {
        const [parent, state] = line.trim().split(/\s+/);
        // Exited background jobs can remain as zombies until the next shell prompt.
        return state?.startsWith("Z") ? [] : [Number(parent)];
      }));
      return { commands: valid.filter(pid => parents.has(pid)).length, unknown };
    } catch { return { commands: 0, unknown: this.terminals.size }; }
  }
  emit: (e: DesktopEvent) => void;
  constructor(p: string | null, emit: (e: DesktopEvent) => void) {
    this.root = p;
    this.emit = emit;
  }
  setRoot(p: string | null) {
    this.closeTerminals();
    this.root = p;
  }
  create(cols: number, rows: number): { id: string } {
    const id = randomUUID();
    const win = process.platform === "win32";
    const executable = win ? "powershell.exe" : process.env.SHELL || "/bin/bash";
    const args = win ? ["-NoProfile"] : [];
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const terminal = spawnPty(executable, args, {
      name: "xterm-256color",
      cwd: this.root ?? undefined,
      env,
      cols,
      rows,
      ...(win ? { useConpty: true } : {}),
    });
    this.terminals.set(id, terminal);
    this.terminalRevision++;
    terminal.onData((data) =>
      this.emit({ type: "terminal", payload: { id, data } }),
    );
    terminal.onExit(({ exitCode }) => {
      this.terminals.delete(id);
      this.terminalRevision++;
      this.emit({ type: "terminal", payload: { id, exitCode } });
    });
    return { id };
  }
  writeTerminal(id: string, data: string) {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new Error("Terminal session not found");
    this.terminalRevision++;
    terminal.write(data);
  }
  resizeTerminal(id: string, cols: number, rows: number) {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new Error("Terminal session not found");
    terminal.resize(cols, rows);
  }
  killTerminal(id: string) {
    const terminal = this.terminals.get(id);
    if (!terminal) return false;
    this.terminals.delete(id);
    this.terminalRevision++;
    terminal.kill();
    return true;
  }
  closeTerminals() {
    for (const id of [...this.terminals.keys()]) this.killTerminal(id);
  }
  run(command: string): Promise<ShellResult> {
    const id = randomUUID(),
      win = process.platform === "win32",
      bin = win ? "powershell.exe" : process.env.SHELL || "/bin/bash",
      args = win
        ? ["-NoLogo", "-NoProfile", "-Command", command]
        : ["-lc", command];
    return new Promise((ok, fail) => {
      const child = spawn(bin, args, {
        cwd: this.root ?? undefined,
        env: process.env,
        windowsHide: true,
        detached: !win,
      });
      let cancelled = false;
      this.running.set(id, { kill() {
        cancelled = true;
        if (!child.pid) return;
        if (win) {
          const result = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true, stdio: "ignore", timeout: 5000 });
          if (result.status !== 0) child.kill();
        } else {
          try { process.kill(-child.pid, "SIGTERM"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        }
      } });
      let output = "",
        truncated = false;
      const add = (c: unknown) => {
        const t = String(c);
        if (output.length < 2e6) output += t.slice(0, 2e6 - output.length);
        else truncated = true;
        this.emit({ type: "shell", payload: { id, chunk: t } });
      };
      child.stdout?.on("data", add);
      child.stderr?.on("data", add);
      child.on("error", fail);
      child.on("close", (code: number | null, signal: string | null) => {
        this.running.delete(id);
        ok({
          id,
          command,
          output,
          exitCode: code,
          cancelled: cancelled || signal !== null,
          truncated,
        });
      });
    });
  }
  abort(id: string) {
    const p = this.running.get(id);
    if (!p) return false;
    p.kill();
    return true;
  }
  dispose() {
    this.closeTerminals();
    for (const process of this.running.values()) process.kill();
    this.running.clear();
  }
}

/** Validates a session path against one project's session directory and returns its realpath. */
export function managedSessionFile(dir: string | null, p: string) {
  if (!dir)
    throw new Error("Open a project first");
  const root = realpathSync(dir);
  const target = realpathSync(resolve(p));
  const path = relative(root, target);
  if (
    !path ||
    isAbsolute(path) ||
    path.startsWith(`..${sep}`) ||
    dirname(path) !== "." ||
    extname(path) !== ".jsonl" || isPixieSessionFile(target)
  )
    throw new Error("Session path escapes the configured session directory");
  return target;
}
export class SessionFiles {
  cwd: string | null;
  dir: string | null;
  readonly dirs: string[];
  constructor(cwd: string | null, dir: string | null, readDirs = dir ? [dir] : []) {
    this.cwd = cwd ? resolve(cwd) : null;
    this.dir = dir ? resolve(dir) : null;
    if (this.dir) mkdirSync(this.dir, { recursive: true });
    this.dirs = [...new Set(readDirs.map(canonicalPath))];
  }
  managed(p: string) {
    for (const dir of this.dirs) {
      try { return managedSessionFile(dir, p); } catch { /* Try the next allowed directory. */ }
    }
    throw new Error("Session path escapes the configured session directories");
  }
  list(): SessionSummary[] {
    return this.dirs.flatMap(dir => this.listDirectory(dir))
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }
  listDirectory(dir: string): SessionSummary[] {
    if (!existsSync(dir)) return [];
    // Rows carry the canonical file so they match registry entries and history
    // rows even when the project is reached through a junction. Rows all name
    // plain files in this one directory, so canonicalizing the directory once
    // spells every row without a realpath per file; reading through the
    // canonical spelling also skips the junction on every stat and read.
    const root = canonicalPath(dir);
    const coordinator = pixieHistoryWorkspace(root);
    let names: string[];
    try { names = readdirSync(root); }
    catch (error) { debugLog("services: session directory scan", error); return []; }
    return names
      .filter((n) => n.endsWith(".jsonl"))
      .flatMap((n) => {
        const p = join(root, n);
        try {
          const s = statSync(p),
            x = parseSessionJsonl(readFileSync(p, "utf8"));
          if (!matchesSessionCwd(this.cwd, x.header?.cwd) || (coordinator && isOwnedPixieTranscript(p, coordinator))) return [];
          return [
            summarizeSession(p, x.header, x.entries, sessionModifiedAt(p, s.mtime.toISOString())),
          ];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }
  read(p: string) {
    return parseSessionJsonl(readFileSync(this.managed(p), "utf8"));
  }
  import(source: string) {
    const dir = this.dir;
    if (!dir) throw new Error("Open a project first");
    const raw = readFileSync(resolve(source), "utf8");
    const x = parseSessionJsonl(raw);
    if (x.header?.type !== "session") throw new Error("Not a Pi session");
    let target = join(
      dir,
      basename(source).replace(/\(1\)(?=\.jsonl$)/, ""),
    );
    if (existsSync(target))
      target = join(dir, `${Date.now()}-${basename(target)}`);
    const lines = raw.split(/\r?\n/),
      i = lines.findIndex((l) => l.trim());
    const h = JSON.parse(lines[i]!);
    h.cwd = this.cwd;
    h.pixOwner = "canvas";
    lines[i] = JSON.stringify(h);
    writeFileSync(target, lines.join("\n").trimEnd() + "\n");
    return target;
  }
  rename(p: string, name: string) {
    this.renameAt(this.managed(p), name);
  }
  /** Renames a session whose path was already validated against its owning directory. */
  renameAt(p: string, name: string) {
    const raw = readFileSync(p, "utf8").trimEnd(),
      entries = parseSessionJsonl(raw).entries;
    writeFileSync(
      p,
      raw +
        "\n" +
        JSON.stringify({
          type: "session_info",
          id: randomUUID().slice(0, 8),
          parentId: entries.at(-1)?.id ?? null,
          timestamp: new Date().toISOString(),
          name: name.replace(/[\r\n]+/g, " ").trim(),
        }) +
        "\n",
    );
  }
  delete(p: string) {
    this.deleteAt(this.managed(p));
  }
  /** Deletes a session whose path was already validated against its owning directory. */
  deleteAt(p: string) {
    unlinkSync(p);
    // The sidecars keep file contents and branch records that nothing can reach
    // once the session file is gone, so they go with it. Cleanup stays
    // best-effort: a locked snapshot must not report a finished deletion as a
    // failure after the session file itself is already unlinked.
    for (const dir of [fileChangeDir(p), graphDir(p)]) {
      try { rmSync(dir, { recursive: true, force: true }); } catch (e) { debugLog("services: sidecar cleanup", e); }
    }
  }
}
/** Read existing history in both layouts; only writeDir receives new sessions. */
export function sessionReadDirs(project: string, writeDir: string): string[] {
  return [...new Set([writeDir, pixSessionDir(project), join(project, ".pi", "sessions")].map(canonicalPath))];
}
export function configuredSessionDir(
  project: string,
  settings: SettingsBundle,
) {
  const v = settings.effective.sessionDir;
  if (typeof v === "string" && v.trim())
    return isAbsolute(v) ? resolve(v) : resolve(project, v);
  return pixSessionDir(project);
}
/**
 * A historical project's session directory for the usage panel's
 * all-projects scope: only sessionDir differs from the bundle in effect,
 * and the project's own settings file wins over the global default.
 */
export function historySessionDir(project: ProjectInfo, bundle: SettingsBundle) {
  const own = readJson<PiSettings>(join(project.path, ".pi", "settings.json")).sessionDir;
  const effective =
    typeof own === "string" && own.trim() ? own : bundle.piGlobal.sessionDir;
  return configuredSessionDir(project.path, {
    ...bundle,
    effective: { ...bundle.effective, sessionDir: effective },
  });
}
