import { launchElectron } from "./lib/gui-electron.mjs";
// Focused GUI check for the floating Pixie sprite: boot presence above the
// graph controls, greeting→idle and the card-summon wave, click toggling,
// drag pinning without accidental card opens, the cancelled-drag click guard,
// static posters under emulated prefers-reduced-motion, the settings toggle
// hiding/restoring the sprite, the right-click function menu (open, settings
// jump, hide entry), and a pinned position surviving a restart via the
// layout state, workbench modes, chat width persistence, and Markdown links opening Tools.
import { Cdp } from "./lib/gui-cdp.mjs";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { electronBinary } from "./lib/electron-binary.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const artifacts = join(root, "artifacts");
const testHome = join(artifacts, "gui-home-pixie");
rmSync(testHome, { recursive: true, force: true });
mkdirSync(join(testHome, ".pix"), { recursive: true });
writeFileSync(join(testHome, ".pix", "gui.settings.json"), JSON.stringify({}));
const agentDir = join(testHome, ".pix", "agent");
const canvasWorkspace = join(testHome, "workspace");
mkdirSync(canvasWorkspace, { recursive: true });
writeFileSync(join(canvasWorkspace, "README.md"), "# Pixie link preview\n");
mkdirSync(join(agentDir, "extensions"), { recursive: true });
writeFileSync(
  join(agentDir, "settings.json"),
  JSON.stringify({ defaultProvider: "faux", defaultModel: "canvas-test", conversationArchive: { enabled: false } }),
);
// A real model/tool loop, entirely offline: Pixie controls the actual renderer,
// while graph agents answer normally through their own runtime instances.
writeFileSync(
  join(agentDir, "extensions", "canvas-test.js"),
  `
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
export default pi => {
  const faux = fauxProvider({ models: [{ id: "canvas-test", contextWindow: 128000 }] });
  pi.registerProvider(faux.provider);
  let stage = 0, attempts = 0;
  const respond = async context => {
    const user = context.messages.find(message => message.role === "user");
    if (!JSON.stringify(user).includes("Pixie canvas integration")) {
      faux.appendResponses([respond]);
      return fauxAssistantMessage("Graph task completed.");
    }
    if (++attempts > 60) throw new Error("Canvas integration did not complete");
    const last = [...context.messages].reverse().find(message => message.role === "toolResult");
    if (last?.isError) return fauxAssistantMessage("Canvas tool failed: " + JSON.stringify(last));
    const state = last ? JSON.parse(last.content.find(part => part.type === "text").text) : undefined;
    if (stage === 0 || stage === 1) {
      const name = stage++ === 0 ? 'canvas-editing' : 'canvas-view';
      faux.appendResponses([respond]);
      return fauxAssistantMessage([fauxToolCall('canvas_skill', { name })], { stopReason: 'toolUse' });
    }
    const call = command => {
      faux.appendResponses([respond]);
      return fauxAssistantMessage([fauxToolCall("canvas_" + command.action.replace(/[A-Z]/g, c => "_" + c.toLowerCase()), Object.fromEntries(Object.entries(command).filter(([key]) => key !== "action")))], { stopReason: "toolUse" });
    };
    if (stage === 2) { stage++; return call({ action: "inspect" }); }
    if (stage === 3) { stage++; return call({ action: "newSession", context: state.context }); }
    if (stage === 4) { stage++; return call({ action: "send", context: state.context, nodeId: null, text: "Canvas root", provider: "faux", modelId: "canvas-test" }); }
    if (stage >= 5 && stage <= 7) {
      const needed = stage - 4;
      if (state.totalNodes === undefined || state.totalNodes < needed || state.runs?.some(run => run.status === "running")) {
        await new Promise(resolve => setTimeout(resolve, 100));
        return call({ action: "inspect" });
      }
      const root = state.nodes.find(node => !node.parentId);
      if (stage === 7) { stage++; return call({ action: "label", context: state.context, nodeId: root.id, text: "Created by Pixie" }); }
      stage++;
      return call({ action: "send", context: state.context, nodeId: root.id, text: "Canvas branch " + (stage - 5), provider: "faux", modelId: "canvas-test" });
    }
    return fauxAssistantMessage("Canvas integration complete.\\n\\n[Readme](README.md)\\n\\n[Website](https://example.com)");
  };
  faux.setResponses([respond]);
}
`,
);
const electron = process.env.ELECTRON_BINARY ?? electronBinary(root);
if (!existsSync(electron)) throw new Error("Electron binary not found");

const results = {};
const retry = async (fn, timeout = 15_000) => {
  const start = Date.now();
  let error;
  while (Date.now() - start < timeout) {
    try {
      return await fn();
    } catch (cause) {
      error = cause;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw error;
};

class PixieCdp extends Cdp {
  async mouse(type, x, y, extra = {}) {
    await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", pointerType: "mouse", ...extra });
  }
  // A plain press+release hit-tests but targets <html> for the click; the
  // move first is what makes Chromium synthesize the click on the element.
  async click(x, y) {
    await this.mouse("mouseMoved", x, y);
    await this.mouse("mousePressed", x, y, { clickCount: 1 });
    await this.mouse("mouseReleased", x, y, { clickCount: 1 });
  }
  async rightClick(x, y) {
    await this.mouse("mouseMoved", x, y);
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "right",
      pointerType: "mouse",
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "right",
      pointerType: "mouse",
      clickCount: 1,
    });
  }
  async shot(name) {
    await this.screenshot(join(artifacts, name));
  }
}

