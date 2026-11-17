import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PixieTasks, taskCompletionPrompt, taskRetryPrompt, taskSummary, taskDetails, type PixieTask, type PixieTaskHost, type PixieTaskSource } from "../src/main/pixie-tasks.js";
import { PixieRuntime, pixieWorkspace } from "../src/main/pixie-runtime.js";
import { pixAgentDir, pixieSessionDirs, pixieReviewSessionDirs, pixieReviewWorkspace } from "../src/main/paths.js";
import { canvasCommand } from "../src/shared/canvas.js";
import type { SessionSnapshot } from "../src/shared/types.js";
import { projectSession } from "../src/shared/session.js";

const project = { name: "source", path: "/source" };
const target = { project, session: "/sessions/source.jsonl" };
const source: PixieTaskSource = { id: "user-request-1", text: "Fix login and preserve old clients", sessionId: "pixie-chat-1" };
const command = { action: "delegate" as const, context: "canvas-1", nodeId: "turn:user",
  text: "Fix login and run the compatibility tests", purpose: "Restore login while preserving old clients", acceptance: "Login and compatibility tests pass" };
function snapshot(requestId = "", status: "running" | "idle" = "running", runId = "run-1") {
  const entries = [
    { type: "message", id: "user", parentId: null, timestamp: "2026-11-05", message: { role: "user", content: command.text } },
    { type: "message", id: "answer", parentId: "user", timestamp: "2026-11-05", message: { role: "assistant", content: "Compatibility test failed; work is incomplete." } },
  ];
  return { session: { id: "session-1", path: target.session }, entries, projection: projectSession(entries, "answer"),
    runtime: { available: true }, graph: { id: target.session, revision: 1,
      runs: requestId ? [{ requestId, runId, branchId: "main", nodeId: "turn:user", status }] : [] } } as unknown as SessionSnapshot;
}
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pixie-tasks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "delegations.json");
  const journal = new PixieTasks(file);
  let current = snapshot();
  const calls: unknown[] = [];
  const host: PixieTaskHost = {
    available: value => value.session === target.session && value.project.path === project.path,
    snapshot: async () => current,
    control: async (_target, input) => {
      calls.push(input);
      if (input.action === "promptAt") {
        assert.equal(JSON.parse(readFileSync(file, "utf8")).tasks.at(-1).state, "submitting");
        current = snapshot(input.requestId);
      }
      return current;
    },
    read: async () => ({ text: "Compatibility test failed; work is incomplete." }),
  };
  journal.addHost(host);
  return { journal, file, host, calls, get current() { return current; }, set current(value: SessionSnapshot) { current = value; } };
}

/** Every saved review conversation file across its directory spellings. */
function reviewConversationFiles(): string[] {
  return pixieReviewSessionDirs().flatMap(directory => existsSync(directory)
    ? readdirSync(directory).filter(name => name.endsWith(".jsonl")).map(name => join(directory, name))
    : []);
}
/** How many times an event id is recorded across the review conversations.
 * Lines are parsed, not matched raw: the stored JSONL escapes the quotes. */
function recordedEventCount(id: string): number {
  let count = 0;
  for (const path of reviewConversationFiles())
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.includes("pixie.task-event")) continue;
      try {
        const entry = JSON.parse(line) as { type?: string; content?: unknown };
        if (entry.type === "custom_message" && String(entry.content ?? "").includes(`"eventId":"${id}"`)) count++;
      } catch { /* a torn trailing line */ }
    }
  return count;
}

test("root delegation requires an empty session and retries preserve admission identity", async t => {
  const f = setup(t);
  const root = { ...command, nodeId: null };
  await assert.rejects(f.journal.delegate(root, source, target), /already has a root/);
  assert.equal(f.journal.list().length, 0);
  assert.equal(f.calls.length, 0);
  f.current = { ...f.current, entries: [], projection: projectSession([], null) };
  const { task } = await f.journal.delegate(root, source, target);
  assert.equal(task.state, "running");
  assert.equal((f.calls[0] as { requireEmptySession: boolean }).requireEmptySession, true);
  assert.equal((await f.journal.delegate(root, source, target)).duplicate, true);
  await assert.rejects(f.journal.delegate({ ...root, text: "Another root" }, source, target), /already has a root/);
  assert.equal(f.calls.length, 1);
});

test("a pending root blocks delegation even before its node appears", async t => {
  const f = setup(t);
  f.current = { ...snapshot("pending"), entries: [], projection: projectSession([], null) };
  await assert.rejects(f.journal.delegate({ ...command, nodeId: null }, source, target), /running prompt/);
  assert.equal(f.journal.list().length, 0);
  assert.equal(f.calls.length, 0);
});

test("invalid parent nodes are rejected before recording an ambiguous admission", async t => {
  const f = setup(t);
  await assert.rejects(f.journal.delegate({ ...command, nodeId: "missing" }, source, target), /Unknown parent nodeId/);
  assert.equal(f.journal.list().length, 0);
  assert.equal(f.calls.length, 0);
});

test("delegation persists its purpose before admission, returns while running, and queues completion once", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  assert.equal(task.state, "running");
  assert.equal(f.journal.pending(), undefined);
  const restored = new PixieTasks(f.file).get(task.id);
  assert.equal(restored.source.text, source.text);
  assert.equal(restored.acceptance, command.acceptance);
  f.current = snapshot(task.requestId, "idle");
  f.journal.observe(project, f.current);
  const event = f.journal.pending()!;
  assert.equal(event.id, task.id);
  assert.equal((await f.journal.read(task.id)).task.purpose, command.purpose);
  assert.ok(!taskCompletionPrompt(event).includes(command.acceptance));
  assert.match(taskCompletionPrompt(event), /does not establish success/);
  f.journal.delivery(task.id, event.revision, "delivered");
  f.journal.observe(project, f.current);
  assert.equal(f.journal.pending(), undefined);
  assert.equal(new PixieTasks(f.file).pending(), undefined);
});

test("interrupted review resumes with stable identity and cannot duplicate child dispatch or queue mutations", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  f.journal.delivery(task.id, task.revision, "delivering");
  const restarted = new PixieTasks(f.file); restarted.addHost(f.host);
  assert.equal(restarted.pending()?.id, task.id);
  const eventSource = { ...source, id: `task:${task.id}:1` };
  const child = await restarted.delegate({ ...command, text: "Repair failed compatibility test" }, eventSource, target, task.id);
  const retried = new PixieTasks(f.file); retried.addHost(f.host);
  const duplicate = await retried.delegate({ ...command, text: "Repair failed compatibility test" }, eventSource, target, task.id);
  assert.equal(duplicate.task.id, child.task.id);
  assert.equal(duplicate.duplicate, true);
  const reordered = { acceptance: command.acceptance, purpose: command.purpose, text: "Repair failed compatibility test",
    nodeId: command.nodeId, action: "delegate" as const, context: "refreshed-canvas" };
  assert.equal((await retried.delegate(reordered, { ...eventSource, id: "replayed-review" }, target, task.id)).task.id, child.task.id);
  await retried.control({ action: "followUp", taskId: child.task.id, text: "Report evidence" }, eventSource);
  await retried.control({ action: "followUp", taskId: child.task.id, text: "Report evidence" }, eventSource);
  assert.equal(f.calls.length, 3); // original, child, one follow-up
});

