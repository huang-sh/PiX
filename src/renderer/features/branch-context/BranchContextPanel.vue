<script setup lang="ts">
import { ChevronDown, ChevronUp, LoaderCircle, MessageSquare, MessageSquarePlus, Square, X } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { promptRecall, sessionEntryIndex, withoutToolLabels } from "../../../shared/session";
import type { AgentActivity, BranchMessage, PromptImage, RuntimeModel } from "../../../shared/types";
import type { CompactionRecord } from "../../../shared/run-timing";
import MessageImages from "../../components/MessageImages.vue";
import CopyButton from "../../components/CopyButton.vue";
import GitBranchPicker from "../../components/GitBranchPicker.vue";
import BranchHistory, { type HistoryTurn as Turn } from "./BranchHistory.vue";
import LiveActivity from "./LiveActivity.vue";
import PromptComposer from "../../components/PromptComposer.vue";
import { useDraftSubmit } from "../../composables/useDraftSubmit";
import type { ComposerDraft } from "../../lib/composer-submission";
import { useLayoutStore } from "../../stores/layout";
import { useNoticeStore } from "../../stores/notice";
import { useSettingsStore } from "../../stores/settings";
import { useSessionStore } from "../../stores/session";

// A pinned column binds every view to one node; the primary column (no nodeId)
// keeps following the graph selection.
const props = defineProps<{ nodeId?: string | null }>();
const session = useSessionStore();
const layout = useLayoutStore();
const notice = useNoticeStore();
const settings = useSettingsStore();
const panelNodeId = computed(() => {
  const pending =
    props.nodeId &&
    session.currentPendingPrompts.find(
      (prompt) =>
        prompt.columnId === props.nodeId && prompt.columnDraft === layout.chatColumnComposers[props.nodeId!]?.draft,
    );
  const run = pending && session.current?.graph?.runs.find((run) => run.requestId === pending.requestId);
  return (
    (run && run.status === "running" ? (run.nodeId ?? `pending:${run.runId}`) : undefined) ??
    props.nodeId ??
    session.focusedNode ??
    session.current?.projection.activeNodeId ??
    null
  );
});
const panelNode = computed(() => session.nodeFor(panelNodeId.value));
const selectedRun = computed(() => session.runFor(panelNodeId.value));
// Composer recall list: the session's user prompts, newest first, with
// consecutive duplicates collapsed. Session-wide so a fork can recall the
// latest phrasing even when another branch sent it.
const promptHistory = computed(() =>
  session.promptRecall.length ? session.promptRecall : promptRecall(session.current?.entries ?? []),
);
const liveCompactions = computed<CompactionRecord[] | undefined>(() => {
  const run = selectedRun.value;
  if (run?.status !== "running") return undefined;
  const timing = run.runtime?.timing;
  if (timing && (!run.pending?.timestamp || run.pending.timestamp === timing.startedAt)) return timing.compactions;
  return run.runtime?.isCompacting ? [{ status: "running" }] : undefined;
});
// Every branch's store updates immediately; only the visible view is frame-paced.
const latestActivity = computed(() => (layout.chatCollapsed ? undefined : session.activityFor(panelNodeId.value)));
const activity = shallowRef<AgentActivity>();
let activityFrame: number | undefined;
const { submitDraft } = useDraftSubmit();
const { t } = useI18n();
const scroll = ref<HTMLElement>();
const content = ref<HTMLElement>();
const followingOutput = ref(true);
const expandedProcesses = ref(new Set<string>());
const visibleTurnCount = ref(40);
/** Turns rendered per chunk on first mount, with two frames between chunks. */
const WINDOW_MOUNT_CHUNK = 8;
let firstSelection = true;
let windowMountTarget = 0;
function growWindowTo(version: number, target: number) {
  if (visibleTurnCount.value >= target) return;
  // Two frames per chunk leave the intervening frame for other panels' follow
  // pins and input under the growth load.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (version !== viewVersion || visibleTurnCount.value >= target) return;
      const root = scroll.value;
      const height = root?.scrollHeight ?? 0;
      // A user-driven load-earlier may already have widened the window.
      visibleTurnCount.value = Math.min(target, visibleTurnCount.value + WINDOW_MOUNT_CHUNK);
      void nextTick(() => {
        if (version !== viewVersion) return;
        const node = scroll.value;
        // The chunk prepended above shifts everything down by its height;
        // compensate before the frame paints so the reader — following or
        // not — sees the same content, then let the follow frame settle any
        // remainder.
        if (node) {
          // Only growth may be compensated: a concurrent content swap can
          // shrink the transcript between the two measurements, and a negative
          // adjustment would clamp a following reader to the top.
          const delta = node.scrollHeight - height;
          if (followingOutput.value) node.scrollTop = node.scrollHeight;
          else if (delta > 0) node.scrollTop += delta;
          lastScrollTop = node.scrollTop;
        }
        scrollLatest();
        growWindowTo(version, target);
        pageIfUnfilled();
      });
    }),
  );
}
// Older turns may be fetched from the main process on demand; the button says so.
const loadingEarlier = ref(false);
let earlierRequest = 0;
let resizeObserver: ResizeObserver | undefined;
let contentObserver: ResizeObserver | undefined;
const readingPositions = new Map<string, { top: number; following: boolean; count: number; expanded: Set<string> }>();
let readingScope = "";
let viewVersion = 0;
let restoreTicket = 0;
let restoringPosition = false;
let scrollFrame: number | undefined;
let lastScrollTop = 0;
let lastPinnedHeight = 0;
let lastHeightChangeAt = 0;
const history = computed(() => session.messageWindowFor(panelNodeId.value, visibleTurnCount.value));
const historyKey = computed(() =>
  JSON.stringify([session.current?.session.path, session.current?.graph?.epoch, panelNodeId.value]),
);
watch(
  [latestActivity, historyKey, () => selectedRun.value?.runId],
  ([latest, key, run], previous) => {
    const showLatest = () => {
      if (activityFrame !== undefined) cancelAnimationFrame(activityFrame);
      activityFrame = undefined;
      activity.value = latestActivity.value;
    };
    // Selection/visibility/settlement must supersede any old branch's queued frame.
    if (!latest || !activity.value || !latest.active || key !== previous?.[1] || run !== previous?.[2]) {
      showLatest();
    } else if (activityFrame === undefined) {
      activityFrame = requestAnimationFrame(showLatest);
    }
  },
  { immediate: true, flush: "sync" },
);

