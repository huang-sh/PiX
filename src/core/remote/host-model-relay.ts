import WebSocket from "ws";
import type { HostMessage, HostModelRequest } from "../../shared/remote-protocol.js";
import { debugLog } from "../debug-log.js";
import { brokerEvent } from "../agent/model-broker.js";
import type { WebSocketPeer } from "../websocket-peer.js";

export type ModelBroker = (
  request: HostModelRequest,
  signal: AbortSignal,
) =>
  | Promise<
      | AsyncIterable<unknown>
      | import("@earendil-works/pi-ai").AssistantImages
      | import("@earendil-works/pi-ai").ClassifierResult
    >
  | AsyncIterable<unknown>;

/**
 * The desktop's half of the model link: a host's model requests run against
 * the desktop's broker, and their events or failure stream back over the link.
 */
export class HostModelRelay {
  private readonly requests = new Map<string, AbortController>();
  private broker?: ModelBroker;

  constructor(
    private readonly socket: WebSocket,
    private readonly peer: WebSocketPeer<HostMessage>,
  ) {}

  setBroker(broker: ModelBroker) {
    this.broker = broker;
  }

  /** Serves one request in the background; its failure is reported to the host, never thrown. */
  serve(request: HostModelRequest) {
    void this.run(request).catch((e) => debugLog("remote-host-client: model request", e));
  }

  cancel(id: string) {
    this.requests.get(id)?.abort();
  }

  /** Nothing can reach the host any more, so no brokered work keeps running. */
  release() {
    for (const request of this.requests.values()) request.abort();
    this.requests.clear();
  }

  private async run(request: HostModelRequest) {
    const controller = new AbortController();
    this.requests.set(request.id, controller);
    try {
      if (!this.broker) throw new Error("Desktop model broker is unavailable");
      const result = await this.broker(request, controller.signal);
      if (request.operation === "generateImages" || request.operation === "classify") {
        this.peer.send({ type: "model.event", id: request.id, event: { type: "result", result } });
        return;
      }
      const stream = result as AsyncIterable<unknown>;
      for await (const event of stream) {
        if (this.socket.readyState !== WebSocket.OPEN) break;
        this.peer.send({ type: "model.event", id: request.id, event: brokerEvent(event) });
      }
    } catch (error) {
      this.peer.send({
        type: "model.failure",
        id: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.requests.delete(request.id);
    }
  }
}
