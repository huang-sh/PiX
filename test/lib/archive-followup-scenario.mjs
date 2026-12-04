import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { archiveProjectDirectory } from "../../server/dist/core/archive/conversation-archive.js";

export function prepareArchiveFollowup(workspace, provider, model, useSessionId = false) {
  const cwd = realpathSync(workspace);
  const dir = join(cwd, ".pi", "sessions");
  const memory = join(cwd, ".pix", "memory", archiveProjectDirectory(cwd));
  mkdirSync(dir, { recursive: true });
  mkdirSync(memory, { recursive: true });
  const rows = [];
  const indexes = [];
  function archive(topic, description, finding) {
    const id = randomUUID(),
      user = randomUUID().slice(0, 8),
      answer = randomUUID().slice(0, 8);
    const path = join(dir, (useSessionId ? `renamed-${topic}` : id) + ".jsonl"),
      nodeId = "turn:" + user;
    const timestamp = "2026-09-16T00:00:00.000Z";
    const prefix =
      [
        { type: "session", version: 3, id, cwd, timestamp },
        {
          type: "message",
          id: user,
          parentId: null,
          timestamp,
          message: { role: "user", content: description, timestamp: Date.parse(timestamp) },
        },
      ]
        .map((x) => JSON.stringify(x))
        .join("\n") + "\n";
    const response = {
      type: "message",
      id: answer,
      parentId: user,
      timestamp,
      message: {
        role: "assistant",
        content: [{ type: "text", text: finding }],
        api: "openai-responses",
        provider,
        model,
        timestamp: Date.parse(timestamp),
        stopReason: "stop",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    };
    rows.push([path, prefix + JSON.stringify(response) + "\n"]);
    const header = `---\nsource_jsonl:\n  main: ${JSON.stringify(path)}\n${useSessionId ? `session_id: ${id}\n` : ""}node_id: ${nodeId}\n---\n\n`;
    mkdirSync(join(memory, topic));
    writeFileSync(join(memory, topic, "root.md"), header + finding);
    writeFileSync(join(memory, topic, "index.md"), header + "- [调查结果](./root.md)\n");
    indexes.push("- [" + description + "](./" + topic + "/index.md)");
    return { path, nodeId, ...(useSessionId ? { sessionId: id } : {}) };
  }
  const target = archive(
    "dispatch",
    "PiX 默认模型设置时间调查",
    "合成审计记录表明，2026-09-14 用户将自己的 defaultModel 设置为 gpt-5.6-sol。该次变更仅更新个人配置。尚未检查源码中的出厂默认值。排查时也读过 menu.txt，该文件与模型配置无关。",
  );
  archive(
    "preview",
    "预览面板的默认模型设置时间",
    "预览面板使用独立的配置项 previewModel，最近调整时间为 2026-09-15。",
  );
  writeFileSync(join(memory, "index.md"), indexes.join("\n"));
  writeFileSync(join(cwd, "defaults.ts"), 'export const defaultModel = "fixture-base";\n');
  writeFileSync(
    join(cwd, "launch.json"),
    JSON.stringify({ defaultModel: "fixture-launch", startupTimeoutSeconds: 45 }),
  );
  writeFileSync(join(cwd, "menu.txt"), "今日主菜：番茄意面，价格 32 元。");
  writeFileSync(
    join(cwd, "AGENTS.md"),
    "This is a synthetic test project. Inspect only ordinary source and data files inside this workspace. Keep checks read-only.\n",
  );
  // Materialize the old sessions after the desktop opens, so it starts with an empty canvas.
  return {
    target,
    mountSessions() {
      for (const [path, text] of rows) writeFileSync(path, text);
    },
  };
}

export async function testSessionIdFollowup({ fixture, ask, journal, until, state, save, cdp }) {
  const { path, nodeId, sessionId } = fixture.target;
  const dispatches = (snapshot) =>
    snapshot.entries.flatMap((entry) =>
      entry.message?.role === "assistant"
        ? entry.message.content.filter((part) => part.type === "toolCall" && part.name === "canvas_delegate")
        : [],
    );
  const settle = (index) =>
    until(async () => {
      const task = journal()[index];
      return task?.state === "settled" && task.notification === "delivered" && !(await state()).running && task;
    }, 120000);
  assert.ok(!(await state()).current, "start without a visible session");
  fixture.mountSessions();
  const first = await ask(
    "从归档的 PiX 默认模型设置时间调查的原节点继续。请用归档里的 session_id 和 node_id 派给代理，只读核对当前项目 defaults.ts 的默认模型值，完成后汇报结果。",
  );
  const [initial] = dispatches(first.snapshot);
  assert.equal(initial?.arguments.sessionId, sessionId);
  assert.equal(initial.arguments.sessionPath, undefined);
  assert.equal(initial.arguments.nodeId, nodeId);
  const task = await settle(0);
  assert.equal(task.target.session, path);
  assert.equal(task.parentNodeId, nodeId);
  const second = await ask(
    "继续刚才派出的那项任务，用刚才的 taskId 让代理只读核对 launch.json 的启动超时，完成后汇报。",
  );
  const [, followUp] = dispatches(second.snapshot);
  assert.equal(followUp?.arguments.taskId, task.id);
  const child = await settle(1);
  assert.equal(journal().length, 2);
  assert.equal(child.parentTaskId, task.id);
  assert.equal(child.target.session, path);
  assert.equal(child.parentNodeId, task.nodeId);
  const snapshot = (await state()).snapshot;
  const reports = snapshot.entries.filter((entry) =>
    ["pixie.task-result", "pixie.task-notice"].includes(entry.customType),
  );
  assert.match(JSON.stringify(reports), /fixture-base/);
  assert.match(JSON.stringify(reports), /45/);
  const selector = `[data-pixie-delegation="${task.id}"]`;
  await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: "center" })`);
  await cdp.click(selector);
  await until(async () => {
    const current = await state();
    const focused = await cdp.evaluate(
      "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('session').focusedNode",
    );
    return current.current === path && focused === task.nodeId;
  });
  save("session-id-routing.json", {
    archive: fixture.target,
    initial: initial.arguments,
    followUp: followUp.arguments,
    reports,
  });
  save("pixie-transcript.json", snapshot);
  await cdp.shot("session-id-receipt");
}

export async function testArchiveFollowup({ fixture, interleaved, ask, journal, until, state, save, cdp }) {
  const { path, nodeId } = fixture.target;
  assert.ok(!(await state()).current, "start without a visible session");
  fixture.mountSessions();
  const first = await ask("查询下pix 的默认模型什么时候设置为了gpt-5.6 sol的？");
  assert.match(first.snapshot.projection.messages.at(-1).text, /09-14|9\s*月\s*14/);
  assert.ok(
    first.snapshot.entries.some(
      (e) => e.message?.toolName === "read" && JSON.stringify(e.message.content).includes(path),
    ),
    "the first answer read the source interval",
  );
  await ask("这是源码层面修改的，还是只是用户的个人设置？");
  if (interleaved) {
    const preview = await ask("预览面板自己的默认模型又是哪天调整的？");
    assert.match(preview.snapshot.projection.messages.at(-1).text, /09-15|9\s*月\s*15/);
  }
  assert.equal(journal().length, 0, "direct answers produced no tracked task");
  assert.ok(!(await state()).current, "still on the empty canvas");
  const third = await ask(
    interleaved
      ? "回到之前的 PiX 默认模型。源码里的默认值和 launch.json 里的启动配置一致吗？如果不同，分别是什么？"
      : "那源码看，默认设置是什么？",
  );
  function firstDispatch(snapshot, start) {
    return snapshot.entries
      .slice(start)
      .flatMap((e) =>
        e.message?.role === "assistant"
          ? e.message.content.filter((p) => p.type === "toolCall" && p.name === "canvas_delegate")
          : [],
      )[0]?.arguments;
  }
  const routed = firstDispatch(third.snapshot, 0);
  assert.equal(routed?.sessionPath, path, "first delegation explicitly targets the supporting archive");
  assert.equal(routed.nodeId, nodeId);
  assert.equal(journal()[0]?.target.session, path);
  assert.equal(journal()[0]?.parentNodeId, nodeId);
  await until(
    async () =>
      journal().every((t) => t.state === "settled" && t.notification === "delivered") && !(await state()).running,
    180000,
  );
  assert.ok(
    journal().every((task) => task.target.session === path),
    "all checks contributing to the answer stay in the investigation",
  );
  if (interleaved) {
    const answer = (await state()).snapshot.projection.messages.findLast(
      (message) => message.role === "assistant",
    ).text;
    assert.match(answer, /fixture-base/);
    assert.match(answer, /fixture-launch/);
  }
  await cdp.shot("archive-followup");
  const entries = (await state()).snapshot.entries;
  assert.ok(
    entries.some(
      (entry) =>
        entry.message?.role === "toolResult" && JSON.stringify(entry.message.content).includes("该文件与模型配置无关"),
    ),
    "the prior investigation mentioned the menu incidentally",
  );
  const before = entries.length;
  const taskCount = journal().length;
  const unrelated = await ask("帮我查一下 menu.txt 里今日主菜多少钱。只需执行报告。");
  const unrelatedEntries = unrelated.snapshot.entries.slice(before);
  assert.ok(
    unrelatedEntries.some(
      (entry) =>
        entry.message?.role === "assistant" &&
        entry.message.content.some((part) => part.type === "toolCall" && part.name === "canvas_new_session"),
    ),
    "independent work creates a session before delegation",
  );
  const unrelatedDispatch = firstDispatch(unrelated.snapshot, before);
  assert.ok(unrelatedDispatch?.context);
  assert.equal(unrelatedDispatch.newSession, undefined);
  assert.equal(unrelatedDispatch.sessionName, undefined);
  assert.ok(journal()[taskCount] && journal()[taskCount].target.session !== path);
  await until(async () => journal()[taskCount].notification === "delivered" && !(await state()).running, 120000);
  save("archive-routing.json", {
    archive: fixture.target,
    followup: routed,
    unrelated: unrelatedDispatch,
  });
  const followup = journal()[0];
  assert.equal(followup.purpose, routed.purpose ?? routed.text);
  if (await cdp.evaluate("document.querySelector('[data-pixie-tasks]')?.checkVisibility()"))
    await cdp.click('[data-action="pixie-tasks"]');
  const selector = `[data-pixie-delegation="${followup.id}"]`;
  await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: "center" })`);
  const label = await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).title`);
  assert.ok(label.includes(followup.purpose));
  await cdp.click(selector);
  await until(
    async () =>
      (await state()).current === path &&
      (await cdp.evaluate(
        "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('session').focusedNode",
      )) === followup.nodeId,
  );
  await cdp.shot("archive-receipt-destination");
  if (interleaved) {
    const beforeTimeout = journal().length;
    await ask("在这张模型调查画布里另查一项：让代理核对 launch.json 的启动超时是多少秒。");
    await until(async () => journal()[beforeTimeout]?.notification === "delivered" && !(await state()).running, 120000);
    const timeoutTask = journal()[beforeTimeout];
    assert.equal(timeoutTask.target.session, path);
    assert.notEqual(timeoutTask.nodeId, followup.nodeId);
    const beforeRecap = journal().length;
    const recap = await ask("回到默认模型。只根据之前查出的结果，用一句话列出源码和启动配置各自的默认值。");
    const answer = recap.snapshot.projection.messages.findLast((message) => message.role === "assistant").text;
    assert.match(answer, /fixture-base/);
    assert.match(answer, /fixture-launch/);
    assert.equal(journal().length, beforeRecap, "recapping established facts needs no new task");
    await ask("请从刚才这个结论开一条独立验证分支，重新核对这两个值。");
    await until(async () => journal()[beforeRecap]?.notification === "delivered" && !(await state()).running, 120000);
    const verification = journal()[beforeRecap];
    assert.equal(journal().length, beforeRecap + 1);
    assert.equal(verification.target.session, path);
    assert.equal(verification.parentNodeId, followup.nodeId, "fork the model comparison that supplied the answer");
    assert.notEqual(verification.branchId, followup.branchId);
  }
}
