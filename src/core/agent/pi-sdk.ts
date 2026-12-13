/**
 * How canvas sessions and the isolated Pixie worker reach the SDK: loading
 * its module, the services options every session is built from, and the
 * agent profile. Modules the package entry does not export load through
 * ./sdk-internals.
 */
import { readFileSync } from "node:fs";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { coreDir, pixAgentDir } from "../paths.js";
import type {
  CreateAgentSessionServicesOptions,
  InlineExtension,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { detectWindowsBash, memoizeOnce, withDefaultPowershellTool, withDetectedBashShell } from "./bash-resolution.js";
import { isBundledSkillPath, resolveBuiltinSkills } from "./builtin-skills.js";
import { McpSettings } from "./mcp-settings.js";
import { debugLog } from "../debug-log.js";
import {
  appendOutputStyle,
  isOutputStyleFile,
  type OutputStyleSettings,
  type OutputStyleSkill,
} from "./output-style.js";
import { piSettingsSchema, sessionHtmlExporter, toolPathUtils } from "./sdk-internals.js";
import type { PixieReadInput, PixieReadResult } from "../../shared/pixie-tools.js";
import { archiveReadPath } from "../pixie/project-memory.js";
import { readSessionJsonl } from "../session/read-jsonl.js";
import { applySkillOverrides } from "./skill-preferences.js";
import { SkillControls } from "./skill-controls.js";
import { MANAGE_SKILLS_TOOL } from "../../shared/skills.js";
import { skillControlInput } from "../../shared/contracts.js";

// Re-exported for the session runtime so the SDK boundary stays in this adapter.
export type { CreateAgentSessionServicesOptions, InlineExtension, SessionManager };

// One Git Bash probe per process; later sessions reuse the first result.
const detectBash = memoizeOnce(detectWindowsBash);

export async function piSdkVersion(): Promise<string> {
  const { VERSION } = await import("@earendil-works/pi-coding-agent");
  return VERSION;
}

/** Read a project-host file with the SDK's paging and file-format handling. */
export async function readProjectFile(
  cwd: string,
  input: PixieReadInput,
  signal?: AbortSignal,
): Promise<PixieReadResult> {
  const { createReadTool } = await import("@earendil-works/pi-coding-agent");
  const { resolveToCwd } = await toolPathUtils();
  const path = await archiveReadPath(resolveToCwd(input.path, cwd));
  if (input.format === "jsonl") return readSessionJsonl(path, input, signal);
  return createReadTool(cwd).execute("pixie-memory-read", { ...input, path });
}

/** The SDK module. Built-in MCP config, credentials and logs use Pi's process-wide profile. */
export async function loadPiSdk(agentDir: string): Promise<any> {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  return import("@earendil-works/pi-coding-agent");
}

/** Local CLI services share PiX credentials without opening a second session writer. */
export async function cliServices(cwd: string) {
  const pi = await loadPiSdk(pixAgentDir());
  const defaultTrust = pi.SettingsManager.create(cwd, pixAgentDir(), {
    projectTrusted: false,
  }).getDefaultProjectTrust();
  const trusted = new pi.ProjectTrustStore(pixAgentDir()).get(cwd) ?? defaultTrust === "always";
  return pi.createAgentSessionServices(
    sessionServicesOptions(pi, cwd, pixAgentDir(), async () => {}, trusted),
  ) as Promise<import("@earendil-works/pi-coding-agent").AgentSessionServices>;
}

export async function setCliProjectTrust(cwd: string, trusted: boolean) {
  const pi = await loadPiSdk(pixAgentDir());
  new pi.ProjectTrustStore(pixAgentDir()).set(cwd, trusted);
}

export async function validateCliSettings(patch: Record<string, unknown>) {
  const withoutRemovals = (value: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(value)
        .filter(([, value]) => value !== null)
        .map(([key, value]) => [
          key,
          value && typeof value === "object" && !Array.isArray(value)
            ? withoutRemovals(value as Record<string, unknown>)
            : value,
        ]),
    );
  const { SettingsSchema } = await piSettingsSchema();
  validateToolArguments(
    { name: "settings", description: "Pi settings", parameters: SettingsSchema },
    {
      type: "toolCall",
      id: "settings",
      name: "settings",
      arguments: withoutRemovals(patch) as Parameters<typeof validateToolArguments>[1]["arguments"],
    },
  );
}

export async function cliModelScope(
  services: import("@earendil-works/pi-coding-agent").AgentSessionServices,
): Promise<import("@earendil-works/pi-coding-agent").ScopedModel[]> {
  const pi = await loadPiSdk(services.agentDir);
  await services.settingsManager.reload();
  const patterns = services.settingsManager.getEnabledModels();
  if (patterns?.length)
    return (await pi.resolveModelScopeWithDiagnostics(patterns, services.modelRuntime)).scopedModels;
  return (await services.modelRuntime.getAvailable()).map((model) => ({ model }));
}

/** Native sharing reads a disposable export, never a graph owned by the Host. */
export async function openCliExport(cwd: string, path: string) {
  const pi = await loadPiSdk(pixAgentDir());
  return pi.createAgentSession({
    ...(await cliServices(cwd)),
    sessionManager: pi.SessionManager.open(path),
  }) as Promise<import("@earendil-works/pi-coding-agent").CreateAgentSessionResult>;
}

export interface SessionResourcePolicy {
  skillsEnabled?: boolean;
  skillOwner?: "canvas" | "pixie";
  outputStyleSettings?: OutputStyleSettings;
}

/** Shared SDK services for canvas sessions and the isolated Pixie worker. */
export function sessionServicesOptions(
  pi: any,
  cwd: string,
  agentDir: string,
  openExternal: (url: string) => Promise<void>,
  projectTrusted = true,
  resourcePolicy?: SessionResourcePolicy,
): CreateAgentSessionServicesOptions {
  // Pi's bash tool otherwise only finds Git Bash under Program Files or
  // directly on PATH; derive it from git.exe so custom install roots
  // (e.g. D:\software\Git) get a POSIX shell without user setup. The
  // powershell tool joins the active default set the same way — PiX's own
  // or a migrated pi CLI config — on Windows only; Pi resolves the
  // executable itself when the tool runs.
  const moduleDir = coreDir();
  const settingsManager = withDefaultPowershellTool(
    withDetectedBashShell(pi.SettingsManager.create(cwd, agentDir, { projectTrusted }), detectBash()),
  );
  // One loader pass resolves skills before the append-system prompt, so
  // this holder already holds the opted-in list when the output style
  // injection reads it. Fresh per services instance, so session and
  // session-less services never share stale skills.
  const skillsEnabled = resourcePolicy?.skillsEnabled !== false;
  const owner = resourcePolicy?.skillOwner ?? "canvas";
  const outputStyleSkills: OutputStyleSkill[] = [];
  let cuaEnabled = false;
  const mcp = pi.createMcpExtension({
    openUrl: (url: string) => {
      void openExternal(url).catch((error) => debugLog("mcp: open sign-in URL", error));
    },
  });
  return {
    cwd,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      extensionFactories: [
        {
          name: "skill-management",
          builtin: true,
          factory: (api) => {
            api.registerTool({
              ...MANAGE_SKILLS_TOOL,
              label: "Manage own skills",
              executionMode: "sequential",
              async execute(_id, input, _signal, _onUpdate, ctx) {
                const controls = await createSkillControls(owner, cwd, ctx.isProjectTrusted(), agentDir);
                const result = await controls.run(skillControlInput(input));
                return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
              },
            });
          },
        },
        { name: "codemode", builtin: true, factory: pi.createCodemodeExtension() },
        {
          name: "mcp",
          builtin: true,
          factory: async (api) => {
            // Pi loads extensions before skills on both startup and reload.
            const driver =
              owner === "canvas"
                ? await new McpSettings(settingsManager.isProjectTrusted() ? cwd : null, agentDir).bundledDriver()
                : undefined;
            cuaEnabled = !!driver;
            if (driver) api.registerMcpServer(driver.name, driver.config);
            return mcp(api);
          },
        },
        { name: "tool-search", builtin: true, factory: pi.createToolSearchExtension() },
      ] as InlineExtension[],
      additionalExtensionPaths: [],
      noSkills: !skillsEnabled,
      // Built-in skills load as plain markdown via the same layout
      // resolution (extraResources skills/ beside the app or server);
      // pi ranks them below user skills, so same-named user copies win.
      additionalSkillPaths: skillsEnabled ? resolveBuiltinSkills(moduleDir) : [],
      // The manual-only overrides for those read-only files are applied
      // here. Re-read on every invocation: reload() and new loaders call
      // this closure again, so a toggled built-in takes effect without
      // recreating services. Disabled means an empty final catalog too:
      // package, temporary and extension-provided skills must not leak in.
      skillsOverride: (base) => {
        const resolved = skillsEnabled
          ? applySkillOverrides(moduleDir, base, owner)
          : { skills: [], diagnostics: base.diagnostics };
        if (!cuaEnabled)
          resolved.skills = resolved.skills.filter(
            (skill) => skill.name !== "cua-driver" || !isBundledSkillPath(moduleDir, skill.filePath),
          );
        outputStyleSkills.length = 0;
        outputStyleSkills.push(...resolved.skills.filter((skill) => isOutputStyleFile(String(skill.filePath))));
        return resolved;
      },
      // File links are an app convention shared by every output style.
      // Reload re-runs both closures, so a saved style switch takes effect
      // like the other pi settings.
      appendSystemPromptOverride: (base: string[]) =>
        appendOutputStyle(base, outputStyleSkills, resourcePolicy?.outputStyleSettings ?? settingsManager),
    },
  };
}

