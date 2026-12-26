// CLI Pixie e2e: a terminal-driven turn dispatches a delegation through the
// headless canvas, the graph agent settles it, the originating Pixie chat follows up,
// and `pixie tasks` lists the journal — all against the real local host.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HostClient } from "../server/dist/host/client.js";

const root = fileURLToPath(new URL("..", import.meta.url));
if (!existsSync(join(root, "server/dist/cli/index.js")))
  throw new Error("PiX CLI is not built. Run npm run build:cli first.");

const home = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pix-cli-pixie-")));
const cwd = join(home, "workspace");
const agent = join(home, ".pix", "agent");
mkdirSync(cwd, { recursive: true });
mkdirSync(join(agent, "extensions"), { recursive: true });
writeFileSync(join(home, ".pix", "gui.settings.json"), JSON.stringify({ pixie: { skills: { enabled: true } } }));
writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "pixie-e2e" }));
writeFileSync(join(agent, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "offline-test-only" } }), {
  mode: 0o600,
});
writeFileSync(
  join(agent, "extensions", "pixie-e2e.js"),
  `
import { getCurrentTools, getCurrentSystemPrompt } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
export default pi => {
  const faux = fauxProvider({ models: [{ id: "pixie-e2e", contextWindow: 128000 }] });
  pi.registerProvider(faux.provider);
  const respond = async context => {
    faux.appendResponses([respond]);
    const user = [...context.messages].reverse().find(message => message.role === "user");
    const input = typeof user.content === "string" ? user.content : user.content.map(part => part.text ?? "").join("");
    const json = JSON.stringify(user);
    const roles = context.messages.map(message => message.role);
    const last = roles.lastIndexOf("toolResult") > roles.lastIndexOf("user")
      ? context.messages[roles.lastIndexOf("toolResult")] : undefined;
    if (last?.isError) return fauxAssistantMessage("Canvas tool failed: " + JSON.stringify(last));
    const loaded = last?.toolName === "read" ? last.content.find(part => part.type === "text").text : "";
    const state = last && last.toolName !== "read" ? JSON.parse(last.content.find(part => part.type === "text").text) : undefined;
    const invocation = context.messages.filter(message => message.role === "user")
      .map(message => typeof message.content === "string" ? message.content : message.content.map(part => part.text ?? "").join(""))
      .find(text => text.startsWith('<skill name="poteto-mode"'));
    const catalogEntry = getCurrentSystemPrompt(context.messages).split("<skill>")
      .find(entry => entry.includes("<name>poteto-mode</name>"));
    const location = invocation?.split('location="')[1]?.split('"')[0] ??
      catalogEntry?.split("<location>")[1]?.split("</location>")[0];
    const skill = location?.slice(0, -"SKILL.md".length);
    const readSkill = name => fauxAssistantMessage([fauxToolCall("read", { path: skill + name })], { stopReason: "toolUse" });
    const workerRules = context.messages.filter(message => message.role === "toolResult" && message.toolName === "read")
      .flatMap(message => message.content.filter(part => part.type === "text").map(part => part.text))
      .find(text => text.startsWith("You are working for the operator."));
    if (input === 'PIXIE-E2E-ERROR') return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Model connection timed out' });
    if (input === 'PIXIE-E2E-ABORT') return fauxAssistantMessage([], { stopReason: 'aborted', errorMessage: 'Model reply aborted' });
    if (input.startsWith('PIXIE-E2E-CONTINUE ')) {
      if (state?.task) return fauxAssistantMessage('Continued; tracking.');
      return fauxAssistantMessage([fauxToolCall('canvas_delegate', {
        canvasId: input.split(' ')[2],nodeId: input.split(' ')[1], text: 'Graph continuation', acceptance: 'Return continuation report', completion: 'notify'
      })], { stopReason: 'toolUse' });
    }
    if (input.includes('Graph continuation')) return fauxAssistantMessage('Continuation complete.');
    if (json.includes("Delegated task results")) {
      const tools = getCurrentTools(context.messages).map(tool => tool.name);
      if (!tools.includes("canvas_delegate") || !tools.includes("read") || tools.includes("canvas_inspect"))
        throw new Error("Unexpected completion tools: " + tools.join(", "));
      if (state?.task) return fauxAssistantMessage("Follow-up verification assigned.");
      if (last?.toolName !== "read") return readSkill("../swarm/SKILL.md");
      if (!loaded.includes("name: swarm")) throw new Error("Wrong completion skill file");
      const data = JSON.parse((typeof user.content === "string" ? user.content : user.content.map(p => p.text ?? "").join("")).split("\\n").at(-1))[0];
      if (!data.report.includes("Task done.")) throw new Error("Missing execution report");
      return fauxAssistantMessage([fauxToolCall("canvas_delegate", { canvasId:data.task.canvasId,nodeId: data.task.nodeId, text: workerRules + "\\n\\nGraph verification", purpose: "Verify result",
        acceptance: "Return verification report", branch: true, completion: "notify" })], { stopReason: "toolUse" });
    }
    if (json.includes("Graph verification")) return fauxAssistantMessage("Verification complete.");
    if (json.includes("PIXIE-E2E-DELEGATE")) {
      if (state?.task) return fauxAssistantMessage("Delegated; tracking.");
      if (!last) {
        if (!location) throw new Error("Coding task has no poteto-mode entry location");
        if (!getCurrentSystemPrompt(context.messages).includes("Before handling any coding-related task")) throw new Error("Coding workflow policy is missing");
        if (!getCurrentSystemPrompt(context.messages).includes("<name>poteto-mode</name>")) throw new Error("poteto-mode is missing from automatic skill selection");
        return readSkill("SKILL.md");
      }
      if (loaded.includes("name: poteto-mode")) return readSkill("playbooks/feature.md");
      if (loaded.startsWith("### Feature")) return readSkill("worker.md");
      if (last?.toolName === "canvas_new_session")
        return fauxAssistantMessage([fauxToolCall("canvas_delegate", { canvasId: state.canvasId, nodeId: null, text: workerRules + "\\n\\nGraph work item", purpose: "Complete the item", acceptance: "Report done" })], { stopReason: "toolUse" });
      if (last?.toolName === "canvas_inspect")
        return fauxAssistantMessage([fauxToolCall("canvas_new_session", { sessionName: "Graph work item" })], { stopReason: "toolUse" });
      return fauxAssistantMessage([fauxToolCall("canvas_inspect", {})], { stopReason: "toolUse" });
    }
    if (json.includes("PIXIE-E2E-INSPECT"))
      return state?.session ? fauxAssistantMessage(state.session.path)
        : fauxAssistantMessage([fauxToolCall("canvas_inspect", {})], { stopReason: "toolUse" });
    if (json.includes("Graph work item")) return fauxAssistantMessage("Task done.");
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
  PIX_HOST_LINGER_MS: "90000",
};
const journal = join(agent, "pixie", "delegations.json");
const readJournal = () => {
  try {
    return JSON.parse(readFileSync(journal, "utf8")).tasks ?? [];
  } catch {
    return [];
  }
};
const cli = (entry, args) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [join(root, entry), "--cwd", cwd, ...args], {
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
const until = async (check, timeout = 60_000, what = "the Pixie delegation cycle") => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${what}`);
};