// Like graph drafts, inherit the target's settings and keep overrides local.
const composerModel = ref<RuntimeModel | null>();
const composerThinking = ref<string>();

const composerRunnable = computed(() =>
  Boolean(
    session.current?.runtime.available &&
    (composerRunning.value ||
      (session.current.graph
        ? panelNode.value?.forkable !== false && !panelNodeId.value?.startsWith("pending:")
        : !session.current.runtime.isStreaming)),
  ),
);
const composerModelValue = computed(() => {
  if (composerRunning.value) return selectedRun.value?.runtime?.model ?? session.current?.runtime.model ?? null;
  if (composerModel.value !== undefined) return composerModel.value;
  return panelNode.value?.footer?.model ?? session.current?.runtime.model ?? null;
});
const composerThinkingValue = computed(
  () =>
    (composerRunning.value
      ? (selectedRun.value?.runtime?.thinkingLevel ?? session.current?.runtime.thinkingLevel)
      : undefined) ??
    composerThinking.value ??
    panelNode.value?.footer?.thinkingLevel ??
    session.userThinking ??
    session.current?.runtime.thinkingLevel ??
    "off",
);
const composerPlaceholder = computed(() =>
  !composerRunnable.value
    ? t(session.current?.runtime.isStreaming ? "graph.blockedStreaming" : "graph.blockedReadonly")
    : t("draft.placeholder"),
);
// Queue and stop controls target the same run, including pinned branch columns.
const composerRunning = computed(() =>
  Boolean(session.current?.graph ? selectedRun.value?.status === "running" : session.current?.runtime.isStreaming),
);
const composerPending = computed(
  () =>
    selectedRun.value?.runtime?.queuedMessages ??
    (!session.current?.graph ? session.current?.runtime.queuedMessages : undefined),
);

function queueTarget() {
  const graph = session.current?.graph,
    run = selectedRun.value;
  if (!graph) return {};
  if (!run) throw new Error(t("draft.runFinished"));
  return { graphId: graph.id, branchId: run.branchId, runId: run.runId };
}
async function queueComposer(text: string, images?: PromptImage[]) {
  await session.control({ action: "followUp", text, ...(images?.length ? { images } : {}), ...queueTarget() });
  return true;
}
async function updateComposerQueue(id: string, operation: "steer" | "remove" | "edit", text?: string) {
  await session.control({
    action: "updateQueuedMessage",
    id,
    ...(operation === "edit" ? { operation, text: text ?? "" } : { operation }),
    ...queueTarget(),
  });
}

