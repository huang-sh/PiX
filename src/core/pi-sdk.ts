/**
 * How canvas sessions and the isolated Pixie worker reach the SDK: loading
 * its module, the services options every session is built from, and the
 * agent profile. Modules the package entry does not export load through
 * ./sdk-internals.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CreateAgentSessionServicesOptions, InlineExtension, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  detectWindowsBash,
  memoizeOnce,
  withDefaultPowershellTool,
  withDetectedBashShell,
} from "./bash-resolution.js";
import { applyBuiltinSkillOverrides, resolveBuiltinSkills } from "./builtin-skills.js";
import { debugLog } from "./debug-log.js";
import { appendOutputStyle, isOutputStyleFile, type OutputStyleSkill } from "./output-style.js";
import { sessionHtmlExporter } from "./sdk-internals.js";

// Re-exported for the session runtime so the SDK boundary stays in this adapter.
export type { CreateAgentSessionServicesOptions, InlineExtension, SessionManager };

// One Git Bash probe per process; later sessions reuse the first result.
const detectBash = memoizeOnce(detectWindowsBash);

export async function piSdkVersion(): Promise<string> {
  const { VERSION } = await import("@earendil-works/pi-coding-agent");
  return VERSION;
}

/** The SDK module. Built-in MCP config, credentials and logs use Pi's process-wide profile. */
export async function loadPiSdk(agentDir: string): Promise<any> {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  return import("@earendil-works/pi-coding-agent");
}

/** Shared SDK services for canvas sessions and the isolated Pixie worker. */
export function sessionServicesOptions(pi: any, cwd: string, agentDir: string, openExternal: (url: string) => Promise<void>, projectTrusted = true): CreateAgentSessionServicesOptions {
  // Pi's bash tool otherwise only finds Git Bash under Program Files or
  // directly on PATH; derive it from git.exe so custom install roots
  // (e.g. D:\software\Git) get a POSIX shell without user setup. The
  // powershell tool joins the active default set the same way — PiX's own
  // or a migrated pi CLI config — on Windows only; Pi resolves the
  // executable itself when the tool runs.
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const settingsManager = withDefaultPowershellTool(
    withDetectedBashShell(
      pi.SettingsManager.create(cwd, agentDir, { projectTrusted }),
      detectBash(),
    ),
  );
  // One loader pass resolves skills before the append-system prompt, so
  // this holder already holds the opted-in list when the output style
  // injection reads it. Fresh per services instance, so session and
  // session-less services never share stale skills.
  const outputStyleSkills: OutputStyleSkill[] = [];
  return {
    cwd,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      extensionFactories: [
        { name: "codemode", builtin: true, factory: pi.createCodemodeExtension() },
        { name: "mcp", builtin: true, factory: pi.createMcpExtension({
          openUrl: (url: string) => { void openExternal(url).catch(error => debugLog("mcp: open sign-in URL", error)); },
        }) },
        { name: "tool-search", builtin: true, factory: pi.createToolSearchExtension() },
      ] as InlineExtension[],
      additionalExtensionPaths: [],
      // Built-in skills load as plain markdown via the same layout
      // resolution (extraResources skills/ beside the app or server);
      // pi ranks them below user skills, so same-named user copies win.
      additionalSkillPaths: resolveBuiltinSkills(moduleDir),
      // The manual-only overrides for those read-only files are applied
      // here. Re-read on every invocation: reload() and new loaders call
      // this closure again, so a toggled built-in takes effect without
      // recreating services.
      skillsOverride: (base) => {
        const resolved = applyBuiltinSkillOverrides(moduleDir, base);
        outputStyleSkills.length = 0;
        outputStyleSkills.push(
          ...resolved.skills.filter((skill) => isOutputStyleFile(String(skill.filePath))),
        );
        return resolved;
      },
      // File links are an app convention shared by every output style.
      // Reload re-runs both closures, so a saved style switch takes effect
      // like the other pi settings.
      appendSystemPromptOverride: (base: string[]) =>
        appendOutputStyle(base, outputStyleSkills, settingsManager),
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
      const key = (credential as { type?: string; key?: unknown } | null);
      if (key?.type === "api_key" && typeof key.key === "string" && key.key)
        keys[provider] = key.key;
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
