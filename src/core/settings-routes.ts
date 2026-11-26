import { existsSync } from "node:fs";
import type { RouteHandlers } from "../shared/contracts.js";
import { projectId, type SettingsBundle } from "../shared/types.js";
import type { UsageFilters, UsageRange } from "../shared/usage.js";
import type { MainController } from "./controller.js";
import { canonicalPath, pixieSessionDirs } from "./paths.js";
import { debugLog } from "./debug-log.js";
import { configuredSessionDir, historySessionDir, sessionReadDirs, SessionFiles } from "./session-files.js";

/** App settings, the library and the usage panel of the desktop's view. */
export function createSettingsRoutes(view: Pick<MainController, "current" | "files" | "host" | "library" | "pool" | "project" | "projectGroups" | "projectRuntime" | "registry" | "remotePool" | "restoreCurrent" | "sessions" | "settings">) {
  /**
   * Pixie's own session directories, appended to every usage scan: the
   * coordinator's usage is counted as its own agent category in both scopes,
   * separate from the canvas execution sessions of any project.
   */
  const pixieUsageScans = (): Array<{ dir: string }> => {
    if (!view.host.pixie) return [];
    return pixieSessionDirs()
      .map(dir => canonicalPath(dir))
      .filter(dir => existsSync(dir))
      .map(dir => ({ dir }));
  };
  /**
   * Session directories behind the usage panel's all-projects scope: every
   * local project in the history, the project in view first, plus Pixie's own
   * workspace. Remote projects stay on their hosts, which answer the same
   * route with their own scans.
   */
  const usageScans = (bundle: SettingsBundle): Array<{ project?: { id: string; name: string; path: string }; dir: string }> => {
    const current = view.project && !view.project.remote ? view.project : null;
    const projects = [
      ...(current ? [current] : []),
      ...view.settings
        .projectHistory()
        .filter((record) => !record.project.remote && record.project.path !== current?.path)
        .map((record) => record.project),
    ];
    // Keep every project for its summary ledger, even if its session directory
    // is missing or shared. The runtime deduplicates session-directory scans.
    const projectScans = projects
      .flatMap((project) => sessionReadDirs(project.path, historySessionDir(project, bundle)).map(dir => ({
        project: { id: projectId(project), name: project.name, path: project.path },
        dir,
      })));
    return [...projectScans, ...pixieUsageScans()];
  };
  const libraryResult = async () => {
    return {
      // Only a locally open project has a live list here; a remote workspace
      // keeps the list the renderer already holds, and every mark still rides
      // back on the decorated project groups.
      sessions: view.project && !view.project.remote ? await view.sessions() : undefined,
      projects: view.projectGroups(),
    };
  };
  const changePiSettings = async (scope: "global" | "project", patch?: Record<string, unknown>) => {
    const project = view.project;
    if (project?.remote) throw new Error("Remote host is not connected");
    const path = project?.path ?? null;
    const previousDir = scope === "project" && path ? configuredSessionDir(path, view.settings.bundle(path)) : null;
    const bundle = patch ? await view.settings.updatePi(scope, patch, path) : await view.settings.resetPi(scope, path);
    if (scope === "global") {
      if (!patch || Object.hasOwn(patch, "conversationArchive"))
        for (const entry of view.registry.liveEntries())
          entry.runtime?.setConversationArchiveEnabled(bundle.piGlobal.conversationArchive?.enabled !== false);
    } else if (project && configuredSessionDir(project.path, bundle) !== previousDir) {
      const id = projectId(project);
      // Drain the original project's old session directory even if the view moved on.
      await view.registry.disposeProject(id).catch(error => debugLog("controller: close sessions after settings change", error));
      if (view.project && projectId(view.project) === id) {
        const dir = configuredSessionDir(project.path, view.settings.bundle(project.path));
        view.files = new SessionFiles(project.path, dir, sessionReadDirs(project.path, dir));
        view.projectRuntime.setProject(project.path, dir);
        view.current = view.restoreCurrent();
      }
    }
    // The client applies the reply to its current view, which may have moved during the write.
    return view.project === project ? bundle : view.remotePool?.viewedSettings() ?? view.settings.bundle();
  };
  return {
    "usage.balances": async (v) => {
      const queries = view.settings.bundle().app.usage?.balanceQueries ?? {};
      const runtime = await view.projectRuntime.modelRuntime();
      const providers = runtime.getProviders().filter((p: { id: string }) => !v.provider || p.id === v.provider);
      const balances = await Promise.all(providers.map(async (p: { id: string; name: string; baseUrl?: string }) => {
        const signal = AbortSignal.timeout(8000);
        try { if (!await runtime.checkAuth(p.id, { signal })) return undefined; }
        catch { return { provider: p.id, name: p.name, amounts: [], error: signal.aborted ? "timeout" : "credentials" }; }
        const model = runtime.getAllModels(p.id)[0];
        return view.host.providerBalances.read({ provider: p.id, name: p.name, baseUrl: model?.baseUrl ?? p.baseUrl,
          query: queries[p.id], auth: async signal => (await runtime.getAuth(model ?? p.id, { signal }))?.auth }, v.refresh === true, signal);
      }));
      return balances.filter(Boolean);
    },
    "usage.overview": async (v) => {
      const bundle = view.settings.bundle();
      const project = view.project;
      const scans =
        v.scope === "all"
          ? usageScans(bundle)
          : project && !project.remote && view.files.dir
            ? [...view.files.dirs.map(dir => ({
                project: {
                  id: projectId(project),
                  name: project.name,
                  path: project.path,
                },
                dir,
              })), ...pixieUsageScans()]
            : undefined;
      return view.projectRuntime.usageOverview(
        v.range as UsageRange,
        bundle.app.usage?.unbilledProviders ?? [],
        scans,
        v as UsageFilters,
      );
    },
    "library.pin": async (v) => {
      view.library.setSessionPinned(v.path, v.pinned);
      return libraryResult();
    },
    "library.archiveSession": async (v) => {
      view.library.setSessionArchived(v.path, v.archived);
      return libraryResult();
    },
    "library.archiveProject": async (v) => {
      view.library.setProjectArchived(v.id, v.archived);
      return libraryResult();
    },
    "settings.get": async () => {
      return view.settings.bundle();
    },
    "settings.update": async (v) => {
      if (v.scope !== "app") return changePiSettings(v.scope, v.patch);
      const bundle = view.settings.update(v.patch);
      if (Object.hasOwn(v.patch, "promptCustomization"))
        await view.pool.syncPromptCustomization();
      return bundle;
    },
    "settings.reset": async (v) => {
      if (v.scope !== "app") return changePiSettings(v.scope);
      const bundle = view.settings.reset();
      await view.pool.syncPromptCustomization();
      return bundle;
    },
    "layout.save": async (v) => {
      view.settings.saveLayout(v.layout);
      return { ok: true };
    },
  } satisfies Partial<RouteHandlers>;
}