async function stopComposer() {
  const run = session.current?.graph ? selectedRun.value : undefined;
  try {
    await session.control(
      run ? { action: "branchAbort", branchId: run.branchId, runId: run.runId } : { action: "abort" },
    );
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  }
}
const composerTarget = computed(() =>
  panelNode.value ? t("branch.composerFrom", { title: panelNode.value.title }) : t("branch.composerRoot"),
);

watch(
  [() => session.poolGeneration, () => session.current?.projection.nodes.length],
  () => void session.loadPromptRecall(),
  { immediate: true },
);
watch([() => session.current?.session.path, () => panelNode.value?.id], () => {
  composerModel.value = undefined;
  composerThinking.value = undefined;
});

function setComposerModel(model: RuntimeModel) {
  composerModel.value = model;
  if (model.reasoning === false) composerThinking.value = "off";
  void session.setDefaultModel(model);
}

function setComposerThinking(level: string, explicit: boolean) {
  if (explicit) session.setUserThinking(level);
  composerThinking.value = level;
}

// The host admits the prompt and its model settings as one branch operation.
// A pinned column submits without moving the global focus, then follows its
// own branch as soon as progress arrives. Its identity stays on the parent
// through initialization so failures cannot merge away the submitting editor.
async function submitComposer(text: string, images?: PromptImage[]) {
  return Boolean(
    await submitDraft(
      props.nodeId ?? panelNode.value?.id ?? null,
      text,
      composerModelValue.value,
      composerThinkingValue.value,
      images,
      props.nodeId || composerState.draft.worktree || composerState.draft.promptOverride !== undefined
        ? {
            ...(props.nodeId ? { follow: false, columnId: props.nodeId } : {}),
            ...(composerState.draft.worktree
              ? {
                  worktree: true,
                  ...(composerState.draft.worktreeBranch?.trim()
                    ? { worktreeBranch: composerState.draft.worktreeBranch.trim() }
                    : {}),
                }
              : {}),
            ...(composerState.draft.promptOverride !== undefined
              ? { promptOverride: composerState.draft.promptOverride }
              : {}),
          }
        : undefined,
    ),
  );
}

// Drafts and submission callbacks must share the same state across a pinned
// column's remounts, including a failed handoff back to the parent node.
const composer = ref<InstanceType<typeof PromptComposer>>();
const savedComposer = props.nodeId ? layout.chatColumnComposers[props.nodeId] : undefined;
const composerState = reactive(
  savedComposer ?? {
    open: false,
    draft: { text: "", images: [], busy: false, readingImages: false, error: "" } as ComposerDraft,
  },
);
if (props.nodeId) layout.chatColumnComposers[props.nodeId] = composerState;
async function openComposer() {
  composerState.open = true;
  await nextTick();
  void composer.value?.focus();
}
function closeComposer() {
  composerState.open = false;
}
// Focus an explicitly opened primary composer once the panel is interactive.
watch(
  () => [layout.chatCollapsed, layout.mode] as const,
  ([collapsed, mode], [, previousMode]) => {
    if (!collapsed && mode === previousMode && !props.nodeId) void composer.value?.focus();
  },
  { flush: "post" },
);

const showingActivity = computed(() =>
  Boolean(
    activity.value &&
    (session.current?.graph || !panelNode.value || panelNode.value.id === session.current?.projection.activeNodeId),
  ),
);
const replacingHistory = computed(() => showingActivity.value && !activity.value?.partial);

const turns = computed(() => {
  const grouped: Array<{ id: string; user?: BranchMessage; body: BranchMessage[] }> = [];
  for (const message of history.value.messages) {
    if (message.role === "user") {
      grouped.push({ id: message.turnId, user: message, body: [] });
    } else {
      const turn = grouped.at(-1) ?? { id: message.turnId, body: [] };
      if (!grouped.length) grouped.push(turn);
      turn.body.push(message);
    }
  }
  if (replacingHistory.value && grouped.length) grouped.at(-1)!.body = [];
  return grouped;
});

