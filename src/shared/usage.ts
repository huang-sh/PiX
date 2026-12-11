import type { RawSessionEntry } from "./types.js";

/**
 * Usage accounting for the settings page's usage panel, in the same terms the
 * pi SDK reports: token counts per reply plus the cost the provider returned.
 * The main process extracts one UsageRecord per billed event from session
 * files; everything here is pure aggregation on top of those records.
 */
export type UsageRange = "today" | "7d" | "30d" | "all" | "custom";
export const USAGE_RANGES: readonly UsageRange[] = ["today", "7d", "30d", "all", "custom"];
export type UsageSource = "all" | "canvas" | "pixie" | "summary";
export interface UsageFilters {
  projectId?: string;
  sessionKey?: string;
  source?: UsageSource;
  from?: string;
  to?: string;
}
export const USAGE_UNASSIGNED_PROJECT = "usage:unassigned";

export interface UsageAmount {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

/** Where a record's cost came from: the provider's own number, a price-table
 * estimate (the provider reports none), a subscription plan the user marked
 * as not billed per token, or nothing (no price data either). */
export type CostSource = "actual" | "estimated" | "unbilled" | "none";

/** Per-token rates for the estimated source. */
export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** One billed event: an assistant reply, auxiliary usage entry, or summary generation. */
export interface UsageRecord {
  timestamp: string;
  /** "provider/modelId" attribution; legacy auxiliary usage may lack a model. */
  model: string;
  usage: UsageAmount;
  /** Session entry id; forks and exports copy entries into new files with the
   *  id intact, so cross-file duplicates can be recognized and counted once. */
  entryId?: string;
  /** Raw SDK cost availability, refined by estimateUsageCosts. */
  source?: CostSource;
  /** Archive requests come from the separate summary ledger, not model-name guesses. */
  summary?: { scope: "interval" | "session"; status: "completed" | "error" | "aborted"; reported: boolean };
}

/**
 * Counts copied entries once. Forking, branch export, and session import all
 * duplicate a session's root-to-leaf prefix into another file — same entry
 * ids, same usage — and the earlier file in the scan (the original, since
 * files sort by creation timestamp) keeps the attribution.
 */
export function dedupeUsageRecords(sessions: UsageSessionInput[]): void {
  const seen = new Set<string>();
  for (const session of sessions) {
    if (!session.records.some((record) => record.entryId)) continue;
    session.records = session.records.filter((record) => {
      if (!record.entryId) return true;
      if (seen.has(record.entryId)) return false;
      seen.add(record.entryId);
      return true;
    });
  }
}

/** The project a session's usage is attributed to in the all-projects scope. */
export interface UsageProjectRef {
  id: string;
  name: string;
  path: string;
}

/** A session file reduced to identity plus its billed events. */
export interface UsageSessionInput {
  id: string;
  path: string;
  name?: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  records: UsageRecord[];
  project?: UsageProjectRef;
  /** "pixie" marks the orchestration agent's own sessions; everything else —
   *  graph sessions, branches, workers — is canvas execution usage. */
  agent?: "pixie";
}

/** The group has requests, but none supplied usage; numeric sums stay zero. */
export interface UsageAvailability {
  usageUnavailable?: boolean;
}

export interface UsageSessionRow extends UsageAvailability {
  key: string;
  id: string;
  path: string;
  name?: string;
  firstMessage: string;
  modified: string;
  messageCount: number;
  usage: UsageAmount;
  /** Portion of usage.cost estimated from price tables. */
  estimatedCost: number;
  project?: UsageProjectRef;
  agent?: "pixie";
}

export interface UsageModelRow extends UsageAvailability {
  model: string;
  usage: UsageAmount;
  estimatedCost: number;
}

export interface UsageProjectRow extends UsageAvailability {
  id: string;
  name: string;
  path: string;
  sessions: number;
  usage: UsageAmount;
  estimatedCost: number;
}

/** Which agent ran the session, including its summary usage. */
export type UsageAgent = "pixie" | "canvas";

export interface UsageAgentRow extends UsageAvailability {
  agent: UsageAgent;
  sessions: number;
  usage: UsageAmount;
  estimatedCost: number;
}

export interface UsageDayRow extends UsageAvailability {
  /** Local calendar day, "yyyy-mm-dd". */
  day: string;
  cost: number;
  /** Portion of cost estimated from price tables. */
  estimatedCost: number;
  tokens: number;
}

export interface UsageSummaryRow {
  id: string;
  timestamp: string;
  sessionPath: string;
  sessionName: string;
  project?: UsageProjectRef;
  model: string;
  scope: "interval" | "session";
  status: "completed" | "error" | "aborted";
  reported: boolean;
  usage: UsageAmount;
  estimatedCost: number;
}

export interface UsageOverview extends UsageAvailability {
  generatedAt: string;
  range: UsageRange;
  totals: UsageAmount;
  /** Portion of totals.cost estimated from price tables. */
  estimatedCost: number;
  today: UsageAmount;
  todayUsageUnavailable?: boolean;
  sessionCount: number;
  days: UsageDayRow[];
  models: UsageModelRow[];
  projects: UsageProjectRow[];
  /** Pixie and canvas rows include their summaries and sum to totals. */
  agents: UsageAgentRow[];
  sessions: UsageSessionRow[];
  /** A subset of agent usage, never an additional charge. */
  summaries: {
    requests: number;
    unavailable: number;
    usage: UsageAmount;
    estimatedCost: number;
    records: UsageSummaryRow[];
  };
  /** Picker identities are not restricted by date/source or the history row limit. */
  choices?: {
    projects: UsageProjectRef[];
    sessions: { key: string; name: string; path: string; projectId: string }[];
  };
}

/** Day buckets never grow beyond this even for "all", so the chart stays readable. */
const MAX_DAY_BUCKETS = 90;

export const emptyAmount = (): UsageAmount => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
});

