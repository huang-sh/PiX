import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { archiveConversationTree } from "../conversation-archive.js";
import type { ArchiveMode } from "../conversation-archive-service.js";

type ArchiveResult = Awaited<ReturnType<typeof archiveConversationTree>>;
interface ArchiveHost {
  canRun(): boolean;
  generate(signal: AbortSignal, mode: ArchiveMode): Promise<ArchiveResult>;
  onError(error: unknown): void;
}

export function pixConversationArchiveExtension(host: {
  start(sessionFile: string | undefined): BackgroundArchive | undefined;
  changed(): void;
}): InlineExtension {
  return {
    name: "conversation-archive",
    factory: (pi) => {
      let background: BackgroundArchive | undefined;
      pi.on("session_start", async (_event, context) => {
        if (background) await background.dispose();
        background = host.start(context.sessionManager.getSessionFile());
        background?.schedule();
      });
      pi.on("agent_settled", () => host.changed());
      pi.on("session_tree", () => host.changed());
      pi.on("session_compact", () => host.changed());
      pi.on("session_info_changed", () => host.changed());
      pi.on("model_select", () => host.changed());
      pi.on("session_shutdown", async () => {
        await background?.dispose();
        background = undefined;
      });
    },
  };
}

/** Serialize indexing and explicit summaries per graph. Shutdown drains cancelled work. */
export class BackgroundArchive {
  disposed = false;
  dirty = false;
  enabled = true;
  check?: ReturnType<typeof setImmediate>;
  private job?: { mode: ArchiveMode; controller: AbortController; work: Promise<ArchiveResult> };
  constructor(private readonly host: ArchiveHost) {}

  get work() {
    return this.job?.work;
  }

  setEnabled(enabled: boolean) {
    if (this.disposed || this.enabled === enabled) return;
    this.enabled = enabled;
    if (enabled) this.schedule();
    else this.cancel();
  }

  schedule() {
    if (this.disposed || !this.enabled) return;
    this.dirty = true;
    if (this.check || this.work) return;
    this.check = setImmediate(() => {
      this.check = undefined;
      if (!this.dirty || this.disposed || !this.enabled) return;
      this.dirty = false;
      try {
        if (!this.host.canRun()) return;
        void this.start("index").catch((error) => this.report(error));
      } catch (error) {
        this.report(error);
      }
    });
  }

  report(error: unknown) {
    if (this.disposed || (error instanceof Error && error.name === "AbortError")) return;
    try {
      this.host.onError(error);
    } catch {
      /* A detached UI cannot fail an agent turn. */
    }
  }

  run() {
    if (this.disposed) return Promise.reject(new Error("Conversation summary extension is not loaded"));
    if (!this.enabled) return Promise.reject(new Error("Conversation summaries are disabled in Settings → Sessions"));
    return this.start("summary");
  }

  private start(mode: ArchiveMode) {
    const previous = this.job;
    if (previous?.mode === mode && !previous.controller.signal.aborted) return previous.work;
    this.clearCheck();
    // A manual summary waits for an active index to release its files. Sharing
    // the controller lets cancellation stop the index and the queued summary.
    const controller = previous && !previous.controller.signal.aborted ? previous.controller : new AbortController();
    const work = Promise.resolve(previous?.work.catch(() => {}))
      .then(() => {
        controller.signal.throwIfAborted();
        return this.host.generate(controller.signal, mode);
      })
      .finally(() => {
        if (this.work !== work) return;
        this.job = undefined;
        if (this.dirty) this.schedule();
      });
    this.job = { mode, controller, work };
    return work;
  }

  clearCheck() {
    clearImmediate(this.check);
    this.check = undefined;
    this.dirty = false;
  }

  cancel() {
    this.clearCheck();
    this.job?.controller.abort();
  }

  async dispose() {
    this.disposed = true;
    this.cancel();
    await this.work?.catch(() => {});
  }
}