test("a failing task review backs off independently without blocking other completions", async t => {
  const f = setup(t);
  const first = (await f.journal.delegate(command, source, target)).task;
  f.journal.observe(project, snapshot(first.requestId, "idle"));
  const second = (await f.journal.delegate(command, { ...source, id: "second-request" }, target)).task;
  f.journal.observe(project, snapshot(second.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const runtime = new PixieRuntime(() => {}, () => ({}));
  runtime["taskJournal"] = f.journal;
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
  });
  let now = Date.now(), fail = true;
  t.mock.method(Date, "now", () => now);
  const attempts: string[] = [];
  t.mock.method(runtime as any, "reviewInbox", async () => new Set<string>());
  t.mock.method(runtime as any, "runReview", async (_text: string, event: PixieTaskSource) => {
    attempts.push(event.id);
    if (event.id === `task:${first.id}:1` && fail) throw new Error("First task review failed");
    return snapshot();
  });
  await runtime["checkTasks"]();
  for (const guard of ["sending", "lifecycle", "followUpsPaused"] as const) {
    runtime[guard] = true;
    await runtime["checkTasks"]();
    assert.equal(attempts.length, 1, `${guard} must still prevent background reviews`);
    runtime[guard] = false;
  }
  await Promise.all([runtime["checkTasks"](), runtime["checkTasks"]()]);
  assert.equal(f.journal.get(first.id).notification, "pending");
  assert.equal(f.journal.get(second.id).notification, "delivered");
  assert.deepEqual(attempts, [`task:${first.id}:1`, `task:${second.id}:1`]);
  now += 59_999;
  await runtime["checkTasks"]();
  assert.equal(attempts.length, 2, "the failed task must respect its retry delay");
  now++;
  await runtime["checkTasks"]();
  assert.equal(attempts.length, 3, "the failed task becomes eligible again at its deadline");
  const third = (await f.journal.delegate(command, { ...source, id: "third-request" }, target)).task;
  f.journal.observe(project, snapshot(third.requestId, "idle"));
  await runtime["checkTasks"]();
  assert.equal(f.journal.get(third.id).notification, "delivered", "repeated failures cannot block new completions");
  fail = false;
  // The second consecutive failure doubled the retry delay to 120s.
  now += 120_000;
  await runtime["checkTasks"]();
  assert.equal(f.journal.get(first.id).notification, "delivered");
  assert.equal(f.journal.get(first.id).retryAt, undefined);
  assert.equal(new PixieTasks(f.file).pending(), undefined, "successful retries must not replay after restart");
  assert.equal(f.journal.pending(), undefined);
  assert.deepEqual(attempts, [`task:${first.id}:1`, `task:${second.id}:1`, `task:${first.id}:1`,
    `task:${third.id}:1`, `task:${first.id}:1`], "retries preserve the event identity for deduplication");
});

test("a repeatedly failing review backs off and reports each cause once", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const notices: string[] = [];
  const runtime = new PixieRuntime(event => {
    if (event.type === "pixie" && (event.payload as { type?: string }).type === "notice")
      notices.push(String((event.payload as { payload: { message?: string } }).payload.message));
  }, () => ({}));
  runtime["taskJournal"] = f.journal;
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
  });
  let now = Date.now(), message = "provider offline";
  t.mock.method(Date, "now", () => now);
  t.mock.method(runtime as any, "reviewInbox", async () => new Set<string>());
  t.mock.method(runtime as any, "runReview", async () => { throw new Error(message); });
  await runtime["checkTasks"]();
  assert.deepEqual(notices.map(text => text.includes("provider offline")), [true], "the first failure is reported");
  now += 60_000;
  await runtime["checkTasks"]();
  now += 60_000;
  await runtime["checkTasks"]();
  assert.equal(notices.length, 1, "repeats of the same failure stay silent and the delay doubled");
  now += 60_000;
  await runtime["checkTasks"]();
  assert.equal(notices.length, 1, "later repeats of the same failure stay silent");
  message = "quota exceeded";
  now += 240_000;
  await runtime["checkTasks"]();
  assert.equal(notices.length, 2, "a changed cause is a new error");
  assert.match(notices[1]!, /quota exceeded/);
  assert.equal(f.journal.get(task.id).retryAt, now + 60_000, "the new cause restarts from the base delay");
});

test("review failures persist their streak so a restart resumes the backoff", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const runtimes: PixieRuntime[] = [];
  const makeRuntime = () => {
    const runtime = new PixieRuntime(() => {}, () => ({}));
    runtime["taskJournal"] = f.journal;
    t.mock.method(runtime as any, "reviewInbox", async () => new Set<string>());
    t.mock.method(runtime as any, "runReview", async () => { throw new Error("provider offline"); });
    runtimes.push(runtime);
    return runtime;
  };
  t.after(async () => {
    for (const runtime of runtimes) await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await makeRuntime()["checkTasks"]();
  assert.equal(f.journal.get(task.id).attempts, 1);
  assert.equal(f.journal.get(task.id).retryAt, now + 60_000);
  now += 60_000;
  // A restart must not reset the streak to a one-minute retry.
  await makeRuntime()["checkTasks"]();
  assert.equal(f.journal.get(task.id).attempts, 2);
  assert.equal(f.journal.get(task.id).retryAt, now + 120_000);
  assert.equal(JSON.parse(readFileSync(f.file, "utf8")).version, 1, "the journal version is unchanged");
});

test("an authentication failure pauses reviews until a later model turn succeeds", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const notices: string[] = [];
  const runtime = new PixieRuntime(event => {
    if (event.type === "pixie" && (event.payload as { type?: string }).type === "notice")
      notices.push(String((event.payload as { payload: { message?: string } }).payload.message));
  }, () => ({}));
  runtime["taskJournal"] = f.journal;
  const attempts: string[] = [];
  t.mock.method(runtime as any, "reviewInbox", async () => new Set<string>());
  t.mock.method(runtime as any, "runReview", async (_text: string, event: PixieTaskSource) => {
    attempts.push(event.id);
    throw new Error("OAuth refresh failed for openai: OpenAI OAuth token request failed (400): invalid_grant");
  });
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await runtime["checkTasks"]();
  now += 60_000;
  await runtime["checkTasks"]();
  now += 60_000;
  await runtime["checkTasks"]();
  assert.equal(attempts.length, 1, "a paused review never re-enters the retry loop");
  assert.equal(notices.length, 1, "the pause is reported once");
  assert.match(f.journal.get(task.id).blockedReason!, /invalid_grant/);
  assert.equal(f.journal.pending(), undefined);
  // Any finished model turn — a chat reply or another task's review — resumes.
  f.journal.unblockAll();
  const resumed = f.journal.pending();
  assert.equal(resumed!.id, task.id);
  assert.ok(resumed!.retryAt! <= Date.now());
});

