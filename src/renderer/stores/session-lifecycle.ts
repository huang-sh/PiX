import type { AgentControl, SessionSnapshot, SessionSummary } from "../../shared/types";
import { isSessionRunning } from "../../shared/session";
import { desktop } from "../api";
import { i18n } from "../i18n";
import { track, trackEvent } from "../experimental/history";
import { useNoticeStore } from "./notice";
import { useWorkspaceStore } from "./workspace";
import { displayName } from "./session-library";
import type { PendingPrompt } from "./session-submission";

interface LifecycleView {
  loading: boolean;
  creation: { request: number; status: "pending" | "ready" | "failed"; path?: string; error?: string } | undefined;
  creating: boolean;
  activeProjectId: string;
  viewRequest: number;
  focusedNode: string | null;
  sessions: SessionSummary[];
  current?: SessionSnapshot;
  marks: { pinned: string[]; archivedSessions: string[] };
  pendingPrompts: Record<string, PendingPrompt>;
  deletingNode: boolean;
  deleteBlockedReason: string | undefined;
  refresh(): Promise<void>;
  open(path: string, request?: number, projectOnly?: boolean): Promise<void>;
  loadCommands(): Promise<void>;
  control<T = SessionSnapshot>(input: AgentControl): Promise<T>;
  applySnapshot(snapshot: SessionSnapshot): void;
  applyCreate(sessionName?: string): Promise<SessionSnapshot | null>;
  createFresh(sessionName?: string): Promise<SessionSnapshot | undefined>;
  applyRename(path: string, name: string): Promise<void>;
  applyDeletion(path: string, sessions: SessionSummary[]): void;
  syncProject(): void;
}

