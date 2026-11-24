import { markRaw } from "vue";
import { desktop } from "../api";
import { createBranchMessageCache } from "../lib/session-view";
import { validateHistoryWindow, SNAPSHOT_WINDOW_BYTES } from "../../shared/session";
import type { SessionSnapshot, RawSessionEntry } from "../../shared/types";

interface HistoryState {
  current?: SessionSnapshot;
  poolGeneration: number;
  poolRevision: number;
  entryPool: Map<string, RawSessionEntry>;
  windowAttempts: Set<string>;
  windowInFlight: Map<string, Promise<void>>;
}

const messageCaches = new WeakMap<object, ReturnType<typeof createBranchMessageCache>>();
export function clearBranchCache(store: object) { messageCaches.delete(store); }

export function branchCache(store: object) {
  let cached = messageCaches.get(store);
  if (!cached) { cached = createBranchMessageCache(); messageCaches.set(store, cached); }
  return cached;
}

// The pool accumulates snapshot windows and out-of-order page fetches; emit it
// chronologically so newest-last readers (prompt recall) walk it correctly.
// A stable sort keeps equal-timestamp entries in arrival order.
export function poolEntries(pool: Map<string, RawSessionEntry>) {
  return [...pool.values()].sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
}

export function fetchWindow(store: HistoryState, leafId: string | null, limit: number, byteLimit = SNAPSHOT_WINDOW_BYTES, singlePage = false) {
  const current = store.current;
  if (!current) return Promise.resolve();
  const generation = store.poolGeneration;
  // Automatic top-ups and viewport fill checks share a page already in
  // flight; neither promises to fill its entire requested turn count.
  const initial = branchCache(store)(current.entries, leafId, limit);
  // A response can update Vue before its promise settles. A newly exposed
  // ancestor must not join the completed read of the previous page.
  const key = `${leafId ?? ""}:${initial.missingParentId ?? ""}:${singlePage ? "page" : limit}:${byteLimit}`;
  // One load per window: later callers wait on the same promise instead of
  // returning before the entries they asked about exist.
  const inFlight = store.windowInFlight.get(key);
  if (inFlight) return inFlight;
  if (leafId) store.windowAttempts.add(leafId);
  const task = (async () => {
    try {
      let history = initial;
      while (history.missingParentId) {
        const cursor = history.missingParentId;
        const turns = history.messages.filter(message => message.role === "user").length;
        const result = await desktop.invoke("session.branchWindow",
          { session: current.session.path, leafId: cursor,
            limit: Math.min(500, Math.max(1, limit - turns)), bytes: byteLimit });
        const now = store.current;
        if (!now || generation !== store.poolGeneration || now.session.path !== current.session.path || now.graph?.epoch !== current.graph?.epoch) return;
        validateHistoryWindow(result, current.session.path, current.graph?.epoch);
        for (const entry of result.entries) store.entryPool.set(entry.id, entry);
        now.entries = markRaw(poolEntries(store.entryPool));
        store.poolRevision++;
        history = branchCache(store)(now.entries, leafId, limit);
        // A failed/stale read must not fabricate a root or spin. Keep the
        // missing ancestor retryable even if the server reports no more.
        if (singlePage || history.missingParentId === cursor
          || history.messages.filter(message => message.role === "user").length >= limit) break;
      }
    } catch {
      // Leave the ancestry incomplete so an explicit request can retry.
    }
  })().finally(() => {
    if (store.windowInFlight.get(key) === task) store.windowInFlight.delete(key);
  });
  store.windowInFlight.set(key, task);
  return task;
}
