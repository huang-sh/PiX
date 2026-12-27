import { spawnElectron } from "./lib/gui-electron.mjs";
// Dual-surface consistency: one host, one Pixie, two surfaces. The GUI (live
// canvas through the renderer) dispatches a delegation whose graph agent runs
// the REAL read tool; the CLI (headless canvas) then continues the SAME task
// line. Also checks that ordinary CLI replies, failures and interruptions
// reach the GUI's existing store without switching or fetching history.
import assert from "node:assert/strict";
import { Cdp } from "./lib/gui-cdp.mjs";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { electronBinary } from "./lib/electron-binary.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const SENTINEL = "SENTINEL-7f3a9c";
const home = join(root, "artifacts", "dual-pixie-home");
rmSync(home, { recursive: true, force: true });
const cwd = join(home, "workspace");
const agent = join(home, ".pix", "agent");
mkdirSync(join(home, ".pix"), { recursive: true });
mkdirSync(join(cwd), { recursive: true });
mkdirSync(join(agent, "extensions"), { recursive: true });
writeFileSync(join(home, ".pix", "gui.settings.json"), JSON.stringify({ pixie: { defaultModel: "faux/dual" } }));
writeFileSync(join(cwd, "input.txt"), `marker content: ${SENTINEL}\n`);
writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "dual" }));
writeFileSync(
  join(agent, "extensions", "dual-faux.js"),
  `
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
export default pi => {
  const faux = fauxProvider({ models: [{ id: "dual", contextWindow: 128000 }] });
  pi.registerProvider(faux.provider);
  const respond = async context => {
    faux.appendResponses([respond]);
    const user = [...context.messages].reverse().find(message => message.role === "user");
    const json = JSON.stringify(user);
    if (json.includes("PIXIE-CLI-CHAT")) return fauxAssistantMessage("CLI_CHAT_VISIBLE");
    if (json.includes("PIXIE-CLI-ERROR")) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "CLI_MODEL_ERROR_VISIBLE" });
    if (json.includes("PIXIE-CLI-ABORT")) return fauxAssistantMessage([], { stopReason: "aborted", errorMessage: "CLI_MODEL_ABORT_VISIBLE" });
    const roles = context.messages.map(message => message.role);
    const toolIndex = roles.lastIndexOf("toolResult");
    const last = toolIndex > roles.lastIndexOf("user") ? context.messages[toolIndex] : undefined;
    if (last?.isError) return fauxAssistantMessage("Tool failed: " + JSON.stringify(last.content).slice(0, 300));
    const state = last?.toolName.startsWith("canvas_")
      ? JSON.parse(last.content.find(part => part.type === "text").text)
      : undefined;
    if (json.includes("PIXIE-GUI-FLOW")) {
      if (state?.task) { return fauxAssistantMessage("GUI delegation dispatched."); }
      if (last?.toolName === "canvas_new_session")
        return fauxAssistantMessage([fauxToolCall("canvas_delegate", { canvasId: state.canvasId, nodeId: null, text: "Read input.txt and quote its exact content.", purpose: "Quote the file", acceptance: "The exact content is quoted", provider: "faux", modelId: "dual" })], { stopReason: "toolUse" });
      if (last?.toolName === "canvas_inspect")
        return fauxAssistantMessage([fauxToolCall("canvas_new_session", { sessionName: "Canvas delegation" })], { stopReason: "toolUse" });
      return fauxAssistantMessage([fauxToolCall("canvas_inspect", {})], { stopReason: "toolUse" });
    }
    if (json.includes("PIXIE-CLI-FLOW")) {
      if (state?.output) {
        const found = JSON.stringify(state).match(/SENTINEL-[0-9a-f]+/);
        globalThis.sentinel = found?.[0] ?? "missing";
        return fauxAssistantMessage([fauxToolCall("canvas_delegate", { canvasId: state.task.canvasId, nodeId:state.task.nodeId, branch: true, text: "Read input.txt again and quote it.", purpose: "Second quote from the CLI line", acceptance: "Quoted again", provider: "faux", modelId: "dual" })], { stopReason: "toolUse" });
      }
      if (state?.task) return fauxAssistantMessage("CLI continuation dispatched; sentinel seen: " + (globalThis.sentinel ?? "none"));
      if (state?.tasks) { return fauxAssistantMessage([fauxToolCall("canvas_read", { canvasId: state.tasks[0].canvasId, nodeId:state.tasks[0].nodeId, limit: 6 })], { stopReason: "toolUse" }); }
      return fauxAssistantMessage([fauxToolCall("canvas_tasks", {})], { stopReason: "toolUse" });
    }
    if (json.includes("Read input.txt")) {
      if (last) {
        const found = JSON.stringify(last).match(/SENTINEL-[0-9a-f]+/);
        return fauxAssistantMessage("The file says: " + (found?.[0] ?? "nothing"));
      }
      return fauxAssistantMessage([fauxToolCall("read", { path: "input.txt" })], { stopReason: "toolUse" });
    }
    if (json.includes("delegated PiX run needs your attention")) return fauxAssistantMessage("Reviewed.");
    return fauxAssistantMessage("ok.");
  };
  faux.setResponses([respond]);
}
`,
);
const env = {
  ...process.env,
  PIX_HOME: home,
  PI_CODING_AGENT_DIR: agent,
  PI_OFFLINE: "1",
  PI_SKIP_VERSION_CHECK: "1",
  PIX_HOST_LINGER_MS: "180000",
};
const journal = join(agent, "pixie", "delegations.json");
const readJournal = () => {
  try {
    return JSON.parse(readFileSync(journal, "utf8")).tasks ?? [];
  } catch {
    return [];
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, timeout = 90_000, what = "condition") => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  throw new Error(
    `timeout waiting for ${what}; journal: ${JSON.stringify(readJournal().map((t) => [t.purpose.slice(0, 30), t.state, t.notification]))}`,
  );
};

