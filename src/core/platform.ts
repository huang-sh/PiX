import type { CanvasCommand, CanvasScope } from "../shared/pixie-tools.js";

/**
 * The client behind a host: native pickers and confirmations, opening files
 * and URLs, power assertions and quitting. A desktop answers each one; a host
 * without a desktop client refuses those that need one.
 */
export interface Platform {
  canvas?(command: CanvasCommand, scope?: CanvasScope): Promise<unknown>;
  pickProject(): Promise<string | undefined>;
  pickSession(): Promise<string | undefined>;
  confirm(message: string, detail?: string): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  /** Chromium's system proxy/PAC decision for the independent execution host. */
  resolveProxy?(url: string): Promise<string>;
  /** Desktop power assertion; the execution host aggregates task activity. */
  setKeepAwake?(active: boolean, keepScreenOn?: boolean): void | Promise<void>;
  openPath(path: string): Promise<void>;
  /** Windows opens the system Open With dialog; macOS a native app picker. */
  openWith(path: string): Promise<void>;
  /** Linux lists .desktop applications registered for the file's MIME type. */
  openWithApps(path: string): Promise<{ id: string; name: string }[]>;
  /** Launches one of the openWithApps entries on Linux. */
  openWithApp(path: string, appId: string): Promise<void>;
  showItemInFolder(path: string): void | Promise<void>;
  quit(): void | Promise<void>;
}
