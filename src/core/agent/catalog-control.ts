import { join } from "node:path";
import { coreDir } from "../paths.js";
import { homedir } from "node:os";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { AgentControl, BrokerModel, RuntimeExtension, RuntimeModel, RuntimeProvider } from "../../shared/types.js";
import type { PiRuntime, RuntimeControl } from "./pi-runtime.js";
import { isBundledExtension } from "./builtin-packages.js";
import { addCustomModel, addCustomModels, getCustomModels } from "./custom-models.js";
import { discoverModels } from "./model-discovery.js";

/** Execution site and credential synchronization for session-independent controls. */
export const catalogPolicy = {
  getModels: "local",
  refreshModels: "sync",
  addCustomModel: "deploy",
  addCustomModels: "deploy",
  discoverModels: "local",
  updateCustomModel: "deploy",
  getCustomModels: "local",
  getProviders: "local",
  getSkills: "host",
  getSkill: "host",
  createSkill: "host",
  importSkill: "host",
  updateSkill: "host",
  deleteSkill: "host",
  setSkillManualOnly: "host",
  getExtensions: "host",
  installExtension: "host",
  removeExtension: "host",
  loginApiKey: "deploy",
  loginOAuth: "sync",
  logout: "revoke",
  setBrokerProviders: "host",
} as const satisfies Partial<Record<AgentControl["action"], "deploy" | "revoke" | "sync" | "local" | "host">>;

/** Every action that needs no open session. */
export type CatalogAction = keyof typeof catalogPolicy;
type CatalogControl = RuntimeControl & { action: CatalogAction };
export function isCatalogControl(input: RuntimeControl): input is CatalogControl {
  return Object.hasOwn(catalogPolicy, input.action);
}

