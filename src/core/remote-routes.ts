import type { RouteHandlers } from "../shared/contracts.js";
import { WslHostClient } from "./wsl-host-client.js";
import { listSshHosts } from "./ssh-host-installer.js";
import type { MainController } from "./controller.js";

/** Remote workspace connections of the desktop's view. */
export function createRemoteRoutes(view: Pick<MainController, "pool" | "viewRequest" | "configure" | "localProjectPath" | "projectBundle">) {
  /** Detaches the active remote workspace; pooled hosts of other projects keep serving them. */
  const disconnect = async (request: number) => {
    await view.pool.closeWsl();
    if (request !== view.viewRequest) throw new Error("Project selection changed");
    view.configure(view.localProjectPath);
    return view.projectBundle();
  };
  return {
    "wsl.list": async () => {
      return WslHostClient.distributions();
    },
    "wsl.names": async () => {
      return WslHostClient.names();
    },
    "ssh.list": async () => {
      return listSshHosts();
    },
    "remote.cancel": async () => {
      return view.pool.cancelRemote();
    },
    "remote.directories": async (v) => {
      return view.pool.browseDirectories(v);
    },
    "remote.deployed": async () => {
      return view.pool.deployedWorkspaces();
    },
    "remote.revoke": async (v) => {
      return view.pool.revokeDeployedCredentials(v.id);
    },
    "wsl.connect": async (v) => {
      return view.pool.connectWsl(v.distro, v.cwd, v.browse === true);
    },
    "ssh.connect": async (v) => {
      return view.pool.connectSsh(v.host, v.cwd, v.browse === true);
    },
    "remote.openProject": async (v) => {
      return view.pool.openRemoteProject(v.path);
    },
    "remote.disconnect": async (_v, request) => {
      return disconnect(request);
    },
  } satisfies Partial<RouteHandlers>;
}