const numberOrZero = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export const usageAmount = (usage: {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  cost?: { total?: unknown } | number;
}): UsageAmount => ({
  input: numberOrZero(usage.input),
  output: numberOrZero(usage.output),
  cacheRead: numberOrZero(usage.cacheRead),
  cacheWrite: numberOrZero(usage.cacheWrite),
  cost: numberOrZero(typeof usage.cost === "number" ? usage.cost : usage.cost?.total),
});

export const usageTokens = (amount: UsageAmount) => amount.input + amount.output + amount.cacheRead + amount.cacheWrite;

/**
 * Fills in each record's cost source: subscription-billed providers (coding
 * plans) cost nothing by user marking; provider-reported costs stay as-is
 * (actual); where the provider reports none, the record's cost becomes a
 * price-table estimate; with no pricing match either, it stays zero (none).
 */
export function estimateUsageCosts(
  sessions: UsageSessionInput[],
  resolve: (model: string) => ModelPricing | undefined,
  unbilled: ReadonlySet<string> = new Set(),
): void {
  const unbilledProviders = new Set([...unbilled].map((provider) => provider.toLowerCase()));
  for (const session of sessions)
    for (const record of session.records) {
      const slash = record.model.indexOf("/");
      const provider = slash > 0 ? record.model.slice(0, slash) : "";
      if (provider && unbilledProviders.has(provider.toLowerCase())) {
        record.usage = { ...record.usage, cost: 0 };
        record.source = "unbilled";
        continue;
      }
      if (record.usage.cost > 0) {
        record.source = "actual";
        continue;
      }
      const pricing = resolve(record.model);
      if (!pricing) {
        record.source = "none";
        continue;
      }
      const estimate =
        record.usage.input * pricing.input +
        record.usage.output * pricing.output +
        record.usage.cacheRead * pricing.cacheRead +
        record.usage.cacheWrite * pricing.cacheWrite;
      record.usage.cost = estimate;
      record.source = estimate > 0 ? "estimated" : "none";
    }
}

export const sumAmount = (target: UsageAmount, source: UsageAmount) => {
  target.input += source.input;
  target.output += source.output;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.cost += source.cost;
};