let observer;
try {
  // 1. A terminal turn explicitly requests work and independent acceptance.
  const dispatch = await cli("bin/pixie.mjs", [
    "/skill:poteto-mode PIXIE-E2E-DELEGATE please, then independently verify the result",
  ]);
  if (dispatch.code !== 0) {
    const log = join(home, ".pix", "run", "host.log");
    throw new Error(
      `pixie one-shot failed: ${dispatch.stderr}\n${existsSync(log) ? readFileSync(log, "utf8") : "No host log"}`,
    );
  }
  if (!/Delegated/.test(dispatch.stdout)) throw new Error(`no dispatch reply: ${JSON.stringify(dispatch)}`);
  const task = await until(() => {
    const found = readJournal().find((task) => task.purpose === "Complete the item");
    return found && ["running", "settled"].includes(found.state) ? found : undefined;
  });
  assert.equal(task.target.canvasId, JSON.parse(readFileSync(task.target.session, "utf8").split("\n")[0]).id);
  const initialEntry = JSON.parse(readFileSync(task.target.session, "utf8").split("\n")[1]);
  if (initialEntry.type !== "session_info" || initialEntry.name !== "Graph work item")
    throw new Error(`Dedicated session creation did not preserve its name: ${JSON.stringify(initialEntry)}`);
  // 2. The graph agent settles and the source conversation commissions verification.
  const settled = await until(() =>
    readJournal().find((entry) => entry.nodeId === task.nodeId && entry.notification === "delivered"),
  );
  if (settled.state !== "settled") throw new Error(`unexpected state: ${settled.state}`);

  const child = await until(() =>
    readJournal().find((entry) => entry.parentNodeId === task.nodeId && entry.notification === "delivered"),
  );
  assert.notEqual(child.branchId, task.branchId, "verification starts a new sub-agent branch");
  assert.ok(
    readFileSync(task.target.session, "utf8").includes("You are working for the operator."),
    "skill supplies worker rules in the brief",
  );
  const transcript = readFileSync(task.source.sessionFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const workflows = transcript.flatMap((entry) =>
    entry.message?.role === "toolResult" && entry.message.toolName === "read" ? [entry.message.content[0].text] : [],
  );
  assert.equal(workflows.length, 4);
  assert.ok(workflows[0].includes("name: poteto-mode"));
  assert.ok(workflows[1].startsWith("### Feature"));
  assert.ok(workflows[2].startsWith("You are working for the operator."));
  assert.ok(workflows[3].includes("name: swarm"));
  if (
    child.completion !== "notify" ||
    !transcript.some((e) => e.customType === "pixie.task-notice" && e.content.includes("Verification complete."))
  )
    throw new Error("The execution and verification results did not reach the originating Pixie chat");
  if (transcript.filter((e) => e.customType === "pixie.task-delivered").length !== 1)
    throw new Error("The notification-only child should not require a model turn");
  // 3. The delegation list is readable from the terminal.
  const tasks = await cli("bin/pixie.mjs", ["tasks"]);
  if (tasks.code !== 0 || !/Complete the item/.test(tasks.stdout))
    throw new Error(`pixie tasks failed: ${JSON.stringify(tasks)}`);
  for (const id of [task.nodeId, child.nodeId])
    if (!tasks.stdout.split("\n").some((row) => row.startsWith(id + "  ") && row.includes(task.target.canvasId)))
      throw new Error(`Task list lost its usable nodeId ${id}: ${tasks.stdout}`);

  // 4. The shared entry (`pix pixie ...`) reaches the same Pixie.
  const shared = await cli("bin/pix.mjs", ["pixie", "hello there"]);
  if (shared.code !== 0 || !/ok\./.test(shared.stdout)) throw new Error(`pix pixie failed: ${JSON.stringify(shared)}`);

  // 5. Saved conversations list from the terminal, and switching repoints Pixie.
  const sessions = await cli("bin/pixie.mjs", ["sessions"]);
  if (
    sessions.code !== 0 ||
    !/● .{8}  .*(PIXIE-E2E-DELEGATE please, then independently verify the result|hello there)/.test(sessions.stdout)
  )
    throw new Error(`pixie sessions failed: ${JSON.stringify(sessions)}`);
  const id = sessions.stdout.match(/● (.{8})/)?.[1];
  if (!id) throw new Error(`no live conversation listed: ${JSON.stringify(sessions.stdout)}`);
  const switched = await cli("bin/pixie.mjs", ["switch", id]);
  if (switched.code !== 0 || !/Switched to/.test(switched.stdout))
    throw new Error(`pixie switch failed: ${JSON.stringify(switched)}`);
  const refused = await cli("bin/pixie.mjs", ["switch", "no-such-conversation"]);
  if (refused.code === 0 || !/No such conversation/.test(refused.stderr))
    throw new Error(`pixie switch accepted an unknown id: ${JSON.stringify(refused)}`);

  // The next CLI process must retain the conversation's canvas even after a newer graph appears.
  const foreignSelection = join(dirname(task.target.session), "newer.jsonl");
  writeFileSync(
    foreignSelection,
    JSON.stringify({
      type: "session",
      version: 3,
      id: "newer",
      cwd,
      timestamp: new Date().toISOString(),
    }) + "\n",
  );
  const inspect = await cli("bin/pixie.mjs", ["PIXIE-E2E-INSPECT"]);
  if (inspect.code !== 0 || !inspect.stdout.includes(task.target.session))
    throw new Error(`reconnected CLI lost its selected session: ${JSON.stringify(inspect)}`);

  // A cold host must open the tracked target itself, without an inspect/open retry.
  const beforeRestart = await cli("bin/pix.mjs", ["host", "status"]);
  const stopped = await cli("bin/pix.mjs", ["host", "stop"]);
  if (stopped.code !== 0) throw new Error(`Host stop failed: ${stopped.stderr}`);
  const continued = await cli("bin/pixie.mjs", [`PIXIE-E2E-CONTINUE ${task.nodeId} ${task.target.canvasId}`]);
  if (continued.code !== 0 || !continued.stdout.includes("Continued; tracking."))
    throw new Error(`Cold nodeId continuation failed: ${JSON.stringify(continued)}`);
  const afterRestart = await cli("bin/pix.mjs", ["host", "status"]);
  if (JSON.parse(beforeRestart.stdout).pid === JSON.parse(afterRestart.stdout).pid)
    throw new Error("Continuation did not use a new host process");
  const continuation = await until(() =>
    readJournal().find(
      (entry) =>
        entry.nodeId !== child.nodeId && entry.parentNodeId === task.nodeId && entry.notification === "delivered",
    ),
  );
  if (continuation.target.session !== task.target.session) throw new Error("Continuation changed its target session");
  assert.equal(continuation.branchId, task.branchId, "cold continuation returns to the developer agent");

  // A second attached surface receives settled history without sending or
  // fetching a snapshot itself, including error and interrupted turns.
  observer = await HostClient.connect(JSON.parse(readFileSync(join(home, ".pix/run/host.json"), "utf8")), cwd);
  const observed = [];
  observer.onEvent((event) => {
    if (event.type === "pixie" && event.payload.type === "snapshot") observed.push(event.payload.payload);
  });
  const reply = (snapshot) => snapshot.entries.findLast((entry) => entry.message?.role === "assistant");
  for (const json of [false, true]) {
    const before = observed.length;
    const sent = await cli("bin/pix.mjs", ["pixie", "hello from another surface", ...(json ? ["--json"] : [])]);
    assert.equal(sent.code, 0, sent.stderr);
    const shared = await until(
      () => observed.slice(before).find((snapshot) => reply(snapshot)?.message.stopReason === "stop"),
      3000,
      "settled history broadcast to another client",
    );
    assert.equal(shared.session.id, task.source.sessionId);
    assert.equal(shared.runtime.isStreaming, false);
    assert.ok(shared.projection.messages.some((message) => message.role === "assistant" && message.text === "ok."));
    if (json) assert.equal(reply(shared).id, reply(JSON.parse(sent.stdout)).id);
  }

  // Both terminal output modes must fail the process when the SDK reports a failed turn.
  for (const [prompt, expected] of [
    ["PIXIE-E2E-ERROR", "Model connection timed out"],
    ["PIXIE-E2E-ABORT", "Model reply aborted"],
  ]) {
    for (const json of [false, true]) {
      const before = observed.length;
      const failed = await cli("bin/pix.mjs", ["pixie", prompt, ...(json ? ["--json"] : [])]);
      if (failed.code === 0) throw new Error(`Failed Pixie turn exited successfully: ${JSON.stringify(failed)}`);
      if (json) {
        const output = JSON.parse(failed.stdout);
        if (output.type !== "error" || output.message !== expected)
          throw new Error(`Invalid JSON error: ${failed.stdout}`);
      } else if (!failed.stderr.includes(expected)) throw new Error(`Missing model error: ${JSON.stringify(failed)}`);
      const shared = await until(
        () => observed.slice(before).find((snapshot) => reply(snapshot)?.message.errorMessage === expected),
        3000,
        "failed/interrupted history broadcast to another client",
      );
      assert.equal(shared.runtime.isStreaming, false);
      assert.equal(reply(shared).message.stopReason, prompt.endsWith("ABORT") ? "aborted" : "error");
    }
  }
  // A new successful turn is not failed by earlier errors in the restored history.
  const jsonReply = await cli("bin/pix.mjs", ["pixie", "hello after errors", "--json"]);
  if (jsonReply.code !== 0) throw new Error(`Successful JSON turn failed: ${jsonReply.stderr}`);
  const jsonSnapshot = JSON.parse(jsonReply.stdout);
  if (!jsonSnapshot.projection.messages.some((message) => message.role === "assistant" && message.text === "ok."))
    throw new Error(`Missing JSON Pixie result: ${jsonReply.stdout}`);

  console.log(
    "cli pixie e2e passed: pstack workflows, worker contract, independent verification branch, cold developer continuation, headless dispatch, source-chat follow-up, full Canvas node addresses, session switch, model failures, JSON results, cross-client settled history",
  );
} finally {
  await observer?.close();
  await cli("bin/pix.mjs", ["host", "stop"]).catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  rmSync(home, { recursive: true, force: true });
}