test("a recorded event resumes its review instead of being appended again", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const runtime = new PixieRuntime(() => {}, () => ({}));
  runtime["taskJournal"] = f.journal;
  const prompts: string[] = [];
  let inbox = new Set<string>();
  t.mock.method(runtime as any, "reviewInbox", async () => inbox);
  t.mock.method(runtime as any, "runReview", async (text: string) => { prompts.push(text); return snapshot(); });
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
  });
  await runtime["checkTasks"]();
  assert.ok(prompts[0]!.includes(`"eventId":"${task.id}:1"`), "the first attempt appends the full event");
  assert.equal(f.journal.get(task.id).notification, "delivered");
  // The crash window between recording the event and marking it delivered:
  // the durable inbox routes the retry to a resume, never a second append.
  f.journal.delivery(task.id, task.revision, "pending", Date.now() - 1);
  inbox = new Set([`${task.id}:${task.revision}`]);
  await runtime["checkTasks"]();
  assert.equal(prompts[1], taskRetryPrompt(f.journal.get(task.id)), "the retry resumes the recorded event");
  assert.ok(!prompts[1]!.includes(`"eventId":"`), "the retry cannot re-mark the inbox");
  assert.equal(f.journal.get(task.id).notification, "delivered");
});

test("a review in flight refuses chat turns", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const runtime = new PixieRuntime(() => {}, () => ({}));
  runtime["taskJournal"] = f.journal;
  let finish!: () => void;
  t.mock.method(runtime as any, "reviewInbox", async () => new Set<string>());
  t.mock.method(runtime as any, "runReview", () => new Promise<SessionSnapshot>(resolve => {
    finish = () => resolve(snapshot());
  }));
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
  });
  const review = runtime["checkTasks"]();
  for (let i = 0; i < 200 && !(runtime as any)["sending"]; i++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((runtime as any)["sending"], true, "the review is in flight");
  await assert.rejects(runtime.send({ text: "hello" }), /already answering/);
  finish();
  await review;
  assert.equal(f.journal.get(task.id).notification, "delivered");
});

test("a paused review only resumes when its own provider succeeds", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  // A permanently rejected review provider pauses under its own name.
  f.journal.block(task.id, task.revision, "403 unsupported_country_region_territory", "zai");
  assert.equal(f.journal.pending(), undefined);
  f.journal.unblockAll("openai");
  assert.equal(f.journal.pending(), undefined, "a working chat provider cannot resume it");
  f.journal.unblockAll("zai");
  assert.equal(f.journal.pending()?.id, task.id, "its own provider's success resumes it");
});

test("a chat turn unblocks only the reviews paused under its provider", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const previous = process.env.PIX_HOME; process.env.PIX_HOME = join(f.file, "..", "home");
  const runtime = new PixieRuntime(() => {}, () => ({}));
  runtime["taskJournal"] = f.journal;
  f.journal.block(task.id, task.revision, "403 unsupported_country_region_territory", "zai");
  let provider = "openai";
  const answered = () => ({ ...snapshot(), runtime: { available: true, model: { provider, id: "m" } } }) as unknown as SessionSnapshot;
  t.mock.method(runtime as any, "ensure", async () => answered());
  t.mock.method(runtime as any, "sendTurn", async () => answered());
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
  });
  await runtime.send({ text: "hello" });
  assert.match(f.journal.get(task.id).blockedReason!, /unsupported_country/,
    "a hello on another provider keeps the rejected review paused");
  provider = "zai";
  await runtime.send({ text: "hello again" });
  assert.equal(f.journal.get(task.id).blockedReason, undefined, "a finished turn on the failing provider resumes it");
  assert.equal(f.journal.pending()?.id, task.id);
});

test("legacy delegation events are edited out of a restored conversation's model context", { timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pixie-legacy-"));
  const previous = process.env.PIX_HOME; process.env.PIX_HOME = dir;
  mkdirSync(join(pixAgentDir()), { recursive: true });
  // A polluted conversation in the shapes of the real incident: user turns
  // interleaved with delegation events and their failed review replies.
  const sessionId = randomUUID(), name = `2026-11-16T03-24-42-898Z_${sessionId}.jsonl`;
  const lines: string[] = [JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-11-16T03:24:42.898Z", cwd: pixieWorkspace() })];
  let parent: string | null = null, at = Date.parse("2026-11-16T10:30:00.000Z");
  const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], api: "faux", provider: "faux", model: "pixie-test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: at });
  const push = (entry: Record<string, unknown>) => { lines.push(JSON.stringify(entry)); parent = entry.id as string; at += 1000; };
  const next = () => randomUUID().slice(0, 8);
  for (let i = 0; i < 2; i++) {
    push({ type: "message", id: next(), parentId: parent, timestamp: new Date(at).toISOString(),
      message: { role: "user", content: [{ type: "text", text: `Earlier question ${i}` }], timestamp: at } });
    push({ type: "message", id: next(), parentId: parent, timestamp: new Date(at).toISOString(), message: assistant(`Earlier answer ${i}`) });
  }
  for (let i = 0; i < 3; i++) {
    push({ type: "custom_message", id: next(), parentId: parent, timestamp: new Date(at).toISOString(),
      customType: "pixie.task-event", display: false,
      content: `A delegated PiX run needs your attention. This is an asynchronous task event, not a new user request.\n<delegation_event>\n${JSON.stringify({ eventId: `legacy-${i}:1`, task: { id: `legacy-${i}`, state: "settled", revision: 1 } })}\n</delegation_event>` });
    push({ type: "message", id: next(), parentId: parent, timestamp: new Date(at).toISOString(),
      message: { role: "assistant", content: [], api: "openai-responses", provider: "openai", model: "gpt-5.6-sol",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "error", errorMessage: "OAuth refresh failed for openai: invalid_grant", timestamp: at } });
  }
  for (const sessionDir of [...new Set(pixieSessionDirs())]) {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, name), lines.join("\n") + "\n");
  }
  const extension = join(dir, "faux.mjs");
  writeFileSync(extension, `
    import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "pixie-test", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      // The reply echoes how many delegation instructions the serialized model
      // context still carries, proving the exclusion on the real payload.
      faux.setResponses(Array.from({ length: 20 }, () => context => {
        const text = context.messages.map(message =>
          typeof message.content === "string" ? message.content
          : (message.content ?? []).map(part => part.text ?? "").join("")).join("\\n");
        const count = (text.match(/A delegated PiX run needs your attention/g) || []).length;
        return fauxAssistantMessage("legacy-instructions=" + count + "; hello!");
      }));
    };
  `);
  const workerEnv = { PI_CODING_AGENT_DIR: pixAgentDir(), PI_OFFLINE: "1" };
  const workerOptions = { extensions: [extension], noSkills: true, noPromptTemplates: true };
  const boot = (runtime: PixieRuntime) => {
    t.mock.method(runtime as any, "startAgent", async () => runtime["rpc"].start(pixieWorkspace(), workerEnv, workerOptions));
    return runtime;
  };
  const runtimes: PixieRuntime[] = [];
  const makeRuntime = () => {
    const runtime = boot(new PixieRuntime(() => {}, () => ({ defaultModel: "faux/pixie-test", restoreLastConversation: true })));
    runtimes.push(runtime);
    return runtime;
  };
  t.after(async () => {
    for (const runtime of runtimes) await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  // First restore: the legacy events are edited out of the model context; the
  // session file keeps every entry, and a one-time notice explains the move.
  const booted = await makeRuntime().ensure();
  const events = booted.entries.filter(entry => entry.type === "custom_message" && entry.customType === "pixie.task-event");
  assert.equal(events.length, 3, "the history itself is untouched");
  const edits = booted.entries.filter(entry => entry.type === "context_edit");
  assert.equal(edits.length, 3, "each legacy event is edited out exactly once");
  assert.deepEqual(new Set(edits.map(entry => String(entry.targetId))), new Set(events.map(entry => entry.id)));
  assert.ok(booted.entries.some(entry => entry.type === "custom_message" && entry.customType === "pixie.task-quarantine" && entry.display === true),
    "a one-time notice explains the migration");
  // The serialized model context no longer carries the background instructions.
  const messages = await runtimes[0]!["rpc"].request({ type: "get_messages" }) as { messages: unknown[] };
  const serialized = JSON.stringify(messages.messages);
  assert.ok(!serialized.includes("A delegated PiX run needs your attention"), "no event instruction reaches the model");
  assert.ok(!serialized.includes("<delegation_event>"), "no delegation payload reaches the model");
  assert.ok(serialized.includes("Earlier question 1"), "the user's own history stays in context");
  // A hello on the polluted conversation stays a plain hello: the faux reply
  // echoes the instruction count of the request it actually answered.
  const hello = await runtimes[0]!.send({ text: "hello" });
  assert.match(hello.projection.messages.filter(message => message.role === "assistant").at(-1)!.text, /legacy-instructions=0; hello!/);
  // A restart edits nothing new and never repeats the notice.
  const restarted = makeRuntime();
  const rebooted = await restarted.ensure();
  assert.equal(rebooted.entries.filter(entry => entry.type === "context_edit").length, 3, "a restart edits nothing new");
  assert.equal(rebooted.entries.filter(entry => entry.type === "custom_message" && entry.customType === "pixie.task-quarantine").length, 1, "the notice stays one-time");
  // Switching away and back is equally inert.
  await restarted.newSession();
  const back = await restarted.switchSession(join(pixieSessionDirs()[1]!, name));
  assert.equal(back.entries.filter(entry => entry.type === "context_edit").length, 3);
  assert.equal(back.entries.filter(entry => entry.type === "custom_message" && entry.customType === "pixie.task-quarantine").length, 1);
});

