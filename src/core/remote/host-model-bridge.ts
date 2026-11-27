import { randomBytes } from "node:crypto";
import type { ClientModelEvent, ClientModelFailure } from "../../shared/remote-protocol.js";
import { brokerOptions, BrokerModelStream } from "../agent/model-broker.js";
import type { BrokeredOperation } from "../agent/model-broker-overlay.js";
import type { WebSocketPeer } from "../websocket-peer.js";

/** The desktop's half of one model call, as it arrives on the link. */
type ModelReply = ClientModelEvent | ClientModelFailure;

/**
 * The host's half of the model link: a runtime's brokered calls become model
 * requests to the desktop, and its events or failures settle the streams
 * that wait for them.
 */
export class HostModelBridge {
  private readonly streams = new Map<string, BrokerModelStream>();

  /** The desktop's end of the link: enough to send a frame and to know whether one still can. */
  constructor(private readonly peer: Pick<WebSocketPeer<{ type: string }>, "connected" | "send">) {}

  /** What the project runtime calls in place of a model provider of its own. */
  readonly broker: BrokeredOperation = (model, context, options, operation = "streamSimple") => {
    const id = randomBytes(16).toString("hex");
    const stream = new BrokerModelStream(model);
    // A lingering host serves sessions between desktop connections; a
    // brokered call with no live socket must fail fast instead of hanging.
    if (!this.peer.connected) {
      stream.fail("Desktop model broker is not connected");
      return operation === "generateImages" || operation === "classify" ? stream.result() : stream;
    }
    const abort = () => {
      this.peer.send({ type: "model.cancel", id });
      stream.fail("Model request aborted", true);
    };
    this.streams.set(id, stream);
    options?.signal?.addEventListener("abort", abort, { once: true });
    void stream.result().finally(() => {
      this.streams.delete(id);
      options?.signal?.removeEventListener("abort", abort);
    });
    this.peer.send({
      type: "model.request",
      id,
      provider: String(model.provider),
      modelId: String(model.id),
      operation,
      context,
      options: brokerOptions(options),
    });
    if (options?.signal?.aborted) abort();
    return operation === "generateImages" || operation === "classify" ? stream.result() : stream;
  };

  /** Settles the stream a model reply belongs to; a reply to a finished call is dropped. */
  receive(reply: ModelReply) {
    if (reply.type === "model.event") this.streams.get(reply.id)?.push(reply.event);
    else this.streams.get(reply.id)?.fail(reply.error);
  }

  /** Nothing can reach the desktop any more: every open stream fails together. */
  release() {
    for (const stream of this.streams.values())
      stream.fail("Desktop model broker disconnected");
    this.streams.clear();
  }
}
