import { Cdp } from "./lib/gui-cdp.mjs";
import { spawnElectron } from "./lib/gui-electron.mjs";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const home = mkdtempSync(join(root, "artifacts", "navigator-ui-"));
const project = join(home, "project");
const fixtureSessions = join(project, ".pi", "sessions");
mkdirSync(join(home, ".pix"), { recursive: true });
mkdirSync(join(project, ".pi"), { recursive: true });
cpSync(join(root, "test", "workspace", ".pi", "sessions"), fixtureSessions, { recursive: true });
for (const filename of readdirSync(fixtureSessions).filter((name) => name.endsWith(".jsonl"))) {
  const file = join(fixtureSessions, filename);
  const [header, ...entries] = readFileSync(file, "utf8").split("\n");
  writeFileSync(file, [JSON.stringify({ ...JSON.parse(header), cwd: project }), ...entries].join("\n"));
}
writeFileSync(
  join(home, ".pix", "gui.settings.json"),
  JSON.stringify({ language: "zh-CN", closeToTray: false, openLastSessionOnStartup: true }),
);
const port = 10000 + Math.floor(Math.random() * 1000);
const child = spawnElectron(root, {
  userDataDir: join(home, "electron"),
  port,
  cwd: root,
  windowsHide: true,
  env: {
    ...process.env,
    PIX_HOME: home,
    PIX_PROJECT: project,
    PI_OFFLINE: "1",
    ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let stderr = "";
child.stderr.on("data", (data) => (stderr += data));
child.on("exit", (code) => console.log("Test Electron exited:", code, stderr.slice(-2000)));
let cdp;
const errors = [];
// This suite's clock only runs while its window is on screen. A switch to another Space puts the
// window off screen and hides the page, and the app holds its layout restore until it is back:
// waiting or judging in the meantime measures the desktop, not the app.
const OFF_SCREEN_LIMIT = 60_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** How long the page was hidden before it came back on screen. */
async function offScreenTime() {
  // Before the page exists, and while a reload replaces it, there is nothing to ask.
  if (cdp?.socket.readyState !== WebSocket.OPEN) return 0;
  const started = Date.now();
  while ((await evaluate(`document.visibilityState`).catch(() => "visible")) !== "visible") {
    if (Date.now() - started > OFF_SCREEN_LIMIT)
      throw new Error("The test window has been off screen for a minute: another Space is in front of it");
    await pause(200);
  }
  return Date.now() - started;
}
async function sleep(ms) {
  for (let left = ms; left > 0; left -= Math.min(100, left)) {
    await offScreenTime();
    await pause(Math.min(100, left));
  }
}
async function retry(fn, timeout = 15000) {
  const started = Date.now();
  let offScreen = 0,
    error;
  do {
    try {
      return await fn();
    } catch (e) {
      error = e;
    }
    offScreen += await offScreenTime();
    await pause(50);
  } while (Date.now() - started - offScreen < timeout);
  throw error;
}
const send = (method, params) => cdp.send(method, params);
const evaluate = (expression) => cdp.evaluate(expression);
const until = (expression) => retry(async () => assert.ok(await evaluate(expression), expression));
// A target still in motion (a panel transition, a reflow landing late) is pressed where it was, not where it is.
async function point(selector) {
  await offScreenTime();
  return retry(() =>
    evaluate(`new Promise((resolve, reject) => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return reject(new Error('missing ' + ${JSON.stringify(selector)}));
    let last = '', stable = 0;
    const finish = action => { clearTimeout(deadline); action(); };
    // A timer, not a frame count, bounds the wait: a page that stops producing frames must not hold the click.
    const deadline = setTimeout(() => finish(() => reject(new Error('still moving: ' + ${JSON.stringify(selector)}))), 1500);
    const sample = () => {
      const r = element.getBoundingClientRect(), place = [r.x, r.y, r.width, r.height].join();
      stable = place === last ? stable + 1 : 0; last = place;
      if (stable >= 3 && r.width && r.height) finish(() => resolve({ x: r.x + r.width / 2, y: r.y + r.height / 2 }));
      else requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  })`),
  );
}
// A viewport override reaches the renderer some time after CDP answers (200–400 ms when the
// workbench is busy), and the reflow it starts moves every panel: a fixed wait races the layout.
async function setViewport(width, height) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await retry(async () =>
    assert.ok(
      await evaluate(`new Promise(resolve => {
    const width = id => Math.round(document.getElementById(id)?.getBoundingClientRect().width ?? -1);
    let last = '', stable = 0;
    const finish = value => { clearTimeout(deadline); resolve(value); };
    const deadline = setTimeout(() => finish(false), 1500);
    const sample = () => {
      const place = ['navigator-panel', 'graph-panel', 'chat-panel', 'content-panel'].map(width).join();
      stable = place === last ? stable + 1 : 0; last = place;
      if (innerWidth === ${width} && innerHeight === ${height} && stable >= 6) finish(true);
      else requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  })`),
      `viewport ${width}x${height} did not settle`,
    ),
  );
}
async function move(p) {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...p });
}
async function click(selector, twice = false) {
  const p = await point(selector);
  await move(p);
  for (let count = 1; count <= (twice ? 2 : 1); count++) {
    await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: count, ...p });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: count, ...p });
    if (twice && count === 1) await sleep(80);
  }
}
const button = '[data-action="navigator-panel"]';
const pinButton = '[data-action="navigator-pin"]';
const canvasMode = '[data-action="activity-canvas"]';
const pixieMode = '[data-action="activity-pixie"]';
const expanded = `document.querySelector('${button}').getAttribute('aria-expanded')==='true'`;
const pinned = `document.querySelector('${pinButton}').getAttribute('aria-pressed')==='true'`;
async function togglePin() {
  if (!(await evaluate(expanded))) await click(button);
  await until(
    `document.querySelector('#navigator-panel').getBoundingClientRect().left===document.querySelector('.activity-bar').getBoundingClientRect().right && ${expanded}`,
  );
  const before = await evaluate(pinned);
  await click(pinButton);
  await until(before ? `!(${pinned})` : pinned);
}
const rects = `(() => { const nav=document.querySelector('#navigator-panel').getBoundingClientRect();const graph=document.querySelector('#graph-panel').getBoundingClientRect();return {nav:nav.width,graphX:graph.x,graphWidth:graph.width}; })()`;
const report = {};
try {
  const page = await retry(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((page) => page.type === "page");
    assert.ok(page);
    return page;
  });
  cdp = new Cdp(page.webSocketDebuggerUrl, { timeoutMs: 15_000 });
  await cdp.open();
  cdp.on("notification", (message) => {
    if (message.method === "Runtime.exceptionThrown") errors.push(message.params.exceptionDetails);
  });
  await send("Runtime.enable");
  await until(`window.__pixTest && !__pixTest.state().loading && document.querySelector('#navigator-panel')`);
  await until(
    `__pixTest.state().current && document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('layout').panelsSettled`,
  );
  await setViewport(1280, 800);
  const activityRight = await evaluate(`document.querySelector('.activity-bar').getBoundingClientRect().right`);
  // The welcome screen must share the workbench instead of covering its navigator.
  await evaluate(`(() => {
    const stores = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s;
    stores.get('workspace').hydrate(null);
    const session = stores.get('session');
    session.hydrate(null, [], session.projects);
  })()`);
  await until(`!!document.querySelector('#graph-panel [data-welcome]')`);
  assert.ok(
    await evaluate(
      `Array.from(document.querySelectorAll('.navigator-actions button')).slice(1).every(button => button.disabled)`,
    ),
    "project-scoped actions are disabled without a project",
  );
  await click(button);
  await until(
    `${expanded} && document.querySelector('#navigator-panel').getBoundingClientRect().left===document.querySelector('.activity-bar').getBoundingClientRect().right`,
  );
  assert.ok(
    await evaluate(`(() => {
    const pin = document.querySelector('${pinButton}');
    const r = pin.getBoundingClientRect();
    return pin.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
  })()`),
    "welcome does not cover the floating navigator",
  );
  await click(pinButton);
  await until(pinned);
  assert.ok(
    await evaluate(
      `document.querySelector('[data-welcome]').getBoundingClientRect().left >= document.querySelector('#navigator-panel').getBoundingClientRect().right`,
    ),
    "welcome makes room for the pinned navigator",
  );
  await click(pinButton);
  await until(`!(${pinned})`);
  await click(".project-main");
  await click(".session-item");
  await until(`!document.querySelector('[data-welcome]') && __pixTest.state().current && !__pixTest.state().loading`);
  assert.ok(
    await evaluate(
      `Array.from(document.querySelectorAll('.navigator-actions button')).slice(1).every(button => !button.disabled)`,
    ),
    "project-scoped actions are restored after opening a saved session",
  );
  report.welcomeNavigator = "passed";
  await until(`!(${expanded})`);
  // Reverse transitions before they finish, including both nested splitters at once.
  for (let toggle = 0; toggle < 3; toggle++) {
    await click('[data-action="chat-panel"]');
    await click('[data-action="tool-panel"]');
    await sleep(60);
  }
  await until(
    `['chat','content'].every(id=>Math.abs(document.querySelector('#'+id+'-panel').getBoundingClientRect().width-__pixTest.state().layout.widths[id])<1)`,
  );
  report.rapidRightToggles = await evaluate(`__pixTest.state().layout`);
  assert.equal(report.rapidRightToggles.widths.chat, 356, "rapid toggles preserve chat width");
  assert.equal(report.rapidRightToggles.widths.content, 320, "rapid toggles preserve tool width");
  for (const [panel, selector] of [
    ["chat", ".resize-handle:has(+ #chat-panel)"],
    ["content", ".resize-handle:has(+ #content-panel)"],
  ]) {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    await send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "ArrowLeft",
      code: "ArrowLeft",
      windowsVirtualKeyCode: 37,
    });
    assert.equal(
      await evaluate(`getComputedStyle(document.querySelector('#${panel}-panel')).transitionDuration`),
      "0s",
      `${panel} keyboard resize must not animate`,
    );
    await send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "ArrowLeft",
      code: "ArrowLeft",
      windowsVirtualKeyCode: 37,
    });
    await send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "ArrowRight",
      code: "ArrowRight",
      windowsVirtualKeyCode: 39,
    });
    await send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "ArrowRight",
      code: "ArrowRight",
      windowsVirtualKeyCode: 39,
    });
  }
  await click('[data-action="chat-panel"]');
  await click('[data-action="tool-panel"]');
  await until(
    `['chat','content'].every(id=>document.querySelector('#'+id+'-panel').getBoundingClientRect().width===0)`,
  );
  await evaluate(`document.querySelector('${button}').focus()`);
  for (let toggle = 0; toggle < 3; toggle++) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    await sleep(60);
  }
  await until(
    `${expanded} && document.querySelector('#navigator-panel').getBoundingClientRect().left===document.querySelector('.activity-bar').getBoundingClientRect().right`,
  );
  assert.equal(
    await evaluate(`document.querySelector('#navigator-panel').inert`),
    false,
    "reopened navigator is interactive",
  );
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
  await until(`getComputedStyle(document.querySelector('#navigator-panel')).display==='none'`);
  // The new header control must support keyboard activation without auto-hiding under focus.
  await click(button);
  await until(
    `${expanded} && document.querySelector('#navigator-panel').getBoundingClientRect().left===document.querySelector('.activity-bar').getBoundingClientRect().right`,
  );
  await evaluate(`document.querySelector('${pinButton}').focus()`);
  for (const expected of [true, false]) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    assert.equal(await evaluate(pinned), expected, "Space toggles the focused pin button");
    assert.ok(await evaluate(expanded), "pinning only changes mode");
  }
  await move({ x: 1100, y: 500 });
  await sleep(2200);
  assert.ok(
    await evaluate(`${expanded} && document.activeElement.matches('${pinButton}')`),
    "keyboard focus protects the floating panel",
  );
  await evaluate(`document.querySelector('${button}').focus()`);
  await until(`getComputedStyle(document.querySelector('#navigator-panel')).display==='none'`);
  report.keyboardPin = "passed";
  await togglePin();
  await until(`${expanded} && ${pinned}`);
  await until(
    `document.querySelector('#navigator-panel').getBoundingClientRect().left===document.querySelector('.activity-bar').getBoundingClientRect().right`,
  );
  await until(`Boolean(document.querySelector('#chat-panel .copy-button'))`);
  // Exercise the real trigger with the outer clip guard disabled: collapsed
  // chat copy-status spans used to escape to .shell, and Tab reached their
  // invisible buttons, scrolling the navigator about 31px off the left edge.
  await evaluate(`(() => {
    const style = document.createElement('style');
    style.id = 'legacy-overflow';
    style.textContent = '.shell,.app-content{overflow:hidden!important}';
    document.head.append(style);
    document.querySelector('.graph-controls button:last-child').focus();
  })()`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  report.collapsedPanelFocus = await evaluate(`(() => {
    const shell = document.querySelector('.shell');
    const status = document.querySelector('#chat-panel .copy-button .sr-only');
    return { hiddenFocus: !!document.activeElement.closest('#chat-panel,#content-panel'),
      overflow: shell.scrollWidth-shell.clientWidth, scroll: shell.scrollLeft,
      navLeft: document.querySelector('#navigator-panel').getBoundingClientRect().left,
      statusContained: status.offsetParent === status.parentElement };
  })()`);
  assert.deepEqual(report.collapsedPanelFocus, {
    hiddenFocus: false,
    overflow: 0,
    scroll: 0,
    navLeft: activityRight,
    statusContained: true,
  });
  await evaluate(`document.querySelector('#chat-panel .copy-button').focus()`);
  assert.equal(
    await evaluate(`!!document.activeElement.closest('#chat-panel')`),
    false,
    "collapsed panel also blocks programmatic focus",
  );
  await evaluate(`document.querySelector('#legacy-overflow').remove()`);
  await click('[data-action="chat-panel"]');
  await until(`document.querySelector('#chat-panel').getBoundingClientRect().width>100`);
  await evaluate(`document.querySelector('#chat-panel .copy-button').focus({preventScroll:true})`);
  assert.equal(
    await evaluate(`!!document.activeElement.closest('#chat-panel')`),
    true,
    "expanded panel regains focusability",
  );
  await sleep(500);
  report.pinnedChat = await evaluate(
    `({nav:document.querySelector('#navigator-panel').getBoundingClientRect().width,chat:document.querySelector('#chat-panel').getBoundingClientRect().width,stored:__pixTest.state().layout.widths.chat})`,
  );
  assert.ok(Math.abs(report.pinnedChat.chat - 356) < 2, "pinning preserves the saved 356px chat width");
  assert.ok(Math.abs(report.pinnedChat.stored - 356) < 2, "saved width stays within splitter pixel rounding");
  // Focus/scrollIntoView on overflowing content must never pan the workbench
  // itself. Only the navigator's project list is a scrolling surface.
  const checkNavigatorBounds = async () => {
    await move(await point(".session-search input"));
    for (const selector of [".shell", ".app-content"]) {
      await evaluate(`(() => {
        const parent = document.querySelector(${JSON.stringify(selector)});
        const probe = document.createElement('button');
        probe.dataset.boundaryProbe = '';
        probe.style.cssText = 'position:absolute;left:calc(100% + 40px);top:80px;width:20px;height:20px';
        parent.append(probe);
        probe.focus();
        probe.scrollIntoView({block:'nearest',inline:'nearest'});
      })()`);
      const bounds = await evaluate(`(() => {
        const nav = document.querySelector('#navigator-panel').getBoundingClientRect();
        const header = document.querySelector('.navigator-panel .panel-header').getBoundingClientRect();
        const shell = document.querySelector('.shell');
        const content = document.querySelector('.app-content');
        return {navLeft:nav.left, headerLeft:header.left, shellScroll:shell.scrollLeft, contentScroll:content.scrollLeft};
      })()`);
      assert.deepEqual(
        bounds,
        { navLeft: activityRight, headerLeft: activityRight, shellScroll: 0, contentScroll: 0 },
        `${selector}: ${JSON.stringify(bounds)}`,
      );
      await evaluate(`document.querySelector('[data-boundary-probe]').remove()`);
    }
    return true;
  };
  report.pinnedBounds = await checkNavigatorBounds();
  await click(button);
  report.immediateCollapse = await evaluate(`({expanded:${expanded},pinned:${pinned}})`);
  assert.deepEqual(report.immediateCollapse, { expanded: false, pinned: true });
  await click(button);
  assert.ok(await evaluate(expanded), "single click immediately expands");
  await click(button, true);
  assert.ok(await evaluate(`${expanded} && ${pinned}`), "double click does not change pinning");
  await togglePin();
  report.floatingBounds = await checkNavigatorBounds();
  // Both right-side panels must retain pixels when the navigator changes the available space.
  await click('[data-action="tool-panel"]');
  await until(`document.querySelector('#content-panel').getBoundingClientRect().width>100`);
  await sleep(500);
  const rightWidths = () =>
    evaluate(
      `({chat:document.querySelector('#chat-panel').getBoundingClientRect().width,content:document.querySelector('#content-panel').getBoundingClientRect().width,saved:__pixTest.state().layout.widths})`,
    );
  const checkWidths = async () => {
    const widths = await rightWidths();
    assert.ok(Math.abs(widths.chat - 356) < 2, JSON.stringify(widths));
    assert.ok(Math.abs(widths.content - 320) < 2, JSON.stringify(widths));
    assert.equal(widths.saved.chat, 356);
    assert.equal(widths.saved.content, 320);
    return widths;
  };
  await checkWidths();
  await togglePin();
  await until(pinned);
  await sleep(500);
  report.bothPinned = await checkWidths();
  // Check the entire toggle, not just the settled widths: sizing transitions
  // used to move the chat even though its final pixel width was unchanged.
  report.pinnedToggleMotion = [];
  for (const [contentOpen, opening] of [
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ]) {
    if (!contentOpen && !opening) {
      await click('[data-action="tool-panel"]');
      await sleep(500);
    }
    await evaluate(`(() => {
      const rect = () => ['#chat-panel','#content-panel','.branch-messages-inner','.chat-composer'].map(selector => {
        const r=document.querySelector(selector).getBoundingClientRect();
        return {x:r.x,y:r.y,width:r.width,height:r.height};
      });
      window.navigatorMotion = {before:rect(),frames:[]};
      const end=performance.now()+1200;
      const sample=() => {
        // Sample after rendering, so ResizeObserver can apply pixel sizes first.
        setTimeout(() => window.navigatorMotion.frames.push(rect()),0);
        if(performance.now()<end) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    })()`);
    await click(button);
    await until(opening ? expanded : `!(${expanded})`);
    await sleep(800);
    const motion = await evaluate("window.navigatorMotion");
    const maxShift = Math.max(
      ...motion.frames.flatMap((frame) =>
        frame.flatMap((rect, index) => Object.keys(rect).map((key) => Math.abs(rect[key] - motion.before[index][key]))),
      ),
    );
    report.pinnedToggleMotion.push({ contentOpen, opening, maxShift, frames: motion.frames.length });
    assert.ok(motion.frames.length > 0, "toggle has rendered samples");
    assert.equal(
      maxShift,
      0,
      `pinned navigator ${opening ? "expand" : "collapse"} moves right panels by ${maxShift}px`,
    );
    assert.equal((await rightWidths()).chat, 356);
    if (contentOpen) await checkWidths();
  }
  await click('[data-action="tool-panel"]');
  await sleep(500);
  const resize = await point(".navigator-resize");
  await move(resize);
  await send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    buttons: 1,
    clickCount: 1,
    ...resize,
  });
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", buttons: 1, x: resize.x + 80, y: resize.y });
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    buttons: 0,
    clickCount: 1,
    x: resize.x + 80,
    y: resize.y,
  });
  await until(`__pixTest.state().layout.widths.navigator>320`);
  await sleep(500);
  report.afterResize = await checkWidths();
  report.resizedBounds = await checkNavigatorBounds();
  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(home, "navigator-boundary.png"), Buffer.from(screenshot.data, "base64"));
  await send("Page.reload");
  await until(`window.__pixTest && !__pixTest.state().loading && document.querySelector('#navigator-panel')`);
  await until(
    `__pixTest.state().current && document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('layout').panelsSettled`,
  );
  assert.ok(await evaluate(`${pinned} && ${expanded}`), "reload restores the pinned panel");
  // Reload can reset device emulation; give drag checks their intended viewport.
  await setViewport(1280, 800);
  await click('[data-action="chat-panel"]');
  await click('[data-action="tool-panel"]');
  await sleep(800);
  report.afterReload = await checkWidths();
  // Native pixel rendering must still follow the splitter's drag callbacks.
  for (const [panel, selector] of [
    ["chat", ".resize-handle:has(+ #chat-panel)"],
    ["content", ".resize-handle:has(+ #content-panel)"],
  ]) {
    for (const delta of [-40, 40]) {
      const before = await rightWidths();
      const handle = await point(selector);
      await move(handle);
      await send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        button: "left",
        buttons: 1,
        clickCount: 1,
        ...handle,
      });
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", buttons: 1, x: handle.x + delta, y: handle.y });
      assert.equal(
        await evaluate(`getComputedStyle(document.querySelector('#${panel}-panel')).transitionDuration`),
        "0s",
        `${panel} drag disables transitions`,
      );
      await send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        button: "left",
        buttons: 0,
        clickCount: 1,
        x: handle.x + delta,
        y: handle.y,
      });
      await sleep(300);
      const after = await rightWidths();
      assert.ok(Math.abs(after[panel] - before[panel] + delta) < 2, `${panel} follows divider drag`);
      assert.equal(after[panel], after.saved[panel], `${panel} renders the saved pixel width`);
    }
  }
  report.afterRightPanelResize = await checkWidths();
  // Check overlay vs reserved-space layout in a normal and minimum-size window.
  report.modeGeometry = [];
  const geometry = () =>
    evaluate(`(() => {
    const rect = selector => {const r=document.querySelector(selector).getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width};};
    const nav=rect('#navigator-panel'), graph=rect('#graph-panel');
    const header=rect('.navigator-panel .panel-header'), search=rect('.session-search'), list=rect('.navigator-panel .project-list');
    return {nav,graph,header,search,list,viewport:innerWidth,height:innerHeight,
      chat:rect('#chat-panel'),content:rect('#content-panel'),
      navOnTop:!!document.elementFromPoint(document.querySelector('.activity-bar').getBoundingClientRect().right+20,header.bottom+20)?.closest('#navigator-panel')};
  })()`);
  for (const viewport of [1280, 1080]) {
    await setViewport(viewport, 800);
    await sleep(500);
    for (const width of [210, 420]) {
      const previousWidth = await evaluate(`document.querySelector('#navigator-panel').getBoundingClientRect().width`);
      await evaluate(`document.querySelector('.navigator-resize').focus()`);
      const key = width < previousWidth ? "ArrowLeft" : "ArrowRight";
      for (let step = 0; step < Math.ceil(Math.abs(width - previousWidth) / 10); step++) {
        await send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key,
          code: key,
          windowsVirtualKeyCode: key === "ArrowLeft" ? 37 : 39,
        });
        await send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key,
          code: key,
          windowsVirtualKeyCode: key === "ArrowLeft" ? 37 : 39,
        });
      }
      await sleep(500);
      const fixed = await geometry();
      assert.ok(Math.abs(fixed.nav.width - width) < 1, "navigator reaches requested width");
      assert.ok(Math.abs(fixed.graph.x - fixed.nav.right) < 2, "pinned graph starts after navigator");
      assert.ok(
        fixed.navOnTop &&
          fixed.nav.x === activityRight &&
          fixed.search.x >= 0 &&
          Math.abs(fixed.list.bottom - fixed.nav.bottom) <= 2,
        JSON.stringify(fixed),
      );
      if (width === 420) {
        const shot = await send("Page.captureScreenshot", { format: "png" });
        writeFileSync(join(home, `mode-pinned-${viewport}.png`), Buffer.from(shot.data, "base64"));
      }
      await togglePin();
      await until(`!(${pinned}) && ${expanded}`);
      await move(await point(".session-search input"));
      await sleep(500);
      const floating = await geometry();
      assert.equal(floating.graph.x, activityRight, "floating navigator does not shift graph");
      assert.ok(
        floating.navOnTop &&
          floating.nav.x === activityRight &&
          floating.search.right <= floating.nav.right &&
          Math.abs(floating.list.bottom - floating.nav.bottom) <= 2,
        JSON.stringify(floating),
      );
      if (width === 420) {
        const shot = await send("Page.captureScreenshot", { format: "png" });
        writeFileSync(join(home, `mode-floating-${viewport}.png`), Buffer.from(shot.data, "base64"));
      }
      await click(button);
      await until(`!(${expanded})`);
      await sleep(500);
      const hidden = await geometry();
      assert.ok(Math.abs(hidden.graph.width - floating.graph.width) < 2, "floating open/close preserves graph width");
      assert.equal(
        await evaluate(
          `!!document.elementFromPoint(document.querySelector('.activity-bar').getBoundingClientRect().right+20,150)?.closest('#navigator-panel')`,
        ),
        false,
        "hidden navigator does not intercept graph",
      );
      report.modeGeometry.push({ viewport, width, fixed, floating, hiddenGraph: hidden.graph });
      await togglePin();
      await until(`${pinned} && ${expanded}`);
      await sleep(500);
    }
  }
  await move({ x: 900, y: 80 });
  await sleep(2200);
  assert.ok(await evaluate(expanded), "pinned navigator stays open without interaction");
  report.pinnedStaysOpen = true;
  await togglePin();
  await until(`!(${pinned}) && ${expanded}`);
  await move(await point(".session-search input"));
  await sleep(2200);
  assert.ok(await evaluate(expanded), "hovering floating navigator keeps it open");
  await move({ x: 900, y: 80 });
  await until(`!(${expanded})`);
  report.floatingAutoHides = true;
  await click(button);
  await until(expanded);
  // Vue can briefly report the final position before applying enter-from.
  // This checks menu lifecycle, so click only once its trigger stops moving.
  await until(
    `!document.querySelector('#navigator-panel.navigator-enter-active,#navigator-panel.navigator-leave-active') && document.querySelector('#navigator-panel').getBoundingClientRect().left===document.querySelector('.activity-bar').getBoundingClientRect().right`,
  );
  await move(await point(".session-search input"));
  await until(`${expanded} && !(${pinned})`);
  await togglePin();
  if (!(await evaluate(`document.querySelector('.project-main').getAttribute('aria-expanded')==='true'`)))
    await click(".project-main");
  const modeShortcut = (await evaluate("/Mac/i.test(navigator.platform)")) ? 4 : 2;
  report.modeSwitchClosesNavigatorMenus = [];
  for (const [menu, trigger] of [
    ["project", ".project-actions button"],
    ["session", ".session-item"],
  ]) {
    await until(`(() => {
      const trigger = document.querySelector('${trigger}');
      if (!trigger?.checkVisibility() || document.querySelector('#navigator-panel.navigator-enter-active')) return false;
      const r = trigger.getBoundingClientRect();
      return trigger.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
    })()`);
    if (menu === "project") await click(".project-actions button");
    else {
      const row = await point(trigger);
      await move(row);
      await send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        button: "right",
        pointerType: "mouse",
        clickCount: 1,
        ...row,
      });
      await send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        button: "right",
        pointerType: "mouse",
        clickCount: 1,
        ...row,
      });
    }
    await until(`!!document.activeElement.closest('[data-navigator-menu][data-state="open"]')`);
    for (const type of ["keyDown", "keyUp"]) {
      await send("Input.dispatchKeyEvent", {
        type,
        key: "e",
        code: "KeyE",
        windowsVirtualKeyCode: 69,
        modifiers: modeShortcut,
      });
    }
    await until(`document.querySelector('.shell')?.dataset.mode==='pixie'
      && !document.querySelector('[data-navigator-menu]') && document.body.style.pointerEvents!=='none'
      && !document.querySelector('.app-frame').closest('[aria-hidden="true"]')
      && document.activeElement.matches('#pixie-chat-panel textarea')`);
    await click(canvasMode);
    await until(`document.querySelector('.shell')?.dataset.mode==='canvas'
      && document.querySelector('.project-main')?.getAttribute('aria-expanded')==='true'
      && document.querySelector('.session-item')?.checkVisibility()`);
    report.modeSwitchClosesNavigatorMenus.push(menu);
  }
  await togglePin();
  await until(`!(${pinned}) && !document.querySelector('#navigator-panel.navigator-enter-active')`);
  await click(".project-actions button");
  await until(`!!document.querySelector('[data-navigator-menu]')`);
  await evaluate(
    `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('session').projects=[]`,
  );
  await until(`!document.querySelector('[data-navigator-menu]')`);
  await evaluate(`document.activeElement?.blur()`);
  await move({ x: 1100, y: 500 });
  await sleep(2500);
  report.afterMenuUnmount = await evaluate(
    `({expanded:${expanded},pinned:${pinned},focus:document.activeElement.tagName})`,
  );
  assert.equal(report.afterMenuUnmount.expanded, false, "removed menu releases auto-hide");
  // Sample rendered frames through real button clicks.
  report.panelTransitions = [];
  for (const [panel, trigger, metric] of [
    ["navigator", button, "opacity"],
    ["chat", '[data-action="chat-panel"]', "width"],
    ["content", '[data-action="tool-panel"]', "width"],
  ]) {
    for (let toggle = 0; toggle < 2; toggle++) {
      await evaluate(`(() => {
        const panel = document.querySelector('#${panel}-panel');
        const read = () => ({width:panel.getBoundingClientRect().width,opacity:getComputedStyle(panel).display==='none'?0:Number(getComputedStyle(panel).opacity)});
        window.panelMotion = {before:read(),frames:[]};
        window.panelMotionDone = new Promise(resolve => {
          const end = performance.now()+1000;
          const sample = () => {
            window.panelMotion.frames.push(read());
            if(performance.now()<end) requestAnimationFrame(sample);
            else resolve(window.panelMotion);
          };
          requestAnimationFrame(sample);
        });
      })()`);
      await click(trigger);
      const motion = await evaluate("window.panelMotionDone");
      const start = motion.before[metric],
        end = motion.frames.at(-1)[metric];
      const intermediate = motion.frames.filter(
        (frame) => frame[metric] > Math.min(start, end) + 0.01 && frame[metric] < Math.max(start, end) - 0.01,
      );
      assert.ok(Math.abs(end - start) > 0.5, `${panel} toggles`);
      assert.ok(intermediate.length >= 2, `${panel} has multiple intermediate frames`);
      report.panelTransitions.push({ panel, start, end, intermediate: intermediate.length });
    }
  }
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await click('[data-action="chat-panel"]');
  assert.ok(
    await evaluate(
      `getComputedStyle(document.querySelector('#chat-panel')).transitionDuration.split(',').every(value=>parseFloat(value)<0.001)`,
    ),
    "reduced motion disables panel animation",
  );
  assert.equal(errors.length, 0);
  const stores = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s`;
  const layoutStore = `${stores}.get('layout')`;
  const initialLayout = await evaluate(`JSON.parse(JSON.stringify(${layoutStore}.layout))`);
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  async function dragPanel(panel, delta) {
    const before = await evaluate(`document.querySelector('#${panel}-panel').getBoundingClientRect().width`);
    const handle = await point(`.resize-handle:has(+ #${panel}-panel)`);
    await move(handle);
    await send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      buttons: 1,
      clickCount: 1,
      ...handle,
    });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", buttons: 1, x: handle.x - delta, y: handle.y });
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      buttons: 0,
      clickCount: 1,
      x: handle.x - delta,
      y: handle.y,
    });
    await until(`Math.abs(${layoutStore}.layout.widths.${panel}-${before + delta})<2`);
    await until(
      `Math.abs(document.querySelector('#${panel}-panel').getBoundingClientRect().width-${layoutStore}.layout.widths.${panel})<2`,
    );
  }

  // Returning to Canvas restores the user's panel widths and splitter interaction.
  report.settingsSplitterRestore = [];
  await setViewport(1280, 900);
  for (const [showPixie, navigatorClosed] of [
    [true, false],
    [false, true],
  ]) {
    await evaluate(
      `(() => { const l=${layoutStore}; l.layout.navigatorPinned=true; l.layout.collapsed.navigator=${navigatorClosed}; l.layout.collapsed.chat=true; l.layout.collapsed.content=true; l.layout.widths.navigator=248; l.layout.widths.chat=356; l.layout.widths.content=320; })()`,
    );
    await sleep(400);
    await evaluate(
      `(() => { const l=${layoutStore}; l.layout.collapsed.chat=false; l.layout.collapsed.content=false; })()`,
    );
    await sleep(400);
    if (showPixie) {
      await click(pixieMode);
      await until(`${layoutStore}.mode==='pixie' && document.querySelector('#pixie-session-panel')?.checkVisibility()
        && !document.querySelector('#navigator-panel')?.checkVisibility()`);
    }
    await click('[data-action="activity-settings"]');
    await until(`${layoutStore}.screen==='settings'`);
    await click(canvasMode);
    await until(`${layoutStore}.screen==='workbench' && ${layoutStore}.mode==='canvas'`);
    assert.equal(await evaluate(`${layoutStore}.layout.collapsed.navigator`), navigatorClosed);
    await sleep(400);
    for (const panel of ["content", "chat"]) {
      const preferred = panel === "content" ? 320 : 356;
      assert.equal(
        await evaluate(`${layoutStore}.layout.widths.${panel}`),
        preferred,
        "Canvas restores preferred widths",
      );
      await until(
        `(() => { const e=document.querySelector('#${panel}-panel'); return e.getAttribute('data-state')==='expanded' && Math.abs(Number(e.getAttribute('data-panel-size'))/100*e.parentElement.clientWidth-${preferred})<2; })()`,
      );
      await dragPanel(panel, 20);
    }
    report.settingsSplitterRestore.push({ showPixie, navigatorClosed, result: "passed" });
  }
  // A preferred width can become impossible while the cached workbench is
  // hidden. Apply final constraints after restoration so it cannot starve
  // the canvas or leave a stale drag baseline.
  await setViewport(1800, 900);
  await evaluate(
    `(() => { const l=${layoutStore}; l.layout.collapsed.chat=true; l.layout.collapsed.content=true; l.layout.widths.chat=700; l.layout.widths.content=400; })()`,
  );
  await sleep(400);
  await evaluate(
    `(() => { const l=${layoutStore}; l.layout.collapsed.chat=false; l.layout.collapsed.content=false; })()`,
  );
  await sleep(400);
  await click('[data-action="activity-settings"]');
  await until(`${layoutStore}.screen==='settings'`);
  await setViewport(1280, 900);
  await click(canvasMode);
  await until(
    `${layoutStore}.screen==='workbench' && document.querySelector('#chat-panel').getBoundingClientRect().width<700`,
  );
  await sleep(400);
  assert.equal(
    await evaluate(`${layoutStore}.layout.widths.chat`),
    700,
    "automatic constraints preserve the preferred width",
  );
  assert.ok(
    await evaluate(`document.querySelector('#graph-panel').getBoundingClientRect().width>100`),
    "narrowing in Settings leaves a usable canvas",
  );
  await until(
    `(() => { const e=document.querySelector('#chat-panel'); return Math.abs(Number(e.getAttribute('data-panel-size'))/100*e.parentElement.clientWidth-e.getBoundingClientRect().width)<2; })()`,
  );
  await dragPanel("chat", -20);
  report.settingsNarrowWindow = "passed";
  // Navigation must continue after the unsaved-shortcuts confirmation.
  await evaluate(
    `(() => { const l=${layoutStore}; l.layout.collapsed.navigator=true; l.settingsCategory='shortcuts'; l.screen='settings'; })()`,
  );
  await until(`document.querySelector('[data-shortcut-remove]')`);
  await evaluate(`document.querySelector('[data-shortcut-remove]').click()`);
  const rememberedPixie = await evaluate(`${stores}.get('pixie').visible`);
  await click('[data-action="activity-pixie"]');
  await until(`document.querySelector('[data-shortcut-discard]')`);
  await evaluate(`document.querySelector('[data-shortcut-discard]').parentElement.querySelector('button').click()`);
  await until(`!document.querySelector('[data-shortcut-discard]')`);
  assert.ok(
    await evaluate(
      `${layoutStore}.screen==='settings' && !document.querySelector('[data-pixie-card]')?.checkVisibility()`,
    ),
    "cancelling Pixie navigation keeps full-width Settings",
  );
  assert.equal(
    await evaluate(`${stores}.get('pixie').visible`),
    rememberedPixie,
    "cancel preserves the remembered Pixie state",
  );
  await click(canvasMode);
  await until(`document.querySelector('[data-shortcut-discard]')`);
  await evaluate(`document.querySelector('[data-shortcut-discard]').click()`);
  await until(`${layoutStore}.screen==='workbench' && ${layoutStore}.mode==='canvas'`);
  // CDP delivers native key events. Synthetic dispatch/VTU trigger keeps one
  // JS stack and misses Chromium's microtask checkpoint between listeners.
  await setViewport(1800, 900);
  await evaluate(
    `(() => { const l=${layoutStore}; l.layout.collapsed.navigator=true; l.layout.collapsed.chat=true; l.layout.collapsed.content=true; })()`,
  );
  await sleep(400);
  report.canvasKeyboardResize = [];
  for (const panel of ["chat", "content"]) {
    await evaluate(`${layoutStore}.setCollapsed('${panel}', false)`);
    await until(`document.querySelector('#${panel}-panel').getBoundingClientRect().width >= 300`);
    await sleep(400);
    const before = await evaluate(`${layoutStore}.layout.widths.${panel}`);
    await evaluate(`document.querySelector('.resize-handle:has(+ #${panel}-panel)').focus()`);
    assert.equal(await evaluate(`document.activeElement.getAttribute('role')`), "separator");
    for (const key of ["ArrowLeft", "ArrowRight"]) {
      const start = await evaluate(`${layoutStore}.layout.widths.${panel}`);
      await send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key,
        code: key,
        windowsVirtualKeyCode: key === "ArrowLeft" ? 37 : 39,
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key,
        code: key,
        windowsVirtualKeyCode: key === "ArrowLeft" ? 37 : 39,
      });
      await until(`${layoutStore}.layout.widths.${panel} ${key === "ArrowLeft" ? ">" : "<"} ${start}`);
      await sleep(350);
      const saved = await evaluate(`${layoutStore}.layout.widths.${panel}`);
      const rendered = await evaluate(`document.querySelector('#${panel}-panel').getBoundingClientRect().width`);
      assert.ok(Math.abs(rendered - saved) < 2, `${panel} renders native keyboard resize`);
      report.canvasKeyboardResize.push({ panel, key, start, saved });
    }
    assert.ok(
      Math.abs((await evaluate(`${layoutStore}.layout.widths.${panel}`)) - before) < 2,
      `${panel} reverse key restores width`,
    );
    await evaluate(`${layoutStore}.setCollapsed('${panel}', true)`);
    await sleep(400);
  }
  report.activityBarRegressions = "passed";
  await setViewport(1280, 800);
  await evaluate(`${layoutStore}.layout=${JSON.stringify(initialLayout)}`);
  await sleep(600);
  report.result = "passed";
  console.log(JSON.stringify({ home, ...report }, null, 2));
} catch (error) {
  if (cdp?.socket.readyState === WebSocket.OPEN)
    console.log("Failure state", await evaluate(`({state:window.__pixTest?.state(),rects:${rects}})`).catch(String));
  console.error(stderr.slice(-1500));
  throw error;
} finally {
  writeFileSync(join(home, "report.json"), JSON.stringify({ ...report, errors }, null, 2));
  await cdp?.close();
  // The app keeps writing into its home until it is gone; a removal that races it leaves the home behind.
  const exited = new Promise((resolve) => child.once("exit", resolve));
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await Promise.race([exited, pause(5000)]);
  }
  // A passing run has printed its report; a failing one keeps its home, screenshots and profile for inspection.
  if (report.result === "passed") rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
