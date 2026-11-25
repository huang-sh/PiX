import { defineStore } from "pinia";
import { markRaw } from "vue";
import type {
  AgentActivity,
  PromptImage,
  RuntimeModel,
  SessionSnapshot,
  SessionSummary,
} from "../../shared/types";
import { reduceAgentActivity } from "../../shared/agent-stream";
import { deliversPendingTurn } from "../../shared/session";
import { desktop } from "../api";

// The chat panel registers its DOM handle here: focus moves and the
// focus-state check behind Ctrl+E belong to whichever panel is mounted, while
// the runtime state below must survive the panel being hidden.
export interface PixiePanelHandle {
  containsFocus(): boolean;
  focus(): void;
}
let panel: PixiePanelHandle | undefined;
export function registerPixiePanel(handle?: PixiePanelHandle) {
  panel = handle;
}

// Composer draft shape shared with PromptComposer's draftState, so the text
// (and attachments) survive hiding the card.
export interface PixieDraft {
  text: string;
  images: PromptImage[];
  busy: boolean;
  readingImages: boolean;
  error: string;
}

export const usePixieStore = defineStore("pixie", {
  state: () => ({
    visible: false,
    snapshot: undefined as SessionSnapshot | undefined,
    /** Saved Pixie conversations for the history picker. */
    sessions: [] as SessionSummary[],
    /** Listing failure, kept in the picker: the conversation itself stays usable. */
    sessionsError: "",
    activity: undefined as AgentActivity | undefined,
    /** Optimistic user turn, shown until the send reply carries the real entry. */
    pending: undefined as { text: string; images?: PromptImage[]; timestamp: string; knownEntryIds: Set<string> } | undefined,
    draft: { text: "", images: [], busy: false, readingImages: false, error: "" } as PixieDraft,
    models: [] as RuntimeModel[],
    /** Local model/thinking overrides; undefined follows the session's own. */
    model: undefined as RuntimeModel | null | undefined,
    thinking: undefined as string | undefined,
    error: "",
    /** Single-flight init promise: a fresh store instance starts a fresh flight. */
    initFlight: undefined as Promise<void> | undefined,
  }),
  getters: {
    ready(state): boolean {
      return Boolean(state.snapshot);
    },
    running(state): boolean {
      // pending marks the whole send flight: from submit to the settled reply,
      // so the stop control appears immediately and a second Enter cannot queue.
      return Boolean(state.pending || state.snapshot?.runtime.isStreaming || state.activity?.active);
    },
  },
  actions: {
    show() {
      this.visible = true;
      panel?.focus();
      void this.ensure();
    },
    hide() {
      this.visible = false;
    },
    // Ctrl+E: hidden → show; visible but focus elsewhere → focus the input;
    // focus already inside → collapse. One key never both closes and reopens.
    activate() {
      if (!this.visible) this.show();
      else if (panel?.containsFocus()) this.hide();
      else panel?.focus();
    },
    async ensure() {
      this.error = "";
      try {
        // A failed init must be retryable: the flight is cached only while it runs.
        await (this.initFlight ??= this.initialize().finally(() => {
          this.initFlight = undefined;
        }));
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error);
      }
    },
    async initialize() {
      // Models don't gate input: the picker fills in behind the snapshot, and
      // a catalog failure must not block the first send.
      if (!this.models.length) void this.loadModels().catch(() => {});
      const previous = this.snapshot;
      const snapshot = await desktop.invoke("pixie.ensure");
      if (this.snapshot === previous) this.applySnapshot(snapshot);
    },
    async loadModels() {
      this.models = await desktop.invoke<RuntimeModel[]>("agent.control", { action: "getModels" });
    },
    applySnapshot(snapshot: SessionSnapshot) {
      // The reply crosses two process boundaries (host, then the Pixie
      // subprocess); a stale or mismatched peer must report itself instead of
      // crashing here with an opaque TypeError.
      if (!snapshot || typeof snapshot !== "object" || !snapshot.projection)
        throw new Error("Pixie returned an invalid session snapshot");
      snapshot.entries = markRaw(snapshot.entries);
      snapshot.projection = markRaw(snapshot.projection);
      if (this.snapshot?.session.id !== snapshot.session.id) {
        this.model = undefined;
        this.thinking = undefined;
        this.activity = undefined;
      }
      this.snapshot = snapshot;
      // Match only entries the send never saw: repeating a sent text must not
      // let the older turn clear the pending one.
      const pending = this.pending;
      if (pending && deliversPendingTurn(snapshot.projection.messages, pending.text, pending.knownEntryIds))
        this.pending = undefined;
      this.retireSettledActivity();
    },
    /** The live section dies with the run, but only once its turn is in the
     *  history (pending gone) — otherwise the reply could flash it away. */
    retireSettledActivity() {
      if (this.snapshot && !this.snapshot.runtime.isStreaming &&
        this.activity && !this.activity.active && !this.pending)
        this.activity = undefined;
    },
    async send(text: string, images?: PromptImage[]) {
      if (!this.snapshot) await this.ensure();
      if (!this.snapshot || this.running) return false;
      const expectedSessionId = this.snapshot.session.id;
      this.pending = {
        text,
        images: images?.length ? images : undefined,
        timestamp: new Date().toISOString(),
        knownEntryIds: new Set(this.snapshot.entries.map(entry => entry.id)),
      };
      try {
        const snapshot = await desktop.invoke("pixie.send", {
          text, expectedSessionId,
          ...(images?.length ? { images } : {}),
          ...(this.model ? { provider: this.model.provider, modelId: this.model.id } : {}),
          ...(this.thinking ? { thinkingLevel: this.thinking } : {}),
        });
        if (this.snapshot.session.id === expectedSessionId) this.applySnapshot(snapshot);
        // The reply closes the turn: it supersedes the optimistic message even
        // if the projection match above somehow missed the entry.
        this.pending = undefined;
        this.retireSettledActivity();
        this.error = "";
        return true;
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error);
        // PromptComposer restores the draft on a failed submit; the pending
        // turn must go with it or the card would show a message never sent.
        this.pending = undefined;
        return false;
      }
    },
    async stop() {
      try {
        await desktop.invoke("pixie.stop");
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error);
      }
    },
    async newSession() {
      if (this.running) return;
      try {
        this.applySnapshot(await desktop.invoke("pixie.newSession"));
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error);
      }
    },
    async loadSessions() {
      try {
        this.sessions = (await desktop.invoke("pixie.sessions")).sessions;
        this.sessionsError = "";
      } catch (error) {
        this.sessionsError = error instanceof Error ? error.message : String(error);
      }
    },
    async switchSession(path: string) {
      if (this.running) return;
      try {
        this.applySnapshot(await desktop.invoke("pixie.switchSession", { path }));
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error);
      }
    },
    // Pi events arrive re-tagged as desktop "pixie" events; the payload is
    // the runtime's agent, snapshot or notice event.
    onEvent(event: { type?: string; payload?: unknown } | undefined) {
      if (!event) return;
      if (event.type === "snapshot") {
        // A dead or mismatched peer is reported like any other Pixie error; it
        // must not throw out of the shared desktop event pipeline.
        try { this.applySnapshot(event.payload as SessionSnapshot); }
        catch (error) { this.error = error instanceof Error ? error.message : String(error); }
      } else if (event.type === "agent") {
        this.activity = reduceAgentActivity(this.activity, event.payload);
        // The turn's reply snapshot usually wins the race against this event
        // (the forwarder defers it a tick), so the settle itself must retire
        // the live section too — or the working indicator sticks forever.
        this.retireSettledActivity();
      } else if (event.type === "notice") {
        // Only failures reach the card's error strip; info notices (login
        // progress and the like) have no surface here and stay silent.
        const payload = event.payload as { message?: string; level?: string } | undefined;
        if (payload?.message && payload.level === "error") this.error = payload.message;
      }
    },
  },
});
