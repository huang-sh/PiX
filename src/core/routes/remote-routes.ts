import type { ForwardRoute, RouteHandlers, RouteRequest } from "../../shared/contracts.js";
import type { SessionSnapshot, SessionSummary, SettingsBundle, TerminalSession } from "../../shared/types.js";
import { projectId } from "../../shared/types.js";
import { catalogPolicy, isCatalogControl } from "../agent/catalog-control.js";
import type { MainController } from "../controller.js";
import { mergedRemoteSettings } from "../remote/remote-pool.js";
import { confirmDeletion, requireTerminalTrust, shellRefusal } from "../route-confirmation.js";
import { listSshHosts } from "../remote/ssh-host-installer.js";
import { RemoteHostClient } from "../remote/remote-host-client.js";

/** Session-scoped control actions whose runtime moves to a new session file. */
const SESSION_MIGRATING_ACTIONS = ["fork", "clone"];
export const migratesSession = (action: unknown) =>
  action === "newSession" || (SESSION_MIGRATING_ACTIONS as readonly unknown[]).includes(action);

/** Remote workspace connections of the desktop's view. */
export function createRemoteRoutes(
  view: Pick<MainController, "pool" | "viewRequest" | "configure" | "localProjectPath" | "projectBundle">,
) {
  /** Detaches the active remote workspace; pooled hosts of other projects keep serving them. */
  const disconnect = async (request: number) => {
    await view.pool.closeActive();
    if (request !== view.viewRequest) throw new Error("Project selection changed");
    view.configure(view.localProjectPath);
    return view.projectBundle();
  };
  return {
    "wsl.list": async () => {
      return RemoteHostClient.distributions();
    },
    "wsl.names": async () => {
      return RemoteHostClient.names();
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

/**
 * Forwards a route to the remote workspace in view. What belongs to the
 * desktop is answered here and never forwarded.
 */
export async function forwardRemoteRoute(
  view: Pick<
    MainController,
    | "current"
    | "graphLayouts"
    | "platform"
    | "pool"
    | "projectRuntime"
    | "rememberProject"
    | "rememberSnapshot"
    | "settings"
    | "viewRequest"
  >,
  { route, input: v }: RouteRequest<ForwardRoute>,
  request: number,
  sessionPath?: string,
): Promise<unknown> {
  const slot = view.pool.active();
  if (!slot) throw new Error("Remote host is not connected");
  const { client, project } = slot;
  view.pool.touch(slot);
  const remoteSettings = async () => {
    const settings = await client.request<SettingsBundle>(route, v);
    slot.settings = settings;
    return mergedRemoteSettings(settings, view.settings.bundle());
  };
  if (route === "agent.control" && isCatalogControl(v)) {
    const policy = catalogPolicy[v.action];
    if (policy !== "host") {
      const result = await view.projectRuntime.control(v);
      if (policy !== "local") await view.pool.models.sync(client);
      if (policy === "deploy") await view.pool.models.deploy(client, projectId(project)).catch(() => {});
      if (v.action === "logout") await view.pool.models.logout(client, projectId(project), v.provider);
      return result;
    }
  }
  if (route === "session.delete") {
    if (!(await confirmDeletion(view.platform, view.settings.bundle(), v.path, v.confirmed, true)))
      return { cancelled: true, sessions: await client.request("session.list") };
  } else if (route === "shell.run") {
    const command = String(v.command);
    const refused = await shellRefusal(view.platform, slot.settings, command, true);
    if (refused) return refused;
  } else if (route === "terminal.create") {
    requireTerminalTrust(slot.settings, true);
    const session = await client.request<TerminalSession>(route, v);
    if (!session?.id)
      throw new Error(
        "Remote host returned an invalid terminal session. Disconnect and reconnect the remote workspace.",
      );
    return session;
  } else if (route === "settings.get") {
    return remoteSettings();
  } else if (route === "settings.update" || route === "settings.reset") {
    if (v.scope === "app") {
      const local = route === "settings.update" ? view.settings.update(v.patch) : view.settings.reset();
      return { ...mergedRemoteSettings(slot.settings, view.settings.bundle()), app: local.app };
    }
    return remoteSettings();
  }
  // The desktop collected every confirmation these routes need. A remote
  // host has nobody to ask and refuses what arrives without one.
  const approved = route === "session.delete" || route === "shell.run";
  const result = await client.request(route, approved ? { ...v, confirmed: true } : v, undefined, sessionPath);
  if (
    route === "session.delete" &&
    result &&
    typeof result === "object" &&
    !(result as { cancelled?: unknown; skipped?: unknown }).cancelled &&
    !(result as { cancelled?: unknown; skipped?: unknown }).skipped
  ) {
    try {
      view.graphLayouts.delete(projectId(project), String(v.path));
    } catch (error) {
      console.warn("[pix] graph layout cleanup failed:", error);
    }
  }
  if (view.pool.slot(projectId(project)) !== slot || (route === "session.snapshot" && v.cold)) return result;
  if (route === "session.list" && Array.isArray(result)) view.rememberProject(result as SessionSummary[], project);
  else if (
    result &&
    typeof result === "object" &&
    "sessions" in result &&
    Array.isArray((result as { sessions: unknown }).sessions)
  )
    view.rememberProject((result as { sessions: SessionSummary[] }).sessions, project);
  else if (
    result &&
    typeof result === "object" &&
    "session" in result &&
    "projection" in result &&
    "runtime" in result
  ) {
    const snapshot = result as SessionSnapshot;
    // Selection replies and path-migrating actions move the slot's session; a
    // prompt reply can finish long after the desktop has moved elsewhere.
    if (snapshot.projection && snapshot.session?.path && slot === view.pool.active() && request === view.viewRequest) {
      if (route === "session.open" || (route === "agent.control" && migratesSession(v.action)))
        slot.activePath = snapshot.session.path;
      if (snapshot.session.path === slot.activePath) view.current = snapshot;
    }
    view.rememberSnapshot(project, snapshot);
  }
  return result;
}
