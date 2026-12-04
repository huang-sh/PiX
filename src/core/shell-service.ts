import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { spawn as spawnPty, type IPty } from "node-pty";
import type { DesktopEvent, ShellResult } from "../shared/types.js";

/** How long a hung-up shell has to exit on its own before it is killed. */
export const HANGUP_GRACE_MS = 5_000;

export class ShellService {
  root: string | null;
  running = new Map<string, { kill(): void }>();
  terminals = new Map<string, IPty>();
  terminalRevision = 0;
  /** Terminals whose exit was reported: their pid may belong to another process by now. */
  private exitedTerminals = new WeakSet<object>();
  /** Like a terminal close warning, this checks child processes, not shell input. */
  async terminalWork() {
    const revision = this.terminalRevision;
    const pids = [...this.terminals.values()].map((terminal) => terminal.pid);
    const valid = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0);
    const unknown = pids.length - valid.length;
    if (!valid.length) return { commands: 0, unknown };
    const win = process.platform === "win32";
    const args = win
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter '" +
            valid.map((pid) => `ParentProcessId=${pid}`).join(" OR ") +
            "' | Where-Object { $_.Name -notin @('conhost.exe', 'OpenConsole.exe') } | Select-Object -ExpandProperty ParentProcessId",
        ]
      : ["-A", "-o", "ppid=", "-o", "stat="];
    try {
      const { stdout } = await promisify(execFile)(win ? "powershell.exe" : "ps", args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: 1500,
      });
      if (revision !== this.terminalRevision) return { commands: 0, unknown: this.terminals.size };
      const parents = new Set(
        stdout
          .trim()
          .split(/\r?\n/)
          .flatMap((line) => {
            const [parent, state] = line.trim().split(/\s+/);
            // Exited background jobs can remain as zombies until the next shell prompt.
            return state?.startsWith("Z") ? [] : [Number(parent)];
          }),
      );
      return { commands: valid.filter((pid) => parents.has(pid)).length, unknown };
    } catch {
      return { commands: 0, unknown: this.terminals.size };
    }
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
    terminal.onData((data) => this.emit({ type: "terminal", payload: { id, data } }));
    terminal.onExit(({ exitCode }) => {
      this.terminals.delete(id);
      this.terminalRevision++;
      this.exitedTerminals.add(terminal);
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
    // A shell can outlive its hangup: an interrupt that lands while bash is
    // exiting on it cancels the exit and leaves it ignoring later signals.
    // A closed terminal takes its shell with it. Windows kills the shell
    // outright, and node-pty takes no signal there.
    if (process.platform !== "win32")
      setTimeout(() => {
        if (!this.exitedTerminals.has(terminal)) terminal.kill("SIGKILL");
      }, HANGUP_GRACE_MS).unref();
    return true;
  }
  closeTerminals() {
    for (const id of [...this.terminals.keys()]) this.killTerminal(id);
  }
  run(command: string): Promise<ShellResult> {
    const id = randomUUID(),
      win = process.platform === "win32",
      bin = win ? "powershell.exe" : process.env.SHELL || "/bin/bash",
      args = win ? ["-NoLogo", "-NoProfile", "-Command", command] : ["-lc", command];
    return new Promise((ok, fail) => {
      const child = spawn(bin, args, {
        cwd: this.root ?? undefined,
        env: process.env,
        windowsHide: true,
        detached: !win,
      });
      let cancelled = false;
      this.running.set(id, {
        kill() {
          cancelled = true;
          if (!child.pid) return;
          if (win) {
            const result = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
              windowsHide: true,
              stdio: "ignore",
              timeout: 5000,
            });
            if (result.status !== 0) child.kill();
          } else {
            try {
              process.kill(-child.pid, "SIGTERM");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            }
          }
        },
      });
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
