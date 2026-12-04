import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pixAgentDir } from "../core/paths.js";
import { piCliArgumentParser, piCliEntry } from "../core/agent/sdk-internals.js";

export const SDK_COMMANDS = ["install", "remove", "uninstall", "update", "list", "config", "auth", "mcp"];

/** Parse only the PiX prefix; all SDK arguments, including unknown extension flags, stay intact. */
export function sdkInvocation(argv: string[]) {
  const args = [...argv];
  let cwd = process.cwd();
  while (args[0] === "--cwd" || args[0]?.startsWith("--cwd=")) {
    const equals = args[0]!.includes("=");
    const value = equals ? args[0]!.slice(6) : args[1];
    if (!value) throw new Error("--cwd requires a directory");
    cwd = resolve(value);
    args.splice(0, equals ? 1 : 2);
  }
  if (args[0] !== "sdk" && !SDK_COMMANDS.includes(args[0] ?? "")) return;
  if (args[0] === "sdk") args.shift();
  return { args, cwd };
}

export async function sdkArguments(args: string[], cwd: string, agentDir = pixAgentDir()) {
  if (SDK_COMMANDS.includes(args[0] ?? "")) return args;
  const parsed = (await piCliArgumentParser()).parseArgs(args);
  const selectedProfile = parsed.unknownFlags.get("agent-dir");
  const profile = typeof selectedProfile === "string" ? resolve(cwd, selectedProfile) : agentDir;
  const canonical = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  const managedDir = canonical(join(agentDir, "sessions"));
  for (const value of [parsed.session, parsed.sessionDir]) {
    if (!value) continue;
    const path = canonical(resolve(cwd, value));
    const managed = relative(managedDir, path);
    if (
      (!isAbsolute(managed) && managed !== ".." && !managed.startsWith(`..${sep}`)) ||
      existsSync(`${path}.pix-tree`) ||
      path.split(/[\\/]/).some((part) => part.endsWith(".pix-tree"))
    )
      throw new Error("PiX graph sessions are owned by the Host. Use pix resume for these sessions.");
  }
  if (parsed.sessionDir) return args;
  const project = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 20);
  return ["--session-dir", join(profile, "sdk-sessions", project), ...args];
}

export async function runSdkCli(args: string[], cwd: string): Promise<number> {
  const forwarded = await sdkArguments(args, cwd);
  return new Promise((resolveExit, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(piCliEntry()), ...forwarded], {
      cwd,
      env: { ...process.env, PI_CODING_AGENT_DIR: pixAgentDir(), ELECTRON_RUN_AS_NODE: "1" },
      stdio: "inherit",
    });
    // The terminal sends SIGINT to the SDK child too; it owns cancellation.
    const interrupt = () => {};
    const terminate = () => {
      child.kill("SIGTERM");
    };
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
    process.on("SIGHUP", terminate);
    const cleanup = () => {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
      process.removeListener("SIGHUP", terminate);
    };
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("exit", (code, signal) => {
      cleanup();
      resolveExit(code ?? (signal === "SIGINT" ? 130 : 1));
    });
  });
}
