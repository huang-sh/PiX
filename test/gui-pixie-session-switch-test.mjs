import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnElectron } from "./lib/gui-electron.mjs";
import { PixieCdp } from "./lib/pixie-cdp.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const artifacts = join(root, "artifacts");
mkdirSync(artifacts, { recursive: true });
const home = mkdtempSync(join(artifacts, "gui-pixie-session-switch-"));
const workspace = join(home, "workspace");
const agent = join(home, ".pix", "agent");
mkdirSync(workspace);
mkdirSync(join(agent, "extensions"), { recursive: true });
writeFileSync(
  join(home, ".pix", "gui.settings.json"),
  JSON.stringify({
    language: "en",
    closeToTray: false,
    pixie: { defaultModel: "faux/session-switch", restoreLastConversation: true },
  }),
);
writeFileSync(
  join(agent, "settings.json"),
  JSON.stringify({
    defaultProvider: "faux",
    defaultModel: "session-switch",
    defaultProjectTrust: "always",
    conversationArchive: { enabled: false },
  }),
);
const releaseA = join(home, "release-a");
const releaseB = join(home, "release-b");
writeFileSync(
  join(agent, "extensions", "session-switch.js"),
  `
import { existsSync } from 'node:fs';
import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
export default pi => {
  const faux = fauxProvider({ models: [{ id: 'session-switch', contextWindow: 128000 }] });
  pi.registerProvider(faux.provider);
  const text = message => typeof message?.content === 'string' ? message.content : message?.content?.map(part => part.text ?? '').join('') ?? '';
  const wait = async path => {
    const start = Date.now();
    while (!existsSync(path)) {
      if (Date.now() - start > 120000) throw new Error('release timed out');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const respond = async context => {
    faux.appendResponses([respond]);
    const input = text(context.messages.findLast(message => message.role === 'user'));
    if (input === 'SETUP_B') return fauxAssistantMessage('B_READY');
    if (input === 'RUN_A') { await wait(${JSON.stringify(releaseA)}); return fauxAssistantMessage('A_DONE_ONLY_IN_A'); }
    if (input === 'RUN_B') { await wait(${JSON.stringify(releaseB)}); return fauxAssistantMessage('B_DONE_ONLY_IN_B'); }
    return fauxAssistantMessage('UNEXPECTED: ' + input);
  };
  faux.setResponses([respond]);
};
`,
);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeout = 30000) {
  let last;
  for (const start = Date.now(); Date.now() - start < timeout;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(100);
  }
  throw last ?? new Error("Timed out waiting for GUI condition");
}

