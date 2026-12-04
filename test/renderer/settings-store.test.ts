import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsBundle } from "../../src/shared/types";
import { desktop } from "../../src/renderer/api";
import { useSettingsStore } from "../../src/renderer/stores/settings";

const settings = {
  app: {
    language: "system",
    theme: "system",
    density: "comfortable",
    confirmDestructiveActions: true,
    browserHome: "https://pi.dev",
    openLastSessionOnStartup: false,
    enterToSend: true,
    openLinksInApp: true,
    closeToTray: true,
    canvasDotGrid: true,
    canvasDotGridSpacing: 24,
    canvasDotGridDotSize: 4,
  },
  piGlobal: {},
  piProject: {},
  effective: {},
  paths: { app: "", global: "", project: "" },
} satisfies SettingsBundle;

describe("settings store", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("folds a write back so the form's full save keeps the key", async () => {
    const store = useSettingsStore();
    store.applySettings(structuredClone(settings));
    vi.spyOn(desktop, "invoke").mockResolvedValue({
      ...structuredClone(settings),
      app: { ...settings.app, updateSkippedVersion: "9.9.9" },
    });

    const saved = await store.update("app", { updateSkippedVersion: "9.9.9" });

    expect(desktop.invoke).toHaveBeenCalledWith("settings.update", {
      scope: "app",
      patch: { updateSkippedVersion: "9.9.9" },
    });
    expect(saved.app.updateSkippedVersion).toBe("9.9.9");
    expect(store.settings?.app.updateSkippedVersion).toBe("9.9.9");
  });

  it("leaves the mirror alone when the write fails", async () => {
    const store = useSettingsStore();
    store.applySettings(structuredClone(settings));
    vi.spyOn(desktop, "invoke").mockRejectedValue(new Error("disk full"));

    await expect(store.update("app", { updateSkippedVersion: "9.9.9" })).rejects.toThrow("disk full");

    expect(store.settings?.app.updateSkippedVersion).toBeUndefined();
  });
});
