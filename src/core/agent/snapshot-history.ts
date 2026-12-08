import type { RawSessionEntry, SessionSnapshot } from "../../shared/types.js";
import {
  sessionMessageSummary,
  sessionProjectionCursor,
  SNAPSHOT_TURN_LIMIT,
  SNAPSHOT_WINDOW_BYTES,
  windowEntries,
} from "../../shared/session.js";

/** Freeze the detached Pi JSON tree, never an SDK message or tool argument. */
function freezeTree(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeTree(child);
}

export class SnapshotHistory {
  readonly all: RawSessionEntry[];
  private cursor: ReturnType<typeof sessionProjectionCursor>;
  private compactions: RawSessionEntry[];
  summary: ReturnType<typeof sessionMessageSummary>;
  wire!: SessionSnapshot["projection"];
  entries!: RawSessionEntry[];

  constructor(entries: RawSessionEntry[], leaf: string | null) {
    this.all = entries.map((entry) => this.ownEntry(entry));
    this.cursor = sessionProjectionCursor(this.all, leaf);
    this.compactions = this.all.filter((e) => e.type === "compaction");
    this.summary = sessionMessageSummary(this.all);
    this.window(leaf);
  }

  private ownEntry(source: RawSessionEntry) {
    const entry = structuredClone(source);
    freezeTree(entry);
    return entry;
  }

  get projection() {
    return this.cursor.projection;
  }

  has(id: string) {
    return this.cursor.byId.has(id);
  }

  update(additions: RawSessionEntry[], leaf: string | null) {
    if (!additions.length && leaf === this.wire.leafId) return;
    for (const source of additions) {
      const entry = this.ownEntry(source);
      this.all.push(entry);
      if (entry.type === "compaction") this.compactions.push(entry);
    }
    const last = this.all.at(-1);
    if (additions.length === 1 && last && last.id === leaf && this.cursor.append(last)) this.summary.messageCount++;
    else {
      // A leaf switch or a retroactive record changes the projection, not
      // ownership. Rebuild from the admitted prefix, never re-read SDK aliases.
      this.cursor = sessionProjectionCursor(this.all, leaf);
      if (additions.length) this.summary = sessionMessageSummary(this.all);
    }
    this.window(leaf);
  }

  page(leaf: string | null, limit: number, bytes: number) {
    return windowEntries(this.all, leaf, limit, bytes, this.cursor.byId);
  }

  private window(leaf: string | null) {
    const page = this.page(leaf, SNAPSHOT_TURN_LIMIT, SNAPSHOT_WINDOW_BYTES);
    const ids = new Set(page.entries.map((e) => e.id));
    const projection = this.cursor.projection;
    const messages = page.entries.length
      ? projection.messages.slice(-page.entries.length).filter((m) => ids.has(m.entryId))
      : [];
    this.entries = [...page.entries, ...this.compactions.filter((e) => !ids.has(e.id))];
    this.wire = { ...projection, messages, ...(page.hasEarlier ? { messagesHasEarlier: true } : {}) };
  }
}