test("task updates version pending context and cancellation suppresses stale follow-up", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const revised = f.journal.update({ action: "updateTask", taskId: task.id, purpose: "Investigate only; do not change files" });
  f.journal.delivery(task.id, task.revision, "delivered");
  assert.equal(f.journal.pending()?.revision, revised.revision);
  f.journal.update({ action: "updateTask", taskId: task.id, taskState: "cancelled" });
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  assert.equal(f.journal.pending(), undefined);
  await assert.rejects(f.journal.control({ action: "followUp", taskId: task.id, text: "obsolete" }, source), /cancelled/);
});

test("a failed steer or follow-up frees its receipt so an identical retry executes", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const original = f.host.control;
  let failNext = true;
  f.host.control = async (destination, input) => {
    if (input.action !== "promptAt" && failNext) { failNext = false; throw new Error("connection lost"); }
    return original(destination, input);
  };
  await assert.rejects(
    f.journal.control({ action: "followUp", taskId: task.id, text: "Queue the repair" }, source),
    /connection lost/);
  const retry = await f.journal.control({ action: "followUp", taskId: task.id, text: "Queue the repair" }, source);
  assert.equal(retry.duplicate, undefined, "the identical retry must reach the host again");
  assert.equal(f.calls.filter(call => (call as { action: string }).action === "followUp").length, 1,
    "only the retry reached the host; without the fix the duplicate reply would have swallowed it");
});

test("an unreadable journal is quarantined and loads empty instead of failing its host", async t => {
  const f = setup(t);
  await f.journal.delegate(command, source, target);
  const corrupt = "{ truncated garbage";
  writeFileSync(f.file, corrupt);
  const reloaded = new PixieTasks(f.file);
  assert.equal(reloaded.list().length, 0);
  assert.ok(reloaded.loadError);
  assert.ok(existsSync(`${f.file}.corrupt`), "the unreadable file is kept beside its replacement");
  assert.equal(readFileSync(`${f.file}.corrupt`, "utf8"), corrupt, "the unreadable bytes are kept for inspection");
  assert.equal(new PixieTasks(f.file).loadError, undefined, "the replacement journal loads cleanly");
});

test("a quarantined journal is reported once and never blocks follow-ups", async t => {
  const f = setup(t);
  writeFileSync(f.file, "{ truncated garbage");
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = join(f.file, "..", "home");
  const notices: Array<{ level?: string; message?: string }> = [];
  const runtime = new PixieRuntime(event => {
    if (event.type === "pixie" && (event.payload as { type?: string }).type === "notice")
      notices.push((event.payload as { payload: { level?: string; message?: string } }).payload);
  }, () => ({}));
  runtime["taskJournal"] = new PixieTasks(f.file);
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
  });
  await runtime["checkTasks"]();
  await runtime["checkTasks"]();
  assert.equal(notices.length, 1, "the quarantine notice is emitted exactly once");
  assert.equal(notices[0]!.level, "error");
  assert.match(String(notices[0]!.message), /delegations\.json\.corrupt/);
});

test("review backoff survives restart and cannot delay an updated or cancelled task", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  f.journal.delivery(task.id, task.revision, "pending", now + 60_000);
  const restarted = new PixieTasks(f.file);
  assert.equal(restarted.pending(), undefined);
  now += 60_000;
  assert.equal(restarted.pending()?.id, task.id);
  restarted.delivery(task.id, task.revision, "delivering");
  assert.equal(new PixieTasks(f.file).pending()?.id, task.id, "an interrupted retry remains recoverable");
  restarted.delivery(task.id, task.revision, "pending", now + 60_000);
  const revised = restarted.update({ action: "updateTask", taskId: task.id, purpose: "Review the corrected requirements" });
  restarted.delivery(task.id, task.revision, "pending", now + 60_000);
  assert.equal(restarted.pending()?.revision, revised.revision, "an old review cannot defer a new revision");
  assert.equal(restarted.get(task.id).retryAt, undefined);
  restarted.delivery(task.id, revised.revision, "pending", now + 60_000);
  restarted.update({ action: "updateTask", taskId: task.id, taskState: "cancelled" });
  restarted.delivery(task.id, revised.revision, "pending", now + 60_000);
  now += 60_000;
  assert.equal(new PixieTasks(f.file).pending(), undefined, "a cancelled task never resumes after its retry deadline");
});

