import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ArchiveRequest, ArchiveResult } from "./conversation-archive-service.js";

let resolveSystemProxy: ((url: string) => Promise<string>) | undefined;
export function setConversationArchiveProxyResolver(resolve: (url: string) => Promise<string>) {
  resolveSystemProxy = resolve;
}

/** One isolated service per agent profile. Only proxy decisions, never HTTP bodies, return to the host. */
class ArchiveClient {
  private child?: ChildProcess;
  private sequence = 0;
  private pending = new Map<
    string,
    { child: ChildProcess; finish(message: { result?: ArchiveResult; error?: string; aborted?: boolean }): void }
  >();
  constructor(private readonly agentDir: string) {}
  private start() {
    if (this.child?.connected) return this.child;
    const path = new URL("./conversation-archive-process.js", import.meta.url);
    const child = spawn(process.execPath, [fileURLToPath(path)], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        PI_CODING_AGENT_DIR: this.agentDir,
        PIX_ARCHIVE_PROXY_IPC: "1",
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      windowsHide: true,
    });
    this.child = child;
    child.on("message", (message: any) => {
      if (message?.type !== "archive.proxy.request") {
        this.pending.get(message.id)?.finish(message);
        return;
      }
      void (async () => {
        let reply: { result?: string; error?: string };
        try {
          const url = new URL(message.url);
          if (!["http:", "https:"].includes(url.protocol)) throw new Error("Invalid network URL");
          reply = { result: (await resolveSystemProxy?.(url.href)) ?? "DIRECT" };
        } catch (error) {
          reply = { error: String(error) };
        }
        if (child.connected) child.send({ type: "archive.proxy.reply", id: message.id, ...reply }, () => {});
      })();
    });
    const failed = (error: Error) => {
      if (this.child === child) this.child = undefined;
      for (const request of [...this.pending.values()])
        if (request.child === child) request.finish({ error: error.message });
    };
    child.on("error", failed);
    child.on("disconnect", () => failed(new Error("Summary process disconnected")));
    child.on("exit", (code) => failed(new Error(`Summary process exited (${code})`)));
    return child;
  }
  run(request: ArchiveRequest, signal: AbortSignal): Promise<ArchiveResult> {
    signal.throwIfAborted();
    const child = this.start(),
      id = String(++this.sequence);
    child.ref();
    child.channel?.ref();
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (child.connected) child.send({ type: "cancel", id }, () => {});
      };
      this.pending.set(id, {
        child,
        finish: (message) => {
          this.pending.delete(id);
          signal.removeEventListener("abort", cancel);
          if (![...this.pending.values()].some((request) => request.child === child)) {
            child.unref();
            child.channel?.unref();
          }
          if (signal.aborted || message.aborted) reject(new DOMException("Summary cancelled", "AbortError"));
          else if (message.error) reject(new Error(message.error));
          else resolve(message.result!);
        },
      });
      signal.addEventListener("abort", cancel, { once: true });
      child.send({ type: "run", id, request }, (error) => {
        if (error) this.pending.get(id)?.finish({ error: error.message });
      });
    });
  }
}
const clients = new Map<string, ArchiveClient>();
export function requestConversationArchive(request: ArchiveRequest, signal: AbortSignal) {
  let client = clients.get(request.agentDir);
  if (!client) {
    client = new ArchiveClient(request.agentDir);
    clients.set(request.agentDir, client);
  }
  return client.run(request, signal);
}
