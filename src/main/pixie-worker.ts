import { installHttpProxy } from "./http-proxy.js";
import type { PixieWorkerOptions } from "./pixie-rpc.js";

// Install networking before importing the SDK or any provider. Only proxy
// decisions cross IPC; response streams and cancellation stay in this process.
const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
let sequence = 0;
function requestHost(method: string, url?: string): Promise<unknown> {
  if (!process.send || !process.connected) return Promise.reject(new Error("Pixie host disconnected"));
  const id = `host-${++sequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Pixie host ${method} timed out`));
    }, 30_000);
    pending.set(id, {
      resolve(value) { clearTimeout(timer); resolve(value); },
      reject(error) { clearTimeout(timer); reject(error); },
    });
    process.send!({ type: "pixie.host.request", id, method, url }, error => {
      if (!error) return;
      pending.get(id)?.reject(error);
      pending.delete(id);
    });
  });
}
process.on("message", (value: unknown) => {
  const reply = value as { type?: string; id?: string; result?: unknown; error?: string } | null;
  if (reply?.type !== "pixie.host.reply" || typeof reply.id !== "string") return;
  const request = pending.get(reply.id);
  pending.delete(reply.id);
  if (reply.error) request?.reject(new Error(reply.error));
  else request?.resolve(reply.result);
});
process.once("disconnect", () => {
  for (const request of pending.values()) request.reject(new Error("Pixie host disconnected"));
  pending.clear();
  process.exit(0);
});
const closeProxy = installHttpProxy(
  async () => await requestHost("readProxy") as string | undefined,
  undefined, process.env,
  async url => await requestHost("resolveProxy", url) as string,
);
try {
  const options = JSON.parse(process.argv[2] ?? "{}") as PixieWorkerOptions;
  const { runPixieSdk } = await import("./pi-runtime.js");
  await runPixieSdk(options, async url => { await requestHost("openExternal", url); });
} catch (error) {
  console.error(error);
  await closeProxy();
  process.exit(1);
}
