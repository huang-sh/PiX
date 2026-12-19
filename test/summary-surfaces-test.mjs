import { Cdp } from "./lib/gui-cdp.mjs";
import { spawnElectron } from "./lib/gui-electron.mjs";
// Real CLI and Electron processes, isolated profile, local HTTP model transport.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  realpathSync,
  rmSync,
  renameSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const home = realpathSync(
  mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pix-summary-surfaces-")),
);
const project = join(home, "workspace"),
  agent = join(home, ".pix", "agent");
const artifacts = join(root, "artifacts", "summary-review");
for (const path of [project, agent, artifacts]) mkdirSync(path, { recursive: true });
const env = {
  ...process.env,
  PIX_HOME: home,
  PI_CODING_AGENT_DIR: agent,
  PI_OFFLINE: "1",
  PI_SKIP_VERSION_CHECK: "1",
  PIX_HOST_LINGER_MS: "60000",
};
const calls = [],
  report = { checks: [], fixture: "local deterministic HTTP model; real SDK, CLI, host and Electron" };
const projectSummaryHref = [
  ".pix",
  "memory",
  `--${project.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
  "index.md",
]
  .map(encodeURIComponent)
  .join("/");
let gui, debuggerClient, client;
const server = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    calls.push(body);
    const overview = JSON.stringify(body.messages).includes("summaryTree");
    const text =
      body.model === "summary"
        ? overview
          ? "Reviewed the export investigation and recorded branch results."
          : "## Goal\nInvestigate export rows.\n## Progress\n### Done\n- Recorded the supplied evidence."
        : `Evidence recorded. [Summary index](${projectSummaryHref})`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish_reason, usage) =>
      res.write(
        `data: ${JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason }],
          usage,
        })}\n\n`,
      );
    send({ role: "assistant", content: text }, null);
    send({}, "stop", { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 });
    res.end("data: [DONE]\n\n");
  } catch (error) {
    res.writeHead(500).end(String(error));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
writeFileSync(
  join(agent, "models.json"),
  JSON.stringify({
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        api: "openai-completions",
        apiKey: "local-only",
        models: ["chat", "summary"].map((id) => ({
          id,
          name: id,
          reasoning: false,
          input: ["text"],
          contextWindow: 128000,
          maxTokens: 4096,
          cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 },
        })),
      },
    },
  }),
);
writeFileSync(
  join(agent, "settings.json"),
  JSON.stringify({
    defaultProvider: "fixture",
    defaultModel: "chat",
    defaultProjectTrust: "always",
    enabledExtensions: [],
    retry: { enabled: false },
    conversationArchive: { enabled: true, model: "fixture/summary" },
  }),
);
writeFileSync(join(home, ".pix", "gui.settings.json"), JSON.stringify({ language: "en", closeToTray: false }));
// Seed a persisted Pixie reply so the real Usage page compares both agents.
const pixieDir = join(agent, "pixie", "sessions"),
  pixieTime = new Date().toISOString();
mkdirSync(pixieDir, { recursive: true });
writeFileSync(
  join(pixieDir, "usage-fixture.jsonl"),
  [
    { type: "session", version: 3, id: "pixie-usage-fixture", cwd: join(agent, "pixie"), timestamp: pixieTime },
    { type: "custom", id: "pixie-owner", parentId: null, customType: "pixie.owner", data: {} },
    {
      type: "message",
      id: "pixie-user",
      parentId: "pixie-owner",
      timestamp: pixieTime,
      message: { role: "user", content: "Coordinate fixture work", timestamp: Date.now() },
    },
    {
      type: "message",
      id: "pixie-reply",
      parentId: "pixie-user",
      timestamp: pixieTime,
      message: {
        role: "assistant",
        provider: "fixture",
        model: "chat",
        content: [{ type: "text", text: "Fixture coordination recorded." }],
        stopReason: "stop",
        timestamp: Date.now(),
        usage: {
          input: 40,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 60,
          cost: { input: 0.04, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.06 },
        },
      },
    },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n") + "\n",
);
const ledgerPath = join(project, ".pix", "usage", "summary-usage.jsonl");
const ledger = () => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map(JSON.parse);
const projectIndex = join(project, decodeURIComponent(projectSummaryHref));
function verifyRequests(turns, summaries) {
  assert.equal(calls.filter((call) => call.model === "chat").length, turns, "one chat request per turn");
  assert.equal(calls.filter((call) => call.model === "summary").length, summaries, "summary model requests");
  assert.equal(existsSync(ledgerPath) ? ledger().length : 0, summaries, "summary usage records");
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await sleep(75);
  }
  throw new Error(`Timed out: ${label}`);
}
async function verifyAutomaticIndex(turns, previousRequests) {
  // Follow the published link so a staging directory or the previous turn cannot satisfy this check.
  const meta = await until(() => {
    try {
      const session = readFileSync(projectIndex, "utf8").match(/\]\(\.\/([^)]+)\/index\.md\)/)?.[1];
      if (!session) return;
      const dir = join(dirname(projectIndex), decodeURIComponent(session));
      const data = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
      if (data.nodeCount !== turns || data.pendingNodeIds.length || data.intervals.length !== turns) return;
      assert.match(readFileSync(join(dir, "index.md"), "utf8"), /\]\(\.\/paths\//);
      for (const { nodePath, pathPage } of data.intervals) {
        readFileSync(join(dir, nodePath));
        if (pathPage) assert.match(readFileSync(join(dir, pathPage), "utf8"), /\]\(\.\.\/nodes\//);
      }
      return data;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }, `automatic index for ${turns} turns`);
  verifyRequests(turns, previousRequests);
  assert.equal(meta.intervals.filter((interval) => interval.summaryStatus === "indexed").length, 1);
  assert.equal(meta.intervals.filter((interval) => interval.summaryStatus === "ready").length, turns - 1);
  if (turns === 1) {
    assert.equal(meta.summaryStatus, "indexed");
    assert.equal(meta.overview, null);
  }
}
async function cli(args) {
  const child = spawn(process.execPath, [join(root, "bin/pix.mjs"), "--cwd", project, ...args], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "",
    err = "";
  child.stdout.on("data", (x) => (out += x));
  child.stderr.on("data", (x) => (err += x));
  const timer = setTimeout(() => child.kill(), 45000);
  const code = await new Promise((resolve) => child.once("exit", resolve));
  clearTimeout(timer);
  assert.equal(code, 0, `${args.join(" ")}\n${out}\n${err}`);
  return out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
function verifyLinks(directory) {
  let links = 0;
  for (const name of readdirSync(directory, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(".md"))) {
    const path = join(directory, name);
    for (const [, target] of readFileSync(path, "utf8").matchAll(/\]\((\.\.?\/[^)]+)\)/g)) {
      assert.ok(existsSync(join(dirname(path), decodeURIComponent(target))), `${path}: ${target}`);
      links++;
    }
  }
  return links;
}
const cdp = (method, params) => debuggerClient.send(method, params);
const evaluate = (expression) => debuggerClient.evaluate(expression);
async function click(expression) {
  await cdp("Page.bringToFront");
  await sleep(250);
  const point = await until(
    () =>
      evaluate(`(() => { const e = ${expression}; if (!e || e.disabled) return null;
    e.scrollIntoView({block:'center'}); for(const r of e.getClientRects()) {
      const x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);
      if(r.width && r.height && (hit===e || e.contains(hit))) return {x,y};
    } return null; })()`),
    expression,
  );
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
}
async function screenshot(name, clip) {
  const shot = await cdp("Page.captureScreenshot", { format: "png", ...(clip ? { clip } : {}) });
  writeFileSync(join(artifacts, `${name}.png`), Buffer.from(shot.data, "base64"));
}
try {
  console.log("CLI: index automatically, summarize on request, fork and reuse cache");
  const first = (await cli(["run", "Investigate ) # export 中文", "--json"])).findLast((e) => e.type === "result");
  assert.ok(first);
  Object.assign(process.env, {
    PIX_HOME: home,
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
  });
  const { connectLocalHost } = await import("../server/dist/host/client.js");
  client = await connectLocalHost(project);
  const refresh = () =>
    client.invoke("agent.control", { action: "archiveConversation", graphId: first.snapshot.graph.id }, first.session);
  await verifyAutomaticIndex(1, 0);
  assert.equal((await client.invoke("usage.overview", { range: "all", scope: "project" })).summaries.requests, 0);
  const originalSource = readFileSync(first.session, "utf8");
  assert.equal((await refresh()).generated, 1);
  verifyRequests(1, 2);
  assert.equal((await refresh()).generated, 0);
  verifyRequests(1, 2);
  assert.equal(readFileSync(first.session, "utf8"), originalSource);
  await cli(["run", "Branch A: test recorded failure", "--session", first.session, "--json"]);
  await verifyAutomaticIndex(2, 2);
  assert.equal((await refresh()).generated, 1, "explicit refresh summarizes the new tail");
  verifyRequests(2, 4);
  await cli(["fork", first.nodeId, "Branch B: test recorded success", "--session", first.session, "--json"]);
  await verifyAutomaticIndex(3, 4);
  const archive = await refresh();
  assert.equal(archive.generated, 1, "explicit refresh summarizes the new branch");
  verifyRequests(3, 6);
  const meta = JSON.parse(readFileSync(join(dirname(archive.path), "meta.json"), "utf8"));
  const latestOverview = calls.findLast(
    (call) => call.model === "summary" && JSON.stringify(call.messages).includes("summaryTree"),
  );
  for (const node of [meta.summaryTree[0], ...meta.summaryTree[0].children])
    assert.ok(JSON.stringify(latestOverview.messages).includes(node.title));
  assert.ok(readFileSync(projectIndex, "utf8").includes(meta.overview.text));
  report.links = verifyLinks(join(project, ".pix", "memory"));
  const beforeUsage = await client.invoke("usage.overview", { range: "all", scope: "project" });
  assert.equal(beforeUsage.models.find((m) => m.model === "fixture/summary").usage.input, 120);
  report.checks.push(
    "CLI automatic indexing without model calls, explicit summaries, complete-tree overview, branching, cache, source integrity, relative links and usage",
  );
  await client.close();
  client = undefined;
  await cli(["host", "stop"]);
  renameSync(join(project, ".pix", "memory"), join(project, ".pix", "summaries"));
  await cli(["sessions", "--json"]);
  client = await connectLocalHost(project);
  assert.deepEqual(
    (await client.invoke("usage.overview", { range: "all", scope: "project" })).totals,
    beforeUsage.totals,
  );
  await client.invoke("session.open", { path: first.session });
  assert.equal((await refresh()).generated, 0);
  verifyRequests(3, 6);
  assert.equal(existsSync(join(project, ".pix", "summaries")), false);
  report.checks.push("CLI host restart and legacy-directory migration preserve usage and caches");

  console.log("GUI: launch rebuilt Electron and exercise summary navigation");
  const portServer = createServer();
  await new Promise((resolve) => portServer.listen(0, "127.0.0.1", resolve));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  gui = spawnElectron(root, {
    userDataDir: join(home, "electron"),
    port,
    cwd: root,
    env: { ...env, PIX_PROJECT: project, ELECTRON_DISABLE_SECURITY_WARNINGS: "true", ELECTRON_RENDERER_URL: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  gui.stderr.on("data", (data) => (errors += data));
  const target = await until(async () => {
    if (gui.exitCode !== null) throw new Error(errors);
    try {
      return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(
        (page) => page.type === "page" && !page.url.startsWith("devtools:"),
      );
    } catch {
      return null;
    }
  }, "Electron debugger");
  debuggerClient = new Cdp(target.webSocketDebuggerUrl);
  await debuggerClient.open();
  await until(() => evaluate("window.__pixTest?.state().loading === false"), "renderer ready");
  await evaluate(
    `document.addEventListener('click', e => { window.__lastClick={tag:e.target.tagName,text:e.target.textContent,href:e.target.closest('a')?.getAttribute('href'),prevented:e.defaultPrevented,trusted:e.isTrusted}; })`,
  );
  await evaluate(`window.__pixTest.openSession(${JSON.stringify(first.session)})`);
  await click('document.querySelector("[data-action=archive-conversation]")');
  await until(
    () => evaluate('document.querySelector("[role=dialog]")?.textContent.includes("0 summaries generated")'),
    "GUI cached refresh",
  );
  verifyRequests(3, 6);
  await screenshot("summary-dialog");
  await click('[...document.querySelectorAll("[role=dialog] button")].find(e=>e.textContent.trim()==="Close")');
  const sourceBeforeGui = readFileSync(first.session, "utf8");
  rmSync(join(project, ".pix", "memory"), { recursive: true });
  assert.equal(ledger().length, 6, "deleting derived summaries preserves usage");
  await click('document.querySelector("[data-action=archive-conversation]")');
  await until(
    () => evaluate('document.querySelector("[role=dialog]")?.textContent.includes("3 summaries generated")'),
    "GUI generates summaries",
  );
  verifyRequests(3, 10);
  assert.equal(readFileSync(first.session, "utf8"), sourceBeforeGui);
  await screenshot("summary-generated");
  await click(
    '[...document.querySelectorAll("[role=dialog] button")].find(e=>e.textContent.includes("Open Markdown"))',
  );
  await sleep(500);
  assert.equal(await evaluate('document.querySelector("[role=dialog] [role=alert]")?.textContent ?? ""'), "");
  await click('[...document.querySelectorAll("[role=dialog] button")].find(e=>e.textContent.trim()==="Close")');
  await evaluate('document.querySelector(".prompt-node").dispatchEvent(new MouseEvent("dblclick", {bubbles:true}))');
  await sleep(400);
  await click('[...document.querySelectorAll(".chat .agent-markdown a")].find(e=>e.textContent==="Summary index")');
  await until(
    () => evaluate('document.querySelector("[data-markdown-preview]")?.textContent.includes("archived sessions")'),
    "project markdown",
  );
  await sleep(500);
  // Widen the real splitter so the saved evidence shows readable paragraphs.
  const divider =
    await evaluate(`(() => { const e=document.querySelector('.content').parentElement.previousElementSibling;
    const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...divider, button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: divider.x - 400,
    y: divider.y,
    button: "left",
    buttons: 1,
  });
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: divider.x - 400,
    y: divider.y,
    button: "left",
    clickCount: 1,
  });
  await until(
    () => evaluate('document.querySelector(".content").getBoundingClientRect().width > 600'),
    "wide file preview",
  );
  await sleep(500);
  await screenshot("project-index");
  await evaluate("window.__pixTest.settings()");
  await click('document.querySelector("[data-settings-category=general]")');
  await click('document.querySelector("[data-setting-path=openLinksInApp] [role=switch]")');
  await until(
    () => evaluate('window.pix.invoke("settings.get").then(s => s.app.openLinksInApp === false)'),
    "chat link routing disabled",
  );
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until(
    () => evaluate('document.querySelector("[data-markdown-preview]")?.textContent.includes("archived sessions")'),
    "return to file preview",
  );
  await click('document.querySelector("[data-markdown-preview] a[href*=index]")');
  await until(
    () => evaluate('document.querySelector("[data-markdown-preview]")?.textContent.includes("Exploration paths")'),
    "session link",
  );
  await click('[...document.querySelectorAll("[data-markdown-preview] a")].find(e=>e.textContent==="Project index")');
  await until(
    () => evaluate('document.querySelector("[data-markdown-preview]")?.textContent.includes("archived sessions")'),
    "parent link",
  );
  await click('document.querySelector("[data-markdown-preview] a[href*=index]")');
  await until(
    () => evaluate('document.querySelector("[data-markdown-preview]")?.textContent.includes("Exploration paths")'),
    "session link again",
  );
  await screenshot("session-index");
  await click('document.querySelector("[data-markdown-preview] a[href*=\\"paths/\\"]")');
  await until(
    () => evaluate('document.querySelectorAll("[data-markdown-preview] a[href*=\\"nodes/\\"]").length >= 2'),
    "path history",
  );
  assert.equal(
    await evaluate('document.querySelector("[data-markdown-preview]").textContent.includes("source_jsonl")'),
    false,
  );
  await screenshot("path-history");
  await click('document.querySelector("[data-markdown-preview] a[href*=\\"nodes/\\"]")');
  await until(
    () => evaluate('document.querySelector("[data-markdown-preview]")?.textContent.includes("Parent branch")'),
    "node link",
  );
  await sleep(500);
  await screenshot("node-index");
  verifyRequests(3, 10);
  report.checks.push(
    "GUI cached refresh and fresh generation, retained usage after archive deletion, source integrity, project/session/path/node link clicks with chat link routing disabled, including Chinese and unmatched parentheses",
  );
  await evaluate("window.__pixTest.settings()");
  await click('document.querySelector("[data-settings-category=usage]")');
  await until(
    () => evaluate('document.querySelector(".usage-card-cost strong")?.textContent === "$0.4500"'),
    "Usage statistics",
  );
  const guiUsage = await evaluate('window.pix.invoke("usage.overview",{range:"all",scope:"project"})');
  assert.deepEqual(guiUsage.totals, (await client.invoke("usage.overview", { range: "all", scope: "project" })).totals);
  assert.equal(guiUsage.totals.input, beforeUsage.totals.input + 80);
  assert.equal(guiUsage.models.find((m) => m.model === "fixture/summary").usage.input, 200);
  assert.equal(
    guiUsage.agents.find((row) => row.agent === "canvas").usage.input,
    260,
    "summary stays included in canvas usage",
  );
  assert.equal(guiUsage.agents.find((row) => row.agent === "pixie").usage.input, 40);
  assert.equal(guiUsage.summaries.usage.input, 200);
  assert.equal(guiUsage.summaries.requests, 10);
  assert.equal(await evaluate('document.querySelectorAll("[data-usage-agent]").length'), 2);
  assert.equal(await evaluate('document.querySelectorAll("[data-usage-source-row]").length'), 3);
  assert.equal(
    await evaluate('document.querySelector("[data-usage-source-row=summary] .usage-agent-name strong").textContent'),
    "Memory",
  );
  await click('document.querySelector("[data-agent-toggle=summary]")');
  assert.equal(await evaluate('document.querySelector(".usage-agent-details dd").textContent'), "200");
  await click('document.querySelector("[data-agent-toggle=canvas]")');
  assert.equal(await evaluate('document.querySelector(".usage-agent-details dd").textContent'), "260");
  await click('document.querySelector("[data-agent-toggle=pixie]")');
  assert.equal(await evaluate('document.querySelectorAll(".usage-agent-details").length'), 1);
  assert.equal(await evaluate('document.querySelector(".usage-agent-details dd").textContent'), "40");
  await click('document.querySelector("[data-agent-toggle=pixie]")');
  await click('document.querySelector("[data-trend-metric=tokens]")');
  assert.equal(await evaluate('document.querySelector(".usage-trend-readout strong").textContent'), "450");
  await click('document.querySelector("[data-trend-metric=cost]")');
  await screenshot("usage");
  await click('document.querySelector("[data-usage-detail=summaries]")');
  assert.equal(await evaluate('document.querySelector("[data-summary-cost]").textContent'), "$0.3000");
  assert.equal(await evaluate('document.querySelectorAll("[data-summary-record]").length'), 10);
  await evaluate(
    '(()=>{const e=document.querySelector("[data-summary-search]");e.value="no matching session";e.dispatchEvent(new Event("input",{bubbles:true}));})()',
  );
  await until(() => evaluate('document.querySelectorAll("[data-summary-record]").length === 0'), "search records");
  await click('document.querySelector("[data-summary-clear]")');
  assert.equal(await evaluate('document.querySelectorAll("[data-summary-record]").length'), 10);
  await evaluate(
    '(()=>{const e=document.querySelector("[data-summary-status]");e.value="error";e.dispatchEvent(new Event("change",{bubbles:true}));})()',
  );
  await until(() => evaluate('document.querySelectorAll("[data-summary-record]").length === 0'), "filter status");
  await click('document.querySelector("[data-summary-clear]")');
  await click('document.querySelector(".usage-record-toggle")');
  assert.equal(await evaluate('document.querySelector(".usage-record-expanded dd").textContent'), "20");
  assert.equal(await evaluate('document.querySelector("[data-summary-next]").disabled'), true);
  await evaluate('document.querySelector("[data-summary-history]").scrollIntoView({block:"start"})');
  assert.equal(
    await evaluate(
      '(()=>{const e=document.querySelector(".usage-toolbar"),r=e.getBoundingClientRect();return r.top>=0&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})()',
    ),
    true,
    "period and scope controls stay visible when scrolling records",
  );
  await screenshot("usage-records");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1000, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  assert.equal(
    await evaluate(
      'document.querySelector("[data-usage-settings]").scrollWidth <= document.querySelector("[data-usage-settings]").clientWidth + 1',
    ),
    true,
    "narrow settings panel contains its tables",
  );
  await screenshot("usage-records-narrow");
  await click('document.querySelector("[data-usage-detail=models]")');
  await evaluate('document.querySelector(".usage-headline").scrollIntoView({block:"start"})');
  await sleep(300);
  await screenshot("usage-narrow");
  // Add another project's durable ledger after the baseline assertions so the
  // same UI and host can exercise cross-project summary comparisons.
  const otherProject = join(home, "other-project");
  mkdirSync(join(otherProject, ".pix", "usage"), { recursive: true });
  writeFileSync(
    join(otherProject, ".pix", "usage", "summary-usage.jsonl"),
    JSON.stringify({
      ...ledger()[0],
      id: "other-summary-request",
      projectPath: otherProject,
      sessionPath: join(otherProject, "archived.jsonl"),
      sessionId: "other-session",
    }) + "\n",
  );
  const appSettingsPath = join(home, ".pix", "gui.settings.json");
  const appSettings = JSON.parse(readFileSync(appSettingsPath, "utf8"));
  appSettings.recentProjects.push({
    id: `local:${otherProject}`,
    project: { name: "Other project", path: otherProject },
    sessions: [],
    lastOpened: new Date().toISOString(),
  });
  writeFileSync(appSettingsPath, JSON.stringify(appSettings));
  async function usageSelect(selector, value) {
    await evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event("change",{bubbles:true}));})()`,
    );
    await until(
      () => evaluate('document.querySelector("[data-usage-settings]").getAttribute("aria-busy") === "false"'),
      "filtered usage",
    );
  }
  const summaryFilter = { range: "all", scope: "all", source: "summary" };
  const cliSummaries = await client.invoke("usage.overview", summaryFilter);
  assert.equal(cliSummaries.totals.input, 220);
  assert.deepEqual(
    cliSummaries.projects.map((row) => row.usage.input),
    [200, 20],
  );
  await click('document.querySelector("[data-usage-source-select=summary]")');
  await until(
    () => evaluate('document.querySelector(".usage-card-cost strong").textContent === "$0.3300"'),
    "summary totals across projects",
  );
  await click('document.querySelector("[data-usage-detail=projects]")');
  assert.equal(await evaluate('document.querySelectorAll("[data-usage-project-row]").length'), 2);
  const currentProjectId = cliSummaries.projects.find((row) => row.path === project).id;
  await click(`document.querySelector('[data-usage-project-row=${JSON.stringify(currentProjectId)}]')`);
  await until(
    () =>
      evaluate(
        'document.querySelector("[data-usage-detail=sessions]").getAttribute("aria-selected") === "true" && document.querySelector("[data-usage-settings]").getAttribute("aria-busy") === "false"',
      ),
    "project drilldown",
  );
  assert.equal(await evaluate('document.querySelector("[data-usage-source]").value'), "summary");
  const chosenSession = cliSummaries.sessions.find((row) => row.project?.id === currentProjectId);
  await usageSelect("[data-usage-session]", chosenSession.key);
  const combined = { ...summaryFilter, projectId: currentProjectId, sessionKey: chosenSession.key };
  const cliCombined = await client.invoke("usage.overview", combined);
  const guiCombined = await evaluate(`window.pix.invoke("usage.overview",${JSON.stringify(combined)})`);
  assert.deepEqual(guiCombined.totals, cliCombined.totals);
  assert.equal(guiCombined.sessions.length, 1);
  assert.equal(guiCombined.summaries.requests > 0, true);
  assert.equal(
    await evaluate('document.querySelector(".usage-total-metrics dd").textContent'),
    String(cliCombined.totals.input),
  );
  await usageSelect("[data-usage-source]", "pixie");
  await until(
    () => evaluate('document.querySelector(".usage-card-cost strong").textContent === "$0"'),
    "incompatible session/source is empty",
  );
  await usageSelect("[data-usage-source]", "canvas");
  assert.equal(
    (await client.invoke("usage.overview", { ...combined, source: "canvas" })).totals.input >= cliCombined.totals.input,
    true,
  );
  await usageSelect("[data-usage-project]", `local:${otherProject}`);
  assert.equal(
    await evaluate('document.querySelector("[data-usage-session]").value'),
    "",
    "changing projects clears the session",
  );
  await usageSelect("[data-usage-source]", "summary");
  await until(
    () => evaluate('document.querySelector(".usage-card-cost strong").textContent === "$0.0300"'),
    "other project summary",
  );
  await click('document.querySelector("[data-usage-range=custom]")');
  const localDate = new Date();
  const dateText = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, "0")}-${String(localDate.getDate()).padStart(2, "0")}`;
  for (const selector of ["[data-usage-from]", "[data-usage-to]"]) {
    await evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(dateText)};e.dispatchEvent(new Event("input",{bubbles:true}));})()`,
    );
  }
  await until(
    () => evaluate('document.querySelector("[data-usage-settings]").getAttribute("aria-busy") === "false"'),
    "custom date query",
  );
  assert.equal(
    (
      await client.invoke("usage.overview", {
        range: "custom",
        from: dateText,
        to: dateText,
        scope: "all",
        source: "summary",
        projectId: `local:${otherProject}`,
      })
    ).totals.input,
    20,
  );
  await screenshot("usage-combined");
  await click('document.querySelector("[data-usage-reset]")');
  await until(
    () => evaluate('document.querySelector(".usage-card-cost strong").textContent === "$0.4800"'),
    "reset filters",
  );
  report.checks.push(
    "GUI and CLI combined date/project/session/source filters, Memory across two projects, drilldown, incompatible combinations and resetting verified",
  );
  await click('document.querySelector("[data-settings-category=general]")');
  await evaluate(
    '(()=>{const e=document.querySelector("[data-setting-path=language] select");e.value="zh-CN";e.dispatchEvent(new Event("change",{bubbles:true}));})()',
  );
  await until(
    () => evaluate('document.querySelector("[data-settings-category=usage]").textContent.includes("用量")'),
    "Chinese locale",
  );
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1050, deviceScaleFactor: 1, mobile: false });
  await click('document.querySelector("[data-settings-category=usage]")');
  await until(() => evaluate('!!document.querySelector(".usage-card-cost strong")'), "Chinese usage");
  await usageSelect("[data-usage-source]", "summary");
  await screenshot("usage-zh");
  await screenshot(
    "usage-categories",
    await evaluate(
      '(()=>{const r=document.querySelector(".usage-sources").getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,scale:1};})()',
    ),
  );
  await click('document.querySelector("[data-settings-category=appearance]")');
  await evaluate("document.querySelector('[data-theme-option=dark]').click()");
  await until(
    () =>
      evaluate(
        'document.documentElement.dataset.theme === "dark" && !document.querySelector("[data-theme-option=dark]").disabled',
      ),
    "dark theme",
  );
  await click('document.querySelector("[data-settings-category=usage]")');
  await until(() => evaluate('!!document.querySelector(".usage-card-cost strong")'), "dark usage");
  await screenshot("usage-dark");
  await click('document.querySelector("[data-usage-detail=summaries]")');
  await click('document.querySelector(".usage-record-toggle")');
  await screenshot("usage-records-dark");
  report.checks.push(
    "GUI agent comparison matches CLI totals and retains summary usage; agent expansion, trend metric switch, detail tabs, summary subtotal, search, status filter, record expansion and narrow layout verified",
  );
  report.checks.push("Sticky period/scope controls, Chinese locale and dark theme verified");
  const unknownAttempt = {
    ...ledger()[0],
    id: "unknown-memory-request",
    projectPath: otherProject,
    sessionPath: join(otherProject, "unknown.jsonl"),
    sessionId: "unknown-session",
    usageStatus: "unavailable",
    status: "aborted",
  };
  delete unknownAttempt.usage;
  const otherLedger = join(otherProject, ".pix", "usage", "summary-usage.jsonl");
  writeFileSync(otherLedger, readFileSync(otherLedger, "utf8") + JSON.stringify(unknownAttempt) + "\n");
  const partial = await client.invoke("usage.overview", { ...summaryFilter, projectId: `local:${otherProject}` });
  assert.equal(partial.totals.input, 20);
  assert.equal(partial.usageUnavailable, undefined, "known subtotal is retained with an unavailable attempt");
  assert.equal(partial.summaries.unavailable, 1);
  const unknownKey = partial.sessions.find((row) => row.id === "unknown-session").key;
  const unknownFilters = { ...summaryFilter, projectId: `local:${otherProject}`, sessionKey: unknownKey };
  const unknownUsage = await client.invoke("usage.overview", unknownFilters);
  assert.equal(unknownUsage.usageUnavailable, true);
  assert.equal(unknownUsage.todayUsageUnavailable, true);
  assert.equal(unknownUsage.projects[0].usageUnavailable, true);
  assert.equal(unknownUsage.models[0].usageUnavailable, true);
  assert.deepEqual(
    await evaluate(`window.pix.invoke("usage.overview",${JSON.stringify(unknownFilters)}).then(v=>v.totals)`),
    unknownUsage.totals,
  );
  await usageSelect("[data-usage-source]", "summary");
  await usageSelect("[data-usage-project]", `local:${otherProject}`);
  await usageSelect("[data-usage-session]", unknownKey);
  await until(
    () => evaluate('document.querySelector(".usage-card-cost strong").textContent === "—"'),
    "unknown Memory total",
  );
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".usage-total-metrics dd")].map(e=>e.textContent)'), [
    "—",
    "—",
    "—",
    "—",
  ]);
  assert.equal(await evaluate('document.querySelector(".usage-trend-readout strong").textContent'), "—");
  assert.equal(await evaluate('document.querySelector("[data-summary-cost]").textContent'), "—");
  await evaluate('document.querySelector(".usage-headline").scrollIntoView({block:"center"})');
  await screenshot("usage-unavailable");
  await evaluate(
    '(()=>{const e=document.querySelector("[data-summary-search]");e.value="no match";e.dispatchEvent(new Event("input",{bubbles:true}));const s=document.querySelector("[data-summary-status]");s.value="completed";s.dispatchEvent(new Event("change",{bubbles:true}));})()',
  );
  await click('document.querySelector("[data-usage-detail=sessions]")');
  await evaluate(
    '(()=>{const e=document.querySelector("[data-usage-session-search]");e.value="no match";e.dispatchEvent(new Event("input",{bubbles:true}));})()',
  );
  assert.equal(await evaluate('document.querySelectorAll("[data-usage-session-row]").length'), 0);
  await click('document.querySelector("[data-usage-reset]")');
  await until(
    () => evaluate('document.querySelector(".usage-card-cost strong").textContent === "$0.4800"'),
    "clear all filters including local searches",
  );
  assert.equal(await evaluate('document.querySelector("[data-usage-session-search]").value'), "");
  assert.equal(await evaluate('document.querySelectorAll("[data-usage-session-row]").length > 0'), true);
  await click('document.querySelector("[data-usage-detail=summaries]")');
  assert.equal(await evaluate('document.querySelector("[data-summary-search]").value'), "");
  assert.equal(await evaluate('document.querySelector("[data-summary-status]").value'), "all");
  assert.equal(await evaluate('document.querySelectorAll("[data-summary-record]").length'), 10);
  report.checks.push(
    "Unreported Memory remains unknown in GUI/CLI totals and groups; global reset clears session search, Memory search and status",
  );
  report.passed = true;
  report.summaryRequests = ledger().length;
  report.totals = guiUsage.totals;
  rmSync(join(artifacts, "failure.png"), { force: true });
} catch (error) {
  report.error = String(error.stack ?? error);
  if (debuggerClient?.socket.readyState === WebSocket.OPEN) {
    report.screen = await evaluate("document.body.innerText");
    await screenshot("failure");
    report.state = await evaluate("({click:window.__lastClick,state:window.__pixTest.state()})");
  }
  throw error;
} finally {
  writeFileSync(join(artifacts, "report.json"), JSON.stringify(report, null, 2));
  await debuggerClient?.close();
  if (gui && gui.exitCode === null && gui.signalCode === null) {
    const stopped = new Promise((resolve) => gui.once("close", resolve));
    const force = setTimeout(() => gui.kill("SIGKILL"), 5000);
    gui.kill("SIGTERM");
    try {
      await stopped;
    } finally {
      clearTimeout(force);
    }
  }
  await client?.close();
  try {
    await cli(["host", "stop", "--force"]);
  } catch {}
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  console.log(JSON.stringify(report, null, 2));
}