/** The session list's mutations: creating, importing, renaming and removing sessions, and deleting or exporting a turn. */
export const lifecycleActions = {
  async stop(this: LifecycleView, path: string, projectId?: string) {
    try {
      await desktop.invoke("session.stop", { path, ...(projectId ? { projectId } : {}) });
    } catch (error) {
      useNoticeStore().showNotice(error instanceof Error ? error.message : String(error), "error");
      return;
    }
    await this.refresh();
  },
  async deleteNode(this: LifecycleView, id: string) {
    if (!this.current || this.deleteBlockedReason) return;
    const graphId = this.current.graph!.id;
    const request = this.viewRequest;
    const node = this.current.projection.nodes.find((item) => item.id === id);
    this.deletingNode = true;
    try {
      const snapshot = await desktop.invoke<SessionSnapshot>("agent.control", {
        action: "deleteNode",
        nodeId: id,
        graphId,
      });
      // The turn is gone from disk the moment the invoke settles, so the
      // lock must be journaled on success alone; the snapshot adoption is
      // the only part tied to the view still matching.
      trackEvent({
        kind: "deleteTurn",
        label: i18n.global.t("history.deleteTurn", { name: node?.title || id }),
      });
      if (request === this.viewRequest && this.current?.graph?.id === graphId) {
        this.applySnapshot(snapshot);
      }
    } finally {
      this.deletingNode = false;
    }
  },
  // Copies the chosen conversation range into a new standalone graph; the source
  // graph is untouched, so the list only gains one entry.
  async exportBranchSession(this: LifecycleView, id: string, direction: "ancestors" | "descendants") {
    const graphId = this.current?.graph?.id;
    if (!graphId) return;
    const result = await this.control<{ path: string }>({
      action: "exportBranchSession",
      nodeId: id,
      graphId,
      direction,
    });
    await this.refresh();
    return result;
  },
  async create(this: LifecycleView) {
    if (this.creating) return;
    if (useWorkspaceStore().project && this.creation?.status !== "failed") {
      const project = this.activeProjectId;
      const current = this.current;
      const candidates = current
        ? [
            this.sessions.find((item) => item.path === current.session.path) ?? current.session,
            ...this.sessions.filter((item) => item.path !== current.session.path),
          ]
        : this.sessions;
      const isEmpty = (item: SessionSummary) =>
        item.messageCount === 0 &&
        !item.running &&
        !this.marks.archivedSessions.includes(item.path) &&
        !Object.values(this.pendingPrompts).some(
          (pending) => pending.projectId === project && pending.sessionPath === item.path,
        );
      const canReuse = (snapshot: SessionSnapshot) =>
        isEmpty(snapshot.session) &&
        // Main-line windows can be empty while branches exist or are still loading.
        !snapshot.projection.nodes.length &&
        !snapshot.graph?.branchCount &&
        !snapshot.entries.some((entry) => entry.type === "message") &&
        snapshot.runtime.available &&
        !isSessionRunning(snapshot) &&
        !snapshot.graph?.storageError &&
        !snapshot.graph?.recoveredInputs?.length;
      for (const candidate of candidates) {
        if (!isEmpty(candidate)) continue;
        if (candidate.path === this.current?.session.path && !this.loading) {
          // Keeping the current view also preserves its unsent composer draft.
          if (canReuse(this.current)) return;
          continue;
        }
        const request = ++this.viewRequest;
        await this.open(candidate.path, request);
        if (project !== this.activeProjectId || request !== this.viewRequest) return;
        // Cached rows can become used, busy or read-only before they open.
        if (this.current && canReuse(this.current)) return;
      }
    }
    await this.createFresh();
  },
  async createFresh(this: LifecycleView, sessionName?: string) {
    const snapshot = await this.applyCreate(sessionName);
    if (!snapshot) return;
    const createdPath = snapshot.session.path;
    // Redo recreates a fresh session (a new path each time); the label from
    // the original creation is reused so the entry stays readable.
    track({
      kind: "createSession",
      label: i18n.global.t("history.createSession", { name: displayName(snapshot.session as SessionSummary) }),
      undo: async () => {
        // pristineOnly makes the backend refuse when the file grew message
        // entries the journal never sealed behind a lock.
        const result = await desktop.invoke("session.delete", {
          path: createdPath,
          confirmed: true,
          pristineOnly: true,
        });
        if (result.cancelled || result.skipped) return false;
        this.applyDeletion(createdPath, result.sessions);
        return true;
      },
      redo: async () => {
        await this.applyCreate(sessionName);
        return true;
      },
    });
    return snapshot;
  },
  async applyCreate(this: LifecycleView, sessionName?: string): Promise<SessionSnapshot | null> {
    if (this.creating) return null;
    if (!useWorkspaceStore().project) {
      useNoticeStore().showNotice(i18n.global.t("notice.openProjectFirst"), "warning");
      return null;
    }
    const request = ++this.viewRequest;
    const project = this.activeProjectId;
    this.loading = true;
    this.creation = { request, status: "pending" };
    try {
      const snapshot = await this.control<SessionSnapshot>({
        action: "newSession",
        ...(sessionName !== undefined ? { sessionName } : {}),
      });
      // Only an actual session/project selection releases this creation.
      // A failed navigation may advance viewRequest while leaving this view intact.
      if (this.creation?.request !== request || project !== this.activeProjectId) return null;
      // The reply is authoritative for the new file, and the broadcast event may
      // still be in flight: without adopting it here the list and slash commands
      // would keep serving the session that was just replaced.
      if (snapshot.session.path !== this.current?.session.path) this.applySnapshot(snapshot);
      this.creation = { request, status: "ready", path: snapshot.session.path };
      this.focusedNode = this.current?.projection.activeNodeId ?? null;
      await Promise.all([this.refresh(), this.loadCommands()]);
      return snapshot;
    } catch (error) {
      if (this.creation?.request === request && this.creating)
        this.creation = { request, status: "failed", error: error instanceof Error ? error.message : String(error) };
      throw error;
    } finally {
      // A failed project switch can supersede the view without replacing it.
      // Only this creation owns its pending flag.
      if (this.creation?.request === request && this.creating) this.creation = undefined;
      if (request === this.viewRequest) this.loading = false;
    }
  },
  async importSession(this: LifecycleView) {
    const result = await desktop.invoke("session.import");
    if (!result) return;
    this.sessions = result.sessions;
    this.syncProject();
    if (result.imported) await this.open(result.imported);
  },
  async rename(this: LifecycleView, path: string, name: string) {
    const previous = this.sessions.find((session) => session.path === path);
    const prevName = previous?.name ?? "";
    const labelName = previous ? displayName(previous) : path;
    await this.applyRename(path, name);
    track({
      kind: "renameSession",
      label: i18n.global.t("history.renameSession", { name: labelName, newname: name }),
      undo: async () => {
        await this.applyRename(path, prevName);
        return true;
      },
      redo: async () => {
        await this.applyRename(path, name);
        return true;
      },
    });
  },
  async applyRename(this: LifecycleView, path: string, name: string) {
    const result = await desktop.invoke("session.rename", { path, name });
    this.sessions = result.sessions;
    if (result.current) this.applySnapshot(result.current);
    this.syncProject();
  },
  async remove(this: LifecycleView, path: string, confirmed = false) {
    const target = this.sessions.find((session) => session.path === path);
    const labelName = target ? displayName(target) : path;
    const result = await desktop.invoke("session.delete", confirmed ? { path, confirmed } : { path });
    if (!result.cancelled) {
      this.applyDeletion(path, result.sessions);
      trackEvent({ kind: "deleteSession", label: i18n.global.t("history.deleteSession", { name: labelName }) });
    }
  },
};
