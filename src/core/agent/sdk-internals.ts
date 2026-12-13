import { join } from "node:path";
import type { McpConnectionTest } from "../../shared/mcp.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Tool } from "@earendil-works/pi-ai";
import type {
  AgentSessionRuntimeDiagnostic,
  BuildSystemPromptOptions,
  ContextEditEntry,
  DefaultProjectTrust,
  LoadExtensionsResult,
  LoadedMcpConfig,
  McpServerConfig,
  McpServerEntry,
  ProjectTrustContext,
  ProjectTrustStore,
  SessionEntry,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

export type { McpServerEntry };

/**
 * The SDK modules behind its package entry. `pi-coding-agent` exports only
 * the entry and the RPC bundle, so everything else is loaded by file URL
 * relative to that entry. This is the one place that knows those paths: an
 * SDK upgrade has a single file to check, and every loader names the members
 * its callers rely on. The entry is resolved when a loader first runs, so a
 * process that never loads one, such as the Electron main bundle, never
 * needs the package within reach.
 */
const internal = (path: string) => import(new URL(path, import.meta.resolve("@earendil-works/pi-coding-agent")).href);

export const piCliEntry = () => new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent"));

export function piCliArgumentParser(): Promise<{
  parseArgs(args: string[]): { session?: string; sessionDir?: string; unknownFlags: Map<string, boolean | string> };
}> {
  return internal("./cli/args.js");
}

export function piSlashCommands(): Promise<{ BUILTIN_SLASH_COMMANDS: Array<{ name: string; description: string }> }> {
  return internal("./core/slash-commands.js");
}

export const piChangelog = () => new URL("../CHANGELOG.md", import.meta.resolve("@earendil-works/pi-coding-agent"));

export function piSettingsSchema(): Promise<{
  SettingsSchema: Tool["parameters"] & { properties: Record<string, { description?: string; default?: unknown }> };
}> {
  return internal("./core/settings-schema.js");
}

export function piSessionSharing(): Promise<{
  shareSession(context: Record<string, unknown>): Promise<void>;
}> {
  return internal("./modes/interactive/session-share.js");
}

export function piBugReporting(): Promise<{
  reportBug(context: Record<string, unknown>, hint?: string): Promise<void>;
}> {
  return internal("./modes/interactive/bug-report.js");
}

export function piKeybindings(): Promise<{ KeybindingsManager: { create(agentDir: string): unknown } }> {
  return internal("./core/keybindings.js");
}

/** The SDK's settings surface the settings service writes through. */
interface PiSettingsSdk {
  FileSettingsStorage: new (
    cwd: string,
    agentDir: string,
  ) => {
    withLock: (scope: "global" | "project", fn: (current: string | undefined) => string | undefined) => void;
  };
  SettingsManager: {
    create: (
      cwd: string,
      agentDir: string,
    ) => {
      drainErrors: () => Array<{
        scope: "global" | "project";
        path?: string;
        error: Error;
      }>;
    };
  };
}

/**
 * Load settings storage only for writes. FileSettingsStorage is not
 * re-exported by the SDK's package entry.
 */
export function piSettingsSdk(): Promise<PiSettingsSdk> {
  return internal("./core/settings-manager.js");
}

/** Settings-file diagnostics the CLI reports next to a session's startup warnings. */
export function settingsDiagnostics(): Promise<{
  collectSettingsDiagnostics(settingsManager: SettingsManager): AgentSessionRuntimeDiagnostic[];
}> {
  return internal("./core/settings-diagnostics.js");
}

/** The CLI's project-trust decision, global extension decisions included. */
export function projectTrustPolicy(): Promise<{
  resolveProjectTrusted(options: {
    cwd: string;
    trustStore: ProjectTrustStore;
    trustOverride?: boolean;
    defaultProjectTrust?: DefaultProjectTrust;
    extensionsResult?: LoadExtensionsResult;
    projectTrustContext: ProjectTrustContext;
    onExtensionError?: (message: string) => void;
  }): Promise<boolean>;
}> {
  return internal("./core/project-trust.js");
}

/** The TUI's standalone HTML exporter. */
export function sessionHtmlExporter(): Promise<{
  exportSessionToHtml(manager: SessionManager, state?: undefined, options?: { outputPath?: string }): Promise<string>;
}> {
  return internal("./core/export-html/index.js");
}

/** Pi's per-entry context projector, which preserves native edit and message semantics. */
export function contextEntryProjector(): Promise<{
  projectContextEntry(entry: SessionEntry, edit: ContextEditEntry | undefined): AgentMessage[];
}> {
  return internal("./core/session-manager.js");
}

interface FileOperations {
  read: Set<string>;
  written: Set<string>;
  edited: Set<string>;
}

/** Compaction's file-operation collectors, shared with branch summarization. */
export function compactionFileOps(): Promise<{
  createFileOps(): FileOperations;
  extractFileOpsFromMessage(message: AgentMessage, fileOps: FileOperations): void;
  computeFileLists(fileOps: FileOperations): { readFiles: string[]; modifiedFiles: string[] };
  formatFileOperations(readFiles: string[], modifiedFiles: string[]): string;
}> {
  return internal("./core/compaction/utils.js");
}

/** The path rules the SDK's own read, edit and write tools resolve input with. */
export function toolPathUtils(): Promise<{
  resolveToCwd(filePath: string, cwd: string): string;
}> {
  return internal("./core/tools/path-utils.js");
}

/** Paths to the documentation shipped with the active SDK installation. */
export function piPackagePaths(): Promise<{
  getReadmePath(): string;
  getDocsPath(): string;
  getExamplesPath(): string;
}> {
  return internal("./config.js");
}

/** The section builder behind the SDK's system prompt. */
export function systemPromptBuilder(): Promise<{
  buildSystemPromptSections(input: BuildSystemPromptOptions): Record<string, string>;
  buildSystemPromptState(input: BuildSystemPromptOptions): { content: string; sections?: Record<string, string> };
  buildSystemPrompt(input: BuildSystemPromptOptions): string;
}> {
  return internal("./core/system-prompt.js");
}

/** Native MCP parsing and validation, shared with the session extension. */
export async function mcpConfigSdk(): Promise<{
  loadMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }): LoadedMcpConfig;
  validateMcpServerConfig(name: string, raw: unknown): McpServerConfig | string;
}> {
  const [config, servers] = await Promise.all([
    internal("./extensions/mcp/config.js"),
    internal("./core/mcp-servers.js"),
  ]);
  return { loadMcpConfig: config.loadMcpConfig, validateMcpServerConfig: servers.validateMcpServerConfig };
}

