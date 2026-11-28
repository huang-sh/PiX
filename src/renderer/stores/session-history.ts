import { markRaw } from "vue";
import { desktop } from "../api";
import { createBranchMessageCache } from "../lib/session-view";
import { validateHistoryWindow, SNAPSHOT_TURN_LIMIT, SNAPSHOT_WINDOW_BYTES } from "../../shared/session";
import type { BranchMessage, RawSessionEntry, SessionSnapshot } from "../../shared/types";
import { i18n } from "../i18n";
import type { PendingPrompt } from "./session-submission";

interface HistoryState {
  current?: SessionSnapshot;
  poolGeneration: number;
  poolRevision: number;
  entryPool: Map<string, RawSessionEntry>;
  windowAttempts: Set<string>;
  windowInFlight: Map<string, Promise<void>>;
}

type BranchHistory = ReturnType<ReturnType<typeof createBranchMessageCache>>;
interface WindowRequest {
  limit: number;
  bytes: number;
}

/** The history a chat column last showed for a node, with its paging flags. */
export type ShownWindow = {
  messages: BranchMessage[];
  hasEarlier: boolean;
  complete: boolean;
  missingParentId: string | null;
};

/** The store as its paging, search and recall actions read it. */
export interface HistoryView extends HistoryState {
  poolKey: string;
  shownWindows: Map<string, ShownWindow>;
  searchResults: string[];
  searchToken: number;
  promptRecall: string[];
  promptRecallKey: string;
  promptRecallRequest: number;
  currentPendingPrompts: PendingPrompt[];
  windowLeafFor(id: string | null): string | null;
  windowRequestFor(leaf: string | null, turns: number, complete: boolean, automatic?: boolean): WindowRequest | null;
  windowPlanFor(
    id: string | null,
    turns: number,
    automatic?: boolean,
  ): { leaf: string | null; history: BranchHistory; request: WindowRequest | null } | null;
  fetchWindow(leafId: string | null, limit: number, byteLimit?: number, singlePage?: boolean): Promise<void>;
}

const messageCaches = new WeakMap<object, ReturnType<typeof createBranchMessageCache>>();
export function clearBranchCache(store: object) {
  messageCaches.delete(store);
}

export function branchCache(store: object) {
  let cached = messageCaches.get(store);
  if (!cached) {
    cached = createBranchMessageCache();
    messageCaches.set(store, cached);
  }
  return cached;
}

// The pool accumulates snapshot windows and out-of-order page fetches; emit it
// chronologically so newest-last readers (prompt recall) walk it correctly.
// A stable sort keeps equal-timestamp entries in arrival order.
export function poolEntries(pool: Map<string, RawSessionEntry>) {
  return [...pool.values()].sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
}