const historyEntries = computed(() => sessionEntryIndex(session.current?.entries ?? []));
function compactionEntry(record: CompactionRecord, leaf?: string) {
  if (!record.entryTimestamp) return undefined;
  const seen = new Set<string>();
  let entry = leaf ? historyEntries.value.get(leaf) : undefined;
  // Timestamps identify old timing records but are not unique across branches.
  // Resolve them along the owning turn's ancestry, never in a session-wide map.
  while (entry && !seen.has(entry.id)) {
    if (entry.type === "compaction" && entry.timestamp === record.entryTimestamp) return entry;
    seen.add(entry.id);
    entry = entry.parentId ? historyEntries.value.get(entry.parentId) : undefined;
  }
}
function compactionDetails(record: CompactionRecord, leaf?: string): CompactionRecord {
  const entry = compactionEntry(record, leaf);
  return { ...record, ...(typeof entry?.summary === "string" ? { summary: entry.summary } : {}) };
}
const claimedCompactions = computed(
  () =>
    new Set(
      [
        ...(session.current?.projection.nodes.flatMap((node) =>
          (node.metrics?.compactions ?? []).map((record) => compactionEntry(record, node.leafEntryId)?.id),
        ) ?? []),
        ...(liveCompactions.value ?? []).map((record) => compactionEntry(record, panelNode.value?.leafEntryId)?.id),
      ].filter(Boolean),
    ),
);

const visibleTurns = computed<Turn[]>(() =>
  turns.value.slice(-visibleTurnCount.value).map(({ id, user, body }) => {
    // A turn ends at its last assistant message, whatever it carries — the same
    // message the projection reads for node.hasError. An empty final reply is a
    // failure, never the earlier text that happened to precede it.
    const terminal = [...body].reverse().find((message) => message.role === "assistant");
    const node = session.nodeFor(id);
    const selected = id === (selectedRun.value?.nodeId ?? `pending:${selectedRun.value?.runId}`);
    const compactions =
      selected && liveCompactions.value !== undefined ? liveCompactions.value : node?.metrics?.compactions;
    return {
      id,
      fileChanges: node?.fileChanges,
      user,
      terminal,
      running: selectedRun.value?.status === "running" && selected,
      compactions: compactions?.map((record) => compactionDetails(record, node?.leafEntryId)),
      trailingCompactions: body
        .filter((message) => message.compaction && !claimedCompactions.value.has(message.entryId))
        .map((message) => ({ ...message.compaction!, summary: message.text })),
      process: body.filter((message) => message !== terminal && !message.compaction),
    };
  }),
);

// Only visible, expanded history needs normalization. Cache across live-output
// renders; a changed history snapshot or disclosure state invalidates it.
const processMessages = computed(() => {
  const messages = new Map<string, BranchMessage[]>();
  for (const turn of visibleTurns.value) {
    if (!expandedProcesses.value.has(turn.id)) continue;
    messages.set(
      turn.id,
      turn.process.map((message) => ({ ...message, text: withoutToolLabels(message.text) })),
    );
  }
  return messages;
});

/** Pages one window of earlier turns in: fetched first so the scroll anchor
 * measures the final height, then rendered above with the reading position
 * restored. Reached automatically when the user scrolls to the top. */
async function showEarlierTurns(singlePage = false) {
  if (loadingEarlier.value || !history.value.hasEarlier) return;
  const version = viewVersion;
  const root = scroll.value;
  if (!root) return;
  const height = root.scrollHeight;
  const top = root.scrollTop;
  // updateScrollFollow owns the reader's follow state. Automatic fills and
  // retry clicks must preserve it, even when the panel slightly overflows.
  const target = visibleTurnCount.value + 40;
  const plan = session.windowPlanFor(panelNodeId.value, target);
  const request = ++earlierRequest;
  // Serialize local pages too: another fill check must not measure the old
  // DOM after the window count grows but before Vue commits the new turns.
  loadingEarlier.value = true;
  try {
    if (plan?.request) {
      // Fetch before rendering so the anchor measures the final height.
      await session.fetchWindow(plan.leaf, plan.request.limit, plan.request.bytes, singlePage);
    }
    if (version !== viewVersion) return;
    visibleTurnCount.value = target;
    await nextTick();
    if (version !== viewVersion) return;
    const element = scroll.value;
    if (element) {
      element.scrollTop = followingOutput.value ? element.scrollHeight : top + element.scrollHeight - height;
      lastScrollTop = element.scrollTop;
    }
  } finally {
    if (request === earlierRequest) loadingEarlier.value = false;
  }
  pageIfUnfilled();
}