test("cancelling a parent cancels pending child follow-ups and preserves updated ancestor context", async t => {
  const f = setup(t);
  const parent = (await f.journal.delegate(command, source, target)).task;
  const child = (await f.journal.delegate({ ...command, text: "Check a separate concern" },
    { ...source, id: "child-source" }, target, parent.id)).task;
  f.journal.observe(project, snapshot(child.requestId, "idle"));
  f.journal.delivery(child.id, child.revision, "pending", Date.now() + 60_000);
  f.journal.update({ action: "updateTask", taskId: parent.id, purpose: "Requirements changed" });
  assert.equal((await f.journal.read(child.id)).ancestors[0]!.purpose, "Requirements changed");
  f.journal.update({ action: "updateTask", taskId: parent.id, taskState: "cancelled" });
  f.journal.observe(project, snapshot(child.requestId, "idle"));
  assert.equal(f.journal.get(child.id).state, "cancelled");
  assert.equal(f.journal.get(child.id).retryAt, undefined);
  assert.equal(f.journal.pending(), undefined);
  await f.journal.control({ action: "stop", taskId: child.id }, source);
  assert.equal((f.calls.at(-1) as { action: string }).action, "branchAbort");
  await assert.rejects(f.journal.delegate(command, source, target, child.id), /cancelled/);
});

test("cancelling a delegation frees its admission key for a fresh identical dispatch", async t => {
  const f = setup(t);
  const first = (await f.journal.delegate(command, source, target)).task;
  f.journal.update({ action: "updateTask", taskId: first.id, taskState: "cancelled" });
  const second = await f.journal.delegate(command, source, target);
  assert.equal(second.duplicate, undefined, "dead intent must not swallow the same command");
  assert.notEqual(second.task.id, first.id);
  assert.equal(f.journal.get(first.id).state, "cancelled");
  const third = await f.journal.delegate(command, source, target);
  assert.equal(third.duplicate, true, "live work with the same key still dedups");
  assert.equal(third.task.id, second.task.id);
});

test("a dangling parent reference ends the ancestor walk instead of stalling notifications", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  const saved = JSON.parse(readFileSync(f.file, "utf8"));
  saved.tasks.at(-1).parentTaskId = "no-such-task";
  writeFileSync(f.file, JSON.stringify(saved));
  const reloaded = new PixieTasks(f.file);
  reloaded.addHost(f.host);
  assert.equal(reloaded.pending()?.id, task.id, "the completion is still delivered");
  assert.deepEqual(reloaded.ancestors(task.id), []);
});

test("load prunes terminal delegations past retention and caps receipts", async t => {
  const f = setup(t);
  const parent = (await f.journal.delegate(command, { ...source, id: "parent" }, target)).task;
  const child = (await f.journal.delegate({ ...command, text: "Child work" }, { ...source, id: "child" }, target, parent.id)).task;
  const runner = (await f.journal.delegate({ ...command, text: "Still running" }, { ...source, id: "runner" }, target)).task;
  const dropped = (await f.journal.delegate({ ...command, text: "Dropped work" }, { ...source, id: "dropped" }, target)).task;
  const waiting = (await f.journal.delegate({ ...command, text: "Awaiting review" }, { ...source, id: "waiting" }, target)).task;
  // Distinct run ids keep each observation scoped to its own task; the shared
  // harness default would settle every live run in one shot.
  for (const task of [child, parent]) f.journal.observe(project, snapshot(task.requestId, "idle", `run-${task.id}`));
  f.journal.delivery(child.id, child.revision, "delivered");
  f.journal.delivery(parent.id, parent.revision, "delivered");
  // A delivery can race a run restart; running work must never be pruned.
  f.journal.observe(project, snapshot(runner.requestId, "running", `run-${runner.id}`));
  f.journal.delivery(runner.id, runner.revision, "delivered");
  f.journal.update({ action: "updateTask", taskId: dropped.id, taskState: "cancelled" });
  f.journal.observe(project, snapshot(waiting.requestId, "idle", `run-${waiting.id}`));

  const saved = JSON.parse(readFileSync(f.file, "utf8"));
  saved.tasks = saved.tasks.map((task: PixieTask) => ({ ...task, updatedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString() }));
  saved.receipts = Array.from({ length: 505 }, (_, index) => [`receipt-${index}`, "done"]);
  writeFileSync(f.file, JSON.stringify(saved));

  const reloaded = new PixieTasks(f.file);
  assert.deepEqual(reloaded.list().map(task => task.source.id).sort(), ["runner", "waiting"],
    "running and undelivered work survives; terminal trees and cancellations go");
  assert.equal(JSON.parse(readFileSync(f.file, "utf8")).receipts.length, 500, "receipts are capped");
  assert.equal(new PixieTasks(f.file).loadError, undefined, "the pruned journal reloads cleanly");
});

test("journals saved before this fix load unchanged and gain the streak on failure", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.journal.observe(project, snapshot(task.requestId, "idle"));
  // A pre-upgrade journal carries none of the fields this fix introduced.
  const saved = JSON.parse(readFileSync(f.file, "utf8"));
  for (const record of saved.tasks) {
    delete record.attempts;
    delete record.lastFailure;
    delete record.blockedReason;
  }
  writeFileSync(f.file, JSON.stringify(saved));
  const legacy = new PixieTasks(f.file);
  assert.equal(legacy.pending()!.id, task.id);
  assert.equal(legacy.failure(task.id, task.revision, "provider offline"), 1);
  const reloaded = JSON.parse(readFileSync(f.file, "utf8"));
  assert.equal(reloaded.version, 1, "the journal version is unchanged");
  assert.equal(reloaded.tasks[0].attempts, 1, "the streak persists in the same version");
});

test("run replacement and lost admission are uncertain, never replayed as new work", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  f.current = snapshot("someone-elses-request", "running", "new-run");
  await assert.rejects(f.journal.control({ action: "stop", taskId: task.id }, source), /ended/);
  await f.journal.reconcile();
  assert.equal(f.journal.get(task.id).state, "uncertain");
  const restored = new PixieTasks(f.file); restored.addHost(f.host);
  await restored.reconcile();
  assert.equal(f.calls.length, 1);
  const failedHost = { ...f.host, control: async () => { throw new Error("connection lost after admission"); } };
  const other = new PixieTasks(join(f.file, "..", "other.json")); other.addHost(failedHost);
  const failed = await other.delegate(command, source, target);
  assert.equal(failed.task.state, "uncertain");
  assert.equal((await other.delegate(command, source, target)).duplicate, true);
});

test("a journal write failure prevents execution and further admissions", async t => {
  const f = setup(t);
  const blocked = join(f.file, "..", "not-a-directory");
  const journal = new PixieTasks(join(blocked, "tasks.json"));
  journal.addHost(f.host);
  writeFileSync(blocked, "blocked");
  await assert.rejects(journal.delegate(command, source, target), /persistence failed/);
  await assert.rejects(journal.delegate(command, source, target), /persistence failed/);
  assert.equal(f.calls.length, 0);
});

