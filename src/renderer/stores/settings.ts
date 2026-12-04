import { defineStore } from "pinia";
import type { SettingsBundle } from "../../shared/types";
import type { DesktopRouteMap } from "../../shared/desktop-routes";
import { desktop } from "../api";
import { applyAppearance, applyTheme } from "../theme";
import type { ThemePreference } from "../../shared/theme";

type SettingsScope = DesktopRouteMap["settings.update"]["input"]["scope"];

export const useSettingsStore = defineStore("settings", {
  state: () => ({
    settings: undefined as SettingsBundle | undefined,
    themeSaving: false,
  }),
  actions: {
    applySettings(settings: SettingsBundle) {
      this.settings = settings;
      applyTheme(settings.app.theme);
      applyAppearance(settings.app);
    },
    async update(scope: SettingsScope, patch: Record<string, unknown>) {
      const saved = await desktop.invoke("settings.update", { scope, patch });
      if (this.settings && scope === "app" && Object.hasOwn(patch, "theme") && Object.keys(patch).length === 1) {
        // The appearance picker saves independently of the settings draft.
        // Keep the live bundle in place while folding back the saved theme.
        this.settings.app.theme = saved.app.theme;
        applyTheme(saved.app.theme);
      } else {
        this.applySettings(saved);
      }
      return saved;
    },
    async setTheme(preference: ThemePreference) {
      if (!this.settings || this.themeSaving) return;
      const previous = this.settings.app.theme;
      this.themeSaving = true;
      this.settings.app.theme = preference;
      applyTheme(preference);
      try {
        await this.update("app", { theme: preference });
      } catch (error) {
        this.settings.app.theme = previous;
        applyTheme(previous);
        throw error;
      } finally {
        this.themeSaving = false;
      }
    },
  },
});
