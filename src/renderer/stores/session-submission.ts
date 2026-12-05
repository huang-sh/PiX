import type {
  AgentControl,
  BranchMessage,
  NodePromptOverride,
  PromptImage,
  PromptOverrideInput,
  RuntimeModel,
  SessionSnapshot,
} from "../../shared/types";
import { entryAnchorForNode } from "../../shared/session";
import { desktop } from "../api";
import type { ComposerDraft } from "../lib/composer-submission";
import { i18n } from "../i18n";
import { trackEvent } from "../experimental/history";
import { useLayoutStore } from "./layout";
import { useNoticeStore } from "./notice";
import { useSettingsStore } from "./settings";

const TRUNCATE = 24;
function truncate(text: string): string {
  return text.length > TRUNCATE ? `${text.slice(0, TRUNCATE)}…` : text;
}

/** A prompt sent on the user's behalf and not yet admitted by the runtime; shown until its turn exists. */
export interface PendingPrompt {
  projectId: string;
  sessionPath: string;
  requestId?: string;
  message: BranchMessage;
  knownEntryIds: string[];
  targetNodeId: string | null;
  columnId?: string;
  columnDraft?: ComposerDraft;
  resolvedNodeId?: string;
  model?: RuntimeModel | null;
  thinkingLevel?: string;
}

export const SETTINGS_RELOAD_QUIET_MS = 400;
let settingsReloadTimer: ReturnType<typeof setTimeout> | undefined;

interface SubmissionView {
  activeProjectId: string;
  current?: SessionSnapshot;
  viewRequest: number;
  focusedNode: string | null;
  promptPreviewRevision: number;
  pendingPrompts: Record<string, PendingPrompt>;
  currentPendingPrompts: PendingPrompt[];
  applySnapshot(snapshot: SessionSnapshot): void;
  control<T = SessionSnapshot>(input: AgentControl): Promise<T>;
  abortLabel(input: AgentControl): string | null;
  sendPromptLabel(input: AgentControl): string | null;
  prompt(
    text: string,
    targetNodeId?: string | null,
    model?: RuntimeModel | null,
    thinkingLevel?: string,
    images?: PromptImage[],
  ): Promise<void>;
}

