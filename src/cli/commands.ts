import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { APP_COMMANDS } from "../shared/commands.js";
import { agentMessageContent } from "../shared/agent-stream.js";
import type { AgentControl, RawSessionEntry, SessionSnapshot, SettingsBundle } from "../shared/types.js";
import type { HostClient } from "../host/client.js";
import { piChangelog, piSettingsSchema } from "../core/agent/sdk-internals.js";
import { setCliProjectTrust, validateCliSettings } from "../core/agent/pi-sdk.js";

export const CLI_COMMANDS = [
  ...APP_COMMANDS.filter((command) => command.source === "builtin"),
  { name: "bug", description: "Report a bug using Pi's native report dialog" },
  { name: "sessions", description: "Search and resume a project session" },
  { name: "node", description: "Continue from a node ID, or root" },
  { name: "stop", description: "Stop this terminal's task" },
  { name: "theme", description: "Choose the light or dark Pi theme" },
  { name: "help", description: "Commands and keyboard shortcuts" },
  { name: "exit", description: "Detach; accepted tasks continue in the Host" },
  { name: "sdk", description: "Open the full native Pi CLI; quit to return to PiX" },
];

export interface CommandView {
  client: Pick<HostClient, "invoke">;
  cwd: string;
  snapshot: SessionSnapshot;
  node: string | null;
  notice(message: string): void;
  select(
    title: string,
    items: Array<{ value: string; label: string; description?: string }>,
  ): Promise<string | undefined>;
  input(title: string, value?: string): Promise<string | undefined>;
  replace(snapshot: SessionSnapshot): void;
  entries(): Promise<RawSessionEntry[]>;
  copy(text: string): Promise<void>;
  login(provider?: string, logout?: boolean): Promise<void>;
  native(command: "sdk" | "share" | "bug", path?: string, hint?: string): Promise<void>;
}

