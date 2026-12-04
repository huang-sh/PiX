import { projectId } from "../../shared/types.js";
import { debugLog } from "../debug-log.js";
import type { RemoteSlot } from "./remote-pool.js";

/** What idle recycling needs from the pool and its view. */
export interface RecyclePort {
  slots(): RemoteSlot[];
  /** The pool key of the workspace in view; empty when none is. */
  activeId(): string;
  /** Whether the host of a slot has live or unverified work. */
  busy(slot: RemoteSlot): Promise<boolean>;
  /** Drops an idle slot; false leaves a host that could not confirm shutdown. */
  dropIdle(slot: RemoteSlot): Promise<boolean>;
  /** Whether the pool still holds this very slot. */
  holds(slot: RemoteSlot): boolean;
}

/**
 * Idle recycling: the workspace in view and hosts with running work are
 * never disposed, and liveness is confirmed by the host itself rather than
 * any cached flag.
 */
export class RemoteRecycler {
  private timer?: NodeJS.Timeout;
  constructor(private readonly port: RecyclePort) {}

  private get maxConnections(): number {
    return Math.min(16, Math.max(1, Number.parseInt(process.env.PIX_MAX_REMOTE_CONNECTIONS ?? "2", 10) || 2));
  }
  private get idleMs(): number {
    return Math.max(1_000, Number.parseInt(process.env.PIX_REMOTE_IDLE_MS ?? "300000", 10) || 300_000);
  }
  /** Arms one periodic pass for the whole pool. */
  schedule() {
    if (this.timer || !this.port.slots().length) return;
    const timer = setTimeout(
      () => {
        this.timer = undefined;
        void this.run().catch((e) => debugLog("remote-recycler: recycle", e));
      },
      Math.min(5_000, this.idleMs),
    );
    timer.unref();
    this.timer = timer;
  }
  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
  async run(): Promise<void> {
    const activeId = this.port.activeId();
    const idle = this.port
      .slots()
      .filter((slot) => projectId(slot.project) !== activeId)
      .sort((a, b) => b.lastActivity - a.lastActivity);
    const victims = idle.filter(
      (slot, index) =>
        index >= this.maxConnections || !slot.client.connected || Date.now() - slot.lastActivity >= this.idleMs,
    );
    for (const slot of victims) {
      const revision = slot.activityRevision;
      const busy = slot.client.connected && (await this.port.busy(slot));
      // Selection, replacement and new events can invalidate an idle sample.
      if (
        !this.port.holds(slot) ||
        this.port.activeId() === projectId(slot.project) ||
        slot.activityRevision !== revision
      )
        continue;
      // Confirmed running work counts as activity: the next liveness probe
      // waits a full idle window instead of firing every tick.
      if (busy) {
        slot.lastActivity = Date.now();
        continue;
      }
      await this.port.dropIdle(slot);
    }
    this.schedule();
  }
  /** Release finished remote work while a desktop is absent, preserving its live model broker. */
  async closeIdle(keepOpen = () => false): Promise<void> {
    for (const slot of this.port.slots()) {
      if (keepOpen()) return;
      const revision = slot.activityRevision;
      if (slot.client.connected && (await this.port.busy(slot))) continue;
      if (keepOpen()) return;
      if (slot.activityRevision !== revision) continue;
      if (this.port.holds(slot)) await this.port.dropIdle(slot);
    }
  }
}
