import type {
  BranchMessage,
  GraphEdge,
  GraphNode,
  NodeFooterState,
  NodePromptOverride,
  RawSessionEntry,
  RuntimeState,
  SessionProjection,
  SessionSummary,
  SessionSnapshot,
  SessionHistoryWindow,
} from "./types.js";
import {
  GIT_BRANCH_CUSTOM_TYPE,
  NODE_FOOTER_CUSTOM_TYPE,
  PROMPT_DISPLAY_CUSTOM_TYPE,
  PROMPT_OVERRIDE_CUSTOM_TYPE,
} from "./types.js";
import { turnFileChanges } from "./file-changes.js";
import { isSessionImage } from "./images.js";
import { emptyAmount, sumAmount, usageRecordsOf } from "./usage.js";
import { readRunTiming, runDurations } from "./run-timing.js";

export function unavailableRuntime(): RuntimeState {
  return {
    available: false,
    model: null,
    thinkingLevel: "off",
    availableThinkingLevels: ["off"],
    isStreaming: false,
    isCompacting: false,
    isRetrying: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: true,
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    pendingMessageCount: 0,
  };
}

export function isSessionRunning(snapshot: SessionSnapshot): boolean {
  const runtime = snapshot.runtime;
  return (
    runtime?.available !== false &&
    Boolean(
      snapshot.graph?.runs.some((run) => run.status === "running") ||
      runtime?.isStreaming ||
      runtime?.isCompacting ||
      runtime?.isRetrying ||
      runtime?.pendingMessageCount,
    )
  );
}

/**
 * A pending optimistic user turn is delivered once a snapshot carries its text
 * as a user entry the send never saw. Matching only unseen entry ids keeps a
 * re-sent text from letting the older turn clear the newer pending one — the
 * shared invariant behind every chat surface's optimistic prompt.
 */
export function deliversPendingTurn(
  messages: ReadonlyArray<{ role: string; text: string; entryId: string }>,
  text: string,
  knownEntryIds: Iterable<string>,
): boolean {
  const known = knownEntryIds instanceof Set ? knownEntryIds : new Set(knownEntryIds);
  return messages.some((message) => message.role === "user" && message.text === text && !known.has(message.entryId));
}

const entryIndexes = new WeakMap<RawSessionEntry[], Map<string, RawSessionEntry>>();
export function sessionEntryIndex(entries: RawSessionEntry[]) {
  let index = entryIndexes.get(entries);
  if (!index || index.size !== entries.length) {
    index = new Map(entries.map((entry) => [entry.id, entry]));
    entryIndexes.set(entries, index);
  }
  return index;
}

const rec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
export function contentText(v: unknown): string {
  if (typeof v === "string") return v;
  if (!Array.isArray(v)) return "";
  return v
    .map((p) => {
      const r = rec(p);
      if (!r) return "";
      if (typeof r.text === "string") return r.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}
function thinkingText(v: unknown): string {
  if (!Array.isArray(v)) return "";
  return v
    .map((part) => rec(part)?.thinking)
    .filter((value): value is string => typeof value === "string")
    .join("\n");
}
export function withoutToolLabels(value: string): string {
  return value
    .split("\n")
    .filter((line) => !/^\s*Tool:\s*\S+\s*$/i.test(line))
    .join("\n")
    .trim();
}
function msg(e: RawSessionEntry) {
  return rec(e.message);
}
function images(e: RawSessionEntry) {
  const content = msg(e)?.content;
  return Array.isArray(content) ? content.filter(isSessionImage) : [];
}
function role(e: RawSessionEntry) {
  return String(msg(e)?.role ?? e.role ?? "");
}
function text(e: RawSessionEntry) {
  const m = msg(e);
  if (m) {
    const value = contentText(m.content);
    return m.role === "assistant" ? withoutToolLabels(value) : value;
  }
  if (e.type === "branch_summary" || e.type === "compaction") return String(e.summary ?? "");
  if (e.type === "bash_execution") return String(e.output ?? "");
  return contentText(e.content);
}
function promptDisplayState(entries: RawSessionEntry[]) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const markerIds = new Set<string>();
  const markerTexts = new Map<string, string | undefined>();
  const texts = new Map<string, string>();
  const owners = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== PROMPT_DISPLAY_CUSTOM_TYPE) continue;
    markerIds.add(entry.id);
    const data = rec(entry.data);
    if (typeof data?.text !== "string" && typeof data?.requestId !== "string" && typeof data?.label !== "string")
      continue;
    const displayText = typeof data.text === "string" ? data.text : undefined;
    markerTexts.set(entry.id, displayText);
    // Target-linked records remain readable for sessions written by the earlier post-run format.
    if (typeof data.targetId === "string") {
      const target = byId.get(data.targetId);
      if (target?.type === "message" && role(target) === "user") {
        if (displayText !== undefined) texts.set(data.targetId, displayText);
        owners.set(entry.id, data.targetId);
      }
    }
  }
  const nearestCache = new Map<string, string | undefined>();
  const nearestMarker = (start: string | null): string | undefined => {
    if (!start) return undefined;
    const path: string[] = [];
    const seen = new Set<string>();
    let cursor: string | null = start;
    let found: string | undefined;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      if (markerIds.has(cursor)) {
        found = cursor;
        break;
      }
      if (nearestCache.has(cursor)) {
        found = nearestCache.get(cursor);
        break;
      }
      path.push(cursor);
      cursor = byId.get(cursor)?.parentId ?? null;
    }
    for (const id of path) nearestCache.set(id, found);
    return found;
  };
  for (const entry of entries) {
    if (entry.type !== "message" || role(entry) !== "user" || texts.has(entry.id)) continue;
    const marker = nearestMarker(entry.parentId);
    if (!marker || !markerTexts.has(marker) || owners.has(marker)) continue;
    const displayText = markerTexts.get(marker);
    if (displayText !== undefined) texts.set(entry.id, displayText);
    owners.set(marker, entry.id);
  }
  return { texts, owners, markerIds };
}
export function promptDisplayTextMap(entries: RawSessionEntry[]) {
  return promptDisplayState(entries).texts;
}
/** Recent prompt texts, newest first, across every branch: the composer's
 * recall list. Older turns sit outside a snapshot window, so the main process
 * answers this from the full history. */