interface McpConnectionOptions {
  agentDir: string;
  cwd: string;
  entry: McpServerEntry;
  providerToken?: (provider: string) => Promise<string | undefined>;
}

async function mcpConnection(options: McpConnectionOptions) {
  const [runtime, storage] = await Promise.all([
    internal("./extensions/mcp/runtime.js"),
    internal("./core/auth-storage.js"),
  ]);
  const credentials = new runtime.McpOAuthCredentialStore(
    new storage.FileAuthStorageBackend(join(options.agentDir, "mcp-auth.json")),
    options.agentDir,
  );
  const connection = new runtime.McpServerConnection({
    ...options,
    credentials,
    createTransport: runtime.createDefaultTransport,
    onTools: () => {},
  });
  return { runtime, credentials, connection };
}

/** A disposable connection test; live sessions keep their own connections. */
export async function testMcpConnection(options: McpConnectionOptions): Promise<McpConnectionTest> {
  if (options.entry.config.enabled === false) return { kind: "disabled" };
  const { connection } = await mcpConnection(options);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void connection.close();
  }, 15_000);
  try {
    await connection.getClient();
    return {
      kind: "connected",
      tools: connection.tools.map((tool: { name: string; description?: string }) => ({
        name: tool.name,
        description: tool.description ?? "",
      })),
      resources: connection.hasResources,
    };
  } catch (error) {
    return {
      kind: connection.state === "needs-auth" ? "needs-auth" : "failed",
      message: timedOut
        ? "MCP connection test timed out after 15 seconds"
        : (connection.error ?? (error instanceof Error ? error.message : String(error))),
    };
  } finally {
    clearTimeout(timer);
    await connection.close();
  }
}

/** OAuth uses the same private credential store as the session's MCP extension. */
export async function loginMcpServer(
  options: McpConnectionOptions & {
    signal: AbortSignal;
    showAuthorizationUrl(url: URL): void;
    promptForRedirectUrl(signal: AbortSignal): Promise<string | undefined>;
  },
): Promise<void> {
  const { runtime, credentials, connection } = await mcpConnection(options);
  try {
    if (!connection.oauthUrl) throw new Error("This MCP server does not use OAuth");
    // The server may advertise its authorization metadata only in its 401 challenge.
    const stop = () => void connection.close();
    const timer = setTimeout(stop, 15_000);
    options.signal.addEventListener("abort", stop, { once: true });
    try {
      await connection.getClient().catch(() => {});
    } finally {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", stop);
    }
    await runtime.signInMcpServer({
      serverUrl: connection.oauthUrl,
      store: credentials.forServer(options.entry.name, connection.oauthUrl),
      settings: connection.oauthSettings(),
      challenge: connection.challenge,
      signal: options.signal,
      prompt: {
        showAuthorizationUrl: options.showAuthorizationUrl,
        promptForRedirectUrl: options.promptForRedirectUrl,
      },
    });
  } finally {
    await connection.close();
  }
}

export async function logoutMcpServer(options: McpConnectionOptions): Promise<void> {
  const { credentials, connection } = await mcpConnection(options);
  try {
    if (!connection.oauthUrl) throw new Error("This MCP server does not use OAuth");
    credentials.remove(options.entry.name, connection.oauthUrl);
  } finally {
    await connection.close();
  }
}
