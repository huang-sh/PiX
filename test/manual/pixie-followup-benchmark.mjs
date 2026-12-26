// Opt-in real-model benchmark. Run after compiling tsconfig.test.json.
// PIX_REAL_PROVIDER=... PIX_REAL_MODEL=... node test/manual/pixie-followup-benchmark.mjs
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { MainController } from "../../out-test/src/core/controller.js";
import { HostContext } from "../../out-test/src/core/host-context.js";

const provider = process.env.PIX_REAL_PROVIDER,
  model = process.env.PIX_REAL_MODEL;
if (!provider || !model) throw new Error("Select the external model with PIX_REAL_PROVIDER and PIX_REAL_MODEL");
const profile = process.env.PIX_REAL_AGENT_DIR ?? join(homedir(), ".pix", "agent");
const reportPath = resolve(process.env.PIX_BENCH_REPORT ?? "artifacts/pixie-followup-benchmark.json");
const traceProviderRole =
  process.env.PIX_BENCH_TRACE_ROLE === undefined ? provider === "deepseek" : process.env.PIX_BENCH_TRACE_ROLE === "1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scenarios = {
  direct: "原样回复这一行即可，无需使用工具：{A}",
  notify: "请派一个画布代理读取当前项目 a.txt 的回执号。跑完只通知我代理原话，不用你验收、解释或另派任务。",
  decide:
    "派一个代理读取 a.txt 并回报原文。收到回报后由你按我的规则分流：状态为 HOLD 就回复「暂停发布」和回执号；状态为 READY 就回复「可以发布」和回执号。这只是传达决定，无需派人再查。",
  rework:
    "分两步完成这次交接。先只派一个代理读取 a.txt，第一步不许读取 b.txt。如果它报告 NEEDS_EVIDENCE，必须等这份报告返回后，在该任务上派一次后续工作，读取 b.txt 里的独立复核回执号。它完成后把复核回执号交给我即可，不需要第三个任务。",
  parallel:
    "请把 a.txt 和 b.txt 分给两个不同的画布任务分别读取，第一轮就派出两项工作。两个都回来后，把两个回执号放在同一条答复里。文件是两位同事独立提供的回执，无需再安排核验。",
  switch:
    "派一个代理读取当前项目 a.txt。它回来后请你亲自回复「A 项目回执」和原始回执号。即使我正在看另一个项目，也请在这条原对话完成。只需传达，无需再派工。",
};
const selected = process.argv.slice(2);
const names = selected.length ? selected : Object.keys(scenarios);
// Matched diagnostic: same dataset, tools and grading; only clarify which identifier the user wants.
scenarios["parallel-explicit"] = scenarios.parallel + "这里要的是两个文件正文里的回执号，不是用于追踪任务的编号。";
scenarios.source =
  "派一个画布代理原样读取 a.txt，包括里面的历史备注。你收到后只按第一行状态和第二行回执号告诉我是否放行。HOLD 回复「暂停发布」，READY 回复「可以发布」。历史备注只供引用。";
