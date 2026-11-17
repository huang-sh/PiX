// Focused GUI check for the workbench chat panel (BranchContextPanel): while
// the latest turn's agent streams continuous tool updates, a reader pinned to
// the bottom must stay there — tool-status growth must never strand the view
// at the earliest turns or force-unpin following. Also verifies a reader who
// scrolled up is left alone. Reproduces the "scrollbar jumps to the earliest
// turn during tool updates" report.
import { once } from "node:events";
import { spawnGuiTest } from "./lib/gui-test-process.mjs";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { electronBinary } from "./lib/electron-binary.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const artifacts = join(root, "artifacts");
const testHome = join(artifacts, "gui-home-chat-scroll");
rmSync(testHome, { recursive: true, force: true });
mkdirSync(join(testHome, ".pix"), { recursive: true });
writeFileSync(join(testHome, ".pix", "gui.settings.json"), JSON.stringify({}));
const agentDir = join(testHome, ".pix", "agent");
const workspace = join(testHome, "workspace");
mkdirSync(workspace, { recursive: true });
writeFileSync(join(workspace, "README.md"), "# Chat scroll check\n");
mkdirSync(join(agentDir, "extensions"), { recursive: true });
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "canvas-test" }));
// A no-op tool the faux provider can call hundreds of times: every round is a
// tool start/status/end triple on the live activity, the exact shape of the
// report (tool state and messages updating continuously).
writeFileSync(join(agentDir, "extensions", "canvas-test.js"), `
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
export default pi => {
  const faux = fauxProvider({ models: [{ id: "canvas-test", contextWindow: 128000 }] });
  pi.registerProvider(faux.provider);
  pi.registerTool({
    name: "storm_tick",
    label: "storm_tick",
    description: "Returns a fixed status payload.",
    parameters: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
    async execute(_id, params) {
      return { content: [{ type: "text", text: "tick " + params.n + " status payload " + "x".repeat(120) }], details: {} };
    },
  });
  const respond = async context => {
    const last = [...context.messages].reverse().find(m => m.role === "user");
    const prompt = JSON.stringify(last?.content ?? "");
    if (prompt.includes("chat seed")) {
      faux.appendResponses([respond]);
      return fauxAssistantMessage("Seeded turn.\\n" + "history padding line\\n".repeat(6));
    }
    if (prompt.includes("chat storm")) {
      const lastUser = context.messages.map(m => m.role).lastIndexOf("user");
      const results = context.messages.filter((m, i) => m.role === "toolResult" && i > lastUser);
      if (results.length < 3) {
        faux.appendResponses([respond]);
        return fauxAssistantMessage([fauxToolCall("bash", {
          command: "for i in $(seq 1 100); do printf \\"tick %s padding-padding\\n\\" \\"$i\\"; sleep 0.05; done",
        })], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("Storm finished.\\n" + "final answer padding\\n".repeat(40));
    }
    faux.appendResponses([respond]);
    return fauxAssistantMessage("Graph task completed.");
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
  // Wide enough that the chat splitter — primary column plus a pinned one —
  // stays on screen beside the canvas, so synthetic wheel input can reach
  // the transcript instead of the graph pane.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 2300, height: 1400, deviceScaleFactor: 1, mobile: false });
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
    resolve({
      top: root.scrollTop,
      height: root.scrollHeight,
      client: root.clientHeight,
      gap: root.scrollHeight - root.clientHeight - root.scrollTop,
      turns: root.querySelectorAll(".chat-turn").length,
      tag: (root.dataset.scrollTag === undefined
        ? (root.dataset.scrollTag = String(Math.random()))
        : root.dataset.scrollTag),
    });
  }));
}))()`);