/**
 * This machine's stored API keys, for deployment to a remote host the user
 * opted in. OAuth credentials stay put: they are bound to this desktop.
 */
export function storedApiKeys(agentDir: string): Record<string, string> {
  try {
    const stored = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>;
    const keys: Record<string, string> = {};
    for (const [provider, credential] of Object.entries(stored)) {
      const key = credential as { type?: string; key?: unknown } | null;
      if (key?.type === "api_key" && typeof key.key === "string" && key.key) keys[provider] = key.key;
    }
    return keys;
  } catch {
    return {};
  }
}

/** A session file as standalone HTML, without starting an agent or an extension. */
export async function exportSessionHtml(manager: SessionManager, outputPath: string): Promise<string> {
  const { exportSessionToHtml } = await sessionHtmlExporter();
  return exportSessionToHtml(manager, undefined, { outputPath });
}

export async function createSkillControls(
  owner: "canvas" | "pixie",
  cwd: string,
  projectTrusted = true,
  agentDir = pixAgentDir(),
) {
  const pi = await loadPiSdk(agentDir);
  const services = await pi.createAgentSessionServices(
    sessionServicesOptions(pi, cwd, agentDir, async () => {}, projectTrusted, { skillOwner: owner }),
  );
  return new SkillControls({
    owner,
    pi: async () => pi,
    agentDir: () => agentDir,
    cwd: () => (owner === "pixie" ? null : cwd),
    session: () => undefined,
    modelServices: () => services,
    ensureModelServices: async () => {},
  });
}
