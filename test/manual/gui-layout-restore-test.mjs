import { Cdp } from "../lib/gui-cdp.mjs";
import { spawnElectron } from "../lib/gui-electron.mjs";
// Run after npm run build. Real Electron, native pointer drags, real session
// navigation and background branches served by an isolated local model.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostClient } from "../../server/dist/host/client.js";

const root = process.cwd();
mkdirSync(join(root, "artifacts"), { recursive: true });
const home = mkdtempSync(join(root, "artifacts", "gui-layout-restore-"));
const project = join(home, "project"),
  agent = join(home, ".pix", "agent");
const sessions = join(project, ".pi", "sessions");
for (const dir of [agent, sessions]) mkdirSync(dir, { recursive: true });
const server = createServer(async (req, res) => {
  for await (const _chunk of req) {
    /* consume the local test request */
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunk = (delta, finish_reason = null) =>
    `data: ${JSON.stringify({ id: randomUUID(), object: "chat.completion.chunk", created: 1, model: "layout", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  res.write(chunk({ role: "assistant", content: "Background branch completed." }));
  res.end(chunk({}, "stop") + "data: [DONE]\n\n");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
writeFileSync(
  join(agent, "models.json"),
  JSON.stringify({
    providers: {
      "layout-local": {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        api: "openai-completions",
        apiKey: "local-test-only",
        models: [
          {
            id: "layout",
            name: "Layout Test",
            reasoning: false,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 512,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  }),
);
writeFileSync(
  join(agent, "settings.json"),
  JSON.stringify({ defaultProvider: "layout-local", defaultModel: "layout", defaultProjectTrust: "always" }),
);
writeFileSync(
  join(home, ".pix", "gui.settings.json"),
  JSON.stringify({
    language: "en",
    openLastSessionOnStartup: true,
    closeToTray: false,
    layout: {
      version: 3,
      widths: { navigator: 230, chat: 356, content: 600 },
      collapsed: { navigator: false, chat: true, content: true },
      minimap: false,
    },
  }),
);
const stamp = "2026-11-15T00:00:00.000Z";
function fixture(name, spec) {
  const entries = [
    { type: "session", version: 3, id: randomUUID(), timestamp: stamp, cwd: project },
    {
      type: "model_change",
      id: "model",
      parentId: null,
      timestamp: stamp,
      provider: "layout-local",
      modelId: "layout",
    },
  ];
  for (const [id, parent] of spec) {
    entries.push({
      type: "message",
      id,
      parentId: parent ? `${parent}-answer` : "model",
      timestamp: stamp,
      message: { role: "user", content: `${name} / ${id}`, timestamp: 1 },
    });
    entries.push({
      type: "message",
      id: `${id}-answer`,
      parentId: id,
      timestamp: stamp,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Completed fixture turn." }],
        api: "openai-completions",
        provider: "layout-local",
        model: "layout",
        stopReason: "stop",
        timestamp: 1,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    });
  }
  const path = join(sessions, `${name}.jsonl`);
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return path;
}
const pathA = fixture("Layout A", [
  ["root", null],
  ["a", "root"],
  ["b", "root"],
  ["c", "root"],
]);
const pathB = fixture("Layout B", [["other", null]]);
const port = 12000 + Math.floor(Math.random() * 1000);
const child = spawnElectron(root, {
  userDataDir: join(home, "electron"),
  port,
  cwd: root,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "",
    ELECTRON_RENDERER_URL: "",
    PIX_HOME: home,
    PIX_PROJECT: project,
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
    ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let stderr = "",
  cdp,
  host;
child.stderr.on("data", (data) => {
  stderr += data;
});
const errors = [];
const send = (method, params) => cdp.send(method, params);
const evaluate = (expression) => cdp.evaluate(expression);
async function until(expression) {
  const deadline = Date.now() + 20000;
  while (!(await evaluate(expression))) {
    if (child.exitCode !== null || Date.now() > deadline)
      throw new Error(`Timed out: ${expression}\n${stderr.slice(-1500)}`);
    await sleep(80);
  }
}
async function screenshot(name) {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 80, y: 100 });
  await sleep(350);
  const result = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(home, `${name}.png`), Buffer.from(result.data, "base64"));
}
async function cards() {
  return evaluate(`Array.from(document.querySelectorAll('.vue-flow__node-prompt')).map(el => {
    const m = new DOMMatrix(getComputedStyle(el).transform);
    const r = el.getBoundingClientRect();
    return { id: el.dataset.id, x: m.m41, y: m.m42, width: el.offsetWidth, height: el.offsetHeight,
      screen: {x:r.x,y:r.y,width:r.width,height:r.height} };
  }).sort((a,b)=>a.id.localeCompare(b.id))`);
}
const geometry = (cards) => cards.map(({ screen, ...card }) => card);
function noOverlap(cards) {
  for (const [i, a] of cards.entries())
    for (const b of cards.slice(i + 1))
      assert.ok(
        a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y,
        `${a.id} overlaps ${b.id}`,
      );
}
async function switchTo(path) {
  // Use the real navigator click handler and backend session.open.
  await evaluate(`(() => { const items=[...document.querySelectorAll('.session-item')];
    const target=items.find(el=>el.textContent.includes(${JSON.stringify(path === pathA ? "Layout A / root" : "Layout B / other")}));
    if (!target) throw new Error('Session row not found'); target.click(); })()`);
  await until(`!__pixTest.state().loading && __pixTest.state().current?.session.path === ${JSON.stringify(path)}`);
  await sleep(650);
}
const report = { home, checks: [], errors };
try {
  let page;
  for (let i = 0; i < 200 && !page; i++) {
    if (child.exitCode !== null) throw new Error(`Electron exited: ${child.exitCode}\n${stderr}`);
    try {
      page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((p) => p.type === "page");
    } catch {}
    if (!page) await sleep(100);
  }
  assert.ok(page, `No Electron page: ${stderr}`);
  cdp = new Cdp(page.webSocketDebuggerUrl, { timeoutMs: 15_000 });
  await cdp.open();
  cdp.on("notification", (message) => {
    if (message.method === "Runtime.exceptionThrown") errors.push(message.params.exceptionDetails.text);
  });
  await send("Runtime.enable");
  await until(`window.__pixTest && !__pixTest.state().loading && __pixTest.state().current`);
  await evaluate(`__pixTest.openSession(${JSON.stringify(pathA)})`);
  await evaluate(
    `if (!document.querySelector('.project-main')) document.querySelector('[data-action="navigator-panel"]').click()`,
  );
  await until(`document.querySelector('.project-main')`);
  await evaluate(
    `if(document.querySelector('.project-main').getAttribute('aria-expanded')==='false') document.querySelector('.project-main').click()`,
  );
  await until(`document.querySelectorAll('.session-item').length===2`);
  console.log("Navigator and real session fixtures ready", home);
  await sleep(1000);
  // Zoom out with a real wheel event until all cards are in the rendered viewport.
  const pane = await evaluate(
    `(()=>{const r=document.querySelector('.session-flow').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`,
  );
  await send("Input.dispatchMouseEvent", { type: "mouseWheel", ...pane, deltaX: 0, deltaY: 350 });
  await sleep(700);
  await until(`document.querySelectorAll('.vue-flow__node-prompt').length===4`);
  const c = (await cards()).find((n) => n.id === "turn:c");
  const point = { x: c.screen.x + 30, y: c.screen.y + 25 };
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 8; i++)
    await send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: point.x + i * 2,
      y: point.y,
      button: "left",
      buttons: 1,
    });
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x + 16,
    y: point.y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  await sleep(500);
  const before = geometry(await cards());
  assert.ok(before.find((n) => n.id === "turn:c").x > c.x + 5, "native drag must move C");
  noOverlap(before);
  await screenshot("01-before-switch");
  for (let i = 0; i < 3; i++) {
    await switchTo(pathB);
    await switchTo(pathA);
    assert.deepEqual(geometry(await cards()), before);
  }
  console.log("Unchanged layout round trips passed");
  report.checks.push("three real navigator round trips preserve all measured node coordinates");
  await screenshot("02-after-three-switches");
  await switchTo(pathB);
  host = await HostClient.connect(JSON.parse(readFileSync(join(home, ".pix", "run", "host.json"), "utf8")), project);
  await host.invoke("session.open", { path: pathA });
  for (let i = 1; i <= 2; i++)
    await host.invoke(
      "agent.control",
      {
        action: "promptAt",
        requestId: randomUUID(),
        nodeId: "turn:a",
        forceFork: true,
        text: `Background child ${i}`,
        provider: "layout-local",
        modelId: "layout",
        thinkingLevel: "off",
      },
      pathA,
    );
  for (let i = 0; i < 200; i++) {
    const s = await host.invoke("session.snapshot", undefined, pathA);
    if (!s.graph.runs.some((r) => r.status === "running")) break;
    await sleep(100);
  }
  assert.equal(
    await evaluate(`__pixTest.state().current.session.path`),
    pathB,
    "background client must not change visible session",
  );
  console.log("Background forks completed");
  await switchTo(pathA);
  await until(`__pixTest.state().current.projection.nodes.length===6`);
  await sleep(700);
  await until(`document.querySelectorAll('.vue-flow__node-prompt').length===6`);
  const after = geometry(await cards());
  noOverlap(after);
  assert.deepEqual(
    after.find((n) => n.id === "turn:c"),
    before.find((n) => n.id === "turn:c"),
    "saved pin must remain unchanged",
  );
  const links = await evaluate(`document.querySelectorAll('.vue-flow__edge-path').length`);
  assert.equal(links, 5);
  await screenshot("03-background-branches");
  await sleep(1200);
  assert.deepEqual(geometry(await cards()), after, "later measurements must not cause another jump");
  for (let i = 0; i < 3; i++) {
    await switchTo(pathB);
    await switchTo(pathA);
    assert.deepEqual(geometry(await cards()), after);
    noOverlap(await cards());
  }
  report.checks.push(
    "two real background forks complete while another session is visible; all six nodes and five edges render without overlap",
  );
  report.checks.push("pin remains fixed and three further navigator round trips preserve the yielded layout");
  await screenshot("04-final-restored");
  report.before = before;
  report.after = after;
  report.links = links;
  assert.deepEqual(errors, []);
  writeFileSync(join(home, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  writeFileSync(join(home, "failure.txt"), `${error.stack}\n${stderr}`);
  if (cdp?.socket.readyState === WebSocket.OPEN) await screenshot("failure").catch(() => {});
  throw error;
} finally {
  await host?.close();
  await cdp?.close();
  server.closeAllConnections();
  server.close();
  child.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => child.once("close", resolve)), sleep(1000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
  child.stderr?.destroy();
  child.unref();
  // Only shut down this test's isolated host, never the user's running app.
  try {
    const admin = await HostClient.open(JSON.parse(readFileSync(join(home, ".pix", "run", "host.json"), "utf8")));
    try {
      await admin.request({ method: "shutdown", install: true });
    } finally {
      await admin.close();
    }
  } catch {}
}
