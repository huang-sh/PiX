import { installHttpProxy } from "../http-proxy.js";
import { PendingRequests } from "../pending-requests.js";
import type { MemoryRead } from "../../shared/pixie-prompt.js";
import type { PixieProjectContext, PixieWorkerOptions } from "./pixie-rpc.js";

// Install networking before importing the SDK or any provider. Only proxy
// decisions cross IPC for networking; response streams and cancellation stay here.
const replies = new PendingRequests(sequence => `host-${sequence}`);
function requestHost(method: string, url?: string, input?: MemoryRead): Promise<unknown> {
  if (!process.send || !process.connected) return Promise.reject(new Error("Pixie host disconnected"));
  return replies.request(id => process.send!({ type: "pixie.host.request", id, method, url, input }, error => { if (error) replies.reject(id, error); }),
    { ms: 30_000, message: `Pixie host ${method} timed out` });
}
process.on("message", (value: unknown) => {
  const reply = value as { type?: string; id?: string; result?: unknown; error?: string } | null;
  if (reply?.type !== "pixie.host.reply" || typeof reply.id !== "string") return;
  if (reply.error) replies.reject(reply.id, new Error(reply.error));
  else replies.resolve(reply.id, reply.result);
});
process.once("disconnect", () => {
  replies.fail(new Error("Pixie host disconnected"));
  process.exit(0);
});
const closeProxy = installHttpProxy(
  async () => await requestHost("readProxy") as string | undefined,
  undefined, process.env,
  async url => await requestHost("resolveProxy", url) as string,
);
try {
  const options = JSON.parse(process.argv[2] ?? "{}") as PixieWorkerOptions;
  const { runPixieSdk } = await import("./pixie-sdk.js");
  await runPixieSdk(options, async url => { await requestHost("openExternal", url); }, () => requestHost("projectContext") as Promise<PixieProjectContext | undefined>,
    input => requestHost("readMemory", undefined, input) as Promise<string>);
} catch (error) {
  console.error(error);
  await closeProxy();
  process.exit(1);
}