const addAmount = (sum: UsageAmount, record: UsageRecord) => {
  sumAmount(sum, record.usage);
};

const estimatedCostOf = (record: UsageRecord) => (record.source === "estimated" ? record.usage.cost : 0);

/** Group-by accumulator: an amount plus the estimated portion inside it. */
interface UsageBucket {
  amount: UsageAmount;
  estimated: number;
  reported: boolean;
  unavailable: boolean;
}
const emptyBucket = (): UsageBucket => ({ amount: emptyAmount(), estimated: 0, reported: false, unavailable: false });
const availability = (bucket: UsageBucket): UsageAvailability =>
  bucket.unavailable && !bucket.reported ? { usageUnavailable: true } : {};
const bucketFor = (map: Map<string, UsageBucket>, key: string) => {
  let bucket = map.get(key);
  if (!bucket) map.set(key, (bucket = emptyBucket()));
  return bucket;
};
const addRecord = (bucket: UsageBucket, record: UsageRecord) => {
  if (record.summary && !record.summary.reported) {
    bucket.unavailable = true;
    return;
  }
  bucket.reported = true;
  addAmount(bucket.amount, record);
  bucket.estimated += estimatedCostOf(record);
};
const mergeBucket = (target: UsageBucket, source: UsageBucket) => {
  sumAmount(target.amount, source.amount);
  target.estimated += source.estimated;
  target.reported ||= source.reported;
  target.unavailable ||= source.unavailable;
};

const localDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** Inclusive start of a range as a local-time epoch; null means unbounded. */
export function usageStart(range: UsageRange, now = new Date()): number | null {
  if (range === "all" || range === "custom") return null;
  const days = range === "today" ? 1 : range === "7d" ? 7 : 30;
  const start = new Date(now);
  start.setDate(start.getDate() - (days - 1));
  return midnight(start);
}

/** Local calendar dates, with an exclusive next-midnight end (including DST). */
export function usageDateBounds(from?: string, to?: string): [number, number] {
  const parse = (value?: string) => {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("Invalid usage date");
    const [year, month, day] = value.split("-").map(Number) as [number, number, number];
    const date = new Date(year, month - 1, day);
    if (localDay(date) !== value) throw new Error("Invalid usage date");
    return date;
  };
  const start = parse(from),
    end = parse(to);
  if (start > end) throw new Error("Usage start date must not be after end date");
  end.setDate(end.getDate() + 1);
  return [start.getTime(), end.getTime()];
}

const usageProjectOf = (session: UsageSessionInput): UsageProjectRef =>
  session.agent !== "pixie" && session.project
    ? session.project
    : { id: USAGE_UNASSIGNED_PROJECT, name: "Unassigned project", path: "" };
export const usageSessionKey = (session: UsageSessionInput) =>
  JSON.stringify([usageProjectOf(session).id, session.path, session.id]);
const usageSessionName = (session: UsageSessionInput) =>
  session.name || session.firstMessage || session.path.split(/[/\\]/).at(-1) || session.id;