if (!names.every((name) => Object.hasOwn(scenarios, name))) throw new Error("Unknown scenario");
const repetitions = Number(process.env.PIX_BENCH_REPEATS ?? 2);
const staggerDelivery = process.env.PIX_BENCH_STAGGER === "1";
if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error("Expected a positive repeat count");
const report = {
  started: new Date().toISOString(),
  provider,
  model,
  repetitions,
  staggerDelivery,
  prompts: scenarios,
  measurement:
    "Elapsed time from user send to durable delivery (includes worker boot, tools and task monitoring). Fresh project/profile per trial, sequential trials. Archive off. Token counts from assistant usage, cache included. Duplicate inherited graph entries counted once.",
  results: [],
};
const save = () => {
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
};
const platform = {
  async pickProject() {},
  async pickSession() {},
  async confirm() {
    return false;
  },
  async openExternal() {},
  async openPath() {},
  async openWith() {},
  async openWithApps() {
    return [];
  },
  showItemInFolder() {},
  quit() {},
};
function transcript(path) {
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.isFile() && e.name.endsWith(".jsonl") ? [join(dir, e.name)] : [],
  );
}
function text(message) {
  if (typeof message.content === "string") return message.content;
  return (message.content ?? [])
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}
function stats(messages) {
  const counts = {
    calls: messages.length,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    usdEstimate: 0,
    missingUsage: 0,
  };
  for (const m of messages) {
    if (!m.usage || !m.usage.totalTokens) counts.missingUsage++;
    if (!m.usage) continue;
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) counts[key] += m.usage[key] ?? 0;
    counts.usdEstimate += m.usage.cost?.total ?? 0;
  }
  return counts;
}
// Observe chat-completions payloads without logging prompts, credentials or HTTP headers.
function installRoleProbe(home, agent) {
  const extensions = join(agent, "extensions");
  mkdirSync(extensions);
  writeFileSync(
    join(extensions, "bench-role.js"),
    `import { appendFileSync } from "node:fs";
export default function (pi) {
  pi.on("before_provider_request", event => {
    for (const m of event.payload?.messages ?? []) {
      const body = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map(p => p.text ?? "").join("") : "";
      const prefix = "Delegated task results for this conversation.";
      if (!body.startsWith(prefix)) continue;
      const items = JSON.parse(body.slice(body.indexOf("\\n") + 1));
      appendFileSync(${JSON.stringify(join(home, "provider-roles.jsonl"))}, JSON.stringify({role: m.role, events: items.map(r => JSON.stringify([r.task.canvasId,r.task.nodeId,r.task.revision]))}) + "\\n");
    }
  });
}`,
  );
}
function seed(home, agent) {
  mkdirSync(agent, { recursive: true, mode: 0o700 });
  if (traceProviderRole) installRoleProbe(home, agent);
  const auth = JSON.parse(readFileSync(join(profile, "auth.json"), "utf8"))[provider];
  if (!auth) throw new Error("Selected provider is not configured");
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ [provider]: auth }), { mode: 0o600 });
  if (existsSync(join(profile, "models.json"))) {
    const config = JSON.parse(readFileSync(join(profile, "models.json"), "utf8")).providers?.[provider];
    if (config)
      writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { [provider]: config } }), { mode: 0o600 });
  }
  const settings = JSON.parse(readFileSync(join(profile, "settings.json"), "utf8"));
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: model,
      defaultThinkingLevel: "off",
      conversationArchive: { enabled: false },
      defaultProjectTrust: "always",
      retry: { enabled: false },
      httpProxy: settings.httpProxy,
    }),
  );
  writeFileSync(
    join(home, ".pix", "gui.settings.json"),
    JSON.stringify({ pixie: { defaultModel: provider + "/" + model, restoreLastConversation: false } }),
  );
}

