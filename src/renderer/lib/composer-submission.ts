import type { NodePromptOverride, PromptImage } from "../../shared/types";
import type { PromptFile } from "./prompt-files";

/** Editor state of a prompt composer, shared by the component and the stores that keep drafts alive. */
export interface ComposerDraft {
  text: string;
  images: PromptImage[];
  files?: PromptFile[];
  worktree?: boolean;
  worktreeBranch?: string;
  busy: boolean;
  readingImages: boolean;
  error: string;
  /** undefined inherits the parent; null explicitly restores the default. */
  promptOverride?: NodePromptOverride | null;
  queueEdit?: { id: string; text: string; saving: boolean; error: string };
}

/** Both human and agent submissions cross IPC with plain attachment objects. */
export function composerSubmission(draft: ComposerDraft) {
  const images = draft.images.map((image) => ({ ...image }));
  return {
    text: [draft.text.trim(), ...(draft.files ?? []).map((file) => `Attached file: ${file.path}`)]
      .filter(Boolean)
      .join("\n\n"),
    images: images.length ? images : undefined,
  };
}