// Pixie has no host commands: `host stop` must go through `pix`, or it runs as a prompt.
const cli = (args, launcher = "pixie") =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [join(root, "bin", `${launcher}.mjs`), "--cwd", cwd, ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

let desktop, cdp;
const results = {};
try {
  // --- GUI surface: live canvas through the renderer -------------------------
  const electron = process.env.ELECTRON_BINARY ?? electronBinary(root);
  const port = 9963;
  desktop = spawnElectron(root, {
    userDataDir: join(home, "electron"),
    port,
    binary: electron,
    cwd: root,
    env: { ...env, PIX_PROJECT: cwd },
    windowsHide: true,
  });
  cdp = await until(
    async () => {
      if (desktop.exitCode !== null) throw new Error(`desktop exited ${desktop.exitCode}`);
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (!page) return;
      const cdp = new Cdp(page.webSocketDebuggerUrl);
      await cdp.open();
      await cdp.send("Runtime.enable");
      return (await cdp.evaluate("Boolean(window.__pixTest && window.pix)")) ? cdp : undefined;
    },
    40_000,
    "GUI to mount",
  );

  await until(() => cdp.evaluate(`Boolean(window.__pixTest.state().project)`), 30_000, "project bootstrap");
  await cdp.evaluate(`document.querySelector('[data-action="activity-pixie"]').click()`);
  const guiState = () =>
    cdp.evaluate(`(() => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('pixie');
    return { id:store.snapshot?.session.id, entries:store.snapshot?.entries ?? [], running:store.running };
  })()`);
  const initial = await until(
    async () => {
      const state = await guiState();
      return state.id ? state : undefined;
    },
    30_000,
    "Pixie GUI snapshot",
  );
  results.cliHistoryVisibleWithoutRefresh = [];
  for (const [prompt, expected, exitCode, json] of [
    ["PIXIE-CLI-CHAT plain", "CLI_CHAT_VISIBLE", 0, false],
    ["PIXIE-CLI-CHAT json", "CLI_CHAT_VISIBLE", 0, true],
    ["PIXIE-CLI-ERROR", "CLI_MODEL_ERROR_VISIBLE", 1, false],
    ["PIXIE-CLI-ABORT", "CLI_MODEL_ABORT_VISIBLE", 1, false],
  ]) {
    const sent = await cli([prompt, ...(json ? ["--json"] : [])]);
    assert.equal(sent.code, exitCode, sent.stderr);
    const visible = await until(
      async () => {
        const state = await guiState();
        const user = state.entries.findLast((entry) => entry.message?.role === "user")?.message;
        const assistant = state.entries.findLast((entry) => entry.message?.role === "assistant")?.message;
        return !state.running &&
          JSON.stringify(user?.content).includes(prompt) &&
          JSON.stringify(assistant).includes(expected)
          ? state
          : undefined;
      },
      5_000,
      "CLI history to appear in the GUI without a refresh",
    );
    assert.equal(visible.id, initial.id);
    results.cliHistoryVisibleWithoutRefresh.push(prompt);
  }

  await cdp.evaluate(`window.pix.invoke("pixie.send", { text: "PIXIE-GUI-FLOW dispatch the read task" })`);
  const guiTask = await until(
    () => {
      const task = readJournal().find((task) => task.purpose === "Quote the file");
      return task?.notification === "delivered" ? task : undefined;
    },
    90_000,
    "GUI delegation to settle and be reviewed",
  );
  results.guiDispatch = { state: guiTask.state, notification: guiTask.notification };
  const initialEntry = JSON.parse(readFileSync(guiTask.target.session, "utf8").split("\n")[1]);
  results.namedAtCreation = initialEntry.type === "session_info" && initialEntry.name === "Canvas delegation";

  const sessionStore = "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('session')";
  const visibleCanvas = () => cdp.evaluate(`${sessionStore}.current.session.id`);
  assert.equal(await visibleCanvas(), guiTask.target.canvasId);
  const foreground = await cdp.evaluate(`(async()=> (await ${sessionStore}.createFresh("Keep visible")).session.id)()`);
  assert.notEqual(foreground, guiTask.target.canvasId);
  assert.equal(await visibleCanvas(), foreground);

  // --- CLI surface: headless continuation of the SAME task line --------------
  const cliRun = await cli(["PIXIE-CLI-FLOW continue the shared line"]);
  if (cliRun.code !== 0) throw new Error(`CLI turn failed: ${cliRun.stderr}\n${cliRun.stdout}`);
  results.cliSentinelEchoed = new RegExp(SENTINEL).test(cliRun.stdout);
  let lineage;
  try {
    lineage = await until(
      () => {
        const tasks = readJournal();
        const child = tasks.find((task) => task.purpose === "Second quote from the CLI line");
        return child?.notification === "delivered"
          ? {
              child,
              parent: tasks.find(
                (task) => task.nodeId === child.parentNodeId && task.target.canvasId === child.target.canvasId,
              ),
            }
          : undefined;
      },
      90_000,
      "CLI continuation to settle and be reviewed",
    );
  } catch (error) {
    console.log("CLI stdout:", cliRun.stdout.slice(-1200));
    console.log("CLI stderr:", cliRun.stderr.slice(-400));
    console.log(
      "journal:",
      JSON.stringify(
        readJournal().map(({ id, purpose, state, notification, retryAt, error }) => ({
          id: id.slice(0, 8),
          purpose,
          state,
          notification,
          retryAt,
          error,
        })),
        null,
        2,
      ),
    );
    throw error;
  }
  assert.equal(lineage.child.target.canvasId, guiTask.target.canvasId);
  assert.equal(await visibleCanvas(), foreground, "The background branch must not navigate the GUI");
  results.backgroundCanvasPreserved = true;
  results.cliLineage = {
    parentFromGui: lineage.parent?.purpose === "Quote the file",
    childState: lineage.child.state,
    childNotification: lineage.child.notification,
  };

  // --- Shared conversation: the GUI sees the CLI's turn ----------------------
  const visible = await guiState();
  const shared = {
    gui: visible.entries.some((e) => JSON.stringify(e).includes("PIXIE-GUI-FLOW")),
    cli: visible.entries.some((e) => JSON.stringify(e).includes("PIXIE-CLI-FLOW")),
  };
  results.sharedConversation = shared;

  // --- Terminal task listing --------------------------------------------------
  const tasks = await cli(["tasks", "--json"]);
  const listed = JSON.parse(tasks.stdout);
  assert.ok(listed.every((row) => row.canvasId === guiTask.target.canvasId));
  results.tasksJson = tasks.code === 0 ? listed.length : -1;
} finally {
  if (desktop && desktop.exitCode === null) {
    desktop.kill("SIGKILL");
    await sleep(400);
  }
  // A plain stop refuses while the host still counts the killed window or has work pending;
  // it would then outlive the test and keep writing into the home removed below.
  const stopped = await cli(["host", "stop", "--force"], "pix");
  if (stopped.code !== 0) console.error(`host stop --force exited ${stopped.code}: ${stopped.stderr.slice(-400)}`);
  rmSync(home, { recursive: true, force: true });
}

console.log(JSON.stringify(results, null, 2));
const ok =
  results.cliHistoryVisibleWithoutRefresh.length === 4 &&
  results.guiDispatch.state === "settled" &&
  results.guiDispatch.notification === "delivered" &&
  results.namedAtCreation &&
  results.cliSentinelEchoed &&
  results.cliLineage.parentFromGui &&
  results.cliLineage.childState === "settled" &&
  results.sharedConversation.gui &&
  results.sharedConversation.cli &&
  results.tasksJson === 2;
console.log(ok ? "\nDUAL-SURFACE CONSISTENCY: PASS" : "\nDUAL-SURFACE CONSISTENCY: FAIL");
process.exit(ok ? 0 : 1);
