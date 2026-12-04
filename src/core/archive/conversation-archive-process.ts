import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { installHttpProxy } from "../http-proxy.js";
import type { ArchiveRequest } from "./conversation-archive-service.js";

const proxyRequests = new Map<string, (reply: { result?: string; error?: string }) => void>();
let proxySequence = 0;
function resolveSystemProxy(url: string): Promise<string> {
  if (!process.connected || process.env.PIX_ARCHIVE_PROXY_IPC !== "1") return Promise.resolve("DIRECT");
  const id = `proxy-${++proxySequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish({ error: "Summary system proxy lookup timed out" }), 30_000);
    timer.unref();
    const finish = (reply: { result?: string; error?: string }) => {
      clearTimeout(timer);
      proxyRequests.delete(id);
      if (reply.error) reject(new Error(reply.error));
      else resolve(reply.result ?? "DIRECT");
    };
    proxyRequests.set(id, finish);
    process.send!({ type: "archive.proxy.request", id, url }, (error) => {
      if (error) finish({ error: error.message });
    });
  });
}
process.on("message", (reply: { type?: string; id?: string; result?: string; error?: string }) => {
  if (reply?.type === "archive.proxy.reply" && reply.id) proxyRequests.get(reply.id)?.(reply);
});

// Networking, credentials, SDK services, transcript processing and files all belong here.
// There are no calls back to PiX for model execution or conversation snapshots.
installHttpProxy(
  () => {
    try {
      return JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), "utf8")).httpProxy;
    } catch {
      return undefined;
    }
  },
  undefined,
  process.env,
  resolveSystemProxy,
);
const { generateConversationArchive } = await import("./conversation-archive-service.js");
const { drainSummaryUsage } = await import("./conversation-archive-model.js");
const jobs = new Map<string, AbortController>();
const running = new Set<Promise<void>>();
const sessions = new Map<string, Promise<void>>();
if (process.argv[2] === "--once") {
  try {
    const request = JSON.parse(process.argv[3] ?? "{}") as ArchiveRequest;
    process.env.PI_CODING_AGENT_DIR = request.agentDir;
    console.log(JSON.stringify(await generateConversationArchive(request, new AbortController().signal)));
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
} else {
  process.on("message", (message: { type: string; id: string; request?: ArchiveRequest }) => {
    if (message.type === "cancel") {
      jobs.get(message.id)?.abort();
      return;
    }
    if (message.type !== "run" || !message.request || jobs.has(message.id)) return;
    const abort = new AbortController();
    jobs.set(message.id, abort);
    const request = message.request,
      key = resolve(request.sessionPath);
    // A reopened session must wait for its cancelled predecessor's file cleanup.
    const task = (sessions.get(key) ?? Promise.resolve())
      .then(() => {
        abort.signal.throwIfAborted();
        return generateConversationArchive(request, abort.signal);
      })
      .then(
        (result) => {
          if (process.connected) process.send!({ id: message.id, result }, () => {});
        },
        (error) => {
          if (process.connected)
            process.send!({ id: message.id, error: String(error), aborted: abort.signal.aborted }, () => {});
        },
      )
      .finally(() => {
        jobs.delete(message.id);
        running.delete(task);
        if (sessions.get(key) === task) sessions.delete(key);
      });
    sessions.set(key, task);
    running.add(task);
  });
  process.once("disconnect", () => {
    for (const finish of proxyRequests.values()) finish({ error: "Summary host disconnected" });
    for (const abort of jobs.values()) abort.abort();
    void Promise.allSettled(running)
      .then(() => drainSummaryUsage())
      .finally(() => process.exit(0));
  });
}
