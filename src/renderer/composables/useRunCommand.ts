import { inject, type InjectionKey } from "vue";

export type CommandHandler = () => void | Promise<void>;

// Behaviors the command handlers need that live on App.vue's local UI state.
export interface AppCommandDeps {
  requestRename(path: string, current: string): Promise<void>;
  requestCompact(): void;
  closeSettings(): void;
}

// Keep providers and remounted composers connected across Vite module reloads.
export const runCommandKey: InjectionKey<(name: string) => Promise<void>> = Symbol.for("pix.run-command");

// Optional by design: the composer (and isolated test mounts) work without a
// dispatcher and simply hide the builtin commands they could not run.
export function useRunCommand() {
  return inject(runCommandKey, undefined);
}
