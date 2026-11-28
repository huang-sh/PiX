import test from "node:test";
import assert from "node:assert/strict";
import { validateRouteInput } from "../src/shared/contracts.js";
import {
  aggregateUsage,
  dedupeUsageRecords,
  estimateUsageCosts,
  usageAmount,
  usageStart,
  usageSessionKey,
  USAGE_UNASSIGNED_PROJECT,
  type UsageRecord,
  type UsageSessionInput,
} from "../src/shared/usage.js";

const record = (
  timestamp: string,
  model: string,
  usage: Partial<UsageRecord["usage"]> = {},
  entryId?: string,
): UsageRecord => ({
  timestamp,
  model,
  ...(entryId ? { entryId } : {}),
  usage: usageAmount({
    input: usage.input ?? 0,
    output: usage.output ?? 0,
    cacheRead: usage.cacheRead ?? 0,
    cacheWrite: usage.cacheWrite ?? 0,
    cost: { total: usage.cost ?? 0 },
  }),
});

const session = (id: string, records: UsageRecord[], modified: string): UsageSessionInput => ({
  id,
  path: `D:\\p\\${id}.jsonl`,
  created: records[0]?.timestamp ?? modified,
  modified,
  messageCount: records.length * 2,
  firstMessage: `prompt ${id}`,
  records,
});