export function promptRecall(entries: RawSessionEntry[], limit = 200): string[] {
  const texts = promptDisplayTextMap(entries);
  const history: string[] = [];
  // Merged graph sources are stored branch-by-branch, not chronologically.
  const users = entries
    .filter((entry) => entry.type === "message" && (entry.message as { role?: string } | undefined)?.role === "user")
    .sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  for (let i = users.length - 1; i >= 0 && history.length < limit; i--) {
    const entry = users[i]!;
    const text = sessionEntryDisplayText(entry, texts).trim();
    if (text && text !== history.at(-1)) history.push(text);
  }
  return history;
}
export function needsPromptDisplayBoundary(entries: RawSessionEntry[], leafId: string | null) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  let cursor = leafId;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const entry = byId.get(cursor);
    if (!entry) return false;
    if (entry.type === "custom" && entry.customType === PROMPT_DISPLAY_CUSTOM_TYPE) {
      const data = rec(entry.data);
      return (
        (typeof data?.text === "string" || typeof data?.requestId === "string") && typeof data.targetId !== "string"
      );
    }
    // Reaching a user proves any older marker already acquired its owner.
    if (entry.type === "message" && role(entry) === "user") return false;
    cursor = entry.parentId;
  }
  return false;
}
export function sessionEntryDisplayText(e: RawSessionEntry, prompts: Map<string, string>) {
  if (role(e) !== "user") return text(e);
  const display = prompts.get(e.id);
  if (display !== undefined) return display;
  const content = text(e);
  const skill = content.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
  return skill ? `/skill:${skill[1]}${skill[4]?.trim() ? ` ${skill[4].trim()}` : ""}` : content;
}
function tool(e: RawSessionEntry) {
  const n = msg(e)?.toolName ?? e.toolName;
  return typeof n === "string" ? n : undefined;
}
function toolInput(v: unknown): string {
  if (typeof v === "string") return v;
  const args = rec(v);
  for (const key of ["command", "path", "query", "pattern", "url"]) {
    if (typeof args?.[key] === "string") return args[key];
  }
  return v === undefined ? "" : JSON.stringify(v);
}
function calls(e: RawSessionEntry) {
  const c = msg(e)?.content;
  return (Array.isArray(c) ? c.filter((x) => rec(x)?.type === "toolCall").length : 0) + nestedCalls(e).length;
}
function nestedCalls(e: RawSessionEntry): NonNullable<BranchMessage["nestedCalls"]> {
  const calls = rec(msg(e)?.nestedCalls)?.calls;
  if (!Array.isArray(calls)) return [];
  return calls.flatMap((value) => {
    const call = rec(value);
    if (!call || typeof call.id !== "string" || typeof call.name !== "string") return [];
    return [
      {
        id: call.id,
        name: call.name,
        input: toolInput(call.arguments),
        status: String(call.status),
        ...(typeof call.durationMs === "number" && Number.isFinite(call.durationMs) && call.durationMs >= 0
          ? { durationMs: call.durationMs }
          : {}),
        ...(typeof call.error === "string" ? { error: call.error } : {}),
      },
    ];
  });
}
function error(e: RawSessionEntry) {
  const m = msg(e);
  return m?.isError === true || e.isError === true || m?.stopReason === "error";
}
function errorMessageText(e: RawSessionEntry) {
  if (!error(e)) return undefined;
  const value = msg(e)?.errorMessage;
  return typeof value === "string" && value.trim() ? value : undefined;
}
/** Searchable text of one raw entry: prompt/reply prose plus the tool name. */
export function entrySearchText(e: RawSessionEntry, prompts?: Map<string, string>): string {
  const value = prompts ? sessionEntryDisplayText(e, prompts) : text(e);
  const name = tool(e);
  return name ? `${value}\n${name}` : value;
}
export function modelForContinuation(footer?: NodeFooterState) {
  return footer?.model?.provider ? footer.model : footer?.inheritedModel;
}
// Effective settings at a position in the tree: the runtime resolves model/thinking
// from the last change entries on the root chain, so turns must inherit the same
// values before their settled footer entry is appended (and when it never lands on
// failed or aborted turns).
interface SettingsState {
  model: NodeFooterState["model"];
  thinkingLevel: string;
}
function applySettingEntry(entry: RawSessionEntry, state: SettingsState) {
  if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
    state.thinkingLevel = entry.thinkingLevel;
    return;
  }
  const message = entry.type === "message" ? msg(entry) : undefined;
  const assistant = message?.role === "assistant" ? message : undefined;
  if (!assistant && entry.type !== "model_change") return;
  const id = assistant ? assistant.model : entry.modelId;
  if (typeof id !== "string" || !id) return;
  const provider = (assistant ?? entry).provider;
  if (typeof provider !== "string" || !provider.trim()) return assistant ? { provider: "", id } : undefined;
  if (state.model?.provider !== provider || state.model.id !== id) state.model = { provider, id };
  return state.model;
}
function footerState(path: RawSessionEntry[], inherited?: SettingsState): NodeFooterState | undefined {
  const state: SettingsState = {
    model: inherited?.model ?? null,
    thinkingLevel: inherited?.thinkingLevel ?? "off",
  };
  let model = state.model;
  let contextUsage: NodeFooterState["contextUsage"];
  let saved = false;
  for (const entry of path) {
    if (entry.type === "custom" && entry.customType === NODE_FOOTER_CUSTOM_TYPE) {
      const data = rec(entry.data);
      const usage = rec(data?.contextUsage);
      const savedModel = rec(data?.model);
      if (usage && typeof usage.contextWindow === "number") {
        contextUsage = {
          tokens: typeof usage.tokens === "number" ? usage.tokens : null,
          contextWindow: usage.contextWindow,
          percent: typeof usage.percent === "number" ? usage.percent : null,
        };
      }
      if (savedModel) {
        const id = typeof savedModel.id === "string" ? savedModel.id : "";
        const name = typeof savedModel.name === "string" ? savedModel.name : "";
        if (typeof savedModel.provider !== "string" || !savedModel.provider.trim()) {
          if (id || name) model = { provider: "", id, ...(name ? { name } : {}) };
        } else if (id) {
          model = savedModel as unknown as NonNullable<NodeFooterState["model"]>;
          state.model = model;
        }
      }
      if (typeof data?.thinkingLevel === "string") state.thinkingLevel = data.thinkingLevel;
      saved = true;
    } else if (!saved) {
      model = applySettingEntry(entry, state) ?? model;
    }
  }
  if (!saved && !model) return;
  return {
    contextUsage,
    model,
    thinkingLevel: state.thinkingLevel,
    ...(!model?.provider && state.model ? { inheritedModel: state.model } : {}),
  };
}
const clip = (s: string, n: number) => {
  const c = s.replace(/\s+/g, " ").trim();
  return c.length > n ? `${c.slice(0, n - 1)}…` : c;
};
export const clipText = clip;
function turnMetrics(entries: RawSessionEntry[], user: RawSessionEntry): GraphNode["metrics"] {
  const records = usageRecordsOf(entries);
  const usage = emptyAmount();
  const costs: Record<string, number | null> = Object.create(null);
  for (const record of records) {
    sumAmount(usage, record.usage);
    const provider = record.model.split("/")[0]!;
    costs[provider] =
      record.source === "none" || costs[provider] === null ? null : (costs[provider] ?? 0) + record.usage.cost;
  }
  const footer = [...entries]
    .reverse()
    .find((entry) => entry.type === "custom" && entry.customType === NODE_FOOTER_CUSTOM_TYPE);
  const timing = readRunTiming(rec(footer?.data)?.timing);
  const elapsed = footer ? Date.parse(footer.timestamp) - Date.parse(user.timestamp) : NaN;
  return {
    ...(records.length ? { usage, costs } : {}),
    ...(Number.isFinite(elapsed) && elapsed >= 0 ? { durationMs: elapsed } : {}),
    ...(timing ? { ...timing, ...runDurations(timing, Date.parse(footer!.timestamp)) } : {}),
  };
}
function branchEntries(byId: Map<string, RawSessionEntry>, leaf: string | null) {
  const out: RawSessionEntry[] = [];
  const seen = new Set<string>();
  let e = leaf ? byId.get(leaf) : undefined;
  while (e && !seen.has(e.id)) {
    seen.add(e.id);
    out.push(e);
    e = e.parentId ? byId.get(e.parentId) : undefined;
  }
  return out.reverse();
}
function branch(byId: Map<string, RawSessionEntry>, leaf: string | null) {
  return branchEntries(byId, leaf).map((e) => e.id);
}
/** A graph node is the turn a user message opens; its id names that entry. */
export const turnNodeId = (userEntry: string) => `turn:${userEntry}`;
/** The entry a node id names; an id that is not a turn's passes through. */
export const userEntryOf = (nodeId: string) => nodeId.replace(/^turn:/, "");
export function projectSession(entries: RawSessionEntry[], leafId: string | null): SessionProjection {
  return sessionProjectionCursor(entries, leafId).projection;
}