test("task schema works without a visible canvas and rejects ambiguous task targets", () => {
  assert.deepEqual(canvasCommand({ action: "tasks" }), { action: "tasks" });
  assert.equal(canvasCommand({ action: "read", taskId: "a" }).taskId, "a");
  assert.throws(() => canvasCommand({ action: "delete", taskId: "a" }), /does not support/);
  assert.throws(() => canvasCommand({ action: "updateTask" }), /taskId/);
  assert.throws(() => canvasCommand({ action: "delegate", context: "a", purpose: " " }), /empty/);
});

test("reviews run in an isolated conversation and publish back into the chat", { timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pixie-async-"));
  const previous = process.env.PIX_HOME; process.env.PIX_HOME = dir;
  let current = snapshot();
  let automatic: SessionSnapshot | undefined;
  const runtime = new PixieRuntime(event => {
    if (event.type !== "pixie") return;
    const value = event.payload as { type: string; payload: unknown };
    if (value.type === "snapshot") automatic = value.payload as SessionSnapshot;
  }, () => ({ defaultModel: "faux/pixie-test", restoreLastConversation: false }));
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  runtime.registerTaskHost({
    available: () => true, snapshot: async () => current,
    control: async (_target, input) => { assert.equal(input.action, "promptAt"); current = snapshot((input as { requestId: string }).requestId); return current; },
    read: async () => ({ text: "Compatibility test failed; work is incomplete." }),
  });
  const extension = join(dir, "faux.mjs");
  writeFileSync(extension, `
    import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "pixie-test", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      // The review worker is a separate process with its own faux queue, so
      // replies branch on the turn they answer instead of a shared order.
      const chat = [
        fauxAssistantMessage([fauxToolCall("canvas_inspect", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("canvas_delegate", ${JSON.stringify((({ action, ...args }) => args)(command))})], { stopReason: "toolUse" }),
        fauxAssistantMessage("Submitted; I can help with other questions."),
        fauxAssistantMessage("Here is the unrelated answer.")
      ];
      let ci = 0, eventTurns = 0;
      const dispatch = context => {
        const last = context.messages.findLast(message => message.role === "user" || message.role === "custom");
        const text = typeof last.content === "string" ? last.content : last.content.map(part => part.text ?? "").join("");
        // The review worker restarts between batches, so replies key on the
        // prompt they answer — not on an order that resets with the process.
        if (text.startsWith("A delegated PiX run needs your attention")) {
          if (eventTurns++ === 0) {
            const data = JSON.parse(text.split("<delegation_event>\\n")[1].split("\\n</delegation_event>")[0]);
            return fauxAssistantMessage([fauxToolCall("canvas_read", { taskId: data.task.id })], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("The login task returned a failed compatibility check; it is incomplete.");
        }
        if (text.startsWith("A completion review for delegation task"))
          return fauxAssistantMessage("Resumed review: the compatibility check still fails; the work remains incomplete.");
        return chat[Math.min(ci++, chat.length - 1)];
      };
      faux.setResponses(Array.from({ length: 50 }, () => dispatch));
    }
  `);
  const workerEnv = { PI_CODING_AGENT_DIR: pixAgentDir(), PI_OFFLINE: "1" };
  const workerOptions = { extensions: [extension], noSkills: true, noPromptTemplates: true };
  t.mock.method(runtime as any, "startAgent", async () => runtime["rpc"].start(pixieWorkspace(), workerEnv, workerOptions));
  t.mock.method(runtime as any, "startReviewAgent", async () => runtime["reviewRpc"].start(pixieReviewWorkspace(), workerEnv, workerOptions));
  await runtime.send({ text: source.text }, async () => ({ context: "canvas-1", project, session: { path: target.session } }));
  const task = runtime.tasks.list()[0]!;
  assert.equal(task.state, "running");
  assert.equal(runtime.busy, false);
  const question = await runtime.send({ text: "An unrelated coordination question" });
  assert.equal(runtime.busy, false);
  assert.ok(!question.entries.some(entry => entry.type === "custom_message" && entry.customType === "pixie.task-event"),
    "the chat conversation never receives task events");
  // Completion while another turn owns Pixie remains queued without entering it.
  runtime["sending"] = true;
  current = snapshot(task.requestId, "idle");
  await runtime["checkTasks"]();
  assert.equal(runtime.tasks.pending()?.id, task.id);
  assert.equal(automatic, undefined);
  runtime["sending"] = false;
  await runtime["checkTasks"]();
  assert.equal(runtime.tasks.get(task.id).notification, "delivered");
  // The event and its review live in the isolated review conversation...
  assert.equal(recordedEventCount(`${task.id}:1`), 1, "exactly one recorded event");
  // ...while the chat only receives the published conclusion — no raw event,
  // no <delegation_event> instructions, nothing a later turn could inherit.
  const published = automatic!.entries.filter(entry => entry.type === "custom_message" && entry.customType === "pixie.task-review");
  assert.equal(published.length, 1);
  assert.equal(published[0]!.display, true);
  assert.match(String(published[0]!.content), /failed compatibility check/);
  assert.ok(!automatic!.entries.some(entry => entry.type === "custom_message" && entry.customType === "pixie.task-event"));
  assert.ok(!automatic!.projection.messages.some(message => message.text.includes("<delegation_event>")));
  // Crash window: delivered was never marked after publishing. The retry must
  // resume the recorded event instead of appending it again, and publishing
  // replays idempotently into the chat.
  runtime.tasks.delivery(task.id, task.revision, "pending", Date.now() - 1);
  await runtime["checkTasks"]();
  assert.equal(runtime.tasks.get(task.id).notification, "delivered");
  assert.equal(recordedEventCount(`${task.id}:1`), 1, "the retry resumed the recorded event");
  assert.equal((await runtime["snapshot"]()).entries.filter(entry => entry.type === "custom_message"
    && entry.customType === "pixie.task-review").length, 1, "publishing replays idempotently");
});

test("concurrent delegation and controls admit each mutation only once", async t => {
  const f = setup(t);
  const results = await Promise.all([
    f.journal.delegate(command, source, target),
    f.journal.delegate(command, source, target),
  ]);
  assert.equal(results[0].task.id, results[1].task.id);
  assert.equal(f.calls.length, 1);
  const control = { action: "followUp" as const, taskId: results[0].task.id, text: "Check compatibility" };
  await Promise.all([f.journal.control(control, source), f.journal.control(control, source)]);
  assert.equal(f.calls.length, 2);
});

test("cancellation during host lookup prevents new child execution", async t => {
  const f = setup(t);
  const parent = (await f.journal.delegate(command, source, target)).task;
  f.host.snapshot = async () => {
    f.journal.update({ action: "updateTask", taskId: parent.id, taskState: "cancelled" });
    return f.current;
  };
  await assert.rejects(f.journal.delegate(command, source, target, parent.id), /cancelled/);
  await assert.rejects(f.journal.control({ action: "followUp", taskId: parent.id, text: "Continue" }, source), /cancelled/);
  assert.equal(f.calls.length, 1);
});

