import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { coreDir } from "../paths.js";
import type { RemoteConnectStage } from "../../shared/types.js";
import { debugLog } from "../debug-log.js";
import { piSdkVersion } from "../agent/pi-sdk.js";
import { PIX_HOST_VERSION, PIX_REMOTE_PROTOCOL } from "../../shared/remote-protocol.js";

export interface RemoteConnectOptions {
  signal?: AbortSignal;
  onProgress?: (stage: RemoteConnectStage) => void;
  /** Starts the host so it accepts desktop credential deployment. */
  deployCredentials?: boolean;
}

export function validateSshHost(host: string) {
  if (!/^[a-z0-9_.@:-]+$/iu.test(host) || host.startsWith("-"))
    throw new Error("SSH host must be a host name, SSH config alias, or user@host");
  return host;
}

export const quoteShellArgument = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/**
 * What gets copied from the local server bundle to the remote staging
 * directory. Skills ship as a sibling of the server bundle (repo/skills in
 * dev runs, resources/skills in the packaged app) so remote hosts load the
 * same built-in skills via src/core/agent/builtin-skills.ts (server/dist/core ->
 * ../../skills).
 */
const HOST_BUNDLE_ENTRIES = ["dist", "bin", "package.json", "package-lock.json", "../skills"];

export function sshProjectPath(cwd: string) {
  if (/[\r\n]/u.test(cwd) || (cwd !== "~" && !cwd.startsWith("~/") && !cwd.startsWith("/")))
    throw new Error("SSH project path must be ~, ~/path, or an absolute Linux path");
  if (cwd === "~") return '"$HOME"';
  if (cwd.startsWith("~/")) return `"$HOME"/${quoteShellArgument(cwd.slice(2))}`;
  return quoteShellArgument(cwd);
}

export function parseSshHosts(config: string) {
  const hosts = new Set<string>();
  for (const line of config.split(/\r?\n/u)) {
    const match = /^\s*Host\s+(.+?)\s*(?:#.*)?$/iu.exec(line);
    if (!match) continue;
    for (const host of match[1]!.split(/\s+/u)) {
      if (!host || /[*!?]/u.test(host)) continue;
      try {
        hosts.add(validateSshHost(host));
      } catch (e) {
        debugLog(`ssh-host-installer: skipped invalid host ${host}`, e);
      }
    }
  }
  return [...hosts].sort((a, b) => a.localeCompare(b));
}

export function listSshHosts() {
  try {
    return parseSshHosts(readFileSync(resolve(homedir(), ".ssh", "config"), "utf8"));
  } catch {
    return [];
  }
}

/**
 * Every ssh PiX runs is unattended: it must never prompt, and its stderr
 * belongs to the remote command. LogLevel=ERROR keeps the client's own
 * notices, such as a weak key exchange, out of the errors PiX reports.
 */
export const SSH_UNATTENDED_OPTIONS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=15",
  "-o",
  "LogLevel=ERROR",
] as const;

function run(
  command: string,
  args: string[],
  timeoutMs = 120_000,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((accept, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
      env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${command} timed out while running ${String(args.at(-1)).slice(0, 100)}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) accept(stdout.trim());
      else {
        // A remote command explains itself on either stream: the host launcher prints its log on stdout.
        const output = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
        reject(new Error(output || `${command} exited with ${code}`));
      }
    });
  });
}

const sshArgs = (host: string, command: string) => ["-T", ...SSH_UNATTENDED_OPTIONS, host, command];

export function runSshCommand(host: string, command: string, timeoutMs?: number, signal?: AbortSignal) {
  return run("ssh", sshArgs(validateSshHost(host), command), timeoutMs, signal);
}

export async function ensureSshHostInstalled(hostInput: string, force = false, options: RemoteConnectOptions = {}) {
  const host = validateSshHost(hostInput);
  return ensureHostInstalled(
    {
      exec: (command, timeoutMs) => runSshCommand(host, command, timeoutMs, options.signal),
      upload: (source, stage) => uploadSshHostBundle(host, source, stage, options.signal),
    },
    force,
    options,
  );
}

/** One archive avoids an SFTP round trip for every file on high-latency links. */
export async function uploadSshHostBundle(host: string, source: string, stage: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const temp = await mkdtemp(join(tmpdir(), "pix-host-upload-"));
  const name = "host-bundle.tar.gz";
  const archive = join(temp, name);
  try {
    await run(
      "tar",
      [
        "--no-xattrs",
        "-czf",
        archive,
        ...HOST_BUNDLE_ENTRIES.flatMap((entry) => {
          const path = resolve(source, entry);
          return ["-C", dirname(path), basename(path)];
        }),
      ],
      120_000,
      signal,
      { ...process.env, COPYFILE_DISABLE: "1" },
    );
    await run("scp", [...SSH_UNATTENDED_OPTIONS, archive, `${host}:${stage}/${name}`], 120_000, signal);
    await run(
      "ssh",
      sshArgs(
        host,
        `tar -xzf ${quoteShellArgument(`${stage}/${name}`)} -C ${quoteShellArgument(stage)} && rm -f -- ${quoteShellArgument(`${stage}/${name}`)}`,
      ),
      120_000,
      signal,
    );
  } finally {
    await rm(temp, { recursive: true, force: true }).catch((error) =>
      debugLog("ssh-host-installer: clean upload archive", error),
    );
  }
}

