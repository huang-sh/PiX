import { setTimeout as delay } from "node:timers/promises";
import type { DesktopEvent } from "../../shared/types.js";
import { debugLog } from "../debug-log.js";
import { RemoteHostIncompatible } from "./host-launcher.js";
import type { RemoteSlot } from "./remote-pool.js";

/** What the reconnect loop needs from the pool and its view. */
export interface ReconnectPort {
  slot(id: string): RemoteSlot | undefined;
  /** The workspace in view, as a pool key; empty when none is. */
  viewedId(): string;
  /** Whether a user-driven connect flow owns the pipe. */
  connecting(): boolean;
  /** Reconnects the workspace's host in its own directory. */
  connect(slot: RemoteSlot): Promise<unknown>;
  emit(event: DesktopEvent): void;
}

/**
 * Recovery for an unplanned disconnect of the workspace in view: the
 * connection is retried automatically (VS Code-style) until it comes back,
 * the user switches or closes the workspace, or the app quits. Background
 * hosts are not reconnected; the idle recycler reaps them as before.
 */
export class RemoteReconnect {
  /** Project ids with an automatic reconnect loop in flight. */
  private readonly inFlight = new Set<string>();
  constructor(private readonly port: ReconnectPort) {}

  schedule(id: string) {
    if (this.inFlight.has(id)) return;
    this.inFlight.add(id);
    void this.loop(id)
      .catch((e) => debugLog("remote-reconnect: loop", e))
      .finally(() => this.inFlight.delete(id));
  }
  /** Automatic reconnect backoff: 1s doubling, capped by PIX_REMOTE_RECONNECT_MAX_MS. */
  private delayMs(step: number): number {
    const max = Math.max(1, Number.parseInt(process.env.PIX_REMOTE_RECONNECT_MAX_MS ?? "30000", 10) || 30_000);
    return Math.min(max, 1_000 * 2 ** (step - 1));
  }
  private async loop(id: string): Promise<void> {
    let step = 0;
    for (;;) {
      if (step) await delay(this.delayMs(step));
      // Re-resolve after every sleep: the wait may outlive the slot (closed,
      // recycled, replaced) or the view (user switched projects). Re-checking
      // before each attempt keeps a retry from stealing the view back.
      const slot = this.port.slot(id);
      if (!slot) return;
      if (slot.client.connected) {
        this.port.emit({ type: "remote.connection", payload: { projectId: id, connected: true } });
        return;
      }
      if (this.port.viewedId() !== id) return;
      if (this.port.connecting()) {
        // A user-driven connect flow owns the pipe; retrying now would cancel
        // their browse mid-flight.
        step = 1;
        continue;
      }
      const remote = slot.project.remote;
      if (!remote) return;
      step++;
      try {
        await this.port.connect(slot);
        this.port.emit({ type: "remote.connection", payload: { projectId: id, connected: true } });
        return;
      } catch (error) {
        if (error instanceof RemoteHostIncompatible && this.port.slot(id) === slot && this.port.viewedId() === id) {
          this.port.emit({
            type: "remote.connection",
            payload: { projectId: id, connected: false, message: error.message },
          });
          return;
        }
        debugLog(`remote-reconnect: attempt ${step}`, error);
      }
    }
  }
}