/** Input sent to the agent, and the control requests that carry it. */
export const submissionActions = {
  async control<T = SessionSnapshot>(this: SubmissionView, input: AgentControl) {
    const project = this.activeProjectId,
      path = this.current?.session.path,
      request = this.viewRequest;
    const originGraph = this.current?.graph;
    // Abort/lock entries are captured before the IPC settles: the abort run
    // disappears from the snapshot, so its name must be read from the pre-stop graph.
    const abortLabel = this.abortLabel(input);
    const sendLabel = this.sendPromptLabel(input);
    const result = await desktop.invoke<T>("agent.control", input);
    if (
      input.action === "reload" &&
      project === this.activeProjectId &&
      path === this.current?.session.path &&
      request === this.viewRequest
    )
      this.promptPreviewRevision++;
    if (result && typeof result === "object" && "projection" in result) {
      const snapshot = result as unknown as SessionSnapshot;
      const graph = this.current?.graph;
      // Returning to the same runtime still needs its admission reply. A new
      // graph epoch or a different session must never adopt that old result.
      const sameOrigin = originGraph?.id === graph?.id && originGraph?.epoch === graph?.epoch;
      const sameGraph = graph && snapshot.graph?.id === graph.id && snapshot.graph.epoch === graph.epoch;
      if (
        project === this.activeProjectId &&
        path === this.current?.session.path &&
        (request === this.viewRequest ? sameOrigin || sameGraph : input.action === "promptAt" && sameGraph)
      )
        this.applySnapshot(snapshot);
    }
    if (abortLabel) trackEvent({ kind: "abortRun", label: abortLabel });
    if (sendLabel) trackEvent({ kind: "sendPrompt", label: sendLabel });
    return result;
  },
  // Settings writes reach a running session only through a reload. One per
  // committed change would hammer the session, so bursts coalesce behind a
  // quiet period. A reload that comes due mid-stream re-arms instead of
  // dropping: the queue lives here, not on the settings page that asked for
  // it, so closing that page cannot lose the reload.
  scheduleSettingsReload(this: SubmissionView) {
    if (!this.current) return;
    clearTimeout(settingsReloadTimer);
    const fire = () => {
      if (!this.current) return;
      if (this.current.runtime.isStreaming || this.current.runtime.isCompacting) {
        settingsReloadTimer = setTimeout(fire, SETTINGS_RELOAD_QUIET_MS);
        return;
      }
      void this.control({ action: "reload" }).catch((error) =>
        useNoticeStore().showNotice(error instanceof Error ? error.message : String(error), "error"),
      );
    };
    settingsReloadTimer = setTimeout(fire, SETTINGS_RELOAD_QUIET_MS);
  },
  // A lock entry names the run/branch it stops when one is identifiable, else
  // it falls back to a generic label. Only abort actions resolve to one.
  abortLabel(this: SubmissionView, input: AgentControl): string | null {
    const action = input.action;
    if (action !== "abort" && action !== "branchAbort") return null;
    const runId = input.action === "branchAbort" ? input.runId : undefined;
    const run = this.current?.graph?.runs.find((candidate) =>
      runId ? candidate.runId === runId : candidate.status === "running",
    );
    const node = run && this.current?.projection.nodes.find((item) => item.id === run.nodeId);
    return node?.title
      ? i18n.global.t("history.abortRun", { name: truncate(node.title) })
      : i18n.global.t("history.abort");
  },
  // Submitted input can start model/tool work, including input queued behind
  // the current turn, so sending seals the history journal as a lock.
  sendPromptLabel(this: SubmissionView, input: AgentControl): string | null {
    const action = input.action;
    if (!["prompt", "promptAt", "steer", "followUp"].includes(action)) return null;
    const text = "text" in input && input.text.trim() ? input.text : "";
    return i18n.global.t("history.sendPrompt", { text: truncate(text) || "…" });
  },
  async prompt(
    this: SubmissionView,
    text: string,
    targetNodeId?: string | null,
    model?: RuntimeModel | null,
    thinkingLevel?: string,
    images?: PromptImage[],
  ) {
    const project = this.activeProjectId,
      path = this.current?.session.path,
      request = this.viewRequest;
    const value = text.trim();
    if (!value && !images?.length) return;
    const target = targetNodeId === undefined ? (this.current?.projection.activeNodeId ?? null) : targetNodeId;
    const id = `pending:${crypto.randomUUID()}`;
    const pending: PendingPrompt = {
      projectId: project,
      sessionPath: path ?? "",
      message: {
        entryId: id,
        turnId: id,
        role: "user",
        text: value,
        ...(images?.length ? { images } : {}),
        timestamp: new Date().toISOString(),
      },
      knownEntryIds: this.current?.entries.map((entry) => entry.id) ?? [],
      targetNodeId: target,
      model,
      thinkingLevel,
    };
    this.pendingPrompts[id] = pending;
    this.focusedNode = null;
    try {
      await this.control({ action: "prompt", text: value, ...(images?.length ? { images } : {}) });
      if (request === this.viewRequest && project === this.activeProjectId && path === this.current?.session.path)
        this.focusedNode = this.current?.projection.activeNodeId ?? this.focusedNode;
    } finally {
      delete this.pendingPrompts[id];
    }
  },
  // follow: false serves pinned chat columns: the submission starts on its
  // branch, but the primary column must keep showing the current selection.
  async promptAt(
    this: SubmissionView,
    nodeId: string | null,
    text: string,
    model?: RuntimeModel | null,
    thinkingLevel?: string,
    images?: PromptImage[],
    options?: {
      forceFork?: boolean;
      worktree?: boolean;
      worktreeBranch?: string;
      follow?: boolean;
      columnId?: string;
      requestId?: string;
      promptOverride?: NodePromptOverride | null;
    },
  ) {
    const current = this.current;
    const project = this.activeProjectId,
      request = this.viewRequest;
    if (!current || (!text.trim() && !images?.length)) return;
    let promptOverride: PromptOverrideInput | undefined;
    if (options?.promptOverride === null) promptOverride = { off: true };
    else if (options?.promptOverride) {
      const { name, mode } = options.promptOverride;
      const persona = useSettingsStore().settings?.app.personas?.find((item) => item.name === name);
      if (!persona) throw new Error(`Unknown persona: ${name}`);
      promptOverride = { name, mode, text: persona.text };
    }
    if (current.graph) {
      const requestId = options?.requestId ?? crypto.randomUUID();
      const pending: PendingPrompt = {
        projectId: project,
        sessionPath: current.session.path,
        requestId,
        targetNodeId: nodeId,
        model,
        thinkingLevel,
        columnId: options?.columnId,
        columnDraft: options?.columnId ? useLayoutStore().chatColumnComposers[options.columnId]?.draft : undefined,
        message: {
          entryId: `pending:${requestId}`,
          turnId: `pending:${requestId}`,
          role: "user",
          text,
          images,
          timestamp: new Date().toISOString(),
        },
        knownEntryIds: current.entries.map((entry) => entry.id),
      };
      this.pendingPrompts[pending.message.entryId] = pending;
      if (options?.follow !== false) this.focusedNode = pending.message.entryId;
      try {
        const result = await this.control<SessionSnapshot>({
          action: "promptAt",
          requestId,
          nodeId,
          text,
          provider: model?.provider,
          modelId: model?.id,
          thinkingLevel,
          images,
          ...(nodeId === null ? { requireEmptySession: true } : {}),
          ...(options?.forceFork ? { forceFork: true } : {}),
          ...(options?.worktree ? { worktree: true } : {}),
          ...(options?.worktree && options.worktreeBranch ? { worktreeBranch: options.worktreeBranch } : {}),
          ...(promptOverride ? { promptOverride } : {}),
        });
        if (
          project !== this.activeProjectId ||
          current.session.path !== this.current?.session.path ||
          current.graph.epoch !== this.current?.graph?.epoch
        )
          return;
        // Progress broadcasts may already be newer than this remote reply.
        const run =
          this.current?.graph?.runs.find((r) => r.requestId === requestId) ??
          result.graph?.runs.find((r) => r.requestId === requestId);
        const focus =
          pending.resolvedNodeId ?? run?.nodeId ?? (run?.status === "running" ? `pending:${run.runId}` : nodeId);
        if (focus && pending.columnId) {
          const layout = useLayoutStore();
          if (layout.chatColumnComposers[pending.columnId]?.draft === pending.columnDraft)
            layout.advanceChatColumn(pending.columnId, focus);
        }
        if (
          request === this.viewRequest &&
          run &&
          options?.follow !== false &&
          (this.focusedNode === pending.message.entryId || this.focusedNode === `pending:${run.runId}`)
        )
          this.focusedNode = focus;
        return focus ?? undefined;
      } finally {
        delete this.pendingPrompts[pending.message.entryId];
        if (
          project === this.activeProjectId &&
          current.session.path === this.current?.session.path &&
          this.focusedNode === pending.message.entryId
        )
          this.focusedNode = nodeId;
      }
    }
    const node = nodeId ? current.projection.nodes.find((item) => item.id === nodeId) : undefined;
    if (nodeId && !node) return;
    if (node && current.projection.activeNodeId !== nodeId) {
      const anchor = entryAnchorForNode(current.projection, node.id);
      if (!anchor || !current.runtime.available) return;
      await this.control({ action: "navigateTree", entryId: anchor });
    }
    if (
      model &&
      (this.current?.runtime.model?.provider !== model.provider || this.current.runtime.model.id !== model.id)
    )
      // Session-scoped, like the TUI's model switch: the profile default stays
      // put, so a new session still starts from whatever Pi resolved for it.
      await this.control({ action: "setModel", provider: model.provider, modelId: model.id });
    if (thinkingLevel && this.current?.runtime.thinkingLevel !== thinkingLevel)
      await this.control({ action: "setThinking", level: thinkingLevel });
    if (promptOverride) await this.control({ action: "setPromptOverride", ...promptOverride });
    await this.prompt(text, nodeId, model, thinkingLevel, images);
    return this.current?.projection.activeNodeId ?? undefined;
  },
};