/** Branch cards and the archive need the tree, but never render the entire chat. */
export function projectSessionGraph(entries: RawSessionEntry[]): SessionProjection {
  return sessionProjectionCursor(entries, entries.at(-1)?.id ?? null, false).projection;
}

/** Full rebuild and append share the node and message builders. Published arrays
 * are never mutated: a consumer can keep an earlier snapshot across appends. */
export function sessionProjectionCursor(entries: RawSessionEntry[], leafId: string | null, includeMessages = true) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const entryOrder = new Map(entries.map((entry, index) => [entry.id, index]));
  const promptDisplays = promptDisplayState(entries);
  const promptTexts = promptDisplays.texts;
  const labels = new Map<string, string>();
  for (const [markerId, targetId] of promptDisplays.owners) {
    const label = rec(byId.get(markerId)?.data)?.label;
    if (typeof label === "string" && label.trim()) labels.set(targetId, label.trim());
  }
  for (const entry of entries)
    if (entry.type === "label" && typeof entry.targetId === "string") {
      if (typeof entry.label === "string" && entry.label.trim()) labels.set(entry.targetId, entry.label.trim());
      else labels.delete(entry.targetId);
    }
  const toolInputs = new Map<string, string>();
  if (includeMessages)
    for (const entry of entries) {
      const content = msg(entry)?.content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        const call = rec(part);
        if (call?.type === "toolCall" && typeof call.id === "string")
          toolInputs.set(call.id, toolInput(call.arguments));
      }
    }
  // Prompt display metadata may sit between the Git record and user message,
  // so resolve the nearest branch record through ancestry instead of assuming
  // it is the direct parent.
  const gitHeads = new Map<string, { gitBranch: string; gitCommit?: string }>();
  for (const entry of entries) {
    const data = rec(entry.data);
    if (
      entry.type === "custom" &&
      entry.customType === GIT_BRANCH_CUSTOM_TYPE &&
      typeof data?.branch === "string" &&
      data.branch
    )
      gitHeads.set(entry.id, {
        gitBranch: data.branch,
        ...(typeof data.commit === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(data.commit)
          ? { gitCommit: data.commit }
          : {}),
      });
  }
  const gitHeadOf = (start: string | null) => {
    const seen = new Set<string>();
    let cursor = start;
    // Only PiX prompt-display records may separate the Git record from its
    // user message. Do not inherit an older turn's Git record through normal
    // conversation ancestry.
    while (cursor && promptDisplays.markerIds.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      cursor = byId.get(cursor)?.parentId ?? null;
    }
    return cursor ? gitHeads.get(cursor) : undefined;
  };
  const owners = new Map<string, string>();
  const ownedEntries = new Map<string, RawSessionEntry[]>();
  const contexts = new Map<string | null, { owner: string | null; depth: number; settings: SettingsState }>();
  contexts.set(null, { owner: null, depth: -1, settings: { model: null, thinkingLevel: "off" } });
  // Override records resolve by ancestry: the nearest `pix.prompt-override`
  // entry above a node is what that turn ran under, so forks inherit it.
  const overrides = new Map<string, NodePromptOverride | null>();
  for (const entry of entries)
    if (entry.type === "custom" && entry.customType === PROMPT_OVERRIDE_CUSTOM_TYPE) {
      const data = rec(entry.data);
      const mode = data?.mode;
      // Malformed records are skipped, not treated as off: ancestry keeps looking up.
      if (data?.off === true) overrides.set(entry.id, null);
      else if (
        (mode === "append" || mode === "replace" || mode === "strict") &&
        typeof data?.name === "string" &&
        typeof data?.text === "string" &&
        data.text.trim()
      )
        overrides.set(entry.id, { mode, name: data.name });
    }
  const overrideCache = new Map<string | null, NodePromptOverride | null | undefined>();
  overrideCache.set(null, undefined);
  const overrideOf = (id: string | null): NodePromptOverride | null | undefined => {
    const path: RawSessionEntry[] = [];
    const seen = new Set<string>();
    let cursor = id;
    while (cursor && !overrideCache.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      const entry = byId.get(cursor);
      if (!entry) break;
      path.push(entry);
      cursor = entry.parentId;
    }
    let value = overrideCache.get(cursor);
    // Ancestors resolve before descendants: reverse the leaf→root walk so an
    // override record propagates down to every entry below it.
    for (const entry of path.reverse()) {
      if (overrides.has(entry.id)) value = overrides.get(entry.id)!;
      overrideCache.set(entry.id, value);
    }
    return overrideCache.has(id) ? overrideCache.get(id) : undefined;
  };
  // Resolve each ancestor once, including records supplied out of file order.
  const context = (id: string | null) => {
    const path: RawSessionEntry[] = [];
    const seen = new Set<string>();
    let cursor = id;
    while (cursor && !contexts.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      const entry = byId.get(cursor);
      if (!entry) break;
      path.push(entry);
      cursor = entry.parentId;
    }
    let value = contexts.get(cursor) ?? contexts.get(null)!;
    for (const entry of path.reverse()) {
      const user = entry.type === "message" && role(entry) === "user";
      const settings = { ...value.settings };
      applySettingEntry(entry, settings);
      value = { owner: user ? entry.id : value.owner, depth: value.depth + (user ? 1 : 0), settings };
      contexts.set(entry.id, value);
    }
    return contexts.get(id) ?? contexts.get(null)!;
  };
  for (const e of entries) {
    // Override records live between turns: they belong to no turn, so a turn's
    // leafEntryId never reaches past its own reply to the record — forking a
    // node then copies its conversation without the persona switches that
    // landed after it, while the ancestry still resolves them.
    if (overrides.has(e.id) || promptDisplays.markerIds.has(e.id)) continue;
    const o = context(e.id).owner;
    if (!o) continue;
    owners.set(e.id, o);
    const group = ownedEntries.get(o) ?? [];
    group.push(e);
    ownedEntries.set(o, group);
  }
  // Display records are interturn metadata but travel with their target turn
  // for branch export, CLI rendering, and deletion.
  for (const [markerId, targetId] of promptDisplays.owners) {
    const marker = byId.get(markerId);
    if (!marker) continue;
    owners.set(markerId, targetId);
    const group = ownedEntries.get(targetId) ?? [];
    group.push(marker);
    group.sort((a, b) => (entryOrder.get(a.id) ?? 0) - (entryOrder.get(b.id) ?? 0));
    ownedEntries.set(targetId, group);
  }
  const users = entries.filter((e) => e.type === "message" && role(e) === "user");
  const nodeFor = (e: RawSessionEntry): GraphNode => {
    const owned = ownedEntries.get(e.id) ?? [];
    const leafEntryId = owned.at(-1)?.id ?? e.id;
    const finalAssistantReply = owned.filter((x) => x.type === "message" && role(x) === "assistant").at(-1);
    const gitHead = gitHeadOf(e.parentId);
    const promptOverride = overrideOf(e.parentId) ?? undefined;
    return {
      id: turnNodeId(e.id),
      userEntryId: e.id,
      ...(labels.has(e.id) ? { label: labels.get(e.id) } : {}),
      ...(gitHead ?? {}),
      ...(promptOverride ? { promptOverride } : {}),
      parentId: ((p) => (p ? turnNodeId(p) : null))(context(e.parentId).owner),
      title:
        clip(sessionEntryDisplayText(e, promptTexts), 58) ||
        (images(e).length ? `🖼 × ${images(e).length}` : "Untitled prompt"),
      ...(images(e).length ? { imageCount: images(e).length } : {}),
      preview: clip(
        owned
          .filter((x) => role(x) === "assistant")
          .map(text)
          .filter(Boolean)
          .join(" "),
        150,
      ),
      timestamp: e.timestamp,
      rawEntryIds: owned.map((x) => x.id),
      leafEntryId,
      toolCallCount: owned.reduce((n, x) => n + calls(x), 0),
      hasError: finalAssistantReply ? error(finalAssistantReply) : false,
      depth: context(e.id).depth,
      footer: footerState(owned, context(e.parentId).settings),
      metrics: turnMetrics(owned, e),
      fileChanges: turnFileChanges(owned),
    };
  };
  const nodes = users.map(nodeFor);
  const edges: GraphEdge[] = nodes
    .filter((n) => n.parentId)
    .map((n) => ({
      id: `${n.parentId}->${n.id}`,
      source: n.parentId!,
      target: n.id,
    }));
  const activeBranchEntryIds = branch(byId, leafId);
  const activeBranchNodeIds: string[] = [];
  for (const id of activeBranchEntryIds) {
    const o = owners.get(id);
    const t = o ? turnNodeId(o) : nodes.length === 1 ? nodes[0]!.id : null;
    if (t && activeBranchNodeIds.at(-1) !== t) activeBranchNodeIds.push(t);
  }
  const messages: BranchMessage[] = [];
  const resultCalls = new Set<string>();
  const projectMessage = (e: RawSessionEntry, messages: BranchMessage[]) => {
    const id = e.id;
    const r = role(e);
    if (r === "toolResult" || r === "tool") resultCalls.add(String(msg(e)?.toolCallId ?? ""));
    const o = owners.get(id);
    const turnId = o ? turnNodeId(o) : (nodes[0]?.id ?? turnNodeId(e.id));
    const durationMs = msg(e)?.durationMs;
    if (e.type === "message" && (r === "user" || r === "assistant"))
      messages.push({
        entryId: id,
        turnId,
        role: r as "user" | "assistant",
        text: sessionEntryDisplayText(e, promptTexts),
        ...(images(e).length ? { images: images(e) } : {}),
        thinking: r === "assistant" ? thinkingText(msg(e)?.content) : undefined,
        timestamp: e.timestamp,
        isError: r === "assistant" ? error(e) || undefined : undefined,
        errorMessage: r === "assistant" ? errorMessageText(e) : undefined,
      });
    else if ((e.type === "message" && (r === "toolResult" || r === "tool")) || e.type === "bash_execution")
      messages.push({
        entryId: id,
        turnId,
        role: "tool",
        text: text(e),
        ...(images(e).length ? { images: images(e) } : {}),
        ...(nestedCalls(e).length
          ? { nestedCalls: nestedCalls(e), nestedCallsComplete: rec(msg(e)?.nestedCalls)?.complete === true }
          : {}),
        timestamp: e.timestamp,
        toolName: tool(e),
        ...(typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {}),
        toolInput:
          e.type === "bash_execution" ? toolInput(e.command) : toolInputs.get(String(msg(e)?.toolCallId ?? "")),
        isError: error(e),
      });
    else if (["branch_summary", "compaction", "custom_message"].includes(e.type) && text(e))
      messages.push({
        entryId: id,
        turnId,
        role: "system",
        text: text(e),
        timestamp: e.timestamp,
        ...(e.type === "compaction"
          ? {
              compaction: {
                status: "complete" as const,
                entryTimestamp: e.timestamp,
                ...(typeof e.tokensBefore === "number" ? { tokensBefore: e.tokensBefore } : {}),
              },
            }
          : {}),
      });
  };
  if (includeMessages) {
    for (const id of activeBranchEntryIds) projectMessage(byId.get(id)!, messages);
    // Context edits are branch-local and last-write-wins. Compaction drops the
    // older prefix (including its edits); paged history may start after that boundary.
    // The kept range follows the SDK's buildContextEntries(): it starts at the
    // latest compaction's firstKeptEntryId only when that entry sits earlier on
    // this branch; otherwise (off-branch, or the compaction itself) nothing
    // precedes the compaction. Only the latest compaction reaches the model, so
    // older compactions retained inside its kept range are excluded too.
    const path = activeBranchEntryIds.map((id) => byId.get(id)!);
    const compaction = [...path].reverse().find((entry) => entry.type === "compaction");
    const compactionIndex = compaction ? path.indexOf(compaction) : -1;
    const firstKept = compaction ? activeBranchEntryIds.indexOf(String(compaction.firstKeptEntryId)) : -1;
    const keptFrom = compaction ? (firstKept >= 0 && firstKept < compactionIndex ? firstKept : compactionIndex) : 0;
    const kept = new Set(activeBranchEntryIds.slice(keptFrom));
    const superseded = new Set(
      path
        .slice(keptFrom, compactionIndex)
        .filter((entry) => entry.type === "compaction")
        .map((entry) => entry.id),
    );
    const edits = new Map<string, NonNullable<BranchMessage["contextStatus"]>>();
    for (const entry of path.slice(keptFrom)) {
      if (entry.type === "context_edit" && typeof entry.targetId === "string" && kept.has(entry.targetId))
        edits.set(entry.targetId, entry.replacement === null ? "excluded" : "modified");
    }
    for (const message of messages) {
      const status =
        !kept.has(message.entryId) || superseded.has(message.entryId) ? "excluded" : edits.get(message.entryId);
      if (status) message.contextStatus = status;
    }
  }
  let projection: SessionProjection = {
    nodes,
    edges,
    activeBranchNodeIds,
    activeBranchEntryIds,
    messages,
    leafId,
    activeNodeId: activeBranchNodeIds.at(-1) ?? nodes.at(-1)?.id ?? null,
    ...(overrideOf(leafId) !== undefined ? { activePromptOverride: overrideOf(leafId)! } : {}),
  };
  // Check the prefix once at construction; accepted appends below cannot introduce a dangling reference.
  const closedHistory =
    includeMessages &&
    byId.size === entries.length &&
    entries.every(
      (e) =>
        (!e.parentId || byId.has(e.parentId)) &&
        (e.type !== "context_edit" || byId.has(String(e.targetId))) &&
        (e.type !== "compaction" || byId.has(String(e.firstKeptEntryId))),
    );
  return {
    get projection() {
      return projection;
    },
    byId,
    append(entry: RawSessionEntry) {
      // A branch move or a retroactive record needs the full ownership pass.
      const priorOwner = entry.parentId && owners.get(entry.parentId);
      const user = role(entry) === "user";
      if (
        !priorOwner ||
        priorOwner !== projection.nodes.at(-1)?.userEntryId ||
        priorOwner !== context(entry.parentId).owner ||
        projection.activeNodeId !== turnNodeId(priorOwner) ||
        entry.parentId !== projection.leafId ||
        byId.has(entry.id) ||
        entry.type !== "message" ||
        (user && (nodes.length < 2 || promptDisplays.markerIds.size))
      )
        return false;
      if (!closedHistory) return false;
      const content = msg(entry)?.content;
      if (Array.isArray(content)) {
        const calls = content.map(rec).filter((call) => call?.type === "toolCall" && typeof call.id === "string");
        // A later call can supply (or replace) the input of an earlier tool result.
        if (calls.some((call) => resultCalls.has(String(call?.id)))) return false;
        for (const call of calls) if (call) toolInputs.set(String(call.id), toolInput(call.arguments));
      }
      byId.set(entry.id, entry);
      const owner = user ? entry.id : priorOwner;
      owners.set(entry.id, owner);
      if (user) ownedEntries.set(owner, [entry]);
      else ownedEntries.get(owner)!.push(entry);
      const node = nodeFor(byId.get(owner)!);
      const tail: BranchMessage[] = [];
      projectMessage(entry, tail);
      const nextNodes = projection.nodes.slice();
      if (user) nextNodes.push(node);
      else nextNodes[nextNodes.length - 1] = node;
      projection = {
        ...projection,
        nodes: nextNodes,
        ...(user
          ? {
              edges: projection.edges.concat({
                id: `${node.parentId}->${node.id}`,
                source: node.parentId!,
                target: node.id,
              }),
              activeNodeId: node.id,
              activeBranchNodeIds: projection.activeBranchNodeIds.concat(node.id),
            }
          : {}),
        activeBranchEntryIds: projection.activeBranchEntryIds.concat(entry.id),
        messages: projection.messages.concat(tail),
        leafId: entry.id,
      };
      return true;
    },
  };
}
export function entryAnchorForNode(p: SessionProjection, nodeId: string) {
  const n = p.nodes.find((x) => x.id === nodeId);
  if (!n) return null;
  const ids = new Set(n.rawEntryIds);
  for (let i = p.activeBranchEntryIds.length - 1; i >= 0; i--) {
    const id = p.activeBranchEntryIds[i];
    if (id && ids.has(id)) return id;
  }
  return n.leafEntryId;
}
/** Conversation turns a snapshot carries. The branch panel's first page is 40
 * turns, so the window opens fully rendered without a follow-up fetch. */
