import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { launchElectron } from "./lib/gui-electron.mjs";
import { Cdp } from "./lib/gui-cdp.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
mkdirSync(join(root, "artifacts"), { recursive: true });
const home = mkdtempSync(join(root, "artifacts", "gui-worktree-"));
const workspace = join(home, "workspace");
const agent = join(home, ".pix", "agent");
const modelRequests = join(home, "model-requests.jsonl");
mkdirSync(workspace);
mkdirSync(join(agent, "extensions"), { recursive: true });
const git = (...args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
git("init", "--initial-branch=main");
writeFileSync(join(workspace, "isolated.txt"), "committed\n");
git("add", "isolated.txt");
git(
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.com",
  "-c",
  "commit.gpgsign=false",
  "commit",
  "-m",
  "fixture",
);
writeFileSync(join(workspace, "isolated.txt"), "uncommitted original\n");
writeFileSync(
  join(agent, "settings.json"),
  JSON.stringify({
    defaultProvider: "faux",
    defaultModel: "worktree-test",
    defaultProjectTrust: "always",
    conversationArchive: { enabled: false },
  }),
);
writeFileSync(
  join(home, ".pix", "gui.settings.json"),
  JSON.stringify({
    language: "zh-CN",
    openLastSessionOnStartup: false,
    layout: {
      version: 3,
      widths: { navigator: 200, chat: 356, content: 600 },
      collapsed: { navigator: false, chat: true, content: true },
      minimap: false,
    },
  }),
);
writeFileSync(
  join(agent, "extensions", "worktree-test.js"),
  `
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
import { getSystemMessageText } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
import { appendFileSync } from "node:fs";
export default pi => {
  const faux = fauxProvider({ models: [{ id: "worktree-test", contextWindow: 128000 }] });
  pi.registerProvider(faux.provider);
  const respond = async context => {
    faux.appendResponses([respond]);
    const user = [...context.messages].reverse().find(message => message.role === "user");
    const text = typeof user?.content === "string" ? user.content : user?.content?.filter(part => part.type === "text").map(part => part.text).join("");
    const systemPrompt = context.messages.filter(message => message.role === "system").map(getSystemMessageText).join("\\n");
    appendFileSync(${JSON.stringify(modelRequests)}, JSON.stringify({ text, systemPrompt }) + "\\n");
    if (!text?.startsWith("Isolated task")) return fauxAssistantMessage("Root ready.");
    if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("Isolated write complete.");
    await new Promise(resolve => setTimeout(resolve, 1500));
    return fauxAssistantMessage([fauxToolCall("write", { path: "isolated.txt", content: text + "\\n" })], { stopReason: "toolUse" });
  };
  faux.setResponses([respond]);
}
`,
);

const port = 10000 + Math.floor(Math.random() * 1000);
const { child, stop } = launchElectron(root, {
  userDataDir: join(home, "electron"),
  port,
  xvfb: true,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "",
    ELECTRON_RENDERER_URL: "",
    PIX_HOME: home,
    PIX_PROJECT: workspace,
    PI_OFFLINE: "1",
    ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
  },
});
let stderr = "",
  cdp;
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});
async function until(check) {
  const deadline = Date.now() + 30000;
  let failure;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Electron exited ${child.exitCode}\n${stderr}`);
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      failure = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw failure ?? new Error("GUI condition timed out");
}
async function click(selector) {
  let previous;
  const point = await until(async () => {
    const current = await cdp.evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) throw Error('Missing click target: ' + ${JSON.stringify(selector)});
      const r = element.getBoundingClientRect();
      const point = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      return element.contains(document.elementFromPoint(point.x, point.y)) ? point : null;
    })()`);
    const stable =
      current && previous && Math.abs(current.x - previous.x) < 0.5 && Math.abs(current.y - previous.y) < 0.5;
    previous = current;
    return stable ? current : undefined;
  });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...point });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...point });
}
async function checkWorktreePopover(surface) {
  const position = await cdp.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(surface + " textarea")}).getBoundingClientRect();
    const popup = document.querySelector('.composer-worktree-popover').getBoundingClientRect();
    return { input: { left: input.left, right: input.right, top: input.top, bottom: input.bottom },
      popup: { left: popup.left, right: popup.right, top: popup.top, bottom: popup.bottom },
      hasExplanation: Boolean(document.querySelector('.composer-worktree-hint')) };
  })()`);
  const { input, popup } = position;
  assert.equal(
    Math.min(input.right, popup.right) > Math.max(input.left, popup.left) &&
      Math.min(input.bottom, popup.bottom) > Math.max(input.top, popup.top),
    false,
    `Worktree settings overlap the prompt: ${JSON.stringify(position)}`,
  );
  assert.equal(position.hasExplanation, false);
  return position;
}
async function submit(text, worktree, branchName) {
  await until(() => cdp.evaluate("Boolean(document.querySelector('.draft-node textarea:not(:disabled)'))"));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await cdp.evaluate("Boolean(document.querySelector('.draft-node .composer-worktree'))"), false);
  if (worktree) {
    const height = await cdp.evaluate("document.querySelector('.draft-node').getBoundingClientRect().height");
    await click(".draft-node .composer-worktree-trigger");
    const selector = ".composer-worktree-popover .composer-worktree [role=checkbox]";
    await until(() => cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`));
    assert.equal(
      await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).getAttribute("aria-checked") === "true"`),
      false,
    );
    await click(selector);
    assert.equal(
      await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).getAttribute("aria-checked") === "true"`),
      true,
    );
    if (branchName) {
      await click(".composer-worktree-popover .composer-worktree-branch");
      await cdp.send("Input.insertText", { text: branchName });
      assert.equal(
        await cdp.evaluate("document.querySelector('.composer-worktree-popover .composer-worktree-branch').value"),
        branchName,
      );
      const popupWidth = await cdp.evaluate(
        "document.querySelector('.composer-worktree-popover').getBoundingClientRect().width",
      );
      assert.ok(popupWidth >= 260 && popupWidth <= 304, `Unexpected popover width: ${popupWidth}`);
      await checkWorktreePopover(".draft-node");
      const clip = await cdp.evaluate(`(() => {
        const draft = document.querySelector('.draft-node').getBoundingClientRect();
        const popover = document.querySelector('.composer-worktree-popover').getBoundingClientRect();
        const x = Math.max(0, Math.min(draft.left, popover.left) - 12);
        const y = Math.max(0, Math.min(draft.top, popover.top) - 12);
        return { x, y, width: Math.max(draft.right, popover.right) - x + 12,
          height: Math.max(draft.bottom, popover.bottom) - y + 12, scale: 1 };
      })()`);
      const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip });
      writeFileSync(join(home, "worktree-settings.png"), Buffer.from(shot.data, "base64"));
    }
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
    await until(() => cdp.evaluate("!document.querySelector('.composer-worktree-popover')"));
    assert.ok(
      Math.abs((await cdp.evaluate("document.querySelector('.draft-node').getBoundingClientRect().height")) - height) <
        1,
    );
  }
  await click(".draft-node textarea");
  await cdp.send("Input.insertText", { text });
  await until(() =>
    cdp.evaluate("Boolean(document.querySelector('.draft-node [data-action=composer-submit]:not(:disabled)'))"),
  );
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  return until(() =>
    cdp.evaluate(`__pixTest.state().current.projection.nodes.find(node => node.title === ${JSON.stringify(text)})`),
  );
}
try {
  cdp = await until(async () => {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = pages.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    if (!page) return;
    return new Cdp(page.webSocketDebuggerUrl).open();
  });
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await until(() =>
    cdp.evaluate(
      "window.__pixTest?.state().loading === false && Boolean(document.querySelector('.graph-empty button'))",
    ),
  );
  await cdp.evaluate(
    "window.__worktreeNotices = []; window.pix.onEvent(event => { if (event.type === 'notice') window.__worktreeNotices.push(event.payload); });",
  );
  await click(".graph-empty button");
  await until(() => cdp.evaluate("__pixTest.state().current?.runtime.available"));
  await cdp.evaluate(
    "window.pix.invoke('agent.control', { action: 'setModel', provider: 'faux', modelId: 'worktree-test' })",
  );
  const rootNode = await submit("Worktree fixture root", false);
  await until(() => cdp.evaluate("__pixTest.state().current.graph.runs.every(run => run.status !== 'running')"));
  const branches = [];
  const customBranch = "feature/gui-task-a";
  for (const [text, branchName] of [
    ["Isolated task A", customBranch],
    ["Isolated task B", undefined],
  ]) {
    await cdp.evaluate(`__pixTest.selectNode(${JSON.stringify(rootNode.id)})`);
    const selector = `[data-id=${JSON.stringify(rootNode.id)}] .node-add`;
    await until(() => cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`));
    await click(selector);
    branches.push(await submit(text, true, branchName));
  }
  await until(() => cdp.evaluate("__pixTest.state().current.graph.runs.every(run => run.status !== 'running')"));
  const snapshot = await cdp.evaluate("__pixTest.state().current");
  const requests = readFileSync(modelRequests, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const rootRequest = requests.find((request) => request.text === "Worktree fixture root");
  assert.ok(rootRequest);
  assert.ok(!rootRequest.systemPrompt.includes("<git_worktree>"));
  const records = branches.map((node) => {
    assert.ok(node.branchId && node.branchId !== "main");
    const file = join(`${snapshot.session.path}.pix-tree`, `${node.branchId}.jsonl`);
    const header = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
    assert.notEqual(header.cwd, workspace);
    const location = relative(workspace, header.cwd);
    assert.ok(location === ".." || location.startsWith(`..${sep}`) || isAbsolute(location));
    assert.equal(readFileSync(join(header.cwd, "isolated.txt"), "utf8"), node.title + "\n");
    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: header.cwd, encoding: "utf8" }).trim();
    const request = requests.find((request) => request.text === node.title);
    assert.ok(request, `Missing actual model request for ${node.title}`);
    assert.equal(request.systemPrompt.match(/<git_worktree>/g)?.length, 1);
    assert.ok(request.systemPrompt.includes(`<branch>${branch}</branch>`));
    assert.ok(request.systemPrompt.includes(`<cwd>${header.cwd.replaceAll("\\", "/")}</cwd>`));
    const visible = snapshot.projection.nodes.find((current) => current.id === node.id);
    assert.equal(visible.gitBranch, branch);
    return {
      branchId: node.branchId,
      cwd: header.cwd,
      gitBranch: branch,
      displayedBranch: visible.gitBranch,
      modelContextVerified: true,
    };
  });
  assert.notEqual(records[0].cwd, records[1].cwd);
  assert.notEqual(records[0].gitBranch, records[1].gitBranch);
  assert.equal(records[0].gitBranch, customBranch);
  assert.match(records[1].gitBranch, /^pix\//);
  for (const [index, record] of records.entries()) {
    const selector = `[data-id=${JSON.stringify(branches[index].id)}] [data-node-info="branch"]`;
    record.displayedBranchTitle = await until(() =>
      cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAttribute("aria-description")`),
    );
    assert.ok(record.displayedBranchTitle.includes(record.gitBranch));
  }
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(readFileSync(join(workspace, "isolated.txt"), "utf8"), "uncommitted original\n");
  await click(".branch-panel .composer-collapsed");
  await until(() => cdp.evaluate("Boolean(document.querySelector('.branch-panel .composer-worktree-trigger'))"));
  const toolbar = await cdp.evaluate(`(() => {
    const footer = document.querySelector('.branch-panel .prompt-composer > footer');
    const bounds = footer.getBoundingClientRect();
    return { width: bounds.width, contentWidth: footer.scrollWidth,
      buttons: [...footer.querySelectorAll('button')].filter(button => button.getBoundingClientRect().width)
        .map(button => { const r = button.getBoundingClientRect(); return { label: button.getAttribute('aria-label'), left: r.left - bounds.left, right: r.right - bounds.left }; }) };
  })()`);
  assert.ok(toolbar.contentWidth <= toolbar.width + 1, JSON.stringify(toolbar));
  assert.ok(
    toolbar.buttons.every((button) => button.left >= -1 && button.right <= toolbar.width + 1),
    JSON.stringify(toolbar),
  );
  await click(".branch-panel .composer-worktree-trigger");
  await until(() => cdp.evaluate("Boolean(document.querySelector('.composer-worktree-popover'))"));
  await click(".composer-worktree-popover .composer-worktree [role=checkbox]");
  await click(".composer-worktree-popover .composer-worktree-branch");
  const chatPopover = await checkWorktreePopover(".branch-panel");
  await cdp.screenshot(join(home, "worktrees.png"));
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
  await until(() => cdp.evaluate("!document.querySelector('.composer-worktree-popover')"));
  const fileOperations = [];
  for (const [index, node] of branches.entries()) {
    await cdp.evaluate(`__pixTest.selectNode(${JSON.stringify(node.id)})`);
    const openSelector = ".branch-panel .file-changes .change-actions button:last-child";
    await until(() => cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(openSelector)}))`));
    await click(openSelector);
    const expected = readFileSync(join(records[index].cwd, "isolated.txt"), "utf8");
    await until(() => cdp.evaluate(`document.querySelector('.file-editor')?.value === ${JSON.stringify(expected)}`));
    const openedContent = await cdp.evaluate("document.querySelector('.file-editor').value");
    const marker = `GUI saved task ${index + 1}\n`;
    await click(".file-editor");
    await cdp.send("Input.insertText", { text: marker });
    await click(".file-toolbar-actions button:last-child");
    await until(() => readFileSync(join(records[index].cwd, "isolated.txt"), "utf8").includes(marker));
    assert.equal(readFileSync(join(workspace, "isolated.txt"), "utf8"), "uncommitted original\n");
    if (index === 1) {
      assert.ok(readFileSync(join(records[0].cwd, "isolated.txt"), "utf8").includes("GUI saved task 1\n"));
      assert.ok(!readFileSync(join(records[0].cwd, "isolated.txt"), "utf8").includes(marker));
    }
    fileOperations.push({
      cwd: records[index].cwd,
      openedContent,
      savedContent: readFileSync(join(records[index].cwd, "isolated.txt"), "utf8"),
    });
  }
  assert.equal(await cdp.evaluate("document.querySelectorAll('.tool-tabs [data-file-tab]').length"), 2);
  await cdp.screenshot(join(home, "worktree-files.png"));
  const report = {
    originalUnchanged: true,
    actualModelRequests: modelRequests,
    records,
    toolbar,
    chatPopover,
    fileOperations,
    fileScreenshot: join(home, "worktree-files.png"),
    settingsScreenshot: join(home, "worktree-settings.png"),
    screenshot: join(home, "worktrees.png"),
  };
  writeFileSync(join(home, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (cdp && existsSync(home)) {
    await cdp.screenshot(join(home, "failure.png")).catch(() => {});
    writeFileSync(
      join(home, "state.json"),
      JSON.stringify(await cdp.evaluate("__pixTest.state()").catch(() => null), null, 2),
    );
    writeFileSync(
      join(home, "diagnostics.json"),
      JSON.stringify(
        {
          stderr,
          notices: await cdp.evaluate("window.__worktreeNotices").catch(() => null),
          extensions: await cdp
            .evaluate("window.pix.invoke('agent.control', { action: 'getExtensions' })")
            .catch((error) => String(error)),
        },
        null,
        2,
      ),
    );
  }
  throw error;
} finally {
  await cdp?.close();
  await stop();
}