test("an admission error cannot revive a cancelled task", async t => {
  const f = setup(t);
  f.host.control = async () => {
    f.journal.update({ action: "updateTask", taskId: f.journal.list()[0]!.id, taskState: "cancelled" });
    throw new Error("connection lost");
  };
  const { task } = await f.journal.delegate(command, source, target);
  assert.equal(task.state, "cancelled");
  assert.equal(f.journal.pending(), undefined);
});

test("cancellation while a control reads its host prevents queue mutation", async t => {
  const f = setup(t);
  const task = (await f.journal.delegate(command, source, target)).task;
  f.host.snapshot = async () => {
    f.journal.update({ action: "updateTask", taskId: task.id, taskState: "cancelled" });
    return f.current;
  };
  await assert.rejects(f.journal.control({ action: "steer", taskId: task.id, text: "Continue" }, source), /cancelled/);
  assert.equal(f.calls.length, 1);
});

test("ensure waits for boot even after the subprocess starts running", async t => {
  const runtime = new PixieRuntime(() => {}, () => ({}));
  t.mock.method(runtime as any, "startMonitoring", () => {});
  let finish!: (value: SessionSnapshot) => void;
  const ready = snapshot();
  t.mock.method(runtime as any, "boot", () => new Promise<SessionSnapshot>(resolve => { finish = resolve; }));
  t.mock.method(runtime as any, "snapshot", async () => { throw new Error("Boot has not restored its session yet"); });
  const first = runtime.ensure();
  Object.defineProperty(runtime["rpc"], "running", { value: true });
  const second = runtime.ensure();
  finish(ready);
  assert.deepEqual(await Promise.all([first, second]), [ready, ready]);
});

test("an unresolved model after session replacement is resolved to the default before dispatch", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pixie-model-guard-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = dir;
  const runtime = new PixieRuntime(() => {}, () => ({ defaultModel: "faux/lifecycle-test" }));
  let finish: (value: SessionSnapshot) => void;
  t.mock.method(runtime as any, "boot", () => new Promise<SessionSnapshot>(resolve => { finish = resolve; }));
  t.mock.method(runtime as any, "snapshot", async () => snapshot());
  const booted = runtime.ensure();
  Object.defineProperty(runtime["rpc"], "running", { value: true });
  finish!(snapshot());
  await booted;
  const calls: Array<Record<string, unknown>> = [];
  let model: { provider: string; id: string } | undefined;
  t.mock.method(runtime["rpc"], "request", async (command: Record<string, unknown>) => {
    calls.push(command);
    if (command.type === "get_state") return { sessionId: "pixie-1", sessionFile: "/pixie/s.jsonl", model, thinkingLevel: "off" };
    if (command.type === "set_model") model = { provider: String(command.provider), id: String(command.modelId) };
    return {};
  });
  const send = async (input: { text: string; provider?: string; modelId?: string }) => {
    calls.length = 0;
    const turn = runtime.send(input);
    for (let i = 0; i < 200 && (runtime["idleWaiters"] as Set<unknown>).size === 0; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    runtime["onWireEvent"]({ type: "agent_settled" });
    await turn;
  };

  // A replacement that has not resolved its model yet: the configured default
  // is applied before the prompt, or the turn would run on pi's placeholder.
  model = undefined;
  await send({ text: "after a switch" });
  let setModel = calls.findIndex(call => call.type === "set_model");
  let prompt = calls.findIndex(call => call.type === "prompt");
  assert.ok(setModel >= 0 && prompt > setModel, "the default model is set before dispatching");
  assert.deepEqual({ provider: calls[setModel]!.provider, modelId: calls[setModel]!.modelId },
    { provider: "faux", modelId: "lifecycle-test" });

  // A session whose model restored: nothing is overridden.
  model = { provider: "faux", id: "lifecycle-test" };
  await send({ text: "restored session" });
  assert.ok(!calls.some(call => call.type === "set_model"), "a resolved model is left alone");

  // An explicit caller model wins without the default hop.
  model = undefined;
  await send({ text: "explicit model", provider: "other", modelId: "model" });
  setModel = calls.findIndex(call => call.type === "set_model");
  prompt = calls.findIndex(call => call.type === "prompt");
  assert.deepEqual(calls.filter(call => call.type === "set_model"),
    [{ type: "set_model", provider: "other", modelId: "model" }], "exactly the caller's model is set");
  assert.ok(prompt > setModel);

  await runtime.close();
  if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
  rmSync(dir, { recursive: true, force: true });
});

