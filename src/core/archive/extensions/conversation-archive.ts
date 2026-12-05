import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { archiveConversationTree } from "../conversation-archive.js";

type ArchiveResult = Awaited<ReturnType<typeof archiveConversationTree>>;
interface ArchiveHost {
  canRun(): boolean;
  generate(signal: AbortSignal): Promise<ArchiveResult>;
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

/** One background job per graph. Turn hooks enqueue; shutdown drains cancelled work. */
export class BackgroundArchive {
  disposed = false;
  dirty = false;
  enabled = true;
  check?: ReturnType<typeof setImmediate>;
  work?: Promise<ArchiveResult>;
  private abort?: AbortController;
  constructor(private readonly host: ArchiveHost) {}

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
        void this.run().catch((error) => this.report(error));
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
    if (this.work) return this.work;
    this.clearCheck();
    const abort = (this.abort = new AbortController());
    const work = Promise.resolve().then(() => {
      abort.signal.throwIfAborted();
      return this.host.generate(abort.signal);
    });
    this.work = work;
    void work
      .finally(() => {
        if (this.work !== work) return;
        this.work = undefined;
        this.abort = undefined;
        if (this.dirty) this.schedule();
      })
      .catch(() => {});
    return work;
  }

  clearCheck() {
    clearImmediate(this.check);
    this.check = undefined;
    this.dirty = false;
  }

  cancel() {
    this.clearCheck();
    this.abort?.abort();
  }

  async dispose() {
    this.disposed = true;
    this.cancel();
    await this.work?.catch(() => {});
  }
}
