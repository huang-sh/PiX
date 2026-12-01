import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchElectron } from "./lib/gui-electron.mjs";
import { Cdp } from "./lib/gui-cdp.mjs";
import { electronBinary } from "./lib/electron-binary.mjs";
import { createGuiWorkspace } from "./lib/gui-workspace.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const artifacts = join(root, "artifacts");
const home = join(artifacts, "gui-remote-directory-home");
const remoteHome = join(home, "remote-home");
const bin = join(home, "bin");
const oldPath = join(remoteHome, "browse", "old");
const newPath = join(remoteHome, "browse", "new");
const aliasPath = join(remoteHome, "browse", "new-alias");
const missingPath = join(remoteHome, "browse", "missing");
const deniedPath = join(remoteHome, "browse", "denied");
const electron = electronBinary(root);
rmSync(home, { recursive: true, force: true });
mkdirSync(join(home, ".pix", "agent"), { recursive: true });
mkdirSync(join(home, ".ssh"), { recursive: true });
mkdirSync(join(remoteHome, ".pix", "server", "current", "bin"), { recursive: true });
mkdirSync(join(oldPath, "old-child"), { recursive: true });
mkdirSync(join(newPath, "new-child"), { recursive: true });
mkdirSync(join(newPath, "open-me"), { recursive: true });
symlinkSync(newPath, aliasPath, "dir");
mkdirSync(deniedPath, { recursive: true });
writeFileSync(join(oldPath, "old-child", "marker.txt"), "old");
writeFileSync(join(newPath, "new-child", "marker.txt"), "new");
chmodSync(deniedPath, 0o000);
writeFileSync(
  join(home, ".ssh", "config"),
  "Host fixture-one\n  HostName local.invalid\nHost fixture-two\n  HostName local.invalid\n",
);
writeFileSync(join(home, ".pix", "agent", "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
writeFileSync(join(home, ".pix", "gui.settings.json"), JSON.stringify({ openLastSessionOnStartup: false }));

for (const name of ["dist", "package.json", "package-lock.json"]) {
  symlinkSync(join(root, "server", name), join(remoteHome, ".pix", "server", "current", name));
}
const hostExecutable = join(remoteHome, ".pix", "server", "current", "bin", "pix-agent-host");
writeFileSync(
  hostExecutable,
  `#!/bin/sh\nexec env ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(electron)} ${JSON.stringify(join(root, "server/dist/server/index.js"))} "$@"\n`,
  { mode: 0o755 },
);

mkdirSync(bin, { recursive: true });
const fakeSshModule = join(home, "fake-ssh.mjs");
writeFileSync(
  fakeSshModule,
  `import { spawn } from "node:child_process";
import net from "node:net";
const args = process.argv.slice(2);
let tunnel;
for (let i = 0; i < args.length; i++) if (args[i] === "-L") tunnel = args[++i];
const command = args.includes("-N") ? "" : args.at(-1);
let server;
if (tunnel) {
  const [localHost, localPort, remoteHost, remotePort] = tunnel.split(":");
  server = net.createServer(socket => {
    const remote = net.connect(Number(remotePort), remoteHost);
    socket.pipe(remote).pipe(socket);
    remote.on("error", () => socket.destroy());
  });
  server.listen(Number(localPort), localHost);
}
if (!command) {
  process.on("SIGTERM", () => { server?.close(); process.exit(0); });
  setInterval(() => {}, 1000);
} else {
  const child = spawn("/bin/sh", ["-c", command], { env: { ...process.env, HOME: ${JSON.stringify(remoteHome)} }, stdio: "inherit" });
  const stop = () => { child.kill(); server?.close(); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  child.on("exit", code => { server?.close(); process.exit(code ?? 0); });
}
`,
);
const fakeSsh = join(bin, "ssh");
writeFileSync(
  fakeSsh,
  `#!/bin/sh\nexec env ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(electron)} ${JSON.stringify(fakeSshModule)} "$@"\n`,
  { mode: 0o755 },
);
const project = createGuiWorkspace(root, home, { empty: true });
const port = 9900 + Math.floor(Math.random() * 100);
const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: "",
  ELECTRON_RENDERER_URL: "",
  HOME: home,
  PIX_HOME: home,
  PIX_PROJECT: project,
  PI_OFFLINE: "1",
  ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
  PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
};
const { child, stop } = launchElectron(root, {
  binary: electron,
  userDataDir: join(home, "electron"),
  port,
  env,
  xvfb: true,
});
let stderr = "";
child.stderr.on("data", (chunk) => (stderr += String(chunk)));

async function retry(fn, timeout = 30_000) {
  const start = Date.now();
  let error;
  while (Date.now() - start < timeout) {
    if (child.exitCode !== null) throw new Error(`Electron exited early (${child.exitCode})\n${stderr}`);
    try {
      return await fn();
    } catch (cause) {
      error = cause;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw error;
}

let cdp;
try {
  const target = await retry(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await response.json();
    const page = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    if (!page) throw new Error("Electron page target missing");
    return page;
  }, 90_000);
  cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Runtime.enable");

  await retry(async () => {
    if (!(await cdp.evaluate("Boolean(document.querySelector('[data-action=workspace-picker]'))")))
      throw new Error("Workspace picker is unavailable");
  });
  await cdp.evaluate("document.querySelector('[data-action=workspace-picker]').click()");
  await cdp.evaluate("document.querySelector('[data-action=connect-wsl]').click()");
  await retry(async () => {
    if (!(await cdp.evaluate("Boolean(document.querySelector('[data-wsl-dialog]'))")))
      throw new Error("Wizard missing");
  });
  await cdp.evaluate("document.querySelector('[data-action=remote-next]').click()");
  await retry(async () => {
    const hosts = await cdp.evaluate(
      "[...document.querySelectorAll('.remote-host-list button')].map(node => node.textContent)",
    );
    if (!hosts.some((text) => text.includes("fixture-one"))) throw new Error("Fixture SSH host missing");
  });
  await cdp.evaluate(
    "[...document.querySelectorAll('.remote-host-list button')].find(node => node.textContent.includes('fixture-one')).click()",
  );
  await retry(async () => {
    if (await cdp.evaluate("document.querySelector('[data-action=wsl-submit]').disabled"))
      throw new Error("Fixture host selection did not settle");
  });
  await cdp.evaluate("document.querySelector('[data-action=wsl-submit]').click()");
  await retry(async () => {
    const state = await cdp.evaluate(`({
      browser: Boolean(document.querySelector('[data-wsl-path]')),
      page: document.querySelector('.remote-dialog-page')?.textContent,
      error: document.querySelector('.wsl-dialog-error')?.textContent
    })`);
    if (!state.browser) throw new Error(`Browser missing: ${JSON.stringify(state)}`);
  }, 60_000);

  const setPath = async (path, commit = false) =>
    cdp.evaluate(
      `(() => { const input = document.querySelector('[data-wsl-path]'); input.value = ${JSON.stringify(path)}; input.dispatchEvent(new Event('input', { bubbles: true })); ${commit ? "input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));" : ""} })()`,
    );
  const browserState = () =>
    cdp.evaluate(`({
      path: document.querySelector('[data-wsl-path]')?.value,
      root: window.__pixTest.state().remoteBrowseRoot,
      folders: [...document.querySelectorAll('.remote-folder-list button span:nth-child(2)')].map(node => node.textContent),
      error: document.querySelector('.wsl-dialog-error')?.textContent ?? '',
      goDisabled: document.querySelector('[data-action=remote-browse-directory]')?.disabled,
      goText: document.querySelector('[data-action=remote-browse-directory]')?.textContent.trim(),
      openDisabled: document.querySelector('[data-action=remote-open-folder]')?.disabled
    })`);

  await setPath(oldPath, true);
  await retry(async () => {
    const state = await browserState();
    if (state.root !== oldPath || !state.folders.includes("old-child")) throw new Error(JSON.stringify(state));
  });

  await setPath(newPath);
  const draftState = await browserState();
  if (draftState.folders.includes("old-child") || !draftState.openDisabled || draftState.goDisabled)
    throw new Error(`Typed draft did not expose immediate Go: ${JSON.stringify(draftState)}`);
  const goStarted = Date.now();
  await cdp.evaluate("document.querySelector('[data-action=remote-browse-directory]').click()");
  await retry(async () => {
    const state = await browserState();
    if (state.root !== newPath || !state.folders.includes("new-child") || state.folders.includes("old-child"))
      throw new Error(JSON.stringify(state));
  });
  const goMs = Date.now() - goStarted;
  if (goMs >= 400) throw new Error(`Go waited for the debounce timer (${goMs}ms)`);

  await setPath(oldPath);
  await retry(async () => {
    const state = await browserState();
    if (state.root !== oldPath || !state.folders.includes("old-child"))
      throw new Error(`Debounced browse failed: ${JSON.stringify(state)}`);
  });
  await setPath(aliasPath, true);
  await retry(async () => {
    const state = await browserState();
    if (state.path !== newPath || state.root !== newPath || !state.folders.includes("new-child"))
      throw new Error(`Canonical path did not replace the symlink draft: ${JSON.stringify(state)}`);
  });

  await setPath(oldPath, true);
  await setPath(newPath, true);
  await retry(async () => {
    const state = await browserState();
    if (state.root !== newPath || !state.folders.includes("new-child") || state.folders.includes("old-child"))
      throw new Error(`Rapid switch did not settle on newest path: ${JSON.stringify(state)}`);
  });

  await setPath(missingPath, true);
  await retry(async () => {
    const state = await browserState();
    if (!/ENOENT|no such file/i.test(state.error) || state.root || state.folders.length)
      throw new Error(`Missing path did not invalidate the listing: ${JSON.stringify(state)}`);
  });
  await setPath(oldPath);
  const recoveryDraft = await browserState();
  if (recoveryDraft.goDisabled || !recoveryDraft.openDisabled)
    throw new Error(`Last successful path could not be retried with Go: ${JSON.stringify(recoveryDraft)}`);
  await cdp.evaluate("document.querySelector('[data-action=remote-browse-directory]').click()");
  await retry(async () => {
    const state = await browserState();
    if (state.root !== oldPath || state.error || !state.folders.includes("old-child") || !state.goDisabled)
      throw new Error(`Go did not recover the last successful path: ${JSON.stringify(state)}`);
  });

  await cdp.evaluate("document.querySelector('[data-action=remote-back]').click()");
  await retry(async () => {
    if (!(await cdp.evaluate("Boolean(document.querySelector('.remote-host-list'))")))
      throw new Error("Host selection did not reopen");
  });
  await cdp.evaluate(
    "[...document.querySelectorAll('.remote-host-list button')].find(node => node.textContent.includes('fixture-two')).click()",
  );
  await retry(async () => {
    if (await cdp.evaluate("document.querySelector('[data-action=wsl-submit]').disabled"))
      throw new Error("Second fixture host selection did not settle");
  });
  await cdp.evaluate("document.querySelector('[data-action=wsl-submit]').click()");
  await retry(async () => {
    const state = await browserState();
    if (state.root !== remoteHome || state.folders.includes("old-child"))
      throw new Error(`Host switch retained old contents: ${JSON.stringify(state)}`);
  }, 60_000);

  await setPath(deniedPath, true);
  await retry(async () => {
    const state = await browserState();
    if (!/EACCES|permission denied/i.test(state.error) || state.folders.length)
      throw new Error(`Permission failure was not accurate: ${JSON.stringify(state)}`);
  });
  chmodSync(deniedPath, 0o755);
  mkdirSync(join(deniedPath, "retry-child"));
  await cdp.evaluate("document.querySelector('[data-action=remote-browse-directory]').click()");
  await retry(async () => {
    const state = await browserState();
    if (state.root !== deniedPath || state.error || !state.folders.includes("retry-child"))
      throw new Error(`Permission retry failed: ${JSON.stringify(state)}`);
  });

  await setPath(newPath, true);
  await retry(async () => {
    const state = await browserState();
    if (state.root !== newPath || !state.folders.includes("open-me")) throw new Error(JSON.stringify(state));
  });
  await cdp.evaluate(
    "[...document.querySelectorAll('.remote-folder-list button')].find(node => node.textContent.includes('open-me')).click()",
  );
  await retry(async () => {
    const state = await browserState();
    if (state.root !== `${newPath}/open-me`) throw new Error(JSON.stringify(state));
  });
  await cdp.evaluate("document.querySelector('.remote-folder-list button').click()");
  await retry(async () => {
    const state = await browserState();
    if (state.root !== newPath) throw new Error(JSON.stringify(state));
  });
  await cdp.evaluate("document.querySelector('[data-action=remote-open-folder]').click()");
  await retry(async () => {
    const state = await cdp.evaluate(
      "({ dialog: Boolean(document.querySelector('[data-wsl-dialog]')), project: window.__pixTest.state().project?.path })",
    );
    if (state.dialog || state.project !== newPath) throw new Error(JSON.stringify(state));
  }, 60_000);

  const result = {
    passed: true,
    sourceBuild: true,
    fixtureHost: "local fake ssh transport",
    checks: [
      "typed-path",
      "go-immediate",
      "canonical-path",
      "stale-hidden",
      "rapid-switch",
      "enoent-return-with-go",
      "host-switch",
      "permission-retry",
      "child",
      "parent",
      "open-folder",
    ],
    path: newPath,
    goMs,
  };
  writeFileSync(join(artifacts, "gui-remote-directory.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  chmodSync(deniedPath, 0o755);
  cdp?.close();
  await stop();
}
