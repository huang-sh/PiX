import type { RouteHandlers } from "../../shared/contracts.js";
import { projectId } from "../../shared/types.js";
import type { MainController } from "../controller.js";
import { readFileChange } from "../agent/file-changes.js";
import { requireTerminalTrust, shellRefusal } from "../route-confirmation.js";
import { GitService } from "../git-service.js";

/** Workspace files, Git, shell commands and terminals of the project in view. */
export function createWorkspaceRoutes(
  view: Pick<
    MainController,
    | "activeEntry"
    | "configure"
    | "git"
    | "host"
    | "platform"
    | "project"
    | "registry"
    | "settings"
    | "shell"
    | "workspace"
  >,
) {
  const resolveSourcePath = (source: { session: string; entryId: string }, path: string) => {
    const runtime = view.activeEntry()?.runtime;
    if (!runtime) throw new Error("No Pi session open");
    if (runtime.snapshot().session.path !== source.session) throw new Error("Session changed; reopen the file link");
    return runtime.resolveEntryPath(source.entryId, path);
  };
  return {
    "workspace.tree": async (v) => {
      return view.workspace.tree(v.path);
    },
    "workspace.directories": async (v) => {
      return view.workspace.directories(v.path);
    },
    "workspace.open": async (v) => {
      const path = view.workspace.directories(v.path).path;
      view.configure(path);
      return { path };
    },
    "workspace.read": async (v) => {
      return view.workspace.read(v.path);
    },
    "workspace.resolvePath": async (v) => {
      return resolveSourcePath(v, v.path);
    },
    "workspace.projectFiles": async (v) => {
      return view.workspace.projectFiles(v.paths, v.source ? resolveSourcePath(v.source, ".") : undefined);
    },
    "workspace.readProjectFile": async (v) => {
      return view.workspace.readProjectFile(v.path, v.source ? resolveSourcePath(v.source, ".") : undefined);
    },
    "workspace.write": async (v) => {
      return view.workspace.write(v.path, v.content);
    },
    "git.status": async () => {
      return view.git.status();
    },
    "git.branches": async () => {
      return view.git.branches();
    },
    "git.switch": async (v) => {
      const project = view.project!;
      if (v.cwd !== project.path) throw new Error("Project changed; choose the Git branch again");
      const owner = projectId(project);
      if (view.host.gitSwitches.has(owner)) throw new Error("Wait for the Git branch switch to finish");
      if (view.registry.hasBusy(owner) || view.host.pendingAgentControls.has(owner))
        throw new Error("Stop running tasks in this project before switching Git branches");
      view.host.gitSwitches.add(owner);
      try {
        return await new GitService(project.path).switchBranch(v.branch);
      } finally {
        view.host.gitSwitches.delete(owner);
      }
    },
    "git.diff": async (v) => {
      return view.git.diff(v.path, v.staged);
    },
    "changes.read": async (v) => {
      const runtime = view.activeEntry()?.runtime;
      if (!runtime) throw new Error("No Pi session open");
      const snapshot = runtime.snapshot();
      if (snapshot.session.path !== v.session) throw new Error("Session changed; reopen the file change");
      return readFileChange(snapshot.session.path, runtime.fullEntries(), v.ref);
    },
    "shell.run": async (v) => {
      const command = v.command;
      const refused = await shellRefusal(view.platform, view.settings.bundle(), command, false, v.confirmed === true);
      if (refused) return refused;
      return view.shell.run(command);
    },
    "shell.abort": async (v) => {
      return { aborted: view.shell.abort(v.id) };
    },
    "terminal.create": async (v) => {
      requireTerminalTrust(view.settings.bundle());
      return view.shell.create(v.cols, v.rows);
    },
    "terminal.write": async (v) => {
      view.shell.writeTerminal(v.id, v.data);
      return { ok: true };
    },
    "terminal.resize": async (v) => {
      view.shell.resizeTerminal(v.id, v.cols, v.rows);
      return { ok: true };
    },
    "terminal.kill": async (v) => {
      return { killed: view.shell.killTerminal(v.id) };
    },
  } satisfies Partial<RouteHandlers>;
}
