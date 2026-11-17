// Focused GUI check for the workbench chat panel's history-fill cascade: a
// conversation whose rendered window barely fills a tall panel must page in
// earlier turns WITHOUT unpinning the reader. Automatic fills used to clear
// followingOutput when the list slightly overflowed, leaving the reader
// watching earlier turns while live tool output grew below.
import { once } from "node:events";
import { spawnGuiTest } from "./lib/gui-test-process.mjs";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { electronBinary } from "./lib/electron-binary.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const artifacts = join(root, "artifacts");
const testHome = join(artifacts, "gui-home-chat-cascade");
rmSync(testHome, { recursive: true, force: true });
mkdirSync(join(testHome, ".pix"), { recursive: true });
writeFileSync(join(testHome, ".pix", "gui.settings.json"), JSON.stringify({}));
const agentDir = join(testHome, ".pix", "agent");
const workspace = join(testHome, "workspace");
mkdirSync(workspace, { recursive: true });
writeFileSync(join(workspace, "README.md"), "# Cascade check\n");
mkdirSync(join(agentDir, "extensions"), { recursive: true });
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "canvas-test" }));
// Ultra-short turns: the 40-turn window renders shorter than the tall panel,
// so pageIfUnfilled wants to fill the view while a run streams tools.
writeFileSync(join(agentDir, "extensions", "canvas-test.js"), `
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
export default pi => {
  const faux = fauxProvider({ models: [{ id: "canvas-test", contextWindow: 128000 }] });
  pi.registerProvider(faux.provider);
  const respond = async context => {
    const last = [...context.messages].reverse().find(m => m.role === "user");
    const prompt = JSON.stringify(last?.content ?? "");
    if (prompt.includes("tiny seed")) {
      faux.appendResponses([respond]);
      return fauxAssistantMessage("ok");
    }
    if (prompt.includes("tiny storm")) {
      const results = context.messages.filter(m => m.role === "toolResult");
      if (results.length < 3) {
        faux.appendResponses([respond]);
        return fauxAssistantMessage([fauxToolCall("bash", {
          command: "for i in $(seq 1 80); do printf \\"tick %s padding\\n\\" \\"$i\\"; sleep 0.05; done",
        })], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("done");
    }
    faux.appendResponses([respond]);
    return fauxAssistantMessage("ok");
  };
  faux.setResponses([respond]);
}
`);
const electron = process.env.ELECTRON_BINARY ?? electronBinary(root);
if (!existsSync(electron)) throw new Error("Electron binary not found");

const results = {};
const retry = async (fn, timeout = 15_000) => {
  const start = Date.now();
  let error;
  while (Date.now() - start < timeout) {
    try { return await fn(); } catch (cause) { error = cause; await new Promise(r => setTimeout(r, 150)); }
  }
  throw error;
};

class Cdp {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      message.error ? pending.reject(new Error(message.error.message)) : pending.resolve(message.result);
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails)
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result?.value;
  }
  async close() {
    if (this.socket.readyState >= WebSocket.CLOSING) return;
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 500);
      this.socket.addEventListener("close", () => { clearTimeout(timeout); resolve(); }, { once: true });
      this.socket.close();
    });
  }
}

let stderr = "";
let app;
let desktop;
async function launch() {
  const port = 9900 + Math.floor(Math.random() * 90);
  desktop = spawnGuiTest(electron, [
    "--no-sandbox",
    "--disable-gpu",
    `--user-data-dir=${join(testHome, "electron")}`,
    `--remote-debugging-port=${port}`,
    root,
  ], {
    cwd: root,
    env: { ...process.env, PIX_HOME: testHome, PIX_PROJECT: workspace, PI_OFFLINE: "1" },
    windowsHide: true,
  });
  const { child } = desktop;
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  await once(child, "spawn");
  const cdp = await retry(async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    if (!page) throw new Error("no page target yet");
    const cdp = new Cdp(page.webSocketDebuggerUrl);
    app = { cdp };
    await cdp.open();
    await cdp.send("Runtime.enable");
    return cdp;
  });
  await retry(async () => {
    if (!(await cdp.evaluate(`Boolean(window.__pixTest && document.querySelector(".branch-messages"))`)))
      throw new Error("chat panel not ready");
  });
  // A tall panel makes the short 40-turn window fit inside the view, the
  // exact regime pageIfUnfilled exists for.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 2600, deviceScaleFactor: 1, mobile: false });
  await new Promise(r => setTimeout(r, 300));
  return { cdp };
}

