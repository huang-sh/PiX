import { spawn, spawnSync } from "node:child_process";
import { electronBinary } from "./electron-binary.mjs";
import { spawnGuiTest } from "./gui-test-process.mjs";

function electronCommand(
  root,
  { binary = electronBinary(root), entry = root, userDataDir, port, xvfb, ...options },
) {
  const args = ["--no-sandbox", "--disable-gpu", `--user-data-dir=${userDataDir}`];
  if (port != null) args.push(`--remote-debugging-port=${port}`);
  if (entry) args.push(entry);
  const wrapper =
    xvfb && process.platform === "linux"
      ? spawnSync("which", ["xvfb-run"], { encoding: "utf8" }).stdout?.trim()
      : "";
  return [
    wrapper || binary,
    wrapper ? ["-a", binary, ...args] : args,
    { cwd: root, windowsHide: true, ...options },
  ];
}

export function launchElectron(root, options, cleanup) {
  return spawnGuiTest(...electronCommand(root, options), cleanup);
}

export function spawnElectron(root, options) {
  return spawn(...electronCommand(root, options));
}
