import { defineStore } from "pinia";
import { markRaw, shallowReactive } from "vue";
import type {
  AgentActivity,
  PixieTaskRow,
  PromptImage,
  RuntimeModel,
  SessionSnapshot,
  SessionSummary,
} from "../../shared/types";
import { reduceAgentActivity } from "../../shared/agent-stream";
import { deliversPendingTurn } from "../../shared/session";
import type { SkillControl } from "../../shared/contracts";
import { desktop } from "../api";
import type { ComposerDraft } from "../lib/composer-submission";
import { useLayoutStore } from "./layout";
import { useSettingsStore } from "./settings";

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
export type PixieDraft = Pick<ComposerDraft, "text" | "images" | "busy" | "readingImages" | "error">;

/** A conversation's list title: its name, else its opening prompt. */
export const conversationTitle = (row: SessionSummary, untitled: string) => row.name || row.firstMessage || untitled;

interface ConversationSwitch {
  target: string;
  done?: Promise<void>;
  foreground?: SessionSnapshot;
  activity?: AgentActivity;
}

function validateSnapshot(snapshot: SessionSnapshot) {
  if (!snapshot?.projection || !snapshot.session) throw new Error("Pixie returned an invalid session snapshot");
}

function stageForeground(change: ConversationSwitch, snapshot: SessionSnapshot) {
  const previous = change.foreground;
  if (previous?.session.id !== snapshot.session.id) change.activity = undefined;
  else if (previous.session.modified > snapshot.session.modified) return;
  change.foreground = snapshot;
}

