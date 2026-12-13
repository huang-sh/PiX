import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { McpConfigBundle, McpConfigFile, McpScope } from "../../shared/mcp.js";
import { durableWrite } from "../durable-write.js";
import { pixAgentDir } from "../paths.js";
import { bundledCuaDriver } from "./cua-driver.js";
import { mcpConfigSdk } from "./sdk-internals.js";

export const MAX_MCP_CONFIG_BYTES = 256 * 1024;
const emptyConfig = '{\n  "mcpServers": {}\n}\n';
const revision = (text: string) => createHash("sha256").update(text).digest("hex");

function readConfig(path: string): McpConfigFile {
  try {
    const text = readFileSync(path, "utf8");
    return { path, text, revision: revision(text) };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return { path, text: emptyConfig, revision: null };
    throw error;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Config files belong to the session host; connections belong to native sessions. */
export class McpSettings {
  constructor(
    readonly project: string | null,
    readonly agentDir = pixAgentDir(),
    private readonly driver = bundledCuaDriver(),
  ) {}

  private files() {
    return {
      global: readConfig(join(this.agentDir, "mcp.json")),
      project: this.project ? readConfig(join(this.project, ".pi", "mcp.json")) : null,
    };
  }

  private async loaded() {
    const { loadMcpConfig } = await mcpConfigSdk();
    const loaded = loadMcpConfig({
      agentDir: this.agentDir,
      cwd: this.project ?? homedir(),
      projectTrusted: !!this.project,
    });
    // Match Pi's precedence for registered MCP servers, including disabled file entries.
    const driver = this.driver;
    if (driver && !loaded.servers.some(({ name }) => name.replaceAll("-", "_") === driver.name.replaceAll("-", "_")))
      loaded.servers.push(driver);
    return loaded;
  }

  async bundledDriver() {
    if (this.driver && (await this.loaded()).servers.includes(this.driver)) return this.driver;
  }

  async get(): Promise<McpConfigBundle> {
    const loaded = await this.loaded();
    return {
      ...this.files(),
      errors: loaded.errors,
      servers: loaded.servers.map((entry) => ({
        name: entry.name,
        scope:
          entry.scope === "extension" ? "builtin" : entry.override || entry.scope === "project" ? "project" : "global",
        source: entry.override ?? entry.source,
        transport: "url" in entry.config ? "http" : "stdio",
        enabled: entry.config.enabled !== false,
        exposure: entry.config.exposure ?? "codemode",
        oauth:
          "url" in entry.config &&
          !entry.config.auth &&
          !Object.keys(entry.config.headers ?? {}).some((key) => key.toLowerCase() === "authorization"),
      })),
    };
  }

  async save(input: { scope: McpScope; text: string; revision: string | null }): Promise<McpConfigBundle> {
    if (Buffer.byteLength(input.text) > MAX_MCP_CONFIG_BYTES) throw new Error("MCP config exceeds 256 KiB");
    const { validateMcpServerConfig, loadMcpConfig } = await mcpConfigSdk();
    const files = this.files();
    const file = files[input.scope];
    if (!file) throw new Error("Open a project before editing project MCP servers");
    if (file.revision !== input.revision) throw new Error("MCP config changed on disk. Reload it before saving.");
    const parsed: unknown = JSON.parse(input.text.replace(/^\uFEFF/, ""));
    if (!object(parsed) || !object(parsed.mcpServers))
      throw new Error('Expected an object with an "mcpServers" object');
    if (parsed.autoEnableCodemode !== undefined && typeof parsed.autoEnableCodemode !== "boolean")
      throw new Error("autoEnableCodemode must be a boolean");
    const globals = loadMcpConfig({ agentDir: this.agentDir, cwd: homedir(), projectTrusted: false });
    const names = new Map<string, string>();
    for (const [name, raw] of Object.entries(parsed.mcpServers)) {
      let value = raw;
      if (input.scope === "project" && object(raw) && !("command" in raw || "url" in raw || "type" in raw)) {
        if (Object.keys(raw).some((key) => !["enabled", "exposure", "toolExposure"].includes(key)))
          throw new Error(`Server "${name}": a project override can only set enabled, exposure and toolExposure`);
        const base = globals.servers.find((entry) => entry.name === name);
        if (!base) throw new Error(`Server "${name}" needs command or url, or a global server to override`);
        value = { ...base.config, ...raw };
      }
      const config = validateMcpServerConfig(name, value);
      if (typeof config === "string") throw new Error(config);
      if (input.scope === "project" && object(raw) && "url" in raw && "url" in config && config.auth)
        throw new Error("auth is only allowed in the global mcp.json");
      const namespace = name.replaceAll("-", "_");
      const previous = names.get(namespace);
      if (previous) throw new Error(`Server "${name}" conflicts with "${previous}"`);
      names.set(namespace, name);
      if (input.scope === "project") {
        const clash = globals.servers.find(
          (entry) => entry.name !== name && entry.name.replaceAll("-", "_") === namespace,
        );
        if (clash) throw new Error(`Server "${name}" conflicts with global server "${clash.name}"`);
      }
    }
    mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
    if (readConfig(file.path).revision !== input.revision)
      throw new Error("MCP config changed on disk. Reload it before saving.");
    durableWrite(file.path, JSON.stringify(parsed, null, 2) + "\n", 0o600);
    return this.get();
  }

  async connectionOptions(name: string) {
    const loaded = await this.loaded();
    const entry = loaded.servers.find((server) => server.name === name);
    if (!entry) throw new Error(`MCP server "${name}" is not configured`);
    return { entry, agentDir: this.agentDir, cwd: this.project ?? homedir() };
  }
}
