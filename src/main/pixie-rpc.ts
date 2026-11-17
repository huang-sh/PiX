import { spawn, type ChildProcess } from "node:child_process";
import { debugLog } from "./debug-log.js";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canvasCommand, type CanvasCommand } from "../shared/canvas.js";

export interface PixieWorkerOptions {
  systemPrompt?: string;
  extensions?: string[];
  noSkills?: boolean;
  noPromptTemplates?: boolean;
}

export interface PixiePlatform {
  readProxy?(): string | undefined;
  resolveProxy?(url: string): Promise<string>;
  openExternal?(url: string): Promise<void>;
}

export interface RpcLine {
  type: string;
  [key: string]: unknown;
}

/**
 * Client for the isolated SDK worker; pi's RPC mode supplies the session protocol.
 * The worker uses PiX's own executable as Node, with no external runtime required.
 */
export class PixieRpc {
  constructor(private readonly canvas?: (command: CanvasCommand) => Promise<unknown>, private readonly platform: PixiePlatform = {}) {}
  private child?: ChildProcess;
  private pending = new Map<string, { resolve: (data: unknown) => void; reject: (error: Error) => void }>();
  private listeners = new Set<(event: RpcLine) => void>();
  private exitListeners = new Set<(error: Error) => void>();
  private exitError?: Error;
  private buffer = "";
  private sequence = 0;

  get running(): boolean {
    return !!this.child && this.child.exitCode === null;
  }

  onEvent(listener: (event: RpcLine) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Notifies subscribers when the process dies; the runtime rejects turn waits here. */
  onExit(listener: (error: Error) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  async start(cwd: string, env: Record<string, string>, options: PixieWorkerOptions = {}): Promise<void> {
    if (this.running) return;
    const adjacent = new URL("./pixie-worker.js", import.meta.url);
    const entry = existsSync(adjacent) ? adjacent : new URL("../pixie-worker.js", import.meta.url);
    const child = spawn(process.execPath, [fileURLToPath(entry), JSON.stringify(options)], {
      cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...env },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    this.exitError = undefined;
    this.buffer = "";
    this.child = child;
    child.on("message", (value: unknown) => {
      const message = value as { type?: string; id?: string; command?: unknown; method?: string; url?: string } | null;
      if (message?.type === "pixie.host.request" && typeof message.id === "string") {
        void (async () => {
          let reply: { result?: unknown; error?: string };
          try {
            let result: unknown;
            if (message.method === "readProxy") result = this.platform.readProxy?.();
            else {
              const url = new URL(message.url ?? "");
              if (!["http:", "https:"].includes(url.protocol)) throw new Error("Invalid network URL");
              if (message.method === "resolveProxy") result = await this.platform.resolveProxy?.(url.href) ?? "DIRECT";
              else if (message.method === "openExternal" && this.platform.openExternal) result = await this.platform.openExternal(url.href);
              else throw new Error("Unsupported Pixie host request");
            }
            reply = { result };
          } catch (error) { reply = { error: error instanceof Error ? error.message : String(error) }; }
          if (this.child === child && child.connected)
            child.send({ type: "pixie.host.reply", id: message.id, ...reply }, () => {});
        })();
        return;
      }
      if (message?.type === "pixie.task.reply") {
        this.dispatch(JSON.stringify({ ...message, type: "response" }));
        return;
      }
      if (message?.type !== "pixie.canvas.request" || typeof message.id !== "string") return;
      void (async () => {
        let reply: { result?: unknown; error?: string };
        try {
          if (!this.canvas) throw new Error("Canvas tools are unavailable");
          reply = { result: await this.canvas(canvasCommand(message.command)) };
        } catch (error) { reply = { error: error instanceof Error ? error.message : String(error) }; }
        if (this.child === child && child.connected)
          child.send({ type: "pixie.canvas.reply", id: message.id, ...reply }, () => {});
      })();
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.buffer += chunk;
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line) this.dispatch(line);
      }
    });
    child.stderr?.setEncoding("utf8");
    let stderr = "";
    child.stderr?.on("data", chunk => {
      stderr = (stderr + String(chunk)).slice(-2048);
      debugLog("pixie-rpc:", chunk.toString().trim());
    });
    const fail = (error: Error) => {
      if (this.child !== child) return;
      this.exitError ??= error;
      this.rejectPending(error);
    };
    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      const error = this.exitError ??= new Error(`Pixie process exited (code=${code} signal=${signal})${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
      this.rejectPending(error);
      for (const listener of [...this.exitListeners]) listener(error);
    });
    child.once("error", error => fail(new Error(`Pixie process error: ${error.message}`)));
    child.stdin?.on("error", error => fail(new Error(`Pixie process stdin error: ${error.message}`)));
  }

  private dispatch(line: string) {
    let data: RpcLine;
    try {
      data = JSON.parse(line) as RpcLine;
    } catch {
      return;
    }
    const id = typeof data.id === "string" ? data.id : undefined;
    if (data.type === "response" && id) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (data.success === false)
        pending.reject(new Error(typeof data.error === "string" ? data.error : "Pixie command failed"));
      else pending.resolve(data.data);
      return;
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(data);
      } catch (error) {
        debugLog("pixie-rpc: event listener", error);
      }
    }
  }

  private rejectPending(error: Error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  /** Sends a command and resolves with the response's data payload. */
  request(command: RpcLine, timeoutMs = 30_000): Promise<unknown> {
    const stdin = this.child?.stdin;
    if (!this.running || !stdin || this.exitError)
      return Promise.reject(this.exitError ?? new Error("Pixie process is not running"));
    const id = `pix-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Pixie command timed out"));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: data => { clearTimeout(timer); resolve(data); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      // Task traffic rides the Node IPC channel so the pixie extension can
      // append it to the conversation; every other command uses stdin.
      if (command.type === "pixie.task.event" || command.type === "pixie.task.publish") {
        this.child!.send({ id, ...command }, error => {
          if (!error) return;
          this.pending.get(id)?.reject(error);
          this.pending.delete(id);
        });
      } else stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    });
  }

  /** Sends a line that expects no response (e.g. an extension UI cancel). */
  write(line: RpcLine): void {
    this.child?.stdin?.write(`${JSON.stringify(line)}\n`);
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    this.rejectPending(new Error("Pixie process was stopped"));
    child.kill();
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 2_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}
