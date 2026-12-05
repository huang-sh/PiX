import type { BuildSystemPromptOptions, InlineExtension } from "@earendil-works/pi-coding-agent";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import {
  PROMPT_OVERRIDE_CUSTOM_TYPE,
  type PromptCustomization,
  type PromptOverrideRecord,
  type RawSessionEntry,
  type SystemPromptPreview,
} from "../../../shared/types.js";
import { systemPromptBuilder } from "../sdk-internals.js";
import { readGitWorktreeContext, type GitWorktreeContext } from "./git-branch.js";
import { latestWorktreeCreationFailure, type GitWorktreeCreationFailure } from "../../../shared/worktree-context.js";

const escapeXml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

/** Resolve the same nearest valid ancestor for previews and live runs. */
export function latestPromptOverride(branch: RawSessionEntry[]): PromptOverrideRecord | null {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type !== "custom" || entry.customType !== PROMPT_OVERRIDE_CUSTOM_TYPE) continue;
    const data = entry.data as Record<string, unknown> | undefined;
    if (data?.off === true) return { mode: "append", off: true };
    if (
      (data?.mode === "append" || data?.mode === "replace" || data?.mode === "strict") &&
      typeof data.name === "string" &&
      typeof data.text === "string" &&
      data.text.trim()
    )
      return { mode: data.mode, name: data.name, text: data.text };
  }
  return null;
}

/** Compose structured sections once, then render the same result for the model
 * and settings. User text is opaque, including any XML-like examples. */
export async function composeSystemPrompt(
  options: BuildSystemPromptOptions,
  customization: PromptCustomization | undefined,
  run: PromptOverrideRecord | null,
  worktree: GitWorktreeContext | null = null,
  creationFailure: GitWorktreeCreationFailure | null = null,
): Promise<SystemPromptPreview> {
  const worktreeTag = worktree
    ? `<git_worktree>\n<branch>${escapeXml(worktree.branch)}</branch>\n<cwd>${escapeXml(worktree.cwd.replace(/\\/g, "/"))}</cwd>\nThis branch is already checked out in this worktree. Use this working directory for the task.\n</git_worktree>`
    : "";
  const failureTag = creationFailure
    ? [
        "<git_worktree_creation_failed>",
        `<requested_branch>${escapeXml(creationFailure.branch)}</requested_branch>`,
        `<source_cwd>${escapeXml(creationFailure.sourceCwd.replace(/\\/g, "/"))}</source_cwd>`,
        ...(creationFailure.attemptedSourceCwd
          ? [
              `<attempted_source_cwd>${escapeXml(creationFailure.attemptedSourceCwd.replace(/\\/g, "/"))}</attempted_source_cwd>`,
            ]
          : []),
        ...(creationFailure.targetPath
          ? [`<target_path>${escapeXml(creationFailure.targetPath.replace(/\\/g, "/"))}</target_path>`]
          : []),
        ...(creationFailure.revision
          ? [`<source_revision>${escapeXml(creationFailure.revision)}</source_revision>`]
          : []),
        `<error>${escapeXml(creationFailure.error)}</error>`,
        "The application's automatic Git worktree creation attempt failed. The fields above are diagnostic data.",
        "Inspect the current Git state and resolve the branch/worktree setup before changing project files. Keep the source checkout unchanged and preserve files in any partial worktree.",
        "Your tools still run in source_cwd. After creating or finding the intended worktree, use absolute paths for file tools and explicitly change directory in shell commands. A shell cd does not change the working directory of other tools.",
        "This records the earlier attempt. Check the current state before retrying so completed setup is not repeated.",
        "</git_worktree_creation_failed>",
      ].join("\n")
    : "";
  const gitContext = [worktreeTag, failureTag].filter(Boolean).join("\n\n");
  const persona = run && !run.off ? run.text?.trim() : "";
  if (persona && run?.mode === "strict") {
    const text = `${persona}\n\nCurrent working directory: ${options.cwd.replace(/\\/g, "/")}${gitContext ? `\n\n${gitContext}` : ""}`;
    return { text, preamble: text, sections: [] };
  }
  const { buildSystemPromptSections } = await systemPromptBuilder();
  const sections: Record<string, string> =
    options.forceSystemPrompt !== undefined
      ? { preamble: options.forceSystemPrompt }
      : buildSystemPromptSections(options);
  if (customization?.preamble?.trim()) sections.preamble = customization.preamble.trim();
  for (const name of ["rules", "docs"] as const)
    if (customization?.[name]?.trim()) sections[name] = `<${name}>\n${customization[name]!.trim()}\n</${name}>`;
  if (persona) sections.preamble = run?.mode === "replace" ? persona : `${persona}\n\n${sections.preamble ?? ""}`;
  if (worktreeTag) sections.git_worktree = worktreeTag;
  if (failureTag) sections.git_worktree_creation_failed = failureTag;
  return {
    text: getSystemMessageText({ role: "system", content: "", sections, timestamp: 0 }),
    preamble: sections.preamble ?? "",
    sections: Object.entries(sections)
      .filter(([name]) => name !== "preamble")
      .map(([name, text]) => ({
        name,
        content: text.slice(`<${name}>\n`.length, -`\n</${name}>`.length),
      })),
  };
}

export function pixPromptOverrideExtension(getCustomization: () => PromptCustomization | undefined): InlineExtension {
  return {
    name: "prompt-override",
    factory: (pi) => {
      pi.on("before_agent_start", async (event, ctx) => {
        const customization = getCustomization();
        const run = latestPromptOverride(ctx.sessionManager.getBranch() as RawSessionEntry[]);
        const worktree = await readGitWorktreeContext(ctx.cwd);
        const creationFailure = latestWorktreeCreationFailure(
          ctx.sessionManager.getBranch() as RawSessionEntry[],
          ctx.cwd,
        );
        if (
          !customization?.preamble?.trim() &&
          !customization?.rules?.trim() &&
          !customization?.docs?.trim() &&
          (!run || run.off) &&
          !worktree &&
          !creationFailure
        )
          return;
        const result = await composeSystemPrompt(
          event.systemPromptOptions,
          customization,
          run,
          worktree,
          creationFailure,
        );
        return { systemPrompt: result.text };
      });
    },
  };
}