export function aggregateUsage(
  sessions: UsageSessionInput[],
  range: UsageRange,
  now = new Date(),
  filters: UsageFilters = {},
): UsageOverview {
  const [startMs, endMs] =
    range === "custom" ? usageDateBounds(filters.from, filters.to) : [usageStart(range, now), Infinity];
  const lastDay = range === "custom" ? new Date(endMs - 1) : now;
  const todayKey = localDay(now);
  const totals = emptyBucket();
  const today = emptyBucket();
  const byModel = new Map<string, UsageBucket>();
  const byDay = new Map<string, UsageBucket>();
  const byProject = new Map<string, { project: UsageProjectRef; bucket: UsageBucket; sessions: number }>();
  const byAgent = new Map<UsageAgent, { bucket: UsageBucket; sessions: number }>(
    (["pixie", "canvas"] as const).map((agent) => [agent, { bucket: emptyBucket(), sessions: 0 }]),
  );
  const rows: UsageSessionRow[] = [];
  const summaryRows: UsageSummaryRow[] = [];
  const summaryUsage = emptyBucket();
  let summaryRequests = 0,
    unavailableSummaries = 0;
  const choices: NonNullable<UsageOverview["choices"]> = {
    projects: [
      ...new Map(
        sessions.map((session) => {
          const project = usageProjectOf(session);
          return [project.id, project];
        }),
      ).values(),
    ],
    sessions: sessions.map((session) => ({
      key: usageSessionKey(session),
      name: usageSessionName(session),
      path: session.path,
      projectId: usageProjectOf(session).id,
    })),
  };

  for (const session of sessions) {
    const project = usageProjectOf(session);
    if (filters.projectId && project.id !== filters.projectId) continue;
    if (filters.sessionKey && usageSessionKey(session) !== filters.sessionKey) continue;
    const agent: UsageAgent = session.agent === "pixie" ? "pixie" : "canvas";
    if ((filters.source === "canvas" || filters.source === "pixie") && filters.source !== agent) continue;
    const inRange = emptyBucket();
    let hasRequests = false;
    for (const record of session.records) {
      if (filters.source === "summary" && !record.summary) continue;
      const time = Date.parse(record.timestamp);
      if (!Number.isFinite(time)) continue;
      if (startMs !== null && time < startMs) continue;
      if (time >= endMs) continue;
      hasRequests = true;
      if (record.summary) {
        summaryRequests++;
        if (!record.summary.reported) unavailableSummaries++;
        summaryRows.push({
          id: record.entryId ?? `${session.path}:${record.timestamp}:${summaryRequests}`,
          timestamp: record.timestamp,
          sessionPath: session.path,
          sessionName: usageSessionName(session),
          ...(project.id !== USAGE_UNASSIGNED_PROJECT ? { project } : {}),
          model: record.model,
          ...record.summary,
          usage: record.usage,
          estimatedCost: estimatedCostOf(record),
        });
        addRecord(summaryUsage, record);
      }
      const dayKey = localDay(new Date(time));
      addRecord(inRange, record);
      addRecord(totals, record);
      if (dayKey === todayKey) addRecord(today, record);
      addRecord(bucketFor(byModel, record.model), record);
      addRecord(bucketFor(byDay, dayKey), record);
    }
    if (!hasRequests) continue;
    // Pixie's own sessions count toward their agent row, never toward the
    // project whose scan root swept them in: a shared custom sessionDir can
    // place them under a project's tree, but they are not project work.
    const agentEntry = byAgent.get(agent)!;
    mergeBucket(agentEntry.bucket, inRange);
    agentEntry.sessions++;
    let projectEntry = byProject.get(project.id);
    if (!projectEntry) {
      projectEntry = { project, bucket: emptyBucket(), sessions: 0 };
      byProject.set(project.id, projectEntry);
    }
    mergeBucket(projectEntry.bucket, inRange);
    projectEntry.sessions++;
    rows.push({
      key: usageSessionKey(session),
      id: session.id,
      path: session.path,
      ...(session.name ? { name: session.name } : {}),
      firstMessage: session.firstMessage,
      modified: session.modified,
      messageCount: session.messageCount,
      usage: inRange.amount,
      ...availability(inRange),
      estimatedCost: inRange.estimated,
      ...(session.project && agent === "canvas" ? { project: session.project } : {}),
      ...(session.agent ? { agent: session.agent } : {}),
    });
  }

  // One bucket per local day, never padding before the first day with
  // activity: fixed windows clamp to the user's history the way "all" does,
  // so a 30-day window over 20 days of sessions shows those 20 days. Gaps
  // between active days still render, days advance through calendar
  // arithmetic to stay on local midnight across DST transitions, and "all"
  // keeps only the most recent days under the cap.
  const earliest = byDay.size ? midnight(new Date(`${[...byDay.keys()].sort()[0]!}T00:00:00`)) : midnight(lastDay);
  const firstBucket = Math.max(
    startMs ?? Number.NEGATIVE_INFINITY,
    earliest,
    midnight(new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate() - (MAX_DAY_BUCKETS - 1))),
  );
  const days: UsageDayRow[] = [];
  const cursor = new Date(firstBucket);
  while (midnight(cursor) <= midnight(lastDay) && days.length < MAX_DAY_BUCKETS) {
    const key = localDay(cursor);
    const bucket = byDay.get(key);
    days.push({
      day: key,
      cost: bucket?.amount.cost ?? 0,
      estimatedCost: bucket?.estimated ?? 0,
      tokens: bucket ? usageTokens(bucket.amount) : 0,
      ...(bucket ? availability(bucket) : {}),
    });
    cursor.setDate(cursor.getDate() + 1);
  }

  return {
    generatedAt: now.toISOString(),
    range,
    choices,
    totals: totals.amount,
    ...availability(totals),
    estimatedCost: totals.estimated,
    today: today.amount,
    ...(availability(today).usageUnavailable ? { todayUsageUnavailable: true } : {}),
    sessionCount: rows.length,
    days,
    models: [...byModel]
      .map(([model, bucket]) => ({
        model,
        usage: bucket.amount,
        ...availability(bucket),
        estimatedCost: bucket.estimated,
      }))
      .filter((row) => row.usageUnavailable || usageTokens(row.usage) > 0 || row.usage.cost > 0)
      .sort((a, b) => b.usage.cost - a.usage.cost || usageTokens(b.usage) - usageTokens(a.usage)),
    projects: [...byProject.values()]
      .map(({ project, bucket, sessions }) => ({
        ...project,
        sessions,
        usage: bucket.amount,
        ...availability(bucket),
        estimatedCost: bucket.estimated,
      }))
      .sort((a, b) => b.usage.cost - a.usage.cost || usageTokens(b.usage) - usageTokens(a.usage)),
    agents: (["pixie", "canvas"] as const).map((agent) => {
      const { bucket, sessions } = byAgent.get(agent)!;
      return { agent, sessions, usage: bucket.amount, estimatedCost: bucket.estimated, ...availability(bucket) };
    }),
    sessions: rows.sort((a, b) => b.modified.localeCompare(a.modified)),
    summaries: {
      requests: summaryRequests,
      unavailable: unavailableSummaries,
      usage: summaryUsage.amount,
      estimatedCost: summaryUsage.estimated,
      records: summaryRows
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id))
        .slice(0, 200),
    },
  };
}

