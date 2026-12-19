import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Cdp } from "../lib/gui-cdp.mjs";
import { launchElectron } from "../lib/gui-electron.mjs";

// Build first. This fixture uses only a synthetic 1x1 PNG and an offline faux model.
const root = process.cwd();
const home = mkdtempSync(join(tmpdir(), "pix-pixie-images-"));
const project = join(home, "project");
const agent = join(home, ".pix", "agent");
const fixture = join(home, "synthetic.png");
mkdirSync(project, { recursive: true });
mkdirSync(join(agent, "extensions"), { recursive: true });
writeFileSync(
  fixture,
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
);
writeFileSync(
  join(agent, "settings.json"),
  JSON.stringify({ defaultProvider: "faux", defaultModel: "image-test", conversationArchive: { enabled: false } }),
);
writeFileSync(
  join(agent, "extensions", "image-test.js"),
  `import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
export default pi => {
  const faux = fauxProvider({ models: [{ id: "image-test", contextWindow: 128000, input: ["text", "image"] }] });
  pi.registerProvider(faux.provider);
  faux.setResponses([context => {
    const user = context.messages.findLast(message => message.role === "user");
    if (!JSON.stringify(user).includes('"type":"image"')) throw new Error("Synthetic image was not delivered");
    return fauxAssistantMessage("Synthetic image received.");
  }]);
}`,
);
writeFileSync(
  join(home, ".pix", "gui.settings.json"),
  JSON.stringify({ openLastSessionOnStartup: false, closeToTray: false, restoreLastConversation: true }),
);

let stderr = "";
const results = {};
async function launch() {
  const port = 13000 + Math.floor(Math.random() * 1000);
  const launched = launchElectron(root, {
    userDataDir: join(home, "electron"),
    port,
    cwd: root,
    env: { ...process.env, PIX_HOME: home, PIX_PROJECT: project, PI_OFFLINE: "1" },
  });
  launched.child.stderr.on("data", (data) => (stderr += data));
  let page;
  const deadline = Date.now() + 30_000;
  while (!page && Date.now() < deadline) {
    try {
      page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((item) => item.type === "page");
    } catch {}
    if (!page) await sleep(100);
  }
  assert.ok(page, stderr);
  const cdp = new Cdp(page.webSocketDebuggerUrl, { timeoutMs: 60_000 });
  await cdp.open();
  const eagerImages = `window.IntersectionObserver=class { constructor(callback){ this.callback=callback; } observe(){ this.callback([{isIntersecting:true}]); } disconnect(){} };`;
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: eagerImages });
  await cdp.evaluate(eagerImages);
  return { ...launched, cdp };
}
async function until(cdp, expression, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (!(await cdp.evaluate(expression))) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${expression}\n${stderr.slice(-3000)}`);
    await sleep(100);
  }
}
const openPixie = async (cdp, requireImageModel = false) => {
  await until(cdp, "window.__pixTest && !__pixTest.state().loading");
  await cdp.evaluate(
    "if (!document.querySelector('[data-pixie-card]')) document.querySelector('[data-pixie-sprite]').click() ",
  );
  await until(cdp, "document.querySelector('[data-pixie-card] textarea')");
  await cdp.evaluate(
    "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie').ensure()",
  );
  if (requireImageModel)
    await until(
      cdp,
      "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie').snapshot?.runtime?.model?.input?.includes('image')",
    );
};
const imageVisible = (cdp) =>
  until(
    cdp,
    "[...document.querySelectorAll('[data-pixie-card] .message-images img')].some(img => img.complete && img.naturalWidth > 0)",
  );

let app;
try {
  app = await launch();
  await openPixie(app.cdp, true);
  const document = await app.cdp.send("DOM.getDocument");
  const picker = await app.cdp.send("DOM.querySelector", {
    nodeId: document.root.nodeId,
    selector: "[data-pixie-card] input.composer-image-picker",
  });
  assert.ok(picker.nodeId, "Pixie image picker not found");
  await app.cdp.send("DOM.setFileInputFiles", { nodeId: picker.nodeId, files: [fixture] });
  await app.cdp.evaluate(
    "document.querySelector('[data-pixie-card] input.composer-image-picker').dispatchEvent(new Event('change', { bubbles:true }))",
  );
  await until(app.cdp, "document.querySelectorAll('[data-pixie-card] .composer-images img').length === 1");
  await app.cdp.evaluate(`(() => {
    const textarea=document.querySelector('[data-pixie-card] textarea');
    textarea.value='Synthetic image history regression';
    textarea.dispatchEvent(new Event('input', { bubbles:true }));
    document.querySelector('[data-pixie-card] [data-action=composer-submit]').click();
  })()`);
  await until(
    app.cdp,
    `(() => { const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie'); return !p.running && p.snapshot?.projection.messages.some(message => message.images?.length); })()`,
  );
  await app.cdp.evaluate(`(() => {
    const button=[...document.querySelectorAll('[data-pixie-card] .message-images button')].at(-1);
    button?.scrollIntoView({block:'center'});
    button?.closest('.branch-messages')?.dispatchEvent(new Event('scroll'));
  })()`);
  await imageVisible(app.cdp);
  results.sentAndVisible = true;
  const session = await app.cdp.evaluate(
    "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie').snapshot.session.path",
  );

  await app.cdp.evaluate(`(async () => {
    const p=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie');
    await p.newSession();
    await p.switchSession(${JSON.stringify(session)});
  })()`);
  await imageVisible(app.cdp);
  results.visibleAfterSessionSwitch = true;

  await app.cdp.send("Page.reload");
  await openPixie(app.cdp);
  await app.cdp.evaluate(
    "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie').hide()",
  );
  await until(app.cdp, "!document.querySelector('[data-pixie-card]').getClientRects().length");
  await app.cdp.evaluate(
    "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie').show()",
  );
  await until(app.cdp, "document.querySelector('[data-pixie-card]').getClientRects().length");
  await imageVisible(app.cdp);
  results.visibleAfterReload = true;
  await app.cdp.close();
  await app.stop();

  app = await launch();
  await openPixie(app.cdp);
  await app.cdp.evaluate(
    "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie').hide()",
  );
  await until(app.cdp, "!document.querySelector('[data-pixie-card]').getClientRects().length");
  await app.cdp.evaluate(
    "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie').show()",
  );
  await until(app.cdp, "document.querySelector('[data-pixie-card]').getClientRects().length");
  await imageVisible(app.cdp);
  results.visibleAfterRestart = true;
  console.log(JSON.stringify(results, null, 2));
} finally {
  await app?.cdp?.close().catch(() => {});
  await app?.stop().catch(() => {});
  rmSync(home, { recursive: true, force: true });
}