export const SNAPSHOT_TURN_LIMIT = 40;
/** Byte ceiling for one wire window. Measured on real sessions, serializing a
 * window costs about 4ms/MB, so this keeps the wire work near 40ms per request
 * and lets a median session cross whole; larger ones page from here. */
export const SNAPSHOT_WINDOW_BYTES = 4 << 20;

/** A history window ships tool metadata only as far as anything renders it.
 * A workspace accessibility dump is hundreds of kilobytes per turn and has no
 * reader on the wire, so each field is capped instead of dominating the window. */
const MAX_DETAIL_FIELD_BYTES = 64 << 10;
const wireEntries = new WeakMap<RawSessionEntry, { entry: RawSessionEntry; bytes: number }>();
/** The wire copy of one entry, with its serialized size: snapshots recount the
 * window on every notify, and re-stringifying a megabyte tool result each
 * time would dominate them. */
function wireEntry(entry: RawSessionEntry, cache: typeof wireEntries): { entry: RawSessionEntry; bytes: number } {
  const cached = cache.get(entry);
  if (cached) return cached;
  const details = (entry.message as { details?: unknown } | undefined)?.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    const whole = { entry, bytes: JSON.stringify(entry).length };
    cache.set(entry, whole);
    return whole;
  }
  let changed = false;
  const trimmed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details as Record<string, unknown>)) {
    if (typeof value === "string") {
      if (value.length > MAX_DETAIL_FIELD_BYTES) {
        // Keep both ends: a tool log's outcome sits at its tail, its context
        // at its head — the unreadable middle is what gets dropped.
        const head = MAX_DETAIL_FIELD_BYTES >> 1,
          tail = MAX_DETAIL_FIELD_BYTES - head;
        const omitted = value.length - MAX_DETAIL_FIELD_BYTES;
        trimmed[key] =
          `${value.slice(0, head)}\n… (${omitted} characters omitted for display) …\n${value.slice(-tail)}`;
        changed = true;
      } else trimmed[key] = value;
      continue;
    }
    // Structured tool data (accessibility trees, DOM dumps) is machine payload:
    // keep it while it is small, otherwise leave it out of the window entirely.
    if ((JSON.stringify(value)?.length ?? 0) > MAX_DETAIL_FIELD_BYTES) changed = true;
    else trimmed[key] = value;
  }
  if (!changed) {
    const whole = { entry, bytes: JSON.stringify(entry).length };
    cache.set(entry, whole);
    return whole;
  }
  const copy = { ...entry, message: { ...(entry.message as object), details: trimmed } } as RawSessionEntry;
  const whole = { entry: copy, bytes: JSON.stringify(copy).length };
  cache.set(entry, whole);
  return whole;
}

