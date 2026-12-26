import { Cdp } from "./lib/gui-cdp.mjs";
import { launchElectron } from "./lib/gui-electron.mjs";
// Real Chromium CSS/layout checks. Run after npm run build; no user data or API calls.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "pix-typography-"));
const workspace = join(home, "workspace");
const artifacts = join(root, "artifacts");
for (const path of [artifacts, join(home, ".pix", "agent"), join(home, ".pix"), join(workspace, ".pi", "sessions")])
  mkdirSync(path, { recursive: true });
writeFileSync(join(home, ".pix", "agent", "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
writeFileSync(
  join(home, ".pix", "gui.settings.json"),
  JSON.stringify({ language: "zh-CN", openLastSessionOnStartup: false }),
);
writeFileSync(join(workspace, "typography.txt"), "中文注释 English comment\nconst value = 1;\n");
const text = "中文阅读应该清晰舒适，English text should feel natural. PiX 支持分支会话、文件编辑和工具调用。";
const numberedLists = `## 编号空间

9. 第九项
10. 第十项

### 三位数与嵌套

99. 第九十九项
100. 第一百项

### 四位数及以上

999. 第九百九十九项
1000. 第一千项

### 五位数

9999. 第九千九百九十九项
10000. 第一万项

### 九位数

999999999. Markdown 支持的九位数起始编号

### 独立嵌套缩进

- 父级列表

    9999. 嵌套第九千九百九十九项
    10000. 嵌套第一万项

           - 嵌套项目符号

### 混合复选框列表

1. 编号父项

   - [ ] 未完成子项
   - [x] 已完成子项

2. 普通编号项

### 多层复选框列表

- 项目符号父项

    1000. 深层编号父项

          - [ ] 深层任务项

### 复选框父项

1. [ ] 任务父项

   - [x] 任务子项

2. [x] 有序完成任务

### 多段落父项

1. 多段落编号父项

   补充说明。

   - [ ] 多段落子任务
`;
const taskListMarkers = {
  编号父项: "decimal",
  普通编号项: "decimal",
  项目符号父项: "disc",
  深层编号父项: "decimal",
  多段落编号父项: "decimal",
  未完成子项: "none",
  已完成子项: "none",
  深层任务项: "none",
  任务父项: "none",
  任务子项: "none",
  有序完成任务: "none",
  多段落子任务: "none",
};
const sessionFile = join(workspace, ".pi", "sessions", "typography.jsonl");
const timestamp = new Date().toISOString();
const branch = "feature/node-card-information-display";
const commit = "0123456789abcdef0123456789abcdef01234567";
const usage = {
  input: 10,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 20,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
writeFileSync(
  sessionFile,
  [
    { type: "session", version: 3, id: "823f88f0-fb22-42cb-abcd-dc983145b642", cwd: workspace, timestamp },
    {
      type: "custom",
      id: "branch01",
      parentId: null,
      timestamp,
      customType: "pix.git-branch",
      data: { branch, commit },
    },
    {
      type: "message",
      id: "user0001",
      parentId: "branch01",
      timestamp,
      message: { role: "user", content: text, timestamp: Date.now() },
    },
    {
      type: "message",
      id: "reply001",
      parentId: "user0001",
      timestamp,
      message: {
        role: "assistant",
        api: "faux",
        provider: "faux",
        model: "inline-test",
        usage,
        stopReason: "stop",
        timestamp: Date.now(),
        content: [
          {
            type: "text",
            text: `# 中文与 English\n\n${text}\n\n**清晰的层级，让长段落也容易阅读。** 正文、标题与代码采用统一的排版规则，重点信息保留强调。\n\n## 阅读与排版 Typography\n\n- 中英混排：${text}\n- 行内代码：\`const 中文 = 'Hello PiX'\`\n- 长标识符：\`resourceLoaderOptions.additionalExtensionPaths\` 可以在窄栏内自然换行。\n\n\`\`\`typescript\n// 中文注释 English comment\nconst greeting = '你好，PiX';\nconsole.log(greeting);\n\`\`\`\n\n${numberedLists}`,
          },
        ],
      },
    },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n") + "\n",
);
const footerSessionFile = join(workspace, ".pi", "sessions", "node-footer.jsonl");
writeFileSync(
  footerSessionFile,
  [
    { type: "session", version: 3, id: "footer-layout", cwd: workspace, timestamp },
    { type: "custom", id: "git", parentId: null, timestamp, customType: "pix.git-branch", data: { branch, commit } },
    {
      type: "message",
      id: "prompt",
      parentId: "git",
      timestamp: new Date(Date.now() - 83000).toISOString(),
      message: { role: "user", content: "Footer layout", timestamp: Date.now() - 83000 },
    },
    {
      type: "message",
      id: "answer",
      parentId: "prompt",
      timestamp,
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet",
        content: [{ type: "text", text: "Done" }],
        usage: { ...usage, input: 1200, output: 300, cacheRead: 800, cacheWrite: 100, cost: { total: 0.0123 } },
      },
    },
    {
      type: "custom",
      id: "footer",
      parentId: "answer",
      timestamp,
      customType: "pix.node-footer",
      data: {
        model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet with a very long model name" },
        thinkingLevel: "high",
        contextUsage: { tokens: 41000, contextWindow: 128000, percent: 32 },
      },
    },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n") + "\n",
);
const port = 10000 + Math.floor(Math.random() * 1000);
const env = {
  ...process.env,
  PIX_HOME: home,
  PIX_PROJECT: workspace,
  PI_OFFLINE: "1",
  ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
};
const { child, stop } = launchElectron(root, {
  binary: process.env.ELECTRON_BINARY,
  userDataDir: join(home, "electron"),
  port,
  env,
  xvfb: true,
});
let stderr = "";
child.stderr.on("data", (chunk) => {
  stderr += String(chunk);
});
let cdp;
async function retry(fn) {
  const deadline = Date.now() + 30000;
  let error;
  do {
    if (child.exitCode !== null) throw new Error(`Electron exited: ${stderr}`);
    try {
      return await fn();
    } catch (cause) {
      error = cause;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw error;
}
const send = (method, params) => cdp.send(method, params);
const evaluate = (expression) => cdp.evaluate(expression);
try {
  const target = await retry(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    assert.ok(page);
    return page;
  });
  cdp = new Cdp(target.webSocketDebuggerUrl, { timeoutMs: 30_000 });
  await cdp.open();
  await send("Page.enable");
  await send("Page.bringToFront");
  await retry(async () =>
    assert.equal(
      await evaluate("window.__pixTest?.state().loading === false && Boolean(document.querySelector('.shell'))"),
      true,
    ),
  );
  await evaluate(`window.__pixTest.openSession(${JSON.stringify(sessionFile)})`);
  await evaluate("window.__pixTest.state().layout.collapsed.chat ? window.__pixTest.toggle('chat') : undefined");
  await retry(async () =>
    assert.equal(
      await evaluate(
        "Boolean(document.querySelector('.final-response .paragraph-node') && document.querySelector('.final-response pre code'))",
      ),
      true,
    ),
  );
  await evaluate("document.querySelector('.composer-collapsed')?.click()");
  await retry(async () =>
    assert.equal(await evaluate("Boolean(document.querySelector('.chat-composer textarea'))"), true),
  );
  await evaluate("window.__pixTest.state().layout.collapsed.content ? window.__pixTest.toggle('content') : undefined");
  await retry(async () =>
    assert.equal(await evaluate("Boolean(document.querySelector('[data-tool-section=files]'))"), true),
  );
  await evaluate("document.querySelector('[data-tool-section=files]').click()");
  await retry(async () =>
    assert.equal(await evaluate("Boolean(document.querySelector('[data-file-path=\"typography.txt\"]'))"), true),
  );
  await evaluate("document.querySelector('[data-file-path=\"typography.txt\"]').click()");
  await retry(async () =>
    assert.equal(await evaluate("Boolean(document.querySelector('.code-editor .file-editor'))"), true),
  );
  // Clone the mounted editor so its scoped styles apply to the narrow fixture.
  await evaluate("window.typographyEditor = document.querySelector('.code-editor').cloneNode(true); undefined");
  await evaluate("window.__pixTest.toggle('content')");

  const report = [];
  for (const theme of ["light", "dark", "teal", "peach", "paper", "graphite"]) {
    await evaluate("window.__pixTest.settings()");
    await retry(async () =>
      assert.equal(await evaluate("Boolean(document.querySelector('[data-settings-category=appearance]'))"), true),
    );
    await evaluate("document.querySelector('[data-settings-category=appearance]').click()");
    await retry(async () =>
      assert.equal(await evaluate("Boolean(document.querySelector('[data-theme-option]'))"), true),
    );
    await evaluate(`document.querySelector('[data-theme-option="${theme}"]').click()`);
    await retry(async () =>
      assert.equal(
        await evaluate(
          `document.documentElement.dataset.theme === ${JSON.stringify(theme)} && !document.querySelector('[data-theme-option]').disabled`,
        ),
        true,
      ),
    );
    await evaluate("document.querySelector('.settings-page .settings-back').click()");
    await retry(async () =>
      assert.equal(await evaluate("Boolean(document.querySelector('footer.chat-composer textarea'))"), true),
    );
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    for (const density of ["comfortable", "compact"]) {
      const measurements = await evaluate(`(() => {
        const root = document.documentElement;
        root.dataset.density = ${JSON.stringify(density)};
        const metrics = selector => {
          const element = document.querySelector(selector);
          if (!element) throw new Error('Missing ' + selector);
          const style = getComputedStyle(element);
          return { size: parseFloat(style.fontSize), line: parseFloat(style.lineHeight), family: style.fontFamily };
        };
        const fallbackOffset = (selector) => {
          const host = document.querySelector(selector);
          const glyph = host.querySelector('.model-provider');
          const label = host.querySelector('.model-label');
          if (glyph.textContent !== 'F') throw new Error('Expected the Faux initial in ' + selector);
          const range = new Range();
          range.selectNodeContents(glyph);
          const bottom = range.getBoundingClientRect().bottom;
          range.selectNodeContents(label);
          return bottom - range.getBoundingClientRect().bottom;
        };
        const result = {
          fallbackOffsets: {
            node: fallbackOffset('.prompt-node .node-footer'),
            composer: fallbackOffset('footer.chat-composer [data-composer-menu-trigger=model]'),
          },
          ui: metrics('html'), user: metrics('.branch-message.user [data-slot=bubble-content]'),
          reply: metrics('.final-response .paragraph-node'), input: metrics('.chat-composer textarea'),
          heading: metrics('.final-response h1'), code: metrics('.final-response pre code'),
          codeLabel: metrics('.final-response .code-header-title'),
          codeMenu: (() => {
            // The real ⋯ menu renders inside .markstream-vue (CodeBlockShell).
            const host = document.querySelector('.final-response .markstream-vue');
            const menu = document.createElement('div');
            menu.className = 'code-more-menu';
            const item = document.createElement('button');
            item.className = 'text-xs';
            menu.append(item); host.append(menu);
            const size = parseFloat(getComputedStyle(item).fontSize);
            menu.remove();
            return { size };
          })(),
          inline: metrics('.final-response .inline-code'), caption: metrics('.node-context-usage b'),
          graph: metrics('.turn-copy p'), navigation: metrics('.project-main strong'),
          nodeFooter: (() => {
            const footer = document.querySelector('.node-footer');
            const fields = [...footer.querySelectorAll('[data-node-info]')].filter(field => getComputedStyle(field).display !== 'none');
            const branch = footer.querySelector('[data-node-info=branch] > span');
            return {
              fields: fields.map(field => field.dataset.nodeInfo),
              branch: branch.textContent,
              branchTruncated: branch.scrollWidth > branch.clientWidth,
            };
          })(),
        };
        // Clone real rendered Markdown (including scoped style attributes), then
        // check the hover/process overrides and narrow layouts without touching Vue state.
        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;left:-10000px;top:0;width:320px';
        const copyScope = (source, target) => {
          for (const name of source.getAttributeNames())
            if (name.startsWith('data-v-')) target.setAttribute(name, '');
        };
        document.body.append(host);
        try {
          // scrollWidth misses markers clipped to the left by content-visibility.
          // Measure the actual marker font against each list's reserved space.
          const markerContext = document.createElement('canvas').getContext('2d');
          result.numberedLists = [];
          for (const variant of ['', 'process-item', 'node-hover-card']) {
            host.className = variant;
            if (variant === 'node-hover-card') copyScope(document.querySelector('.prompt-node'), host);
            host.replaceChildren(document.querySelector('.final-response .agent-markdown').cloneNode(true));
            for (const width of [320, 420, 560]) {
              host.style.width = width + 'px';
              if (variant && width === 320) result[variant] = { size: parseFloat(getComputedStyle(host.querySelector('.paragraph-node')).fontSize) };
              const markers = [...host.querySelectorAll('ol > li')].filter(li => getComputedStyle(li).listStyleType !== 'none').map(li => {
                const style = getComputedStyle(li, '::marker');
                markerContext.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
                return { number: li.value,
                  needed: markerContext.measureText(li.value + '. ').width,
                  reserved: parseFloat(getComputedStyle(li.parentElement).paddingLeft) };
              });
              const tasks = [...host.querySelectorAll('li')].map(li => ({
                text: li.querySelector('.paragraph-node')?.textContent.trim(),
                marker: getComputedStyle(li).listStyleType,
                margin: parseFloat(getComputedStyle(li).marginLeft),
                indent: parseFloat(getComputedStyle(li.parentElement).paddingLeft),
              })).filter(item => item.text in ${JSON.stringify(taskListMarkers)});
              result.numberedLists.push({ variant, width, markers, tasks });
            }
          }
          host.style.width = '320px';
          host.className = '';
          const editor = window.typographyEditor.cloneNode(true);
          editor.firstChild.textContent = '9999\\n10000';
          host.replaceChildren(editor);
          result.gutter = { size: parseFloat(getComputedStyle(editor.firstChild).fontSize), line: getComputedStyle(editor.firstChild).lineHeight, width: editor.firstChild.getBoundingClientRect().width };
          result.editor = { size: parseFloat(getComputedStyle(editor.lastChild).fontSize), line: getComputedStyle(editor.lastChild).lineHeight, family: getComputedStyle(editor.lastChild).fontFamily };
          const sameRow = (parent, selectors) => {
            const boxes = selectors.map(selector => parent.querySelector(selector).getBoundingClientRect());
            const centers = boxes.map(box => box.top + box.height / 2);
            return boxes.every(box => box.width > 0 && box.height > 0)
              && Math.max(...centers) - Math.min(...centers) <= 1
              && boxes.every((box, index) => !index || box.left >= boxes[index - 1].right - 1);
          };
          const node = document.querySelector('.prompt-node').cloneNode(true);
          host.replaceChildren(node);
          node.querySelector('.node-context-usage b').textContent = '2%';
          node.querySelector('.node-context-usage em').textContent = '1M';
          node.querySelector('.node-thinking-value span').textContent = 'high';
          result.nodeRows = ['GLM-5.3', 'Claude Sonnet with a very long model name'].map(model => {
            node.querySelector('.node-model-value .model-label').textContent = model;
            return { model, sameRow: sameRow(node, ['.node-context-usage', '.model-provider', '.model-label', '.node-thinking-value']) };
          });
          result.narrow = [];
          for (const variant of ['chat-composer', 'draft-node']) {
            for (const width of [310, 320, 356, 360, 480]) {
              for (const working of ['', 'Pi is working…', 'Pi 正在处理…']) {
                host.style.width = width + 'px';
                const composer = document.createElement('div');
                composer.className = variant;
                composer.style.width = '100%';
                composer.append(document.querySelector('footer.chat-composer .prompt-composer').cloneNode(true));
                host.replaceChildren(composer);
                if (working) {
                  const status = document.createElement('span');
                  status.setAttribute('role', 'status');
                  status.textContent = working;
                  const footer = composer.querySelector('.prompt-composer > footer');
                  copyScope(footer, status);
                  footer.prepend(status);
                }
                composer.querySelector('[data-composer-menu-trigger="model"] .model-label').textContent = 'Claude Sonnet with a very long model name';
                composer.querySelector('[data-composer-menu-trigger="model"] .model-level').textContent = 'xhigh';
                const box = composer.getBoundingClientRect();
                result.narrow.push({ variant, width, working,
                  sameRow: sameRow(composer, ['.composer-attach', '.composer-worktree-trigger', '.model-provider', '.model-label', '.model-level', '[data-composer-menu-trigger="model"] svg', '[data-composer-menu-trigger="persona"]', '[data-action=composer-submit]']),
                  fits: [...composer.querySelectorAll('textarea, button')].every(el => { const r = el.getBoundingClientRect(); return r.left >= box.left - 1 && r.right <= box.right + 1; }) });
              }
            }
          }
        } finally { host.remove(); }
        return result;
      })()`);
      report.push({ theme, density, ...measurements });
      assert.ok(
        Object.values(measurements.fallbackOffsets).every((offset) => Math.abs(offset) < 0.5),
        "provider initial must align with model text (px): " + JSON.stringify(measurements.fallbackOffsets),
      );
      assert.equal(measurements.reply.size, 16, "assistant body");
      assert.equal(measurements.user.size, 16, "user body");
      assert.equal(measurements.input.size, 16, "composer");
      assert.equal(measurements.reply.line, 27.2, "body line height");
      assert.equal(measurements.reply.family, measurements.ui.family, "Markdown must share UI fonts");
      assert.equal(measurements.user.family, measurements.ui.family);
      assert.equal(measurements.input.family, measurements.ui.family);
      assert.equal(measurements.heading.size, 22, "Markdown heading override");
      assert.equal(measurements.code.size, 13, "code block");
      assert.ok(measurements.code.line >= 20, "code line spacing");
      assert.ok(measurements.inline.size >= 13, "inline code");
      assert.equal(measurements.codeLabel.size, 12, "code language label");
      assert.equal(measurements.codeMenu.size, 12, "code ⋯ menu items");
      assert.equal(measurements.code.family, measurements.editor.family, "code block font");
      assert.equal(measurements.inline.family, measurements.editor.family, "inline code font");
      assert.equal(measurements.caption.size, 12, "node caption");
      assert.deepEqual(
        measurements.nodeFooter.fields,
        ["branch", "context", "model", "thinking"],
        "long branch names must not hide the default footer fields",
      );
      assert.equal(measurements.nodeFooter.branch, branch);
      assert.equal(
        measurements.nodeFooter.branchTruncated,
        true,
        "long branches must truncate inside their existing column",
      );
      assert.equal(measurements.graph.family, measurements.ui.family, "graph font");
      assert.equal(measurements.navigation.family, measurements.ui.family, "navigation font");
      assert.equal(measurements["process-item"].size, 14);
      assert.equal(measurements["node-hover-card"].size, 14);
      assert.equal(measurements.gutter.size, measurements.editor.size);
      assert.equal(measurements.gutter.line, measurements.editor.line, "line numbers must align");
      assert.equal(measurements.editor.size, 13);
      assert.ok(measurements.gutter.width >= 52);
      assert.ok(
        measurements.nodeRows.every((item) => item.sameRow),
        "node context, model and thinking must share one row without overlap",
      );
      assert.ok(
        measurements.narrow.every((item) => item.sameRow),
        "composer attachment, model picker and send must share one row without overlap",
      );
      assert.ok(
        measurements.narrow.every((item) => item.fits),
        "narrow composer controls must fit",
      );
      for (const { variant, width, markers, tasks } of measurements.numberedLists) {
        for (const number of [10, 99, 100, 1000, 10000, 999999999])
          assert.ok(
            markers.some((marker) => marker.number === number),
            "numbered-list fixture includes " + number,
          );
        assert.ok(
          markers.every((marker) => marker.reserved >= marker.needed),
          "numbered-list markers must fit: " + JSON.stringify({ variant, width, markers }),
        );
        assert.equal(
          tasks.length,
          Object.keys(taskListMarkers).length,
          "mixed task-list fixture must render completely",
        );
        for (const task of tasks) {
          assert.equal(task.marker, taskListMarkers[task.text], "only the task itself hides its marker: " + task.text);
          assert.equal(task.margin, task.marker === "none" ? -task.indent : 0, "task-list indentation: " + task.text);
        }
      }
    }
    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifacts, `typography-${theme}.png`), Buffer.from(screenshot.data, "base64"));
  }
  await send("DOM.enable");
  await send("CSS.enable");
  const doc = await send("DOM.getDocument");
  const fonts = {};
  for (const selector of [
    ".final-response .paragraph-node",
    ".turn-copy p",
    ".chat-composer textarea",
    ".node-footer",
  ]) {
    const element = await send("DOM.querySelector", { nodeId: doc.root.nodeId, selector });
    fonts[selector] = (await send("CSS.getPlatformFontsForNode", { nodeId: element.nodeId })).fonts;
  }
  writeFileSync(
    join(artifacts, "typography-markdown.html"),
    await evaluate("document.querySelector('.final-response .agent-markdown').outerHTML"),
  );
  const footerReport = [];
  const fieldOrders = [
    [],
    ["branch", "context"],
    ["duration", "cost", "tokens", "context", "branch"],
    ["branch", "duration", "tokens", "cost", "context"],
    ["context", "branch", "tokens", "cost", "duration"],
    ["tokens", "cost", "duration", "branch", "context"],
  ];
  for (const density of ["comfortable", "compact"])
    for (const fields of fieldOrders) {
      await evaluate(
        `window.pix.invoke('settings.update', { scope: 'app', patch: ${JSON.stringify({ nodeCardFields: fields, nodeCardShowCommit: true, density })} })`,
      );
      await send("Page.reload");
      await send("Page.bringToFront");
      await retry(async () =>
        assert.equal(
          await evaluate("window.__pixTest?.state().loading === false && Boolean(document.querySelector('.shell'))"),
          true,
        ),
      );
      await evaluate(`window.__pixTest.openSession(${JSON.stringify(footerSessionFile)})`);
      await retry(async () =>
        assert.equal(
          await evaluate(
            "document.querySelector('.node-model-value .model-label')?.textContent.includes('very long model name')",
          ),
          true,
        ),
      );
      // Let both Vue's update and the browser's ResizeObserver settle.
      await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      const measurements = await evaluate(`(() => {
      const footer = document.querySelector('.prompt-node .node-footer');
      const bounds = footer.getBoundingClientRect();
      const items = [...footer.querySelectorAll('[data-node-info]')].filter(el => getComputedStyle(el).display !== 'none').map(el => {
        const box = el.getBoundingClientRect();
        const commit = el.querySelector('.node-git-commit');
        const commitBox = commit?.getBoundingClientRect();
        return { id: el.dataset.nodeInfo, left: box.left, right: box.right, top: box.top, textWidth: el.querySelector('.model-label')?.clientWidth,
          ...(commit && commitBox ? { commitVisible: commit.clientWidth >= commit.scrollWidth - 1 && commitBox.left >= box.left && commitBox.right <= box.right + 1 } : {}) };
      });
      const logo = footer.querySelector('.model-provider').getBoundingClientRect();
      const label = footer.querySelector('.model-label').getBoundingClientRect();
      return { items, left: bounds.left, right: bounds.right, logoOffset: logo.top + logo.height / 2 - label.top - label.height / 2 };
    })()`);
      const details = JSON.stringify({ density, fields, measurements });
      assert.ok(Math.abs(measurements.logoOffset) < 0.5, "provider SVG must stay centered: " + details);
      assert.deepEqual(
        measurements.items.slice(-2).map((item) => item.id),
        ["model", "thinking"],
        details,
      );
      assert.deepEqual(
        measurements.items.slice(0, -2).map((item) => item.id),
        fields.slice(0, measurements.items.length - 2),
        details,
      );
      assert.ok(
        !fields.length || measurements.items.length > 2,
        "the highest priority optional field must fit: " + details,
      );
      assert.ok(
        measurements.items.find((item) => item.id === "model").textWidth >= 60,
        "model must keep readable space: " + details,
      );
      assert.ok(
        measurements.items.every((item) => item.commitVisible !== false),
        "short commit SHA must remain fully visible: " + details,
      );
      assert.ok(
        measurements.items.every(
          (item, index, items) =>
            item.left >= measurements.left - 1 &&
            item.right <= measurements.right + 1 &&
            (!index || (item.left >= items[index - 1].right - 1 && Math.abs(item.top - items[index - 1].top) <= 1)),
        ),
        "footer fields must fit without overlap: " + details,
      );
      footerReport.push({ density, fields, ...measurements });
    }
  const click = async (point, clickCount = 1) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount });
  };
  // On reload the footer is hit-testable before the initial viewport is centered.
  await send("Page.bringToFront");
  const footerPoint = await retry(async () => {
    const point = await cdp.hitPoint(".session-flow:not(.booting) .prompt-node .node-footer");
    const center = await evaluate(`(() => {
      const pane = document.querySelector('.session-flow').getBoundingClientRect();
      return pane.left + pane.width / 2;
    })()`);
    assert.ok(Math.abs(point.x - center) < 1, "the single fixture node must be centered before clicking");
    return point;
  });
  await click(footerPoint);
  await retry(async () => assert.equal(await evaluate("Boolean(document.querySelector('.node-info-details'))"), true));
  assert.equal(
    await evaluate("document.activeElement.matches('.node-footer')"),
    true,
    "clicking the footer must focus it",
  );
  // Wait until Reka positions the popover and its entrance animation finishes.
  await retry(async () =>
    assert.equal(
      await evaluate(`(() => {
      const card = document.querySelector('.node-hover-card');
      if (!card || card.getAnimations().length) return false;
      const box = card.getBoundingClientRect();
      return box.width > 0 && box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth;
    })()`),
      true,
    ),
  );
  const textPoint = await evaluate(`(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('.node-info-details dd'));
    const box = range.getClientRects()[0];
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`);
  // Native clicks reproduce the browser's blur after entering the floating card.
  await click(textPoint, 2);
  assert.equal(
    await evaluate("document.activeElement.matches('.node-footer')"),
    false,
    "clicking detail text must exercise footer blur",
  );
  await new Promise((resolve) => setTimeout(resolve, 750));
  assert.equal(
    await evaluate("Boolean(document.querySelector('.node-info-details'))"),
    true,
    "clicking details must keep the hovered card open after footer blur",
  );
  assert.ok(await evaluate("window.getSelection().toString().length > 0"), "detail text must remain selectable");
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await retry(async () => assert.equal(await evaluate("Boolean(document.querySelector('.node-hover-card'))"), false));
  await evaluate("document.querySelector('.node-footer').focus()");
  await retry(async () => assert.equal(await evaluate("Boolean(document.querySelector('.node-info-details'))"), true));
  await evaluate("document.querySelector('.node-footer').blur()");
  await retry(async () => assert.equal(await evaluate("Boolean(document.querySelector('.node-hover-card'))"), false));
  writeFileSync(
    join(artifacts, "typography-checks.json"),
    JSON.stringify({ passed: true, report, footerReport, fonts }, null, 2),
  );
  console.log(
    JSON.stringify(
      { passed: true, combinations: report.length, footerCombinations: footerReport.length, fonts },
      null,
      2,
    ),
  );
} catch (error) {
  if (cdp?.socket.readyState === WebSocket.OPEN) {
    const diagnostics = await evaluate(
      "({ state: window.__pixTest?.state(), html: document.querySelector('.chat')?.outerHTML, text: document.body.innerText.slice(-4000) })",
    ).catch(() => null);
    writeFileSync(join(artifacts, "typography-failure.json"), JSON.stringify(diagnostics, null, 2));
    const screenshot = await send("Page.captureScreenshot", { format: "png" }).catch(() => null);
    if (screenshot) writeFileSync(join(artifacts, "typography-failure.png"), Buffer.from(screenshot.data, "base64"));
  }
  throw error;
} finally {
  if (cdp?.socket.readyState === WebSocket.OPEN && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await evaluate("setTimeout(() => window.pix.invoke('app.quit'), 50)").catch(() => {});
    let timer;
    await Promise.race([
      exited,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 5000);
      }),
    ]);
    clearTimeout(timer);
  }
  await cdp?.close();
  await stop();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
