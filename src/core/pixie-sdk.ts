import { existsSync } from "node:fs";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { AgentSessionRuntimeDiagnostic, CreateAgentSessionRuntimeFactory, ProjectTrustContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { PIXIE_IDENTITY, pixieProjectMemory, type MemoryRead } from "../shared/pixie-prompt.js";
import { canonicalPath, pixAgentDir, pixieHistoryDir, pixieWorkspace } from "./paths.js";
import type { PixieProjectContext, PixieWorkerOptions } from "./pixie-rpc.js";
import { sessionServicesOptions } from "./pi-runtime.js";

/** Hide legacy events and any one-shot task input left by a crashed worker. */
function quarantineLegacyTaskEvents(sessionManager: SessionManager): void {
  try {
    const branch = sessionManager.getBranch();
    const edited = new Set(branch
      .filter(entry => entry.type === "context_edit")
      .map(entry => String(entry.targetId)));
    const pending = branch.filter(entry => entry.type === "custom_message"
      && ["pixie.task-event", "pixie.task-result"].includes(entry.customType) && !edited.has(entry.id));
    if (!pending.length) return;
    for (const entry of pending) sessionManager.appendContextEdit(entry.id, null);
    sessionManager.appendCustomMessageEntry("pixie.task-quarantine",
      `Moved ${pending.length} historical delegation event${pending.length === 1 ? "" : "s"} out of this conversation's model context; the session file keeps every entry and nothing is deleted. Completed task events are consumed once in their originating conversation.`,
      true);
    console.error(`pixie: quarantined ${pending.length} legacy delegation events out of the model context`);
  } catch (error) {
    console.error(`pixie: legacy delegation event quarantine failed: ${String(error)}`);
  }
}

/** SDK-owned Pixie session, with the same services as canvas agents. RPC is only its transport. */
export async function runPixieSdk(options: PixieWorkerOptions, openExternal: (url: string) => Promise<void>,
  projectContext: () => Promise<PixieProjectContext | undefined>,
  readMemory: (input: MemoryRead) => Promise<string>): Promise<never> {
  const pi = await import("@earendil-works/pi-coding-agent");
  const { default: pixieExtension, priorBranchReads } = await import("./pixie-extension.js");
  const cwd = process.cwd();
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? pixAgentDir();
  // Reuse CLI trust policy (including global extension decisions), not the SDK's
  // default-trusted settings. These helpers are not exported by the SDK entry.
  const sdkUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
  const { resolveProjectTrusted } = await import(new URL("./core/project-trust.js", sdkUrl).href);
  const { collectSettingsDiagnostics } = await import(new URL("./core/settings-diagnostics.js", sdkUrl).href);
  const trustStore = new pi.ProjectTrustStore(agentDir);
  const projectTrustByCwd = new Map<string, boolean>();
  const historyDir = pixieHistoryDir(cwd);
  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent, projectTrustContext }) => {
    // SDK switch_session derives the next /new destination from the opened file.
    // Resume legacy transcripts in place but give subsequent sessions the private directory.
    const file = sessionManager.getSessionFile();
    if (file && canonicalPath(sessionManager.getSessionDir()) !== canonicalPath(historyDir))
      sessionManager = pi.SessionManager.open(file, historyDir, cwd);
    const resuming = Boolean(file && existsSync(file));
    if (sessionManager.getEntryCount() === 0 && file && !resuming)
      sessionManager.appendCustomEntry("pixie.owner", {});
    const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
    const cachedTrust = projectTrustByCwd.get(cwd);
    const needsTrust = cachedTrust === undefined && pi.hasTrustRequiringProjectResources(cwd);
    const config = sessionServicesOptions(pi, cwd, agentDir, openExternal,
      needsTrust ? false : (cachedTrust ?? trustStore.get(cwd) ?? true));
    if (needsTrust) {
      const context: ProjectTrustContext = projectTrustContext ?? {
        cwd, mode: "rpc", hasUI: false,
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
            cwd, trustStore, extensionsResult, projectTrustContext: context,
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
    // The SDK records the base prompt in the session transcript. Resume that snapshot
    // even if the project, its index or the Pixie settings changed in the meantime.
    const systemMessages = sessionManager.getBranch().flatMap(entry =>
      entry.type === "message" && entry.message.role === "system" ? [entry.message] : []);
    const saved = getCurrentSystemMessage(systemMessages)?.sections;
    const project = resuming ? undefined : await projectContext();
    const promptCwd = saved?.cwd?.slice("<cwd>\n".length, -"\n</cwd>".length) ?? project?.cwd;
    const host = saved?.project_host?.slice("<project_host>\n".length, -"\n</project_host>".length) ?? project?.host;
    resources.extensionFactories!.push({ name: "pixie", factory: api => {
      pixieExtension(api);
      const reader = pi.createReadToolDefinition(cwd);
      api.registerTool({ ...reader, parameters: { ...reader.parameters, properties: { ...reader.parameters.properties,
        path: { ...reader.parameters.properties.path, description: "Absolute path of the archive page or physical session JSONL on the project host." },
        column: { ...reader.parameters.properties.offset, minimum: 1, description: "Starting column within the first requested line (1-based UTF-16 offset)." },
      } }, description: "Read a generated project archive page or an original session record from its physical JSONL file.",
        promptSnippet: "Read archived findings and their cited session records",
        promptGuidelines: [
          "For original evidence, open the JSONL path mapped to the cited source in source_jsonl. An entry ID is local to its source file. A request to recheck the original branch means the branch that supplied that finding. If main is another plausible reading, examine both files before answering.",
          "Delegate ordinary project file reads, writes and verifier execution to a canvas agent. Use canvas_read with taskId to retrieve its report.",
        ],
        async execute(_id, input) {
          const content = [{ type: "text" as const, text: await readMemory(input) }];
          if (input.path.endsWith(".jsonl")) {
            const main = !/\.jsonl\.pix-tree[\\/]/.test(input.path);
            const scope = main ? "Main transcript only." : "Physical branch transcript.";
            const note = [`${scope} Source of these records: read(path=${JSON.stringify(input.path)})`];
            const prior = main ? priorBranchReads(sessionManager, input.path) : [];
            if (prior.length) {
              note.push("This read verified main only. These physical branches supplied earlier evidence for this conversation. If rechecking an earlier branch result, it is still unverified: reread its source now. Values in previous replies can be stale even when entry IDs match.");
              note.push(...prior.map(path => `read(path=${JSON.stringify(path)})`));
            }
            content.push({ type: "text", text: note.join("\n") });
          }
          return { content, details: {} };
        } });
      api.on("before_agent_start", event => {
        event.systemPromptOptions.skills = [];
        if (promptCwd) event.systemPromptOptions.cwd = promptCwd;
        if (host) event.systemPromptOptions.sections.project_host = host;
      });
    } });
    if (saved?.preamble) {
      // Older sessions kept memory in its own SDK section.
      const restored = [saved.preamble, saved.project_memory].filter(Boolean).join("\n\n");
      resources.systemPromptOverride = () => restored;
    } else {
      const memory = project?.memory ?? pixieProjectMemory([]);
      resources.systemPrompt = options.systemPrompt;
      resources.systemPromptOverride = base =>
        [base || PIXIE_IDENTITY, `<project_memory>\n${memory}\n</project_memory>`].join("\n\n");
    }
    resources.noSkills = options.noSkills;
    resources.noPromptTemplates = options.noPromptTemplates;
    const services = await pi.createAgentSessionServices(config);
    const { settingsManager, modelRuntime, resourceLoader } = services;
    const extensions = resourceLoader.getExtensions();
    diagnostics.push(...services.diagnostics, ...collectSettingsDiagnostics(settingsManager),
      ...extensions.errors.map(({ path, error }) => ({
        type: "error" as const, message: `Failed to load extension "${path}": ${error}`,
      })),
      ...(extensions.warnings ?? []).map(({ path, warning }) => ({
        type: "warning" as const, message: `Extension package "${path}": ${warning}`,
      })));
    // Fail before creating an incomplete session or admitting any RPC commands.
    for (const diagnostic of diagnostics.filter(item => item.type === "warning"))
      console.error(`Warning: ${diagnostic.message}`);
    const errors = diagnostics.filter(item => item.type === "error");
    if (errors.length) throw new Error(errors.map(item => item.message).join("\n"));

    // Retire orphaned event instructions before restoring the chat context.
    if (canonicalPath(cwd) === canonicalPath(pixieWorkspace()))
      quarantineLegacyTaskEvents(sessionManager);
    const patterns = settingsManager.getEnabledModels();
    const scope = patterns?.length
      ? await pi.resolveModelScopeWithDiagnostics(patterns, modelRuntime, { signal: AbortSignal.timeout(15_000) })
      : { scopedModels: [], diagnostics: [] };
    diagnostics.push(...scope.diagnostics);
    for (const diagnostic of scope.diagnostics) console.error(`Warning: ${diagnostic.message}`);
    // CLI preserves the saved default when in scope; otherwise a new session
    // starts at the first match. Resumed history keeps its own model/thinking.
    const selected = sessionManager.buildSessionContext().messages.length === 0
      ? scope.scopedModels.find(({ model }) => model.provider === settingsManager.getDefaultProvider()
        && model.id === settingsManager.getDefaultModel()) ?? scope.scopedModels[0]
      : undefined;
    const created = await pi.createAgentSessionFromServices({
      services, sessionManager, sessionStartEvent,
      model: selected?.model, thinkingLevel: selected?.thinkingLevel, scopedModels: scope.scopedModels,
    });
    return { ...created, services, diagnostics };
  };
  const runtime = await pi.createAgentSessionRuntime(async target => {
    try {
      return await createRuntime(target);
    } catch (error) {
      // The SDK disposes the old session before calling this factory. Letting
      // RPC catch a replacement failure would keep serving a stale session.
      // Exit the isolated worker so host waiters reject and ensure() can reboot.
      console.error(error);
      process.exit(1);
    }
  }, { cwd, agentDir, sessionManager: options.sessionPath ? pi.SessionManager.open(options.sessionPath, historyDir, cwd) : pi.SessionManager.create(cwd, historyDir) });
  try {
    return await pi.runRpcMode(runtime);
  } finally {
    await runtime.dispose();
  }
}