export async function runCatalogControl(runtime: PiRuntime, input: CatalogControl): Promise<unknown> {
  const s = runtime.session;
  switch (input.action) {
    case "refreshModels": {
      if (input.allowNetwork === false) await (await runtime.modelRuntime()).refresh({ allowNetwork: false });
      else await runtime.refreshModelCatalog();
      return { ok: true };
    }
    case "getModels": {
      const modelRuntime = await runtime.modelRuntime();
      if (input.broker)
        return (await modelRuntime.getAllAvailable()).map((m: any): BrokerModel => {
          const base = { provider: m.provider, id: m.id, name: m.name, api: m.api, input: m.input, cost: m.cost };
          if (m.type === "image") return { ...base, type: "image", output: m.output };
          if (m.type === "classifier") return { ...base, type: "classifier", contextWindow: m.contextWindow };
          return {
            ...base,
            reasoning: m.reasoning,
            thinkingLevelMap: m.thinkingLevelMap,
            contextWindow: m.contextWindow,
            maxTokens: m.maxTokens,
          };
        });
      return (await (input.allTypes ? modelRuntime.getAllAvailable() : modelRuntime.getAvailable())).map(
        (m: any): RuntimeModel => ({
          provider: String(m.provider),
          id: String(m.id),
          name: m.name,
          ...(input.allTypes ? { type: m.type ?? "chat" } : {}),
          contextWindow: m.contextWindow,
          ...(m.input ? { input: m.input } : {}),
          ...(m.type === "image" || m.type === "classifier"
            ? {}
            : {
                reasoning: Boolean(m.reasoning),
                thinkingLevels: getSupportedThinkingLevels(m),
              }),
        }),
      );
    }
    case "getCustomModels": {
      return getCustomModels(join(runtime.agentDir(), "models.json"));
    }
    case "discoverModels": {
      const modelRuntime = await runtime.modelRuntime();
      const signal = AbortSignal.timeout(15000);
      const auth = await modelRuntime
        .getAuth(input.provider, { apiKey: input.apiKey?.trim() || undefined, signal })
        .catch((error: unknown) => {
          if (signal.aborted) throw new Error("Fetching models timed out. Please try again.");
          throw error;
        });
      const models = await discoverModels(input, auth?.auth, signal);
      return models.map((model) => ({ ...model, exists: !!modelRuntime.getModel(input.provider, model.id) }));
    }
    case "addCustomModel":
    case "addCustomModels":
    case "updateCustomModel": {
      const update = input.action === "updateCustomModel";
      if (update && s?.isStreaming)
        throw new Error("Wait for the current response to finish before editing model settings.");
      const modelRuntime = await runtime.modelRuntime();
      const models = input.action === "addCustomModels" ? input.models : [{ modelId: input.modelId }];
      if (!update && models.some((model) => modelRuntime.getModel(input.provider, model.modelId)))
        throw new Error("This provider/model ID already exists. Use a different model or provider ID.");
      if (!update && modelRuntime.getError()) throw new Error(modelRuntime.getError());
      const path = join(runtime.agentDir(), "models.json");
      if (input.action === "addCustomModels") addCustomModels(path, input);
      else addCustomModel(path, input, update);
      await modelRuntime.refresh({ allowNetwork: false });
      if (modelRuntime.getError()) throw new Error(modelRuntime.getError());
      if (input.apiKey?.trim()) {
        await modelRuntime
          .login(input.provider, "api_key", {
            prompt: async (prompt: { type: string }) => {
              if (prompt.type !== "secret")
                throw new Error("Model saved. Configure this provider's credentials using Pi /login.");
              return input.apiKey!.trim();
            },
            notify: () => undefined,
          })
          .catch((error: unknown) => {
            throw new Error(
              `Model saved, but credential setup failed. Configure this provider in settings: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      }
      if (
        input.action === "updateCustomModel" &&
        s?.model?.provider === input.provider &&
        s.model.id === input.modelId
      ) {
        await s.setModel(modelRuntime.getModel(input.provider, input.modelId));
        return runtime.snapshot();
      }
      return { ok: true };
    }
    case "getProviders": {
      const modelRuntime = await runtime.modelRuntime();
      return Promise.all(
        modelRuntime.getProviders().map(async (p: any): Promise<RuntimeProvider> => ({
          id: p.id,
          name: p.name,
          modelTypes: [
            ...new Set<NonNullable<RuntimeModel["type"]>>(
              modelRuntime.getAllModels(p.id).map((model: any) => model.type ?? "chat"),
            ),
          ],
          authTypes: [
            ...(p.auth?.apiKey?.login ? ["api_key" as const] : []),
            ...(p.auth?.oauth?.login ? ["oauth" as const] : []),
          ],
          status: await modelRuntime.checkAuth(p.id),
        })),
      );
    }
    case "getSkills":
    case "getSkill":
    case "createSkill":
    case "importSkill":
    case "updateSkill":
    case "deleteSkill":
    case "setSkillManualOnly":
      return runtime.skillControls.run(input);
    case "getExtensions": {
      if (!s) await runtime.modelRuntime();
      const loader = runtime.resourceLoader;
      if (input.reload) await loader.reload();
      return loader
        .getExtensions()
        .extensions.filter((extension: any) => !extension.hidden)
        .map((extension: any): RuntimeExtension => ({
          path: String(extension.path),
          resolvedPath: String(extension.resolvedPath),
          source: String(extension.sourceInfo?.source ?? "local"),
          scope: extension.sourceInfo?.scope ?? "project",
          bundled: isBundledExtension(coreDir(), extension.path),
          tools: Array.from(extension.tools?.entries?.() ?? [], ([name, tool]: [string, any]) => ({
            name,
            label: String(tool.definition?.label ?? name),
            description: String(tool.definition?.description ?? ""),
          })).sort((a, b) => a.name.localeCompare(b.name)),
          commands: Array.from(extension.commands?.entries?.() ?? [], ([name, command]: [string, any]) => ({
            name,
            description: String(command.description ?? ""),
          })).sort((a, b) => a.name.localeCompare(b.name)),
        }));
    }
    case "installExtension":
    case "removeExtension": {
      // User scope (no --local), so the package lands in PiX's agentDir and
      // pi list / pi update / pi remove manage it from here on. Runs on
      // whichever host owns this session; remote hosts npm-install there.
      const pi = await runtime.pi();
      const cwd = runtime.cwd ?? homedir();
      const packageManager = new pi.DefaultPackageManager({
        cwd,
        agentDir: runtime.agentDir(),
        settingsManager: pi.SettingsManager.create(cwd, runtime.agentDir()),
      });
      if (input.action === "installExtension") {
        await packageManager.installAndPersist(input.source);
      } else if (!(await packageManager.removeAndPersist(input.source))) {
        // The button only manages user scope; a project-scoped install
        // (pi install -l) must report instead of silently no-op.
        throw new Error("Not installed in user scope; remove the project-scoped copy with pi remove");
      }
      return { ok: true };
    }
    case "loginApiKey": {
      const modelRuntime = await runtime.modelRuntime();
      await modelRuntime.login(input.provider, "api_key", {
        prompt: async (prompt: { type: string }) => {
          if (prompt.type !== "secret")
            throw new Error("This provider needs additional setup; configure it with Pi /login.");
          return input.apiKey;
        },
        notify: () => undefined,
      });
      const catalogError = await runtime.refreshLoginCatalog(input.provider);
      return { ok: true, ...(catalogError ? { catalogError } : {}) };
    }
    case "loginOAuth": {
      const modelRuntime = await runtime.modelRuntime();
      const loginAbort = new AbortController();
      const cancelLogin = (promptSignal?: AbortSignal): never => {
        const error = new Error("Sign-in cancelled");
        // The provider also dismisses a manual prompt after a successful callback.
        // Only user cancellation should abort the whole login and token exchange.
        if (!promptSignal?.aborted) loginAbort.abort(error);
        throw error;
      };
      // The settings manager backing the runtime owns this installation's
      // stable device ID, which ChatGPT sign-in sends as its agent host ID.
      const settingsManager = runtime.settingsManager;
      await modelRuntime.login(
        input.provider,
        "oauth",
        {
          signal: loginAbort.signal,
          prompt: async (prompt: any) => {
            const signal = prompt.signal ? AbortSignal.any([prompt.signal, loginAbort.signal]) : loginAbort.signal;
            if (prompt.type === "select") {
              const selected = prompt.options.find((option: any) => option.id === input.method);
              if (selected) return selected.id;
              const choice = await runtime.dialogs?.request(
                runtime,
                {
                  kind: "select",
                  title: prompt.message,
                  options: prompt.options.map((option: any) => option.label),
                  source: input.provider,
                },
                { signal },
              );
              const method = prompt.options.find((option: any) => option.label === choice);
              if (method) return method.id;
              return cancelLogin(prompt.signal);
            }
            if (prompt.type === "manual_code" || prompt.type === "text") {
              // OpenAI's manual prompt races the browser callback; it is a fallback, not a required step.
              const kind = input.provider === "openai" && prompt.type === "manual_code" ? "oauth" : "input";
              const value = await runtime.dialogs?.request(
                runtime,
                { kind, title: prompt.message, placeholder: prompt.placeholder, source: input.provider },
                { signal },
              );
              if (value !== undefined) return value;
              return cancelLogin(prompt.signal);
            }
            throw new Error("This OAuth provider requires interactive Pi /login setup.");
          },
          notify: (event: any) => {
            const url =
              event.type === "auth_url" ? event.url : event.type === "device_code" ? event.verificationUri : undefined;
            if (url)
              void runtime
                .openExternal(url)
                .catch((error) =>
                  runtime.emit({ type: "notice", payload: { level: "error", message: String(error) } }),
                );
            const message =
              event.type === "device_code"
                ? `Enter code ${event.userCode} in the opened browser.`
                : event.type === "progress"
                  ? event.message
                  : event.instructions;
            if (message) runtime.emit({ type: "notice", payload: { message } });
          },
        },
        { getDeviceId: () => settingsManager.getOrCreateDeviceId() },
      );
      const status = await modelRuntime.checkAuth(input.provider);
      if (status?.type !== "oauth") throw new Error("OAuth completed without a usable credential");
      const catalogError = await runtime.refreshLoginCatalog(input.provider);
      return { ok: true, status, ...(catalogError ? { catalogError } : {}) };
    }
    case "setBrokerProviders":
      await runtime.configureBrokerProviders(input.providers, input.models);
      return { ok: true };
    case "logout":
      await (await runtime.modelRuntime()).logout(input.provider);
      // A revoked local credential hands the provider back to the broker.
      await runtime.refreshBrokerAuth();
      return { ok: true };
    default:
      throw new Error("Unknown catalog action");
  }
}