/** Never merge a page from a replacement history, even if entry IDs overlap. */
export function validateHistoryWindow(page: SessionHistoryWindow, session: string, epoch?: string): void {
  if ((page.session !== undefined && page.session !== session) || (page.epoch !== undefined && page.epoch !== epoch))
    throw new Error("Session changed; reopen the session");
}

/**
 * The last `limit` complete turns of the root-to-leaf path ending at `leafId`
 * (or the newest entry). Shared by snapshot payloads and window fetches so
 * both agree on where a turn boundary falls.
 */
export function windowEntries(
  entries: RawSessionEntry[],
  leafId: string | null,
  limit: number,
  byteLimit = Number.POSITIVE_INFINITY,
  index = sessionEntryIndex(entries),
  cache = wireEntries,
): { entries: RawSessionEntry[]; hasEarlier: boolean } {
  const path: RawSessionEntry[] = [];
  const seen = new Set<string>();
  let entry = leafId ? index.get(leafId) : entries.at(-1);
  let turns = 0,
    cut = 0,
    hasEarlier = false,
    bytes = 0,
    promptPrefix = false;
  while (entry && !seen.has(entry.id)) {
    seen.add(entry.id);
    const shipped = wireEntry(entry, cache);
    path.push(shipped.entry);
    bytes += shipped.bytes;
    // Pre-prompt compactions and image display markers belong with the
    // retained user turn, without admitting the previous turn's messages.
    if (
      promptPrefix &&
      (entry.type === "compaction" || (entry.type === "custom" && entry.customType === PROMPT_DISPLAY_CUSTOM_TYPE))
    )
      cut = path.length;
    if (entry.type === "message") promptPrefix = false;
    if (entry.type === "message" && (entry.message as { role?: string })?.role === "user") {
      // At least one complete turn always ships; beyond that, either limit bounds the window.
      if (turns >= limit || (bytes > byteLimit && turns >= 1)) {
        hasEarlier = true;
        break;
      }
      turns++;
      cut = path.length;
      promptPrefix = true;
    }
    entry = entry.parentId ? index.get(entry.parentId) : undefined;
  }
  // Keep complete turns; never parse text in the older prefix merely to
  // decide whether the "load earlier" affordance should exist.
  return { entries: (hasEarlier ? path.slice(0, cut) : path).reverse(), hasEarlier };
}

