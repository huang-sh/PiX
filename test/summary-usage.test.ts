import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  appendFileSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  appendSummaryUsage,
  mergeSummaryUsage,
  summaryUsagePath,
  type SummaryUsageAttempt,
} from "../src/core/usage/summary-usage.js";
import { archiveSummarizer, drainSummaryUsage } from "../src/core/archive/conversation-archive-model.js";
import { dedupeUsageRecords, aggregateUsage, type UsageSessionInput } from "../src/shared/usage.js";
import { PiRuntime } from "../src/core/agent/pi-runtime.js";

const usage = {
  input: 20,
  output: 10,
  cacheRead: 4,
  cacheWrite: 2,
  totalTokens: 36,
  cost: { input: 0.2, output: 0.1, cacheRead: 0.04, cacheWrite: 0.02, total: 0.36 },
};
const attempt: SummaryUsageAttempt = {
  provider: "test",
  model: "summary",
  boundaryId: "leaf",
  scope: "interval",
  status: "completed",
  usage,
};
function fixture(t: test.TestContext) {
  const projectPath = mkdtempSync(join(tmpdir(), "pix-summary-usage-"));
  t.after(() => rmSync(projectPath, { recursive: true, force: true }));
  return { projectPath, sessionPath: join(projectPath, "sessions", "one.jsonl"), sessionId: "one", nodeId: "turn:one" };
}
const entries = (root: string) =>
  readFileSync(summaryUsagePath(root), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

test("renaming a project preserves historical summary usage alongside new usage", async (t) => {
  const context = fixture(t),
    before = join(context.projectPath, "before"),
    after = join(context.projectPath, "after");
  await appendSummaryUsage({ ...context, projectPath: before }, attempt);
  renameSync(before, after);
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("offline pricing test");
  });
  const runtime = new PiRuntime(
    after,
    join(context.projectPath, "sessions"),
    () => {},
    async () => {},
  );
  assert.equal((await runtime.usageOverview("all")).totals.input, 20);
  await appendSummaryUsage({ ...context, projectPath: after }, attempt);
  const project = { id: "renamed", name: "Renamed", path: after };
  const overview = await runtime.usageOverview("all", [], [{ project, dir: join(context.projectPath, "sessions") }]);
  assert.equal(overview.totals.input, 40);
  assert.equal(overview.projects[0]?.usage.input, 40);
  assert.equal(overview.sessions.length, 1);
});

test("shared session files retain the project attribution of each summary ledger", async (t) => {
  const a = fixture(t),
    b = { ...fixture(t), sessionPath: a.sessionPath };
  const projects = [a, b].map((context, index) => ({
    id: String(index),
    name: String(index),
    path: context.projectPath,
  }));
  await appendSummaryUsage(a, attempt);
  await appendSummaryUsage(b, attempt);
  for (const first of [0, 1]) {
    const sessions: UsageSessionInput[] = [
      {
        id: a.sessionId,
        path: a.sessionPath,
        name: "Shared session",
        created: "2026-11-17T00:00:00Z",
        modified: "2026-11-17T00:00:00Z",
        messageCount: 1,
        firstMessage: "Evidence",
        records: [],
        project: projects[first],
      },
    ];
    for (const index of [first, 1 - first]) await mergeSummaryUsage(sessions, projects[index]!.path, projects[index]);
    dedupeUsageRecords(sessions);
    const overview = aggregateUsage(sessions, "all");
    assert.equal(overview.totals.input, 40);
    assert.equal(overview.projects.length, 2);
    for (const project of overview.projects) assert.equal(project.usage.input, 20);
  }
});

test("usage waits for a live ledger writer beyond the stale-lock interval", async (t) => {
  const context = fixture(t);
  await appendSummaryUsage(context, attempt);
  const lockfile = createRequire(import.meta.url)("proper-lockfile");
  const release = await lockfile.lock(summaryUsagePath(context.projectPath), {
    realpath: false,
    stale: 10000,
    update: 2000,
  });
  const timer = setTimeout(release, 11000);
  try {
    await appendSummaryUsage(context, attempt);
    assert.equal(entries(context.projectPath).length, 2);
  } finally {
    clearTimeout(timer);
    await release().catch(() => {});
  }
});

test("replacing a session file does not transfer its old summary usage to the new session", async (t) => {
  const context = fixture(t);
  await appendSummaryUsage(context, attempt);
  const replacement: UsageSessionInput = {
    id: "replacement",
    path: context.sessionPath,
    name: "New session",
    created: "2026-11-17T00:00:00Z",
    modified: "2026-11-17T00:00:00Z",
    messageCount: 1,
    firstMessage: "New",
    records: [],
  };
  const sessions = [replacement];
  await mergeSummaryUsage(sessions, context.projectPath);
  assert.equal(replacement.records.length, 0);
  assert.equal(sessions.find((session) => session.id === context.sessionId)?.records.length, 1);
});