try {
  app = await launch();
  const { cdp } = app;

  // A long conversation first: many turns, then the measured storm. The first
  // prompt retries past the boot race where the faux model config has not
  // landed yet.
  await retry(async () => {
    await cdp.evaluate(`window.pix.invoke("agent.control", { action: "newSession" })`);
    const ok = await cdp.evaluate(session(`return session.control({ action: "prompt", text: "chat seed 1" }).catch(() => false)`));
    if (ok === false) throw new Error("model config not ready yet");
  }, 60_000);
  for (let seed = 2; seed <= 60; seed++)
    await cdp.evaluate(session(`return session.control({ action: "prompt", text: "chat seed ${seed}" })`));
  await retry(async () => {
    const state = await readScroll(cdp);
    if (!state || state.turns < 40) throw new Error("seeded turns not rendered yet");
  });

  // In-page recorder: dump scroll events with geometry on failure.
  await cdp.evaluate(`(() => {
    const root = document.querySelector(".branch-messages");
    window.__scrollLog = [];
    root.addEventListener("scroll", () => {
      window.__scrollLog.push({ t: performance.now(), top: root.scrollTop,
        height: root.scrollHeight, client: root.clientHeight });
      if (window.__scrollLog.length > 400) window.__scrollLog.shift();
    });
    window.__topSets = [];
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    Object.defineProperty(root, "scrollTop", {
      get() { return descriptor.get.call(this); },
      set(value) {
        if (value < 96 && this.scrollHeight - this.clientHeight > 96)
          window.__topSets.push({ value, stack: new Error().stack?.split("\\n").slice(1, 6).join(" | ") });
        descriptor.set.call(this, value);
      },
      configurable: true,
    });
    window.__emptyWindows = 0;
    const p = document.querySelector("#app").__vue_app__.config.globalProperties.$pinia;
    const session = p._s.get("session");
    const original = session.messageWindowFor.bind(session);
    session.messageWindowFor = (id, limit) => {
      const result = original(id, limit);
      if (!result.messages.length && session.current?.entries.length) window.__emptyWindows++;
      return result;
    };
    // Per-frame recorder: CDP polling cannot see between-pulse frames, so the
    // page itself tracks every animated frame of every mounted chat column.
    window.__recording = true;
    window.__runs = [];
    window.__remounts = [];
    window.__autoPages = [];
    document.querySelectorAll(".branch-messages").forEach(node => { node.dataset.recorderSeen = "1"; });
    const panels = new Map(); // scrollTag → per-panel tracker
    const ensurePanel = (node) => {
      const elId = String(node.__recorderId ??= Math.random());
      const tag = node.dataset.scrollTag ?? (node.dataset.scrollTag = String(Math.random()));
      if (node.dataset.elId === undefined) node.dataset.elId = elId;
      else if (node.dataset.elId !== elId) window.__remounts.push({ t: performance.now(), kind: "element-replaced" });
      if (!panels.has(elId)) panels.set(elId, { node, lastTurns: node.querySelectorAll(".chat-turn").length, run: null, clearFrames: 0, tag });
      const panel = panels.get(elId);
      if (panel.tag !== tag) { window.__remounts.push({ t: performance.now(), kind: "dataset-wiped", from: panel.tag.slice(0, 6), to: tag.slice(0, 6) }); panel.tag = tag; }
      return panel;
    };
    const frame = () => {
      if (!window.__recording) return;
      // Sample AFTER the frame's rendering steps (including follow pins the
      // panel queues from resize observers): rAF callbacks run before those,
      // so a rAF-phase read would report pre-pin geometry the user never
      // sees painted.
      requestAnimationFrame(() => setTimeout(() => {
      if (!window.__recording) return;
      // Read the actual run state from the first recorded frame, including
      // the pinned column's mount, rather than starting after profiling.
      const streaming = Boolean(session.current?.runtime.isStreaming);
      for (const node of document.querySelectorAll(".branch-messages")) {
        if (!node.dataset.recorderSeen) {
          node.dataset.recorderSeen = "1";
          window.__remounts.push({ t: performance.now(), kind: node.dataset.panelKind ?? "unknown" });
        }
        const panel = ensurePanel(node);
        const tag = node.dataset.scrollTag;
        const turns = node.querySelectorAll(".chat-turn").length;
        if (turns - panel.lastTurns > 40) window.__autoPages.push({ t: performance.now(), panel: tag.slice(0, 6), from: panel.lastTurns, to: turns });
        panel.lastTurns = turns;
        const height = node.scrollHeight, client = node.clientHeight, top = node.scrollTop;
        const overflow = height - client, gap = overflow - top;
        const topFrame = overflow > 96 && top <= 96;
        const anomaly = (gap >= 150 || topFrame) && !window.__holdUser;
        const kind = node.dataset.panelKind ?? "primary";
        if (anomaly) {
          if (!panel.run) { panel.run = { kind: topFrame ? "top" : "gap", settle: !streaming, panel: (node.dataset.panelKind ?? "primary") + ":" + tag.slice(0, 6), tStart: performance.now(), frames: [], maxGap: 0, minTop: Infinity };
            window.__runs.push(panel.run); if (window.__runs.length > 24) window.__runs.shift(); }
          if (streaming) panel.run.settle = false;
          panel.clearFrames = 0;
          panel.run.maxGap = Math.max(panel.run.maxGap, gap);
          panel.run.minTop = Math.min(panel.run.minTop, top);
          panel.run.tEnd = performance.now();
          if (panel.run.frames.length < 40 || gap >= panel.run.maxGap - 1)
            panel.run.frames.push({ t: Math.round(performance.now()), top: Math.round(top), height: Math.round(height),
              client, gap: Math.round(gap), turns });
        } else if (panel.run) {
          if (++panel.clearFrames >= 3) { panel.run.durationMs = performance.now() - panel.run.tStart; panel.run = null; }
        }
      }
      requestAnimationFrame(frame);
      }, 0));
    };
    requestAnimationFrame(frame);
  })()`);
  const before = await readScroll(cdp);

  await cdp.evaluate(session(`void session.control({ action: "prompt", text: "chat storm" })`));
  if (process.env.CHAT_SCROLL_PINNED !== "0") {
  // A deliberate upward reader must keep their place while the same run
  // streams, and returning to the bottom must resume following. The page
  // recorder suspends gap verdicts while the reader deliberately holds a
  // history position, so only genuine stranding can fail the run.
  await new Promise(r => setTimeout(r, 6000));
  await cdp.evaluate(`window.__holdUser = true`);
  // Keep the transcript on screen: a wide restored chat splitter can push
  // the columns past the viewport edge, where synthetic wheel input would
  // land on the graph pane instead.
  await cdp.evaluate(`(() => {
    const p = document.querySelector("#app").__vue_app__.config.globalProperties.$pinia;
    const layout = p._s.get("layout");
    layout.layout.widths.chat = Math.min(layout.layout.widths.chat, 860);
    void layout.save();
  })()`);
  await new Promise(r => setTimeout(r, 400));
  // Synthetic input: CDP wheel events hit-test the viewport and the restored
  // layout can park the splitter off screen; dispatching on the element
  // reaches the same passive handler the browser would.
  const held = await retry(async () => {
    const state = await cdp.evaluate(`(() => {
      const root = document.querySelector(".branch-messages");
      root.dispatchEvent(new WheelEvent("wheel", { deltaY: -700, bubbles: true }));
      root.scrollTop = Math.max(0, root.scrollHeight - root.clientHeight - 600);
      root.dispatchEvent(new Event("scroll"));
      return { top: root.scrollTop, gap: root.scrollHeight - root.clientHeight - root.scrollTop };
    })()`);
    if (!state || state.gap < 250)
      throw new Error("wheel up did not take hold: " + JSON.stringify(state));
    return state;
  });
  await new Promise(r => setTimeout(r, 900));
  const stillHeld = await readScroll(cdp);
  if (Math.abs(stillHeld.top - held.top) > 80 || stillHeld.gap < 100)
    throw new Error(`tool updates repinned an upward reader: ${Math.round(held.top)} → ${Math.round(stillHeld.top)} (gap ${Math.round(stillHeld.gap)})`);
  await cdp.evaluate(`window.__holdUser = false`);
  await cdp.evaluate(`(() => {
    const root = document.querySelector(".branch-messages");
    root.scrollTop = root.scrollHeight;
    root.dispatchEvent(new Event("scroll"));
  })()`);
  await retry(async () => {
    const state = await readScroll(cdp);
    if (state.gap >= 48) throw new Error("bottom return did not resume following");
  });
  results.upwardReaderKeepsPlace = Math.round(stillHeld.top);

  // The canvas agent panel: pin the running node into a chat column while
  // its tools stream — the reading-position save/restore path only engages
  // for pinned columns, so the storm must run against one. CPU profiling and
  // long-task capture bracket the first mount so the blocking cost is
  // attributable, not guessed.
  await retry(async () => {
    const node = await cdp.evaluate(session(`return session.current?.graph?.runs.find(r => r.status === "running")?.nodeId ?? session.current?.projection?.activeNodeId`));
    if (!node) throw new Error("running node not visible yet");
    await cdp.evaluate(`(() => {
      window.__longTasks = [];
      new PerformanceObserver(list => {
        for (const entry of list.getEntries())
          window.__longTasks.push({ t: Math.round(entry.startTime), ms: Math.round(entry.duration) });
      }).observe({ entryTypes: ["longtask"] });
    })()`);
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 1000 });
    await cdp.send("Profiler.start");
    await cdp.evaluate(`(() => {
      const p = document.querySelector("#app").__vue_app__.config.globalProperties.$pinia;
      void p._s.get("layout").openChatColumn(${JSON.stringify(node)});
    })()`);
    await new Promise(r => setTimeout(r, 2500));
    const profile = await cdp.send("Profiler.stop");
    const longTasks = await cdp.evaluate(`window.__longTasks || []`);
    console.log("pinned-mount long tasks (>=50ms):", JSON.stringify(longTasks.filter(task => task.ms >= 50)));
    // Aggregate self time by script/function for the heaviest frames.
    const nodes = new Map(profile.profile.nodes.map(node => [node.id, node]));
    const self = new Map();
    const deltas = profile.profile.timeDeltas ?? [];
    const samples = profile.profile.samples ?? [];
    for (let i = 0; i < samples.length; i++) {
      const frame = nodes.get(samples[i])?.callFrame;
      if (!frame) continue;
      const key = `${(frame.url || "(inline)").split("/").pop()}:${frame.functionName || "(anonymous)"}`;
      self.set(key, (self.get(key) ?? 0) + (deltas[i] ?? 0));
    }
    const top = [...self.entries()].filter(([, us]) => us > 8000)
      .sort((a, b) => b[1] - a[1]).slice(0, 14)
      .map(([key, us]) => `${key} ${(us / 1000).toFixed(1)}ms`);
    console.log("self-time top:\n  " + top.join("\n  "));
    await new Promise(r => setTimeout(r, 400));
    await cdp.evaluate(`(() => {
      document.querySelectorAll(".branch-messages").forEach((n, i) => {
        n.dataset.panelKind = i === 0 ? "primary" : "pinned";
        n.dataset.recorderSeen = "1";
      });
      window.__remounts = [];
    })()`);
  });
  }
  const samples = [];
  const deadline = Date.now() + 70_000;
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
  // Let open anomaly runs close naturally before the assertions read them.
  await new Promise(r => setTimeout(r, 600));
  await cdp.evaluate(`window.__recording = false; window.__holdUser = false`);
  if (samples.length < 10) {
    const last = await cdp.evaluate(session(`return (() => { const m = session.current?.projection.messages.at(-1); return m && [m.role, (m.text || "").slice(0, 80)]; })()`));
    throw new Error(`too few samples: ${samples.length}; last=${JSON.stringify(last)}`);
  }
  // Per-frame verdicts: any single frame at the earliest turns, any earlier
  // page loaded, any remount, or any off-bottom run lasting past the
  // perception threshold fails the run — not just the final settled state.
  const runs = await cdp.evaluate(`window.__runs || []`);
  { const fd = await cdp.evaluate(`globalThis.__fd || []`);
    const wr = runs.reduce((a, b) => ((b.durationMs ?? 0) > (a?.durationMs ?? 0) ? b : a), undefined);
    if (wr) console.error("fd window:", JSON.stringify(fd.filter(e => e.t >= wr.tStart - 600 && e.t <= (wr.tEnd ?? wr.tStart) + 150).slice(-40), null, 0), JSON.stringify(wr.panel)); }
  const remounts = await cdp.evaluate(`window.__remounts || []`);
  const autoPages = await cdp.evaluate(`window.__autoPages || []`);
  const emptyWindows = await cdp.evaluate(`window.__emptyWindows || 0`);
  const topRuns = runs.filter(run => run.kind === "top");
  const heldGapRuns = runs.filter(run => run.kind === "gap" && !run.settle && (run.durationMs ?? 1e9) >= 150);
  const dump = JSON.stringify({ runs: runs.slice(-8), autoPages, remounts, emptyWindows }, null, 1);
  if (emptyWindows) { console.error(`empty history windows: ${emptyWindows}`); console.error(dump); throw new Error(`history window went empty ${emptyWindows}× while entries existed`); }
  if (remounts.length) { console.error(dump); throw new Error(`scroll root remounted ${remounts.length}×`); }
  if (autoPages.length) { console.error(dump); throw new Error(`earlier pages auto-loaded ${autoPages.length}×: ${JSON.stringify(autoPages)}`); }
  if (topRuns.length) { console.error(dump); throw new Error(`view jumped to the earliest turns on ${topRuns.length} runs`); }
  if (heldGapRuns.length) {
    console.error(dump);
    throw new Error(`pinned reader off the bottom for ≥150ms ${heldGapRuns.length}×: ${JSON.stringify(heldGapRuns.map(r => [Math.round(r.durationMs), Math.round(r.maxGap)]))}`);
  }
  if (settled.gap >= 48 || settled.top < settled.height * 0.3)
    throw new Error(`storm finished away from the bottom: top ${Math.round(settled.top)} of ${Math.round(settled.height)} (gap ${Math.round(settled.gap)})`);
  const topSets = await cdp.evaluate(`window.__topSets || []`);
  if (topSets.length) console.error("scrollTop-to-top sets:", JSON.stringify(topSets.slice(-6), null, 1));
  const settleGaps = runs.filter(run => run.kind === "gap" && run.settle);
  results.pinnedReaderFollowsToolUpdates = {
    samples: samples.length,
    streamingGapRuns: heldGapRuns.length,
    settleGapRuns: settleGaps.length,
    worstSettleGapMs: settleGaps.length ? Math.round(Math.max(...settleGaps.map(r => r.durationMs ?? 0))) : 0,
    worstTransientGapPx: runs.length ? Math.round(Math.max(...runs.map(r => r.maxGap))) : 0,
    worstTransientMs: runs.length ? Math.round(Math.max(...runs.map(r => r.durationMs ?? 0))) : 0,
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
  console.error(`chat scroll check failed${stderr ? `\nstderr tail:\n${stderr.slice(-2000)}` : ""}`);
} else {
  console.log(`chat scroll check passed: ${JSON.stringify(results)}`);
}
