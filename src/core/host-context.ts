import { refreshesSessionSnapshot } from "./agent-event-forwarder.js";
import { join } from "node:path";
import { projectId, type DesktopEvent, type PromptCustomization, type SessionHistoryWindow, type SessionSnapshot } from "../shared/types.js";
import { isSessionRunning, projectSession } from "../shared/session.js";
import type { Platform } from "./controller.js";
import { ExtensionDialogs } from "./extension-dialogs.js";
import { PixieRuntime } from "./pixie-runtime.js";
import { GraphRuntime } from "./graph-runtime.js";
import { pixHome } from "./paths.js";
import { ProgressLedger } from "./progress-ledger.js";
import { ProviderBalanceService } from "./provider-balances.js";
import { SettingsService } from "./settings.js";
import { SessionRegistry, SessionStore, type SessionEntry } from "./session-registry.js";
import { debugLog } from "./debug-log.js";

/** Process-lifetime state shared by every view, including periods with no clients. */
export class HostContext {
  readonly settings: SettingsService;
  readonly dialogs = new ExtensionDialogs(event => this.emit(event));
  readonly gitSwitches = new Set<string>();
  readonly pendingAgentControls = new Map<string, number>();
  readonly pendingShellRuns = new Set<symbol>();
  readonly providerBalances = new ProviderBalanceService(join(pixHome(), ".pix", "provider-balances.json"));
  promptCustomization?: PromptCustomization;
  readonly pixie?: PixieRuntime;
  readonly registry: SessionRegistry;
  readonly progress = new ProgressLedger({ isLiveSession: id => !!this.registry.entry(id), viewedGraphId: () => undefined });
  private listeners = new Set<(event: DesktopEvent) => void>();
  private refresh = new Map<SessionEntry, NodeJS.Timeout>();

  constructor(readonly platform: Platform, settings = new SettingsService(null), factory?: (entry: SessionEntry) => GraphRuntime,
    role: "local" | "remote-project" = "local") {
    this.settings = settings;
    const store = new SessionStore(factory ?? (entry => this.createSessionRuntime(entry)));
    this.registry = new SessionRegistry(store, (entry, event) => this.sessionEvent(entry, event));
    if (role === "remote-project") return;

    settings.applyInstallerLanguage();
    const pixie = this.pixie = new PixieRuntime(e => this.emit(e), () => settings.bundle().app.pixie ?? {}, {
      readProxy: () => settings.bundle().piGlobal.httpProxy,
      resolveProxy: url => platform.resolveProxy?.(url) ?? Promise.resolve("DIRECT"),
      openExternal: url => platform.openExternal(url),
    });
    pixie.registerTaskHost({
      available: target => {
        const entry = this.registry.entry(target.session);
        return !!entry?.runtime && !target.project.remote && projectId(entry.project) === projectId(target.project);
      },
      snapshot: async target => this.registry.entry(target.session)?.runtime?.snapshot(),
      control: async (target, input) => {
        const entry = this.registry.entry(target.session);
        if (!entry?.runtime || projectId(entry.project) !== projectId(target.project)) throw new Error("The task session is not open");
        const key = projectId(entry.project);
        if (this.gitSwitches.has(key)) throw new Error("Wait for the Git branch switch to finish");
        this.pendingAgentControls.set(key, (this.pendingAgentControls.get(key) ?? 0) + 1);
        try {
          const snapshot = await entry.runtime.control(input) as SessionSnapshot;
          pixie.tasks.observe(entry.project, snapshot);
          return snapshot;
        } finally {
          const remaining = this.pendingAgentControls.get(key)! - 1;
          if (remaining) this.pendingAgentControls.set(key, remaining);
          else this.pendingAgentControls.delete(key);
        }
      },
      read: (target, leafId, limit) => this.localHistoryWindow(target.session, leafId, limit),
    });
  }

  createSessionRuntime(entry: SessionEntry) {
    const runtime = new GraphRuntime(entry.project.path, entry.dir, () => {}, url => this.platform.openExternal(url), this.dialogs);
    runtime.main.getPromptCustomization = () => this.promptCustomization ?? this.settings.bundle().app.promptCustomization;
    runtime.getConversationArchiveEnabled = () => this.settings.bundle().piGlobal.conversationArchive?.enabled !== false;
    return runtime;
  }

  private sessionEvent(entry: SessionEntry, event: DesktopEvent) {
    if (!entry.runtime) return;
    if (event.type === "agent") {
      this.progress.record({ ...event, payload: { ...event.payload, graphId: event.payload.graphId || entry.path } });
      if (!refreshesSessionSnapshot(event.payload.type)) return;
    } else if (event.type === "sessions") {
      this.progress.noteEpoch(event.payload.current);
      if (event.payload.current) this.pixie?.tasks.observe(entry.project, event.payload.current);
      this.emit(event);
    } else return;
    // Attached views maintain their own history. An unattended run still
    // persists its last snapshot after its final client disconnects.
    if (this.registry.store.views.size > 1 || this.refresh.has(entry)) return;
    const timer = setTimeout(() => {
      this.refresh.delete(entry);
      try { this.remember(entry); } catch (error) { debugLog("host: session history", error); }
    }, 500);
    timer.unref();
    this.refresh.set(entry, timer);
  }
  private remember(entry: SessionEntry) {
    if (this.registry.entry(entry.path) !== entry) return;
    const current = this.registry.snapshotOf(entry);
    if (!current) return;
    const sessions = this.settings.projectHistory().find(record => record.id === projectId(entry.project))?.sessions ?? [];
    this.settings.rememberProject(entry.project, [{ ...current.session, running: isSessionRunning(current) || undefined },
      ...sessions.filter(session => session.path !== current.session.path)]);
    this.pixie?.tasks.observe(entry.project, current);
  }
  get hasPendingWork() { return !!(this.pixie?.hasPendingWork || this.pendingAgentControls.size || this.pendingShellRuns.size || this.gitSwitches.size); }
  onEvent(listener: (event: DesktopEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: DesktopEvent) { for (const listener of this.listeners) listener(event); }
  async closeAll() {
    this.dialogs.cancel();
    for (const [entry, timer] of this.refresh) { clearTimeout(timer); this.remember(entry); }
    this.refresh.clear();
    await Promise.all([this.registry.disposeAll(), this.pixie?.close()]);
  }
  /** Bound the local delegation output returned to Pixie. */
  private async localHistoryWindow(session: string, leafId: string, limit = 40): Promise<unknown> {
    const page = this.registry.entry(session)!.runtime!.branchWindow(leafId, limit, 64 * 1024);
    return taskHistoryWindow(session, leafId, limit, page);
  }

}

export function taskHistoryWindow(session: string, leafId: string, limit: number, page: Pick<SessionHistoryWindow, "entries" | "hasEarlier">) {
  let remaining = 24_000;
  const history = projectSession(page.entries, leafId).messages;
  const messages = history.slice(-limit).reverse().map(message => {
    const text = message.text.slice(-Math.max(0, remaining));
    const bounded = remaining > 0 ? text : "";
    remaining -= bounded.length;
    return { entryId: message.entryId, role: message.role, text: bounded, toolName: message.toolName,
      isError: message.isError, truncated: bounded.length !== message.text.length };
  });
  return { session, leafId, messages: messages.reverse(), hasEarlier: page.hasEarlier || history.length > limit };
}