export const usePixieStore = defineStore("pixie", {
  state: () => ({
    snapshot: undefined as SessionSnapshot | undefined,
    tasks: [] as PixieTaskRow[],
    tasksLoading: false,
    tasksError: "",
    tasksRequest: 0,
    /** Saved Pixie conversations for the session sidebar. */
    sessions: [] as SessionSummary[],
    sessionsLoading: false,
    sessionsRequest: 0,
    /** Listing failure, kept in the sidebar so the conversation stays usable. */
    sessionsError: "",
    activity: undefined as AgentActivity | undefined,
    /** Optimistic user turn, shown until the send reply carries the real entry. */
    pending: undefined as
      { text: string; images?: PromptImage[]; timestamp: string; knownEntryIds: Set<string> } | undefined,
    draft: { text: "", images: [], busy: false, readingImages: false, error: "" } as PixieDraft,
    models: [] as RuntimeModel[],
    /** Local model/thinking overrides; undefined follows the session's own. */
    model: undefined as RuntimeModel | null | undefined,
    thinking: undefined as string | undefined,
    /** Serialized app-settings write for the last explicit composer choices. */
    preferenceFlight: undefined as Promise<void> | undefined,
    preferenceError: "",
    error: "",
    openFailure: undefined as { path: string; message: string; unconfirmed?: boolean } | undefined,
    switching: undefined as ConversationSwitch | undefined,
    supersededReplies: new Map<string, string>(),
    creating: false,
    /** Single-flight init promise: a fresh store instance starts a fresh flight. */
    initFlight: undefined as Promise<void> | undefined,
  }),
  getters: {
    visible(): boolean {
      return useLayoutStore().mode === "pixie";
    },
    ready(state): boolean {
      return Boolean(state.snapshot);
    },
    changingSession(state): boolean {
      return Boolean(state.switching || state.creating || state.openFailure?.unconfirmed);
    },
    running(state): boolean {
      // pending marks the whole send flight: from submit to the settled reply,
      // so the stop control appears immediately and a second Enter cannot queue.
      return Boolean(state.pending || state.snapshot?.runtime.isStreaming || state.activity?.active);
    },
  },
  actions: {
    manageSkills(input: SkillControl): Promise<unknown> {
      return desktop.invoke("pixie.skills", input);
    },
    show() {
      useLayoutStore().setMode("pixie");
      panel?.focus();
      void this.ensure();
    },
    hide() {
      useLayoutStore().setMode("canvas");
    },
    // Ctrl+E: hidden → show; visible but focus elsewhere → focus the input;
    // focus already inside → return to the canvas.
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
      if (!this.switching && this.snapshot === previous) this.applySnapshot(snapshot);
    },
    async loadModels() {
      this.models = await desktop.invoke<RuntimeModel[]>("agent.control", { action: "getModels" });
    },
    savePreference(patch: Record<string, unknown>) {
      const previous = this.preferenceFlight;
      const flight = (previous ? previous.catch(() => {}) : Promise.resolve())
        .then(async () => {
          await useSettingsStore().update("app", { pixie: patch });
          this.preferenceError = "";
        })
        .catch((error) => {
          this.preferenceError = error instanceof Error ? error.message : String(error);
          this.error = this.preferenceError;
        });
      const settled = flight.finally(() => {
        if (this.preferenceFlight === settled) this.preferenceFlight = undefined;
      });
      this.preferenceFlight = settled;
    },
    selectModel(model: RuntimeModel) {
      this.model = model;
      this.savePreference({ lastModel: { provider: model.provider, id: model.id } });
    },
    selectThinking(level: string) {
      this.thinking = level;
      this.savePreference({ lastThinkingLevel: level });
    },
    async loadTasks() {
      const conversationId = this.snapshot?.session.id;
      if (!conversationId) return;
      const request = ++this.tasksRequest;
      this.tasksLoading = true;
      try {
        const { tasks } = await desktop.invoke("pixie.tasks", { conversationId });
        if (request !== this.tasksRequest) return;
        // Older hosts return global rows without destinations.
        this.tasks = tasks.filter((task) => task.destination);
        this.tasksError = "";
      } catch (error) {
        if (request !== this.tasksRequest) return;
        this.tasksError = error instanceof Error ? error.message : String(error);
      } finally {
        if (request === this.tasksRequest) this.tasksLoading = false;
      }
    },
    applySnapshot(snapshot: SessionSnapshot) {
      validateSnapshot(snapshot);
      snapshot.entries = markRaw(snapshot.entries);
      snapshot.projection = markRaw(snapshot.projection);
      if (this.snapshot?.session.id !== snapshot.session.id) {
        if (this.snapshot) useLayoutStore().setPixiePreviewOpen(false);
        this.openFailure = undefined;
        this.pending = undefined;
        this.model = undefined;
        this.thinking = undefined;
        this.activity = undefined;
        this.tasksRequest++;
        this.tasks = [];
        this.tasksError = "";
        this.tasksLoading = false;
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
      if (
        this.snapshot &&
        !this.snapshot.runtime.isStreaming &&
        this.activity &&
        !this.activity.active &&
        !this.pending
      )
        this.activity = undefined;
    },
    async send(text: string, images?: PromptImage[]) {
      if (!this.snapshot && !this.changingSession) await this.ensure();
      if (!this.snapshot || this.running || this.changingSession) return false;
      this.openFailure = undefined;
      const expectedSessionId = this.snapshot.session.id;
      const pending = {
        text,
        images: images?.length ? images : undefined,
        timestamp: new Date().toISOString(),
        knownEntryIds: new Set(this.snapshot.entries.map((entry) => entry.id)),
      };
      this.pending = pending;
      try {
        const snapshot = await desktop.invoke("pixie.send", {
          text,
          expectedSessionId,
          ...(images?.length ? { images } : {}),
          ...(this.model ? { provider: this.model.provider, modelId: this.model.id } : {}),
          ...(this.thinking ? { thinkingLevel: this.thinking } : {}),
        });
        if (this.snapshot.session.id === expectedSessionId) this.applySnapshot(snapshot);
        // The reply closes this conversation's turn. A different conversation
        // may have started its own send while this request was in the background.
        if (this.snapshot.session.id === expectedSessionId) {
          this.pending = undefined;
          this.retireSettledActivity();
          this.error = "";
        }
        return true;
      } catch (error) {
        if (this.snapshot?.session.id === expectedSessionId) {
          this.error = error instanceof Error ? error.message : String(error);
          // PromptComposer restores the draft on a failed submit; the pending
          // turn must go with it or the card would show a message never sent.
          this.pending = undefined;
        }
        return false;
      }
    },
    async stop() {
      if (this.changingSession) return;
      try {
        await desktop.invoke("pixie.stop");
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error);
      }
    },
    async newSession() {
      if (this.running || this.changingSession) return;
      this.creating = true;
      try {
        await this.preferenceFlight;
        if (this.preferenceError) return;
        this.applySnapshot(await desktop.invoke("pixie.newSession"));
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error);
      } finally {
        this.creating = false;
      }
    },
    async loadSessions() {
      const request = ++this.sessionsRequest;
      this.sessionsLoading = true;
      try {
        const { sessions } = await desktop.invoke("pixie.sessions");
        if (request !== this.sessionsRequest) return;
        this.sessions = sessions;
        this.sessionsError = "";
      } catch (error) {
        if (request !== this.sessionsRequest) return;
        this.sessionsError = error instanceof Error ? error.message : String(error);
      } finally {
        if (request === this.sessionsRequest) this.sessionsLoading = false;
      }
    },
    async switchSession(path: string) {
      if (this.creating || !path) return;
      if (this.switching) {
        this.switching.target = path;
        return this.switching.done;
      }
      if (!this.openFailure && path === this.snapshot?.session.path) return;
      this.openFailure = undefined;
      this.supersededReplies.clear();
      const change = shallowReactive<ConversationSwitch>({ target: path });
      this.switching = change;
      change.done = this.openLatestConversation(change);
      return change.done;
    },
    async openLatestConversation(change: ConversationSwitch) {
      try {
        for (;;) {
          const path = change.target;
          let failure: typeof this.openFailure;
          try {
            const snapshot = await desktop.invoke("pixie.switchSession", { path });
            validateSnapshot(snapshot);
            stageForeground(change, snapshot);
            if (path !== change.target) this.supersededReplies.set(snapshot.session.id, snapshot.session.modified);
          } catch (error) {
            if (path !== change.target) continue;
            const live = await desktop.invoke("pixie.ensure").catch(() => undefined);
            const confirmed = live?.projection && live.session ? live : undefined;
            if (confirmed) stageForeground(change, confirmed);
            if (confirmed?.session.path !== path) {
              failure = { path, message: error instanceof Error ? error.message : String(error) };
              if (!confirmed) failure.unconfirmed = true;
            }
          }
          if (path !== change.target) continue;
          if (change.foreground) {
            this.applySnapshot(change.foreground);
            if (change.activity || (!failure && !change.foreground.runtime.isStreaming)) {
              this.activity = change.activity;
              this.retireSettledActivity();
            }
          }
          this.openFailure = failure;
          return;
        }
      } finally {
        this.switching = undefined;
      }
    },
    // The list actions report a failure to their caller: the menu or dialog
    // that started one owns that surface.
    async renameSession(path: string, name: string) {
      const snapshot = await desktop.invoke("pixie.rename", { path, name });
      if (snapshot) this.applySnapshot(snapshot);
      await this.loadSessions();
    },
    async deleteSession(path: string) {
      const result = await desktop.invoke("pixie.delete", { path, confirmed: true });
      if ("cancelled" in result) return;
      if (result.snapshot) this.applySnapshot(result.snapshot);
      await this.loadSessions();
    },
    async pinSession(path: string, pinned: boolean) {
      await desktop.invoke("library.pin", { path, pinned });
      await this.loadSessions();
    },
    async archiveSession(path: string, archived: boolean) {
      await desktop.invoke("library.archiveSession", { path, archived });
      await this.loadSessions();
    },
    // Pi events arrive re-tagged as desktop "pixie" events; the payload is
    // the runtime's agent, snapshot or notice event.
    onEvent(event: { type?: string; payload?: unknown } | undefined) {
      if (!event) return;
      if (event.type === "snapshot") {
        try {
          const snapshot = event.payload as SessionSnapshot;
          validateSnapshot(snapshot);
          const change = this.switching;
          const latest = change?.foreground ?? this.snapshot;
          const { id, path, modified } = snapshot.session;
          if (latest && modified < latest.session.modified) return;
          if (id !== latest?.session.id && path !== change?.target && this.supersededReplies.get(id) === modified)
            return;
          if (change && (change.foreground || id !== this.snapshot?.session.id)) {
            stageForeground(change, snapshot);
          } else this.applySnapshot(snapshot);
        } catch (error) {
          this.error = error instanceof Error ? error.message : String(error);
        }
      } else if (event.type === "agent") {
        const change = this.switching;
        if (change?.foreground) {
          change.activity = reduceAgentActivity(change.activity, event.payload);
          return;
        }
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
