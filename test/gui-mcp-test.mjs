import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchElectron } from "./lib/gui-electron.mjs";
import { Cdp } from "./lib/gui-cdp.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
mkdirSync(join(root, "artifacts"), { recursive: true });
const home = mkdtempSync(join(root, "artifacts", "gui-mcp-"));
const project = join(home, "project");
const agent = join(home, ".pix", "agent");
mkdirSync(project);
mkdirSync(agent, { recursive: true });
writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
writeFileSync(join(home, ".pix", "gui.settings.json"), JSON.stringify({ language: "en" }));
const port = 11000 + Math.floor(Math.random() * 1000);
const { child, stop } = launchElectron(root, {
  userDataDir: join(home, "electron"),
  port,
  xvfb: true,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "",
    ELECTRON_RENDERER_URL: "",
    PIX_HOME: home,
    PIX_HOST_LINGER_MS: "1000",
    PIX_PROJECT: project,
    PI_OFFLINE: "1",
    ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
  },
});
let stderr = "";
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});
let cdp;

async function until(check) {
  const deadline = Date.now() + 30_000;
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
  throw failure ?? new Error("MCP GUI condition timed out");
}

async function button(container, label) {
  await cdp.evaluate(`(() => {
    const buttons = [...document.querySelectorAll(${JSON.stringify(container + " button")})];
    const target = buttons.find(button => button.textContent.trim() === ${JSON.stringify(label)});
    if (!target || target.disabled) throw new Error('Button unavailable: ' + ${JSON.stringify(label)});
    target.click();
  })()`);
}

async function edit(value) {
  await cdp.evaluate(`(() => {
    const input = document.querySelector('#mcp-config-text');
    input.focus(); input.select();
  })()`);
  await cdp.send("Input.insertText", { text: value });
}

try {
  const target = await until(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return targets.find((target) => target.type === "page" && target.url.includes("index.html"));
  });
  cdp = await new Cdp(target.webSocketDebuggerUrl).open();
  await until(() => cdp.evaluate("window.__pixTest?.state().loading === false && Boolean(window.pix)"));
  await cdp.evaluate("__pixTest.settings()");
  await until(() => cdp.evaluate("Boolean(document.querySelector('[data-settings-category=mcp]'))"));
  await cdp.evaluate("document.querySelector('[data-settings-category=mcp]').click()");
  await until(() => cdp.evaluate("Boolean(document.querySelector('#mcp-config-text:not(:disabled)'))"));
  // The built-in driver must be available before any user configuration is saved.
  assert.equal(await cdp.evaluate("document.querySelector('.mcp-server h3')?.textContent"), "cua-driver");
  await button(".mcp-server", "Test connection");
  await until(() => cdp.evaluate("Boolean(document.querySelector('.mcp-server [role=status]'))"));
  assert.match(
    await cdp.evaluate("document.querySelector('.mcp-server [role=status]').textContent"),
    /Connection succeeded/,
  );
  await cdp.evaluate("document.querySelector('.mcp-server [data-slot=collapsible-trigger]').click()");
  await until(() =>
    cdp.evaluate(
      "[...document.querySelectorAll('.mcp-server code')].some(tool => tool.textContent === 'get_window_state')",
    ),
  );
  await cdp.evaluate("document.querySelector('.mcp-server').scrollIntoView({block:'start'})");
  await cdp.screenshot(join(home, "mcp-builtin.png"));

  const record = join(home, "mcp-processes.jsonl");
  const config = {
    mcpServers: {
      fixture: {
        command: process.execPath,
        args: [join(root, "test/fixtures/mcp-server.mjs"), "--record", record],
        exposure: "direct",
      },
    },
  };
  await edit(JSON.stringify(config, null, 2));
  await button(".mcp-panel", "Save configuration");
  await until(() =>
    cdp.evaluate("document.querySelector('.mcp-message')?.textContent.includes('Configuration saved')"),
  );
  assert.deepEqual(JSON.parse(readFileSync(join(agent, "mcp.json"), "utf8")), config);
  await button(".mcp-server", "Test connection");
  await until(() =>
    cdp.evaluate("document.querySelector('.mcp-server')?.textContent.includes('Connection succeeded')"),
  );
  assert.match(await cdp.evaluate("document.querySelector('.mcp-server').textContent"), /2 tools/);
  assert.match(readFileSync(record, "utf8"), /"kind":"stop"/);
  await cdp.evaluate("document.querySelector('.mcp-server [data-slot=collapsible-trigger]').click()");
  await until(() =>
    cdp.evaluate(
      "document.querySelector('.mcp-server [aria-expanded=true]') && document.querySelector('.mcp-server code')?.checkVisibility()",
    ),
  );
  assert.match(await cdp.evaluate("document.querySelector('.mcp-server').innerText"), /echo/);
  await cdp.screenshot(join(home, "mcp-global.png"));

  await edit("{ invalid JSON");
  await button(".mcp-panel", "Save configuration");
  await until(() => cdp.evaluate("Boolean(document.querySelector('[data-mcp-error][role=alert]'))"));
  assert.deepEqual(JSON.parse(readFileSync(join(agent, "mcp.json"), "utf8")), config);
  assert.equal(await cdp.evaluate("document.querySelector('#mcp-config-text').value"), "{ invalid JSON");
  await button(".mcp-panel", "Discard edits");
  await cdp.evaluate("document.querySelector('.mcp-scopes [role=radio][value=project]').click()");
  const override = { mcpServers: { fixture: { enabled: false } } };
  await edit(JSON.stringify(override, null, 2));
  await button(".mcp-panel", "Save configuration");
  await until(() => cdp.evaluate("document.querySelector('.mcp-server')?.textContent.includes('Disabled')"));
  assert.deepEqual(JSON.parse(readFileSync(join(project, ".pi", "mcp.json"), "utf8")), override);
  assert.equal(await cdp.evaluate("document.querySelector('.mcp-server button').disabled"), true);

  await edit(JSON.stringify({ mcpServers: {} }, null, 2));
  const external = JSON.stringify({ mcpServers: { fixture: { enabled: false, exposure: "hidden" } } }, null, 2);
  writeFileSync(join(project, ".pi", "mcp.json"), external);
  await button(".mcp-panel", "Save configuration");
  await until(() =>
    cdp.evaluate("document.querySelector('[data-mcp-error][role=alert]')?.textContent.includes('changed on disk')"),
  );
  assert.equal(readFileSync(join(project, ".pi", "mcp.json"), "utf8"), external);
  await cdp.screenshot(join(home, "mcp-project.png"));
  console.log(
    JSON.stringify(
      {
        passed: [
          "built-in cua-driver connection and tool discovery",
          "global save",
          "real stdio probe",
          "tool list",
          "process cleanup",
          "invalid JSON preservation",
          "project override",
          "concurrent edit refusal",
        ],
        screenshots: [join(home, "mcp-builtin.png"), join(home, "mcp-global.png"), join(home, "mcp-project.png")],
      },
      null,
      2,
    ),
  );
} catch (error) {
  await cdp?.screenshot(join(home, "failure.png")).catch(() => {});
  writeFileSync(join(home, "stderr.log"), stderr);
  throw error;
} finally {
  await cdp?.close();
  await stop();
}