/** Usage that no single model reply owns (summaries, tool-side billing). */
const UNATTRIBUTED_USAGE_MODEL = "Tools/summaries";

/**
 * One billed event per assistant reply, auxiliary usage entry, and summary
 * generation, attributing each the way the SDK's own accounting does
 * (getUsageCostBreakdown): replies to their reporting model, everything else
 * into the shared tools bucket.
 */
export function usageRecordsOf(entries: RawSessionEntry[]): UsageRecord[] {
  const records: UsageRecord[] = [];
  const object = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  for (const entry of entries) {
    const message = object(entry.message);
    let model: string | undefined;
    let rawUsage: unknown;
    if (entry.type === "message" && message?.role === "assistant") {
      model = `${message.provider}/${message.responseModel ?? message.model}`;
      rawUsage = message.usage;
    } else if (entry.type === "usage") {
      model = `${entry.provider}/${entry.model}`;
      rawUsage = entry.usage;
    } else if (entry.type === "branch_summary" || entry.type === "compaction") {
      model = UNATTRIBUTED_USAGE_MODEL;
      rawUsage = entry.usage;
    } else if (entry.type === "message" && message?.role === "toolResult") {
      model = UNATTRIBUTED_USAGE_MODEL;
      rawUsage = message.usage;
    }
    const usage = object(rawUsage);
    if (!model || !usage) continue;
    const cost = typeof usage.cost === "number" ? usage.cost : object(usage.cost)?.total;
    records.push({
      timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "",
      model,
      usage: usageAmount(usage),
      source: typeof cost === "number" && Number.isFinite(cost) ? "actual" : "none",
      ...(typeof entry.id === "string" ? { entryId: entry.id } : {}),
    });
  }
  return records;
}