test("project and session aliases resolve to the existing usage row", async (t) => {
  const context = fixture(t);
  mkdirSync(join(context.projectPath, "sessions"));
  writeFileSync(context.sessionPath, "");
  const alias = join(context.projectPath, "alias");
  symlinkSync(context.projectPath, alias, "junction");
  const aliasedSession = join(alias, "sessions", "one.jsonl");
  await appendSummaryUsage({ ...context, projectPath: alias, sessionPath: aliasedSession }, attempt);
  const original: UsageSessionInput = {
    id: context.sessionId,
    path: context.sessionPath,
    name: "Original",
    created: "2026-11-17T00:00:00Z",
    modified: "2026-11-17T00:00:00Z",
    messageCount: 1,
    firstMessage: "Evidence",
    records: [],
  };
  const sessions = [original];
  await mergeSummaryUsage(sessions, context.projectPath);
  assert.equal(sessions.length, 1);
  assert.equal(original.records.length, 1);
});

test("concurrent processes append durable usage without overwriting attempts", async (t) => {
  const context = fixture(t);
  const module = new URL("../src/core/usage/summary-usage.js", import.meta.url).href;
  const script = `import {appendSummaryUsage} from ${JSON.stringify(module)};
    for(let i=0;i<10;i++) await appendSummaryUsage(${JSON.stringify(context)},${JSON.stringify(attempt)});`;
  await Promise.all(
    [1, 2].map(
      () =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
            stdio: ["ignore", "ignore", "pipe"],
          });
          let error = "";
          child.stderr.on("data", (data) => {
            error += data;
          });
          child.on("error", reject);
          child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(error))));
        }),
    ),
  );
  const records = entries(context.projectPath);
  assert.equal(records.length, 20);
  assert.equal(new Set(records.map((entry) => entry.id)).size, 20);
  assert.deepEqual(records[0].usage, usage);
  assert.equal(records[0].nodeId, "turn:one");
});

test("ledger merges with session usage, deduplicates records, and preserves deleted-session history", async (t) => {
  const context = fixture(t);
  await appendSummaryUsage(context, attempt);
  const first = entries(context.projectPath)[0];
  appendFileSync(summaryUsagePath(context.projectPath), JSON.stringify(first) + '\n{"partial":');
  await appendSummaryUsage(context, { ...attempt, scope: "session" });
  await appendSummaryUsage(context, { ...attempt, status: "aborted", usage: undefined });
  const sessions: UsageSessionInput[] = [];
  const project = { id: "project", name: "Project", path: context.projectPath };
  await mergeSummaryUsage(sessions, context.projectPath, project);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.path, context.sessionPath);
  dedupeUsageRecords(sessions);
  assert.equal(sessions[0]!.records.length, 3);
  const overview = aggregateUsage(sessions, "all");
  assert.equal(overview.totals.input, 40);
  assert.equal(overview.summaries.requests, 3);
  assert.equal(overview.summaries.unavailable, 1);
  const existing = { ...sessions[0]!, records: [], name: "Original name", messageCount: 3 };
  const normalSessions = [existing];
  await mergeSummaryUsage(normalSessions, context.projectPath, project);
  assert.equal(normalSessions.length, 1);
  assert.equal(existing.name, "Original name");
  assert.equal(existing.messageCount, 3);
});

test("Usage overview includes summary ledgers once per project even without session files", async (t) => {
  const a = fixture(t),
    b = fixture(t);
  await appendSummaryUsage(a, attempt);
  await appendSummaryUsage(b, attempt);
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("offline pricing test");
  });
  const runtime = new PiRuntime(
    a.projectPath,
    join(a.projectPath, "sessions"),
    () => {},
    async () => {},
  );
  const projectA = { id: "a", name: "A", path: a.projectPath },
    projectB = { id: "b", name: "B", path: b.projectPath };
  const scans = [projectA, projectA, projectB].map((project) => ({ project, dir: join(project.path, "sessions") }));
  const all = await runtime.usageOverview("all", [], scans);
  assert.equal(all.totals.input, 40);
  assert.equal(all.sessions.length, 2);
  assert.equal(all.projects.length, 2);
  const current = await runtime.usageOverview("all");
  assert.equal(current.totals.input, 20);
  assert.equal((await runtime.usageOverview("all", ["test"])).totals.cost, 0);
});