let stderr = "";
async function launch() {
  const port = 9900 + Math.floor(Math.random() * 90);
  const { child, stop } = launchElectron(root, {
    userDataDir: join(testHome, "electron"),
    port,
    binary: electron,
    cwd: root,
    env: { ...process.env, PIX_HOME: testHome, PIX_PROJECT: canvasWorkspace, PI_OFFLINE: "1" },
    windowsHide: true,
  });
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  try {
    const cdp = await retry(async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (!page) throw new Error("no page target yet");
      const cdp = new PixieCdp(page.webSocketDebuggerUrl);
      await cdp.open();
      await cdp.send("Runtime.enable");
      await cdp.send("Page.enable");
      return cdp;
    });
    await retry(async () => {
      if (!(await cdp.evaluate(`Boolean(window.__pixTest && document.querySelector("[data-pixie-sprite]"))`)))
        throw new Error("sprite not ready");
    });
    return { child, cdp, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

const spriteRect = (cdp) =>
  cdp.evaluate(`(() => {
  const el = document.querySelector("[data-pixie-sprite]");
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, right: window.innerWidth - r.right, bottom: window.innerHeight - r.bottom };
})()`);
const spriteSrc = (cdp) => cdp.evaluate(`document.querySelector("[data-pixie-sprite] img")?.getAttribute("src")`);
const cardVisible = (cdp) => cdp.evaluate(`document.querySelector("[data-pixie-card]")?.checkVisibility() === true`);
const previewToggle = '[data-action="pixie-toggle-preview"]';
const previewIs = (cdp, open) =>
  cdp.evaluate(`(() => {
  const button = document.querySelector('${previewToggle}');
  const paintedNodes = [...document.querySelectorAll('#graph-panel .prompt-node')]
    .some(node => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
  return button?.getAttribute('aria-controls') === 'graph-panel' && button.getAttribute('aria-expanded') === '${open}'
    && (document.querySelector('[data-pixie-preview]')?.checkVisibility() === true) === ${open}
    && (document.querySelector('[data-action="chat-panel"]')?.checkVisibility() === true) === ${open}
    && (${open} || !paintedNodes);
})()`);
async function clickPreviewToggle(cdp) {
  const button = await retry(async () => {
    const point = await cdp.evaluate(`(() => {
      const button = document.querySelector('${previewToggle}');
      if (!button?.checkVisibility()) return null;
      const rect = button.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      return button.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
    if (!point) throw new Error("Canvas preview toggle is not reachable");
    return point;
  });
  await cdp.click(button.x, button.y);
}
const cardRect = (cdp) =>
  cdp.evaluate(`(() => {
  const r = document.querySelector('[data-pixie-card]').getBoundingClientRect();
  return { left:r.left, top:r.top, width:r.width, height:r.height, right:r.right, bottom:r.bottom };
})()`);
const pixieColumns = (cdp) =>
  cdp.evaluate(`(() => {
  const panels = {
    activity: '.activity-bar', conversations: '#pixie-session-panel', chat: '#pixie-chat-panel',
    graph: '[data-pixie-preview]', tools: '#content-panel',
  };
  const bounds = panel => {
    if (!panel) return { left: 0, right: 0, top: 0, bottom: 0, width: 0, visible: false };
    const { left, right, top, bottom, width } = panel.getBoundingClientRect();
    return { left, right, top, bottom, width, visible: panel.checkVisibility() };
  };
  const chat = document.querySelector(panels.chat);
  const card = chat.querySelector('[data-pixie-tasks]');
  const tools = document.querySelector(panels.tools);
  const toolsAnimating = tools.getAnimations().some(animation => animation.pending || animation.playState === 'running');
  const toolsOpacity = Number(getComputedStyle(tools.querySelector('.tool-panel')).opacity);
  return { viewport: innerWidth, toolsOpacity, toolsAnimating, card: card && bounds(card),
    projectBrowserVisible: document.querySelector('#navigator-panel')?.checkVisibility() === true,
    ...Object.fromEntries(Object.entries(panels).map(([name, selector]) => [name, bounds(document.querySelector(selector))])) };
})()`);
const canvasWidths = (cdp) =>
  cdp.evaluate(`['#navigator-panel', '#graph-panel', '#chat-panel', '#content-panel']
  .map(selector => document.querySelector(selector).getBoundingClientRect().width)`);
const setTools = (cdp, open) =>
  cdp.evaluate(`(() => {
  const button = document.querySelector('[data-action="tool-panel"]');
  if ((button.getAttribute('aria-expanded') === 'true') !== ${open}) button.click();
})()`);
async function expectPrimaryChat(cdp, viewport, toolsOpen, previewOpen = true) {
  await setTools(cdp, toolsOpen);
  return retry(async () => {
    const columns = await pixieColumns(cdp);
    const { activity, conversations, chat, graph, tools } = columns;
    const ordered = [activity, conversations, chat, ...(previewOpen ? [graph] : []), ...(toolsOpen ? [tools] : [])];
    if (
      columns.viewport !== viewport ||
      columns.projectBrowserVisible ||
      graph.visible !== previewOpen ||
      !(await previewIs(cdp, previewOpen)) ||
      (previewOpen && (Math.abs(graph.left - chat.right) > 2 || chat.width <= graph.width || graph.width < 259)) ||
      columns.toolsAnimating ||
      chat.width < 389 ||
      (toolsOpen ? tools.width < 219 || columns.toolsOpacity < 0.99 : tools.width > 1) ||
      !ordered.every(
        (region, index) =>
          region.visible &&
          region.width > 0 &&
          region.right <= viewport + 1 &&
          (!index || region.left >= ordered[index - 1].right - 1),
      )
    )
      throw new Error(`Pixie chat did not have the primary column: ${JSON.stringify(columns)}`);
    return columns;
  });
}
async function checkFloatingTaskList(cdp, baseline) {
  const selector = '[data-action="pixie-tasks"]';
  const button = await cdp.evaluate(`(() => {
    const rect = document.querySelector('${selector}').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  if (baseline.card?.visible) throw new Error("An empty task list opened automatically");
  await cdp.click(button.x, button.y);
  await retry(async () => {
    const { card, chat, graph } = await pixieColumns(cdp);
    const inset = card && chat.right - card.right;
    if (
      !card?.visible ||
      card.width < 100 ||
      card.width > 280 ||
      inset < 1 ||
      inset > 32 ||
      card.left < chat.left ||
      card.top - chat.top < 1 ||
      card.top - chat.top > 96 ||
      card.bottom > chat.bottom + 1 ||
      Math.abs(chat.width - baseline.chat.width) > 2 ||
      Math.abs(graph.width - baseline.graph.width) > 2 ||
      Math.abs(graph.left - baseline.graph.left) > 2 ||
      (await cdp.evaluate(`document.querySelector('${selector}').getAttribute('aria-expanded')`)) !== "true"
    )
      throw new Error(
        `The task list did not float at the top right of Pixie chat: ${JSON.stringify({
          card,
          chat,
          graph,
          beforeChat: baseline.chat.width,
          beforeGraph: baseline.graph.width,
        })}`,
      );
  });
  await cdp.evaluate(`document.querySelector('${selector}').focus()`);
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await retry(async () => {
    if (
      !(await cdp.evaluate(`Boolean(document.querySelector('[data-mode="pixie"]')
      && document.querySelector('${selector}').getAttribute('aria-expanded') === 'false')`))
    )
      throw new Error("Escape did not close the task list while keeping Pixie mode open");
  });
  await cdp.click(button.x, button.y);
  await retry(async () => {
    if (!(await pixieColumns(cdp)).card?.visible) throw new Error("The Tasks button did not reopen its card");
  });
  await cdp.click(button.x, button.y);
  await retry(async () => {
    if ((await pixieColumns(cdp)).card?.visible) throw new Error("The Tasks button did not close its card");
  });
}
const spriteCenter = (cdp) =>
  cdp.evaluate(`(() => {
  const r = document.querySelector("[data-pixie-sprite]").getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`);
// Opens Settings on the Pixie category and returns the sprite toggle's center.
const openSpriteToggle = async (cdp) => {
  await cdp.evaluate(`window.__pixTest.settings()`);
  await retry(async () => {
    if (!(await cdp.evaluate(`Boolean(document.querySelector('[data-settings-category="pixie"]'))`)))
      throw new Error("pixie settings category missing");
  });
  await cdp.evaluate(`document.querySelector('[data-settings-category="pixie"]').click()`);
  await retry(async () => {
    if (!(await cdp.evaluate(`Boolean(document.querySelector('[data-setting-path="pixie.sprite"] [role=switch]'))`)))
      throw new Error("sprite toggle row missing");
  });
  return cdp.evaluate(`(() => {
    const r = document.querySelector('[data-setting-path="pixie.sprite"] [role=switch]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
};

let first;
try {
  first = await launch();
  const { cdp } = first;

  // Boot: clear of the graph controls, real decode, then the greeting hands
  // back to idle.
  const initial = await retry(async () => {
    const rect = await spriteRect(cdp);
    if (!rect) throw new Error("sprite missing");
    return rect;
  });
  if (initial.right > 40 || initial.bottom < 62 || initial.bottom > 90 || Math.round(initial.width) !== 96)
    throw new Error(`sprite not parked above the graph controls: ${JSON.stringify(initial)}`);
  results.defaultCorner = true;
  if (
    !(await cdp.evaluate(`(() => new Promise(resolve => {
    const img = document.querySelector("[data-pixie-sprite] img");
    const done = () => resolve(img.complete && img.naturalWidth === 256);
    if (img.complete) done(); else { img.onload = done; img.onerror = done; setTimeout(done, 3000); }
  }))()`))
  )
    throw new Error("sprite webp did not decode");
  results.decodedWebp = true;
  await retry(async () => {
    if (!(await spriteSrc(cdp)).endsWith("idle.webp")) throw new Error("greeting still playing");
  }, 12_000);
  results.settlesToIdle = true;
  await cdp.shot("gui-pixie-idle.png");

  // A click opens the card and summons a wave; the next click collapses it.
  const canvasBeforePixie = await canvasWidths(cdp);
  const center = await spriteCenter(cdp);
  await cdp.click(center.x, center.y);
  await retry(async () => {
    if (!(await cardVisible(cdp))) throw new Error("card did not open");
  });
  results.clickOpensCard = true;
  if (!(await spriteSrc(cdp)).endsWith("wave.webp")) throw new Error(`no wave on summon: ${await spriteSrc(cdp)}`);
  results.summonWaves = true;
  await cdp.shot("gui-pixie-wave.png");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 850,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const chatOnly = await expectPrimaryChat(cdp, 1600, false, false);
  results.previewDefaultsClosed = true;
  const footer = await cdp.evaluate(`(() => {
    const composer = document.querySelector('[data-pixie-card] .prompt-composer');
    const box = composer.getBoundingClientRect();
    const send = composer.querySelector('[data-action=composer-submit]').getBoundingClientRect();
    const model = composer.querySelector('[data-composer-menu-trigger="model"] span').getBoundingClientRect();
    const thinking = composer.querySelector('[data-composer-menu-trigger="thinking"]').getBoundingClientRect();
    return {
      bottom: box.bottom - send.bottom, right: box.right - send.right, size: send.height,
      modelGap: thinking.left - model.right, thinkingGap: send.left - thinking.right,
    };
  })()`);
  if (footer.size < 32 || footer.bottom < 4 || footer.bottom > 6 || Math.abs(footer.bottom - footer.right) > 1)
    throw new Error(`Unexpected Pixie send button spacing: ${JSON.stringify(footer)}`);
  if (footer.modelGap < 0 || footer.modelGap > 40 || footer.thinkingGap < 0 || footer.thinkingGap > 12)
    throw new Error(`Pixie model and thinking menus should sit together next to send: ${JSON.stringify(footer)}`);
  await cdp.shot("gui-pixie-chat-only.png");
  await clickPreviewToggle(cdp);
  const wide = await expectPrimaryChat(cdp, 1600, false);
  if (chatOnly.chat.width <= wide.chat.width + 1)
    throw new Error(`Opening preview did not make room for the canvas: ${chatOnly.chat.width} → ${wide.chat.width}`);
  await clickPreviewToggle(cdp);
  const closed = await expectPrimaryChat(cdp, 1600, false, false);
  if (Math.abs(closed.chat.width - chatOnly.chat.width) > 2)
    throw new Error(`Closing preview did not restore the chat width: ${chatOnly.chat.width} → ${closed.chat.width}`);
  results.previewCanOpenAndCloseManually = true;
  await clickPreviewToggle(cdp);
  await checkFloatingTaskList(cdp, await expectPrimaryChat(cdp, 1600, true));
  if (
    !(await cdp.evaluate(`(() => {
    const list = document.querySelector('[data-pixie-tasks]');
    return !list?.checkVisibility() && !list?.querySelector('[data-pixie-task]')
      && !document.querySelector('#navigator-panel')?.checkVisibility();
  })()`))
  )
    throw new Error("A fresh Pixie conversation showed the project browser or task rows");
  results.primaryChatWide = true;
  await cdp.shot("gui-pixie-workbench.png");

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1080,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await checkFloatingTaskList(cdp, await expectPrimaryChat(cdp, 1080, true));
  const sessionActionsFit = await cdp.evaluate(`(() => {
    const add = document.querySelector('[data-action="pixie-new-session"]');
    const collapse = document.querySelector('.app-titlebar-left [data-action="pixie-collapse-sessions"]');
    const panel = document.querySelector('#pixie-session-panel');
    const label = add.querySelector('span');
    return label.scrollWidth <= label.clientWidth + 1
      && collapse?.getAttribute('aria-controls') === panel.id
      && collapse.getBoundingClientRect().bottom <= add.getBoundingClientRect().top
      && add.getBoundingClientRect().right <= panel.getBoundingClientRect().right;
  })()`);
  if (!sessionActionsFit)
    throw new Error("Pixie new chat label is clipped or the session toggle is outside the left title bar");
  await cdp.shot("gui-pixie-workbench-narrow.png");
  await expectPrimaryChat(cdp, 1080, false);
  results.primaryChatNarrow = true;
  results.floatingTaskListStaysTopRightWithoutReflow = true;

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 850,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await expectPrimaryChat(cdp, 1600, false);
  const originalCard = await retry(async () => {
    const rect = await cardRect(cdp);
    if (Math.abs(rect.width - wide.chat.width) > 1)
      throw new Error("Returning to the wider viewport did not restore the default chat width");
    return rect;
  });
  const resizeHandle = await cdp.evaluate(`(() => {
    const handle = document.querySelector('[data-pixie-resize]');
    const r = handle.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2,
      min: Number(handle.getAttribute('aria-valuemin')), max: Number(handle.getAttribute('aria-valuemax')), now:Number(handle.getAttribute('aria-valuenow')) };
  })()`);
  const direction = resizeHandle.max - resizeHandle.now >= resizeHandle.now - resizeHandle.min ? 1 : -1;
  const dragBy = direction * 40;
  await cdp.mouse("mouseMoved", resizeHandle.x, resizeHandle.y);
  await cdp.mouse("mousePressed", resizeHandle.x, resizeHandle.y, { buttons: 1 });
  await cdp.mouse("mouseMoved", resizeHandle.x + dragBy, resizeHandle.y, { buttons: 1 });
  await cdp.mouse("mouseReleased", resizeHandle.x + dragBy, resizeHandle.y);
  await retry(async () => {
    if (Math.abs((await cardRect(cdp)).width - originalCard.width - dragBy) > 1)
      throw new Error("Pixie drag did not resize the chat panel");
  });
  const key = direction > 0 ? "ArrowRight" : "ArrowLeft";
  const virtualKey = direction > 0 ? 39 : 37;
  await cdp.evaluate(`document.querySelector('[data-pixie-resize]').focus()`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: virtualKey });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: virtualKey });
  const savedWidth = originalCard.width + dragBy + direction * 10;
  await retry(async () => {
    if (Math.abs((await cardRect(cdp)).width - savedWidth) > 1) throw new Error("Pixie keyboard resize failed");
  });
  results.chatPanelResizable = true;
  await cdp.shot("gui-pixie-chat-resized.png");
  const summonedAt = await spriteCenter(cdp);
  await cdp.click(summonedAt.x, summonedAt.y);
  await retry(async () => {
    if (await cardVisible(cdp)) throw new Error("sprite did not return to Canvas");
  });
  await cdp.send("Emulation.clearDeviceMetricsOverride");
  results.clickCollapses = true;
  const pixieModeButton = '[data-action="activity-pixie"]';
  const canvasModeButton = '[data-action="activity-canvas"]';
  await cdp.evaluate(`document.querySelector('${pixieModeButton}').click()`);
  await retry(async () => {
    if (!(await cardVisible(cdp))) throw new Error("activity icon did not select Pixie mode");
  });
  await cdp.evaluate(`document.querySelector('${pixieModeButton}').click()`);
  if (!(await cardVisible(cdp))) throw new Error("reselecting Pixie left Pixie mode");
  await cdp.evaluate(`document.querySelector('${canvasModeButton}').click()`);
  await retry(async () => {
    if ((await cardVisible(cdp)) || !(await cdp.evaluate(`Boolean(document.querySelector('[data-mode="canvas"]'))`)))
      throw new Error("activity icon did not select Canvas mode");
    const restored = await canvasWidths(cdp);
    if (restored.some((width, index) => Math.abs(width - canvasBeforePixie[index]) > 1))
      throw new Error(`Visiting Pixie changed Canvas panel widths: ${canvasBeforePixie} → ${restored}`);
  });
  results.activityBarSelectsModes = true;
  results.canvasModeRestoresPanelGeometry = true;

  // A drag pins the sprite (and persists) without opening the card.
  await cdp.mouse("mouseMoved", center.x, center.y);
  await cdp.mouse("mousePressed", center.x, center.y);
  await cdp.mouse("mouseMoved", center.x + 120, center.y - 80, { buttons: 1 });
  await cdp.mouse("mouseReleased", center.x + 120, center.y - 80);
  await retry(async () => {
    if (Math.abs((await spriteCenter(cdp)).y - (center.y - 80)) > 2) throw new Error("not pinned");
  });
  if (await cardVisible(cdp)) throw new Error("drag opened the card");
  results.dragPins = true;

  // Dropping onto the bottom-right controls band is lifted above it.
  const corner = await cdp.evaluate(`({ x: window.innerWidth - 60, y: window.innerHeight - 40 })`);
  const held = await spriteCenter(cdp);
  await cdp.mouse("mouseMoved", held.x, held.y);
  await cdp.mouse("mousePressed", held.x, held.y);
  await cdp.mouse("mouseMoved", corner.x, corner.y, { buttons: 1 });
  await cdp.mouse("mouseReleased", corner.x, corner.y);
  const pinned = await retry(async () => {
    const rect = await spriteRect(cdp);
    if (!rect) throw new Error("sprite missing");
    return rect;
  });
  if (pinned.bottom > 73 || pinned.bottom < 40)
    throw new Error(`drop onto the controls was not lifted: ${JSON.stringify(pinned)}`);
  results.dragAvoidsControls = true;

  // A cancelled drag arms the click guard with no click to consume it; the
  // next activation must still work. pointerType must be "mouse": an untyped
  // synthetic pointer reads as touch, reka's long-press opens the context
  // menu off a stale timer, and its dismissal leaks body[pointer-events:none]
  // — every later real click would die on <html>.
  await cdp.evaluate(`(() => {
    const b = document.querySelector("[data-pixie-sprite]");
    b.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 7, pointerType: "mouse", button: 0, clientX: 300, clientY: 300 }));
    document.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 7, pointerType: "mouse", clientX: 500, clientY: 200 }));
    document.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 7, pointerType: "mouse" }));
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 150));
  await cdp.evaluate(`document.querySelector("[data-pixie-sprite]").click()`);
  await retry(async () => {
    if (!(await cardVisible(cdp))) throw new Error("guard outlived the cancelled drag");
  });
  results.cancelledDragGuard = true;
  await cdp.evaluate(`document.querySelector("[data-pixie-sprite]").click()`);
  await retry(async () => {
    if (await cardVisible(cdp)) throw new Error("card stuck open");
  });

  // Reduced motion swaps every mood for its static poster.
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await retry(async () => {
    if (!(await spriteSrc(cdp)).endsWith(".png")) throw new Error("poster not in use");
  });
  results.reducedMotionPoster = true;
  await cdp.send("Emulation.setEmulatedMedia", { features: [] });
  await retry(async () => {
    if (!(await spriteSrc(cdp)).endsWith(".webp")) throw new Error("webp not restored");
  });

  // Settings never paints the floating control over the form. Toggling the
  // preference still applies as soon as we return to the workbench.
  const box = await openSpriteToggle(cdp);
  if (await spriteRect(cdp)) throw new Error("sprite overlays its settings");
  await cdp.click(box.x, box.y);
  await retry(async () => {
    if (
      await cdp.evaluate(
        `document.querySelector('[data-setting-path="pixie.sprite"] [role=switch]').getAttribute('aria-checked') === 'true'`,
      )
    )
      throw new Error("sprite toggle stayed on");
  });
  await cdp.evaluate(`document.querySelector('.settings-back').click()`);
  await retry(async () => {
    if ((await cdp.evaluate(`Boolean(document.querySelector(".settings-page"))`)) || (await spriteRect(cdp)))
      throw new Error("sprite still shown after turning it off");
  });
  results.settingHides = true;

  const enableBox = await openSpriteToggle(cdp);
  await cdp.click(enableBox.x, enableBox.y);
  await retry(async () => {
    if (
      !(await cdp.evaluate(
        `document.querySelector('[data-setting-path="pixie.sprite"] [role=switch]').getAttribute('aria-checked') === 'true'`,
      )) ||
      (await spriteRect(cdp))
    )
      throw new Error("sprite was not enabled or is visible over settings");
  });
  const clearReachable = await cdp.evaluate(`(() => {
    const clear = document.querySelector('[data-action="pixie-clear"]');
    clear.scrollIntoView({ block: "center" });
    const box = clear.getBoundingClientRect();
    return clear.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  })()`);
  if (!clearReachable) throw new Error("Pixie clear button is covered");
  results.clearButtonUnobstructed = true;
  await cdp.shot("gui-pixie-settings.png");
  await cdp.evaluate(`document.querySelector('.settings-back').click()`);
  await retry(async () => {
    if (!(await spriteRect(cdp))) throw new Error("sprite not restored in the workbench");
  });
  results.settingRestores = true;

  // Right-click opens the function menu; the settings entry jumps straight
  // to the Pixie category.
  const menuAt = await spriteCenter(cdp);
  await cdp.rightClick(menuAt.x, menuAt.y);
  const settingsItem = await retry(() => cdp.hitPoint('[data-action="pixie-menu-settings"]'));
  results.menuOpens = true;
  await cdp.shot("gui-pixie-menu.png");
  await cdp.click(settingsItem.x, settingsItem.y);
  await retry(async () => {
    if (!(await cdp.evaluate(`Boolean(document.querySelector("[data-pixie-settings]"))`)))
      throw new Error("menu did not jump to pixie settings");
  });
  results.menuJumpsToSettings = true;
  await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await retry(async () => {
    if (await cdp.evaluate(`Boolean(document.querySelector(".settings-page"))`)) throw new Error("settings still open");
  });

  // Restart: the pinned position comes back from the layout state.
  await cdp.close();
  await first.stop();
  const second = await launch();
  try {
    const restored = await retry(async () => {
      const rect = await spriteRect(second.cdp);
      if (!rect) throw new Error("sprite missing after restart");
      return rect;
    });
    if (Math.abs(restored.left - pinned.left) > 3 || Math.abs(restored.top - pinned.top) > 3)
      throw new Error(`pinned position lost: ${JSON.stringify(pinned)} → ${JSON.stringify(restored)}`);
    results.positionSurvivesRestart = true;
    const openAt = await spriteCenter(second.cdp);
    await second.cdp.click(openAt.x, openAt.y);
    await retry(async () => {
      const saved = await second.cdp.evaluate(
        `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('layout').layout.widths.pixie`,
      );
      if (!(await cardVisible(second.cdp)) || Math.abs(saved - savedWidth) > 1)
        throw new Error("chat did not reopen with its preferred width after restart");
    });
    results.chatPanelReopensAfterRestart = true;
    results.chatPanelWidthSurvivesRestart = true;
    await second.cdp.click(openAt.x, openAt.y);
    await second.cdp.shot("gui-pixie-restored.png");

    // The menu's hide entry removes the sprite; the settings row brings it back.
    const hideAt = await spriteCenter(second.cdp);
    await second.cdp.rightClick(hideAt.x, hideAt.y);
    await retry(async () => {
      if (!(await second.cdp.evaluate(`Boolean(document.querySelector("[data-pixie-menu]"))`)))
        throw new Error("menu did not open");
    });
    const hideItem = await second.cdp.evaluate(`(() => {
      const r = document.querySelector('[data-action="pixie-menu-hide"]').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await second.cdp.click(hideItem.x, hideItem.y);
    await retry(async () => {
      if (await second.cdp.evaluate(`Boolean(document.querySelector("[data-pixie-sprite]"))`))
        throw new Error("hide entry left the sprite shown");
    }, 8000);
    results.menuHides = true;
    const row = await openSpriteToggle(second.cdp);
    await second.cdp.click(row.x, row.y);
    await second.cdp.evaluate(`document.querySelector('.settings-back').click()`);
    await retry(async () => {
      if (!(await spriteRect(second.cdp))) throw new Error("sprite not re-enabled");
    }, 8000);
    results.spriteReenabled = true;
    await second.cdp.evaluate(`document.querySelector('${pixieModeButton}').click()`);
    await retry(async () => {
      if (!(await cardVisible(second.cdp))) throw new Error("Pixie chat did not open");
    });
    await retry(async () => {
      if (!(await previewIs(second.cdp, false)))
        throw new Error("Canvas preview opened before the first canvas action");
    });
    await second.cdp.evaluate(
      `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('canvas').execute({action:'inspect'})`,
    );
    if (!(await previewIs(second.cdp, false))) throw new Error("Inspecting the canvas opened the preview");
    results.inspectKeepsPreviewClosed = true;
    const canvasResult = await second.cdp.evaluate(`(async () => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const pixie = pinia._s.get('pixie');
      pixie.model = { provider: 'faux', id: 'canvas-test' };
      const sent = await pixie.send('Pixie canvas integration');
      const session = pinia._s.get('session');
      return { sent, error: pixie.error, path: session.current?.session.path, nodes: session.current?.projection.nodes,
        messages: pixie.snapshot?.projection.messages.map(message => message.text) };
    })()`);
    const rootNode = canvasResult.nodes?.find((node) => node.label === "Created by Pixie");
    if (
      !canvasResult.sent ||
      !rootNode ||
      canvasResult.nodes.some((node) => node.hasError) ||
      canvasResult.nodes.filter((node) => node.parentId === rootNode.id).length !== 2 ||
      !canvasResult.messages.some((text) => text.includes("Canvas integration complete."))
    )
      throw new Error(`Pixie did not operate the real canvas: ${JSON.stringify(canvasResult)}`);
    results.canvasCreatesNodesAndBranches = true;
    await retry(async () => {
      if (!(await previewIs(second.cdp, true))) throw new Error("The direct canvas actions did not open the preview");
    });
    results.directCanvasActionsOpenPreview = true;
    await retry(async () => {
      const list = await second.cdp.evaluate(`(() => {
        const card = document.querySelector('#pixie-chat-panel [data-pixie-tasks]');
        return { visible: card?.checkVisibility(), rows: card?.querySelectorAll('[data-pixie-task]').length ?? 0 };
      })()`);
      if (list.visible || list.rows !== 0)
        throw new Error(
          `Creating a canvas directly should keep the task list empty and closed: ${JSON.stringify(list)}`,
        );
    });
    results.directCanvasCreationDoesNotAddTask = true;

    // The top-right card presents delegated destinations as nodes. Exercise a
    // real multi-node canvas while keeping the session list free of task totals.
    const nodeCard = await second.cdp.evaluate(`(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const pixie = pinia._s.get('pixie');
      const session = pinia._s.get('session');
      const nodes = session.current.projection.nodes;
      const target = nodes.find(node => node.parentId)?.id;
      const path = session.current.session.path;
      const projectId = session.activeProjectId;
      const summary = { total: 2, running: 0, attention: 0 };
      pixie.sessions = pixie.sessions.map(row => row.id === pixie.snapshot.session.id ? { ...row, tasks: summary } : row);
      pixie.snapshot.session.tasks = summary;
      pixie.tasks = [
        { id: 'node-two', state: 'settled', revision: 1, purpose: 'Second node', createdAt: '', updatedAt: '',
          destination: { taskId: 'node-two', projectId, sessionPath: path, nodeId: target, purpose: 'Second node' } },
        { id: 'node-one', state: 'settled', revision: 1, purpose: 'First node', createdAt: '', updatedAt: '',
          destination: { taskId: 'node-one', projectId, sessionPath: path, nodeId: nodes[0].id, purpose: 'First node' } },
      ];
      return { target, path, conversationId: pixie.snapshot.session.id };
    })()`);
    const nodeCardUi = await retry(async () => {
      const value = await second.cdp.evaluate(`(() => {
        const toggle = document.querySelector('[data-action="pixie-tasks"]');
        const card = document.querySelector('[data-pixie-tasks]');
        const row = card?.querySelector('[data-pixie-task]');
        const current = document.querySelector('.pixie-session[aria-current="true"]');
        return { visible: card?.checkVisibility(), label: toggle?.getAttribute('aria-label'), heading: card?.querySelector('#pixie-tasks-title')?.textContent?.trim(),
          rowText: row?.textContent?.replace(/\\s+/g, ' ').trim(), rows: card?.querySelectorAll('[data-pixie-task]').length,
          sessionMeta: current?.querySelector('.conversation-meta-text')?.textContent?.trim() ?? '',
          sessionMetaTitle: current?.querySelector('.conversation-meta')?.getAttribute('aria-description') ?? '',
          conversationId: current?.getAttribute('data-conversation') };
      })()`);
      if (
        !value.visible ||
        value.label !== "Nodes" ||
        value.heading !== "Nodes" ||
        value.rows !== 1 ||
        !value.rowText?.includes("Completed · 2 nodes") ||
        value.sessionMeta ||
        value.sessionMetaTitle ||
        value.conversationId !== nodeCard.conversationId
      )
        throw new Error(`Pixie node wording or session-list count was wrong: ${JSON.stringify(value)}`);
      return value;
    });
    await second.cdp.shot("gui-pixie-nodes-card.png");
    const nodeRowPoint = await second.cdp.evaluate(`(() => {
      const row = document.querySelector('[data-pixie-tasks] [data-pixie-task]');
      const rect = row.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await second.cdp.click(nodeRowPoint.x, nodeRowPoint.y);
    const nodeNavigation = await retry(async () => {
      const value = await second.cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
        const session = pinia._s.get('session');
        return { path: session.current?.session.path, selected: session.selectedNode?.id,
          conversationId: document.querySelector('.pixie-session[aria-current="true"]')?.getAttribute('data-conversation') };
      })()`);
      if (
        value.path !== nodeCard.path ||
        value.selected !== nodeCard.target ||
        value.conversationId !== nodeCard.conversationId
      )
        throw new Error(
          `Node-card navigation did not preserve the conversation and select its node: ${JSON.stringify(value)}`,
        );
      return value;
    });
    results.nodeCardUsesNodeWording = nodeCardUi;
    results.nodeCardNavigation = nodeNavigation;
    await second.cdp.shot("gui-pixie-node-selected.png");

    // The zero-width sidebar keeps its handle just inside the shell so the
    // same edge gesture can reopen it. Exercise that hit target at both wide
    // and narrow viewport sizes, then cover the explicit and keyboard paths.
    const sessionGeometry = () =>
      second.cdp.evaluate(`(() => {
        const panel = document.querySelector('#pixie-session-panel').getBoundingClientRect();
        const canvas = document.querySelector('.canvas-region').getBoundingClientRect();
        const shell = document.querySelector('.shell').getBoundingClientRect();
        const chatLeft = document.querySelector('#pixie-chat-panel').getBoundingClientRect().left;
        const handleElement = document.querySelector('[data-pixie-session-resize]');
        const handle = handleElement.getBoundingClientRect();
        const x = handle.left + handle.width / 2, y = handle.top + handle.height / 2;
        const hit = document.elementFromPoint(x, y);
        return { viewport: innerWidth, panel: panel.width, canvas: canvas.width,
          chatLeft, shellLeft: shell.left, handleLeft: handle.left,
          handleX: x, handleY: y, handleReachable: hit === handleElement || handleElement.contains(hit),
          expandVisible: document.querySelector('.app-titlebar-left [data-action="pixie-expand-sessions"]')?.checkVisibility() === true,
          contentVisible: document.querySelector('.conversation-content')?.checkVisibility({ visibilityProperty: true }) === true,
          rows: document.querySelectorAll('.pixie-session').length,
          current: document.querySelector('.pixie-session[aria-current="true"]')?.getAttribute('data-conversation') };
      })()`);
    const dragSessionHandle = async (delta) => {
      const before = await sessionGeometry();
      await second.cdp.mouse("mouseMoved", before.handleX, before.handleY);
      await second.cdp.mouse("mousePressed", before.handleX, before.handleY, { buttons: 1 });
      await second.cdp.mouse("mouseMoved", before.handleX + delta, before.handleY, { buttons: 1 });
      await second.cdp.mouse("mouseReleased", before.handleX + delta, before.handleY);
      return before;
    };
    const collapseSessionByDrag = async () => {
      const before = await sessionGeometry();
      await dragSessionHandle(-before.panel - 40);
      const collapsed = await retry(async () => {
        const value = await sessionGeometry();
        if (
          value.panel > 0.5 ||
          !value.expandVisible ||
          value.contentVisible ||
          value.canvas < before.canvas + before.panel - 2 ||
          Math.abs(value.chatLeft - value.shellLeft) > 0.5 ||
          Math.abs(value.handleLeft - value.chatLeft) > 0.5 ||
          !value.handleReachable
        )
          throw new Error(`Conversation edge was not usable at zero width: ${JSON.stringify({ before, value })}`);
        return value;
      });
      return { before, collapsed };
    };
    const dragCollapsedSessionOpen = async (collapsed) => {
      await dragSessionHandle(120);
      return retry(async () => {
        const value = await sessionGeometry();
        if (value.panel < 159 || Math.abs(value.canvas - (collapsed.canvas - value.panel)) > 2 || !value.contentVisible)
          throw new Error(`Conversation edge drag did not reopen the panel: ${JSON.stringify({ collapsed, value })}`);
        return value;
      });
    };
    const clickSessionAction = async (action) => {
      const point = await second.cdp.evaluate(`(() => {
        const element = document.querySelector('[data-action="${action}"]');
        const r = element.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await second.cdp.click(point.x, point.y);
    };

    const wideCollapse = await collapseSessionByDrag();
    const wideEdgeRestored = await dragCollapsedSessionOpen(wideCollapse.collapsed);
    const wideResizeStart = await dragSessionHandle(36);
    const sessionResized = await retry(async () => {
      const value = await sessionGeometry();
      if (Math.abs(value.panel - wideResizeStart.panel - 36) > 1)
        throw new Error(`Conversation resize landed at ${value.panel}`);
      return value;
    });

    // Record real transitions even when the automation driver returns after the last frame.
    await second.cdp.evaluate(`(() => {
      const panel = document.querySelector('#pixie-session-panel');
      window.pixieSessionSlides = [];
      panel.addEventListener('transitionrun', function record(event) {
        if (event.target !== panel || event.propertyName !== 'width') return;
        window.pixieSessionSlides.push(panel.dataset.collapsed);
        if (window.pixieSessionSlides.length === 2) panel.removeEventListener('transitionrun', record);
      });
    })()`);
    await clickSessionAction("pixie-collapse-sessions");
    await retry(async () => {
      const value = await sessionGeometry();
      if (value.panel > 0.5 || Math.abs(value.handleLeft - value.chatLeft) > 0.5)
        throw new Error(`Collapse button left a conversation divider inside chat: ${JSON.stringify(value)}`);
    });
    await clickSessionAction("pixie-expand-sessions");
    const buttonRestored = await retry(async () => {
      const value = await sessionGeometry();
      if (Math.abs(value.panel - sessionResized.panel) > 1 || value.current !== wideCollapse.before.current)
        throw new Error(`Collapse button did not preserve width and selection: ${JSON.stringify(value)}`);
      return value;
    });

    const slides = await second.cdp.evaluate(
      `matchMedia('(prefers-reduced-motion: reduce)').matches || window.pixieSessionSlides.join() === 'true,false'`,
    );
    if (!slides) throw new Error("Pixie session panel did not slide both closed and open");

    await second.cdp.evaluate(`document.querySelector('[data-pixie-session-resize]').focus()`);
    await second.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Home", code: "Home" });
    await second.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Home", code: "Home" });
    await retry(async () => {
      if ((await sessionGeometry()).panel > 0.5) throw new Error("Home did not collapse the conversation panel");
    });
    await second.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight" });
    await second.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight" });
    const keyboardRestored = await retry(async () => {
      const value = await sessionGeometry();
      if (value.panel <= buttonRestored.panel)
        throw new Error("ArrowRight did not restore and widen the conversation panel");
      return value;
    });

    await second.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1080,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const narrowCollapse = await collapseSessionByDrag();
    const narrowEdgeRestored = await dragCollapsedSessionOpen(narrowCollapse.collapsed);
    const narrowResizeStart = await dragSessionHandle(36);
    const narrowResized = await retry(async () => {
      const value = await sessionGeometry();
      if (Math.abs(value.panel - narrowResizeStart.panel - 36) > 1)
        throw new Error(`Narrow conversation resize landed at ${value.panel}`);
      return value;
    });
    await second.cdp.send("Emulation.clearDeviceMetricsOverride");
    await retry(async () => {
      if ((await sessionGeometry()).viewport === 1080) throw new Error("Wide viewport did not return");
    });
    const previousConversation = wideCollapse.before.current;
    await clickSessionAction("pixie-new-session");
    await retry(async () => {
      const current = await second.cdp.evaluate(
        `document.querySelector('.pixie-session[aria-current="true"]')?.getAttribute('data-conversation')`,
      );
      if (!current || current === previousConversation) throw new Error("New conversation did not become selected");
    });
    const previousPoint = await second.cdp.evaluate(`(() => {
      const element = document.querySelector('.pixie-session[data-conversation=${JSON.stringify(previousConversation)}]');
      const r = element.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await second.cdp.click(previousPoint.x, previousPoint.y);
    await retry(async () => {
      const current = await second.cdp.evaluate(
        `document.querySelector('.pixie-session[aria-current="true"]')?.getAttribute('data-conversation')`,
      );
      if (current !== previousConversation) throw new Error(`Conversation selection did not restore: ${current}`);
    });
    results.sessionPanelCollapse = {
      wide: {
        viewport: wideCollapse.before.viewport,
        beforeWidth: wideCollapse.before.panel,
        collapsedWidth: wideCollapse.collapsed.panel,
        handleLeft: wideCollapse.collapsed.handleLeft,
        shellLeft: wideCollapse.collapsed.shellLeft,
        handleReachable: wideCollapse.collapsed.handleReachable,
        canvasGain: wideCollapse.collapsed.canvas - wideCollapse.before.canvas,
        edgeRestoredWidth: wideEdgeRestored.panel,
        resizedWidth: sessionResized.panel,
        buttonRestoredWidth: buttonRestored.panel,
        keyboardRestoredWidth: keyboardRestored.panel,
      },
      narrow: {
        viewport: narrowCollapse.before.viewport,
        beforeWidth: narrowCollapse.before.panel,
        collapsedWidth: narrowCollapse.collapsed.panel,
        handleLeft: narrowCollapse.collapsed.handleLeft,
        shellLeft: narrowCollapse.collapsed.shellLeft,
        handleReachable: narrowCollapse.collapsed.handleReachable,
        canvasGain: narrowCollapse.collapsed.canvas - narrowCollapse.before.canvas,
        edgeRestoredWidth: narrowEdgeRestored.panel,
        resizedWidth: narrowResized.panel,
      },
      selectedConversation: previousConversation,
    };
    if (!(await previewIs(second.cdp, true))) {
      await clickPreviewToggle(second.cdp);
      await retry(async () => {
        if (!(await previewIs(second.cdp, true))) throw new Error("Selected conversation did not reopen its preview");
      });
    }
    const previewHeaderActions = () =>
      second.cdp.evaluate(`(() => {
        const header = document.querySelector('.pixie-canvas-header');
        const expand = document.querySelector('[data-action="pixie-expand-canvas"]');
        const close = document.querySelector('[data-action="pixie-close-canvas-preview"]');
        if (!header || !expand || !close) return null;
        const h = header.getBoundingClientRect(), e = expand.getBoundingClientRect(), c = close.getBoundingClientRect();
        const closeHit = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
        return { headerRight: h.right, expandRight: e.right, closeLeft: c.left, closeRight: c.right,
          closeReachable: close.contains(closeHit), closeLabel: close.getAttribute('aria-label') };
      })()`);
    const widePreviewBeforeClose = await pixieColumns(second.cdp);
    const wideHeader = await previewHeaderActions();
    if (
      !wideHeader?.closeReachable ||
      wideHeader.closeLeft < wideHeader.expandRight - 1 ||
      Math.abs(wideHeader.headerRight - wideHeader.closeRight) > 12 ||
      wideHeader.closeLabel !== "Close canvas preview"
    )
      throw new Error(`The preview close button was not beside expand at the top right: ${JSON.stringify(wideHeader)}`);
    await clickSessionAction("pixie-close-canvas-preview");
    const widePreviewClosed = await retry(async () => {
      const columns = await pixieColumns(second.cdp);
      const mode = await second.cdp.evaluate(
        `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('layout').mode`,
      );
      if (
        !(await previewIs(second.cdp, false)) ||
        mode !== "pixie" ||
        !(await cardVisible(second.cdp)) ||
        columns.chat.width < widePreviewBeforeClose.chat.width + widePreviewBeforeClose.graph.width - 3
      )
        throw new Error(`Closing the inline preview did not release its space: ${JSON.stringify(columns)}`);
      return columns;
    });
    await clickPreviewToggle(second.cdp);
    await retry(async () => {
      const columns = await pixieColumns(second.cdp);
      if (
        !(await previewIs(second.cdp, true)) ||
        Math.abs(columns.chat.width - widePreviewBeforeClose.chat.width) > 2 ||
        Math.abs(columns.graph.width - widePreviewBeforeClose.graph.width) > 2
      )
        throw new Error(`The inline preview did not reopen at its previous layout: ${JSON.stringify(columns)}`);
    });

    await second.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1080,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await clickSessionAction("pixie-collapse-sessions");
    await retry(async () => {
      if ((await sessionGeometry()).panel > 0.5) throw new Error("Narrow preview path did not collapse conversations");
    });
    const narrowPreviewBeforeClose = await pixieColumns(second.cdp);
    await clickSessionAction("pixie-close-canvas-preview");
    const narrowPreviewClosed = await retry(async () => {
      const columns = await pixieColumns(second.cdp);
      if (
        !(await previewIs(second.cdp, false)) ||
        (await sessionGeometry()).panel > 0.5 ||
        columns.chat.width < narrowPreviewBeforeClose.chat.width + narrowPreviewBeforeClose.graph.width - 3
      )
        throw new Error(`Narrow collapsed-panel close did not release preview space: ${JSON.stringify(columns)}`);
      return columns;
    });
    await clickPreviewToggle(second.cdp);
    await retry(async () => {
      if (!(await previewIs(second.cdp, true)) || !(await previewHeaderActions())?.closeReachable)
        throw new Error("Narrow collapsed-panel path did not reopen the preview actions");
    });
    await clickSessionAction("pixie-expand-sessions");
    await second.cdp.send("Emulation.clearDeviceMetricsOverride");
    await retry(async () => {
      if ((await sessionGeometry()).viewport === 1080 || !(await previewHeaderActions())?.closeReachable)
        throw new Error("Wide preview layout did not return after the narrow close path");
    });
    results.inlinePreviewClose = {
      wide: {
        button: wideHeader,
        beforeChat: widePreviewBeforeClose.chat.width,
        beforePreview: widePreviewBeforeClose.graph.width,
        closedChat: widePreviewClosed.chat.width,
      },
      narrowCollapsedSessions: {
        beforeChat: narrowPreviewBeforeClose.chat.width,
        beforePreview: narrowPreviewBeforeClose.graph.width,
        closedChat: narrowPreviewClosed.chat.width,
      },
    };
    await second.cdp.shot("gui-pixie-session-panel-restored.png");
    await second.cdp.shot("gui-pixie-canvas.png");
    if (
      await second.cdp.evaluate(
        `Boolean(document.querySelector('#graph-panel .graph-controls, #graph-panel .graph-footer'))`,
      )
    )
      throw new Error("The Pixie preview showed the full Canvas workspace controls");
    const expand = await retry(async () => {
      const point = await second.cdp.evaluate(`(() => {
        const button = document.querySelector('[data-action="pixie-expand-canvas"]');
        const rect = button.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(x, y);
        return { x, y, reachable: button.contains(hit), coveredBy: hit?.closest('button, [id]')?.outerHTML.slice(0, 120) };
      })()`);
      if (!point.reachable) throw new Error(`The preview expand button is covered by ${point.coveredBy}`);
      return point;
    });
    await second.cdp.click(expand.x, expand.y);
    await retry(async () => {
      const expanded = await second.cdp.evaluate(`(() => {
        const p = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
        return { mode: p._s.get('layout').mode, path: p._s.get('session').current?.session.path,
          controls: document.querySelector('#graph-panel .graph-controls')?.checkVisibility() };
      })()`);
      if (expanded.mode !== "canvas" || !expanded.controls || expanded.path !== canvasResult.path)
        throw new Error(
          `The expanded preview did not show the same canvas with full controls: ${JSON.stringify(expanded)}`,
        );
    });
    results.previewExpandsIntoFullCanvas = true;
    await second.cdp.evaluate(`document.querySelector('${pixieModeButton}').click()`);
    await retry(async () => {
      if (!(await cardVisible(second.cdp)) || !(await previewIs(second.cdp, false)))
        throw new Error("Pixie did not reopen with the preview closed");
    });
    await clickPreviewToggle(second.cdp);
    await retry(async () => {
      if (!(await previewIs(second.cdp, true))) throw new Error("Preview did not open before Settings");
    });
    // Settings gets the entire area beside the activity bar. Returning to
    // Pixie must preserve the running conversation, draft and preferred width.
    await second.cdp.evaluate(`window.__pixTest.settings()`);
    await second.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1080,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await second.cdp.evaluate(`(() => {
      const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      p._s.get('layout').layout.widths.pixie=800;
      p._s.get('pixie').draft.text='Draft survives Settings';
    })()`);
    await retry(async () => {
      if (
        !(await second.cdp.evaluate(`(() => {
        const page=document.querySelector('.settings-page');
        const rail=document.querySelector('.activity-bar').getBoundingClientRect();
        return page && !document.querySelector('[data-pixie-card]')?.checkVisibility()
          && Math.abs(page.getBoundingClientRect().left-rail.right)<1
          && Math.abs(page.getBoundingClientRect().right-innerWidth)<1
          && document.querySelector('[data-action="activity-pixie"]').getAttribute('aria-pressed')==='false';
      })()`))
      )
        throw new Error("Settings did not occupy the full content area");
    });
    await second.cdp.shot("gui-pixie-full-settings.png");
    await second.cdp.evaluate(`document.querySelector('[data-action="activity-pixie"]').click()`);
    await retry(async () => {
      if (
        !(await cardVisible(second.cdp)) ||
        !(await previewIs(second.cdp, true)) ||
        (await cardRect(second.cdp)).width >= 800 ||
        !(await second.cdp.evaluate(`(() => {
          const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
          return p._s.get('layout').screen==='workbench' && p._s.get('layout').layout.widths.pixie===800
            && p._s.get('pixie').draft.text==='Draft survives Settings';
        })()`))
      )
        throw new Error("Returning from Settings lost Pixie state");
    });
    results.fullWidthSettingsPreservesPixie = true;

    // A ResizeObserver follow can already be queued when wheel input arrives.
    // The input must cancel that frame, and later growth must preserve the
    // reader's position until they deliberately return to the bottom.
    const scrollRace = await second.cdp.evaluate(`(() => {
      const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const pixie=p._s.get('pixie');
      const text='streaming line\\n'.repeat(700);
      pixie.activity={startedAt:new Date().toISOString(),active:true,pass:1,items:[{
        id:'scroll-race',kind:'assistant',status:'running',pass:1,text
      }]};
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const root=document.querySelector('.pixie-messages');
        root.scrollTop=root.scrollHeight;
        pixie.activity={...pixie.activity,items:[{...pixie.activity.items[0],text:text+'growth\\n'.repeat(100)}]};
        const r=root.getBoundingClientRect();
        resolve({x:r.left+r.width/2,y:r.top+r.height/2});
      })));
    })()`);
    await second.cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: scrollRace.x,
      y: scrollRace.y,
      deltaX: 0,
      deltaY: -500,
    });
    const scrolledUp = await retry(async () => {
      const state = await second.cdp.evaluate(`(() => {
        const root=document.querySelector('.pixie-messages');
        return {top:root.scrollTop,gap:root.scrollHeight-root.clientHeight-root.scrollTop};
      })()`);
      if (state.gap < 100) throw new Error("queued follow overrode wheel input: " + JSON.stringify(state));
      return state;
    });
    await second.cdp.evaluate(`(() => {
      const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const pixie=p._s.get('pixie'), item=pixie.activity.items[0];
      pixie.activity={...pixie.activity,items:[{...item,text:item.text+'later growth\\n'.repeat(100)}]};
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const heldTop = await second.cdp.evaluate(`document.querySelector('.pixie-messages').scrollTop`);
    if (Math.abs(heldTop - scrolledUp.top) > 2)
      throw new Error(`streaming growth moved an unpinned reader: ${scrolledUp.top} → ${heldTop}`);
    await second.cdp.evaluate(`(() => {
      const root=document.querySelector('.pixie-messages');
      root.scrollTop=root.scrollHeight;
      root.dispatchEvent(new Event('scroll'));
    })()`);
    await second.cdp.evaluate(`(() => new Promise(resolve => requestAnimationFrame(() => {
      const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const pixie=p._s.get('pixie'), item=pixie.activity.items[0];
      pixie.activity={...pixie.activity,items:[{...item,text:item.text+'final growth\\n'.repeat(100)}]};
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    })))()`);
    const followedGap = await second.cdp.evaluate(`(() => {
      const root=document.querySelector('.pixie-messages');
      return root.scrollHeight-root.clientHeight-root.scrollTop;
    })()`);
    if (followedGap >= 48) throw new Error(`returning to bottom did not restore follow: gap ${followedGap}`);
    results.streamingScrollRaceRespectsUser = true;

    await second.cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const touchDownward = await second.cdp.evaluate(`(() => {
      const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const pixie=p._s.get('pixie'), root=document.querySelector('.pixie-messages');
      root.scrollTop=root.scrollHeight;
      root.dispatchEvent(new Event('scroll'));
      const item=pixie.activity.items[0];
      pixie.activity={...pixie.activity,items:[{...item,text:item.text+'touch newer growth\\n'.repeat(100)}]};
      const r=root.getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2};
    })()`);
    await second.cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ ...touchDownward, id: 1 }],
    });
    await second.cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: touchDownward.x, y: touchDownward.y - 120, id: 1 }],
    });
    await second.cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await second.cdp.evaluate(`(() => {
      const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const pixie=p._s.get('pixie'), item=pixie.activity.items[0];
      pixie.activity={...pixie.activity,items:[{...item,text:item.text+'touch newer later\\n'.repeat(100)}]};
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const touchDownwardGap = await second.cdp.evaluate(`(() => {
      const root=document.querySelector('.pixie-messages');
      return root.scrollHeight-root.clientHeight-root.scrollTop;
    })()`);
    if (touchDownwardGap >= 48)
      throw new Error(`bottom touch toward newer output stopped follow: gap ${touchDownwardGap}`);
    results.touchTowardNewerKeepsFollowing = true;

    const touchOlder = await second.cdp.evaluate(`(() => {
      const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const pixie=p._s.get('pixie'), root=document.querySelector('.pixie-messages');
      root.scrollTop=root.scrollHeight;
      root.dispatchEvent(new Event('scroll'));
      const item=pixie.activity.items[0];
      pixie.activity={...pixie.activity,items:[{...item,text:item.text+'touch older growth\\n'.repeat(100)}]};
      const r=root.getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2};
    })()`);
    await second.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...touchOlder, id: 2 }] });
    await second.cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: touchOlder.x, y: touchOlder.y + 120, id: 2 }],
    });
    await second.cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    // Chromium applies touch momentum after touchEnd. Let it settle before
    // testing that later content growth preserves the resulting reading spot.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const touchOlderState = await second.cdp.evaluate(`(() => {
      const root=document.querySelector('.pixie-messages');
      return {top:root.scrollTop,gap:root.scrollHeight-root.clientHeight-root.scrollTop};
    })()`);
    if (touchOlderState.gap < 100)
      throw new Error("queued follow overrode touch toward older output: " + JSON.stringify(touchOlderState));
    await second.cdp.evaluate(`(() => {
      const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const pixie=p._s.get('pixie'), item=pixie.activity.items[0];
      pixie.activity={...pixie.activity,items:[{...item,text:item.text+'touch older later\\n'.repeat(100)}]};
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const touchOlderHeld = await second.cdp.evaluate(`(() => {
      const root=document.querySelector('.pixie-messages');
      return {top:root.scrollTop,gap:root.scrollHeight-root.clientHeight-root.scrollTop};
    })()`);
    if (touchOlderHeld.gap < 100)
      throw new Error(
        `streaming growth repinned touch reader: ${JSON.stringify(touchOlderState)} → ${JSON.stringify(touchOlderHeld)}`,
      );
    await second.cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    results.touchTowardOlderCancelsFollowing = true;

    await second.cdp.evaluate(
      `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie').activity=undefined`,
    );

    const preferredWithoutTools = (await cardRect(second.cdp)).width;
    const previewWasOpen = await previewIs(second.cdp, true);
    await second.cdp.evaluate(`document.querySelector('[data-pixie-card] a[href="README.md"]').click()`);
    await retry(async () => {
      const state = await second.cdp.evaluate(`(() => {
        const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
        return {screen:p._s.get('layout').screen, section:p._s.get('layout').contentSection,
          fileOpen:p._s.get('workspace').tabs.some(tab => tab.path === 'README.md'),
          toolWidth:document.querySelector('#content-panel')?.getBoundingClientRect().width,
          toolOpacity:Number(getComputedStyle(document.querySelector('#content-panel')).opacity),
          previewWidth:document.querySelector('[data-pixie-preview]')?.getBoundingClientRect().width,
          collapsed:p._s.get('layout').layout.collapsed.content};
      })()`);
      if (
        state.screen !== "workbench" ||
        state.section !== "files" ||
        state.collapsed ||
        !state.fileOpen ||
        !(state.toolWidth >= 160) ||
        state.toolOpacity < 0.99 ||
        (previewWasOpen ? !(state.previewWidth >= 160) : state.previewWidth !== undefined)
      )
        throw new Error("Pixie file link did not reveal Tools: " + JSON.stringify(state));
    });
    results.markdownFileRevealsTools = true;
    await second.cdp.shot("gui-pixie-markdown-tools.png");
    await second.cdp.evaluate(
      `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('layout').setCollapsed('content',true)`,
    );
    await retry(async () => {
      if (Math.abs((await cardRect(second.cdp)).width - preferredWithoutTools) > 1)
        throw new Error("Closing Tools did not restore the preferred Pixie width");
    });
    await second.cdp.evaluate(`document.querySelector('[data-pixie-card] a[href="https://example.com"]').click()`);
    await retry(async () => {
      if (
        !(await second.cdp.evaluate(`(() => {
        const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
        return p._s.get('layout').contentSection === 'browser' && !p._s.get('layout').layout.collapsed.content
          && document.querySelector('#content-panel').getBoundingClientRect().width >= 160
          && (${previewWasOpen} ? document.querySelector('[data-pixie-preview]')?.getBoundingClientRect().width >= 160
            : !document.querySelector('[data-pixie-preview]'))
          && p._s.get('workspace').tabs.some(tab => tab.kind === 'browser');
      })()`))
      )
        throw new Error("Pixie web link did not open Browser");
    });
    results.markdownWebOpensBrowser = true;
    await second.cdp.evaluate(`(() => {
      const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      p._s.get('pixie').error='Connection failed with details. '.repeat(30);
    })()`);
    await second.cdp.shot("gui-pixie-small-error.png");
    const small = await second.cdp.evaluate(`(() => {
      const card=document.querySelector('[data-pixie-card]');
      const box=card.getBoundingClientRect(), send=card.querySelector('[data-action=composer-submit]').getBoundingClientRect();
      return { height:box.height, bottom:box.bottom, sendBottom:send.bottom, sendTop:send.top };
    })()`);
    if (small.sendBottom > small.bottom || small.sendTop < 0)
      throw new Error(`small card hid its send control: ${JSON.stringify(small)}`);
    results.smallCardKeepsComposerUsable = true;
    await second.cdp.evaluate(`(() => {
      const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      p._s.get('pixie').error='';
      document.querySelector('[data-pixie-card] textarea').style.height='190px';
    })()`);
    const tallInput = await second.cdp.evaluate(`(() => {
      const card=document.querySelector('[data-pixie-card]'), composer=card.querySelector('.pixie-composer');
      composer.scrollTop=composer.scrollHeight;
      const box=card.getBoundingClientRect(), send=card.querySelector('[data-action=composer-submit]').getBoundingClientRect();
      return { bottom:box.bottom, sendBottom:send.bottom, scroll:composer.scrollTop };
    })()`);
    if (tallInput.sendBottom > tallInput.bottom)
      throw new Error(`resized textarea hid its send control: ${JSON.stringify(tallInput)}`);
    results.tallInputRemainsScrollable = true;
    await second.cdp.close();
  } finally {
    await second.stop();
  }
} finally {
  writeFileSync(join(artifacts, "gui-pixie-stderr.log"), stderr);
  await first?.stop();
}

const failed = Object.entries(results).filter(([, ok]) => !ok);
console.log(JSON.stringify(results, null, 2));
if (failed.length || Object.keys(results).length < 17) {
  console.error(`\npixie sprite GUI test FAILED\n${stderr.slice(-2000)}`);
  process.exit(1);
}
console.log("\npixie sprite GUI test passed");
