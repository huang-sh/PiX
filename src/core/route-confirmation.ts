import type { Platform } from "./platform.js";
import type { SettingsBundle, ShellResult } from "../shared/types.js";

export function confirmDeletion(
  platform: Platform,
  settings: SettingsBundle,
  path: string,
  confirmed: boolean | undefined,
  remote = false,
) {
  return (
    confirmed ||
    !settings.app.confirmDestructiveActions ||
    platform.confirm(remote ? "Delete this Pi session in WSL?" : "Delete this Pi session?", path)
  );
}

/** `confirmed` is a decision the desktop already collected, for a host that has nobody to ask. */
export async function shellRefusal(
  platform: Platform,
  settings: SettingsBundle,
  command: string,
  remote = false,
  confirmed = false,
): Promise<ShellResult | undefined> {
  const trust = settings.effective.defaultProjectTrust;
  if (trust === "never")
    throw new Error(remote ? "Shell is disabled for this WSL project" : "Shell is disabled for this project");
  if (
    trust !== "always" &&
    !confirmed &&
    !(await platform.confirm(remote ? "Run this command in WSL?" : "Run this command?", command))
  )
    return { id: "", command, output: "", exitCode: null, cancelled: true, truncated: false };
}

export function requireTerminalTrust(settings: SettingsBundle, remote = false) {
  if (settings.effective.defaultProjectTrust === "never")
    throw new Error(remote ? "Terminal is disabled for this remote project" : "Terminal is disabled for this project");
}
