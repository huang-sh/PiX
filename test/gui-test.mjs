import { launchElectron } from "./lib/gui-electron.mjs";
import { Cdp } from "./lib/gui-cdp.mjs";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { electronBinary } from "./lib/electron-binary.mjs";
import { createGuiWorkspace } from "./lib/gui-workspace.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const artifacts = join(root, "artifacts");
const allowEmpty = process.env.PIX_GUI_EMPTY === "1";
const verifyHmr = process.argv.includes("--hmr");
const verifyWsl = process.argv.includes("--wsl");
const verifySsh = process.argv.includes("--ssh");
const mode = verifyWsl ? "-wsl" : verifySsh ? "-ssh" : verifyHmr ? "-hmr" : allowEmpty ? "-empty" : "";
const testHome = join(artifacts, "gui-home" + mode);
const project = createGuiWorkspace(root, testHome, { empty: allowEmpty });
const sshTestArgs = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "stempdac.hpc4ai.unito.it"];
const sshWorkspace = verifySsh
  ? String(
      spawnSync("ssh", [...sshTestArgs, "mktemp -d /tmp/pix-ssh-gui-XXXXXX"], { encoding: "utf8", windowsHide: true })
        .stdout,
    ).trim()
  : "";
if (verifySsh && !/^\/tmp\/pix-ssh-gui-[A-Za-z0-9]+$/.test(sshWorkspace))
  throw new Error("Could not create the isolated SSH GUI test workspace");
if (
  sshWorkspace &&
  spawnSync("ssh", [...sshTestArgs, `mkdir -p '${sshWorkspace}/sample'`], { windowsHide: true }).status !== 0
)
  throw new Error("Could not prepare the SSH GUI test directory");
const wslWorkspace = verifyWsl
  ? String(
      spawnSync("wsl.exe", ["--exec", "mktemp", "-d", "/tmp/pix-wsl-gui-XXXXXX"], {
        encoding: "utf8",
        windowsHide: true,
      }).stdout,
    ).trim()
  : "";
if (verifyWsl && !wslWorkspace) throw new Error("Could not create the WSL GUI test workspace");
const electron = process.env.ELECTRON_BINARY ?? electronBinary(root);
if (!existsSync(electron)) throw new Error("Electron binary not found");
mkdirSync(artifacts, { recursive: true });
mkdirSync(testHome, { recursive: true });
let devServer;
let localeFile;
let localeSource;
if (verifyHmr) {
  cpSync(join(root, "src"), join(testHome, "src"), { recursive: true });
  cpSync(join(root, "package.json"), join(testHome, "package.json"));
  localeFile = join(testHome, "src/renderer/i18n/app.ts");
  localeSource = readFileSync(localeFile, "utf8");
  writeFileSync(localeFile, localeSource.replace(/^\s+(copyPath|copySessionId|revealSession):.*\r?\n/gm, ""));
  const { createServer } = await import("vite");
  const { default: vue } = await import("@vitejs/plugin-vue");
  const { default: tailwindcss } = await import("@tailwindcss/vite");
  const renderer = join(testHome, "src/renderer");
  devServer = await createServer({
    configFile: false,
    root: renderer,
    publicDir: join(root, "resources"),
    resolve: { alias: { "@": renderer } },
    plugins: [vue({ template: { compilerOptions: { isCustomElement: (tag) => tag === "webview" } } }), tailwindcss()],
    server: { host: "127.0.0.1", port: 0 },
  });
  await devServer.listen();
}
mkdirSync(join(testHome, ".pix", "agent"), { recursive: true });
mkdirSync(join(testHome, ".pix"), { recursive: true });
writeFileSync(
  join(testHome, ".pix", "agent", "settings.json"),
  JSON.stringify({ defaultProjectTrust: "always", conversationArchive: { enabled: false } }),
);
writeFileSync(
  join(testHome, ".pix", "gui.settings.json"),
  JSON.stringify({
    // The graph assertions below need a session opened at boot.
    openLastSessionOnStartup: true,
    nodeCardFields: ["context"],
    layout: {
      version: 3,
      widths: { navigator: 248, chat: 356, content: 600 },
      collapsed: { navigator: false, chat: false, content: true },
      minimap: false,
      utility: { open: false, collapsed: false, height: 250, activeTab: "terminal" },
    },
  }),
);

const port = 9700 + Math.floor(Math.random() * 200);
const { child, stop } = launchElectron(root, {
  binary: electron,
  userDataDir: join(testHome, "electron"),
  port,
  env: testEnv(),
  xvfb: true,
});

let stderr = "";
child.stderr.on("data", (chunk) => (stderr += String(chunk)));

function testEnv() {
  return {
    ...process.env,
    // A production smoke must load this worktree's build, not an inherited dev server.
    ELECTRON_RENDERER_URL: devServer?.resolvedUrls.local[0] ?? "",
    PIX_HOME: testHome,
    PIX_PROJECT: project,
    PI_OFFLINE: "1",
    ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
  };
}