/** True once the history overflows the panel. A short panel stuck with more
 * history (a failed fetch or a stale response) has no top to
 * scroll to, so its only affordance is the retry row. */
const historyScrollable = ref(true);

/** A byte-capped window can arrive shorter than the panel itself; nothing
 * would ever be scrollable, so keep paging until history fills the view.
 * Stops as soon as a page stops growing the rendered turns — a stale read
 * returning the same entries must not loop. */
let lastCascadeRendered = -1;
function pageIfUnfilled() {
  const root = scroll.value;
  const overflow = root ? root.scrollHeight - root.clientHeight : 0;
  historyScrollable.value = overflow > 96;
  // The partial mount is deliberately short; finish its window before
  // deciding whether older history is needed to fill the viewport.
  if (visibleTurnCount.value < windowMountTarget) return;
  if (!root || loadingEarlier.value || !history.value.hasEarlier || overflow >= 96) return;
  const rendered = history.value.messages.length;
  if (rendered === lastCascadeRendered) return;
  lastCascadeRendered = rendered;
  void showEarlierTurns(true);
}

function duration(turn: Turn) {
  const execution = session.nodeFor(turn.id)?.metrics?.agentDurationMs;
  const start = new Date(turn.user?.timestamp ?? "").getTime();
  const end = new Date(turn.terminal?.timestamp ?? turn.process.at(-1)?.timestamp ?? "").getTime();
  const elapsed = execution ?? end - start;
  if (!Number.isFinite(elapsed)) return t("time.aMoment");
  const seconds = Math.max(0, Math.round(elapsed / 1000));
  return seconds >= 60
    ? `${t("time.minutes", { n: Math.floor(seconds / 60) })} ${t("time.seconds", { n: seconds % 60 })}`
    : t("time.seconds", { n: seconds });
}

// Model failures arrive as e.g. `401: {"message":"…","type":"authentication_error"}`;
// unwrap the trailing JSON payload so the panel shows a readable one-liner.
function errorText(message: { errorMessage?: string }) {
  const raw = message.errorMessage?.trim();
  if (!raw) return t("branch.requestFailed");
  const at = raw.lastIndexOf("{");
  if (at > 0) {
    try {
      const detail = JSON.parse(raw.slice(at)) as { message?: unknown };
      if (typeof detail.message === "string" && detail.message.trim())
        return `${raw.slice(0, at).replace(/[\s:]+$/, "")}: ${detail.message.trim()}`;
    } catch {
      // not JSON — fall through to the raw text
    }
  }
  return raw;
}

function updateScrollFollow() {
  const root = scroll.value;
  if (!root || root.scrollTop === lastScrollTop) return;
  lastScrollTop = root.scrollTop;
  // A user scroll between selection and DOM commit supersedes restoration.
  if (restoringPosition) {
    viewVersion++;
    restoringPosition = false;
  }
  const overflow = root.scrollHeight - root.clientHeight;
  followingOutput.value = overflow - root.scrollTop < 48;
  historyScrollable.value = overflow > 96;
  // Reaching the top pages older history in automatically; the anchor restore
  // in showEarlierTurns keeps the reading position in place while it lands.
  // Only a genuinely scrollable list has a "top" to reach: with less than a
  // page of overflow the programmatic follow-scroll would otherwise page (and
  // unpin following) while a run streams — pageIfUnfilled owns that regime.
  if (root.scrollTop <= 96 && overflow > 96) void showEarlierTurns();
}

function scrollLatest() {
  if (restoringPosition || scrollFrame !== undefined) return;
  const version = viewVersion;
  const pin = () => {
    scrollFrame = undefined;
    const root = scroll.value;
    if (!root || version !== viewVersion) return;
    root
      .querySelectorAll<HTMLElement>(
        ".agent-process.live .process-items, .agent-process.live .process-tool[open] > pre",
      )
      .forEach((element) => (element.scrollTop = element.scrollHeight));
    let requeue = false;
    if (followingOutput.value) {
      root.scrollTop = root.scrollHeight;
      // Bursty renders stretch frames; a single pin frame can land before the
      // output that triggered it finishes, and a settling run retires the
      // busy flag while its final output is still rendering. Keep re-pinning
      // while the pin is short, the run streams, or content moved recently;
      // the loop ends once everything settles and the pin sticks.
      if (root.scrollHeight !== lastPinnedHeight) {
        lastPinnedHeight = root.scrollHeight;
        lastHeightChangeAt = performance.now();
      }
      requeue =
        root.scrollHeight - root.clientHeight - root.scrollTop > 8 ||
        composerRunning.value ||
        performance.now() - lastHeightChangeAt < 300;
      // The scroll event can arrive after content has grown again.
      lastScrollTop = root.scrollTop;
    }
    // Streaming growth can push a short panel past a full page; the retry
    // row must retire the moment there is a top to scroll to.
    historyScrollable.value = root.scrollHeight - root.clientHeight > 96;
    if (requeue && scrollFrame === undefined) scrollFrame = requestAnimationFrame(pin);
  };
  scrollFrame = requestAnimationFrame(pin);
}