test("task follow-ups use only the live extension after new, switch, reload and restore", { timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pixie-followup-lifecycle-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = dir;
  const extension = join(dir, "faux.mjs");
  writeFileSync(extension, `
    import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "lifecycle-test", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      faux.setResponses(Array.from({ length: 50 }, () => fauxAssistantMessage("Reviewed the delegated result.")));
    }
  `);
  let current = snapshot();
  let automatic: SessionSnapshot | undefined;
  const notices: unknown[] = [];
  const runtimes: PixieRuntime[] = [];
  const createRuntime = () => {
    const runtime = new PixieRuntime(event => {
      if (event.type !== "pixie") return;
      const payload = event.payload as { type: string; payload: SessionSnapshot };
      if (payload.type === "snapshot") automatic = payload.payload;
      if (payload.type === "notice") notices.push(payload.payload);
    }, () => ({ defaultModel: "faux/lifecycle-test", restoreLastConversation: true }));
    runtimes.push(runtime);
    t.mock.method(runtime as any, "startMonitoring", () => {});
    const workerEnv = { PI_CODING_AGENT_DIR: pixAgentDir(), PI_OFFLINE: "1" };
    const workerOptions = { extensions: [extension], noSkills: true, noPromptTemplates: true };
    t.mock.method(runtime as any, "startAgent", async () => runtime["rpc"].start(pixieWorkspace(), workerEnv, workerOptions));
    t.mock.method(runtime as any, "startReviewAgent", async () => runtime["reviewRpc"].start(pixieReviewWorkspace(), workerEnv, workerOptions));
    runtime.registerTaskHost({
      available: () => true, snapshot: async () => current,
      control: async (_target, input) => {
        current = snapshot((input as { requestId: string }).requestId);
        return current;
      },
      read: async () => ({ text: "Verified result" }),
    });
    return runtime;
  };
  t.after(async () => {
    for (const runtime of runtimes) await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  let runtime = createRuntime();
  const original = await runtime.send({ text: "Save a conversation to restore" });
  const followUp = async (label: string) => {
    automatic = undefined;
    const { task } = await runtime.tasks.delegate(command, { ...source, id: label }, target);
    current = snapshot(task.requestId, "idle");
    await runtime["checkTasks"]();
    assert.deepEqual(notices, [], `${label}: no stale extension errors`);
    assert.equal(runtime.tasks.get(task.id).notification, "delivered", label);
    assert.equal(runtime.busy, false);
    assert.ok(automatic, label);
    assert.equal(recordedEventCount(`${task.id}:1`), 1, `${label}: one event, not one per old listener`);
    assert.ok((automatic as SessionSnapshot).entries.some(entry => entry.type === "custom_message"
      && entry.customType === "pixie.task-review" && String(entry.content).includes(`${task.id}:1`)),
      `${label}: the review is published into the chat`);
    assert.ok(!(automatic as SessionSnapshot).entries.some(entry => entry.type === "custom_message"
      && entry.customType === "pixie.task-event"), `${label}: the chat never receives the raw event`);
  };
  await runtime.newSession();
  await followUp("new-session");
  await runtime["rpc"].request({ type: "switch_session", sessionPath: original.session.path });
  await followUp("switch-session");
  await runtime.reload();
  await followUp("reload");
  await runtime.close();
  runtime = createRuntime();
  await runtime.ensure();
  await followUp("restore");
});

test("a failed review never leaks into the chat and a hello stays a hello", { timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pixie-async-"));
  const previous = process.env.PIX_HOME; process.env.PIX_HOME = dir;
  mkdirSync(join(pixAgentDir()), { recursive: true });
  // Scripted provider errors must surface, not be retried into the next response.
  writeFileSync(join(pixAgentDir(), "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  let current = snapshot();
  let automatic: SessionSnapshot | undefined;
  const runtime = new PixieRuntime(event => {
    if (event.type === "pixie" && (event.payload as { type?: string }).type === "snapshot")
      automatic = (event.payload as { payload: SessionSnapshot }).payload;
  }, () => ({ defaultModel: "faux/pixie-test", restoreLastConversation: false }));
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME; else process.env.PIX_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  runtime.registerTaskHost({
    available: () => true, snapshot: async () => current,
    control: async (_target, input) => { current = snapshot((input as { requestId: string }).requestId); return current; },
    read: async () => ({ text: "Compatibility test failed; work is incomplete." }),
  });
  const extension = join(dir, "faux.mjs");
  writeFileSync(extension, `
    import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "pixie-test", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      // The review worker is a separate process with its own faux queue, so
      // replies branch on the turn they answer instead of a shared order.
      const chat = [
        fauxAssistantMessage([fauxToolCall("canvas_inspect", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("canvas_delegate", ${JSON.stringify((({ action, ...args }) => args)(command))})], { stopReason: "toolUse" }),
        fauxAssistantMessage("Submitted."),
        fauxAssistantMessage("Hello!")
      ];
      const reviewFailure = fauxAssistantMessage("The transport hiccuped.", { stopReason: "error", errorMessage: "fetch failed" });
      const reviewDone = fauxAssistantMessage("The login task returned a failed compatibility check; it is incomplete.");
      let ci = 0;
      const dispatch = context => {
        const last = context.messages.findLast(message => message.role === "user" || message.role === "custom");
        const text = typeof last.content === "string" ? last.content : last.content.map(part => part.text ?? "").join("");
        // The review worker restarts between batches, so replies key on the
        // prompt they answer — not on an order that resets with the process.
        if (text.startsWith("A delegated PiX run needs your attention")) return reviewFailure;
        if (text.startsWith("A completion review for delegation task")) return reviewDone;
        return chat[Math.min(ci++, chat.length - 1)];
      };
      faux.setResponses(Array.from({ length: 50 }, () => dispatch));
    }
  `);
  const workerEnv = { PI_CODING_AGENT_DIR: pixAgentDir(), PI_OFFLINE: "1" };
  const workerOptions = { extensions: [extension], noSkills: true, noPromptTemplates: true };
  t.mock.method(runtime as any, "startAgent", async () => runtime["rpc"].start(pixieWorkspace(), workerEnv, workerOptions));
  t.mock.method(runtime as any, "startReviewAgent", async () => runtime["reviewRpc"].start(pixieReviewWorkspace(), workerEnv, workerOptions));
  await runtime.send({ text: source.text }, async () => ({ context: "canvas-1", project, session: { path: target.session } }));
  const task = runtime.tasks.list()[0]!;
  current = snapshot(task.requestId, "idle");
  await runtime["checkTasks"]();
  const failed = runtime.tasks.get(task.id);
  assert.equal(failed.notification, "pending");
  assert.equal(failed.attempts, 1, "a transient failure is recorded once");
  assert.ok(failed.retryAt! > Date.now(), "a transient failure backs off");
  assert.equal(recordedEventCount(`${task.id}:1`), 1, "the failing attempt still recorded its event exactly once");
  // The user's hello cannot inherit the unfinished review: it runs in the
  // chat conversation, which the review never touched.
  const hello = await runtime.send({ text: "hello" });
  assert.equal(hello.projection.messages.filter(message => message.role === "assistant").at(-1)!.text, "Hello!");
  assert.ok(!hello.entries.some(entry => entry.type === "custom_message" && entry.customType === "pixie.task-event"),
    "the chat conversation stays free of task events");
  assert.ok(!hello.entries.some(entry => entry.type === "custom_message" && entry.customType === "pixie.task-review"),
    "nothing is published while the review is unfinished");
  // Once the backoff expires, the retry resumes the recorded event and the
  // finished review is published into the chat exactly once.
  runtime.tasks.delivery(task.id, task.revision, "pending", Date.now() - 1);
  await runtime["checkTasks"]();
  assert.equal(runtime.tasks.get(task.id).notification, "delivered");
  assert.equal(recordedEventCount(`${task.id}:1`), 1, "the retry resumed instead of appending");
  assert.ok(automatic!.entries.some(entry => entry.type === "custom_message" && entry.customType === "pixie.task-review"
    && String(entry.content).includes(`${task.id}:1`)), "the finished review is published into the chat");
});


test("public task results hide journal bookkeeping and reads honor a message limit", async t => {
  const f = setup(t);
  const { task } = await f.journal.delegate(command, source, target);
  const brief = taskSummary(task);
  assert.equal(brief.id, task.id);
  assert.ok(!("key" in brief));
  assert.ok(!("source" in brief));
  assert.ok(!("instruction" in brief));
  const details = taskDetails(task);
  assert.equal(details.source.text, source.text);
  assert.ok(!("sessionFile" in details.source));
  assert.ok(!("requestId" in details));
  let readLimit: number | undefined;
  f.host.read = async (_target, _leaf, limit) => { readLimit = limit; return { messages: [] }; };
  await f.journal.read(task.id, 7);
  assert.equal(readLimit, 7);
  f.host.read = async () => { throw new Error("host disconnected"); };
  const offline = await f.journal.read(task.id, 7);
  assert.equal(offline.task.purpose, command.purpose);
  assert.deepEqual(offline.output, { unavailable: "host disconnected" });
  await assert.rejects(f.journal.read("missing"), /Unknown delegation task ID/);
  const event = taskCompletionPrompt(task);
  assert.match(event, /First use canvas_read/);
  assert.ok(!event.includes(source.text));
  assert.ok(!event.includes(task.key));
});