export function fetchWindow(
  store: HistoryState,
  leafId: string | null,
  limit: number,
  byteLimit = SNAPSHOT_WINDOW_BYTES,
  singlePage = false,
) {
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
        const turns = history.messages.filter((message) => message.role === "user").length;
        const result = await desktop.invoke("session.branchWindow", {
          session: current.session.path,
          leafId: cursor,
          limit: Math.min(500, Math.max(1, limit - turns)),
          bytes: byteLimit,
        });
        const now = store.current;
        if (
          !now ||
          generation !== store.poolGeneration ||
          now.session.path !== current.session.path ||
          now.graph?.epoch !== current.graph?.epoch
        )
          return;
        validateHistoryWindow(result, current.session.path, current.graph?.epoch);
        for (const entry of result.entries) store.entryPool.set(entry.id, entry);
        now.entries = markRaw(poolEntries(store.entryPool));
        store.poolRevision++;
        history = branchCache(store)(now.entries, leafId, limit);
        // A failed/stale read must not fabricate a root or spin. Keep the
        // missing ancestor retryable even if the server reports no more.
        if (
          singlePage ||
          history.missingParentId === cursor ||
          history.messages.filter((message) => message.role === "user").length >= limit
        )
          break;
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

/** History reads of the open session: the window a panel shows, graph search and composer recall. */
export const historyActions = {
  messageWindowFor(this: HistoryView, id: string | null, limit: number) {
    void this.poolRevision; // re-run when window fetches grow the entry pool
    const current = this.current;
    if (!current) return { messages: [] as BranchMessage[], hasEarlier: false };
    const run = current.graph?.runs.find((run) => `pending:${run.runId}` === id && run.pending);
    const pending = run?.pending;
    const optimistic = this.currentPendingPrompts.filter(
      (pending) => pending.targetNodeId === id || pending.message.entryId === id,
    );
    const adjusted = Math.max(0, limit - (pending ? 1 : optimistic.length));
    const plan = this.windowPlanFor(id, adjusted, true);
    if (!plan) return { messages: [] as BranchMessage[], hasEarlier: false };
    const { leaf, history, request } = plan;
    if (request) void this.fetchWindow(leaf, request.limit, request.bytes, true);
    const hasEarlier = history.hasEarlier || !history.complete;
    if (pending)
      return {
        ...history,
        hasEarlier,
        messages: [
          ...history.messages,
          {
            entryId: `pending:${run!.runId}`,
            turnId: `pending:${run!.runId}`,
            role: "user" as const,
            text: pending.text,
            images: pending.images,
            timestamp: "",
          },
        ],
      };
    if (optimistic.length)
      return {
        ...history,
        hasEarlier,
        messages: [...history.messages, ...optimistic.map((pending) => pending.message)],
      };
    // The node's newest entry is still being fetched: a column keeps what it
    // showed rather than blanking until the read returns.
    const shown = history.missingParentId === leaf && leaf !== null ? this.shownWindows.get(id ?? "") : undefined;
    if (shown) return shown;
    const window: ShownWindow = { ...history, hasEarlier };
    if (window.messages.length) this.shownWindows.set(id ?? "", window);
    return window;
  },
  /** The ancestry a chat panel shows for `id`, including turns it has not
   * persisted yet. Shared so a page request targets the same line. */
  windowLeafFor(this: HistoryView, id: string | null) {
    const current = this.current;
    if (!current) return null;
    const node = current.projection.nodes.find((item) => item.id === id);
    const run = current.graph?.runs.find((run) => `pending:${run.runId}` === id && run.pending);
    const pending = run?.pending;
    const optimistic = this.currentPendingPrompts.filter(
      (pending) => pending.targetNodeId === id || pending.message.entryId === id,
    );
    const optimisticGraph = optimistic.find((pending) => pending.requestId);
    const parent = pending
      ? current.projection.nodes.find((item) => item.id === pending.parentNodeId)
      : optimisticGraph
        ? current.projection.nodes.find((item) => item.id === optimisticGraph.targetNodeId)
        : node;
    return parent?.leafEntryId ?? (pending || optimisticGraph ? null : current.projection.leafId);
  },
  /** Only a missing ancestor needs IPC; locally buffered turns can always
   * be revealed, even after a previous fetch reached the root. */
  windowRequestFor(this: HistoryView, leaf: string | null, turns: number, complete: boolean, automatic = false) {
    if (!leaf || complete || (automatic && this.windowAttempts.has(leaf))) return null;
    return { limit: Math.max(turns, SNAPSHOT_TURN_LIMIT), bytes: SNAPSHOT_WINDOW_BYTES };
  },
  /** Everything one panel page needs: the leaf it shows, its local window,
   * and the fetch that would extend it — or null with no session open. */
  windowPlanFor(this: HistoryView, id: string | null, turns: number, automatic = false) {
    const current = this.current;
    if (!current) return null;
    const leaf = this.windowLeafFor(id);
    const history = branchCache(this)(current.entries, leaf, turns);
    const covered = history.complete || history.messages.filter((message) => message.role === "user").length >= turns;
    return { leaf, history, request: this.windowRequestFor(leaf, turns, covered, automatic) };
  },
  /** Fills a branch window by paging backward from its first missing ancestor.
   * Automatic loads take one page, then let the panel measure whether it needs
   * more. Explicit loads can cross the per-request turn and byte ceilings. */
  fetchWindow(
    this: HistoryView,
    leafId: string | null,
    limit: number,
    byteLimit = SNAPSHOT_WINDOW_BYTES,
    singlePage = false,
  ) {
    return fetchWindow(this, leafId, limit, byteLimit, singlePage);
  },
  /** Find the main line's last reply even when an unanswered prompt fills the wire window. */
  async lastAssistantText(this: HistoryView): Promise<string | undefined> {
    const current = this.current,
      generation = this.poolGeneration;
    if (!current) return undefined;
    const visible = [...current.projection.messages].reverse().find((message) => message.role === "assistant");
    if (visible) return visible.text;
    const leaf = current.projection.leafId;
    let history = branchCache(this)(current.entries, leaf, Infinity);
    for (;;) {
      const answer = [...history.messages].reverse().find((message) => message.role === "assistant");
      if (answer) return answer.text;
      if (!history.missingParentId) return undefined;
      const cursor = history.missingParentId;
      await this.fetchWindow(cursor, SNAPSHOT_TURN_LIMIT, SNAPSHOT_WINDOW_BYTES, true);
      if (generation !== this.poolGeneration || this.current?.session.path !== current.session.path) return undefined;
      history = branchCache(this)(this.current.entries, leaf, Infinity);
      if (history.missingParentId === cursor) throw new Error(i18n.global.t("notice.historyUnavailable"));
    }
  },
  /** Graph search runs main-side over the full merged history. */
  async runGraphSearch(this: HistoryView, query: string) {
    const token = ++this.searchToken;
    const current = this.current;
    if (!current || !query.trim()) {
      this.searchResults = [];
      return;
    }
    try {
      const result = await desktop.invoke("session.search", { session: current.session.path, query });
      if (token === this.searchToken) this.searchResults = Array.isArray(result?.nodeIds) ? result.nodeIds : [];
    } catch {
      if (token === this.searchToken) this.searchResults = [];
    }
  },
  /** Composer recall over every branch, refreshed as prompts arrive or history is rebuilt. */
  async loadPromptRecall(this: HistoryView) {
    const request = ++this.promptRecallRequest,
      generation = this.poolGeneration;
    const current = this.current;
    if (!current) {
      this.promptRecall = [];
      this.promptRecallKey = "";
      return;
    }
    const key = `${this.poolKey}\0${current.projection.nodes.length}`;
    // Switching or rebuilding history must not serve the previous list
    // while its replacement is in flight.
    if (this.promptRecallKey !== key) {
      this.promptRecallKey = key;
      this.promptRecall = [];
    }
    try {
      const result = await desktop.invoke("session.prompts", { session: current.session.path });
      if (
        request === this.promptRecallRequest &&
        generation === this.poolGeneration &&
        this.current?.session.path === current.session.path &&
        this.current?.graph?.epoch === current.graph?.epoch &&
        this.promptRecallKey === key
      )
        this.promptRecall = Array.isArray(result?.prompts) ? result.prompts : [];
    } catch {
      // Recall is a convenience: a failed lookup keeps the local pool's list.
    }
  },
};