const session = (expression) => `(() => {
  const p = document.querySelector("#app").__vue_app__.config.globalProperties.$pinia;
  const session = p._s.get("session");
  ${expression}
})()`;
const readScroll = (cdp) => cdp.evaluate(`(() => new Promise(resolve => {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const root = document.querySelector(".branch-messages");
    if (!root) return resolve(null);
    resolve({ top: root.scrollTop, height: root.scrollHeight, client: root.clientHeight,
      gap: root.scrollHeight - root.clientHeight - root.scrollTop,
      turns: root.querySelectorAll(".chat-turn").length });
  }));
}))()`);

try {
  app = await launch();
  const { cdp } = app;
  await cdp.evaluate(`window.pix.invoke("agent.control", { action: "newSession" })`);
  await retry(async () => {
    if (!(await cdp.evaluate(session(`return Boolean(session.current)`)))) throw new Error("session not open yet");
  });
  // Seed more than a window, then size the viewport from actual DOM geometry
  // so a 40-turn window must auto-fill. The first prompt retries past the
  // boot race where the faux model config has not landed yet.
  await retry(async () => {
    const ok = await cdp.evaluate(session(`return session.control({ action: "prompt", text: "tiny seed 1" }).catch(() => false)`));
    if (ok === false) throw new Error("model config not ready yet");
  }, 30_000);
  for (let seed = 2; seed <= 45; seed++)
    await cdp.evaluate(session(`return session.control({ action: "prompt", text: "tiny seed ${seed}" })`));
  await retry(async () => {
    const state = await readScroll(cdp);
    if (!state || state.turns < 40) throw new Error("seeds not rendered yet");
  });
  const seeded = await readScroll(cdp);
  if (seeded.turns !== 40) throw new Error(`fixture must start with 40 turns, got ${seeded.turns}`);
  const viewport = await cdp.evaluate(`window.innerHeight`);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1100, height: Math.ceil(viewport - seeded.client + seeded.height + 80), deviceScaleFactor: 1, mobile: false,
  });
  // Re-select the tip to restore its 40-turn window and exercise the fill
  // path with real layout, rather than assuming a fixed viewport is tall enough.
  const selection = await cdp.evaluate(session(`return {
    first: session.current.projection.nodes[0].id,
    tip: session.current.projection.activeNodeId,
  }`));
  await cdp.evaluate(session(`return session.selectNode(${JSON.stringify(selection.first)})`));
  await cdp.evaluate(session(`return session.selectNode(${JSON.stringify(selection.tip)})`));
  const before = await retry(async () => {
    const state = await readScroll(cdp);
    if (state.turns !== 45) throw new Error(`automatic fill did not load the remaining history: ${state.turns}`);
    if (state.gap >= 48) throw new Error(`automatic fill lost the bottom: ${state.gap}px`);
    return state;
  });

  await cdp.evaluate(session(`void session.control({ action: "prompt", text: "tiny storm" })`));
  const samples = [];
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 120));
    const state = await readScroll(cdp);
    if (state) samples.push(state);
    if (!(await cdp.evaluate(session(`return session.current?.runtime.isStreaming`)))) break;
  }
  const settled = await retry(async () => {
    if (await cdp.evaluate(session(`return session.current?.runtime.isStreaming`))) throw new Error("storm still streaming");
    const state = await readScroll(cdp);
    if (state.gap >= 48) throw new Error("settling: follow has not re-pinned yet");
    return state;
  });
  if (samples.length < 10) throw new Error(`too few samples: ${samples.length}`);
  // The reader started pinned at the (only) bottom. Auto-filling earlier
  // turns is fine; unpinning following while live output streams is the bug.
  const stranded = samples.filter(s => s.gap >= 200 && s.top < s.height * 0.3);
  if (stranded.length) {
    const worst = stranded.reduce((a, b) => (b.top / b.height < a.top / a.height ? b : a));
    console.error("samples:", JSON.stringify(samples.filter((s, i) => i % 3 === 0 || s.top < s.height * 0.3).slice(0, 30)));
    throw new Error(`auto fill unpinned the reader onto the earliest turns: ${stranded.length}/${samples.length} samples near the top (top ${Math.round(worst.top)} of ${Math.round(worst.height)})`);
  }
  results.cascadeKeepsReaderPinned = {
    samples: samples.length,
    automaticTurnsAdded: before.turns - seeded.turns,
    turnsBefore: before.turns,
    turnsAfter: settled.turns,
    heightGrewTo: Math.round(settled.height),
    finalBottomGap: Math.round(settled.gap),
  };
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  // Stop the desktop even if launch or the debugger connection failed.
  try { await desktop?.stop(); }
  finally { await app?.cdp.close(); }
}
if (process.exitCode) {
  console.error(`cascade check failed${stderr ? `\nstderr tail:\n${stderr.slice(-2000)}` : ""}`);
} else {
  console.log(`cascade check passed: ${JSON.stringify(results)}`);
}
