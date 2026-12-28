import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, parse, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RouteHandlers } from "../../shared/contracts.js";
import { projectId } from "../../shared/types.js";
import type { MainController } from "../controller.js";

/** Desktop routes of one view: local files it opens, its project selection, and the dialogs it answers. */
export function createAppRoutes(
  view: Pick<
    MainController,
    | "configure"
    | "dialogs"
    | "graphLayouts"
    | "platform"
    | "pool"
    | "project"
    | "projectBundle"
    | "projectGroups"
    | "registry"
    | "remotePool"
    | "remoteClient"
    | "settings"
    | "viewRequest"
    | "workspace"
  >,
) {
  return {
    "ui.respond": async (v) => {
      if (v.projectId) {
        const slot = view.remotePool?.slot(v.projectId);
        if (!slot) throw new Error("Remote host is not connected");
        return slot.client.request("ui.respond", { id: v.id, value: v.value });
      }
      return view.dialogs.respond(v.id, v.value);
    },
    "ui.pending": async () => {
      return [...view.dialogs.list(), ...((await view.remotePool?.pendingDialogs()) ?? [])];
    },
    "app.revealSession": async (v) => {
      const record = view.projectGroups().find((record) => record.id === v.id);
      const session = record?.sessions.find((session) => session.path === v.path);
      if (!record || !session) throw new Error("Session is not in the project history");
      const remote = record.project.remote;
      if (remote?.kind === "ssh") throw new Error("SSH sessions cannot be shown in the local file manager");
      let path = session.path;
      if (remote?.kind === "wsl") {
        if (
          process.platform !== "win32" ||
          !remote.distro ||
          /[\\/\x00]/.test(remote.distro) ||
          !posix.isAbsolute(path) ||
          /[\\\x00]/.test(path)
        )
          throw new Error("Invalid WSL session path");
        path = `\\\\wsl.localhost\\${remote.distro}${posix.normalize(path).replaceAll("/", "\\")}`;
      } else {
        path = resolve(path);
      }
      await view.platform.showItemInFolder(path);
      return;
    },
    "app.openPath": async (v) => {
      // Local-side only: remote workspace files have no local filesystem path.
      if (view.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      await view.platform.openPath(view.workspace.resolvePath(v.path));
    },
    "app.openFileLink": async (v) => {
      // Local-side only: remote workspace files have no local filesystem path.
      if (view.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      const href = v.href;
      let decoded: string;
      try {
        decoded = decodeURIComponent(href);
      } catch {
        decoded = href;
      }
      let url: URL | undefined;
      if (!/^[a-zA-Z]:[\\/]/.test(decoded)) {
        try {
          url = new URL(href);
        } catch {
          /* A relative or absolute filesystem path. */
        }
      }
      if (url && url.protocol !== "file:") throw new Error("Expected a file link or filesystem path");
      let path = url ? fileURLToPath(url) : decoded;
      const resolvePath = (input: string) => {
        if (!isAbsolute(input)) return view.workspace.resolvePath(input);
        const path = resolve(input);
        // file: URLs are explicitly absolute, including when their file is
        // missing. Never substitute a project file with the same name.
        if (url || existsSync(path) || (dirname(path) !== parse(path).root && existsSync(dirname(path)))) return path;
        // Preserve chat's /README.md project shorthand when no absolute target
        // exists; a real absolute target always takes precedence.
        try {
          const relative = view.workspace.resolvePath(input.replace(/^[/\\]+/, ""));
          if (existsSync(relative)) return relative;
        } catch {
          /* No project-relative alternative; keep the absolute path. */
        }
        return path;
      };
      // Parse before decoding so an encoded colon remains a filename character.
      const suffix = /:([1-9]\d*)$/.exec(url?.pathname ?? href);
      if (suffix && Number.isSafeInteger(Number(suffix[1]))) {
        // Markdown line references are not OS paths. POSIX also allows literal
        // :digits filenames; Windows must never probe alternate data streams.
        if (process.platform === "win32") path = path.slice(0, -suffix[0].length);
        else {
          try {
            statSync(resolvePath(path));
          } catch (error) {
            if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            path = path.slice(0, -suffix[0].length);
          }
        }
      }
      await view.platform.openPath(resolvePath(path));
      return;
    },
    "app.openWith": async (v) => {
      if (view.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      await view.platform.openWith(view.workspace.resolvePath(v.path));
      return;
    },
    "app.openWithApps": async (v) => {
      if (view.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      return view.platform.openWithApps(view.workspace.resolvePath(v.path));
    },
    "app.openWithApp": async (v) => {
      if (view.project?.remote) throw new Error("Remote files cannot be opened with local applications");
      await view.platform.openWithApp(view.workspace.resolvePath(v.path), v.appId);
      return;
    },
    "app.openProject": async (v) => {
      const record = view.settings.projectHistory().find((item) => item.id === v.id);
      if (!record || record.project.remote) throw new Error("Local project is not in the project history");
      // The remote workspace stays pooled; its host keeps serving it.
      view.configure(record.project.path);
      return view.projectBundle();
    },
    "app.forgetProject": async (v, request) => {
      const id = v.id;
      if (view.project && id === projectId(view.project))
        throw new Error("The open project cannot be removed from the list");
      const slot = view.pool.slot(id);
      const revision = slot?.activityRevision;
      if (slot && slot.client.connected && (await view.pool.slotBusy(slot)))
        throw new Error(
          "Stop the running sessions and shell commands or disconnect the remote workspace before removing this project",
        );
      if (request !== view.viewRequest || view.pool.slot(id) !== slot || slot?.activityRevision !== revision)
        throw new Error("Remote workspace activity changed. Retry removing this project.");
      if (view.registry.hasBusy(id)) throw new Error("Stop the running sessions before removing this project");
      // Pooled hosts and live entries would write the forgotten project back
      // into the history through their events; they go with the entry.
      if (slot) {
        const connected = slot.client.connected;
        const stopped = await view.pool.dropIdleSlot(slot);
        if (connected && !stopped)
          throw new Error(
            "The remote workspace did not confirm shutdown. Reconnect or disconnect it before removing this project.",
          );
      }
      if (request !== view.viewRequest || view.pool.slot(id))
        throw new Error("Remote workspace changed. Retry removing this project.");
      await view.registry.disposeProject(id);
      if (request !== view.viewRequest || view.pool.slot(id))
        throw new Error("Remote workspace changed. Retry removing this project.");
      // Explicit removal also gives up on any previously disconnected host.
      view.pool.forgetHost(id);
      view.settings.forgetProject(id);
      try {
        view.graphLayouts.deleteProject(id);
      } catch (error) {
        console.warn("[pix] graph layout cleanup failed:", error);
      }
      return view.projectGroups();
    },
    "app.bootstrap": async () => {
      if (view.project?.remote && !view.remoteClient) {
        const { path, remote } = view.project;
        return remote.kind === "ssh"
          ? view.pool.connectSsh(remote.host, path)
          : view.pool.connectWsl(remote.distro, path);
      }
      if (view.remoteClient) return view.pool.activeBootstrap();
      const last = view.settings.bundle().app.lastProject;
      if (last && existsSync(last) && resolve(last) !== view.project?.path) view.configure(last);
      return view.projectBundle();
    },
    "app.pickProject": async () => {
      const p = await view.platform.pickProject();
      if (!p) return null;
      // The remote workspace stays pooled; its host keeps serving it.
      view.configure(p);
      // Picking a project does not select a session.
      const { current, ...bundle } = await view.projectBundle();
      return bundle;
    },
    "app.openExternal": async (v) => {
      await view.platform.openExternal(v.url);
      return { ok: true };
    },
  } satisfies Partial<RouteHandlers>;
}