const port = 11000 + Math.floor(Math.random() * 500);
const child = spawnElectron(root, {
  userDataDir: join(home, "electron"),
  port,
  cwd: root,
  env: {
    ...process.env,
    PIX_HOME: home,
    PIX_PROJECT: workspace,
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
    PIX_HOST_LINGER_MS: "1000",
    ELECTRON_RENDERER_URL: "",
    ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
  },
});
let stderr = "";
child.stderr.on("data", (data) => (stderr += String(data)));
let cdp;
const result = { home, build: {}, checks: {} };
const pinia = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia`;
const state = () =>
  cdp.evaluate(`(() => { const x=${pinia}._s.get('pixie'); return {
    id:x.snapshot?.session.id, path:x.snapshot?.session.path, running:x.running, error:x.error,
    messages:x.snapshot?.projection.messages.map(m=>m.text),
    sessions:x.sessions.map(s=>({id:s.id,path:s.path,running:s.running,active:s.active}))
  }; })()`);
const row = (id) => `[data-pixie-sessions] [data-conversation=${JSON.stringify(id)}]`;
try {
  cdp = await until(async () => {
    if (child.exitCode !== null) throw new Error("Electron exited: " + stderr);
    const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = pages.find((candidate) => candidate.type === "page");
    if (!page) return;
    const connection = new PixieCdp(page.webSocketDebuggerUrl, until, home);
    await connection.open();
    return connection;
  });
  result.build = await cdp.evaluate(`({href:location.href,userAgent:navigator.userAgent})`);
  await cdp.click('[data-action="activity-pixie"]:not(:disabled)');
  await until(() => cdp.evaluate(`Boolean(document.querySelector('[data-pixie-card] textarea:not(:disabled)'))`));

  await cdp.type("SETUP_B");
  const b = await until(async () => {
    const value = await state();
    if (value.error) throw new Error(value.error);
    return !value.running && value.messages?.includes("B_READY") ? value : null;
  });
  const bId = b.id;
  assert.ok(bId && b.path);

  await cdp.click('[data-action="pixie-new-session"]:not(:disabled)');
  const aFresh = await until(async () => {
    const value = await state();
    return value.id && value.id !== bId ? value : null;
  });
  const aId = aFresh.id;
  await cdp.type("RUN_A");
  await until(async () => (await state()).running);
  await until(() => cdp.evaluate(`document.querySelector(${JSON.stringify(row(bId))})?.disabled === false`));
  result.beforeSwitch = await state();
  result.beforeScreenshot = await cdp.shot("pixie-session-switch-01-a-running");

  // (1) Actual pointer click from running A to idle B.
  await cdp.click(row(bId));
  const inB = await until(async () => {
    const value = await state();
    return value.id === bId ? value : null;
  });
  assert.equal(inB.running, false);
  assert.ok(inB.messages.includes("B_READY"));
  assert.ok(!inB.messages.includes("A_DONE_ONLY_IN_A"));
  await until(() => cdp.evaluate(`document.querySelector(${JSON.stringify(row(aId))})?.dataset.running === 'true'`));
  result.checks.clickedAToBWhileARunning = true;
  result.checks.aStillMarkedRunningFromB = true;

  // (5) Start B as well. Its pending/result must remain independent from A.
  await cdp.type("RUN_B");
  await until(async () => (await state()).running);
  result.bothRunningScreenshot = await cdp.shot("pixie-session-switch-02-both-running");

  // (4) Enter the already-running A from running B.
  await cdp.click(row(aId));
  const backInA = await until(async () => {
    const value = await state();
    return value.id === aId && value.running ? value : null;
  });
  assert.ok(backInA.messages.includes("RUN_A"));
  assert.ok(!backInA.messages.includes("RUN_B"));
  result.checks.enteredRunningAFromB = true;
  result.checks.aRestoredRunningStateAndLatestMessage = true;

  writeFileSync(releaseA, "release");
  const aDone = await until(async () => {
    const value = await state();
    return value.id === aId && !value.running && value.messages.includes("A_DONE_ONLY_IN_A") ? value : null;
  }, 60000);
  assert.ok(!aDone.messages.includes("B_DONE_ONLY_IN_B"));
  result.checks.aCompletedInAOnly = true;

  await cdp.click(row(bId));
  const backInB = await until(async () => {
    const value = await state();
    return value.id === bId && value.running ? value : null;
  });
  assert.ok(backInB.messages.includes("RUN_B"));
  assert.ok(!backInB.messages.includes("A_DONE_ONLY_IN_A"));
  result.checks.bStillRunningAndUncontaminated = true;

  writeFileSync(releaseB, "release");
  const bDone = await until(async () => {
    const value = await state();
    return value.id === bId && !value.running && value.messages.includes("B_DONE_ONLY_IN_B") ? value : null;
  }, 60000);
  assert.ok(!bDone.messages.includes("A_DONE_ONLY_IN_A"));
  result.checks.bCompletedInBOnly = true;

  await cdp.click(row(aId));
  const finalA = await until(async () => {
    const value = await state();
    return value.id === aId && value.messages.includes("A_DONE_ONLY_IN_A") ? value : null;
  });
  assert.ok(!finalA.messages.includes("B_DONE_ONLY_IN_B"));
  result.checks.switchBackRestoresCompletedA = true;
  result.finalScreenshot = await cdp.shot("pixie-session-switch-03-a-complete");

  // The fixture demonstrates session routing and concurrency mechanics only;
  // it is not evidence about real-provider model behavior.
  result.fixture = "offline faux provider with file-controlled delays";
  console.log(JSON.stringify(result, null, 2));
} finally {
  try {
    await cdp?.close();
  } catch {}
  if (child.exitCode === null) child.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => child.once("exit", resolve)), delay(5000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
  if (stderr && child.exitCode && child.exitCode !== 0) process.stderr.write(stderr.slice(-8000));
}
