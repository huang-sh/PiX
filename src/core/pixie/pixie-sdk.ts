import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { pixieNotesDirectory, savePixieHistory } from "./pixie-notes.js";
import { notePath, readNote, replaceNote } from "./pixie-note-store.js";
import { registerTidyUp } from "./pixie-tidy.js";
import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import type {
  AgentSessionRuntimeDiagnostic,
  CreateAgentSessionRuntimeFactory,
  ProjectTrustContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { pixieNotesHeader, pixieProjectMemory } from "../../shared/pixie-prompt.js";
import {
  JSONL_READ_TOOL,
  PIXIE_READ_TOOL,
  type PixieReadInput,
  type PixieReadResult,
} from "../../shared/pixie-tools.js";
import { canonicalPath, matchesSessionCwd, pixAgentDir, pixieHistoryDir, pixieWorkspace } from "../paths.js";
import { projectTrustPolicy, settingsDiagnostics, toolPathUtils } from "../agent/sdk-internals.js";
import type { PixieProjectContext, PixieWorkerOptions } from "./pixie-rpc.js";
import { loadPiSdk, sessionServicesOptions } from "../agent/pi-sdk.js";
import { isOutputStyleFile, type OutputStyleSettings } from "../agent/output-style.js";
import { isPathInside } from "../agent/skill-files.js";
import { archiveDelegationTarget, archiveReadPath } from "./project-memory.js";
import { formatPixieSoulOnboardingSection, formatPixieSoulSection, pixieSoulPath } from "./pixie-soul.js";
import { composeRuntimePixieSystemPrompt } from "./pixie-system-prompt.js";
import { readSessionJsonl } from "../session/read-jsonl.js";

const fixedOutputStyleSettings = (outputStyle?: string): OutputStyleSettings => ({
  getProjectSettings: () => ({}),
  getGlobalSettings: () => (outputStyle ? { outputStyle } : {}),
});

/** The output styles visible to Pixie's own private-workspace loader, not the active Canvas project. */
export async function pixieOutputStyles(): Promise<Array<{ name: string; description: string }>> {
  const pi = await loadPiSdk(pixAgentDir());
  const services = await pi.createAgentSessionServices(
    sessionServicesOptions(pi, pixieWorkspace(), pixAgentDir(), async () => {}, true, {
      skillOwner: "pixie",
      skillsEnabled: true,
      outputStyleSettings: fixedOutputStyleSettings(),
    }),
  );
  return services.resourceLoader
    .getSkills()
    .skills.filter(
      (skill: { filePath: string; disableModelInvocation: boolean }) =>
        !skill.disableModelInvocation && isOutputStyleFile(String(skill.filePath)),
    )
    .map((skill: { name: string; description: string }) => ({ name: skill.name, description: skill.description }));
}

/** Hide legacy events and any one-shot task input left by a crashed worker. */
function quarantineLegacyTaskEvents(sessionManager: SessionManager): void {
  try {
    const branch = sessionManager.getBranch();
    const edited = new Set(
      branch.filter((entry) => entry.type === "context_edit").map((entry) => String(entry.targetId)),
    );
    const pending = branch.filter(
      (entry) =>
        entry.type === "custom_message" &&
        ["pixie.task-event", "pixie.task-result"].includes(entry.customType) &&
        !edited.has(entry.id),
    );
    if (!pending.length) return;
    for (const entry of pending) sessionManager.appendContextEdit(entry.id, null);
    sessionManager.appendCustomMessageEntry(
      "pixie.task-quarantine",
      `Moved ${pending.length} historical delegation event${pending.length === 1 ? "" : "s"} out of this conversation's model context; the session file keeps every entry and nothing is deleted. Completed task events are consumed once in their originating conversation.`,
      true,
    );
    console.error(`pixie: quarantined ${pending.length} legacy delegation events out of the model context`);
  } catch (error) {
    console.error(`pixie: legacy delegation event quarantine failed: ${String(error)}`);
  }
}

/** SDK-owned Pixie session, with the same services as canvas agents. RPC is only its transport. */
export async function runPixieSdk(
  options: PixieWorkerOptions,
  openExternal: (url: string) => Promise<void>,
  projectContext: () => Promise<PixieProjectContext | undefined>,
  readProjectFile: (input: PixieReadInput, signal?: AbortSignal) => Promise<PixieReadResult>,
): Promise<never> {
  const pi = await import("@earendil-works/pi-coding-agent");
  const { default: pixieExtension, priorBranchReads } = await import("./pixie-extension.js");
  const cwd = process.cwd();
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? pixAgentDir();
  // Reuse CLI trust policy (including global extension decisions), not the SDK's
  // default-trusted settings.
  const { resolveProjectTrusted } = await projectTrustPolicy();
  const { collectSettingsDiagnostics } = await settingsDiagnostics();
  const { resolveToCwd } = await toolPathUtils();
  const trustStore = new pi.ProjectTrustStore(agentDir);
  const projectTrustByCwd = new Map<string, boolean>();
  const historyDir = pixieHistoryDir(cwd);
  const soulPath = canonicalPath(pixieSoulPath(agentDir));
  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd,
    sessionManager,
    sessionStartEvent,
    projectTrustContext,
  }) => {
    const file = sessionManager.getSessionFile();
    const resuming = Boolean(file && existsSync(file));
    if (sessionManager.getEntryCount() === 0 && file && !resuming) sessionManager.appendCustomEntry("pixie.owner", {});
    const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
    const startup = resuming ? undefined : await projectContext();
    const branch = resuming ? sessionManager.getBranch() : [];
    const compaction = pi.getLatestCompactionEntry(branch);
    const legacy =
      compaction && !compaction.systemMessage
        ? getCurrentSystemMessage(branch.flatMap(pi.sessionEntryToContextMessages))
        : undefined;
    const saved = resuming
      ? (legacy ?? getCurrentSystemMessage(sessionManager.buildSessionContext().messages))?.sections
      : undefined;
    const configuredPolicy = startup?.skills ?? options.skills ?? { enabled: options.noSkills !== true };
    const skillPolicy = resuming ? { enabled: Boolean(saved?.skills) } : configuredPolicy;
    const cachedTrust = projectTrustByCwd.get(cwd);
    const needsTrust = cachedTrust === undefined && pi.hasTrustRequiringProjectResources(cwd);
    const config = sessionServicesOptions(
      pi,
      cwd,
      agentDir,
      openExternal,
      needsTrust ? false : (cachedTrust ?? trustStore.get(cwd) ?? true),
      {
        skillOwner: "pixie",
        skillsEnabled: skillPolicy.enabled,
        outputStyleSettings: fixedOutputStyleSettings(skillPolicy.outputStyle),
      },
    );
    if (needsTrust) {
      const context: ProjectTrustContext = projectTrustContext ?? {
        cwd,
        mode: "rpc",
        hasUI: false,
        ui: {
          select: async () => undefined,
          confirm: async () => false,
          input: async () => undefined,
          notify: (message, type = "info") => console.error(`${type}: ${message}`),
        },
      };
      config.resourceLoaderReloadOptions = {
        resolveProjectTrust: async ({ extensionsResult }) => {
          const trusted: boolean = await resolveProjectTrusted({
            cwd,
            trustStore,
            extensionsResult,
            projectTrustContext: context,
            defaultProjectTrust: config.settingsManager!.getDefaultProjectTrust(),
            onExtensionError: (message: string) => diagnostics.push({ type: "warning", message }),
          });
          projectTrustByCwd.set(cwd, trusted);
          return trusted;
        },
      };
    }
    const resources = config.resourceLoaderOptions!;
    resources.additionalExtensionPaths!.push(...(options.extensions ?? []));
    const restoredProject = saved && !saved.project_host ? await projectContext() : undefined;
    const recordedCwd = saved?.cwd?.slice("<cwd>\n".length, -"\n</cwd>".length);
    const projectHost =
      saved?.project_host?.slice("<project_host>\n".length, -"\n</project_host>".length) ??
      startup?.host ??
      (matchesSessionCwd(recordedCwd ?? null, restoredProject?.cwd) ? restoredProject?.host : undefined);
    const remoteProject = /^(ssh|wsl):/.test(projectHost ?? "");
    const project = recordedCwd ?? startup?.cwd;
    const directory = projectHost === "local" && project ? pixieNotesDirectory(project) : undefined;
    // A restored conversation must still refer to this exact private project directory.
    const notes =
      directory && (saved?.project_memory ?? startup?.memory)?.includes(pixieNotesHeader(join(directory, "MEMORY.md")))
        ? directory
        : undefined;
    resources.extensionFactories!.push({
      name: "pixie",
      factory: (api) => {
        const completionEvents = pixieExtension(api, Boolean(notes), config.settingsManager!.getDefaultTools());
        let checkpointEvents: string[] | undefined;
        // Only a complete read in this turn authorizes a whole-file rewrite.
        const observed = new Map<string, string>();
        api.on("before_agent_start", () => {
          observed.clear();
        });
        if (notes && project) {
          registerTidyUp(api, cwd, project, notes, resolveToCwd);
          api.on("tool_result", (event, ctx) => {
            if (event.toolName !== "read" || typeof event.input.path !== "string" || event.isError) return;
            const target = resolveToCwd(event.input.path, ctx.cwd);
            if (!notePath(notes, target)) return;
            const first = event.content[0];
            if (
              first?.type === "text" &&
              (event.input.offset ?? 1) === 1 &&
              !event.details &&
              (event.input.limit === undefined ||
                lstatSync(target, { throwIfNoEntry: false })?.size === Buffer.byteLength(first.text))
            )
              observed.set(target, first.text);
          });
          api.on("message_end", ({ message }, ctx) => {
            if (message.role !== "assistant" || completionEvents()) return;
            const guidance = new Set<string>();
            let handoff = false;
            for (const call of message.content) {
              if (call.type !== "toolCall" || (call.name !== "write" && call.name !== "edit")) continue;
              const path = call.arguments.path;
              if (typeof path !== "string") continue;
              const target = resolveToCwd(path, ctx.cwd);
              if (call.name === "write" && isPathInside(join(notes, "history"), target)) handoff = true;
              if (target === join(notes, "MEMORY.md") || isPathInside(join(notes, "memory"), target))
                guidance.add(call.id);
            }
            if (!handoff || !guidance.size) return;
            const content = message.content.filter((part) => part.type !== "toolCall" || !guidance.has(part.id));
            return { message: { ...message, content } };
          });
        }
        const writer = pi.createWriteToolDefinition(cwd);
        api.registerTool({
          ...writer,
          async execute(...args: Parameters<typeof writer.execute>) {
            const { path, content } = args[1];
            const target = resolveToCwd(path, args[4]?.cwd ?? cwd);
            const events = completionEvents();
            if (events || (notes && isPathInside(join(notes, "history"), target))) {
              if (!notes) throw new Error("Private history unavailable");
              if (events && events === checkpointEvents) throw new Error("Only one checkpoint per completion");
              checkpointEvents = events;
              try {
                await savePixieHistory(notes, target, content, args[2]);
              } catch (error) {
                checkpointEvents = undefined;
                throw error;
              }
              return {
                content: [
                  {
                    type: "text" as const,
                    text: "Handoff saved and indexed. This batch leaves MEMORY.md and topics unchanged.",
                  },
                ],
                details: undefined,
              };
            }
            if (!isPathInside(join(cwd, "projects"), target)) return writer.execute(...args);
            if (!notes || !notePath(notes, target))
              throw new Error("Write only this project's brief or linked topics.");
            const archive = await replaceNote(notes, target, observed.get(target), content, args[2]);
            observed.delete(target);
            return {
              content: [{ type: "text" as const, text: archive ? `Saved. Previous version: ${archive}` : "Saved." }],
              details: undefined,
            };
          },
        });
        const editor = pi.createEditToolDefinition(cwd);
        api.registerTool({
          ...editor,
          async execute(...args: Parameters<typeof editor.execute>) {
            const target = resolveToCwd(args[1].path, args[4]?.cwd ?? cwd);
            if (!isPathInside(join(cwd, "projects"), target)) return editor.execute(...args);
            if (!notes || !notePath(notes, target)) throw new Error("Edit only this project's brief or linked topics.");
            // Keep SDK matching, line endings and diffs. Commit against the version the edit was based on.
            let before: string | undefined;
            const guarded = pi.createEditToolDefinition(cwd, {
              operations: {
                async access() {
                  before = observed.get(target) ?? readNote(notes, target);
                  if (before === undefined) throw new Error("Missing private note.");
                },
                async readFile() {
                  return Buffer.from(before!);
                },
                async writeFile(_, content) {
                  await replaceNote(notes, target, before, content, args[2]);
                  observed.delete(target);
                },
              },
            });
            return guarded.execute(...args);
          },
        });
        // Keep SDK file handling while describing when the orchestrator should read or delegate.
        const reader = pi.createReadToolDefinition(cwd);
        api.registerTool({
          ...reader,
          description: PIXIE_READ_TOOL.description,
          promptSnippet: PIXIE_READ_TOOL.description,
          async execute(...args: Parameters<typeof reader.execute>) {
            let path = args[1].path;
            const resolvedPath = canonicalPath(resolveToCwd(path, cwd));
            const localSkill = resourceLoader
              .getSkills()
              .skills.some((skill) => isPathInside(canonicalPath(skill.baseDir), resolvedPath));
            const localSoul = resolvedPath === soulPath;
            if (!localSkill && !localSoul && restoredProject?.host && !projectHost)
              throw new Error("The restored conversation's project host is unavailable; reopen its original project");
            let result: Awaited<ReturnType<typeof reader.execute>>;
            if (remoteProject && !localSkill && !localSoul) {
              result = (await readProjectFile(args[1], args[2])) as Awaited<ReturnType<typeof reader.execute>>;
            } else {
              path = localSoul ? resolvedPath : await archiveReadPath(resolvedPath);
              args[1] = { ...args[1], path };
              result = await reader.execute(...args);
            }
            const first = result.content[0];
            const target = first?.type === "text" ? archiveDelegationTarget(path, first.text) : undefined;
            if (target) {
              let canvasId = target.canvasId;
              if (!canvasId && target.legacyPath) {
                const page = remoteProject ? result : await readProjectFile(args[1], args[2]);
                canvasId = (page.details as { canvasId?: string } | undefined)?.canvasId;
              }
              if (!canvasId) return result;
              return {
                ...result,
                content: [
                  {
                    type: "text" as const,
                    text: target.nodeId
                      ? `Recorded Canvas address for this page's endpoint: ${JSON.stringify({ canvasId, nodeId: target.nodeId })}`
                      : `Recorded canvasId: ${JSON.stringify(canvasId)}. Look up the settled row's nodeId before delegating.`,
                  },
                  ...result.content,
                ],
              };
            }
            // Rechecking main alone can miss the physical branches that supplied prior evidence.
            const prior =
              path.endsWith(".jsonl") && !/\.jsonl\.pix-tree[\\/]/.test(path)
                ? priorBranchReads(sessionManager, path)
                : [];
            return prior.length
              ? {
                  ...result,
                  content: [
                    {
                      type: "text" as const,
                      text:
                        "Source check: the content below is from the main file. For a recheck of a previously read branch finding, reread its physical source before answering. The same entry_id in main may hold a different version.\n" +
                        prior.map((source) => `read(path=${JSON.stringify(source)})`).join("\n"),
                    },
                    ...result.content,
                  ],
                }
              : result;
          },
        });
        api.registerTool({
          ...JSONL_READ_TOOL,
          label: "Read session messages",
          promptSnippet: JSONL_READ_TOOL.description,
          async execute(_id, input, signal) {
            if (restoredProject?.host && !projectHost)
              throw new Error("The restored conversation's project host is unavailable; reopen its original project");
            if (remoteProject) return readProjectFile({ ...input, format: "jsonl" }, signal);
            const path = await archiveReadPath(resolveToCwd(input.path, cwd));
            return readSessionJsonl(path, input, signal);
          },
        });
        api.on("before_agent_start", (event) => {
          Object.assign(event.systemPromptOptions, startupPrompt, { sections: { ...startupPrompt.sections } });
        });
      },
    });
    resources.systemPrompt = startup?.systemPrompt ?? options.systemPrompt;
    const fallbackSystemPrompt = saved?.preamble
      ? ""
      : await composeRuntimePixieSystemPrompt(undefined, skillPolicy.enabled);
    resources.systemPromptOverride = (base) => saved?.preamble ?? (base || fallbackSystemPrompt);
    resources.noPromptTemplates = options.noPromptTemplates;
    const services = await pi.createAgentSessionServices(config);
    const { settingsManager, modelRuntime, resourceLoader } = services;
    const sections: Record<string, string> = {};
    if (saved) {
      // Prompt options take unwrapped text. The SDK retains the recorded order when sections match.
      for (const [name, text] of Object.entries(saved)) {
        if (name !== "preamble" && name !== "cwd" && text)
          sections[name] = text.slice(`<${name}>\n`.length, -`\n</${name}>`.length);
      }
    } else {
      if (startup?.host) sections.project_host = startup.host;
      sections.project_memory = startup?.memory || pixieProjectMemory([], false, skillPolicy.enabled);
      if (notes)
        sections.project_memory += `\nFor facts from this conversation, cite sessionId ${JSON.stringify(sessionManager.getSessionId())} in the topic note. For reviewed excerpts cite their original IDs instead.`;
      if (startup?.soul?.kind === "ready") sections.soul = formatPixieSoulSection(startup.soul.snapshot);
      if (startup?.soul?.kind === "missing") sections.soul_onboarding = formatPixieSoulOnboardingSection(startup.soul);
    }
    const startupPrompt = {
      customPrompt: resourceLoader.getSystemPrompt(),
      forceSystemPrompt: legacy && getSystemMessageText(legacy),
      appendSystemPrompt: saved ? "" : resourceLoader.getAppendSystemPrompt().join("\n\n"),
      contextFiles: saved ? [] : resourceLoader.getAgentsFiles().agentsFiles,
      cwd: saved?.cwd?.slice("<cwd>\n".length, -"\n</cwd>".length) ?? startup?.cwd ?? cwd,
      sections,
      skills: saved?.skills ? [] : resourceLoader.getSkills().skills,
    };
    const extensions = resourceLoader.getExtensions();
    diagnostics.push(
      ...services.diagnostics,
      ...collectSettingsDiagnostics(settingsManager),
      ...extensions.errors.map(({ path, error }) => ({
        type: "error" as const,
        message: `Failed to load extension "${path}": ${error}`,
      })),
      ...(extensions.warnings ?? []).map(({ path, warning }) => ({
        type: "warning" as const,
        message: `Extension package "${path}": ${warning}`,
      })),
    );
    // Fail before creating an incomplete session or admitting any RPC commands.
    for (const diagnostic of diagnostics.filter((item) => item.type === "warning"))
      console.error(`Warning: ${diagnostic.message}`);
    const errors = diagnostics.filter((item) => item.type === "error");
    if (errors.length) throw new Error(errors.map((item) => item.message).join("\n"));

    // Retire orphaned event instructions before restoring the chat context.
    if (canonicalPath(cwd) === canonicalPath(pixieWorkspace())) quarantineLegacyTaskEvents(sessionManager);
    const patterns = settingsManager.getEnabledModels();
    const scope = patterns?.length
      ? await pi.resolveModelScopeWithDiagnostics(patterns, modelRuntime, { signal: AbortSignal.timeout(15_000) })
      : { scopedModels: [], diagnostics: [] };
    diagnostics.push(...scope.diagnostics);
    for (const diagnostic of scope.diagnostics) console.error(`Warning: ${diagnostic.message}`);
    // CLI preserves the saved default when in scope; otherwise a new session
    // starts at the first match. Resumed history keeps its own model/thinking.
    const selected =
      sessionManager.buildSessionContext().messages.length === 0
        ? (scope.scopedModels.find(
            ({ model }) =>
              model.provider === settingsManager.getDefaultProvider() && model.id === settingsManager.getDefaultModel(),
          ) ?? scope.scopedModels[0])
        : undefined;
    const created = await pi.createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      model: selected?.model,
      thinkingLevel: selected?.thinkingLevel,
      scopedModels: scope.scopedModels,
    });
    return { ...created, services, diagnostics };
  };
  const runtime = await pi.createAgentSessionRuntime(
    async (target) => {
      try {
        return await createRuntime(target);
      } catch (error) {
        // The SDK disposes the old session before calling this factory. Letting
        // RPC catch a replacement failure would keep serving a stale session.
        // Exit the isolated worker so host waiters reject and ensure() can reboot.
        console.error(error);
        process.exit(1);
      }
    },
    {
      cwd,
      agentDir,
      sessionManager: options.sessionPath
        ? pi.SessionManager.open(options.sessionPath, historyDir, cwd)
        : pi.SessionManager.create(cwd, historyDir),
    },
  );
  try {
    return await pi.runRpcMode(runtime);
  } finally {
    await runtime.dispose();
  }
}
