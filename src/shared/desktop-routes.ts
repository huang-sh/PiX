import type {
  LayoutState,
  SettingsBundle,
  ProjectInfo,
  ProjectGroup,
  DesktopRoute,
  AgentControl,
  SessionSnapshot,
  SessionSummary,
} from "./types.js";

export type DesktopRouteMap = {
  [R in DesktopRoute]: import("./contracts.js").WireContract<R>;
};

// Keep the route and payload correlated even when a caller holds a union of routes.
type TypedInvokeArgs = {
  [R in keyof DesktopRouteMap]: undefined extends DesktopRouteMap[R]["input"]
    ? [route: R, input?: DesktopRouteMap[R]["input"]]
    : [route: R, input: DesktopRouteMap[R]["input"]];
}[keyof DesktopRouteMap];

export interface DesktopInvoke {
  <R extends keyof DesktopRouteMap>(
    ...args: [route: R, ...input: unknown[]] & TypedInvokeArgs
  ): Promise<DesktopRouteMap[R]["output"]>;
  <T>(route: "agent.control", input: AgentControl): Promise<T>;
}

export interface BootstrapData {
  project: ProjectInfo | null;
  sessions: SessionSummary[];
  projects: ProjectGroup[];
  settings: SettingsBundle;
  layout: LayoutState;
  current?: SessionSnapshot;
}

export interface DeployedWorkspace {
  id: string;
  kind: "ssh" | "wsl";
  target: string;
  path: string;
  connected: boolean;
  pushedProviders: string[];
}
