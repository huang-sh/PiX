import { spawn, type ChildProcess } from "node:child_process";
import { debugLog } from "../debug-log.js";
import { fileURLToPath } from "node:url";
import { PendingRequests } from "../pending-requests.js";
import {
  canvasCommand,
  type CanvasCommand,
  type PixieReadInput,
  type PixieReadResult,
} from "../../shared/pixie-tools.js";
import { validateRouteInput } from "../../shared/contracts.js";
import type { ResolvedPixieSkillPolicy } from "../../shared/types.js";
import type { PixieSoulState } from "./pixie-soul.js";

export interface PixieWorkerOptions {
  sessionPath?: string;
  systemPrompt?: string;
  extensions?: string[];
  /** Legacy test/CLI override; app-owned settings use skills. */
  noSkills?: boolean;
  skills?: ResolvedPixieSkillPolicy;
  noPromptTemplates?: boolean;
}

export interface PixieProjectContext {
  cwd?: string;
  host?: string;
  memory?: string;
  soul?: PixieSoulState;
  systemPrompt?: string;
  /** Current app preference for a newly-created conversation in the live worker. */
  skills?: ResolvedPixieSkillPolicy;
}

export interface PixiePlatform {
  projectContext?(): Promise<PixieProjectContext | undefined>;
  readFile?(input: PixieReadInput): Promise<PixieReadResult>;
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
  constructor(
    private readonly canvas?: (command: CanvasCommand) => Promise<unknown>,
    private readonly platform: PixiePlatform = {},
  ) {}
  private child?: ChildProcess;
  private closed?: Promise<void>;
  private replies = new PendingRequests((sequence) => `pix-${sequence}`);
  private listeners = new Set<(event: RpcLine) => void>();
  private exitListeners = new Set<(error: Error) => void>();
  private exitError?: Error;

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
    const entry = new URL("./pixie-worker.js", import.meta.url);
    const child = spawn(process.execPath, [fileURLToPath(entry), JSON.stringify(options)], {
      cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...env },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    this.exitError = undefined;
    this.child = child;
    this.closed = new Promise((resolve) => child.once("close", () => resolve()));
    child.on("message", (value: unknown) => {
      const message = value as {
        type?: string;
        id?: string;
        command?: unknown;
        method?: string;
        url?: string;
        input?: unknown;
      } | null;
      if (message?.type === "pixie.host.request" && typeof message.id === "string") {
        void (async () => {
          let reply: { result?: unknown; error?: string };
          try {
            let result: unknown;
            if (message.method === "projectContext") result = await this.platform.projectContext?.();
            else if (message.method === "readProxy") result = this.platform.readProxy?.();
            else if (message.method === "readFile") {
              if (!this.platform.readFile) throw new Error("Project file reader is unavailable");
              result = await this.platform.readFile(validateRouteInput("memory.read", message.input));
            } else {
              const url = new URL(message.url ?? "");
              if (!["http:", "https:"].includes(url.protocol)) throw new Error("Invalid network URL");
              if (message.method === "resolveProxy")
                result = (await this.platform.resolveProxy?.(url.href)) ?? "DIRECT";
              else if (message.method === "openExternal" && this.platform.openExternal)
                result = await this.platform.openExternal(url.href);
              else throw new Error("Unsupported Pixie host request");
            }
            reply = { result };
          } catch (error) {
            reply = { error: error instanceof Error ? error.message : String(error) };
          }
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
        } catch (error) {
          reply = { error: error instanceof Error ? error.message : String(error) };
        }
        if (this.child === child && child.connected)
          child.send({ type: "pixie.canvas.reply", id: message.id, ...reply }, () => {});
      })();
    });
    child.stdout?.setEncoding("utf8");
    // get_entries can span thousands of chunks. Scan each chunk only once
    // and never carry an unfinished reply across worker restarts.
    let partial = "";
    child.stdout?.on("data", (chunk: string) => {
      const lines = chunk.split("\n");
      const tail = lines.pop()!;
      for (const segment of lines) {
        const line = (partial + segment).trim();
        partial = "";
        if (line) this.dispatch(line);
      }
      partial += tail;
    });
    child.stderr?.setEncoding("utf8");
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-2048);
      debugLog("pixie-rpc:", chunk.toString().trim());
    });
    const fail = (error: Error) => {
      if (this.child !== child) return;
      this.exitError ??= error;
      this.replies.fail(error);
    };
    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      const error = (this.exitError ??= new Error(
        `Pixie process exited (code=${code} signal=${signal})${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
      ));
      this.replies.fail(error);
      for (const listener of [...this.exitListeners]) listener(error);
    });
    child.once("error", (error) => fail(new Error(`Pixie process error: ${error.message}`)));
    child.stdin?.on("error", (error) => fail(new Error(`Pixie process stdin error: ${error.message}`)));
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
      if (data.success === false)
        this.replies.reject(id, new Error(typeof data.error === "string" ? data.error : "Pixie command failed"));
      else this.replies.resolve(id, data.data);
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

  /** Sends a command and resolves with the response's data payload. */
  request(command: RpcLine, timeoutMs = 30_000): Promise<unknown> {
    const stdin = this.child?.stdin;
    if (!this.running || !stdin || this.exitError)
      return Promise.reject(this.exitError ?? new Error("Pixie process is not running"));
    return this.replies.request(
      (id) => {
        // Task traffic rides the Node IPC channel so the pixie extension can
        // append it to the conversation; every other command uses stdin.
        if (command.type === "pixie.task.event" || command.type === "pixie.task.publish")
          this.child!.send({ id, ...command }, (error) => {
            if (error) this.replies.reject(id, error);
          });
        else stdin.write(`${JSON.stringify({ id, ...command })}\n`);
      },
      { ms: timeoutMs, message: "Pixie command timed out" },
    );
  }

  /** Sends a line that expects no response (e.g. an extension UI cancel). */
  write(line: RpcLine): void {
    this.child?.stdin?.write(`${JSON.stringify(line)}\n`);
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return this.closed;
    const closed = this.closed;
    this.child = undefined;
    const stopped = new Error("Pixie process was stopped");
    this.replies.fail(stopped);
    for (const listener of [...this.exitListeners]) listener(stopped);
    const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    child.kill();
    try {
      await closed;
    } finally {
      clearTimeout(timer);
      if (this.closed === closed) this.closed = undefined;
    }
  }
}
