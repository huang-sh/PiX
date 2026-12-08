import type { RawSessionEntry, SessionSnapshot } from "../../shared/types.js";
import {
  sessionMessageSummary,
  sessionProjectionCursor,
  SNAPSHOT_TURN_LIMIT,
  SNAPSHOT_WINDOW_BYTES,
  windowEntries,
} from "../../shared/session.js";

/** SDK entry accessors return shallow references. A replacement or an edit to
 * an existing message part must invalidate the prefix, even on the same leaf.
 * Remember values, not hashes; don't freeze or otherwise change SDK objects. */
class HistoryPrefix {
  private entries: RawSessionEntry[] = [];
  private fields: { object: Record<string, unknown>; keys: string[]; values: unknown[] }[] = [];
  private visited = new WeakSet<object>();
  private reusable = true;

  add(entry: RawSessionEntry) {
    this.entries.push(entry);
    const remember = (value: unknown) => {
      if (!value || typeof value !== "object" || this.visited.has(value)) return;
      this.visited.add(value);
      const object = value as Record<string, unknown>;
      const proto = Object.getPrototypeOf(object);
      if (!Array.isArray(value) && proto !== null && proto !== Object.prototype) {
        this.reusable = false;
        return;
      }
      const keys = Object.keys(object),
        values = keys.map((k) => object[k]);
      if (Array.isArray(value) && value.length !== keys.length) this.reusable = false;
      this.fields.push({ object, keys, values });
      for (const child of values) remember(child);
    };
    remember(entry);
  }

  matches(entries: RawSessionEntry[]) {
    if (!this.reusable || this.entries.length > entries.length) return false;
    for (let i = 0; i < this.entries.length; i++) if (entries[i] !== this.entries[i]) return false;
    for (const { object, keys, values } of this.fields) {
      const now = Object.keys(object);
      if (now.length !== keys.length || (Array.isArray(object) && object.length !== keys.length)) return false;
      for (let i = 0; i < keys.length; i++)
        if (now[i] !== keys[i] || !Object.is(object[keys[i]!], values[i])) return false;
    }
    return true;
  }
}

export class SnapshotHistory {
  private prefix = new HistoryPrefix();
  private cursor: ReturnType<typeof sessionProjectionCursor>;
  private compactions: RawSessionEntry[];
  private windowCache = new WeakMap();
  readonly summary: ReturnType<typeof sessionMessageSummary>;
  private count: number;
  wire!: SessionSnapshot["projection"];
  entries!: RawSessionEntry[];

  constructor(entries: RawSessionEntry[], leaf: string | null) {
    this.cursor = sessionProjectionCursor(entries, leaf);
    this.count = entries.length;
    this.summary = sessionMessageSummary(entries);
    this.compactions = entries.filter((e) => e.type === "compaction");
    for (const entry of entries) this.prefix.add(entry);
    this.window(entries, leaf);
  }

  update(entries: RawSessionEntry[], leaf: string | null) {
    if (!this.prefix.matches(entries)) return false;
    if (entries.length === this.count && leaf === this.wire.leafId) return true;
    const entry = entries.at(-1);
    if (entries.length !== this.count + 1 || !entry || leaf !== entry.id || !this.cursor.append(entry)) return false;
    this.count++;
    this.prefix.add(entry);
    this.summary.messageCount++;
    this.window(entries, leaf);
    return true;
  }

  get projection() {
    return this.cursor.projection;
  }

  private window(entries: RawSessionEntry[], leaf: string | null) {
    const page = windowEntries(
      entries,
      leaf,
      SNAPSHOT_TURN_LIMIT,
      SNAPSHOT_WINDOW_BYTES,
      this.cursor.byId,
      this.windowCache,
    );
    const ids = new Set(page.entries.map((e) => e.id));
    const projection = this.cursor.projection;
    // At most one projected message per entry. Only this suffix can include
    // messages from the contiguous branch window (empty for a reset leaf).
    const messages = page.entries.length
      ? projection.messages.slice(-page.entries.length).filter((m) => ids.has(m.entryId))
      : [];
    this.entries = [...page.entries, ...this.compactions.filter((e) => !ids.has(e.id))];
    this.wire = { ...projection, messages, ...(page.hasEarlier ? { messagesHasEarlier: true } : {}) };
  }
}