watch(
  [() => JSON.stringify([session.current?.session.path, session.current?.graph?.epoch]), () => panelNodeId.value],
  ([scope, id], previous) => {
    const version = ++viewVersion;
    earlierRequest++;
    loadingEarlier.value = false;
    if (scrollFrame !== undefined) {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = undefined;
    }
    if (readingScope !== scope) {
      readingPositions.clear();
      readingScope = scope;
    } else if (previous?.[1])
      readingPositions.set(previous[1], {
        top: scroll.value?.scrollTop ?? 0,
        following: followingOutput.value,
        count: visibleTurnCount.value,
        expanded: new Set(expandedProcesses.value),
      });
    const saved = id ? readingPositions.get(id) : undefined;
    if (id) readingPositions.delete(id);
    if (readingPositions.size > 16) readingPositions.delete(readingPositions.keys().next().value!);
    expandedProcesses.value = new Set(saved?.expanded);
    const targetCount = saved?.count ?? 40;
    windowMountTarget = targetCount;
    if (firstSelection) {
      // Mount the newest turns first, then grow the window over frames:
      // a full synchronous window can block the main thread for
      // hundreds of milliseconds, freezing every panel's scrolling and follow
      // frames while markdown and tool blocks render. Later selection changes
      // swap an already-mounted panel and keep the instant restore.
      firstSelection = false;
      visibleTurnCount.value = Math.min(targetCount, WINDOW_MOUNT_CHUNK);
      growWindowTo(version, targetCount);
    } else visibleTurnCount.value = targetCount;
    lastCascadeRendered = -1;
    followingOutput.value = saved?.following ?? true;
    const ticket = ++restoreTicket;
    restoringPosition = true;
    void nextTick(() => {
      // A user scroll (updateScrollFollow) or a newer selection superseded this
      // restore; it must not move the scroll position. Only the newest ticket
      // may clear the flag, so a superseded restore can never leave scrollLatest
      // permanently disabled.
      if (version !== viewVersion) {
        if (ticket === restoreTicket) restoringPosition = false;
        return;
      }
      const root = scroll.value;
      if (root) {
        root.scrollTop = followingOutput.value ? root.scrollHeight : (saved?.top ?? 0);
        lastScrollTop = root.scrollTop;
      }
      restoringPosition = false;
      // A first window shorter than the panel (byte-capped pages) has nothing
      // to scroll; fill it before the user ever meets a dead end.
      pageIfUnfilled();
    });
  },
  { immediate: true },
);

function toggleProcess(id: string, event: Event, viewKey: string) {
  if (viewKey !== historyKey.value) return;
  const open = (event.currentTarget as HTMLDetailsElement).open;
  if (open) expandedProcesses.value.add(id);
  else expandedProcesses.value.delete(id);
}

watch(
  () => session.pendingPrompt?.message.entryId,
  (entryId) => {
    if (!entryId) return;
    followingOutput.value = true;
    scrollLatest();
  },
);

watch(
  () => [
    history.value.messages.length,
    activity.value?.items.map((item) => `${item.text.length}:${item.thinking?.length ?? 0}:${item.status}`).join(":"),
  ],
  () => {
    scrollLatest();
    void nextTick(pageIfUnfilled);
  },
);

onMounted(() => {
  // Follow panel resizing and late content growth (images, Markdown layout).
  if (typeof ResizeObserver === "undefined" || !scroll.value || !content.value) return;
  const followResize = () => {
    const root = scroll.value;
    // ResizeObserver runs after layout, before paint. Queuing only a rAF
    // would leave this frame showing the old bottom, especially on mount.
    if (root && followingOutput.value && !restoringPosition) {
      root.scrollTop = root.scrollHeight;
      lastScrollTop = root.scrollTop;
    }
    scrollLatest();
  };
  resizeObserver = new ResizeObserver(followResize);
  resizeObserver.observe(scroll.value);
  contentObserver = new ResizeObserver(followResize);
  contentObserver.observe(content.value);
});

