import { spawnElectron } from "../lib/gui-electron.mjs";
// Opt-in real-agent A/B: the SAME task prompt runs once from the GUI (project A,
// live canvas) and once from the CLI (project B, headless canvas), each from a
// fresh conversation over an empty canvas. Compares tool sequences, delegation
// outcomes, delivery semantics and reported data.
import { Cdp } from "../lib/gui-cdp.mjs";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { electronBinary } from "../lib/electron-binary.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const provider = process.env.PIX_REAL_PROVIDER,
  model = process.env.PIX_REAL_MODEL;
if (!provider || !model) throw new Error("Set PIX_REAL_PROVIDER and PIX_REAL_MODEL to opt in to external model calls");
const source = process.env.PIX_REAL_AGENT_DIR ?? join(homedir(), ".pix", "agent");
const markerGui = `REALMARK-GUI-${randomUUID().slice(0, 6)}`;
const markerCli = `REALMARK-CLI-${randomUUID().slice(0, 6)}`;

const home = mkdtempSync(join(tmpdir(), "pixie-real-ab-"));
chmodSync(home, 0o700);
mkdirSync(join(home, ".pix"), { recursive: true });
const agent = join(home, ".pix", "agent");
mkdirSync(agent, { recursive: true, mode: 0o700 });
process.once("exit", () => {
  rmSync(join(agent, "auth.json"), { force: true });
  rmSync(home, { recursive: true, force: true });
});
const credentials = JSON.parse(readFileSync(join(source, "auth.json"), "utf8"));
if (!credentials[provider]) throw new Error(`No saved credentials for ${provider}`);
writeFileSync(join(agent, "auth.json"), JSON.stringify({ [provider]: credentials[provider] }), { mode: 0o600 });
if (existsSync(join(source, "models.json"))) {
  const config = JSON.parse(readFileSync(join(source, "models.json"), "utf8"));
  if (config.providers?.[provider])
    writeFileSync(
      join(agent, "models.json"),
      JSON.stringify({ providers: { [provider]: config.providers[provider] } }),
      { mode: 0o600 },
    );
}
writeFileSync(
  join(agent, "settings.json"),
  JSON.stringify({
    defaultProvider: provider,
    defaultModel: model,
    defaultThinkingLevel: "off",
    defaultProjectTrust: "always",
    retry: { enabled: false },
  }),
);
writeFileSync(
  join(home, ".pix", "gui.settings.json"),
  JSON.stringify({
    language: "zh-CN",
    closeToTray: false,
    pixie: { defaultModel: `${provider}/${model}`, restoreLastConversation: true },
  }),
);
// Two identical fresh projects; only the file (and its marker) differ.
const wsGui = join(home, "ws-gui"),
  wsCli = join(home, "ws-cli");
for (const [ws, marker] of [
  [wsGui, markerGui],
  [wsCli, markerCli],
]) {
  mkdirSync(ws);
  writeFileSync(join(ws, "input.txt"), `真实标记行：${marker}\n`);
}
const prompt = (file) =>
  `请在当前工作区派一个任务给执行代理：读取 ${file} 文件，并在报告中原样引用其中的标记行。任务完成结果到达后，把标记内容告诉我。`;

const env = {
  ...process.env,
  PIX_HOME: home,
  PI_CODING_AGENT_DIR: agent,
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
const until = async (check, timeout, what) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      /* retry */
    }
    await sleep(500);
  }
  throw new Error(
    `timeout waiting for ${what}; journal: ${JSON.stringify(readJournal().map((t) => [t.purpose.slice(0, 30), t.state, t.notification]))}`,
  );
};
// Pixie has no host commands: `host stop` must go through `pix`, or it runs as a prompt.
const cli = (ws, args, launcher = "pixie") =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [join(root, "bin", `${launcher}.mjs`), "--cwd", ws, ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
/** The tool sequence + reply text of the conversation that delegated `task`; each project keeps its own. */
const turnView = (task) => {
  const messages = readFileSync(task.source.sessionFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line).message)
    .filter(Boolean);
  return {
    tools: messages.filter((m) => m.role === "toolResult").map((m) => m.toolName),
    reply: messages
      .filter((m) => m.role === "assistant")
      .map((m) =>
        (m.content ?? [])
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join(""),
      )
      .join("\n")
      .trim(),
  };
};