test("summary transport records retries, invalid output and unknown failures before rejecting", async (t) => {
  const context = fixture(t);
  const model: any = { provider: "test", id: "summary", contextWindow: 32000, maxTokens: 4096 };
  let calls = 0;
  const responses: any[] = [
    { stopReason: "error", errorMessage: "503 overloaded", content: [], usage },
    { stopReason: "stop", content: [{ type: "text", text: "Summary" }], usage },
    { stopReason: "stop", content: [{ type: "toolCall", name: "unexpected" }], usage },
    { stopReason: "aborted", content: [], usage },
    { stopReason: "error", errorMessage: "invalid request", content: [] },
    {
      stopReason: "stop",
      content: [{ type: "text", text: "No reported usage" }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
    },
  ];
  const agent = await archiveSummarizer(
    {
      model,
      thinkingLevel: "off",
      settingsManager: { getRetrySettings: () => ({ enabled: true, maxRetries: 1, baseDelayMs: 1 }) },
      modelRuntime: {
        getPhysicalModel: () => model,
        streamSimple: () => ({
          result: async () => {
            const response = responses[calls++];
            if (!response) throw new Error("transport failed");
            return { ...response, provider: "actual", model: "resolved" };
          },
        }),
      },
    },
    new AbortController().signal,
    (value) => appendSummaryUsage(context, value),
  );
  const messages = [{ role: "user" as const, content: "Evidence", timestamp: 0 }];
  assert.equal(await agent.summarize(messages, "leaf"), "Summary");
  await assert.rejects(agent.summarize(messages, "leaf", "session"), /tool/);
  await assert.rejects(agent.summarize(messages, "leaf"), /abort/i);
  await assert.rejects(agent.summarize(messages, "leaf"), /invalid request/);
  assert.equal(await agent.summarize(messages, "leaf"), "No reported usage");
  await assert.rejects(agent.summarize(messages, "leaf"), /transport failed/);
  const records = entries(context.projectPath);
  assert.equal(records.length, 7);
  assert.deepEqual(
    records.map((entry) => entry.usageStatus),
    ["reported", "reported", "reported", "reported", "unavailable", "unavailable", "unavailable"],
  );
  assert.equal(records[0].model, "resolved");
  assert.equal(records[2].kind, "session_summary");
  assert.equal(records[3].status, "aborted");
});

test("shutdown drains late usage and persistence failures reject generation", async (t) => {
  const context = fixture(t),
    abort = new AbortController();
  const model: any = { provider: "test", id: "summary", contextWindow: 32000, maxTokens: 4096 };
  let release!: (response: any) => void;
  const response = new Promise((resolve) => {
    release = resolve;
  });
  const session = {
    model,
    thinkingLevel: "off",
    settingsManager: { getRetrySettings: () => ({ enabled: false }) },
    modelRuntime: { getPhysicalModel: () => model, streamSimple: () => ({ result: () => response }) },
  };
  const agent = await archiveSummarizer(session, abort.signal, (value) => appendSummaryUsage(context, value));
  const messages = [{ role: "user" as const, content: "Evidence", timestamp: 0 }];
  const pending = assert.rejects(agent.summarize(messages, "leaf"), /abort/i);
  abort.abort();
  // A stalled provider must not block process shutdown indefinitely.
  await drainSummaryUsage(1);
  const drain = drainSummaryUsage();
  release({ stopReason: "aborted", content: [], usage });
  await drain;
  assert.equal(entries(context.projectPath)[0].usage.totalTokens, 36);
  await pending;
  const cannotPersist = await archiveSummarizer(
    {
      ...session,
      modelRuntime: {
        ...session.modelRuntime,
        streamSimple: () => ({
          result: async () => ({
            stopReason: "stop",
            content: [{ type: "text", text: "Summary" }],
            usage,
          }),
        }),
      },
    },
    new AbortController().signal,
    async () => {
      throw new Error("Storage unavailable");
    },
  );
  await assert.rejects(cannotPersist.summarize(messages, "leaf"), /Storage unavailable/);
});

test("shutdown timeout bounds transport waiting without interrupting usage writes already underway", async () => {
  const model: any = { provider: "test", id: "summary", contextWindow: 32000, maxTokens: 4096 };
  let release!: () => void, started!: () => void;
  const writing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const storage = new Promise<void>((resolve) => {
    release = resolve;
  });
  const agent = await archiveSummarizer(
    {
      model,
      thinkingLevel: "off",
      settingsManager: { getRetrySettings: () => ({ enabled: false }) },
      modelRuntime: {
        getPhysicalModel: () => model,
        streamSimple: () => ({
          result: async () => ({
            stopReason: "stop",
            content: [{ type: "text", text: "Summary" }],
            usage,
          }),
        }),
      },
    },
    new AbortController().signal,
    async () => {
      started();
      await storage;
    },
  );
  const work = agent.summarize([{ role: "user", content: "Evidence", timestamp: 0 }], "leaf");
  await writing;
  let finished = false;
  const drain = drainSummaryUsage(1).then(() => {
    finished = true;
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(finished, false, "received usage must finish persisting before exit");
  } finally {
    release();
    await Promise.all([work, drain]);
  }
});
