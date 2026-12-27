import type { DesktopEvent, DesktopRoute } from "./types.js";

// Protocol 3 requires node-addressed Canvas delegations and host-recorded run origins.
export const LOCAL_HOST_PROTOCOL = 3;
export interface HostAddress {
  protocol: number;
  version: string;
  pid: number;
  port: number;
  token: string;
  desktopViewMigration?: boolean;
  /** App-level Pixie RPC and canvas callbacks; older same-version builds lack these routes. */
  pixieRpc?: boolean;
}
export interface HostConnectionState {
  connected: boolean;
  version: string;
  language?: "system" | "en" | "zh-CN";
  error?: string;
  host?: {
    id: string;
    version: string;
    verified: boolean;
    clients?: number;
    running?: number;
    pending?: boolean;
    stopping?: boolean;
    remoteConnections?: number;
    remoteRunning?: number;
    remoteUnknown?: number;
    commands?: number;
    terminals?: number;
    terminalUnknown?: number;
  };
}
export type LocalRequest = {
  type: "request";
  id: string;
  method: "attach" | "invoke" | "status" | "shutdown";
  /** Required on attach; status and shutdown remain available across upgrades. */
  protocol?: number;
  version?: string;
  /** Explicitly interrupt work when the user chooses to restart the host. */
  force?: boolean;
  /** An explicit full quit also closes connected desktop clients. */
  quitClients?: boolean;
  /** Installer shutdown ignores idle connections, but still refuses live work. */
  install?: boolean;
  cwd?: string | null;
  route?: DesktopRoute;
  input?: unknown;
  sessionPath?: string;
  platform?: boolean;
  /** Optional desktop power capability; absent on older clients. */
  keepAwake?: boolean;
  imageReferences?: boolean;
  clientId?: string;
  /** Adopt this previous identity only when its desktop is disconnected. */
  legacyClientId?: string;
};
export type LocalReply = { type: "reply"; id: string; result?: unknown; error?: string };
export type PlatformCall = { type: "platform"; id: string; method: string; args: unknown[] };
export type PlatformReply = { type: "platform.reply"; id: string; result?: unknown; error?: string };
/** A host streams its events to its clients; both host links carry them in this envelope. */
export interface HostEvent {
  type: "event";
  sequence: number;
  event: DesktopEvent;
}
export type LocalMessage = LocalReply | PlatformCall | HostEvent;