// Per-node text blobs are built once per (projection, entries) pair; every
// search afterwards is a substring scan. Shared so the main process serves
// graph search over the full merged history the renderer no longer holds.
const graphBlobCache = new WeakMap<SessionProjection, { entries: RawSessionEntry[]; blobs: string[] }>();

export function graphNodeBlobs(projection: SessionProjection, entries: RawSessionEntry[]): string[] {
  const cached = graphBlobCache.get(projection);
  if (cached && cached.entries === entries) return cached.blobs;
  const index = sessionEntryIndex(entries);
  const promptTexts = promptDisplayTextMap(entries);
  const blobs = projection.nodes.map((node) =>
    [
      node.title,
      node.label,
      ...node.rawEntryIds.flatMap((id) => index.get(id) ?? []).map((entry) => entrySearchText(entry, promptTexts)),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  graphBlobCache.set(projection, { entries, blobs });
  return blobs;
}

export function searchGraphNodeIds(projection: SessionProjection, entries: RawSessionEntry[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const blobs = graphNodeBlobs(projection, entries);
  return projection.nodes.filter((_, i) => blobs[i]!.toLowerCase().includes(needle)).map((node) => node.id);
}

export function parseSessionJsonl(raw: string) {
  const all = raw
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((line, i) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new Error(`Invalid JSON on line ${i + 1}`);
      }
    });
  return {
    header: all.find((x) => x.type === "session") ?? null,
    entries: all.filter((x) => x.type !== "session") as RawSessionEntry[],
  };
}
export function sessionMessageSummary(entries: RawSessionEntry[]) {
  const name = [...entries].reverse().find((e) => e.type === "session_info")?.name;
  const first = entries.find((e) => e.type === "message" && role(e) === "user");
  const promptTexts = promptDisplayTextMap(entries);
  return {
    name: typeof name === "string" && name.trim() ? name.trim() : undefined,
    messageCount: entries.filter((e) => e.type === "message").length,
    firstMessage: clip(first ? sessionEntryDisplayText(first, promptTexts) : "", 120) || "(no user message)",
  };
}
export function summarizeSession(
  path: string,
  header: Record<string, unknown> | null,
  entries: RawSessionEntry[],
  modified: string,
  summary = sessionMessageSummary(entries),
): SessionSummary {
  return {
    id: String(header?.id ?? path),
    path,
    ...summary,
    cwd: String(header?.cwd ?? ""),
    created: String(header?.timestamp ?? entries[0]?.timestamp ?? modified),
    modified,
  };
}