let desktop;
const phases = {};
try {
  const electron = electronBinary(root);
  const port = 9965;
  desktop = spawnElectron(root, {
    userDataDir: join(home, "electron"),
    port,
    binary: electron,
    cwd: root,
    env: { ...env, PIX_PROJECT: wsGui },
    windowsHide: true,
  });
  const cdp = await until(
    async () => {
      if (desktop.exitCode !== null) throw new Error(`desktop exited ${desktop.exitCode}`);
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (!page) return;
      const cdp = new Cdp(page.webSocketDebuggerUrl);
      await cdp.open();
      return (await cdp.evaluate("Boolean(window.__pixTest && window.pix)")) ? cdp : undefined;
    },
    40_000,
    "GUI to mount",
  );

  // --- Phase 1: the task from the GUI over project A --------------------------
  const startedGui = Date.now();
  await cdp.evaluate(`window.pix.invoke("pixie.send", { text: ${JSON.stringify(prompt("input.txt"))} })`);
  const guiTask = await until(
    () => {
      const task = readJournal().find((task) => task.notification === "delivered");
      return task?.state === "settled" ? task : undefined;
    },
    240_000,
    "GUI phase to finish",
  );
  const guiView = turnView(guiTask);
  phases.gui = {
    tools: guiView.tools,
    markerReported: guiView.reply.includes(markerGui),
    crossContamination: guiView.reply.includes(markerCli),
    seconds: Math.round((Date.now() - startedGui) / 1000),
    task: {
      state: guiTask.state,
      revision: guiTask.revision,
      parent: guiTask.parentNodeId ?? null,
      purpose: guiTask.purpose,
    },
  };

  // --- Phase 2: the same task from the CLI over project B ---------------------
  const startedCli = Date.now();
  const cliRun = await cli(wsCli, [prompt("input.txt")]);
  if (cliRun.code !== 0) throw new Error(`pixie exited ${cliRun.code}: ${cliRun.stderr.slice(-500)}`);
  const cliTask = await until(
    () => {
      const task = readJournal().find((task) => task.nodeId !== guiTask.nodeId && task.notification === "delivered");
      return task?.state === "settled" ? task : undefined;
    },
    240_000,
    "CLI phase to finish",
  );
  const cliView = turnView(cliTask);
  phases.cli = {
    tools: cliView.tools,
    markerReported: (cliRun.stdout + cliView.reply).includes(markerCli),
    crossContamination: (cliRun.stdout + cliView.reply).includes(markerGui),
    seconds: Math.round((Date.now() - startedCli) / 1000),
    exitCode: cliRun.code,
    task: {
      state: cliTask.state,
      revision: cliTask.revision,
      parent: cliTask.parentNodeId ?? null,
      purpose: cliTask.purpose,
    },
  };
  phases.cliToolsEchoed = [...cliRun.stderr.matchAll(/→ (\S+)/g)].map((match) => match[1]);
} finally {
  if (desktop && desktop.exitCode === null) {
    desktop.kill("SIGKILL");
    await sleep(400);
  }
  // A plain stop refuses while the host still counts the killed window or has work pending; the
  // host would then outlive the test, holding the copied credentials and writing into the
  // profile its exit handler deletes.
  const stopped = await cli(wsCli, ["host", "stop", "--force"], "pix");
  if (stopped.code !== 0) console.error(`host stop --force exited ${stopped.code}: ${stopped.stderr.slice(-400)}`);
}

const report = { markerGui, markerCli, phases };
console.log(JSON.stringify(report, null, 2));
const sequenceEqual =
  JSON.stringify(phases.gui.tools) === JSON.stringify(phases.cli.tools.filter((tool) => tool !== undefined));
const ok =
  phases.gui.markerReported &&
  phases.cli.markerReported &&
  !phases.gui.crossContamination &&
  !phases.cli.crossContamination &&
  phases.gui.task.state === phases.cli.task.state &&
  phases.gui.task.parent === phases.cli.task.parent &&
  phases.gui.tools.includes("canvas_delegate") &&
  phases.cli.tools.includes("canvas_delegate");
console.log(`\ntool sequence identical: ${sequenceEqual}`);
console.log(`gui: ${phases.gui.tools.join(" -> ")}`);
console.log(`cli: ${phases.cli.tools.join(" -> ")}`);
console.log(ok ? "\nSAME-TASK A/B: PASS" : "\nSAME-TASK A/B: FAIL");
process.exit(ok ? 0 : 1);