// 2026-09-23 local, so day arithmetic in the tests is deterministic.
const now = new Date(2026, 8, 23, 15, 30);
const day = (offset: number, hour = 10) => new Date(2026, 8, 23 + offset, hour).toISOString();
const localDay = (offset: number) => {
  const d = new Date(2026, 8, 23 + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
// Cost sums are float accumulations.
const near = (actual: number, expected: number) => Math.abs(actual - expected) < 1e-9;

test("usage amount reads the provider-reported cost total and tolerates gaps", () => {
  assert.deepEqual(usageAmount({ input: 5, cost: { total: 0.25 } }), {
    input: 5,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0.25,
  });
  assert.equal(usageAmount({ input: "x", cost: { total: Number.NaN } }).input, 0);
  assert.equal(usageAmount({}).cost, 0);
});

test("range starts are local midnights", () => {
  assert.equal(usageStart("today", now), new Date(2026, 8, 23).getTime());
  assert.equal(usageStart("7d", now), new Date(2026, 8, 17).getTime());
  assert.equal(usageStart("30d", now), new Date(2026, 7, 25).getTime());
  assert.equal(usageStart("all", now), null);
});

test("aggregation totals, buckets, and rows follow the range", () => {
  const sessions = [
    session(
      "a",
      [
        record(day(0), "zai/glm-5.3", { input: 100, output: 10, cost: 0.1 }),
        record(day(0, 11), "Tools/summaries", { input: 50, cost: 0.05 }),
      ],
      day(0, 11),
    ),
    session("b", [record(day(-1), "zai/glm-5.3", { input: 200, output: 20, cacheRead: 5, cost: 0.2 })], day(-1)),
    session("old", [record(day(-40), "openai/gpt-x", { input: 999, cost: 9 })], day(-40)),
    session("empty", [], day(0)),
  ];

  const week = aggregateUsage(sessions, "7d", now);
  assert.ok(near(week.totals.cost, 0.35));
  assert.equal(week.totals.input, 350);
  assert.equal(week.totals.cacheRead, 5);
  // Today keeps its own card even inside a wider range.
  assert.ok(near(week.today.cost, 0.15));
  assert.equal(week.today.input, 150);
  // One bucket per local day, clamped to the first active day: the week's
  // only activity is yesterday and today, so no leading padding renders.
  assert.equal(week.days.length, 2);
  assert.deepEqual(
    week.days.map((d) => d.day),
    [localDay(-1), localDay(0)],
  );
  assert.ok(near(week.days.at(-1)!.cost, 0.15));
  assert.ok(near(week.days.at(-2)!.cost, 0.2));
  // Models sort by cost; sessions without in-range usage drop out.
  assert.deepEqual(
    week.models.map((m) => m.model),
    ["zai/glm-5.3", "Tools/summaries"],
  );
  assert.equal(week.sessionCount, 2);
  assert.deepEqual(
    week.sessions.map((s) => s.id),
    ["a", "b"],
  );

  const all = aggregateUsage(sessions, "all", now);
  assert.ok(near(all.totals.cost, 9.35));
  assert.equal(all.sessionCount, 3);
  assert.ok(all.models.some((m) => m.model === "openai/gpt-x"));
  // "all" clamps its chart to the most recent days under the cap.
  assert.ok(all.days.length <= 90);

  const today = aggregateUsage(sessions, "today", now);
  assert.ok(near(today.totals.cost, 0.15));
  assert.ok(today.days.length === 1 && near(today.days[0]!.cost, 0.15));
});

test("estimateUsageCosts keeps actual costs and fills estimates by source", () => {
  const reported = record(day(0), "zai/glm-5.3", { input: 10, cost: 0.1 });
  const unreported = record(day(0), "github-copilot/claude-sonnet-4.5", {
    input: 1000,
    output: 200,
    cacheRead: 5000,
  });
  const unknown = record(day(0), "ds0model/mystery", { input: 50 });
  const sessions = [session("mix", [reported, unreported, unknown], day(0))];
  const rates = { input: 1e-6, output: 5e-6, cacheRead: 1e-7, cacheWrite: 0 };
  estimateUsageCosts(sessions, (model) => (model === "github-copilot/claude-sonnet-4.5" ? rates : undefined));
  assert.equal(reported.source, "actual");
  assert.ok(near(reported.usage.cost, 0.1));
  assert.equal(unreported.source, "estimated");
  assert.ok(near(unreported.usage.cost, 1000e-6 + 200 * 5e-6 + 5000e-7));
  assert.equal(unknown.source, "none");
  assert.equal(unknown.usage.cost, 0);

  const overview = aggregateUsage(sessions, "today", now);
  assert.ok(near(overview.totals.cost, reported.usage.cost + unreported.usage.cost));
  assert.ok(near(overview.estimatedCost, unreported.usage.cost));
  const modelRow = overview.models.find((m) => m.model === unreported.model)!;
  assert.ok(near(modelRow.estimatedCost, unreported.usage.cost));
  const sessionRow = overview.sessions[0]!;
  assert.ok(near(sessionRow.estimatedCost, unreported.usage.cost));
  assert.ok(near(overview.days[0]!.estimatedCost, unreported.usage.cost));
});

test("subscription-marked providers cost nothing, even when reported", () => {
  const planReply = record(day(0), "zai/glm-5.3", { input: 100, cost: 0.5 });
  const planUnknown = record(day(0), "zai/some-model", { input: 70 });
  const paid = record(day(0), "openai/gpt-x", { input: 10, cost: 0.2 });
  const sessions = [session("plan", [planReply, planUnknown, paid], day(0))];
  estimateUsageCosts(
    sessions,
    (model) => (model === "zai/some-model" ? { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } : undefined),
    new Set(["ZAI"]),
  );
  // Reported and estimable alike: a subscription plan is not billed per token.
  assert.equal(planReply.source, "unbilled");
  assert.equal(planReply.usage.cost, 0);
  assert.equal(planUnknown.source, "unbilled");
  assert.equal(planUnknown.usage.cost, 0);
  assert.equal(paid.source, "actual");

  const overview = aggregateUsage(sessions, "today", now);
  assert.ok(near(overview.totals.cost, 0.2));
  assert.equal(overview.estimatedCost, 0);
  // Tokens still count for the subscription models.
  assert.equal(overview.totals.input, 180);
});

test("models without a provider prefix never match the unbilled marking", () => {
  // A no-slash model used to lose its last character to slice(0, -1), which
  // could collide with a same-named unbilled provider.
  const bare = record(day(0), "summaries", { input: 10, cost: 0.1 });
  const sessions = [session("bare", [bare], day(0))];
  estimateUsageCosts(sessions, () => undefined, new Set(["summarie"]));
  assert.equal(bare.source, "actual");
  assert.ok(near(bare.usage.cost, 0.1));
});

test("fork-copied prefixes count once across session files", () => {
  const shared = [
    record(day(-2), "zai/glm-5.3", { input: 10, cost: 0.1 }, "e1"),
    record(day(-2), "zai/glm-5.3", { input: 20, cost: 0.2 }, "e2"),
  ];
  const original = session("orig", shared, day(-2));
  // The fork copies the shared prefix (same entry ids) and adds one new reply.
  const forked = session("fork", [...shared, record(day(-1), "zai/glm-5.3", { input: 5, cost: 0.05 }, "e3")], day(-1));
  dedupeUsageRecords([original, forked]);
  assert.equal(original.records.length, 2);
  assert.deepEqual(
    forked.records.map((r) => r.entryId),
    ["e3"],
  );
  const overview = aggregateUsage([original, forked], "all", now);
  assert.ok(near(overview.totals.cost, 0.35));
  // Records without ids (legacy cache entries) are never dropped.
  const legacy = session("legacy", [record(day(0), "zai/x", { input: 1, cost: 0.01 })], day(0));
  dedupeUsageRecords([legacy]);
  assert.equal(legacy.records.length, 1);
});

test("usage.overview validates its range and scope", () => {
  assert.deepEqual(validateRouteInput("usage.overview", {}), { range: "30d", scope: "project" });
  assert.deepEqual(validateRouteInput("usage.overview", { range: "all", scope: "all" }), {
    range: "all",
    scope: "all",
  });
  assert.deepEqual(validateRouteInput("usage.overview", { range: "bogus", scope: "bogus" }), {
    range: "30d",
    scope: "project",
  });
});

test("the all-projects scope attributes usage to projects", () => {
  const one = {
    ...session("a", [record(day(0), "zai/glm-5.3", { input: 100, cost: 0.3 })], day(0)),
    project: { id: "p1", name: "One", path: "D:\one" },
  };
  const two = {
    ...session("b", [record(day(0), "openai/gpt-x", { input: 50, cost: 0.1 })], day(0)),
    project: { id: "p2", name: "Two", path: "D:\two" },
  };
  const untagged = session("c", [record(day(0), "zai/glm-5.3", { input: 7, cost: 0.02 })], day(0));
  const overview = aggregateUsage([one, two, untagged], "today", now);
  assert.deepEqual(
    overview.projects.map((p) => p.name),
    ["One", "Two", "Unassigned project"],
  );
  assert.ok(near(overview.projects[0]!.usage.cost, 0.3));
  assert.equal(overview.projects[0]!.sessions, 1);
  assert.ok(near(overview.totals.cost, 0.42));
  assert.equal(overview.sessions.find((r) => r.id === "a")!.project!.name, "One");
  assert.equal(overview.sessions.find((r) => r.id === "c")!.project, undefined);
});

test("pixie sessions split into their own agent row and out of project attribution", () => {
  // A shared custom sessionDir can sweep Pixie's sessions into a project's
  // scan: the file carries the project tag, but its usage belongs to the
  // coordinator agent, not the project.
  const pixie = {
    ...session("px", [record(day(0), "zai/glm-5.3", { input: 40, cost: 0.4 })], day(0)),
    project: { id: "p1", name: "One", path: "D:\\one" },
    agent: "pixie" as const,
  };
  const canvas = {
    ...session("cv", [record(day(0), "zai/glm-5.3", { input: 10, cost: 0.1 })], day(0)),
    project: { id: "p1", name: "One", path: "D:\\one" },
  };
  const overview = aggregateUsage([pixie, canvas], "today", now);
  assert.deepEqual(
    overview.agents.map((row) => [row.agent, row.sessions]),
    [
      ["pixie", 1],
      ["canvas", 1],
    ],
  );
  assert.ok(near(overview.agents[0]!.usage.cost, 0.4));
  assert.ok(near(overview.agents[1]!.usage.cost, 0.1));
  // Totals keep counting both agents; the project row keeps only its canvas work.
  assert.ok(near(overview.totals.cost, 0.5));
  assert.deepEqual(
    overview.projects.filter((row) => row.id !== USAGE_UNASSIGNED_PROJECT),
    [
      {
        id: "p1",
        name: "One",
        path: "D:\\one",
        sessions: 1,
        usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.1 },
        estimatedCost: 0,
      },
    ],
  );
  assert.equal(overview.sessions.find((r) => r.id === "px")!.agent, "pixie");
  assert.equal(overview.sessions.find((r) => r.id === "px")!.project, undefined);
  assert.equal(overview.sessions.find((r) => r.id === "cv")!.agent, undefined);
  // All sources remain present, including those without usage.
  const none = aggregateUsage([canvas], "today", now);
  assert.deepEqual(
    none.agents.map((row) => [row.agent, row.sessions]),
    [
      ["pixie", 0],
      ["canvas", 1],
    ],
  );
  assert.ok(near(none.totals.cost, 0.1));
});

test("summary details retain unavailable attempts and remain included in agent usage", () => {
  const summary = (id: string, offset: number, reported = true): UsageRecord => ({
    ...record(day(offset), "test/shared-model", reported ? { input: 20, output: 10, cacheRead: 4, cost: 0.1 } : {}, id),
    summary: { scope: "session", status: reported ? "error" : "aborted", reported },
  });
  const s = {
    ...session(
      "a",
      [
        record(day(0), "test/shared-model", { input: 40, cost: 0.4 }, "chat"),
        summary("summary", 0),
        summary("unavailable", 0, false),
        summary("old", -40),
      ],
      day(0),
    ),
    project: { id: "p", path: "/project", name: "Project" },
  };
  const px = {
    ...session("pixie", [record(day(0), "test/shared-model", { input: 5, cost: 0.05 }, "px")], day(0)),
    agent: "pixie" as const,
  };
  const result = aggregateUsage([s, px], "7d", now);
  assert.equal(result.totals.input, 65);
  assert.ok(near(result.totals.cost, 0.55));
  assert.deepEqual(
    result.agents.map((row) => row.usage.input),
    [5, 60],
  );
  assert.equal(result.summaries.usage.input, 20);
  assert.equal(result.summaries.usage.cost, 0.1);
  assert.ok(
    near(
      result.agents.reduce((sum, row) => sum + row.usage.cost, 0),
      result.totals.cost,
    ),
  );
  assert.equal(result.projects[0]!.usage.input, 60);
  assert.equal(result.summaries.requests, 2);
  assert.equal(result.summaries.unavailable, 1);
  assert.equal(result.summaries.records.find((row) => row.id === "unavailable")?.reported, false);
  assert.equal(result.summaries.records.find((row) => row.id === "summary")?.status, "error");
  assert.equal(result.models.length, 1, "classification must not depend on model identity");
  assert.equal(aggregateUsage([s], "all", now).summaries.requests, 3);
});

test("summary details are bounded while totals include every request and subscription settings apply", () => {
  const records: UsageRecord[] = Array.from({ length: 205 }, (_, i) => ({
    ...record(day(0), "test/summary", { input: 10, cost: 0.1 }, `summary-${i}`),
    summary: { scope: "interval", status: "completed", reported: true },
  }));
  const sessions = [session("s", records, day(0))];
  estimateUsageCosts(sessions, () => undefined, new Set(["test"]));
  const result = aggregateUsage(sessions, "all", now);
  assert.equal(result.summaries.requests, 205);
  assert.equal(result.summaries.records.length, 200);
  assert.equal(result.totals.input, 2050);
  assert.equal(result.totals.cost, 0);
  assert.equal(result.summaries.usage.input, 2050);
  assert.equal(result.summaries.usage.cost, 0);
  assert.ok(result.summaries.records.every((row) => row.usage.cost === 0));
});

test("usage filters intersect project, session, source and inclusive custom dates before aggregation", () => {
  const summary = (input: number, offset = 0): UsageRecord => ({
    ...record(day(offset), "test/model", { input, cost: input / 100 }),
    summary: { scope: "session", status: "completed", reported: true },
  });
  const a = {
    ...session("same-id", [record(day(0), "test/model", { input: 100 }), summary(10), summary(1, -2)], day(0)),
    project: { id: "p1", name: "One", path: "/one" },
  };
  const b = {
    ...session("same-id", [record(day(0), "test/model", { input: 200 }), summary(20)], day(0)),
    path: "/other/session.jsonl",
    project: { id: "p2", name: "Two", path: "/two" },
  };
  const pixie = {
    ...session("pixie", [record(day(0), "test/model", { input: 40 }), summary(4)], day(0)),
    agent: "pixie" as const,
  };
  const inputs = [a, b, pixie];
  const summaries = aggregateUsage(inputs, "today", now, { source: "summary" });
  assert.equal(summaries.totals.input, 34);
  assert.deepEqual(
    summaries.projects.map((row) => row.usage.input),
    [20, 10, 4],
  );
  assert.equal(
    summaries.projects.reduce((n, row) => n + row.usage.input, 0),
    summaries.totals.input,
  );
  assert.equal(aggregateUsage(inputs, "all", now, { source: "canvas" }).totals.input, 331);
  assert.equal(aggregateUsage(inputs, "all", now, { source: "pixie" }).totals.input, 44);
  assert.equal(aggregateUsage(inputs, "today", now, { source: "summary", projectId: "p1" }).totals.input, 10);
  const filtered = aggregateUsage(inputs, "custom", now, {
    source: "summary",
    projectId: "p1",
    sessionKey: usageSessionKey(a),
    from: localDay(-2),
    to: localDay(-1),
  });
  assert.equal(filtered.totals.input, 1);
  assert.equal(filtered.today.input, 0);
  assert.equal(filtered.summaries.requests, 1);
  assert.equal(filtered.models[0]!.usage.input, 1);
  assert.equal(filtered.agents.find((row) => row.agent === "canvas")!.usage.input, 1);
  assert.equal(filtered.days.at(-1)!.day, localDay(-1));
  assert.equal(filtered.choices!.sessions.length, 3, "changing filters must not erase session choices");
  assert.equal(
    aggregateUsage(inputs, "today", now, { projectId: "p1", sessionKey: usageSessionKey(b) }).totals.input,
    0,
  );
  assert.equal(aggregateUsage(inputs, "today", now, { projectId: "p1", source: "pixie" }).totals.input, 0);
  assert.equal(aggregateUsage(inputs, "today", now, { projectId: USAGE_UNASSIGNED_PROJECT }).totals.input, 44);
});

test("custom dates include the full final day and reject invalid bounds at the route", () => {
  const dates = {
    range: "custom",
    from: "2026-09-21",
    to: "2026-09-22",
    source: "summary",
    projectId: "p",
    sessionKey: "key",
  } as const;
  assert.deepEqual(validateRouteInput("usage.overview", dates), { ...dates, scope: "project" });
  for (const overrides of [{ from: "2026-02-30" }, { to: "2026-09-20" }, { from: undefined }, { source: "bogus" }])
    assert.throws(() => validateRouteInput("usage.overview", { ...dates, ...overrides }));
  const input = session(
    "edge",
    [
      record(new Date(2026, 8, 22, 23, 59, 59, 999).toISOString(), "test/m", { input: 1 }),
      record(new Date(2026, 8, 23).toISOString(), "test/m", { input: 2 }),
    ],
    day(0),
  );
  assert.equal(aggregateUsage([input], "custom", now, dates).totals.input, 0, "project/source filters still apply");
  assert.equal(aggregateUsage([input], "custom", now, { from: dates.from, to: dates.to }).totals.input, 1);
});

test("session filtering reaches old usage beyond both history limits without losing unavailable attempts", () => {
  const inputs = Array.from({ length: 205 }, (_, i) =>
    session(
      String(i),
      [
        {
          ...record(day(-i), "test/m", { input: 1 }),
          summary: { scope: "interval", status: "completed", reported: true },
        },
      ],
      day(-i),
    ),
  );
  const all = aggregateUsage(inputs, "all", now);
  assert.equal(all.sessions.length, 205);
  assert.equal(all.choices!.sessions.length, 205);
  assert.equal(all.summaries.records.length, 200);
  const selected = aggregateUsage(inputs, "all", now, { sessionKey: usageSessionKey(inputs[204]!), source: "summary" });
  assert.equal(selected.totals.input, 1);
  assert.equal(selected.summaries.records.length, 1);
  const unknown = session(
    "unknown",
    [{ ...record(day(0), "test/m"), summary: { scope: "interval", status: "aborted", reported: false } }],
    day(0),
  );
  const unavailable = aggregateUsage([unknown], "today", now, {
    sessionKey: usageSessionKey(unknown),
    source: "summary",
  });
  assert.equal(unavailable.summaries.unavailable, 1);
  assert.equal(unavailable.sessions.length, 1);
  assert.equal(unavailable.totals.input, 0);
});

test("deduplication retains legacy entries when identified Memory records are merged", () => {
  const memory: UsageRecord = {
    ...record(day(0), "test/memory", { input: 20, cost: 0.2 }, "memory-id"),
    summary: { scope: "session", status: "completed", reported: true },
  };
  const original = session("legacy", [record(day(0), "test/chat", { input: 100, cost: 1 }), memory], day(0));
  const copied = session("fork", [memory, record(day(0), "test/chat", { input: 5, cost: 0.05 })], day(0));
  dedupeUsageRecords([original, copied]);
  assert.equal(original.records.length, 2);
  assert.equal(copied.records.length, 1);
  let result = aggregateUsage([original, copied], "all", now);
  assert.equal(result.totals.input, 125);
  assert.ok(near(result.totals.cost, 1.25));
  assert.equal(result.summaries.requests, 1);
  dedupeUsageRecords([original, copied]);
  result = aggregateUsage([original, copied], "all", now);
  assert.equal(result.totals.input, 125);
});

test("unreported Memory carries availability through every aggregation instead of becoming a reported zero", () => {
  const unknown: UsageRecord = {
    ...record(day(0), "test/memory"),
    summary: { scope: "session", status: "aborted", reported: false },
  };
  const input = { ...session("unknown", [unknown], day(0)), project: { id: "p1", name: "One", path: "/one" } };
  for (const source of ["all", "summary"] as const) {
    const result = aggregateUsage([input], "today", now, { source });
    assert.equal(result.usageUnavailable, true);
    assert.equal(result.todayUsageUnavailable, true);
    assert.equal(result.totals.input, 0, "unknown requests contribute no guessed amounts");
    assert.equal(result.projects[0]!.usageUnavailable, true);
    assert.equal(result.sessions[0]!.usageUnavailable, true);
    assert.equal(result.models[0]!.usageUnavailable, true);
    assert.equal(result.days[0]!.usageUnavailable, true);
    assert.equal(result.agents.find((row) => row.agent === "canvas")!.usageUnavailable, true);
    assert.equal(
      result.agents.find((row) => row.agent === "pixie")!.usageUnavailable,
      undefined,
      "no requests is different from unknown usage",
    );
  }
  const old = { ...input, records: [{ ...unknown, timestamp: day(-1) }] };
  assert.equal(
    aggregateUsage([old], "all", now).todayUsageUnavailable,
    undefined,
    "unknown history does not make today unknown",
  );
  const known = {
    ...session("known", [record(day(0), "test/chat")], day(0)),
    project: { id: "p2", name: "Two", path: "/two" },
  };
  const partial = aggregateUsage([input, known], "all", now);
  assert.equal(partial.usageUnavailable, undefined, "a genuinely reported zero stays a known subtotal");
  assert.equal(partial.todayUsageUnavailable, undefined);
  assert.equal(partial.projects.find((row) => row.id === "p1")!.usageUnavailable, true);
  assert.equal(partial.projects.find((row) => row.id === "p2")!.usageUnavailable, undefined);
  assert.equal(partial.summaries.unavailable, 1);
});
