import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { coreDir } from "../paths.js";
import type { McpServerEntry } from "./sdk-internals.js";

/** Only the local desktop host ships a driver. Never resolve it from the project or PATH. */
export function bundledCuaDriver(moduleDir = coreDir()): McpServerEntry | undefined {
  const host = resolve(moduleDir, "../..");
  const root = dirname(host);
  let directory: string;
  if (basename(host) === "app.asar") directory = join(root, "cua-driver");
  else if (basename(host) === "server")
    directory = join(root, "build", "cua-driver", `${process.platform}-${process.arch}`);
  else return;

  const command = join(directory, process.platform === "win32" ? "cua-driver.exe" : "cua-driver");
  if (!existsSync(command)) return;
  return {
    name: "cua-driver",
    source: command,
    scope: "extension",
    config: {
      command,
      args: ["mcp", "--direct"],
      description: "Inspect and control desktop apps and browser windows on this computer.",
      exposure: "codemode",
    },
  };
}
