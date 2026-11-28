import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

if (process.platform !== "win32") throw new Error("install-wsl-server requires Windows");
const index = process.argv.indexOf("--distro");
const root = resolve(import.meta.dirname, "..");
execFileSync(process.execPath, ["--run", "build:server"], {
  cwd: root,
  windowsHide: true,
  stdio: "inherit",
});
const { RemoteHostClient } = await import("../server/dist/core/remote/remote-host-client.js");
const { ensureWslHostInstalled } = await import("../server/dist/core/remote/ssh-host-installer.js");
const distro = index < 0 ? (await RemoteHostClient.names())[0] : process.argv[index + 1];
if (!distro) throw new Error("Select a WSL distribution with --distro NAME");
await ensureWslHostInstalled(distro, true, { onProgress: (stage) => console.log(`PiX: ${stage}`) });
console.log(
  JSON.stringify({ distro, current: `${await RemoteHostClient.home(distro)}/.pix/server/current/bin/pix-agent-host` }),
);