async function retry(fn, timeout = 20_000) {
  const start = Date.now();
  let error;
  while (Date.now() - start < timeout) {
    if (child.exitCode !== null) throw new Error(`Electron exited early (${child.exitCode})\n${stderr}`);
    try {
      return await fn();
    } catch (cause) {
      error = cause;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
  throw error;
}

let cdp;
let remoteSshResult;
let smokeModelServer;
let imagePreview = false;
let wslStoppedPid = 0;
let wslLaunchDirectory = "";
function signalWslTestHost(pid, signal) {
  if (!Number.isInteger(pid) || pid < 1 || !/^\/tmp\/pix-wsl-gui-[A-Za-z0-9]+$/.test(wslWorkspace))
    throw new Error("Invalid WSL fault-injection target");
  const result = spawnSync(
    "wsl.exe",
    [
      "--exec",
      "sh",
      "-lc",
      String.raw`if test -r "/proc/$1/cmdline"; then args=$(tr '\000' ' ' < "/proc/$1/cmdline"); case "$args" in *"--cwd $2 "*) kill "-$3" "$1" ;; *) exit 2 ;; esac; fi`,
      "sh",
      String(pid),
      wslLaunchDirectory,
      signal,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 },
  );
  if (result.status !== 0) throw new Error(`WSL test signal failed (${result.status}): ${result.stderr}`);
}
async function verifyPromptFeedback(cdp) {
  const result = {};
  await cdp.evaluate(
    "window.pix.invoke('agent.control', { action: 'setModel', provider: 'pix-gui-smoke', modelId: 'live' })",
  );
  await retry(async () => {
    if (!(await cdp.evaluate("window.__pixTest.state().current?.runtime.model?.provider === 'pix-gui-smoke'")))
      throw new Error("Isolated GUI model was not selected");
  });
  const sendStarted = Date.now();
  await cdp.evaluate(`(() => {
    const frames = window.__pixDraftHandoff = { active: true, samples: 0, overlap: 0 };
    const sample = () => {
      if (!frames.active) return;
      frames.samples++;
      const sent = [...document.querySelectorAll('.prompt-node strong')]
        .some(node => node.textContent.includes('Remote immediate feedback check'));
      const draft = [...document.querySelectorAll('.draft-node')].some(node =>
        node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden');
      if (sent && draft) frames.overlap++;
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    const editor = document.querySelector('.draft-node textarea');
    editor.value = 'Remote immediate feedback check';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    return new Promise(resolve => queueMicrotask(() => {
      document.querySelector('.draft-node [data-action=composer-submit]').click(); resolve();
    }));
  })()`);
  await retry(async () => {
    const visible = await cdp.evaluate(`Boolean(
      [...document.querySelectorAll('.prompt-node strong')].some(node => node.textContent.includes('Remote immediate feedback check'))
      && document.querySelector('.branch-panel')?.textContent.includes('Remote immediate feedback check'))`);
    if (!visible) throw new Error("Submitted prompt is missing from the node or chat");
  });
  result.sentPromptVisibleMs = Date.now() - sendStarted;
  await retry(async () => {
    if (
      !(await cdp.evaluate(`Boolean([...document.querySelectorAll('.prompt-node p')]
      .some(node => node.textContent.includes('REMOTE_LIVE_FIRST') && !node.textContent.includes('REMOTE_LIVE_DONE')))`))
    )
      throw new Error("Node did not display partial streamed output");
  });
  result.nodeStreamed = true;
  await retry(async () => {
    const settled =
      await cdp.evaluate(`window.__pixTest.state().current?.graph?.runs.every(run => run.status !== 'running')
      && [...document.querySelectorAll('.prompt-node p')].some(node => node.textContent.includes('REMOTE_LIVE_DONE'))`);
    if (!settled) throw new Error("Remote GUI fixture did not finish");
  });
  result.handoffFrames =
    await cdp.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    window.__pixDraftHandoff.active = false;
    resolve(window.__pixDraftHandoff);
  })))`);
  if (result.handoffFrames.overlap || !result.handoffFrames.samples)
    throw new Error("Draft and submitted node overlapped: " + JSON.stringify(result.handoffFrames));
  const parentId = await cdp.evaluate("window.__pixTest.state().current.projection.activeNodeId");
  await cdp.evaluate(`window.__pixTest.openChatColumn(${JSON.stringify(parentId)})`);
  await cdp.evaluate(`(() => {
    const panel = document.querySelector('[data-action="chat-column-close"]').closest('.branch-panel');
    panel.querySelector('.composer-collapsed')?.click();
    document.querySelector('[data-id="' + ${JSON.stringify(parentId)} + '"] .node-add').click();
  })()`);
  await retry(async () => {
    if (
      !(await cdp.evaluate(`Boolean(document.querySelector('.draft-node textarea')
      && document.querySelector('[data-action="chat-column-close"]')?.closest('.branch-panel').querySelector('textarea'))`))
    )
      throw new Error("Parallel-send editors did not open");
  });
  // Both UI submissions happen before IPC replies can run. Their optimistic
  // cards and pinned chat contents must coexist through that admission gap.
  result.parallelPending = await cdp.evaluate(`(() => {
    const panel = document.querySelector('[data-action="chat-column-close"]').closest('.branch-panel');
    const surfaces = [document.querySelector('.draft-node'), panel];
    const texts = ['Parallel graph question', 'Parallel pinned question'];
    surfaces.forEach((surface, index) => {
      const editor = surface.querySelector('textarea');
      editor.value = texts[index];
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return new Promise(resolve => queueMicrotask(() => {
      surfaces.forEach(surface => surface.querySelector('[data-action=composer-submit]').click());
      queueMicrotask(() => {
        const frames = window.__pixPinnedHandoff = { active: true, samples: 0, missing: 0 };
        const sample = () => {
          if (!frames.active) return;
          frames.samples++;
          const currentPanel = document.querySelector('[data-action="chat-column-close"]')?.closest('.branch-panel');
          if (!currentPanel?.querySelector('.branch-messages').textContent.includes('Parallel pinned question')) frames.missing++;
          requestAnimationFrame(sample);
        };
        sample();
        resolve({
          titles: [...document.querySelectorAll('.prompt-node strong')].map(node => node.textContent),
          chat: panel.querySelector('.branch-messages').textContent,
        });
      });
    }));
  })()`);
  for (const text of ["Parallel graph question", "Parallel pinned question"]) {
    if (!result.parallelPending.titles.includes(text) || !result.parallelPending.chat.includes(text))
      throw new Error("Parallel submission disappeared before admission: " + JSON.stringify(result.parallelPending));
  }
  await retry(async () => {
    const settled = await cdp.evaluate(`(() => {
      const current = window.__pixTest.state().current;
      return current.graph.runs.every(run => run.status !== 'running')
        && ['Parallel graph question', 'Parallel pinned question'].every(text =>
          current.projection.nodes.filter(node => node.title === text).length === 1);
    })()`);
    if (!settled) throw new Error("Parallel GUI sends did not settle into one node each");
  }, 60_000);
  result.pinnedHandoff =
    await cdp.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    window.__pixPinnedHandoff.active = false;
    resolve(window.__pixPinnedHandoff);
  })))`);
  if (!result.pinnedHandoff.samples || result.pinnedHandoff.missing)
    throw new Error("Pinned question disappeared during node handoff: " + JSON.stringify(result.pinnedHandoff));
  await cdp.evaluate(`document.querySelector('[data-action="chat-column-close"]')?.click()`);
  return result;
}
try {
  // Boot budgets are generous: on a cold machine the dev server has to transform
  // the whole renderer graph before the shell appears.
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
  await cdp.send("Page.enable");
  if (verifySsh) {
    // Only an isolated local fixture serves this model. No real provider is called.
    smokeModelServer = createServer(async (request, response) => {
      for await (const _chunk of request) {
        /* consume the model request */
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (text, finish = null) =>
        `data: ${JSON.stringify({
          id: "pix-gui",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: text },
              finish_reason: finish,
            },
          ],
        })}\n\n`;
      response.write(chunk("REMOTE_LIVE_FIRST"));
      setTimeout(() => response.end(chunk(" REMOTE_LIVE_DONE") + chunk("", "stop") + "data: [DONE]\n\n"), 1800);
    });
    await new Promise((resolve) => smokeModelServer.listen(0, "127.0.0.1", resolve));
  }
  await retry(async () => {
    const ready = await cdp.evaluate(
      "window.__pixTest?.state().loading === false && Boolean(document.querySelector('.shell'))",
    );
    if (!ready) throw new Error(`PiX renderer is not ready\n${stderr}`);
  }, 90_000);
  if (verifySsh) {
    const modelPort = smokeModelServer.address().port;
    await cdp.evaluate(`(async () => {
      const models = await window.pix.invoke('agent.control', { action: 'getCustomModels' });
      await window.pix.invoke('agent.control', {
        action: models.some(model => model.provider === 'pix-gui-smoke') ? 'updateCustomModel' : 'addCustomModel',
        provider: 'pix-gui-smoke', modelId: 'live', name: 'GUI fixture',
        baseUrl: 'http://127.0.0.1:${modelPort}/v1', api: 'openai-completions', apiKey: 'local-test-only',
        reasoning: false, imageInput: false, contextWindow: 64000, maxTokens: 128,
      });
    })()`);
  }
  await retry(async () => {
    const value = await cdp.evaluate(`({
      collapsed: window.__pixTest.state().layout.collapsed,
      chatWidth: document.querySelector('.chat')?.getBoundingClientRect().width,
      graphWidth: document.querySelector('.graph')?.getBoundingClientRect().width,
      sessionListsOpen: document.querySelectorAll('.project-sessions').length
    })`);
    // Boot never restores an expanded chat (even though the saved layout has it
    // open) and project session lists start collapsed.
    if (!value.collapsed.chat || (value.chatWidth ?? 0) >= 30 || value.sessionListsOpen)
      throw new Error(`Boot layout must start with chat and session lists collapsed: ${JSON.stringify(value)}`);
  });
  if (!allowEmpty)
    await retry(async () => {
      const value = await cdp.evaluate(`(() => {
      const flow = document.querySelector('.session-flow')?.getBoundingClientRect();
      const node = document.querySelector('.prompt-node.selected')?.getBoundingClientRect();
      return flow && node ? {
        x: Math.round((node.left + node.width / 2) - (flow.left + flow.width / 2)),
        y: Math.round((node.top + node.height / 2) - (flow.top + flow.height / 2))
      } : null;
    })()`);
      if (!value || Math.abs(value.x) > 12 || Math.abs(value.y) > 12)
        throw new Error(`Initial graph node ignored restored panels: ${JSON.stringify(value)}`);
    });
  const chrome = await cdp.evaluate(`(() => {
    const titlebar = document.querySelector('.app-titlebar')?.getBoundingClientRect();
    const content = document.querySelector('.app-content')?.getBoundingClientRect();
    return { count: document.querySelectorAll('.app-titlebar').length, height: titlebar?.height, contentTop: content?.top };
  })()`);
  if (chrome.count !== 1 || chrome.height !== 40 || chrome.contentTop !== 40)
    throw new Error(`Window titlebar is not a single 40px layer: ${JSON.stringify(chrome)}`);
  const activityIcons = await cdp.evaluate(`[...document.querySelectorAll('.activity-bar button')].map(button => {
    const box = button.getBoundingClientRect();
    const icon = button.querySelector('svg').getBoundingClientRect();
    return { width: icon.width, height: icon.height, target: Math.min(box.width, box.height),
      dx: icon.left + icon.width / 2 - box.left - box.width / 2,
      dy: icon.top + icon.height / 2 - box.top - box.height / 2 };
  })`);
  if (
    !activityIcons.length ||
    activityIcons.some(
      ({ width, height, target, dx, dy }) =>
        width < 22 || height < 22 || target < 40 || Math.abs(dx) > 1 || Math.abs(dy) > 1,
    )
  )
    throw new Error(`Activity icons are undersized or off center: ${JSON.stringify(activityIcons)}`);
  const workspacePicker = await cdp.evaluate(`(() => {
    const button = document.querySelector('[data-action=workspace-picker]');
    const rect = button?.getBoundingClientRect();
    return { count: document.querySelectorAll('[data-action=workspace-picker]').length, center: rect ? rect.left + rect.width / 2 : 0, viewportCenter: innerWidth / 2 };
  })()`);
  if (workspacePicker.count !== 1 || Math.abs(workspacePicker.center - workspacePicker.viewportCenter) > 2)
    throw new Error(`Workspace picker is not centered: ${JSON.stringify(workspacePicker)}`);
  await cdp.evaluate("document.querySelector('[data-action=workspace-picker]').click()");
  await retry(async () => {
    const actions = await cdp.evaluate(`({
      menu: Boolean(document.querySelector('[data-workspace-picker]')),
      local: document.querySelectorAll('[data-action=open-local-project]').length,
      remote: document.querySelectorAll('[data-action=connect-wsl]').length
    })`);
    if (!actions.menu || actions.local !== 1 || actions.remote !== 1)
      throw new Error(`Unified workspace actions are missing: ${JSON.stringify(actions)}`);
  });
  const remoteItem = await retry(() => cdp.hitPoint("[data-action=connect-wsl]"));
  const workspaceShot = await cdp.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(artifacts, "workspace-picker.png"), Buffer.from(workspaceShot.data, "base64"));
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...remoteItem });
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", { type, button: "left", clickCount: 1, ...remoteItem });
  }
  await retry(async () => {
    if (!(await cdp.evaluate("Boolean(document.querySelector('[data-wsl-dialog]'))")))
      throw new Error("WSL connection dialog did not open");
  });
  const remoteWizard = await cdp.evaluate(`(() => {
    const dialog = document.querySelector('[data-wsl-dialog]').getBoundingClientRect();
    return {
      width: Math.round(dialog.width),
      height: Math.round(dialog.height),
      steps: document.querySelectorAll('.remote-stepper li').length,
      methods: document.querySelectorAll('.remote-method').length
    };
  })()`);
  if (remoteWizard.width < 800 || remoteWizard.height < 500 || remoteWizard.steps !== 4 || remoteWizard.methods !== 2)
    throw new Error(`Remote wizard layout is incomplete: ${JSON.stringify(remoteWizard)}`);
  if (verifyWsl) {
    await cdp.evaluate(
      "document.querySelector('[data-action=remote-method-wsl]').click(); document.querySelector('[data-action=remote-next]').click()",
    );
    await retry(async () => {
      if (!(await cdp.evaluate("document.querySelectorAll('[data-wsl-distro] option').length > 0")))
        throw new Error("No WSL distribution appeared in the connection dialog");
    });
    await cdp.evaluate("document.querySelector('[data-action=wsl-submit]').click()");
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('[data-wsl-path]'))")))
        throw new Error("Remote directory browser did not open");
    }, 45_000);
    // The wizard starts the host at home, then changes its logical workspace.
    // Its process argv still contains that original directory.
    wslLaunchDirectory = await cdp.evaluate("window.__pixTest.state().remoteBrowseRoot");
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-wsl-path]');
      input.value = ${JSON.stringify(wslWorkspace)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-action=remote-open-folder]').click();
    })()`);
    await retry(async () => {
      if (
        !(await cdp.evaluate(
          "window.__pixTest.state().project?.remote?.kind === 'wsl' && Boolean(document.querySelector('.project-row.active .project-connection.connected'))",
        ))
      )
        throw new Error("PiX did not switch to the WSL project");
    }, 45_000);
    await cdp.evaluate(
      "window.pix.invoke('settings.update', { scope: 'project', patch: { defaultProjectTrust: 'always' } })",
    );
    const pidResult = await cdp.evaluate("window.pix.invoke('shell.run', { command: 'printf %s \"$PPID\"' })");
    wslStoppedPid = Number(pidResult.output.trim());
    signalWslTestHost(wslStoppedPid, "STOP");
    const faultStarted = Date.now();
    await retry(async () => {
      const value = await cdp.evaluate(`({
        banner: Boolean(document.querySelector('[data-action=remote-reconnect]')),
        connected: Boolean(document.querySelector('.project-row.active .project-connection.connected'))
      })`);
      if (!value.banner || value.connected) throw new Error(`WSL disconnect state is wrong: ${JSON.stringify(value)}`);
    }, 40_000);
    const faultMs = Date.now() - faultStarted;
    const disconnectedShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifacts, "remote-wsl-disconnected.png"), Buffer.from(disconnectedShot.data, "base64"));
    signalWslTestHost(wslStoppedPid, "CONT");
    wslStoppedPid = 0;
    await cdp.evaluate("document.querySelector('[data-action=remote-reconnect]').click()");
    await retry(async () => {
      const value = await cdp.evaluate(`({
        banner: Boolean(document.querySelector('[data-action=remote-reconnect]')),
        connected: Boolean(document.querySelector('.project-row.active .project-connection.connected')),
        loading: window.__pixTest.state().loading
      })`);
      if (value.banner || !value.connected || value.loading)
        throw new Error(`WSL GUI reconnect failed: ${JSON.stringify(value)}`);
    }, 45_000);
    const connectedShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifacts, "remote-wsl-reconnected.png"), Buffer.from(connectedShot.data, "base64"));
    writeFileSync(
      join(artifacts, "gui-wsl-remote.json"),
      JSON.stringify(
        {
          passed: true,
          faultMs,
          checks: ["wizard", "workspace", "disconnect-banner", "offline-indicator", "reconnect-button"],
        },
        null,
        2,
      ),
    );
    console.log(JSON.stringify({ wslGuiReconnect: true, faultMs }));
    await cdp.evaluate("document.querySelector('[data-action=workspace-picker]').click()");
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('[data-action=disconnect-wsl]'))")))
        throw new Error("Remote disconnect action is missing from the workspace picker");
    });
    await cdp.evaluate("document.querySelector('[data-action=disconnect-wsl]').click()");
    await retry(async () => {
      if (
        !(await cdp.evaluate(
          "!window.__pixTest.state().project?.remote && Boolean(document.querySelector('[data-action=workspace-picker]')) && Boolean(document.querySelector('.project-connection:not(.connected)'))",
        ))
      )
        throw new Error("PiX did not return to the local project");
    });
    // Switching workspaces intentionally does not auto-open a session. Select
    // the local fixture explicitly for the remaining non-remote GUI checks.
    if (!allowEmpty) await cdp.evaluate("window.__pixTest.openSession(window.__pixTest.state().sessions[0].path)");
  } else if (verifySsh) {
    await cdp.evaluate("document.querySelector('[data-action=remote-next]').click()");
    await retry(async () => {
      const found = await cdp.evaluate(
        `Boolean([...document.querySelectorAll('.remote-host-list button')].find(button => button.textContent.includes('stempdac.hpc4ai.unito.it')))`,
      );
      if (!found) throw new Error("stempdac was not detected from SSH config");
    });
    await cdp.evaluate(
      `[...document.querySelectorAll('.remote-host-list button')].find(button => button.textContent.includes('stempdac.hpc4ai.unito.it')).click()`,
    );
    const connectStarted = Date.now();
    await cdp.evaluate("document.querySelector('[data-action=wsl-submit]').click()");
    await retry(async () => {
      const value = await cdp.evaluate(`({
        path: window.__pixTest.state().remoteBrowseRoot,
        directoryStep: Boolean(document.querySelector('.remote-stepper li:nth-child(4).active'))
      })`);
      if (value.path !== "/home/shuang" || !value.directoryStep)
        throw new Error(`SSH connection step is not ready: ${JSON.stringify(value)}`);
    }, 300_000);
    await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 500))");
    remoteSshResult = await cdp.evaluate(`({
      remote: { kind: 'ssh', host: 'stempdac.hpc4ai.unito.it' },
      path: document.querySelector('[data-wsl-path]')?.value,
      folders: document.querySelectorAll('.remote-folder-list button').length,
      pageText: document.querySelector('.remote-dialog-page')?.textContent.trim().slice(0, 300)
    })`);
    remoteSshResult.connectMs = Date.now() - connectStarted;
    if (remoteSshResult.path !== "/home/shuang" || !remoteSshResult.folders)
      throw new Error(`SSH directory page is not ready: ${JSON.stringify(remoteSshResult)}`);
    const browseStarted = Date.now();
    await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-wsl-path]');
      input.value = ${JSON.stringify(sshWorkspace)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Go').click();
    })()`);
    await retry(async () => {
      const value = await cdp.evaluate(`({
        path: window.__pixTest.state().remoteBrowseRoot,
        error: document.querySelector('.wsl-dialog-error')?.textContent
      })`);
      if (value.path !== sshWorkspace || value.error)
        throw new Error(`SSH could not browse the test workspace: ${JSON.stringify(value)}`);
    });
    remoteSshResult.browseMs = Date.now() - browseStarted;
    Object.assign(
      remoteSshResult,
      await cdp.evaluate(`({
      path: document.querySelector('[data-wsl-path]')?.value,
      folders: document.querySelectorAll('.remote-folder-list button').length,
      pageText: document.querySelector('.remote-dialog-page')?.textContent.trim().slice(0, 300)
    })`),
    );
    const remoteShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifacts, "remote-ssh-directory.png"), Buffer.from(remoteShot.data, "base64"));
    const openStarted = Date.now();
    await cdp.evaluate("document.querySelector('[data-action=remote-open-folder]').click()");
    await retry(async () => {
      const value = await cdp.evaluate(`({
        dialog: Boolean(document.querySelector('[data-wsl-dialog]')),
        path: window.__pixTest.state().project?.path
      })`);
      if (value.dialog || value.path !== sshWorkspace)
        throw new Error("SSH wizard did not close after opening the folder");
    });
    remoteSshResult.openMs = Date.now() - openStarted;
    const workspaceTree = await cdp.evaluate(`(async () => {
      const root = await window.pix.invoke('workspace.tree', { path: '' });
      const directory = root.find(node => node.kind === 'directory');
      const children = directory
        ? await window.pix.invoke('workspace.tree', { path: directory.path })
        : [];
      return {
        rootCount: root.length,
        directory: directory?.path,
        childCount: children.length,
        scoped: !directory || children.every(node => node.path.startsWith(directory.path + '/'))
      };
    })()`);
    if (!workspaceTree.rootCount || !workspaceTree.directory || !workspaceTree.scoped)
      throw new Error(`SSH workspace tree is not scoped to the opened folder: ${JSON.stringify(workspaceTree)}`);
    remoteSshResult.workspaceTree = workspaceTree;
    const createStarted = Date.now();
    await cdp.evaluate(`(() => {
      window.addEventListener('unhandledrejection', event => { window.__pixStartError = String(event.reason); });
      const start = document.querySelector('.graph-empty > button');
      if (!start) throw new Error('Remote workspace did not show Start');
      start.click();
    })()`);
    await retry(async () => {
      const visible = await cdp.evaluate(`Boolean(document.querySelector('.session-flow')
        && document.querySelector('.draft-node'))`);
      if (!visible) throw new Error("Remote Start has not shown the new session yet");
    });
    remoteSshResult.sessionVisibleMs = Date.now() - createStarted;
    await cdp.evaluate(`(() => {
      const editor = document.querySelector('.draft-node textarea');
      if (!editor || editor.disabled) throw new Error('The preparing session is not editable');
      editor.value = 'Draft typed during remote initialization';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await retry(async () => {
      const state = await cdp.evaluate(`(() => {
        const state = window.__pixTest.state();
        return { path: state.current?.session.path, loading: state.loading,
          flow: Boolean(document.querySelector('.session-flow')),
          draft: Boolean(document.querySelector('.draft-node')),
          draftText: document.querySelector('.draft-node textarea')?.value,
          error: window.__pixStartError };
      })()`);
      if (!state.path || !state.flow || !state.draft || state.loading || state.error)
        throw new Error("Remote Start did not select the new session: " + JSON.stringify(state));
      remoteSshResult.newSession = state;
    }, 60_000);
    if (remoteSshResult.newSession.draftText !== "Draft typed during remote initialization")
      throw new Error("Remote initialization discarded the draft");
    Object.assign(remoteSshResult, await verifyPromptFeedback(cdp));
    await cdp.evaluate("document.querySelector('[data-action=workspace-picker]').click()");
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('[data-action=disconnect-wsl]'))")))
        throw new Error("SSH disconnect action is missing from the workspace picker");
    });
    await cdp.evaluate("document.querySelector('[data-action=disconnect-wsl]').click()");
    await retry(async () => {
      if (await cdp.evaluate("Boolean(window.__pixTest.state().project?.remote)"))
        throw new Error("PiX did not disconnect from SSH");
    });
    const local = await cdp.evaluate("window.pix.invoke('agent.control', { action: 'newSession' })");
    remoteSshResult.localFeedback = await verifyPromptFeedback(cdp);
    await cdp.evaluate(
      `window.pix.invoke('session.delete', { path: ${JSON.stringify(local.session.path)}, confirmed: true })`,
    );
  } else {
    await cdp.evaluate("document.querySelector('[data-action=remote-next]').click()");
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('.remote-config'))")))
        throw new Error("Remote configuration step did not open");
    });
    await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 260))");
    const remoteShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifacts, "remote-wizard.png"), Buffer.from(remoteShot.data, "base64"));
    await cdp.evaluate("document.querySelector('[data-action=wsl-close]').click()");
    await retry(async () => {
      if (await cdp.evaluate("Boolean(document.querySelector('[data-wsl-dialog]'))"))
        throw new Error("WSL connection dialog did not close");
    });
  }
  if (verifySsh) {
    writeFileSync(
      join(artifacts, "gui-ssh-smoke.json"),
      JSON.stringify({ ...remoteSshResult, passed: true }, null, 2) + "\n",
    );
    console.log(JSON.stringify(remoteSshResult, null, 2));
  } else {
    // A packaged Windows release once shipped a window that never showed: every
    // boot assertion still passed because the renderer was alive. A hidden
    // BrowserWindow reports document.visibilityState "hidden", so require the
    // page to become visible — the renderer-observable form of "window shown".
    await retry(async () => {
      if ((await cdp.evaluate("document.visibilityState")) !== "visible")
        throw new Error("Window did not become visible after boot");
    });
    await cdp.evaluate(
      "Promise.all(['navigator','chat'].filter(panel => window.__pixTest.state().layout.collapsed[panel]).map(panel => window.__pixTest.toggle(panel))).then(() => window.__pixTest.state().layout.collapsed.content ? undefined : window.__pixTest.toggle('content'))",
    );
    await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 300))");
    const sessionState = await cdp.evaluate(
      "({ project: window.__pixTest.state().project, sessions: window.__pixTest.state().sessions.length, current: Boolean(window.__pixTest.state().current), activeNode: window.__pixTest.state().current?.projection.activeNodeId })",
    );
    if (!sessionState.current && !allowEmpty)
      throw new Error(`Fixture session did not open: ${JSON.stringify(sessionState)}`);
    if (sessionState.current) {
      // The node footer must render the persisted context usage (the fixture
      // carries pix.node-footer entries), never the "—" placeholder.
      await retry(async () => {
        const usage = await cdp.evaluate(`(() => {
        const current = [...document.querySelectorAll('.prompt-node')].find((node) => node.classList.contains('current'));
        if (!current) return null;
        return {
          percent: current.querySelector('.node-context-usage b')?.textContent.trim(),
          window: current.querySelector('.node-context-usage em')?.textContent.trim(),
        };
      })()`);
        if (!usage || !/^\d+%$/.test(usage.percent) || usage.window === "—")
          throw new Error(`Current node context usage not rendered: ${JSON.stringify(usage)}`);
      });
    }
    const projectNavigator = await cdp.evaluate(`({
    projects: document.querySelectorAll('.project-group').length,
    active: document.querySelectorAll('.project-row.active').length,
    creates: document.querySelectorAll('[data-action=create-project-session]').length
  })`);
    if (
      !projectNavigator.projects ||
      projectNavigator.active !== 1 ||
      projectNavigator.creates !== projectNavigator.projects
    )
      throw new Error(`Project session navigator is incomplete: ${JSON.stringify(projectNavigator)}`);
    if (sessionState.current) {
      // Session lists boot collapsed; expand the active project for the menu steps.
      await cdp.evaluate("document.querySelector('.project-row.active .project-main').click()");
      await retry(async () => {
        if (!(await cdp.evaluate("Boolean(document.querySelector('.session-item.active'))")))
          throw new Error("Active project session list did not expand");
      });
      const sessionLayout = await cdp.evaluate(`(() => {
      const row = document.querySelector('.session-item.active');
      const title = row.querySelector('strong'), time = row.querySelector('small');
      const originalTitle = title.textContent, originalWidth = row.style.width;
      const checks = [];
      try {
        for (const width of [140, 350]) {
          row.style.width = width + 'px';
          for (const text of ['Short', '很长的 Session 标题 '.repeat(30)]) {
            title.textContent = text;
            const rowRect = row.getBoundingClientRect(), titleRect = title.getBoundingClientRect();
            const timeRect = time.getBoundingClientRect(), spanRect = time.parentElement.getBoundingClientRect();
            checks.push({ width, short: text === 'Short',
              singleLine: rowRect.height <= 34,
              rightAligned: Math.abs(timeRect.right - (spanRect.right - 8)) < 1,
              noOverlap: titleRect.right + 7 <= timeRect.left,
              timeVisible: time.scrollWidth <= time.clientWidth && timeRect.right <= rowRect.right,
              ellipsis: text === 'Short' || (title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis'),
            });
          }
        }
        return checks;
      } finally {
        title.textContent = originalTitle;
        row.style.width = originalWidth;
      }
    })()`);
      if (
        sessionLayout.some(
          (check) =>
            !check.singleLine || !check.rightAligned || !check.noOverlap || !check.timeVisible || !check.ellipsis,
        )
      )
        throw new Error(`Session row layout regression: ${JSON.stringify(sessionLayout)}`);
      await cdp.evaluate(
        "document.querySelector('.session-item.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 100, clientY: 250 }))",
      );
      await retry(async () => {
        if (!(await cdp.evaluate("Boolean(document.querySelector('[data-action=session-rename]'))")))
          throw new Error("Session menu did not open");
      });
      if (verifyHmr) writeFileSync(localeFile, localeSource);
      for (const [locale, expected] of [
        ["en", ["Copy path", "Copy session ID", "Show in file manager"]],
        ["zh-CN", ["复制路径", "复制会话 ID", "在资源管理器中显示"]],
      ]) {
        await cdp.evaluate(
          `document.querySelector('#app').__vue_app__.config.globalProperties.$i18n.locale = ${JSON.stringify(locale)}`,
        );
        await retry(async () => {
          const labels = await cdp.evaluate(
            `['session-copy-path','session-copy-id','session-reveal'].map(action => document.querySelector('[data-action="'+action+'"]')?.textContent.trim())`,
          );
          if (JSON.stringify(labels) !== JSON.stringify(expected))
            throw new Error(`Untranslated session menu: ${JSON.stringify(labels)}`);
        });
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(join(artifacts, `session-menu-${locale}.png`), Buffer.from(shot.data, "base64"));
      }
      await cdp.evaluate(`document.querySelector('#app').__vue_app__.config.globalProperties.$i18n.locale = 'en'`);
      if (verifyHmr) {
        writeFileSync(localeFile, localeSource.replace('copyPath: "Copy path"', 'copyPath: "Copy full path"'));
        await retry(async () => {
          if (
            (await cdp.evaluate(`document.querySelector('[data-action="session-copy-path"]')?.textContent.trim()`)) !==
            "Copy full path"
          )
            throw new Error("A second locale hot update did not reach the mounted menu");
        });
        // Every domain file must reach the live dictionary through its own
        // self-accept, so probe each one with a sentinel value.
        for (const domain of ["app", "graph", "remote", "settings", "workbench", "history"]) {
          const file = join(testHome, "src/renderer/i18n", `${domain}.ts`);
          const source = readFileSync(file, "utf8");
          const probe = source.match(/\r?\n  (\w+): \{\r?\n    (\w+): "(?:[^"\\]|\\.)*",/);
          if (!probe) throw new Error(`No probe message found in ${domain}.ts`);
          const [, group, key] = probe;
          const sentinel = `hmr-probe-${domain}`;
          writeFileSync(
            file,
            source.replace(probe[0], () => probe[0].replace(/"[^"]*",$/, `"${sentinel}",`)),
          );
          const path = [group, key].map((part) => `[${JSON.stringify(part)}]`).join("");
          await retry(async () => {
            const value = await cdp.evaluate(`window.__pixTest.messages('en')${path}`);
            if (value !== sentinel)
              throw new Error(
                `${domain}.ts hot update did not reach en.${group}.${key} (got ${JSON.stringify(value)})`,
              );
          });
          // Re-executing the index re-seeds the registry: the domain that was just
          // hot updated has to survive and the app has to keep rendering from the
          // same plugin instance.
          if (domain === "settings") {
            const indexPath = join(testHome, "src/renderer/i18n/index.ts");
            const indexSource = readFileSync(indexPath, "utf8");
            writeFileSync(indexPath, `${indexSource}// hmr probe\n`);
            await retry(async () => {
              const value = await cdp.evaluate(`window.__pixTest.messages('en')${path}`);
              if (value !== sentinel) throw new Error("Re-executing the i18n index dropped a hot updated domain");
            });
            writeFileSync(indexPath, indexSource);
            const appFile = join(testHome, "src/renderer/i18n/app.ts");
            const appSource = readFileSync(appFile, "utf8");
            writeFileSync(
              appFile,
              appSource.replace('copyPath: "Copy full path"', 'copyPath: "Copy path after index"'),
            );
            await retry(async () => {
              if (
                (await cdp.evaluate(
                  `document.querySelector('[data-action="session-copy-path"]')?.textContent.trim()`,
                )) !== "Copy path after index"
              )
                throw new Error("A hot update after re-executing the i18n index did not reach the rendered menu");
            });
            writeFileSync(appFile, appSource);
          }
          writeFileSync(file, source);
        }
      }
      await cdp.evaluate("document.querySelector('[data-action=session-rename]').click()");
      await retry(async () => {
        const value = await cdp.evaluate(`({
        dialog: Boolean(document.querySelector('[data-rename-dialog]')),
        focused: document.activeElement === document.querySelector('[data-session-name]')
      })`);
        if (!value.dialog || !value.focused)
          throw new Error(`Session rename dialog is not usable: ${JSON.stringify(value)}`);
      });
      await cdp.evaluate("document.querySelector('[data-action=rename-cancel]').click()");
      await retry(async () => {
        if (await cdp.evaluate("Boolean(document.querySelector('[data-rename-dialog]'))"))
          throw new Error("Session rename dialog did not close");
      });
      // Deleting must confirm through the in-app dialog, never the native OS prompt.
      await cdp.evaluate(
        "document.querySelector('.session-item.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 100, clientY: 250 }))",
      );
      await retry(async () => {
        if (!(await cdp.evaluate("Boolean(document.querySelector('[data-action=session-delete]'))")))
          throw new Error("Session menu did not reopen for deletion");
      });
      await cdp.evaluate("document.querySelector('[data-action=session-delete]').click()");
      await retry(async () => {
        const value = await cdp.evaluate(`({
        dialog: Boolean(document.querySelector('[data-delete-dialog]')),
        danger: Boolean(document.querySelector('[data-delete-dialog] [data-action=delete-confirm]')),
        body: document.querySelector('[data-delete-dialog] [data-slot=alert-dialog-description]')?.textContent ?? ''
      })`);
        if (!value.dialog || !value.danger || !value.body.trim())
          throw new Error(`Session delete confirmation is not the in-app dialog: ${JSON.stringify(value)}`);
        return value;
      });
      const deleteShot = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(artifacts, "gui-delete-dialog.png"), Buffer.from(deleteShot.data, "base64"));
      await cdp.evaluate("document.querySelector('[data-action=delete-cancel]').click()");
      await retry(async () => {
        if (await cdp.evaluate("Boolean(document.querySelector('[data-delete-dialog]'))"))
          throw new Error("Session delete dialog did not close");
      });
    }
    if ((await cdp.evaluate("document.querySelectorAll('[data-action=chat-panel]').length")) !== 1)
      throw new Error("Chat panel must have exactly one toggle");
    await cdp.evaluate("document.querySelector('[data-action=chat-panel]').click()");
    await retry(async () => {
      if (
        !(await cdp.evaluate(
          "window.__pixTest.state().layout.collapsed.chat && window.__pixTest.state().layout.collapsed.content",
        ))
      )
        throw new Error("Chat panel did not collapse");
    });
    const selectedTitle = sessionState.current
      ? await cdp.evaluate("document.querySelector('.prompt-node .turn-copy strong').textContent.trim()")
      : "";
    if (sessionState.current) {
      await cdp.evaluate("document.querySelector('.prompt-node').click()");
      if (!(await cdp.evaluate("window.__pixTest.state().layout.collapsed.chat")))
        throw new Error("Single-clicking a graph node unexpectedly opened chat");
      // A plain double-click reveals the node in the primary chat panel.
      await cdp.evaluate(
        "document.querySelector('.prompt-node').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))",
      );
    } else await cdp.evaluate("document.querySelector('[data-action=chat-panel]').click()");
    await retry(async () => {
      const value = await cdp.evaluate(`({
      expanded: !window.__pixTest.state().layout.collapsed.chat && document.querySelector('.chat').getBoundingClientRect().width >= 300,
      linkedContext: !window.__pixTest.state().current || document.querySelector('.branch-title small').textContent.trim() === ${JSON.stringify(selectedTitle)}
    })`);
      if (!value.expanded || !value.linkedContext)
        throw new Error(`Graph selection did not reveal matching chat context: ${JSON.stringify(value)}`);
    });
    // Pinned chat columns: Ctrl+click pins a node beside the primary column, a
    // node on an already-pinned branch retargets that column, and closing the
    // last pin restores the layout.
    if (sessionState.current) {
      const nodeIds = await cdp.evaluate("window.__pixTest.state().current.projection.nodes.map(node => node.id)");
      const domNodes = await cdp.evaluate("document.querySelectorAll('.prompt-node').length");
      if (nodeIds.length >= 3 && domNodes >= 2) {
        const focusBefore = await cdp.evaluate("window.__pixTest.state().focusedNode");
        const firstTitle = await cdp.evaluate(
          "document.querySelector('.prompt-node .turn-copy strong').textContent.trim()",
        );
        await cdp.evaluate(
          "document.querySelector('.prompt-node').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, ctrlKey: true }))",
        );
        await retry(async () => {
          if ((await cdp.evaluate("document.querySelectorAll('.chat-columns .chat').length")) !== 2)
            throw new Error("Ctrl+click did not pin a chat column beside the primary");
        });
        if ((await cdp.evaluate("window.__pixTest.state().focusedNode")) !== focusBefore)
          throw new Error("Pinning a chat column moved the graph selection");
        const pinnedHeader = await cdp.evaluate(
          "document.querySelector('.chat-columns .chat:nth-child(2) .branch-title small').textContent.trim()",
        );
        if (pinnedHeader !== firstTitle)
          throw new Error(`Pinned column shows the wrong node: ${pinnedHeader} !== ${firstTitle}`);
        // The widened slot must drag smoothly: the splitter's own layout has to
        // follow the store-driven width, or the first drag jumps back.
        {
          const storeWidth = await cdp.evaluate("__pixTest.state().layout.widths.chat");
          await retry(async () => {
            const width = await cdp.evaluate(
              "Math.round(document.querySelector('#chat-panel').getBoundingClientRect().width)",
            );
            if (Math.abs(width - storeWidth) > 5)
              throw new Error(`Pin width transition not settled: ${width} !== ${storeWidth}`);
          });
          // Zoom must leave room for the graph and preserve the pin's drag baseline.
          try {
            await cdp.send("Emulation.setDeviceMetricsOverride", {
              width: 540,
              height: 450,
              deviceScaleFactor: 1,
              mobile: false,
            });
            const press = async (selector) => {
              // The compact switcher appears while the chat panel is still resizing.
              // Wait for a stable hit target before sending a single click.
              let previous;
              const point = await retry(async () => {
                const current = await cdp.hitPoint(selector);
                if (!previous || Math.abs(current.x - previous.x) >= 1 || Math.abs(current.y - previous.y) >= 1) {
                  previous = current;
                  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...current });
                  throw new Error(`Waiting for ${selector} to settle`);
                }
                return current;
              });
              for (const type of ["mousePressed", "mouseReleased"])
                await cdp.send("Input.dispatchMouseEvent", { type, button: "left", clickCount: 1, ...point });
            };
            await retry(async () => {
              if (
                !(await cdp.evaluate(`(() => {
                const graph = document.querySelector("#graph-panel").getBoundingClientRect();
                const controls = document.querySelector(".graph-controls").getBoundingClientRect();
                return graph.width>100 && controls.left>=graph.left && controls.right<=graph.right &&
                  document.querySelectorAll("[data-chat-switcher] button").length===2;
              })()`))
              )
                throw new Error("Pinned chats crowded out the graph controls");
            });
            await press("[data-chat-switcher] button:last-child");
            await retry(() => cdp.hitPoint("[data-action=chat-column-close]"));
            await press("[data-chat-switcher] button:first-child");
            await press(".chat-columns .chat:first-child .composer-collapsed");
            await press(".chat-columns .chat:first-child .composer-worktree-trigger");
            await retry(async () => {
              if (!(await cdp.evaluate("!!document.querySelector('.composer-worktree-popover')")))
                throw new Error("Branch settings click did not open its popover");
            });
            for (const type of ["keyDown", "keyUp"])
              await cdp.send("Input.dispatchKeyEvent", {
                type,
                key: "Escape",
                code: "Escape",
                windowsVirtualKeyCode: 27,
              });
            await press(".chat-columns .chat:first-child .composer-head button");

            // The outer splitter must leave space for both nested panes. Measure
            // the editable text area with the result count present, not just its border.
            const toolPreference = await cdp.evaluate("__pixTest.state().layout.widths.content");
            const search = ".graph-controls button[aria-expanded]";
            await press(search);
            await retry(() => cdp.hitPoint("[data-action=graph-search-input]"));
            await cdp.send("Input.insertText", { text: "panel" });
            await press("[data-action=tool-panel]");
            await retry(async () => {
              const usable = await cdp.evaluate(`(() => {
                const input = document.querySelector('[data-action=graph-search-input]');
                const style = getComputedStyle(input);
                const textWidth = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
                const graph = document.querySelector("#graph-panel").getBoundingClientRect();
                const controls = document.querySelector(".graph-controls").getBoundingClientRect();
                return document.querySelector("#content-panel").clientWidth >= 190 &&
                  document.querySelector("#chat-panel").clientWidth >= 150 && graph.width >= 110 &&
                  controls.top >= graph.top && textWidth >= 65 && input.value === "panel" &&
                  document.querySelector(".graph-search-count").textContent.trim().length > 0;
              })()`);
              if (!usable) throw new Error("Tools hid the canvas, chat or graph search text");
            });
            await press(search);
            await press("[data-action=tool-panel]");
            await retry(async () => {
              if (await cdp.evaluate("document.querySelector('#content-panel').clientWidth"))
                throw new Error("Tools did not close after narrow graph search");
            });
            if ((await cdp.evaluate("__pixTest.state().layout.widths.content")) !== toolPreference)
              throw new Error("Zoom overwrote the preferred tool width");
          } finally {
            await cdp.send("Emulation.clearDeviceMetricsOverride");
          }
          await retry(async () => {
            const restored = await cdp.evaluate(`!document.querySelector('[data-chat-switcher]') &&
              Math.abs(document.querySelector('#chat-panel').getBoundingClientRect().width - ${storeWidth}) < 2 &&
              __pixTest.state().layout.widths.chat === ${storeWidth}`);
            if (!restored) throw new Error("Window resize changed the pinned chat width");
          });
          const handlePoint = () =>
            cdp.evaluate(`(() => {
          const handle = [...document.querySelectorAll('.resize-handle')].find(h =>
            !h.classList.contains('navigator-resize') && !h.classList.contains('hidden')
            && h.nextElementSibling?.id === 'chat-panel');
          const r = handle.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`);
          const dragBy = async (dx) => {
            const handle = await handlePoint(); // the handle itself moves with each drag
            await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...handle });
            await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", ...handle });
            await cdp.send("Input.dispatchMouseEvent", {
              type: "mouseMoved",
              button: "left",
              x: handle.x + dx,
              y: handle.y,
            });
            await cdp.send("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              button: "left",
              x: handle.x + dx,
              y: handle.y,
            });
          };
          await dragBy(-40);
          await retry(async () => {
            const width = await cdp.evaluate(
              "Math.round(document.querySelector('#chat-panel').getBoundingClientRect().width)",
            );
            // The handle sits on the chat panel's left edge: dragging left widens it.
            if (Math.abs(width - (storeWidth + 40)) > 30)
              throw new Error(`Splitter jumped on the first drag after pinning: ${storeWidth} -> ${width}`);
          });
          await dragBy(40);
          await retry(async () => {
            const width = await cdp.evaluate(
              "Math.round(document.querySelector('#chat-panel').getBoundingClientRect().width)",
            );
            if (Math.abs(width - storeWidth) > 30)
              throw new Error(`Splitter did not drag back: ${width} !== ${storeWidth}`);
          });
        }
        // Ctrl+clicking a node on the pinned column's branch retargets that
        // column — one panel per branch. The fixture session is a tree, not a
        // linear branch, so pick the pinned node's closest same-path rendered
        // node with the same walk the workbench uses instead of trusting DOM
        // order, where another branch's node may come last.
        const pinnedId = await cdp.evaluate("window.__pixTest.state().chatColumns[0]");
        const otherId = await cdp.evaluate(`(() => {
        const nodes = window.__pixTest.state().current.projection.nodes;
        const parents = new Map(nodes.map(node => [node.id, node.parentId]));
        const onPath = (from, onto) => { for (let cur = from; cur; cur = parents.get(cur) ?? null) if (cur === onto) return true; return false; };
        const rendered = [...document.querySelectorAll('.prompt-node')].map(node => node.closest('[data-id]')?.dataset.id);
        return rendered.find(id => id && id !== ${JSON.stringify(pinnedId)}
          && (onPath(id, ${JSON.stringify(pinnedId)}) || onPath(${JSON.stringify(pinnedId)}, id))) ?? null;
      })()`);
        if (!otherId) throw new Error("Fixture has no same-branch prompt node to retarget the pinned column with");
        const otherTitle = await cdp.evaluate(
          `document.querySelector('[data-id="${otherId}"] .prompt-node .turn-copy strong').textContent.trim()`,
        );
        await cdp.evaluate(
          `document.querySelector('[data-id="${otherId}"] .prompt-node').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, ctrlKey: true }))`,
        );
        await retry(async () => {
          const value = await cdp.evaluate(`({
          columns: window.__pixTest.state().chatColumns,
          domColumns: document.querySelectorAll('.chat-columns .chat').length,
          header: document.querySelector('.chat-columns .chat:nth-child(2) .branch-title small').textContent.trim(),
        })`);
          if (value.columns.length !== 1 || value.domColumns !== 2 || value.header !== otherTitle)
            throw new Error(`Pinning a same-branch node did not retarget the column: ${JSON.stringify(value)}`);
        });
        await cdp.evaluate(
          "[...document.querySelectorAll('[data-action=chat-column-close]')].forEach(button => button.click())",
        );
        await retry(async () => {
          const value = await cdp.evaluate(`({
          columns: window.__pixTest.state().chatColumns.length,
          width: window.__pixTest.state().layout.widths.chat,
          pin: window.__pixTest.state().layout.chatPinWidth ?? null,
        })`);
          // Closing the last pin restores the startup width (356 in the fixture)
          // and forgets the memo, so a later boot cannot restore it again. The
          // drags above may leave a pixel of rounding slack.
          if (value.columns !== 0 || Math.abs(value.width - 356) > 2 || value.pin !== null)
            throw new Error(`Pinned columns did not close and restore the chat width: ${JSON.stringify(value)}`);
        });
      }
    }
    // Selection keeps the viewport still when the node is already visible. Center
    // explicitly before checking geometry; readable typography changes card height.
    if (sessionState.current) await cdp.evaluate("document.querySelector('.graph-controls button:last-child').click()");
    await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 350))");
    const graphNode = sessionState.current
      ? await retry(async () => {
          const value = await cdp.evaluate(`(() => {
          const flow = document.querySelector('.session-flow').getBoundingClientRect();
          const selected = document.querySelector('.prompt-node.selected');
          const node = selected?.getBoundingClientRect();
          const footer = selected?.querySelector('.node-footer')?.getBoundingClientRect();
          // Vue Flow scales nodes inside the transformationpane, so measured
          // rects shrink with the viewport zoom. Normalize by the node's
          // computed (pre-transform) width to assert designed CSS sizes.
          const scale = node && selected ? node.width / parseFloat(getComputedStyle(selected).width) : 1;
          return node ? {
            selected: true,
            embeddedComposer: Boolean(selected.querySelector('textarea')),
            addAction: Boolean(selected.querySelector('.node-add')),
            centered: Math.abs((node.left + node.width / 2) - (flow.left + flow.width / 2)) < 90,
            centerDelta: Math.round((node.left + node.width / 2) - (flow.left + flow.width / 2)),
            geometry: { flowLeft: Math.round(flow.left), flowWidth: Math.round(flow.width), nodeLeft: Math.round(node.left), nodeWidth: Math.round(node.width), scale: Math.round(scale * 1000) / 1000 },
            footer: {
              height: Math.round((footer?.height ?? 0) / scale),
              context: Boolean(selected.querySelector('.node-context-usage')),
              controls: Number(Boolean(selected.querySelector('button[aria-label="Node model"]'))) + selected.querySelectorAll('.node-footer select').length
            },
            focusedNode: window.__pixTest.state().focusedNode,
            noOverlap: [...document.querySelectorAll('.prompt-node:not(.selected)')].every(item => {
              const other = item.getBoundingClientRect();
              return node.right <= other.left || node.left >= other.right || node.bottom <= other.top || node.top >= other.bottom;
            })
          } : null;
        })()`);
          if (
            !value?.selected ||
            value.embeddedComposer ||
            !value.addAction ||
            !value.centered ||
            !value.noOverlap ||
            value.footer.height < 29 ||
            value.footer.height > 33 ||
            !value.footer.context ||
            value.footer.controls !== 0
          )
            throw new Error(`Selected graph node is not stable and centered: ${JSON.stringify(value)}`);
          return value;
        })
      : { selected: true, embeddedComposer: false, addAction: true, centered: true, noOverlap: true };
    if (sessionState.current) {
      // Keep the real pointer off the graph while dispatching synthetic hover
      // events; the preceding resize can leave it over a node or its preview.
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
      await cdp.evaluate("document.querySelector('.prompt-node.selected').dispatchEvent(new MouseEvent('mouseenter'))");
      graphNode.hoverMarkdown = await retry(async () => {
        const value = await cdp.evaluate(`(() => {
        const card = document.querySelector('.node-hover-card');
        const rect = card?.getBoundingClientRect();
        const node = document.querySelector('.prompt-node.selected')?.getBoundingClientRect();
        // The card clears the branch pill and its mainline arrow on the right.
        const controls = document.querySelector('.prompt-node.selected .node-branch-controls')?.getBoundingClientRect();
        const arrow = document.querySelector('.prompt-node.selected [data-direction="right"]')?.getBoundingClientRect();
        const reachRight = Math.max(node?.right ?? 0, controls?.right ?? 0, arrow?.right ?? 0);
        const overlapsX = Boolean(rect && node && rect.right >= node.left && rect.left <= reachRight);
        const overlapsY = Boolean(rect && node && rect.bottom >= node.top && rect.top <= node.bottom);
        const gapX = rect && node ? Math.max(0, node.left - rect.right, rect.left - reachRight) : Infinity;
        const gapY = rect && node ? Math.max(0, node.top - rect.bottom, rect.top - node.bottom) : Infinity;
        return {
          card: Boolean(card),
          markdownSections: card?.querySelectorAll('.markstream-vue').length ?? 0,
          renderedText: card?.textContent.trim().length ?? 0,
          withinViewport: Boolean(rect && rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight),
          nearNode: (gapX <= 28 && overlapsY) || (gapY <= 16 && overlapsX)
        };
      })()`);
        if (
          !value.card ||
          value.markdownSections !== 2 ||
          !value.renderedText ||
          !value.withinViewport ||
          !value.nearNode
        )
          throw new Error(`Graph hover preview did not render Markdown: ${JSON.stringify(value)}`);
        return value;
      });
      const hoverShot = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(artifacts, "gui-node-hover.png"), Buffer.from(hoverShot.data, "base64"));
      await cdp.evaluate(
        "document.querySelector('.prompt-node.selected')?.dispatchEvent(new MouseEvent('mouseleave')); document.querySelector('.node-hover-card')?.dispatchEvent(new MouseEvent('mouseenter'))",
      );
      await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 160))");
      if (!(await cdp.evaluate("Boolean(document.querySelector('.node-hover-card'))")))
        throw new Error("Graph hover preview closed while the pointer moved into it");
      await cdp.evaluate("document.querySelector('.node-hover-card').dispatchEvent(new MouseEvent('mouseleave'))");
      await retry(async () => {
        if (await cdp.evaluate("Boolean(document.querySelector('.node-hover-card'))"))
          throw new Error("Graph hover preview did not close");
      });
      await cdp.evaluate(`(() => {
      const node = document.querySelector('.prompt-node.selected');
      node.dispatchEvent(new MouseEvent('mouseenter'));
      node.querySelector('.node-branch-controls').dispatchEvent(new MouseEvent('mouseenter'));
    })()`);
      await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 350))");
      if (await cdp.evaluate("Boolean(document.querySelector('.node-hover-card'))"))
        throw new Error("Graph node preview must not open when the pointer lands on the branch pill");
      await cdp.evaluate("document.querySelector('.prompt-node.selected').dispatchEvent(new MouseEvent('mouseenter'))");
      await retry(async () => {
        if (!(await cdp.evaluate("Boolean(document.querySelector('.node-hover-card'))")))
          throw new Error("Graph node preview did not open on node hover");
      });
      await cdp.evaluate(`(() => {
      const node = document.querySelector('.prompt-node.selected');
      node.querySelector('.node-branch-controls').dispatchEvent(new MouseEvent('mouseenter', { relatedTarget: node }));
    })()`);
      await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 600))");
      if (!(await cdp.evaluate("Boolean(document.querySelector('.node-hover-card'))")))
        throw new Error("Graph node preview must stay open when the pointer moves from the node onto the branch pill");
      await cdp.evaluate(`(() => {
      const node = document.querySelector('.prompt-node.selected');
      const card = document.querySelector('.node-hover-card');
      card.dispatchEvent(new MouseEvent('mouseleave'));
      node.dispatchEvent(new MouseEvent('mouseenter'));
      node.querySelector('.node-branch-controls').dispatchEvent(new MouseEvent('mouseenter', { relatedTarget: card }));
    })()`);
      await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 600))");
      if (await cdp.evaluate("Boolean(document.querySelector('.node-hover-card'))"))
        throw new Error("Graph node preview must close after the pointer moves from the card onto the branch pill");
      // With the card open, the + button's right edge and the expanded mainline
      // arrow's right end must stay hit-testable: the card sits beyond them.
      await cdp.evaluate(
        "document.querySelector('.prompt-node.selected').dispatchEvent(new MouseEvent('mouseenter', { buttons: 0 }))",
      );
      await retry(async () => {
        if (!(await cdp.evaluate("Boolean(document.querySelector('.node-hover-card'))")))
          throw new Error("Graph node preview did not open for the branch target check");
      });
      // Point at the pill's middle third so the mainline arrow (when this node
      // has one) is expanded, then let Vue flush the class before hit testing.
      await cdp.evaluate(`(() => {
        const node = document.querySelector('.prompt-node.selected');
        const controls = node.querySelector('.node-branch-controls');
        const box = controls.getBoundingClientRect();
        controls.dispatchEvent(new MouseEvent('mousemove', { clientY: box.top + box.height / 2, bubbles: true }));
      })()`);
      await cdp.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      graphNode.hoverTargets = await retry(async () => {
        const value = await cdp.evaluate(`(() => {
        const node = document.querySelector('.prompt-node.selected');
        const controls = node.querySelector('.node-branch-controls');
        const card = document.querySelector('.node-hover-card');
        const cardRect = card?.getBoundingClientRect();
        const hitEdges = (el) => {
          const r = el.getBoundingClientRect();
          const y = r.top + r.height / 2;
          return { right: el.contains(document.elementFromPoint(r.right - 1, y)), left: el.contains(document.elementFromPoint(r.left + 1, y)) };
        };
        const add = node.querySelector('.node-add');
        const arrow = node.querySelector('.node-branch-arrow[data-direction="right"]');
        return {
          expanded: controls.classList.contains('direction-right'),
          withinViewport: Boolean(cardRect && cardRect.left >= 0 && cardRect.right <= innerWidth),
          add: hitEdges(add),
          arrow: arrow ? hitEdges(arrow) : null,
        };
      })()`);
        if (
          !value.withinViewport ||
          !value.add.right ||
          !value.add.left ||
          (value.arrow && (!value.expanded || !value.arrow.right || !value.arrow.left))
        )
          throw new Error(`Branch targets hidden under the hover card: ${JSON.stringify(value)}`);
        return value;
      });
      await cdp.evaluate("document.querySelector('.node-hover-card').dispatchEvent(new MouseEvent('mouseleave'))");
      await retry(async () => {
        if (await cdp.evaluate("Boolean(document.querySelector('.node-hover-card'))"))
          throw new Error("Graph hover preview did not close after the branch target check");
      });
      await cdp.evaluate("document.querySelector('.prompt-node.selected .node-add').click()");
      await retry(async () => {
        const value = await cdp.evaluate(`({
        draft: Boolean(document.querySelector('.draft-node textarea')),
        settings: Boolean(document.querySelector('.draft-node button[data-composer-menu-trigger="model"] .model-level')),
        connected: Boolean(document.querySelector('.vue-flow__edge.draft-edge')),
        parentStable: !document.querySelector('.prompt-node textarea'),
        focused: document.activeElement === document.querySelector('.draft-node textarea'),
        fullyVisible: (() => {
          const flow = document.querySelector('.session-flow').getBoundingClientRect();
          const draft = document.querySelector('.draft-node').getBoundingClientRect();
          return draft.left >= flow.left && draft.right <= flow.right && draft.top >= flow.top && draft.bottom <= flow.bottom;
        })(),
        readableAndCentered: (() => {
          const flow = document.querySelector('.session-flow').getBoundingClientRect();
          const draft = document.querySelector('.draft-node').getBoundingClientRect();
          // The auto-sizing draft opens within its reserved layout slot
          // (GraphPanel's DRAFT_SIZE.height of 320), growing past it only
          // as an overlay while typing.
          return draft.width >= 250 && draft.height <= 320 && Math.abs((draft.left + draft.width / 2) - (flow.left + flow.width / 2)) < 50;
        })()
      })`);
        if (
          !value.draft ||
          !value.settings ||
          !value.connected ||
          !value.parentStable ||
          !value.focused ||
          !value.fullyVisible ||
          !value.readableAndCentered
        )
          throw new Error(`Graph draft node is not connected: ${JSON.stringify(value)}`);
        return value;
      });
      await retry(async () => {
        const value = await cdp.evaluate(`(() => {
        const current = window.__pixTest.state().current;
        const expected = new Map(current.projection.nodes.map((node) => [node.id, node.footer?.thinkingLevel ?? "off"]));
        // Vue Flow only mounts visible nodes; larger readable cards need not all
        // fit onscreen while a draft is open. Compare each rendered node by ID.
        const shown = [...document.querySelectorAll('.vue-flow__node-prompt')]
          .map((element) => ({ id: element.dataset.id, level: element.querySelector('.node-thinking-value')?.textContent.trim() }));
        const selected = current.projection.nodes.find((node) => node.id === window.__pixTest.state().focusedNode)
          ?? current.projection.nodes.find((node) => node.id === current.projection.activeNodeId);
        // Chat panels also mount composers with this label; inspect the graph draft.
        const draft = document.querySelector('.draft-node button[data-composer-menu-trigger="model"] .model-level')?.textContent ?? "";
        return {
          count: shown.length > 0 && shown.every(node => node.level !== undefined),
          mirrorsProjection: shown.every(node => expected.has(node.id) && node.level === expected.get(node.id)),
          draftInherits: !selected || draft.includes(selected.footer?.thinkingLevel ?? "off"),
        };
      })()`);
        if (!value.count || !value.mirrorsProjection || !value.draftInherits)
          throw new Error(`Graph thinking-level display does not follow the projection: ${JSON.stringify(value)}`);
        return value;
      });
      await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 350))");
      await cdp.evaluate(`(() => {
      const editor = document.querySelector('.draft-node textarea');
      editor.value = 'Keep this draft while moving it';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
      const draftTransform = () => cdp.evaluate("document.querySelector('.vue-flow__node-draft').style.transform");
      const dragDraftFrom = async (selector) => {
        const point = await cdp.evaluate(`(() => {
        const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: rect.x + rect.width / 3, y: rect.y + (${JSON.stringify(selector)}.endsWith('textarea') ? 24 : rect.height / 2) };
      })()`);
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          button: "left",
          buttons: 1,
          clickCount: 1,
          ...point,
        });
        for (const delta of [4, 12, 24])
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            buttons: 1,
            x: point.x + delta,
            y: point.y + delta,
          });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          button: "left",
          buttons: 0,
          clickCount: 1,
          x: point.x + 24,
          y: point.y + 24,
        });
      };
      const beforeDrag = await draftTransform();
      await dragDraftFrom(".draft-drag-handle");
      await retry(async () => {
        if ((await draftTransform()) === beforeDrag) throw new Error("Dragging the draft header did not move the card");
      });
      const afterDrag = await draftTransform();
      await dragDraftFrom(".draft-node textarea");
      if ((await draftTransform()) !== afterDrag) throw new Error("Selecting draft text moved the card");
      const draftText = await cdp.evaluate("document.querySelector('.draft-node textarea').value");
      if (draftText !== "Keep this draft while moving it") throw new Error("Dragging discarded the draft text");
      const graphShot = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(artifacts, "gui-graph-draft.png"), Buffer.from(graphShot.data, "base64"));
      await cdp.evaluate(`(() => {
      const editor = document.querySelector('.draft-node textarea');
      editor.value = '';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    }
    const closedGraphWidth = await cdp.evaluate("document.querySelector('.graph').getBoundingClientRect().width");
    const closedNavigatorWidth = await cdp.evaluate(
      "document.querySelector('.navigator').getBoundingClientRect().width",
    );
    const closedChatWidth = await cdp.evaluate("document.querySelector('.chat').getBoundingClientRect().width");
    if (closedNavigatorWidth > 260 || closedChatWidth > 370)
      throw new Error(
        `Side panels expanded past their startup widths: ${JSON.stringify({ closedNavigatorWidth, closedChatWidth })}`,
      );
    const initialToolPanel = await cdp.evaluate(`({
    closed: window.__pixTest.state().layout.collapsed.content,
    tabs: window.__pixTest.state().contentTabs.length,
    addHidden: !document.querySelector('[data-action=add-tool-tab]')
  })`);
    if (!initialToolPanel.closed || initialToolPanel.tabs || !initialToolPanel.addHidden)
      throw new Error(`Empty tool panel was visible at startup: ${JSON.stringify(initialToolPanel)}`);
    await cdp.evaluate("document.querySelector('[data-action=tool-panel]').click()");
    const panelReady = await retry(async () => {
      const value = await cdp.evaluate(`({
      title: document.title,
      sessions: window.__pixTest.state().sessions.length,
      toolHome: Boolean(document.querySelector('.tool-home')),
      toolIntroRemoved: !document.querySelector('.tool-home-title'),
      toolHeaderRemoved: !document.querySelector('.tool-panel > .panel-header'),
      contentOpen: !window.__pixTest.state().layout.collapsed.content,
      graphWidth: document.querySelector('.graph').getBoundingClientRect().width,
      smooth: getComputedStyle(document.querySelector('#content-panel')).transitionDuration !== '0s',
      slideMotion: getComputedStyle(document.querySelector('.tool-panel')).transitionProperty.includes('transform'),
      selectionDoesNotCheckout: !window.__pixTest.state().current || window.__pixTest.state().current.projection.activeNodeId === ${JSON.stringify(sessionState.activeNode)}
    })`);
      if (
        !value.toolHome ||
        !value.toolIntroRemoved ||
        !value.toolHeaderRemoved ||
        !value.contentOpen ||
        !value.smooth ||
        !value.slideMotion ||
        (!allowEmpty && !value.sessions) ||
        !value.selectionDoesNotCheckout
      )
        throw new Error("Tool panel home is not ready");
      return value;
    });
    await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 350))");
    let screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifacts, "gui-tool-home.png"), Buffer.from(screenshot.data, "base64"));
    await cdp.evaluate("document.querySelector('[data-tool-section=files]').click()");
    await retry(async () => {
      if (
        !(await cdp.evaluate(
          "window.__pixTest.state().contentSection === 'files' && !window.__pixTest.state().layout.collapsed.content && Boolean(document.querySelector('.file-workspace .file-empty')) && Boolean(document.querySelector('.file-explorer')) && !document.querySelector('.workspace-tabs') && !document.querySelector('.tool-home')",
        ))
      )
        throw new Error("Tool selection did not open Files");
    });
    await cdp.evaluate("document.querySelector('[data-file-path=\"README.md\"]')?.click()");
    await retry(async () => {
      if (
        !(await cdp.evaluate(
          "Boolean(document.querySelector('[data-markdown-preview]')) && Boolean(document.querySelector('[data-file-tab=\"README.md\"]')) && document.querySelector('[data-file-path=\"README.md\"]')?.classList.contains('active')",
        ))
      )
        throw new Error("File did not open in the workspace");
    });
    const fileLayout = await cdp.evaluate(`(() => {
      const tree = document.querySelector('.file-explorer').getBoundingClientRect();
      const main = document.querySelector('.file-main').getBoundingClientRect();
      return { treeRight: tree.right, mainLeft: main.left, mainWidth: main.width };
    })()`);
    if (fileLayout.treeRight > fileLayout.mainLeft + 1)
      throw new Error(`File tree was not left of the preview: ${JSON.stringify(fileLayout)}`);
    const fileMainWidth = fileLayout.mainWidth;
    await cdp.evaluate("document.querySelector('[data-action=toggle-file-tree]').click()");
    await retry(async () => {
      const value = await cdp.evaluate(
        "({ hidden: !document.querySelector('.file-explorer'), width: document.querySelector('.file-main').getBoundingClientRect().width })",
      );
      if (!value.hidden || value.width <= fileMainWidth + 100)
        throw new Error(`File tree did not collapse: ${JSON.stringify(value)}`);
    });
    await cdp.evaluate("document.querySelector('[data-action=toggle-file-tree]').click()");
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('.file-explorer'))")))
        throw new Error("File tree did not reopen");
    });
    // Right-clicking a tree row offers copy-path; the copy lands with a toast.
    {
      const row = await cdp.evaluate(`(() => {
      const r = document.querySelector('[data-file-path="README.md"]').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: row.x,
        y: row.y,
        button: "right",
        clickCount: 1,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: row.x,
        y: row.y,
        button: "right",
        clickCount: 1,
      });
      await retry(async () => {
        if (
          !(await cdp.evaluate(
            "Boolean(document.querySelector('[data-action=tree-copy-path]')) && Boolean(document.querySelector('[data-action=tree-open-with]'))",
          ))
        )
          throw new Error("Tree context menu did not open");
      });
      await cdp.evaluate("document.querySelector('[data-action=tree-copy-path]').click()");
      await retry(async () => {
        if (!(await cdp.evaluate("document.querySelector('.toast')?.textContent?.includes('Copied')")))
          throw new Error("Copy path did not confirm with a toast");
      });
    }
    if (allowEmpty) {
      await cdp.evaluate(
        "document.querySelector('[data-directory-path=\"resources\"] > button[aria-expanded]')?.click()",
      );
      await retry(async () => {
        if (!(await cdp.evaluate("Boolean(document.querySelector('[data-file-path=\"resources/icon.png\"]'))")))
          throw new Error("Workspace directory did not load its contents");
      });
    }
    const previewPath = allowEmpty ? "resources/icon.png" : "image-preview.svg";
    await cdp.evaluate(`document.querySelector('[data-file-path=${JSON.stringify(previewPath)}]')?.click()`);
    await retry(async () => {
      if (!(await cdp.evaluate("document.querySelector('.image-preview img')?.naturalWidth > 0")))
        throw new Error("Image preview did not render");
    });
    const hasPdfStep = await cdp.evaluate("Boolean(document.querySelector('[data-file-path=\"sample.pdf\"]'))");
    if (hasPdfStep) {
      await cdp.evaluate("document.querySelector('[data-file-path=\"sample.pdf\"]')?.click()");
      await retry(async () => {
        if (!(await cdp.evaluate("document.querySelector('.pdf-canvas-stack canvas')?.width > 0")))
          throw new Error("PDF preview did not render");
      });
    }
    // The tree handle collapses the tree when dragged past its minimum and can
    // drag it back out — the panel stays mounted while collapsed (the historic
    // bug hid the handle, stranding the tree at 0 with no way back).
    {
      const treeWidth = () =>
        cdp.evaluate(
          "(() => { const el = document.querySelector('.file-explorer'); return el ? Math.round(el.getBoundingClientRect().width) : -1; })()",
        );
      const dragBy = async (dx) => {
        const handle = await cdp.evaluate(`(() => {
        const r = document.querySelector('.file-resize-handle').getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: handle.x,
          y: handle.y,
          button: "left",
          buttons: 0,
        });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: handle.x,
          y: handle.y,
          button: "left",
          buttons: 1,
          clickCount: 1,
        });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: handle.x + dx, y: handle.y, buttons: 1 });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: handle.x + dx,
          y: handle.y,
          button: "left",
          buttons: 0,
          clickCount: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 250));
        return treeWidth();
      };
      const start = await treeWidth();
      // Dragging past min-size snaps the collapsible tree shut; dragging back
      // out reopens it, and the handle never disappears.
      const collapsed = await dragBy(-220);
      if (collapsed > 0)
        throw new Error(`Dragging the tree past its minimum did not collapse it: ${start} → ${collapsed}`);
      const reopenedByDrag = await dragBy(320);
      if (reopenedByDrag < 100)
        throw new Error(`Dragging a collapsed tree back out did not reopen it: ${reopenedByDrag}`);
      // If reopening took most of the available room, resize inward instead.
      const resized = await dragBy(reopenedByDrag >= 280 ? -80 : 120);
      if (resized < 180 || resized === reopenedByDrag)
        throw new Error(`Dragging the open tree did not resize it: ${reopenedByDrag} → ${resized}`);
      // Resizing the chat/tool boundary must not reset a dragged tree width to
      // its default: tree bounds derived from the live group width changed the
      // panel constraints on every workbench drag, re-initializing the layout.
      // The tree keeps its share of the panel and shrinks or grows with it.
      const dragBoundaryBy = async (dx) => {
        const handle = await cdp.evaluate(`(() => {
        const r = document.querySelector('.resize-handle:has(+ #content-panel)').getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: handle.x,
          y: handle.y,
          button: "left",
          buttons: 0,
        });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: handle.x,
          y: handle.y,
          button: "left",
          buttons: 1,
          clickCount: 1,
        });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: handle.x + dx, y: handle.y, buttons: 1 });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: handle.x + dx,
          y: handle.y,
          button: "left",
          buttons: 0,
          clickCount: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 250));
      };
      const treeShare = () =>
        cdp.evaluate(
          "(() => { const tree = document.querySelector('.file-explorer'); const group = document.querySelector('.file-workspace'); return tree && group ? tree.getBoundingClientRect().width / group.getBoundingClientRect().width : 0; })()",
        );
      const draggedShare = await treeShare();
      await dragBoundaryBy(120);
      let widened = await treeShare();
      if (Math.abs(widened - draggedShare) > 0.005)
        throw new Error(
          `Workbench drag reset the tree's share: ${(draggedShare * 100).toFixed(1)}% → ${(widened * 100).toFixed(1)}%`,
        );
      await dragBoundaryBy(-120);
      const restored = await treeWidth();
      if (Math.abs(restored - resized) > 4)
        throw new Error(`Restoring the workbench width moved the tree: ${resized} → ${restored}`);
      // The toolbar button hides the tree and restores the pre-collapse width
      // (the historic bug: the button and the drag collapsed state desynced).
      const beforeHide = await treeWidth();
      await cdp.evaluate("document.querySelector('[data-action=toggle-file-tree]')?.click()");
      await new Promise((resolve) => setTimeout(resolve, 300));
      if ((await treeWidth()) !== -1) throw new Error("Tree toggle did not hide the explorer");
      await cdp.evaluate("document.querySelector('[data-action=toggle-file-tree]')?.click()");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const reopened = await treeWidth();
      if (Math.abs(reopened - beforeHide) > 4)
        throw new Error(`Tree toggle did not restore the pre-collapse width: ${beforeHide} → ${reopened}`);
    }
    const pdfShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifacts, "gui-pdf-preview.png"), Buffer.from(pdfShot.data, "base64"));
    await cdp.evaluate("document.querySelector('[data-file-tab=\"sample.pdf\"] .tool-tab-close')?.click()");
    await cdp.evaluate("document.querySelector('[data-file-tab=\"README.md\"] .tool-tab-close')?.click()");
    // Reopen both during collapse and after it finishes. A positive intermediate
    // width must not become the new group's permanent percentage baseline.
    const fileTreeReopenWidths = [];
    for (const delay of [0, 60, 320, 0, 60, 320]) {
      await cdp.evaluate(
        "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('layout').closeTool('files')",
      );
      await retry(async () => {
        if (!(await cdp.evaluate("window.__pixTest.state().layout.collapsed.content")))
          throw new Error("Closing the files tab did not collapse the panel");
      });
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      await cdp.evaluate(
        "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('layout').openTool('files')",
      );
      fileTreeReopenWidths.push(
        await retry(async () => {
          const width = await cdp.evaluate(
            "(() => { const el = document.querySelector('.file-explorer'); return el ? Math.round(el.getBoundingClientRect().width) : -1; })()",
          );
          if (Math.abs(width - 200) > 4)
            throw new Error(`Files reopened after ${delay}ms with the tree at ${width}px, expected 200px`);
          return width;
        }),
      );
    }
    // A paused opening must not hit a timeout and freeze its intermediate size.
    await cdp.evaluate(
      "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('layout').closeTool('files')",
    );
    await retry(async () => {
      if ((await cdp.evaluate("document.querySelector('#content-panel').getBoundingClientRect().width")) > 1)
        throw new Error("Content panel is still collapsing before the paused-opening probe");
    });
    // Catch the transition in the renderer. Polling from Node can miss the entire
    // animation if the next CDP round trip takes longer than the opening.
    await cdp.evaluate(`new Promise((resolve, reject) => {
      const panel = document.querySelector('#content-panel');
      const timeout = setTimeout(() => reject(new Error("Files opening transition never started")), 3000);
      function pauseOpening(event) {
        if (event.target !== panel || event.propertyName !== 'flex-basis') return;
        panel.removeEventListener('transitionrun', pauseOpening);
        clearTimeout(timeout);
        const animation = panel.getAnimations().find(item => item.transitionProperty === 'flex-basis');
        if (!animation) return reject(new Error("Files opening transition not found"));
        animation.pause();
        animation.currentTime = animation.effect.getComputedTiming().duration / 4;
        window.__pixPausedFileOpening = animation;
        const width = panel.getBoundingClientRect().width;
        const target = window.__pixTest.state().layout.widths.content;
        if (width <= 1 || width >= target - 1) return reject(new Error("Files not at intermediate width: " + width));
        resolve(true);
      }
      panel.addEventListener('transitionrun', pauseOpening);
      document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('layout').openTool('files');
    })`);
    await new Promise((resolve) => setTimeout(resolve, 1700));
    if (await cdp.evaluate("Boolean(document.querySelector('.file-explorer'))"))
      throw new Error("Paused Files opening froze its intermediate width after the transition timeout");
    await cdp.evaluate("window.__pixPausedFileOpening.play(); delete window.__pixPausedFileOpening");
    fileTreeReopenWidths.push(
      await retry(async () => {
        const width = await cdp.evaluate(
          "Math.round(document.querySelector('.file-explorer')?.getBoundingClientRect().width ?? -1)",
        );
        if (Math.abs(width - 200) > 4) throw new Error(`Resumed Files opening has tree width ${width}px`);
        return width;
      }),
    );
    imagePreview = true;
    const addTool = await retry(() => cdp.hitPoint("[data-action=add-tool-tab]"));
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...addTool });
    await retry(async () => {
      const visible = await cdp.evaluate(`(() => {
        const trigger = document.querySelector('[data-action=add-tool-tab]');
        const tooltip = document.getElementById(trigger.getAttribute('aria-describedby'));
        const rect = tooltip?.closest('[data-slot=tooltip-content]')?.getBoundingClientRect();
        return tooltip?.textContent === trigger.getAttribute('aria-label') && rect?.width > 0 &&
          rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
      })()`);
      if (!visible) throw new Error("New tool tab hint is missing or outside the window");
    });
    await cdp.screenshot(join(artifacts, "gui-tool-hint.png"));
    await cdp.evaluate("document.querySelector('[data-action=add-tool-tab]').click()");
    const terminalItem = await retry(() => cdp.hitPoint("[data-tool-menu=terminal]"));
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...terminalItem });
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, button: "left", clickCount: 1, ...terminalItem });
    }
    await retry(async () => {
      if (
        !(await cdp.evaluate(`(() => {
      const add = document.querySelector('[data-action=add-tool-tab]').getBoundingClientRect();
      const toggle = document.querySelector('[data-action=tool-panel]').getBoundingClientRect();
      return window.__pixTest.state().contentSection === 'terminal'
        && window.__pixTest.state().contentTabs.length === 2
        && document.querySelectorAll('.tool-tab').length === 2
        && add.width > 0
        && (add.bottom <= toggle.top || add.top >= toggle.bottom || add.right <= toggle.left || add.left >= toggle.right);
    })()`))
      )
        throw new Error("Function panel did not keep multiple tabs");
    });
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('.terminal-host .xterm-rows')?.textContent.trim())")))
        throw new Error("Interactive terminal did not show a shell prompt");
    });
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp.evaluate("document.querySelector('.terminal-host .xterm-helper-textarea').focus()");
    await cdp.send("Input.insertText", {
      text:
        process.platform === "win32" ? "Write-Output ('pix-terminal' + '-gui')" : "printf '%s%s\\n' pix-terminal -gui",
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await retry(async () => {
      if (
        !(await cdp.evaluate(
          "document.querySelector('.terminal-host .xterm-rows')?.textContent.includes('pix-terminal-gui')",
        ))
      )
        throw new Error("Interactive terminal did not execute typed input");
    });
    await cdp.evaluate("document.querySelector('[data-tool-tab=files] .tool-tab-main').click()");
    await retry(async () => {
      if (
        !(await cdp.evaluate(
          "window.__pixTest.state().contentSection === 'files' && document.querySelector('[data-tool-tab=files]').classList.contains('active')",
        ))
      )
        throw new Error("Function panel tab did not switch back to Files");
    });
    await cdp.evaluate("new Promise(resolve => setTimeout(resolve, 350))");
    panelReady.graphWidth = await cdp.evaluate("document.querySelector('.graph').getBoundingClientRect().width");
    panelReady.chatWidth = await cdp.evaluate("document.querySelector('.chat').getBoundingClientRect().width");
    if (panelReady.graphWidth + panelReady.chatWidth >= closedGraphWidth + closedChatWidth - 20)
      throw new Error(
        `Graph/chat did not shrink when tool panel opened: graph ${closedGraphWidth} -> ${panelReady.graphWidth}; chat ${closedChatWidth} -> ${panelReady.chatWidth}`,
      );
    const result = await cdp.evaluate(`({
    ...${JSON.stringify(panelReady)},
    panels: ['navigator','graph','chat','content'].every(name => document.querySelector('.' + name))
  })`);
    result.graphNode = graphNode;
    result.chatToggle = true;
    result.initialChatExpanded = true;
    result.startupPanelWidths = { navigator: closedNavigatorWidth, chat: closedChatWidth };
    result.toolTabs = true;
    result.fileWorkspace = true;
    result.imagePreview = imagePreview;
    if (hasPdfStep) result.pdfPreview = true;
    result.fileTreeReopenWidths = fileTreeReopenWidths;
    screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(
      join(artifacts, allowEmpty ? "gui-empty.png" : "gui-smoke.png"),
      Buffer.from(screenshot.data, "base64"),
    );
    await cdp.evaluate("document.querySelector('[data-action=tool-panel]').click()");
    await retry(async () => {
      const value = await cdp.evaluate(
        "({ closed: window.__pixTest.state().layout.collapsed.content, graphWidth: document.querySelector('.graph').getBoundingClientRect().width })",
      );
      if (!value.closed || value.graphWidth <= panelReady.graphWidth + 20)
        throw new Error("Tool panel did not slide out");
    });
    await cdp.evaluate("document.querySelector('[data-action=tool-panel]').click()");
    await retry(async () => {
      if (
        !(await cdp.evaluate(
          "window.__pixTest.state().contentSection === 'files' && !window.__pixTest.state().layout.collapsed.content && Boolean(document.querySelector('.file-workspace'))",
        ))
      )
        throw new Error("Tool panel did not reopen its last tool");
    });
    result.reopenLastTool = true;
    await cdp.evaluate("document.querySelector('[data-action=tool-panel]').click()");
    await retry(async () => {
      // The composer moves until the tool panel finishes closing.
      if (
        !(await cdp.evaluate(`window.__pixTest.state().layout.collapsed.content &&
          document.querySelector("#content-panel").getBoundingClientRect().width < 1`))
      )
        throw new Error("Tool panel did not close before navigation");
    });
    if (sessionState.current) {
      // Invoke the real pointer target so overlays cannot silently steal the click.
      await cdp.evaluate("document.querySelector('.branch-panel .composer-collapsed')?.click()");
      const point = await retry(() => cdp.hitPoint(".branch-panel .composer-head button"));
      for (const type of ["mousePressed", "mouseReleased"]) {
        await cdp.send("Input.dispatchMouseEvent", { type, button: "left", clickCount: 1, ...point });
      }
      await retry(() => cdp.hitPoint(".branch-panel .composer-collapsed"));
    }
    const workbenchBeforeSettings = await cdp.evaluate(`({
    graphTransform: document.querySelector('.vue-flow__transformationpane')?.style.transform,
    contentClosed: window.__pixTest.state().layout.collapsed.content
  })`);
    await cdp.evaluate("window.__pixTest.settings()");
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('.settings-page [data-slot=card]'))")))
        throw new Error("Settings page is blank");
    });
    await cdp.evaluate(`(() => {
      const input = document.querySelector('.settings-nav-search input');
      input.value = 'sessions';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.evaluate("document.querySelector('.settings-search-item').focus()");
    for (const type of ["keyDown", "keyUp"]) {
      await cdp.send("Input.dispatchKeyEvent", {
        type,
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        text: type === "keyDown" ? "\r" : "",
      });
    }
    await retry(async () => {
      if (
        !(await cdp.evaluate("document.activeElement.matches('[data-settings-category=sessions][aria-current=page]')"))
      )
        throw new Error("Category search did not transfer keyboard focus to the selected item");
    });
    await cdp.evaluate("document.querySelector('[data-settings-category=models]').click()");
    await retry(async () => {
      const value = await cdp.evaluate(`({
      title: document.querySelector('.settings-page h1')?.textContent,
      search: Boolean(document.querySelector('[data-model-search]')),
      providers: document.querySelectorAll('[data-provider]').length,
      providerSetups: document.querySelectorAll('[data-provider-setup]').length
    })`);
      if (value.title !== "Model" || !value.search || !value.providers || value.providerSetups)
        throw new Error(`Combined model settings are not usable: ${JSON.stringify(value)}`);
    });
    if (await cdp.evaluate("Boolean(document.querySelector('[data-provider-models], [data-provider-setup]'))"))
      throw new Error("A provider was expanded by default");
    await cdp.evaluate("document.querySelector('[data-provider-configure=openai-codex]').click()");
    const oauthMethods = await cdp.evaluate(
      "[...document.querySelectorAll('[data-provider-oauth=openai-codex]')].map((element) => element.dataset.oauthMethod).sort().join(',')",
    );
    if (oauthMethods !== "browser,device-code")
      throw new Error(`OpenAI Codex OAuth methods are missing: ${oauthMethods}`);
    await cdp.evaluate("document.querySelector('[data-provider-configure=openai-codex]').click()");
    await cdp.evaluate(`(() => {
    const search = document.querySelector('[data-model-search]');
    search.value = 'openai';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('[data-provider=openai]'))")))
        throw new Error("OpenAI provider was not searchable");
    });
    const alreadyConfigured = await cdp.evaluate(
      "Boolean(document.querySelector('[data-provider=openai] .provider-status.configured'))",
    );
    if (!alreadyConfigured) {
      await cdp.evaluate("document.querySelector('[data-provider-configure=openai]').click()");
      await cdp.evaluate(`(() => {
      const input = document.querySelector('[data-provider-api-key=openai]');
      input.value = 'pix-gui-test-key';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
      await retry(async () => {
        if (
          !(await cdp.evaluate(
            "!document.querySelector('[data-provider-api-key=openai]').closest('form').querySelector('button').disabled",
          ))
        )
          throw new Error("API key save action did not enable");
      });
      await cdp.evaluate(`(() => {
        const input = document.querySelector('[data-provider-api-key=openai]');
        input.focus();
        input.setSelectionRange(3,8);
      })()`);
      try {
        for (const width of [1100, 1101]) {
          await cdp.send("Emulation.setDeviceMetricsOverride", {
            width,
            height: 720,
            deviceScaleFactor: 1,
            mobile: false,
          });
          await retry(async () => {
            const editing = await cdp.evaluate(`(() => {
              const input=document.querySelector('[data-provider-api-key=openai]');
              return input && input===document.activeElement && input.value==='pix-gui-test-key' &&
                input.selectionStart===3 && input.selectionEnd===8 && Boolean(input.closest('[data-slot=sheet-content]')) === (innerWidth <= 1100);
            })()`);
            if (!editing) throw new Error("Model inspector lost the selection or draft on resize");
          });
        }
      } finally {
        await cdp.send("Emulation.clearDeviceMetricsOverride");
      }
      await cdp.evaluate(
        "document.querySelector('[data-provider-api-key=openai]').closest('form').querySelector('button').click()",
      );
      await retry(async () => {
        if (
          !(await cdp.evaluate(
            "document.querySelector('[data-provider=openai] .provider-status').classList.contains('configured')",
          ))
        )
          throw new Error("API key was not persisted through Pi ModelRuntime");
      });
    }
    await retry(async () => {
      if (
        !(await cdp.evaluate(`(() => {
      const configured = document.querySelector('[data-provider-section=configured]');
      const other = document.querySelector('[data-provider-section=other]');
      const openai = document.querySelector('[data-provider=openai]');
      return Boolean(configured && other && openai && (configured.compareDocumentPosition(openai) & Node.DOCUMENT_POSITION_FOLLOWING));
    })()`))
      )
        throw new Error("Configured providers are not grouped above other providers");
    });
    await cdp.evaluate(`(() => {
    if (!document.querySelector('[data-provider-models=openai]'))
      document.querySelector('[data-provider=openai] .provider-model-toggle').click();
  })()`);
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('[data-provider-models=openai] [data-model]'))")))
        throw new Error("OpenAI provider did not expand its model list");
    });
    await retry(async () => {
      const value = await cdp.evaluate(`({
      search: Boolean(document.querySelector('[data-model-search]')),
      models: document.querySelectorAll('[data-model]').length,
      actions: document.querySelectorAll('[data-model-action]').length,
      defaultOnly: Boolean(document.querySelector('[data-model-action=default]')) && !document.querySelector('[data-model-action=session]'),
      thinking: Boolean(document.querySelector('[data-setting-path=modelThinkingLevels]')),
      cycling: Boolean(document.querySelector('[data-setting-path=enabledModels] input'))
    })`);
      if (
        !value.search ||
        !value.models ||
        value.actions !== 1 ||
        !value.defaultOnly ||
        !value.thinking ||
        !value.cycling
      )
        throw new Error(`Model settings are not usable: ${JSON.stringify(value)}`);
    });
    screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifacts, "gui-settings.png"), Buffer.from(screenshot.data, "base64"));
    // Offline catalog browsing only: these dummy keys stay in the isolated test home.
    for (const provider of ["openrouter", "typesafe"])
      await cdp.evaluate(
        `window.pix.invoke('agent.control', { action: 'loginApiKey', provider: '${provider}', apiKey: 'pix-gui-test-key' })`,
      );
    await cdp.evaluate("document.querySelector('[data-settings-category=general]').click()");
    await cdp.evaluate("document.querySelector('[data-settings-category=models]').click()");
    await retry(async () => {
      if (
        !(await cdp.evaluate(
          "['image', 'classifier'].every(type => Number(document.querySelector('[data-model-type-filter=' + type + '] span')?.textContent) > 0)",
        ))
      )
        throw new Error("Image and classifier catalogs did not reach settings");
    });
    for (const type of ["image", "classifier"]) {
      await cdp.evaluate(`(() => {
      const search = document.querySelector('[data-model-search]');
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-model-type-filter=${type}]').click();
    })()`);
      await retry(async () => {
        if (!(await cdp.evaluate("Boolean(document.querySelector('.provider-model-toggle'))")))
          throw new Error(`No providers for ${type} models`);
      });
      await cdp.evaluate("document.querySelector('.provider-model-toggle').click()");
      await retry(async () => {
        const value = await cdp.evaluate(`({
        groups: [...document.querySelectorAll('[data-model-group]')].map(el => el.dataset.modelGroup),
        chatControls: Boolean(document.querySelector('[data-model-action=default], [data-setting-path=modelThinkingLevels]')),
        hint: document.querySelector('.model-actions')?.textContent,
        hintWraps: getComputedStyle(document.querySelector('.model-actions > small')).whiteSpace !== 'nowrap',
      })`);
        if (
          value.groups.join() !== type ||
          value.chatControls ||
          !value.hint?.includes("+codemode") ||
          !value.hintWraps
        )
          throw new Error(`Invalid ${type} model controls: ${JSON.stringify(value)}`);
      });
      screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(artifacts, `gui-settings-${type}.png`), Buffer.from(screenshot.data, "base64"));
    }
    await cdp.evaluate(`(() => {
    document.querySelector('[data-model-type-filter=all]').click();
    document.querySelector('.settings-page > main').scrollTop = 0;
  })()`);
    await retry(async () => {
      const value = await cdp.evaluate(`({
      overviewHeight: document.querySelector('.model-overview').getBoundingClientRect().height,
      firstProviderBottom: document.querySelector('[data-provider]').getBoundingClientRect().bottom,
      viewportHeight: innerHeight,
      currentSessionPanel: Boolean(document.querySelector('.model-session-summary')),
    })`);
      if (value.overviewHeight > 130 || value.firstProviderBottom > value.viewportHeight || value.currentSessionPanel)
        throw new Error(`Model settings overview is too tall: ${JSON.stringify(value)}`);
    });
    screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifacts, "gui-settings-overview.png"), Buffer.from(screenshot.data, "base64"));
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 860,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      await retry(async () => {
        const fits = await cdp.evaluate(
          `[...document.querySelectorAll('.model-workspace, .model-toolbar, .provider-group')].every(el => el.scrollWidth <= el.clientWidth + 1)`,
        );
        if (!fits) throw new Error("Model settings overflow in a narrow window");
      });
      await cdp.evaluate(`(() => {
        const trigger = document.querySelector('.provider-model-toggle');
        if(trigger.getAttribute("aria-expanded")!=="true")trigger.click();
      })()`);
      await retry(async () => {
        const visible = await cdp.evaluate(`(() => {
          const sheet=document.querySelector('[data-slot=sheet-content]');
          const panel=sheet?.querySelector('#model-details-panel');
          const body=panel?.querySelector('.settings-inspector-body');
          return !!body && body.clientHeight>0 && body.scrollWidth<=body.clientWidth+1 && panel.getBoundingClientRect().bottom<=innerHeight+1 && sheet.contains(document.activeElement);
        })()`);
        if (!visible) throw new Error("Narrow model sheet must fit and hold focus");
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
      });
      await retry(async () => {
        if (
          !(await cdp.evaluate(
            "!document.querySelector('[data-slot=sheet-content]') && document.activeElement.matches('.provider-model-toggle')",
          ))
        )
          throw new Error("Closing the model sheet should restore focus to the provider");
      });
      screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(artifacts, "gui-settings-narrow.png"), Buffer.from(screenshot.data, "base64"));

      // The effective viewport of a 1080px window at 150% and 200% zoom.
      for (const width of [720, 540]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width,
          height: 520,
          deviceScaleFactor: 1,
          mobile: false,
        });
        for (const [category, selectors] of [
          ["general", ['[data-setting-path="language"] select', '[data-setting-path="enterToSend"] [role=switch]']],
          [
            "appearance",
            [
              '[data-setting-path="density"] [role="radio"]',
              '[data-setting-path="canvasDotGridSpacing"] [role="slider"]',
            ],
          ],
        ]) {
          await cdp.evaluate(`document.querySelector('[data-settings-category=${category}]').click()`);
          await retry(async () => {
            const reachable = await cdp.evaluate(`${JSON.stringify(selectors)}.every(selector => {
            const control = document.querySelector(selector);
            if (!control) return false;
            control.scrollIntoView({ block: 'center', inline: 'nearest' });
            const { left, right, top, width, height } = control.getBoundingClientRect();
            const card = control.closest('[data-slot=card]').getBoundingClientRect();
            return left >= card.left && right <= card.right
              && control.contains(document.elementFromPoint(left + width / 2, top + height / 2));
          })`);
            if (!reachable) throw new Error(`Settings controls clipped in ${category} at a ${width}px viewport`);
          });
        }
      }
      await cdp.evaluate("document.querySelector('[data-settings-category=models]').click()");
    } finally {
      await cdp.send("Emulation.clearDeviceMetricsOverride");
    }
    const compactSettingHeight = await cdp.evaluate(`(() => {
    const root = document.documentElement;
    const original = root.dataset.density;
    try {
      root.dataset.density = 'compact';
      return document.querySelector('[data-setting-path=defaultThinkingLevel]').getBoundingClientRect().height;
    } finally {
      if (original === undefined) delete root.dataset.density;
      else root.dataset.density = original;
    }
  })()`);
    if (Math.abs(compactSettingHeight - 64) > 1)
      throw new Error(`Compact settings row should be 64px, got ${compactSettingHeight}px`);
    await cdp.evaluate("document.querySelector('[data-settings-category=appearance]').click()");
    const spacing = '[data-setting-path="canvasDotGridSpacing"] [role=slider]';
    const initialSpacing = await cdp.evaluate(
      `Number(document.querySelector('${spacing}').getAttribute("aria-valuenow"))`,
    );
    for (const [key, code, expected] of [
      ["ArrowRight", 39, initialSpacing + 1],
      ["ArrowLeft", 37, initialSpacing],
    ]) {
      await cdp.evaluate(`document.querySelector('${spacing}').focus()`);
      for (const type of ["keyDown", "keyUp"])
        await cdp.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code });
      await retry(async () => {
        const synced = await cdp.evaluate(
          `document.querySelector('${spacing}').getAttribute("aria-valuenow") === "${expected}" && document.querySelector('[data-setting-path="canvasDotGridSpacing"] input[type=number]').valueAsNumber === ${expected}`,
        );
        const saved = JSON.parse(readFileSync(join(testHome, ".pix", "gui.settings.json"), "utf8"));
        if (!synced || saved.canvasDotGridSpacing !== expected)
          throw new Error(`Grid spacing was not saved after ${key}`);
      });
    }
    const themePreview = await cdp.evaluate(`(() => {
    const original = document.documentElement.dataset.theme;
    const preview = original === 'dark' ? 'light' : 'dark';
    document.querySelector('[data-theme-option=' + preview + ']').click();
    return { original, preview };
  })()`);
    await retry(async () => {
      const value = await cdp.evaluate(`({
      theme: document.documentElement.dataset.theme,
      savingTheme: document.querySelector('[data-theme-option]')?.disabled,
      tuiTheme: Boolean(document.querySelector('[data-setting-path=tuiMode], [data-setting-path="terminal.showTerminalProgress"]')),
      advanced: Boolean(document.querySelector('[data-settings-category=advanced]'))
    })`);
      const saved = JSON.parse(readFileSync(join(testHome, ".pix", "gui.settings.json"), "utf8"));
      if (
        value.theme !== themePreview.preview ||
        value.savingTheme ||
        saved.theme !== themePreview.preview ||
        value.tuiTheme ||
        value.advanced
      )
        throw new Error(`GUI appearance settings are not effective: ${JSON.stringify(value)}`);
    });
    await cdp.evaluate(`(() => {
    document.querySelector('[data-theme-option=' + ${JSON.stringify(themePreview.original)} + ']').click();
  })()`);
    await retry(async () => {
      if (await cdp.evaluate("document.querySelector('[data-theme-option]').disabled"))
        throw new Error("Theme restore is still saving");
      const saved = JSON.parse(readFileSync(join(testHome, ".pix", "gui.settings.json"), "utf8"));
      if (saved.theme !== themePreview.original) throw new Error("Theme restore was not persisted");
    });
    for (const [category, setting] of [
      ["general", "defaultProjectTrust"],
      ["appearance", "theme"],
      ["sessions", "compaction.enabled"],
      ["agent", "transport"],
      ["tools", "images.autoResize"],
      ["shell", "websocketConnectTimeoutMs"],
    ]) {
      await cdp.evaluate(`document.querySelector('[data-settings-category="${category}"]').click()`);
      await retry(async () => {
        if (!(await cdp.evaluate(`Boolean(document.querySelector('[data-setting-path="${setting}"]'))`)))
          throw new Error(`Missing ${category} setting: ${setting}`);
      });
    }
    await cdp.evaluate("document.querySelector('[data-settings-category=about]').click()");
    await retry(async () => {
      if (!(await cdp.evaluate("document.querySelectorAll('.about-page button').length === 2")))
        throw new Error("Expected exactly two About page actions");
    });
    await cdp.evaluate("document.querySelector('[data-settings-category=models]').click()");
    screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifacts, "gui-settings-models.png"), Buffer.from(screenshot.data, "base64"));

    // Skills are real SKILL.md files under the Pi agent dir; the settings page
    // creates, toggles, and deletes them through the host, so assert the disk.
    const guiSkillDir = join(testHome, ".pix", "agent", "skills", "pix-gui-skill");
    const guiSkillFile = join(guiSkillDir, "SKILL.md");
    rmSync(guiSkillDir, { recursive: true, force: true });
    await cdp.evaluate("document.querySelector('[data-settings-category=skills]').click()");
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('.skill-card [data-skill-search]'))")))
        throw new Error("Skills settings did not render");
    });
    await cdp.evaluate("document.querySelector('[data-skill-new]').click()");
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('form[data-skill-form]'))")))
        throw new Error("Skill editor did not open");
    });
    await cdp.evaluate(`(() => {
    const name = document.querySelector('[data-skill-name]');
    name.value = 'pix-gui-skill';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    const description = document.querySelector('[data-skill-description]');
    description.value = 'Created by the PiX GUI test.';
    description.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
    await retry(async () => {
      if (await cdp.evaluate("document.querySelector('[data-skill-save]').disabled"))
        throw new Error("Skill save did not enable");
    });
    await cdp.evaluate("document.querySelector('form[data-skill-form]').requestSubmit()");
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('[data-skill=\"pix-gui-skill\"]'))")))
        throw new Error("Created skill did not appear in the list");
    });
    const originalSkill = readFileSync(guiSkillFile, "utf8");
    if (!originalSkill.includes("Created by the PiX GUI test."))
      throw new Error("Skill file did not keep its description");
    // Saving leaves the row busy until loadSkills() settles; the switch is
    // :disabled meanwhile, so a click would be silently dropped.
    const guiSkillAuto = "document.querySelector('[data-skill=\"pix-gui-skill\"] [data-skill-manual]')";
    await retry(async () => {
      if (!(await cdp.evaluate(`${guiSkillAuto}?.matches('[aria-checked="true"]:not(:disabled)') ?? false`)))
        throw new Error("Skill row still busy or automatic invocation was not on after save");
    });
    await cdp.evaluate(`${guiSkillAuto}.click()`);
    await retry(async () => {
      const overrides = JSON.parse(readFileSync(join(testHome, ".pix", "skill-overrides.json"), "utf8"));
      if (overrides[guiSkillFile] !== true) throw new Error("Canvas manual-only preference was not saved");
    });
    if (readFileSync(guiSkillFile, "utf8") !== originalSkill)
      throw new Error("Manual-only toggle changed the shared skill file");
    if (existsSync(join(testHome, ".pix", "agent", "pixie", "skill-overrides.json")))
      throw new Error("Canvas manual-only toggle wrote Pixie's override file");
    // The toggle stays busy until the settings list has reloaded.
    await retry(async () => {
      if (!(await cdp.evaluate(`${guiSkillAuto}?.matches('[aria-checked="false"]:not(:disabled)') ?? false`)))
        throw new Error("Skill automatic invocation is still on or the switch is busy");
    });
    // Switching between roles reloads from disk and confirms Canvas preferences stay isolated from Pixie.
    await cdp.evaluate("document.querySelector('[data-skill-owner=\"pixie\"]').click()");
    await retry(async () => {
      if (!(await cdp.evaluate(`${guiSkillAuto}?.matches('[aria-checked="true"]:not(:disabled)') ?? false`)))
        throw new Error("Pixie skill invocation state did not remain automatic");
    });
    await cdp.evaluate("document.querySelector('[data-skill-owner=\"canvas\"]').click()");
    await retry(async () => {
      if (!(await cdp.evaluate(`${guiSkillAuto}?.matches('[aria-checked="false"]:not(:disabled)') ?? false`)))
        throw new Error("Canvas manual-only state did not survive reloading the skills list");
    });
    const guiSkillRemove = "document.querySelector('[data-skill=\"pix-gui-skill\"] .skill-action-delete')";
    await retry(async () => {
      const ready = await cdp.evaluate(
        `(() => { const button = ${guiSkillRemove}; return Boolean(button && !button.disabled); })()`,
      );
      if (!ready) throw new Error("Skill delete button unavailable after the manual toggle");
    });
    const openSkillConfirmation = async () => {
      await cdp.evaluate(
        `(() => { const button = ${guiSkillRemove}; if (!button || button.disabled) throw new Error('Missing enabled skill delete'); button.click(); })()`,
      );
      await retry(async () => {
        const target = await cdp.evaluate(
          `(() => { const alert = document.querySelector('[role=alertdialog]'); return alert?.querySelector('[data-slot=alert-dialog-description]')?.textContent; })()`,
        );
        if (!target?.includes("pix-gui-skill")) throw new Error("Skill confirmation did not name the target");
      });
    };
    await openSkillConfirmation();
    await cdp.evaluate(
      `(() => { const cancel = document.querySelector('[role=alertdialog] [data-slot=alert-dialog-cancel]'); if (!cancel) throw new Error('Missing confirmation Cancel'); cancel.click(); })()`,
    );
    await retry(async () => {
      if (await cdp.evaluate("Boolean(document.querySelector('[role=alertdialog]'))"))
        throw new Error("Skill confirmation Cancel did not close");
    });
    if (
      !(await cdp.evaluate("Boolean(document.querySelector('[data-skill=\"pix-gui-skill\"]'))")) ||
      !existsSync(guiSkillFile)
    )
      throw new Error("Cancel removed the fixture skill");
    await openSkillConfirmation();
    await cdp.evaluate(
      `(() => { const action = document.querySelector('[role=alertdialog] [data-slot=alert-dialog-action]'); if (!action || action.disabled) throw new Error('Missing enabled confirmation Action'); action.click(); })()`,
    );
    await retry(async () => {
      if (await cdp.evaluate("Boolean(document.querySelector('[data-skill=\"pix-gui-skill\"]'))"))
        throw new Error("Deleted skill is still listed");
    });
    if (existsSync(guiSkillDir)) throw new Error("Deleted skill directory is still on disk");

    await cdp.evaluate("document.querySelector('.settings-page .settings-back').click()");
    await retry(async () => {
      if (!(await cdp.evaluate("Boolean(document.querySelector('.shell'))")))
        throw new Error("Settings page did not return to the workbench");
    });
    const workbenchAfterSettings = await cdp.evaluate(`({
    graphTransform: document.querySelector('.vue-flow__transformationpane')?.style.transform,
    contentClosed: window.__pixTest.state().layout.collapsed.content
  })`);
    if (
      !workbenchAfterSettings.contentClosed ||
      workbenchAfterSettings.graphTransform !== workbenchBeforeSettings.graphTransform
    )
      throw new Error(
        `Workbench layout changed after navigation: ${JSON.stringify({ workbenchBeforeSettings, workbenchAfterSettings })}`,
      );
    result.workbenchPreserved = true;
    // The catalog the settings page just reloaded (the API key login above) must
    // reach the graph draft's model picker without a restart or session reopen.
    if (await cdp.evaluate("Boolean(window.__pixTest.state().current)")) {
      await cdp.evaluate(`(() => {
      if (!document.querySelector('.draft-node')) {
        const node = document.querySelector('.prompt-node.selected') ?? document.querySelector('.prompt-node');
        node.querySelector('.node-add').click();
      }
    })()`);
      await retry(async () => {
        if (
          !(await cdp.evaluate(
            `Boolean(document.querySelector('.draft-node button[data-composer-menu-trigger="model"]'))`,
          ))
        )
          throw new Error("Graph draft did not open after returning from settings");
      });
      await cdp.evaluate(`document.querySelector('.draft-node button[data-composer-menu-trigger="model"]').click()`);
      await retry(async () => {
        if (
          !(await cdp.evaluate(
            `Boolean(document.querySelector('[data-composer-menu-content=model] [data-model-provider=openai]'))`,
          ))
        )
          throw new Error("Graph draft model picker did not include the provider configured in settings");
      });
      await cdp.evaluate(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      document.querySelector('.vue-flow__pane')?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    })()`);
      await retry(async () => {
        if (await cdp.evaluate("Boolean(document.querySelector('[data-composer-menu-content=model]'))"))
          throw new Error("Draft model menu did not close");
      });
      result.graphPickerSynced = true;
    }
    await cdp.evaluate("document.querySelector('[data-tool-tab=terminal] .tool-tab-close').click()");
    await retry(async () => {
      if ((await cdp.evaluate("window.__pixTest.state().contentTabs.length")) !== 1)
        throw new Error("Tool tab did not close");
    });
    await cdp.evaluate("document.querySelector('[data-tool-tab=files] .tool-tab-close').click()");
    await retry(async () => {
      if (
        !(await cdp.evaluate(
          "document.querySelector('[data-tool-tab=files] .tool-tab-main')?.textContent.includes('Open file')",
        ))
      )
        throw new Error("Closing the last file did not restore Open file");
    });
    await cdp.evaluate("document.querySelector('[data-tool-tab=files] .tool-tab-close').click()");
    await retry(async () => {
      const value = await cdp.evaluate(`({
      closed: window.__pixTest.state().layout.collapsed.content,
      tabs: window.__pixTest.state().contentTabs.length,
      addHidden: !document.querySelector('[data-action=add-tool-tab]')
    })`);
      if (!value.closed || value.tabs || !value.addHidden)
        throw new Error(`Empty tool panel did not close: ${JSON.stringify(value)}`);
    });
    result.emptyToolPanelClosed = true;
    // The sprite selects Pixie mode as its session prepares. Cmd/Ctrl+E and
    // Escape switch back to the Canvas mode.
    await cdp.evaluate("document.querySelector('[data-pixie-sprite]').click()");
    await retry(async () => {
      const value = await cdp.evaluate(`(() => {
      const card = document.querySelector('[data-pixie-card]');
      return {
        visible: card?.checkVisibility() === true,
        composer: Boolean(card?.querySelector('textarea')),
        compact: Boolean(card) && !card.querySelector('.pixie-messages'),
      };
    })()`);
      if (!value.visible || !value.composer || !value.compact)
        throw new Error(`Pixie chat did not open: ${JSON.stringify(value)}`);
    });
    await retry(async () => {
      if (await cdp.evaluate(`Boolean(document.querySelector('[data-pixie-card] textarea')?.disabled)`))
        throw new Error("Assistant composer stayed disabled while the session prepared");
    });
    await cdp.evaluate(
      "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: /Mac/i.test(navigator.platform), ctrlKey: !/Mac/i.test(navigator.platform) }))",
    );
    await retry(async () => {
      if (await cdp.evaluate(`document.querySelector('[data-pixie-card]')?.checkVisibility() !== false`))
        throw new Error("Cmd/Ctrl+E did not return the focused Pixie chat to Canvas");
    });
    await cdp.evaluate(
      "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', metaKey: /Mac/i.test(navigator.platform), ctrlKey: !/Mac/i.test(navigator.platform) }))",
    );
    await retry(async () => {
      if (await cdp.evaluate(`document.querySelector('[data-pixie-card]')?.checkVisibility() !== true`))
        throw new Error("Cmd/Ctrl+E did not return to Pixie");
    });
    await cdp.evaluate(
      `document.querySelector('[data-pixie-card] textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))`,
    );
    await retry(async () => {
      if (await cdp.evaluate(`document.querySelector('[data-pixie-card]')?.checkVisibility() !== false`))
        throw new Error("Escape did not switch from Pixie chat to Canvas");
    });
    result.pixie = true;
    // A synthetic stream in the isolated GUI profile exercises the timer's layout.
    if (
      await cdp.evaluate(
        "Boolean(window.__pixTest.state().current?.graph && window.__pixTest.state().current?.projection.activeNodeId)",
      )
    ) {
      await cdp.evaluate(`(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const session = pinia._s.get('session'), layout = pinia._s.get('layout');
      const nodeId = session.current.projection.activeNodeId;
      layout.layout.collapsed.chat = false;
      session.focusedNode = nodeId;
      session.current.graph.runs = session.current.graph.runs.filter(run => run.nodeId !== nodeId)
        .concat([{ branchId: 'timing-probe', runId: 'timing-probe', nodeId, status: 'running' }]);
      window.__toolTimingScope = { graphId: session.current.graph.id, branchId: 'timing-probe', runId: 'timing-probe' };
      session.onAgentEvent({ ...window.__toolTimingScope, type: 'agent_start' });
      session.onAgentEvent({ ...window.__toolTimingScope, type: 'tool_execution_start', toolCallId: 'timed-tool', toolName: 'codemode',
        args: { code: 'text(await tools.read({ path: "a-long-path-that-must-ellipsize-in-the-chat-column" }));' } });
    })()`);
      await retry(async () => {
        const timing = await cdp.evaluate(`(() => {
        const timer = document.querySelector('.agent-process.live .process-tool .tool-duration');
        if (!timer) return null;
        const row = timer.closest('[data-slot=trace-collapsible-trigger]'), input = row.querySelector('code');
        return { text: timer.textContent, title: timer.getAttribute('aria-label'), fits: timer.getBoundingClientRect().right <= row.getBoundingClientRect().right,
          noOverlap: input.getBoundingClientRect().right <= timer.getBoundingClientRect().left, clipped: input.scrollWidth > input.clientWidth };
      })()`);
        if (
          !timing ||
          timing.text.endsWith("ms") ||
          !timing.title.startsWith("Elapsed") ||
          !timing.fits ||
          !timing.noOverlap ||
          !timing.clipped
        )
          throw new Error("Tool timer did not advance or fit beside long arguments: " + JSON.stringify(timing));
      });
      screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(artifacts, "gui-tool-timing.png"), Buffer.from(screenshot.data, "base64"));
      await cdp.evaluate(`document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('session').onAgentEvent({
      ...window.__toolTimingScope, type: 'tool_execution_end', toolCallId: 'timed-tool', durationMs: 1337, result: { content: [{ type: 'text', text: 'done' }] }
    })`);
      await retry(async () => {
        const timing = await cdp.evaluate(`(() => {
        const timer = document.querySelector('.agent-process.live .process-tool .tool-duration');
        return timer && { text: timer.textContent, title: timer.getAttribute('aria-label') };
      })()`);
        if (timing?.text !== "1.3s" || timing.title !== "Took 1.3s")
          throw new Error("Tool timer did not adopt its saved SDK duration: " + JSON.stringify(timing));
      });
      result.toolTiming = true;
    }
    result.settings = true;
    result.exitSmooth = true;
    writeFileSync(join(artifacts, "gui-smoke.json"), JSON.stringify({ ...result, passed: true }, null, 2) + "\n");
    console.log(JSON.stringify(result, null, 2));
  }
} finally {
  smokeModelServer?.closeAllConnections();
  smokeModelServer?.close();
  // A stalled close (e.g. vite's ws shutdown with a live HMR client) once
  // burned the job's whole timeout with the app still running: bound every
  // teardown await and hard-kill the child when a graceful exit misses.
  const bounded = (promise, ms) =>
    Promise.race([promise ?? Promise.resolve(), new Promise((resolve) => setTimeout(resolve, ms))]);
  await bounded(devServer?.close(), 2_000);
  if (wslStoppedPid) {
    try {
      signalWslTestHost(wslStoppedPid, "CONT");
    } catch (error) {
      console.error(error);
    }
  }
  await bounded(cdp?.close(), 2_000);
  await stop();
  if (sshWorkspace)
    spawnSync(
      "ssh",
      [...sshTestArgs, `test "$(readlink -f '${sshWorkspace}')" = '${sshWorkspace}' && rm -rf -- '${sshWorkspace}'`],
      { stdio: "ignore", windowsHide: true },
    );
  if (wslWorkspace)
    spawnSync(
      "wsl.exe",
      [
        "--exec",
        "sh",
        "-lc",
        'case "$1" in /tmp/pix-wsl-gui-*) rm -rf -- "$1" ;; *) exit 2 ;; esac',
        "sh",
        wslWorkspace,
      ],
      { stdio: "ignore", windowsHide: true },
    );
}

process.exit(0);