export async function ensureWslHostInstalled(distro: string, force = false, options: RemoteConnectOptions = {}) {
  if (!distro || distro.startsWith("-") || /[\r\n\0]/u.test(distro)) throw new Error("Select a WSL distribution");
  const wsl = (args: string[], timeoutMs?: number) =>
    run("wsl.exe", ["-d", distro, "--exec", ...args], timeoutMs, options.signal);
  return ensureHostInstalled(
    {
      exec: (command, timeoutMs) => wsl(["sh", "-lc", command], timeoutMs),
      upload: async (source, stage) => {
        const linuxSource = await wsl(["wslpath", "-a", "-u", source]);
        await wsl(["cp", "-R", ...HOST_BUNDLE_ENTRIES.map((path) => `${linuxSource}/${path}`), `${stage}/`]);
      },
    },
    force,
    options,
  );
}

export function hostIsCurrent(version: { version?: string; protocol?: number; piVersion?: string }, piVersion: string) {
  return (
    version.version === PIX_HOST_VERSION && version.protocol === PIX_REMOTE_PROTOCOL && version.piVersion === piVersion
  );
}

export async function ensureHostInstalled(
  transport: {
    exec(command: string, timeoutMs?: number): Promise<string>;
    upload(source: string, stage: string): Promise<void>;
  },
  force: boolean,
  options: RemoteConnectOptions,
) {
  const { signal, onProgress } = options;
  const { exec } = transport;
  signal?.throwIfAborted();
  onProgress?.("checking");
  if (!force)
    try {
      const output = await exec(
        'test -x "$HOME/.pix/server/current/bin/pix-agent-host" && "$HOME/.pix/server/current/bin/pix-agent-host" version',
        30_000,
      );
      const version = JSON.parse(output) as { version?: string; protocol?: number };
      if (hostIsCurrent(version, await piSdkVersion())) return;
    } catch (error) {
      signal?.throwIfAborted();
      // Authentication and network failures will not be fixed by installing a host.
      if (
        /permission denied(?: \([^\r\n)]+\)|, please try again)|host key verification|could not resolve|connection (?:refused|timed out)|no route to host/iu.test(
          String(error),
        )
      )
        throw error;
    }

  const moduleDir = coreDir();
  const source = [
    resolve(moduleDir, "../../server"),
    resolve(moduleDir, "../../../server"),
    resolve(process.cwd(), "server"),
  ].find((candidate) => existsSync(resolve(candidate, "package.json")));
  if (!source) throw new Error("PiX server bundle could not be located");
  for (const path of [
    resolve(source, "dist"),
    resolve(source, "bin/pix-agent-host"),
    resolve(source, "bin/install-host"),
    resolve(source, "bin/check-runtime.mjs"),
    resolve(source, "package.json"),
    resolve(source, "package-lock.json"),
    resolve(source, "..", "skills"),
  ]) {
    if (!existsSync(path)) throw new Error(`PiX server bundle is missing: ${path}`);
  }

  const home = await exec('printf %s "$HOME"', 30_000);
  if (!home.startsWith("/") || /[\r\n\0]/u.test(home)) throw new Error("Invalid remote home directory");
  const root = `${home}/.pix/server`;
  const target = `${root}/versions/${PIX_HOST_VERSION}-${Date.now()}`;
  const stage = await exec(
    `mkdir -p ${quoteShellArgument(root)} ${quoteShellArgument(`${root}/versions`)} && mktemp -d ${quoteShellArgument(`${root}/.install-XXXXXX`)}`,
  );
  if (!stage.startsWith(`${root}/.install-`) || /[\r\n\0]/u.test(stage) || stage.slice(root.length + 1).includes("/"))
    throw new Error("Invalid remote staging directory");

  try {
    onProgress?.("upload");
    await transport.upload(source, stage);
    onProgress?.("install");
    await exec(
      `sh ${quoteShellArgument(`${stage}/bin/install-host`)} ${quoteShellArgument(root)} ${quoteShellArgument(stage)} ${quoteShellArgument(target)}`,
      300_000,
    );
  } catch (error) {
    // A cancelled SSH command may still be winding down remotely. Leave its
    // unique staging directory alone rather than racing it with a deletion.
    // Preserve the stage on timeout too: a remote npm process may still own it.
    if (!signal?.aborted && !/timed out/iu.test(String(error)))
      await exec(`rm -rf -- ${quoteShellArgument(stage)}`, 5_000).catch(() => undefined);
    throw error;
  }
}
