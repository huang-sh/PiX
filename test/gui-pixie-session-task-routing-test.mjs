import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnElectron } from "./lib/gui-electron.mjs";
import { PixieCdp } from "./lib/pixie-cdp.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const artifacts = join(root, "artifacts");
mkdirSync(artifacts, { recursive: true });
const home = mkdtempSync(join(artifacts, "gui-pixie-session-task-routing-"));
const workspace = join(home, "workspace");
const agent = join(home, ".pix", "agent");
mkdirSync(workspace);
mkdirSync(join(agent, "extensions"), { recursive: true });
writeFileSync(
  join(home, ".pix", "gui.settings.json"),
  JSON.stringify({
    language: "en",
    closeToTray: false,
    pixie: { defaultModel: "faux/session-task-routing", restoreLastConversation: true },
  }),
);
writeFileSync(
  join(agent, "settings.json"),
  JSON.stringify({
    defaultProvider: "faux",
    defaultModel: "session-task-routing",
    defaultProjectTrust: "always",
    conversationArchive: { enabled: false },
  }),
);
const releaseTask = join(home, "release-task");
const releaseQueue = join(home, "release-queue");
const consumed = join(home, "consumed.jsonl");
const releaseReview = join(home, "release-review");
const reviewStarted = join(home, "review-started");
const reviews = join(home, "reviews.jsonl");
writeFileSync(
  join(agent, "extensions", "session-task-routing.js"),
  `
import { existsSync, appendFileSync } from 'node:fs';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
export default pi => {
  const faux = fauxProvider({ models: [{ id: 'session-task-routing', contextWindow: 128000 }] });
  pi.registerProvider(faux.provider);
  const text = message => typeof message?.content === 'string' ? message.content : message?.content?.map(part => part.text ?? '').join('') ?? '';
  const wait = async path => {
    const start = Date.now();
    while (!existsSync(path)) {
      if (Date.now() - start > 120000) throw new Error('release timed out');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const respond = async context => {
    faux.appendResponses([respond]);
    const index = context.messages.findLastIndex(message => message.role === 'user');
    const input = text(context.messages[index]);
    const tool = context.messages.slice(index + 1).findLast(message => message.role === 'toolResult');
    const call = (name, args) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: 'toolUse' });
    if(input.startsWith("QUEUE:")){
      const {name,args,skill}=JSON.parse(input.slice(6));
      if(!tool&&skill)return call("canvas_skill",{name:"canvas-queue"});
      if(!tool||tool.toolName==="canvas_skill"&&!tool.isError)return call(name,args);
      return fauxAssistantMessage("REPLY:"+JSON.stringify({name:tool.toolName,error:tool.isError,data:text(tool)}));
    }
    if(input.startsWith("QUEUED_")){
      appendFileSync(${JSON.stringify(consumed)},JSON.stringify(input)+'\\n');
      if(input==="QUEUED_ADVANCE")await wait(${JSON.stringify(releaseQueue)});
      return fauxAssistantMessage("QUEUE_DONE");
    }
    const state = tool ? JSON.parse(text(tool)) : null;
    if (input === 'SETUP_B') return fauxAssistantMessage('B_READY');
    if (input === 'CONTINUE_A') return fauxAssistantMessage('A_CONTINUED_AFTER_REVIEW');
    if (input.startsWith('GUI_TASK_WORK')) { await wait(${JSON.stringify(releaseTask)}); return fauxAssistantMessage('TASK_RESULT_FOR_A_ONLY'); }
    if (input.startsWith('Delegated task results for this conversation.')) {
      appendFileSync(${JSON.stringify(reviewStarted)}, 'started\\n');
      await wait(${JSON.stringify(releaseReview)});
      appendFileSync(${JSON.stringify(reviews)}, JSON.stringify(JSON.parse(input.split('\\n').at(-1))[0]) + '\\n');
      return fauxAssistantMessage('A_COMPLETION_REVIEW_ONLY');
    }
    if (input === 'A_DELEGATE') {
      if (state?.task) return fauxAssistantMessage('A_DISPATCHED');
      if (tool?.toolName === 'canvas_new_session') return call('canvas_delegate', {
        canvasId: state.canvasId, nodeId: null,
        text: 'GUI_TASK_WORK',
        purpose: 'Complete work for Pixie session A',
        acceptance: 'Return TASK_RESULT_FOR_A_ONLY',
        provider: 'faux',
        modelId: 'session-task-routing'
      });
      if (tool?.toolName === 'canvas_inspect') return call('canvas_new_session', {
        sessionName: 'Session A routed task'
      });
      return call('canvas_inspect', {});
    }
    return fauxAssistantMessage('UNEXPECTED: ' + input);
  };
  faux.setResponses([respond]);
};
`,
);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeout = 30000) {
  let last;
  for (const start = Date.now(); Date.now() - start < timeout;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(120);
  }
  throw last ?? new Error("Timed out waiting for GUI condition");
}
const port = 11600 + Math.floor(Math.random() * 300);
const child = spawnElectron(root, {
  userDataDir: join(home, "electron"),
  port,
  cwd: root,
  env: {
    ...process.env,
    PIX_HOME: home,
    PIX_PROJECT: workspace,
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
    PIX_HOST_LINGER_MS: "1000",
    ELECTRON_RENDERER_URL: "",
    ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
  },
});
let stderr = "";
child.stderr.on("data", (data) => (stderr += String(data)));
let cdp;
const pinia = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia`;
const state = () =>
  cdp.evaluate(`(() => { const x=${pinia}._s.get('pixie'); return {
    id:x.snapshot?.session.id, path:x.snapshot?.session.path, running:x.running, error:x.error,
    messages:x.snapshot?.projection.messages.map(m=>m.text),
    sessions:x.sessions.map(s=>({id:s.id,path:s.path,running:s.running,active:s.active}))
  }; })()`);
const row = (id) => `[data-pixie-sessions] [data-conversation=${JSON.stringify(id)}]`;
const journal = () => JSON.parse(readFileSync(join(agent, "pixie", "delegations.json"), "utf8")).tasks;
const reviewCount = () =>
  existsSync(reviews) ? readFileSync(reviews, "utf8").trim().split("\n").filter(Boolean).length : 0;
const result = { home, build: {}, checks: {} };
try {
  cdp = await until(async () => {
    if (child.exitCode !== null) throw new Error("Electron exited: " + stderr);
    const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = pages.find((candidate) => candidate.type === "page");
    if (!page) return;
    const connection = new PixieCdp(page.webSocketDebuggerUrl, until, home);
    await connection.open();
    return connection;
  });
  result.build = await cdp.evaluate(`({href:location.href,userAgent:navigator.userAgent})`);
  await cdp.click('[data-action="activity-pixie"]:not(:disabled)');
  await until(() => cdp.evaluate(`Boolean(document.querySelector('[data-pixie-card] textarea:not(:disabled)'))`));

  await cdp.type("SETUP_B");
  const b = await until(async () => {
    const x = await state();
    if (x.error) throw new Error(x.error);
    return !x.running && x.messages.includes("B_READY") ? x : null;
  });
  const bId = b.id;
  await cdp.click('[data-action="pixie-new-session"]:not(:disabled)');
  const a = await until(async () => {
    const x = await state();
    return x.id && x.id !== bId ? x : null;
  });
  const aId = a.id;

  await cdp.type("A_DELEGATE");
  await until(async () => {
    const x = await state();
    return !x.running && x.messages.includes("A_DISPATCHED") && journal()[0]?.state === "running";
  }, 60000);
  const task = journal()[0];
  const pair = { canvasId: task.target.canvasId, nodeId: task.nodeId };
  const run = () =>
    cdp.evaluate(
      `(() => {const r=${pinia}._s.get("session").current.graph.runs.find(r=>r.requestNodeId===${JSON.stringify(pair.nodeId)});return {tip:r.nodeId,queue:r.runtime.queuedMessages.map(({id,text,kind})=>({id,text,kind}))}})()`,
    );
  const tool = async (name, args, denied = false) => {
    const length = (await state()).messages.length;
    await cdp.type("QUEUE:" + JSON.stringify({ name, args, skill: /_queued$|clear_queue/.test(name) }));
    const reply = await until(async () => {
      const x = await state();
      if (!x.running && x.messages.length > length && x.messages.at(-1)?.startsWith("REPLY:"))
        return JSON.parse(x.messages.at(-1).slice(6));
    });
    assert.equal(reply.name, name, reply.data);
    assert.equal(reply.error, denied, reply.data);
    return denied ? reply.data : JSON.parse(reply.data);
  };
  const inspect = () => tool("canvas_inspect", { include: ["queue"] });
  const enqueue = async (text) => {
    await tool("canvas_follow_up", { ...pair, text });
    const row = (await inspect()).runs.find((r) => r.nodeId === pair.nodeId);
    const item = row?.queuedMessages?.find((m) => m.text === text);
    assert.ok(item?.id, JSON.stringify(row));
    return { ...pair, queueId: item.id };
  };
  const discarded = await enqueue("QUEUED_DISCARD");
  await tool("canvas_steer_queued", discarded);
  assert.equal((await run()).queue[0].kind, "steer");
  await tool("canvas_remove_queued", discarded);
  assert.deepEqual((await run()).queue, []);
  await enqueue("QUEUED_CLEAR");
  await tool("canvas_clear_queue", pair);
  assert.deepEqual((await run()).queue, []);
  const first = await enqueue("QUEUED_ORIGINAL");
  await tool("canvas_edit_queued", { ...first, text: "QUEUED_ADVANCE" });
  assert.equal((await run()).queue[0].text, "QUEUED_ADVANCE");
  result.checks.ownerManagesQueue = true;

  const deny = async (queued, text) => {
    await cdp.click(row(bId));
    await until(async () => (await state()).id === bId);
    const before = await run();
    const saved = journal();
    const hidden = JSON.stringify(await inspect());
    assert.ok(!hidden.includes(queued.queueId) && !hidden.includes(text), "cross-chat queue leak: " + hidden);
    assert.equal((await tool("canvas_tasks", {})).total, 0);
    for (const nodeId of new Set([pair.nodeId, before.tip])) {
      const item = { ...queued, nodeId };
      await tool("canvas_edit_queued", { ...item, text: "QUEUED_FOREIGN" }, true);
      await tool("canvas_steer_queued", item, true);
      await tool("canvas_remove_queued", item, true);
      await tool("canvas_clear_queue", { ...pair, nodeId }, true);
    }
    assert.deepEqual(await run(), before);
    assert.deepEqual(journal(), saved);
    return before.tip;
  };
  await deny(first, "QUEUED_ADVANCE");
  writeFileSync(releaseTask, "release");
  await until(async () => existsSync(consumed) && (await run()).tip !== pair.nodeId);
  await cdp.click(row(aId));
  await until(async () => (await state()).id === aId);
  const second = await enqueue("QUEUED_OWNER_ONLY");
  const tip = await deny(second, "QUEUED_OWNER_ONLY");
  assert.notEqual(tip, pair.nodeId);
  result.checks.foreignQueueHiddenAndImmutableAcrossTipChange = true;
  writeFileSync(releaseQueue, "release");
  await until(() => readFileSync(consumed, "utf8").includes("QUEUED_OWNER_ONLY"));
  result.queue = {
    ...pair,
    tip,
    consumed: readFileSync(consumed, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  };
  assert.deepEqual(result.queue.consumed, ["QUEUED_ADVANCE", "QUEUED_OWNER_ONLY"]);
  await until(() => existsSync(reviewStarted), 60000);
  await until(async () => {
    const x = await state();
    const source = x.sessions.find((session) => session.id === aId);
    return x.id === bId && source?.running && journal()[0]?.notification === "delivering" ? x : null;
  }, 60000);
  assert.equal(reviewCount(), 0);

  await cdp.click(row(aId));
  const adopted = await until(async () => {
    const x = await state();
    return x.id === aId && x.running && !x.error ? x : null;
  });
  assert.ok(adopted.messages.includes("A_DISPATCHED"));
  assert.ok(!adopted.messages.includes("B_READY"));
  result.checks.runningCompletionCanBeAdopted = true;
  result.blockedScreenshot = await cdp.shot("pixie-session-task-routing-01-adopted");

  await cdp.click(row(bId));
  await until(async () => {
    const x = await state();
    return x.id === bId && !x.running && !x.messages.includes("A_COMPLETION_REVIEW_ONLY") ? x : null;
  });
  await cdp.click(row(aId));
  await until(async () => {
    const x = await state();
    return x.id === aId && x.running && !x.error ? x : null;
  });
  result.checks.completionWorkerSurvivesSwitchOutAndBack = true;

  writeFileSync(releaseReview, "release");
  const restored = await until(async () => {
    const x = await state();
    return x.id === aId && !x.running && x.messages.includes("A_COMPLETION_REVIEW_ONLY") ? x : null;
  }, 60000);
  await until(() => journal()[0]?.notification === "delivered", 60000);
  assert.equal(reviewCount(), 1, "completion review must be delivered exactly once");
  const report = JSON.parse(readFileSync(reviews, "utf8"));
  const [delegation] = journal();
  assert.equal(report.report, "TASK_RESULT_FOR_A_ONLY");
  assert.ok(report.task.canvasId);
  assert.equal(report.task.canvasId, delegation.target.canvasId);
  assert.equal(report.task.nodeId, delegation.nodeId);
  assert.ok(report.task.nodeId && !("id" in report.task) && !("taskId" in report.task));
  result.checks.completionAddressMatchesDelegation = true;
  assert.ok(!restored.messages.includes("B_READY"));
  result.checks.reviewDeliveredOnceToAdoptedConversation = true;

  await cdp.click(row(bId));
  const isolatedB = await until(async () => {
    const x = await state();
    return x.id === bId && !x.running ? x : null;
  });
  assert.ok(!isolatedB.messages.includes("A_COMPLETION_REVIEW_ONLY"));
  await cdp.click(row(aId));
  await until(async () => (await state()).id === aId);

  await cdp.type("CONTINUE_A");
  const continued = await until(async () => {
    const x = await state();
    return x.id === aId && !x.running && x.messages.includes("A_CONTINUED_AFTER_REVIEW") ? x : null;
  });
  assert.ok(continued.messages.includes("A_COMPLETION_REVIEW_ONLY"));
  assert.equal(reviewCount(), 1);
  result.checks.heldWorkerContinuedWithoutLosingTranscript = true;
  result.finalScreenshot = await cdp.shot("pixie-session-task-routing-02-restored");
  result.fixture = "offline faux provider; real Electron/host/Pixie workers and real Canvas delegation";
  console.log(JSON.stringify(result, null, 2));
} finally {
  try {
    await cdp?.close();
  } catch {}
  if (child.exitCode === null) child.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => child.once("exit", resolve)), delay(5000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
  if (stderr && child.exitCode && child.exitCode !== 0) process.stderr.write(stderr.slice(-8000));
}