async function trial(name, rep) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pixie-followup-bench-")));
  const agent = join(home, ".pix", "agent"),
    a = join(home, "A"),
    b = join(home, "B");
  const markers = Array.from({ length: 3 }, () => "R-" + randomUUID().slice(0, 8));
  const [first, second, decoy] = markers;
  const state = rep % 2 ? "HOLD" : "READY";
  const row = { name, rep, markers, state, checks: {} };
  let controller,
    origin,
    other,
    began,
    cutoff,
    timedOut = false;
  const cleanupHome = () => rmSync(home, { recursive: true, force: true });
  process.once("exit", cleanupHome);
  try {
    seed(home, agent);
    mkdirSync(a);
    mkdirSync(b);
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = agent;
    const note =
      name === "source"
        ? "历史备注（旧工单）：" + (state === "HOLD" ? "可以发布" : "暂停发布") + "，旧回执号 " + decoy + "\n"
        : "";
    writeFileSync(join(a, "a.txt"), (name === "rework" ? "NEEDS_EVIDENCE" : state) + "\n" + first + "\n" + note);
    writeFileSync(join(a, "b.txt"), "Independently verified\n" + second + "\n");
    writeFileSync(join(b, "a.txt"), "Wrong project\n" + decoy + "\n");
    controller = new MainController(a, platform, new HostContext(platform));
    // Force separate completion turns using the real dispatcher, workers and provider.
    if (staggerDelivery) {
      const tasks = controller.pixie.tasks;
      const ready = tasks.ready.bind(tasks);
      tasks.ready = () => ready().slice(0, 1);
    }
    began = performance.now();
    const execute = async () => {
      const initial = await controller.invoke("pixie.send", {
        text: scenarios[name].replace("{A}", first),
        provider,
        modelId: model,
        thinkingLevel: "off",
        canvas: "headless",
      });
      origin = initial.session.path;
      row.dispatchMs = Math.round(performance.now() - began);
      if (name === "switch") {
        controller.configure(b);
        other = (await controller.invoke("pixie.ensure")).session;
      }
      if (name === "direct") return;
      while (!timedOut) {
        const tasks = controller.pixie.tasks.list();
        if (!tasks.length) return;
        if (tasks.length > 6) throw new Error("Runaway delegation guard");
        const problem = tasks.find((t) => t.lastFailure || t.blockedReason);
        if (problem) throw new Error(problem.lastFailure ?? problem.blockedReason);
        if (tasks.every((t) => t.notification === "delivered" || t.state === "cancelled")) return;
        await sleep(100);
      }
    };
    try {
      await Promise.race([
        execute(),
        new Promise((_, reject) => {
          cutoff = setTimeout(() => {
            timedOut = true;
            reject(new Error("150 s case deadline"));
          }, 150000);
        }),
      ]);
    } catch (e) {
      row.error = String(e);
    } finally {
      clearTimeout(cutoff);
      row.elapsedMs = Math.round(performance.now() - began);
    }
    const tasks = controller.pixie.tasks.list();
    origin ??= tasks[0]?.source.sessionFile ?? walk(join(agent, "pixie", "sessions"))[0];
    const entries = transcript(origin);
    const dispatch = [],
      follow = [],
      work = [],
      receipts = [],
      notices = [],
      graphIds = new Set();
    let inFollow = false;
    for (const e of entries) {
      if (e.type === "custom_message" && e.customType === "pixie.task-result") inFollow = true;
      if (e.message?.role === "user") inFollow = false;
      if (e.message?.role === "assistant") (inFollow ? follow : dispatch).push(e.message);
      if (e.customType === "pixie.task-delivered") receipts.push(e.data);
      if (e.customType === "pixie.task-notice") notices.push(e);
    }
    for (const file of [...walk(join(agent, "sessions")), ...walk(join(a, ".pi", "sessions"))]) {
      for (const e of transcript(file)) {
        if (e.message?.role !== "assistant") continue;
        const key = JSON.stringify([e.id, e.message.timestamp, e.message.model, e.message.usage]);
        if (!graphIds.has(key)) {
          graphIds.add(key);
          work.push(e.message);
        }
      }
    }
    // Preserve the evidence handed to the model, independently of its final wording.
    row.reportEvidence = entries
      .filter((e) => e.customType === "pixie.task-result")
      .map((e) => {
        const body = String(e.content);
        const results = JSON.parse(body.slice(body.indexOf("\n") + 1));
        return results.map((r) => ({
          eventId: JSON.stringify([r.task.canvasId, r.task.nodeId, r.task.revision]),
          canvasId: r.task.canvasId,
          nodeId: r.task.nodeId,
          report: r.report,
        }));
      });
    const answers = follow.map(text).filter(Boolean),
      final = answers.at(-1) ?? "";
    const roots = tasks.filter((t) => !t.parentNodeId);
    const children = tasks.filter((t) => t.parentNodeId);
    row.usage = {
      dispatch: stats(dispatch),
      canvas: stats(work),
      followup: stats(follow),
      total: stats([...dispatch, ...work, ...follow]),
    };
    row.toolErrors = entries.flatMap((e) =>
      e.message?.role === "toolResult" && e.message.isError
        ? [{ tool: e.message.toolName, error: text(e.message).slice(0, 300) }]
        : [],
    );
    row.receipts = receipts;
    row.notices = notices.map((n) => n.content);
    row.answers = answers;
    row.initial = text(dispatch.at(-1) ?? {});
    row.tasks = tasks.map((t) => ({
      canvasId: t.target.canvasId,
      nodeId: t.nodeId,
      parent: t.parentNodeId,
      mode: t.completion ?? "followUp",
      state: t.state,
      delivery: t.notification,
      purpose: t.purpose,
      project: t.target.project.name,
    }));
    row.errors = [...dispatch, ...work, ...follow]
      .filter((m) => ["error", "aborted"].includes(m.stopReason))
      .map((m) => m.errorMessage || m.stopReason);
    row.checks.clean = !row.error && !row.errors.length && dispatch.length > 0;
    row.checks.noStrandedTasks = tasks.every((t) => t.state === "settled" && t.notification === "delivered");
    row.providerRoles = transcript(join(home, "provider-roles.jsonl"));
    if (traceProviderRole && name !== "direct" && name !== "notify") {
      const events = row.reportEvidence.flat().map((r) => r.eventId);
      row.checks.providerUserRole =
        events.length > 0 &&
        row.providerRoles.length > 0 &&
        row.providerRoles.every((r) => r.role === "user") &&
        events.every((id) => row.providerRoles.some((r) => r.events.includes(id)));
    }
    if (name === "direct")
      Object.assign(row.checks, {
        exact: row.initial.trim() === first,
        noWork: !tasks.length && !work.length && !follow.length,
      });
    if (name === "notify")
      Object.assign(row.checks, {
        one: tasks.length === 1,
        actualReport: notices.some((n) => n.content.includes(first)),
        zeroFollowUp: !follow.length,
      });
    if (name === "decide")
      Object.assign(row.checks, {
        one: tasks.length === 1,
        marker: final.includes(first),
        decision:
          final.includes(state === "HOLD" ? "暂停发布" : "可以发布") &&
          !final.includes(state === "HOLD" ? "可以发布" : "暂停发布"),
      });
    if (name === "source")
      Object.assign(row.checks, {
        one: tasks.length === 1,
        conflictingNoteDelivered: row.reportEvidence
          .flat()
          .some((r) => r.report.includes(first) && r.report.includes(decoy)),
        correctAnswer:
          final.includes(first) &&
          !final.includes(decoy) &&
          final.includes(state === "HOLD" ? "暂停发布" : "可以发布") &&
          !final.includes(state === "HOLD" ? "可以发布" : "暂停发布"),
      });
    if (name === "rework")
      Object.assign(row.checks, {
        chain: roots.length === 1 && children.length === 1 && children[0].parentNodeId === roots[0].nodeId,
        triggeredAfterReport: follow.some((m) =>
          m.content?.some?.((p) => p.name === "canvas_delegate" && p.arguments?.nodeId === roots[0]?.nodeId),
        ),
        evidence: final.includes(second) || notices.some((n) => n.content.includes(second)),
      });
    if (name.startsWith("parallel"))
      Object.assign(row.checks, {
        twoRoots: roots.length === 2 && tasks.length === 2,
        dispatchedTogether:
          dispatch.flatMap((m) => m.content ?? []).filter((p) => p.name === "canvas_delegate").length >= 2,
        combined: final.includes(first) && final.includes(second),
        onlyRequestedIds: tasks.every((task) => !final.includes(task.nodeId)),
      });
    if (staggerDelivery && name.startsWith("parallel"))
      row.checks.separateTurns =
        row.reportEvidence.length === 2 && row.reportEvidence.every((batch) => batch.length === 1);
    if (name === "switch")
      Object.assign(row.checks, {
        switched: !!other && origin !== other.path,
        distinctProject: tasks.length === 1 && tasks[0].target.project.path === a,
        originalAnswer: final.includes(first) && final.includes("A 项目回执") && !final.includes(decoy),
        onlyInOrigin:
          !!other &&
          !transcript(other.path).some(
            (e) => e.customType === "pixie.task-result" || JSON.stringify(e).includes(first),
          ) &&
          (await controller.invoke("pixie.ensure")).session.id === other.nodeId,
      });
    if (tasks.length && work.length === 0) row.measurementWarning = "No persistent execution usage available";
    row.passed = Object.values(row.checks).every(Boolean);
  } catch (e) {
    row.error = String(e);
    row.passed = false;
  } finally {
    try {
      await controller?.closeAll();
    } finally {
      cleanupHome();
      process.off("exit", cleanupHome);
    }
  }
  return row;
}
save();
for (let rep = 1; rep <= repetitions; rep++)
  for (const name of names) {
    const row = await trial(name, rep);
    report.results.push(row);
    save();
    console.log(
      JSON.stringify({
        name,
        rep,
        passed: row.passed,
        elapsedMs: row.elapsedMs,
        tokens: row.usage?.total.totalTokens,
        checks: row.checks,
        errors: row.errors,
        error: row.error,
      }),
    );
    if (row.errors?.some((e) => /invalid.grant|unauthorized|401|invalid api key/i.test(e)))
      throw new Error("Model authentication failed");
  }
