import type { RuntimeCommand, RuntimeModel, SessionSnapshot, SystemPromptPreview } from "../../shared/types";
import { desktop } from "../api";
import { useNoticeStore } from "./notice";
import { useSettingsStore } from "./settings";

interface CatalogView {
  current?: SessionSnapshot;
  commands: RuntimeCommand[];
  commandRequest: number;
  models: RuntimeModel[];
  fetchCommands(): Promise<RuntimeCommand[]>;
}

/** The runtime commands and the model catalog behind the desktop's pickers. */
export const catalogActions = {
  // Commands are session-scoped: no usable session means none to offer.
  async loadCommands(this: CatalogView) {
    const request = ++this.commandRequest;
    const path = this.current?.session.path;
    this.commands = [];
    if (!this.current?.runtime.available) {
      return;
    }
    const commands = await this.fetchCommands();
    if (request === this.commandRequest && path === this.current?.session.path && this.current?.runtime.available)
      this.commands = commands;
  },
  async fetchCommands(): Promise<RuntimeCommand[]> {
    return desktop.invoke<RuntimeCommand[]>("agent.control", { action: "commands" }).catch(() => []);
  },
  // Refreshes the shared chat catalog: every path that can change
  // it (bootstrap, settings open, login/logout, catalog refresh, session
  // open) reloads through here so pickers never serve a stale list. The
  // catalog is global — project-less fetch is fine, the runtime serves model
  // actions without an open session.
  async loadModels(this: CatalogView, allTypes = false): Promise<RuntimeModel[]> {
    const models = await desktop.invoke<RuntimeModel[]>("agent.control", {
      action: "getModels",
      ...(allTypes ? { allTypes: true } : {}),
    });
    // Settings can inspect every type; prompt pickers only accept chat models.
    this.models = models.filter((model) => !model.type || model.type === "chat");
    return models;
  },
  // A deliberate pick in a model menu is what "last set" means: it becomes the
  // profile default every new session starts from, while the open session keeps
  // its own transcript model — the same split as the TUI's set-as-default.
  // Nodes that merely inherit a model never come through here.
  async setDefaultModel(model: RuntimeModel) {
    try {
      await useSettingsStore().update("global", { defaultProvider: model.provider, defaultModel: model.id });
    } catch (error) {
      useNoticeStore().showNotice(error instanceof Error ? error.message : String(error), "error");
    }
  },
  // Errors surface in the settings section: a stale host or a rejected
  // action must never look like an empty prompt.
  async promptPreview(): Promise<SystemPromptPreview> {
    const result = await desktop.invoke<SystemPromptPreview>("agent.control", { action: "systemPromptPreview" });
    if (typeof result?.text !== "string" || typeof result.preamble !== "string" || !Array.isArray(result.sections))
      throw new Error("Invalid system prompt preview; reconnect the host to update it");
    return result;
  },
};