/** Host commands execute outside promptAt so /login and settings never become model prompts. */
export async function runCliCommand(text: string, view: CommandView): Promise<boolean> {
  const [name, ...words] = text.trim().split(/\s+/);
  const argument = text
    .trim()
    .slice(name?.length ?? 0)
    .trimStart();
  const control = <T>(input: AgentControl) => view.client.invoke<T>("agent.control", input, view.snapshot.session.path);
  switch (name) {
    case "/login":
    case "/logout":
      await view.login(argument || undefined, name === "/logout");
      return true;
    case "/name": {
      const name = argument || (await view.input("Session name", view.snapshot.session.name ?? ""));
      if (name?.trim()) {
        view.replace(await control<SessionSnapshot>({ action: "setName", name: name.trim() }));
        view.notice(`Session name: ${name.trim()}`);
      }
      return true;
    }
    case "/session":
      view.notice(
        JSON.stringify({ session: view.snapshot.session, stats: await control({ action: "stats" }) }, null, 2),
      );
      return true;
    case "/compact":
    case "/reload": {
      const result = await control<SessionSnapshot>(
        name === "/compact" ? { action: "compact", instructions: argument || undefined } : { action: "reload" },
      );
      view.replace(result);
      view.notice(name === "/compact" ? "Context compacted" : "Reloaded Pi resources");
      return true;
    }
    case "/clone": {
      if (!view.node) throw new Error("Choose a settled node before cloning");
      const { path } = await control<{ path: string }>({
        action: "exportBranchSession",
        graphId: view.snapshot.session.path,
        nodeId: view.node,
        direction: "ancestors",
      });
      view.replace(await view.client.invoke<SessionSnapshot>("session.open", { path }));
      view.notice("Cloned current session");
      return true;
    }
    case "/export": {
      const outputPath = argument ? resolve(view.cwd, argument.replace(/^(["'])(.*)\1$/, "$2")) : undefined;
      const result = await control<{ path: string }>({
        action: outputPath?.endsWith(".jsonl") ? "exportJsonl" : "exportHtml",
        outputPath,
      });
      view.notice(`Exported session: ${result.path}`);
      return true;
    }
    case "/import": {
      const path = argument || (await view.input("Pi JSONL file to import"));
      if (path) {
        const result = await view.client.invoke<{ imported: string } | null>("session.import", {
          path: resolve(view.cwd, path.replace(/^(["'])(.*)\1$/, "$2")),
        });
        if (result) view.replace(await view.client.invoke<SessionSnapshot>("session.open", { path: result.imported }));
      }
      return true;
    }
    case "/copy": {
      const message = (await view.entries())
        .map((e) => e.message)
        .filter(
          (message) => message && typeof message === "object" && "role" in message && message.role === "assistant",
        )
        .at(-1);
      const text = agentMessageContent(message, "text");
      if (text) {
        await view.copy(text);
        view.notice("Copied last assistant message");
      } else view.notice("No assistant message to copy");
      return true;
    }
    case "/settings": {
      const bundle = await view.client.invoke<SettingsBundle>("settings.get");
      const values = bundle.effective as Record<string, unknown>;
      const { SettingsSchema } = await piSettingsSchema();
      const keys = [...new Set([...Object.keys(values), ...Object.keys(SettingsSchema.properties)])].sort();
      const key =
        words[0] ||
        (await view.select(
          "Pi settings · choose a key to edit as JSON",
          keys.map((key) => ({ value: key, label: key, description: JSON.stringify(values[key]) ?? "default" })),
        ));
      if (!key) return true;
      const value =
        words.length > 1
          ? argument.slice(key.length).trimStart()
          : await view.input(`${key} (JSON value; null removes the override)`, JSON.stringify(values[key]) ?? "");
      if (value !== undefined) {
        const patch = { [key]: JSON.parse(value) };
        await validateCliSettings(patch);
        await view.client.invoke("settings.update", { scope: "global", patch });
        await control({ action: "reload" });
        view.notice(`Saved ${key}; Pi resources reloaded`);
      }
      return true;
    }
    case "/scoped-models": {
      const bundle = await view.client.invoke<SettingsBundle>("settings.get");
      const value =
        argument ||
        (await view.input(
          'Model cycling patterns (JSON array, e.g. ["openai-codex/*"]); null enables all',
          JSON.stringify(bundle.effective.enabledModels ?? null),
        ));
      if (value !== undefined) {
        const patterns: unknown = JSON.parse(value);
        if (patterns !== null && (!Array.isArray(patterns) || !patterns.every((p) => typeof p === "string")))
          throw new Error("Use a JSON array of model patterns, or null");
        await view.client.invoke("settings.update", { scope: "global", patch: { enabledModels: patterns } });
        view.notice("Saved model cycling scope");
      }
      return true;
    }
    case "/trust": {
      const value =
        argument ||
        (await view.select(`Project trust: ${view.cwd}`, [
          { value: "no", label: "Do not trust project extensions" },
          { value: "yes", label: "Trust this project" },
        ]));
      if (!value) return true;
      if (!["yes", "no"].includes(value)) throw new Error("Use /trust yes or /trust no");
      await setCliProjectTrust(view.cwd, value === "yes");
      view.notice(`Project trust saved for future sessions: ${value}`);
      return true;
    }
    case "/changelog":
      view.notice(
        readFileSync(piChangelog(), "utf8")
          .split(/\n(?=## )/)
          .slice(0, 3)
          .join("\n"),
      );
      return true;
    case "/sdk":
      if (argument) throw new Error("Use pix sdk <arguments> from your shell, or /sdk to open native interactive mode");
      await view.native("sdk");
      return true;
    case "/share":
    case "/bug": {
      const dir = mkdtempSync(join(tmpdir(), "pix-cli-export-"));
      const path = join(dir, `${randomUUID()}.jsonl`);
      try {
        await control({ action: "exportJsonl", outputPath: path });
        await view.native(name === "/share" ? "share" : "bug", path, argument || undefined);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      return true;
    }
    default:
      if (text.startsWith("!")) {
        const excludeFromContext = text.startsWith("!!");
        const command = text.slice(excludeFromContext ? 2 : 1).trim();
        if (!command) throw new Error("Provide a shell command after !");
        const result = await control<{ output: string; exitCode?: number }>({
          action: "bash",
          command,
          excludeFromContext,
        });
        view.notice(`${result.output}\nExit code: ${result.exitCode ?? "unknown"}`);
        return true;
      }
      return false;
  }
}
