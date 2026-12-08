import { installHttpProxy } from "../http-proxy.js";
import { PendingRequests } from "../pending-requests.js";
import type { PixieProjectContext, PixieWorkerOptions } from "./pixie-rpc.js";
import type { PixieReadInput, PixieReadResult } from "../../shared/pixie-tools.js";

// Install networking before importing the SDK or any provider. Only proxy
// decisions cross IPC for networking; response streams and cancellation stay here.
const replies = new PendingRequests((sequence) => `host-${sequence}`);
function requestHost(
  method: string,
  data: { url?: string; input?: PixieReadInput } = {},
  signal?: AbortSignal,
): Promise<unknown> {
  if (!process.send || !process.connected) return Promise.reject(new Error("Pixie host disconnected"));
  if (signal?.aborted) return Promise.reject(new Error("Pixie host request cancelled"));
  let requestId: string | undefined;
  const aborted = () => {
    if (requestId) replies.reject(requestId, new Error("Pixie host request cancelled"));
  };
  signal?.addEventListener("abort", aborted, { once: true });
  return replies
    .request(
      (id) => {
        requestId = id;
        process.send!({ type: "pixie.host.request", id, method, ...data }, (error) => {
          if (error) replies.reject(id, error);
        });
      },
      { ms: 30_000, message: `Pixie host ${method} timed out` },
    )
    .finally(() => signal?.removeEventListener("abort", aborted));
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
  async () => (await requestHost("readProxy")) as string | undefined,
  undefined,
  process.env,
  async (url) => (await requestHost("resolveProxy", { url })) as string,
);
try {
  const options = JSON.parse(process.argv[2] ?? "{}") as PixieWorkerOptions;
  const { runPixieSdk } = await import("./pixie-sdk.js");
  await runPixieSdk(
    options,
    async (url) => {
      await requestHost("openExternal", { url });
    },
    () => requestHost("projectContext") as Promise<PixieProjectContext | undefined>,
    (input, signal) => requestHost("readFile", { input }, signal) as Promise<PixieReadResult>,
  );
} catch (error) {
  console.error(error);
  await closeProxy();
  process.exit(1);
}