onBeforeUnmount(() => {
  viewVersion++;
  resizeObserver?.disconnect();
  contentObserver?.disconnect();
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
  if (activityFrame !== undefined) cancelAnimationFrame(activityFrame);
});
</script>

<template>
  <section class="panel branch-panel">
    <header class="panel-header">
      <span class="branch-title">
        <MessageSquare :size="17" />
        <small>{{ panelNode?.title ?? t("branch.noNodeSelected") }}</small>
      </span>
      <GitBranchPicker />
      <button
        type="button"
        class="branch-close"
        :data-action="nodeId ? 'chat-column-close' : 'chat-panel-close'"
        :aria-label="nodeId ? t('branch.closePanel') : t('branch.closeChat')"
        :title="nodeId ? t('branch.closePanel') : t('branch.closeChat')"
        @click="nodeId ? layout.closeChatColumn(nodeId) : layout.setCollapsed('chat', true)"
      >
        <X :size="14" />
      </button>
    </header>
    <div v-if="selectedRun?.error" class="graph-storage-state" role="status">
      <small>{{ selectedRun.error }}</small>
    </div>
    <div v-if="session.current?.graph?.storageError" class="graph-storage-state" role="status">
      {{ t("graph.storageNotice") }}
      <small>{{ session.current.graph.storageError }}</small>
    </div>

    <div ref="scroll" class="branch-messages" @scroll="updateScrollFollow">
      <div ref="content" class="branch-messages-inner">
        <details v-if="session.current?.graph?.recoveredInputs?.length" class="graph-storage-state">
          <summary>{{ t("graph.recoveredInputs") }}</summary>
          <small>{{ t("graph.recoveredInputsHint") }}</small>
          <article
            v-for="input in session.current.graph.recoveredInputs"
            :key="input.requestId"
            class="branch-message user"
          >
            <p>{{ input.text }}</p>
            <MessageImages :images="input.images" />
            <CopyButton :text="input.text" />
          </article>
        </details>
        <!-- Older history pages in as the user scrolls to the top; this row only
         marks the (remote-slow) fetch in flight. -->
        <p v-if="history.hasEarlier && loadingEarlier" class="load-earlier-status" role="status">
          {{ t("branch.loadingEarlier") }}
        </p>
        <!-- A panel too short to scroll (a failed fetch or stale response)
         has no top to reach; retrying is its only way forward. -->
        <button
          v-else-if="history.hasEarlier && !historyScrollable"
          type="button"
          class="load-earlier-status"
          @click="showEarlierTurns()"
        >
          {{ t("branch.retryEarlier") }}
        </button>
        <!-- Keep a few recently viewed histories mounted: switching back should
           not parse and mount all their Markdown again. Inactive views receive
           no live session updates; the cache is bounded independently of nodes. -->
        <KeepAlive :key="readingScope" :max="4">
          <BranchHistory
            :key="historyKey"
            :view-key="historyKey"
            :turns="visibleTurns"
            :session-path="session.current?.session.path"
            :process-messages="processMessages"
            :expanded-processes="expandedProcesses"
            :duration="duration"
            :error-text="errorText"
            @toggle="toggleProcess"
          />
        </KeepAlive>

        <div
          v-if="
            selectedRun?.status === 'running' &&
            !showingActivity &&
            !liveCompactions?.some((item) => item.status === 'running')
          "
          class="process-item waiting"
          role="status"
        >
          <LoaderCircle :size="14" class="spin" /> {{ t("branch.running") }}
        </div>

        <LiveActivity
          v-if="showingActivity && activity"
          :key="historyKey"
          :activity="activity"
          :source="
            session.current && panelNode
              ? { session: session.current.session.path, entryId: panelNode.userEntryId }
              : undefined
          "
          :view-key="historyKey"
          :error-text="errorText"
          @change="scrollLatest"
        />

        <p v-if="!turns.length && !showingActivity" class="empty-copy">
          {{ t("branch.selectNode") }}
        </p>
      </div>
    </div>

    <footer v-if="session.current" class="chat-composer">
      <div v-if="!composerState.open" class="composer-bar">
        <button type="button" class="composer-collapsed" :title="composerTarget" @click="openComposer">
          <MessageSquarePlus :size="14" />
          <span>{{ composerTarget }}</span>
          <ChevronUp :size="14" />
        </button>
        <!-- Collapsed form of the send button: stopping stays on the composer,
             reachable even when a run was started from the graph draft node. -->
        <button
          v-if="composerRunning"
          type="button"
          class="composer-collapsed-stop"
          :aria-label="t('graph.stopBranch')"
          :title="t('graph.stopBranch')"
          @click="stopComposer"
        >
          <Square :size="12" :stroke-width="0" fill="currentColor" />
        </button>
      </div>
      <div v-else class="composer-expanded">
        <PromptComposer
          ref="composer"
          :draft-state="composerState.draft"
          :worktree-available="Boolean(session.current?.graph)"
          :history="promptHistory"
          :runnable="composerRunnable"
          :model="composerModelValue"
          :thinking-level="composerThinkingValue"
          :models="session.models"
          :personas="settings.settings?.app.personas ?? []"
          :prompt-override="session.promptOverrideAt(props.nodeId ?? panelNode?.id ?? null)"
          :placeholder="composerPlaceholder"
          :running="composerRunning"
          :on-model="setComposerModel"
          :on-thinking="setComposerThinking"
          :on-submit="submitComposer"
          :on-stop="stopComposer"
          :on-queue="queueComposer"
          :queued-messages="composerRunning ? composerPending : undefined"
          :on-queued-action="updateComposerQueue"
        >
          <template #header>
            <div class="composer-head">
              <button
                type="button"
                :title="t('branch.composerClose')"
                :aria-label="t('branch.composerClose')"
                @click="closeComposer"
              >
                <ChevronDown :size="14" />
              </button>
            </div>
          </template>
        </PromptComposer>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.branch-panel {
  background: var(--context);
}
.branch-close {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  margin-left: 4px;
  border: none;
  border-radius: 6px;
  color: var(--faint);
  background: transparent;
  cursor: pointer;
}
.branch-close:hover,
.branch-close:focus-visible {
  color: var(--text);
  background: color-mix(in srgb, var(--text) 8%, transparent);
}
.graph-storage-state {
  padding: 6px 16px;
  color: var(--faint);
  font-size: var(--font-size-small);
}
.graph-storage-state small {
  display: block;
  overflow-wrap: anywhere;
}
.graph-storage-state button {
  margin-left: 8px;
  color: var(--accent);
  cursor: pointer;
}
.branch-panel .panel-header {
  background: var(--context);
}
.branch-panel .branch-title {
  flex: 1;
  min-width: 0;
}
.branch-title small {
  max-width: 250px;
  overflow: hidden;
  color: var(--faint);
  font-size: var(--font-size-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.branch-messages {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overflow-anchor: none;
  padding: 18px 10px 96px;
}
.load-earlier-status {
  margin: 0 0 8px;
  color: var(--faint);
  font-size: var(--font-size-caption);
  text-align: center;
}
button.load-earlier-status {
  width: 100%;
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
}
button.load-earlier-status:hover {
  color: var(--muted);
}
.branch-messages:has(.agent-process.live[open]) {
  padding-bottom: max(96px, 32vh);
}
/* Content wrapper observed by ResizeObserver: typewriter/smooth-streaming growth
   re-pins the bottom while following, keeping .branch-messages the scroll root. */
.branch-messages-inner {
  display: block;
}
.composer-bar {
  display: flex;
  gap: 8px;
  width: 100%;
}
.composer-collapsed {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 44px;
  padding: 0 14px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  color: var(--muted);
  font-size: var(--font-size-ui);
  text-align: left;
  box-shadow: 0 2px 6px rgba(28, 36, 48, 0.03);
  transition:
    border-color 140ms ease,
    box-shadow 140ms ease,
    color 140ms ease;
}
.composer-collapsed:hover,
.composer-collapsed:focus-visible {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--ring);
  color: var(--text);
}
.composer-collapsed > svg:first-child {
  flex: 0 0 auto;
  color: var(--accent);
}
.composer-collapsed > span {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.composer-collapsed > svg:last-child {
  flex: 0 0 auto;
  color: var(--faint);
}
.composer-collapsed-stop {
  align-self: center;
}
.composer-expanded {
  position: relative;
}
.composer-head {
  position: absolute;
  z-index: 2;
  top: 9px;
  right: 9px;
}
.composer-head button {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  color: var(--faint);
}
.composer-head button:hover {
  background: var(--muted-surface);
  color: var(--text);
}
</style>
