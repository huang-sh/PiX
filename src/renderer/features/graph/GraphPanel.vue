<script setup lang="ts">
import { vSpriteObstacle } from "../pixie/sprite-obstacles";
import { Toggle } from "@/components/ui/toggle";
import { InputGroup, InputGroupInput, InputGroupAddon } from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { Field, FieldDescription, FieldError } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import ActionHint from "@/components/ActionHint.vue";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Input } from "@/components/ui/input";
import { BookOpen, Focus, Map as MapIcon, Network, Search } from "@lucide/vue";
import { desktop } from "../../api";
import {
  VueFlow,
  type Edge,
  type Dimensions,
  type GraphNode as FlowNode,
  type Node,
  type NodeChange,
  type NodeMouseEvent,
  type VueFlowStore,
  type ViewportTransform,
} from "@vue-flow/core";
import { MiniMap } from "@vue-flow/minimap";
import GraphOverview from "./GraphOverview.vue";
import {
  computed,
  markRaw,
  nextTick,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  reactive,
  ref,
  shallowRef,
  watch,
} from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ComposerDraft } from "../../lib/composer-submission";
import { projectSession, sessionEntryIndex, clipText, modelForContinuation } from "../../../shared/session";
import {
  layoutGraph,
  reserveManualPositions,
  type BranchDirection,
  type ManualPosition,
  type NodeGeometry,
} from "../../graph-layout";
import { useDraftSubmit } from "../../composables/useDraftSubmit";
import { nextFrame, whenTransitionsSettle, whenVisible } from "../../lib/frame";
import { shortcutForEvent } from "../../keyboard-shortcuts";
import { useLayoutStore } from "../../stores/layout";
import { useNoticeStore } from "../../stores/notice";
import { useSettingsStore } from "../../stores/settings";
import { useSessionStore } from "../../stores/session";
import { GRAPH_FILTERS, graphFilterIds, matchesGraphFilter } from "../../../shared/graph-filter";
import { sessionImageData } from "../../lib/session-images";
import type {
  GraphFilter,
  GraphNode,
  PersistedNodePosition,
  PersistedViewport,
  PromptImage,
  RuntimeModel,
  SessionGraphLayout,
  SessionProjection,
} from "../../../shared/types";
import DraftNode, { type DraftNodeData } from "./DraftNode.vue";
import PromptNode, { type PromptNodeData } from "./PromptNode.vue";
import { createCanvasActions } from "./canvas-actions";
import { useCanvasStore } from "../../stores/canvas";
import { composerSubmission } from "../../lib/composer-submission";

const emit = defineEmits<{ newSession: [] }>();
const layout = useLayoutStore();
const notice = useNoticeStore();
const settings = useSettingsStore();
const session = useSessionStore();
const { t } = useI18n();
const {
  submitDraft: runDraftSubmit,
  submitError,
  acceptSubmittedNode: acceptSubmittedDraft,
  clearSubmittedDraft,
} = useDraftSubmit();
type RenderNode = Node & { dimensions?: Dimensions; handleBounds?: FlowNode["handleBounds"] };
const nodes = shallowRef<RenderNode[]>([]);
const edges = shallowRef<Edge[]>([]);
const flow = shallowRef<VueFlowStore>();
const graphVisible = computed(() => layout.mode === "canvas" || layout.pixiePreviewOpen);
// Vue Flow updates computedPosition in mounted node components only. Keep
// offscreen nodes in sync too, so visibility checks and edges use the new layout.
watch(
  nodes,
  (items) => {
    for (const node of items) {
      const rendered = flow.value?.findNode(node.id);
      if (
        rendered &&
        (rendered.computedPosition.x !== node.position.x || rendered.computedPosition.y !== node.position.y)
      ) {
        rendered.computedPosition = { ...rendered.computedPosition, ...node.position };
      }
    }
  },
  { flush: "post" },
);
// Keep manual coordinates separate from temporary draft layout positions.
const dragged = new Map<string, ManualPosition>();
// Keep the original parent until a submission receives its own turn id.
type SubmittedDraft = { parentId: string | null; position?: ManualPosition };
let submissions = new Map<string, SubmittedDraft>();
const rememberedSubmissions = new Map<string, Map<string, SubmittedDraft>>();
// Sessions remember where they were left: manual card positions, measured card
// sizes, and the pane viewport come back unchanged on return instead of
// re-centering. Sizes matter because only visible cards ever measure — without
// them the return would re-stack the lanes from the flat estimate pitch.
// Remember automatic coordinates too, to detect lanes displaced while away.
const rememberedLayouts = new Map<string, Map<string, ManualPosition>>();
const rememberedGeometry = new Map<string, Map<string, NodeGeometry>>();
let layoutGeometry = new Map<string, NodeGeometry>();
const rememberedViewports = new Map<string, ViewportTransform>();
const SAVE_DEBOUNCE_MS = 400;
type GraphLayoutTarget = { key: string; projectId: string; sessionPath: string; sessionId?: string };
const persistedViewportModes = new Map<string, Set<"canvas" | "pixie">>();
const sessionFocusedNodes = new Map<string, string | null>();
const userChangedFocus = new Set<string>();
const dirtySessions = new Set<string>();
let activeTarget: GraphLayoutTarget | undefined;
let activeValidNodeIds = new Set<string>();
let restoringSessionViewport = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let lastMinimapInteraction = 0;
// Holding the branch modifier at any point of a drag carries the cards after it too.
let dragFollowsBranch = false;
let transientNodeIds = new Set<string>();
const draftParent = ref<string | null>();
const branchOrder = new Map<string, number>();
const preparingSession = computed(() => session.creating || session.creation?.status === "failed");
const sessionKey = computed(() =>
  JSON.stringify([
    session.activeProjectId,
    preparingSession.value ? "creating" : session.current?.session.path,
    preparingSession.value ? undefined : session.current?.session.id,
  ]),
);
const canvasGeneration = computed(() => {
  void sessionKey.value;
  return crypto.randomUUID();
});
let creatingDraft: string | undefined;
let orderSequence = 0;
let draftOrder = 0;
const emptyDraft = (): ComposerDraft => ({ text: "", images: [], busy: false, readingImages: false, error: "" });
// Survives viewport unmounts, including attachment reads and failed submissions.
const draftState = ref(emptyDraft());
let retryRequest = 0;
const draftModel = ref<RuntimeModel | null>();
// Local picks and model-driven clamps override the inherited level for this draft.
const draftThinking = ref<string>();
let activeSession: string | undefined;
const readableZoom = 0.9;
// Draft size before Vue Flow measures it, and the vertical slot the layout
// reserves for it: a draft growing past the slot overlays the cards below
// instead of shoving them around on every keystroke.
const DRAFT_SIZE = { width: 440, height: 320 };
const booted = ref(false);
const deleteError = ref("");
const reopenError = ref("");
const graphFilters = reactive<Record<typeof layout.mode, GraphFilter>>({ canvas: "all", pixie: "all" });
const graphFilter = computed({
  get: () => graphFilters[layout.mode],
  set: (filter: GraphFilter) => {
    graphFilters[layout.mode] = filter;
  },
});
const filterIds = computed(() => graphFilterIds(projection.value?.nodes ?? [], graphFilter.value));
const filterCount = computed(
  () => (projection.value?.nodes ?? []).filter((node) => matchesGraphFilter(node, graphFilter.value)).length,
);
const labelTarget = ref<{ entryId: string; path: string }>();
const labelText = ref("");
const labelError = ref("");
const labelSaving = ref(false);
function labelKeydown(event: KeyboardEvent) {
  if (
    !graphVisible.value ||
    layout.screen !== "workbench" ||
    shortcutForEvent(event, settings.settings?.app.keyboardShortcuts) !== "editLabel"
  )
    return;
  const node = session.selectedNode;
  if (!node || !canEditLabel(node)) return;
  event.preventDefault();
  editLabel(node);
}
onMounted(() => {
  window.addEventListener("keydown", labelKeydown);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onUnload);
  window.addEventListener("beforeunload", onUnload);
});
onDeactivated(() => {
  void flushActiveGraphLayout();
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", labelKeydown);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("pagehide", onUnload);
  window.removeEventListener("beforeunload", onUnload);
  void flushActiveGraphLayout();
});
function canEditLabel(node: GraphNode) {
  const current = session.current;
  return Boolean(
    current?.runtime.available &&
    !node.running &&
    !(current.graph
      ? current.graph.runs.some((run) => run.branchId === (node.branchId ?? "main") && run.status === "running")
      : current.runtime.isStreaming || session.pendingPrompt),
  );
}
function editLabel(node: GraphNode) {
  if (!session.current || !canEditLabel(node)) return;
  labelTarget.value = { entryId: node.userEntryId, path: session.current.session.path };
  labelText.value = node.label ?? "";
  labelError.value = "";
}
async function saveLabel() {
  const target = labelTarget.value;
  if (!target || labelSaving.value || target.path !== session.current?.session.path) return;
  labelSaving.value = true;
  labelError.value = "";
  try {
    await session.control({ action: "setLabel", entryId: target.entryId, label: labelText.value });
    if (labelTarget.value === target) labelTarget.value = undefined;
  } catch (error) {
    labelError.value = String(error instanceof Error ? error.message : error);
  } finally {
    labelSaving.value = false;
  }
}
watch(sessionKey, () => {
  labelTarget.value = undefined;
  graphFilters.canvas = "all";
  graphFilters.pixie = "all";
});
const searchOpen = ref(false);
const searchQuery = ref("");
// A plain click highlights a card without rebinding the chat panel — only a
// double-click, a Ctrl gesture, or a submission moves panel content. The card
// lives in the session store, so commands on "the selected node" follow it.
watch(
  () => layout.graphLayoutEviction,
  (eviction) => {
    if (!eviction) return;
    const matchesKey = (key: string) => {
      try {
        const parsed = JSON.parse(key) as [unknown, unknown];
        return parsed[0] === eviction.projectId && (!eviction.sessionPath || parsed[1] === eviction.sessionPath);
      } catch {
        return false;
      }
    };
    if (
      activeTarget &&
      activeTarget.projectId === eviction.projectId &&
      (!eviction.sessionPath || activeTarget.sessionPath === eviction.sessionPath)
    ) {
      cancelScheduledSave();
      activeTarget = undefined;
      activeSession = undefined;
      activeValidNodeIds.clear();
      dragged.clear();
    }
    for (const map of [
      rememberedLayouts,
      rememberedGeometry,
      rememberedSubmissions,
      persistedViewportModes,
      sessionFocusedNodes,
    ]) {
      for (const key of [...map.keys()]) if (matchesKey(key)) map.delete(key);
    }
    for (const set of [userChangedFocus, dirtySessions]) {
      for (const key of [...set]) if (matchesKey(key)) set.delete(key);
    }
    for (const vpKey of [...rememberedViewports.keys()]) {
      const separator = vpKey.indexOf(":");
      if (separator >= 0 && matchesKey(vpKey.slice(separator + 1))) rememberedViewports.delete(vpKey);
    }
  },
  { flush: "sync" },
);

watch(
  () => session.focusedNode,
  (focused) => {
    session.highlightedNode = null;
    if (!activeTarget || activeSession !== sessionKey.value || !projection.value) return;
    if (
      !focused ||
      focused.startsWith("draft:") ||
      focused.startsWith("pending:") ||
      !projection.value.nodes.some((node) => node.id === focused)
    )
      return;
    if (sessionFocusedNodes.get(activeSession) === focused) return;
    sessionFocusedNodes.set(activeSession, focused);
    if (focused !== projection.value.activeNodeId || userChangedFocus.has(activeSession)) {
      userChangedFocus.add(activeSession);
      dirtySessions.add(activeSession);
      scheduleGraphLayoutSave();
    }
  },
);

function currentLayoutTarget(): GraphLayoutTarget | undefined {
  if (preparingSession.value || !session.activeProjectId || !session.current?.session.path) return undefined;
  return {
    key: sessionKey.value,
    projectId: session.activeProjectId,
    sessionPath: session.current.session.path,
    sessionId: session.current.session.id,
  };
}

function roundCoord(value: number) {
  return Math.round(value * 100) / 100;
}

function roundZoom(value: number) {
  return Math.round(value * 10000) / 10000;
}

function buildPersistedLayout(
  target: GraphLayoutTarget,
  sourceDragged: Map<string, ManualPosition>,
  validNodeIds: ReadonlySet<string>,
): SessionGraphLayout {
  const savedNodes: Record<string, PersistedNodePosition> = {};
  for (const [id, pos] of sourceDragged) {
    if (pos.yielded || id.startsWith("draft:") || id.startsWith("pending:") || !validNodeIds.has(id)) continue;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue;
    const x = roundCoord(pos.x);
    const y = roundCoord(pos.y);
    savedNodes[id] = pos.branch ? { x, y, branch: true } : { x, y };
  }
  const viewports: { canvas?: PersistedViewport; pixie?: PersistedViewport } = {};
  const modes = persistedViewportModes.get(target.key);
  for (const mode of ["canvas", "pixie"] as const) {
    if (!modes?.has(mode)) continue;
    const vp =
      target.key === activeSession &&
      layout.mode === mode &&
      graphVisible.value &&
      flow.value &&
      booted.value &&
      restoringModeViewport === undefined &&
      !restoringSessionViewport
        ? flow.value.getViewport()
        : rememberedViewports.get(viewportKey(target.key, mode));
    if (vp && Number.isFinite(vp.x) && Number.isFinite(vp.y) && Number.isFinite(vp.zoom) && vp.zoom > 0) {
      viewports[mode] = { x: roundCoord(vp.x), y: roundCoord(vp.y), zoom: roundZoom(vp.zoom) };
    }
  }
  let focusedNode: string | undefined;
  if (userChangedFocus.has(target.key)) {
    const candidate = sessionFocusedNodes.get(target.key);
    if (
      candidate &&
      !candidate.startsWith("draft:") &&
      !candidate.startsWith("pending:") &&
      validNodeIds.has(candidate)
    )
      focusedNode = candidate;
  }
  return {
    version: 1,
    ...(target.sessionId ? { sessionId: target.sessionId } : {}),
    ...(Object.keys(savedNodes).length ? { nodes: savedNodes } : {}),
    ...(viewports.canvas || viewports.pixie ? { viewports } : {}),
    ...(focusedNode ? { focusedNode } : {}),
  };
}

function cancelScheduledSave() {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
}

function flushGraphLayout(
  target: GraphLayoutTarget,
  sourceDragged: Map<string, ManualPosition>,
  validNodeIds: ReadonlySet<string>,
) {
  const payload = buildPersistedLayout(target, sourceDragged, validNodeIds);
  return layout.saveGraphLayout(target.projectId, target.sessionPath, payload).catch(() => false);
}

function flushActiveGraphLayout() {
  cancelScheduledSave();
  if (!activeTarget || !nodes.value.length) return Promise.resolve(false);
  return flushGraphLayout(activeTarget, dragged, activeValidNodeIds);
}

function flushActiveGraphLayoutUnload() {
  cancelScheduledSave();
  if (!activeTarget || !nodes.value.length) return;
  const payload = buildPersistedLayout(activeTarget, dragged, activeValidNodeIds);
  layout.flushGraphLayoutUnload(activeTarget.projectId, activeTarget.sessionPath, payload);
}

function scheduleGraphLayoutSave() {
  if (!activeTarget) return;
  cancelScheduledSave();
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    void flushActiveGraphLayout();
  }, SAVE_DEBOUNCE_MS);
}

function onVisibilityChange() {
  if (document.visibilityState === "hidden") void flushActiveGraphLayout();
}

function onUnload() {
  flushActiveGraphLayoutUnload();
}

function matchesLayoutSession(target: GraphLayoutTarget, saved: SessionGraphLayout | null | undefined) {
  return Boolean(saved && (!saved.sessionId || !target.sessionId || saved.sessionId === target.sessionId));
}

function applyLoadedGraphLayout(target: GraphLayoutTarget, saved: SessionGraphLayout) {
  if (!matchesLayoutSession(target, saved)) return;
  if (saved.nodes && !rememberedLayouts.has(target.key)) {
    const restored = new Map<string, ManualPosition>();
    for (const [id, pos] of Object.entries(saved.nodes)) {
      restored.set(id, pos.branch ? { x: pos.x, y: pos.y, branch: true } : { x: pos.x, y: pos.y });
    }
    if (restored.size) rememberedLayouts.set(target.key, restored);
  }
  if (saved.viewports) {
    const modes = persistedViewportModes.get(target.key) ?? new Set<"canvas" | "pixie">();
    for (const mode of ["canvas", "pixie"] as const) {
      const vp = saved.viewports[mode];
      if (!vp) continue;
      if (!rememberedViewports.has(viewportKey(target.key, mode)))
        rememberedViewports.set(viewportKey(target.key, mode), { ...vp });
      modes.add(mode);
    }
    if (modes.size) persistedViewportModes.set(target.key, modes);
  }
  if (saved.focusedNode) {
    userChangedFocus.add(target.key);
    sessionFocusedNodes.set(target.key, saved.focusedNode);
  }
}

async function loadMissingGraphLayout(target: GraphLayoutTarget) {
  const saved = await layout.loadGraphLayout(target.projectId, target.sessionPath).catch(() => null);
  if (!saved || !matchesLayoutSession(target, saved) || activeSession !== target.key || dirtySessions.has(target.key))
    return;
  applyLoadedGraphLayout(target, saved);
  const restored = rememberedLayouts.get(target.key);
  if (restored) {
    for (const [id, pos] of restored) {
      if (!dragged.has(id) && activeValidNodeIds.has(id)) dragged.set(id, pos);
    }
  }
  if (saved.focusedNode && projection.value?.nodes.some((node) => node.id === saved.focusedNode)) {
    // applyLoadedGraphLayout already seeded sessionFocusedNodes so setting
    // session.focusedNode here will not trigger a redundant save in the watcher.
    session.focusedNode = saved.focusedNode;
  }
  rebuild();
  if (saved.viewports?.[layout.mode]) void restoreView();
}
const searchInput = ref<InstanceType<typeof InputGroupInput>>();
// -1 = no hit visited yet, so the first Enter lands on the first hit.
const searchPosition = ref(-1);
const reopeningSession = ref(false);
const sessionNeedsRecovery = computed(() =>
  Boolean(session.current?.graph?.storageError && !session.current.runtime.available),
);
watch(
  () => session.current?.session.path,
  () => {
    deleteError.value = "";
    reopenError.value = "";
  },
);
const promptCache = new Map<string, PromptNodeData>();
function stablePrompt(data: PromptNodeData) {
  const previous = promptCache.get(data.node.id);
  if (
    previous &&
    (Object.keys(data) as Array<keyof PromptNodeData>).every(
      (key) => data[key] === previous[key] || (typeof data[key] === "function" && typeof previous[key] === "function"),
    )
  )
    return previous;
  const raw = markRaw(data);
  promptCache.set(data.node.id, raw);
  return raw;
}
// Auto (pre-manual) positions from the last rebuild: measured-size based and
// restricted to real nodes, so draft open/close never invalidates manual slots.
let autoPositions: Map<string, { x: number; y: number; width: number; height: number }> | undefined;

const projection = computed(() => (preparingSession.value ? projectSession([], null) : session.current?.projection));
const searchHits = computed<string[]>(() => {
  const value = projection.value;
  if (!searchOpen.value || !value || !session.current) return [];
  // Text matching runs main-side over the full merged history; the local
  // pass only narrows results to the active filter.
  const matched = new Set(
    value.nodes.filter((node) => matchesGraphFilter(node, graphFilter.value)).map((node) => node.id),
  );
  return session.searchResults.filter((id) => matched.has(id));
});
// Query/view changes invalidate results. History updates queue another read,
// but let the current read finish so a busy graph cannot starve remote search.
let refreshSearch = () => {};
watch(
  [searchQuery, searchOpen, () => session.poolGeneration],
  (_value, _old, onCleanup) => {
    void session.runGraphSearch("");
    const query = searchQuery.value.trim();
    let active = true,
      running = false,
      dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!active || !searchOpen.value || !query) return;
      dirty = true;
      if (running || timer) return;
      timer = setTimeout(async () => {
        timer = undefined;
        dirty = false;
        running = true;
        try {
          await session.runGraphSearch(query);
        } finally {
          running = false;
          if (active && dirty) schedule();
        }
      }, 150);
    };
    refreshSearch = schedule;
    schedule();
    onCleanup(() => {
      active = false;
      clearTimeout(timer);
      session.searchToken++;
      refreshSearch = () => {};
    });
  },
  { flush: "post" },
);
watch(
  () => projection.value?.nodes,
  () => refreshSearch(),
  { flush: "post" },
);
const searchHitIds = computed(() => new Set(searchHits.value));
const searchCount = computed(() => {
  if (!searchOpen.value || !searchQuery.value.trim()) return "";
  const n = searchHits.value.length;
  if (!n) return t("graph.searchNoHits");
  return n === 1 ? t("graph.searchHitOne") : t("graph.searchHits", { n });
});
function rememberBranchOrder(id: string, order: number | undefined, pendingId?: string) {
  if (branchOrder.get(id) === order && (!pendingId || !branchOrder.has(pendingId))) return;
  if (pendingId) branchOrder.delete(pendingId);
  if (order === undefined) branchOrder.delete(id);
  else branchOrder.set(id, order);
  (layout.layout.branchOrders ??= {})[sessionKey.value] = [...branchOrder];
  void layout.save().catch((error) => notice.showNotice(String(error), "error"));
}
const filteredGraph = computed(() => {
  if (graphFilter.value === "all") return { nodes: nodes.value, edges: edges.value };
  const visible = new Set(filterIds.value);
  const byId = new Map(nodes.value.map((node) => [node.id, node]));
  // Preserve an open draft and its path even when its parent doesn't match.
  for (const node of nodes.value)
    if (node.type === "draft" || transientNodeIds.has(node.id)) {
      visible.add(node.id);
      let parent = node.type === "draft" ? draftParent.value : node.data?.node?.parentId;
      while (parent && !visible.has(parent)) {
        visible.add(parent);
        parent = byId.get(parent)?.data?.node?.parentId;
      }
    }
  return {
    nodes: nodes.value.filter((node) => visible.has(node.id)),
    edges: edges.value.filter((edge) => visible.has(edge.source) && visible.has(edge.target)),
  };
});
const renderGraph = computed(() => {
  const nodes = filteredGraph.value.nodes,
    edges = filteredGraph.value.edges;
  if (nodes.length < 500) return { nodes, edges };
  if (!flow.value) return { nodes: nodes.filter((node) => node.id === defaultFocusId()), edges: [] };
  const viewport = flow.value.getViewport();
  const size = flow.value.dimensions.value;
  const targets = new Set(
    nodes
      .filter((node) => {
        const x = node.position.x * viewport.zoom + viewport.x;
        const y = node.position.y * viewport.zoom + viewport.y;
        return (
          x < size.width + 100 &&
          x + 360 * viewport.zoom > -100 &&
          y < size.height + 100 &&
          y + 280 * viewport.zoom > -100
        );
      })
      .map((node) => node.id),
  );
  // A wide fork can have thousands of curves starting at one visible parent.
  // Keep incoming connections to visible cards; the overview shows the full tree.
  const visibleEdges = edges.filter((edge) => targets.has(edge.target));
  const included = new Set(targets);
  for (const edge of visibleEdges) included.add(edge.source);
  return { nodes: nodes.filter((node) => included.has(node.id)), edges: visibleEdges };
});

// Continue with the parent's level; saved preferences only fill missing settings.
function inheritThinking(parentId: string | null | undefined): string {
  const parent = parentId ? projection.value?.nodes.find((item) => item.id === parentId) : undefined;
  return parent?.footer?.thinkingLevel ?? session.userThinking ?? session.current?.runtime.thinkingLevel ?? "off";
}

function nodeContent(id: string) {
  const current = session.current;
  const node = current?.projection.nodes.find((item) => item.id === id);
  if (!current || !node) return { user: "", assistant: "" };
  const index = sessionEntryIndex(current.entries);
  const entries = node.rawEntryIds.flatMap((id) => index.get(id) ?? []);
  const messages = projectSession(entries, node.leafEntryId).messages.filter((message) => message.turnId === id);
  return {
    user: messages.find((message) => message.role === "user")?.text ?? node.title,
    images: messages.find((message) => message.role === "user")?.images,
    assistant: [...messages].reverse().find((message) => message.role === "assistant")?.text ?? node.preview,
  };
}
/** Older nodes live outside the snapshot window; load their turn before
 * showing or resending it, or the card would fall back to clipped text. */
function contentWindowRequest(node: GraphNode): Promise<void> | null {
  const index = sessionEntryIndex(session.current?.entries ?? []);
  if (node.rawEntryIds.every((id) => index.has(id))) return null;
  return session.fetchWindow(node.leafEntryId, 1);
}
async function loadNodeContent(node: GraphNode) {
  await contentWindowRequest(node);
}

function submittedNodeId(id: string, parentId: string | null) {
  const byId = new Map(projection.value?.nodes.map((node) => [node.id, node]));
  for (let node = byId.get(id); node; node = node.parentId ? byId.get(node.parentId) : undefined)
    if ((node.parentId ?? null) === parentId) return node.id;
}

function rebuild() {
  const value = projection.value;
  if (!value) {
    creatingDraft = undefined;
    activeTarget = undefined;
    activeValidNodeIds.clear();
    nodes.value = [];
    edges.value = [];
    return;
  }
  if (session.highlightedNode && !value.nodes.some((node) => node.id === session.highlightedNode))
    session.highlightedNode = null;
  let restoredLayout: Map<string, ManualPosition> | undefined;
  let restoredGeometry: Map<string, NodeGeometry> | undefined;
  // A workspace teardown can return directly to the same session key.
  if (activeSession !== sessionKey.value || !nodes.value.length) {
    ({ restoredLayout, restoredGeometry } = enterSession());
  }
  if (draftParent.value && !value.nodes.some((node) => node.id === draftParent.value)) resetDraft();
  const restoredSizes = new Map(
    [...(restoredGeometry ?? [])].map(([id, { width, height }]) => [id, { width, height }]),
  );
  const previousNodes = new Map(nodes.value.map((node) => [node.id, node]));
  const submittedRuns = trackSubmittedRuns(previousNodes, restoredGeometry);
  const placed = placeNodes(
    value,
    previousNodes,
    { layout: restoredLayout, geometry: restoredGeometry, sizes: restoredSizes },
    submittedRuns,
  );
  const children = new Map<string, typeof placed.nodes>();
  for (const node of placed.nodes) {
    if (!node.parentId) continue;
    const siblings = children.get(node.parentId) ?? [];
    siblings.push(node);
    children.set(node.parentId, siblings);
  }
  // While a submitted prompt is being processed the runtime is busy even though
  // the streaming flag only lands with the next snapshot, so both gate composing.
  const busy = !session.current?.graph && Boolean(session.current?.runtime.isStreaming || session.pendingPrompt);
  const turns = turnCards(value, placed, busy);
  const rootDraft = !placed.nodes.length;
  if (rootDraft) draftParent.value = null;
  // Graph branches own their submission state. Only the automatic root editor
  // (or a single-runtime session) follows sends from other input surfaces.
  const draftSending = Boolean(
    draftState.value.busy ||
    (!preparingSession.value &&
      (((rootDraft || !session.current?.graph) && session.pendingPrompt) ||
        (rootDraft && session.current?.graph?.runs.some((run) => run.status === "running" && run.pending)))),
  );
  const pendingTurns = pendingTurnCards(placed, children);
  const draft = draftCard(placed, children, rootDraft, draftSending);
  const nextNodes: RenderNode[] = [...turns, ...pendingTurns, ...(draft ? [draft.node] : [])];
  const nextEdges: Edge[] = value.edges.map((edge) => ({
    ...edge,
    class: "",
  }));
  for (const pending of pendingTurns)
    if (pending.data!.node.parentId && placed.positions.has(pending.data!.node.parentId))
      nextEdges.push({
        id: `edge:${pending.id}`,
        source: pending.data!.node.parentId,
        target: pending.id,
        class: "draft-edge",
        animated: true,
      });
  if (draft?.parent && !draftSending)
    nextEdges.push({
      id: `edge:${draft.id}`,
      source: draft.parent,
      target: draft.id,
      class: "draft-edge",
      animated: true,
    });
  addPendingRunCards(placed, children, nextNodes, nextEdges);
  markRunningEdges(nextNodes, nextEdges);
  seedGeometry(nextNodes, previousNodes, restoredSizes);
  transientNodeIds = new Set(nextNodes.slice(turns.length).map((node) => node.id));
  layoutBranches(nextNodes, restoredGeometry);
  const stableNodes = nextNodes.map((node) => {
    const previous = previousNodes.get(node.id);
    return previous &&
      previous.type === node.type &&
      previous.data === node.data &&
      previous.position.x === node.position.x &&
      previous.position.y === node.position.y
      ? previous
      : node;
  });
  if (stableNodes.length !== nodes.value.length || stableNodes.some((node, i) => node !== nodes.value[i]))
    nodes.value = stableNodes;
  if (
    nextEdges.length !== edges.value.length ||
    nextEdges.some((edge, i) => {
      const old = edges.value[i];
      return (
        !old ||
        edge.id !== old.id ||
        edge.source !== old.source ||
        edge.target !== old.target ||
        edge.class !== old.class ||
        edge.animated !== old.animated
      );
    })
  )
    edges.value = nextEdges;
  const ids = new Set(nodes.value.map((node) => node.id));
  for (const id of promptCache.keys()) if (!ids.has(id)) promptCache.delete(id);
  activeValidNodeIds = new Set(value.nodes.map((node) => node.id));
}

/** What the session left with comes back unchanged on return; a draft adopted into the session it asked for keeps its place. */
function enterSession() {
  const adoptDraft =
    creatingDraft === session.activeProjectId &&
    session.creation?.status === "ready" &&
    session.current?.session.path === session.creation.path;
  creatingDraft = preparingSession.value ? session.activeProjectId : undefined;
  const adoptedPosition = adoptDraft ? dragged.get("draft:root") : undefined;
  dragged.clear();
  if (adoptedPosition) dragged.set("draft:root", adoptedPosition);
  submissions = rememberedSubmissions.get(sessionKey.value) ?? new Map();
  rememberedSubmissions.set(sessionKey.value, submissions);
  activeTarget = currentLayoutTarget();
  const cachedPersisted = activeTarget
    ? layout.cachedGraphLayout(activeTarget.projectId, activeTarget.sessionPath)
    : undefined;
  if (cachedPersisted && activeTarget) applyLoadedGraphLayout(activeTarget, cachedPersisted);
  else if (cachedPersisted === undefined && activeTarget) void loadMissingGraphLayout(activeTarget);
  const restoredLayout = rememberedLayouts.get(sessionKey.value);
  const restoredGeometry = rememberedGeometry.get(sessionKey.value) ?? new Map();
  if (!sessionFocusedNodes.has(sessionKey.value)) sessionFocusedNodes.set(sessionKey.value, session.focusedNode);
  branchOrder.clear();
  orderSequence = 0;
  const saved = layout.layout.branchOrders?.[sessionKey.value];
  if (Array.isArray(saved))
    for (const entry of saved) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && Number.isSafeInteger(entry[1]) && entry[1] !== 0) {
        branchOrder.set(entry[0], entry[1]);
        orderSequence = Math.max(orderSequence, Math.abs(entry[1]));
      }
    }
  draftOrder = 0;
  promptCache.clear();
  activeSession = sessionKey.value;
  if (!adoptDraft) draftState.value = emptyDraft();
  draftParent.value = undefined;
  if (!adoptDraft) {
    draftModel.value = undefined;
    draftThinking.value = undefined;
  }
  clearSubmittedDraft();
  deleteError.value = "";
  return { restoredLayout, restoredGeometry };
}

/** The graph's runs, each submitted one pointing at its first turn, with its branch order carried along. */
function trackSubmittedRuns(
  previousNodes: Map<string, RenderNode>,
  restoredGeometry: Map<string, NodeGeometry> | undefined,
) {
  // Queued follow-ups advance a run's tip; hand off to its first submitted turn.
  const submittedRuns = (session.current?.graph?.runs ?? []).map((run) => {
    const submitted = run.requestId ? submissions.get(run.requestId) : undefined;
    return run.nodeId && submitted ? { ...run, nodeId: submittedNodeId(run.nodeId, submitted.parentId) ?? null } : run;
  });
  // The same submission changes ids as admission and the real turn arrive.
  for (const run of submittedRuns) {
    const pendingId = `pending:${run.runId}`;
    const submittedId = run.requestId ? `pending:${run.requestId}` : pendingId;
    const from = branchOrder.has(pendingId) ? pendingId : submittedId;
    const order = branchOrder.get(from);
    const to = run.nodeId ?? pendingId;
    if (order !== undefined) {
      // A failed preflight can still report the existing source node.
      const failedBeforeTurn = run.error && run.nodeId && (restoredGeometry ?? previousNodes).has(run.nodeId);
      if (failedBeforeTurn || (!run.nodeId && run.status !== "running")) rememberBranchOrder(from, undefined);
      else if (to !== from) rememberBranchOrder(to, order, from);
    }
  }
  return submittedRuns;
}

function placeNodes(
  value: SessionProjection,
  previousNodes: Map<string, RenderNode>,
  restored: {
    layout?: Map<string, ManualPosition>;
    geometry?: Map<string, NodeGeometry>;
    sizes: Map<string, { width: number; height: number }>;
  },
  submittedRuns: ReturnType<typeof trackSubmittedRuns>,
) {
  const { layout: restoredLayout, geometry: restoredGeometry, sizes: restoredSizes } = restored;
  // Settled positions use the same measured card sizes the pane renders, so
  // lanes track real heights instead of the fixed 280×146 estimate pitch.
  // Unmeasured nodes keep the estimate until Vue Flow reports dimensions; a
  // returning session starts from the sizes it left with.
  const sizes = new Map(
    value.nodes.map((n) => [
      n.id,
      previousNodes.get(n.id)?.dimensions ?? restoredSizes.get(n.id) ?? { width: 320, height: 146 },
    ]),
  );
  const calculated = layoutGraph(value, sizes, branchOrder);
  const positions = new Map(calculated.nodes.map((n) => [n.id, { x: n.x, y: n.y, width: n.width, height: n.height }]));
  const removed = autoPositions && [...autoPositions.keys()].some((id) => !positions.has(id));
  // Only deletions invalidate moved manual slots to close gaps. Adding a
  // branch must preserve the user's coordinates even when its auto slots move.
  // Transient cards (composer, pending) are never in the projection, so they keep a
  // slot made for them until they leave the screen.
  let manualChanged = false;
  for (const id of dragged.keys()) {
    const before = autoPositions?.get(id);
    const after = positions.get(id);
    if (!after && !before && nodes.value.some((node) => node.id === id)) continue;
    if (!after || (before && removed && (before.x !== after.x || before.y !== after.y))) {
      const removedSlot = dragged.get(id);
      dragged.delete(id);
      if (removedSlot && !removedSlot.yielded && !id.startsWith("draft:") && !id.startsWith("pending:"))
        manualChanged = true;
    }
  }
  // Restore pending slots before translating their ids to admitted turns.
  if (restoredLayout) {
    const ids = new Set([
      ...positions.keys(),
      ...session.currentPendingPrompts.map((pending) => pending.message.entryId),
    ]);
    if (!value.nodes.length) ids.add("draft:root");
    for (const run of session.current?.graph?.runs ?? []) {
      ids.add(`pending:${run.runId}`);
      if (run.requestId) ids.add(`pending:${run.requestId}`);
    }
    for (const [id, position] of restoredLayout) if (ids.has(id)) dragged.set(id, position);
  }
  for (const run of submittedRuns) {
    const pendingId = `pending:${run.runId}`;
    const submittedId = run.requestId ? `pending:${run.requestId}` : pendingId;
    const position =
      dragged.get(pendingId) ??
      dragged.get(submittedId) ??
      (run.requestId ? submissions.get(run.requestId)?.position : undefined);
    const failedBeforeTurn = run.error && run.nodeId && (restoredGeometry ?? previousNodes).has(run.nodeId);
    if (position && !failedBeforeTurn && (run.nodeId || run.status === "running")) {
      const id = run.nodeId ?? pendingId;
      if (!dragged.has(id)) {
        dragged.set(id, position);
        if (run.nodeId && !position.yielded && positions.has(run.nodeId)) {
          manualChanged = true;
          dirtySessions.add(sessionKey.value);
        }
      }
    }
    if (run.nodeId || run.status !== "running") dragged.delete(pendingId);
    if (submittedId !== pendingId) dragged.delete(submittedId);
    if (run.requestId && (run.nodeId || run.status !== "running")) submissions.delete(run.requestId);
  }
  if (activeTarget && !manualChanged) {
    const cached = layout.cachedGraphLayout(activeTarget.projectId, activeTarget.sessionPath);
    if (
      cached &&
      ((cached.nodes && Object.keys(cached.nodes).some((id) => !positions.has(id))) ||
        (cached.focusedNode && !positions.has(cached.focusedNode)))
    ) {
      manualChanged = true;
    }
  }
  if (manualChanged && activeTarget) scheduleGraphLayoutSave();
  for (const pending of session.currentPendingPrompts) {
    const position = pending.requestId
      ? submissions.get(pending.requestId)?.position
      : pending.targetNodeId === draftParent.value
        ? dragged.get(draftParent.value ? `draft:${draftParent.value}` : "draft:root")
        : undefined;
    if (position && !dragged.has(pending.message.entryId)) dragged.set(pending.message.entryId, position);
  }
  autoPositions = positions;
  return {
    positions,
    nodes: value.nodes.map((node) => ({ ...node, ...positions.get(node.id)!, ...dragged.get(node.id) })),
  };
}
type Placement = ReturnType<typeof placeNodes>;

function turnCards(value: SessionProjection, placed: Placement, busy: boolean): Node<PromptNodeData>[] {
  const active = new Set(value.activeBranchNodeIds);
  return placed.nodes.map((node, index) => ({
    id: node.id,
    type: "prompt",
    position: { x: node.x, y: node.y },
    data: stablePrompt({
      node: value.nodes[index]!,
      sessionPath: session.current?.session.path,
      active: active.has(node.id),
      current: value.activeNodeId === node.id,
      runnable: Boolean(session.current?.runtime.available && !busy && node.forkable !== false),
      running: node.running,
      compacting: () =>
        Boolean(
          session.current?.graph
            ? session.runFor(node.id)?.runtime?.isCompacting
            : session.current?.runtime.isCompacting,
        ),
      blockedReason: busy ? "graph.blockedStreaming" : "graph.blockedReadonly",
      content: () => nodeContent(node.id),
      onLoadContent: () => loadNodeContent(node),
      activity: () => session.activityFor(node.id),
      searchHit: searchHitIds.value.has(node.id),
      filterContext: !matchesGraphFilter(node, graphFilter.value),
      onEditLabel: canEditLabel(node) ? () => editLabel(node) : undefined,
      onCompose: (direction) => compose(node.id, direction),
      onOpenPanel: session.current?.graph ? () => openChatColumn(node.id) : undefined,
      onRetry:
        node.hasError && Boolean(session.current?.runtime.available && !busy && node.forkable !== false)
          ? () => {
              void retryTurn(node.id);
            }
          : undefined,
      onExportSession: session.current?.graph
        ? (direction) => {
            void exportSession(node.id, direction);
          }
        : undefined,
      // The viewed node is the export boundary. Keep its id live:
      // focus moves do not rebuild cards, and activeNodeId is the main cursor.
      viewedNodeId: session.current?.graph
        ? () =>
            session.focusedNode && !session.focusedNode.startsWith("pending:")
              ? session.focusedNode
              : (session.current?.projection.activeNodeId ?? null)
        : undefined,
      exportBlockedReason: node.running
        ? "graph.blockedStreaming"
        : !session.current?.runtime.available
          ? "graph.blockedReadonly"
          : undefined,
      onDelete: () => {
        void deleteNode(node.id);
      },
      deleteBlockedReason: session.deleteBlockedReason,
    }),
  }));
}

function pendingTurnCards(placed: Placement, children: Map<string, Placement["nodes"]>): Node<PromptNodeData>[] {
  // The submitted prompt renders as a result-shaped node showing the agent at
  // work until the real node arrives with the settled snapshot.
  return (preparingSession.value ? [] : session.currentPendingPrompts)
    .filter(
      (pending) =>
        !pending.requestId || !session.current?.graph?.runs.some((run) => run.requestId === pending.requestId),
    )
    .map((pending): Node<PromptNodeData> => {
      const pendingParent = pending.targetNodeId
        ? placed.nodes.find((node) => node.id === pending.targetNodeId)
        : undefined;
      const pendingSiblings = pendingParent ? (children.get(pendingParent.id) ?? []) : [];
      return {
        id: pending.message.entryId,
        type: "prompt",
        position: pendingParent
          ? {
              x: pendingParent.x + pendingParent.width + 92,
              y: pendingSiblings.length ? Math.max(...pendingSiblings.map((node) => node.y)) + 178 : pendingParent.y,
            }
          : { x: 48, y: 48 },
        data: {
          node: {
            id: pending.message.entryId,
            userEntryId: pending.message.entryId,
            parentId: pending.targetNodeId,
            title:
              clipText(pending.message.text, 58) ||
              (pending.message.images?.length ? `🖼 × ${pending.message.images.length}` : "Untitled prompt"),
            imageCount: pending.message.images?.length,
            preview: "",
            timestamp: pending.message.timestamp,
            rawEntryIds: [pending.message.entryId],
            leafEntryId: pending.message.entryId,
            toolCallCount: 0,
            hasError: false,
            depth: (pendingParent?.depth ?? -1) + 1,
            footer: {
              model: pending.model ?? null,
              thinkingLevel: pending.thinkingLevel ?? "",
            },
          } satisfies GraphNode,
          active: true,
          current: false,
          running: true,
          runnable: false,
          blockedReason: "graph.blockedStreaming",
          content: () => ({
            user: pending.message.text,
            images: pending.message.images,
            assistant: t("graph.agentRunning"),
          }),
          onCompose: () => {},
        },
      };
    });
}

/** The composer card under the chosen parent, or the root one of an empty session. */
function draftCard(
  placed: Placement,
  children: Map<string, Placement["nodes"]>,
  rootDraft: boolean,
  draftSending: boolean,
) {
  const parent = draftParent.value ? placed.nodes.find((node) => node.id === draftParent.value) : undefined;
  const model =
    draftModel.value === undefined
      ? (modelForContinuation(parent?.footer) ?? session.current?.runtime.model ?? null)
      : draftModel.value;
  const thinkingLevel = draftThinking.value ?? inheritThinking(draftParent.value);
  const draftId = parent ? `draft:${parent.id}` : "draft:root";
  const siblings = parent ? (children.get(parent.id) ?? []) : [];
  if (!(parent || rootDraft)) return undefined;
  const draft: Node<DraftNodeData> = {
    id: draftId,
    type: "draft",
    dragHandle: ".draft-drag-handle",
    // Keep the editor mounted for failure recovery, but hidden through both
    // the local submission and the server's pending-to-real-node handoff.
    style: { visibility: draftSending ? "hidden" : "visible", pointerEvents: draftSending ? "none" : "auto" },
    position: parent
      ? {
          x: parent.x + parent.width + 92,
          y: siblings.length ? Math.max(...siblings.map((node) => node.y)) + 178 : parent.y,
        }
      : { x: 48, y: 48 },
    data: {
      draftState: draftState.value,
      parentId: parent?.id ?? null,
      runnable: !preparingSession.value && Boolean(session.current?.runtime.available),
      initializing: session.creating,
      creationError: session.creation?.status === "failed" ? session.creation.error : undefined,
      onRetry:
        session.creation?.status === "failed"
          ? () => {
              void session.create().catch((error) => notice.showNotice(String(error), "error"));
            }
          : undefined,
      model,
      thinkingLevel,
      models: session.models,
      personas: settings.settings?.app.personas ?? [],
      promptOverride: session.promptOverrideAt(parent?.id ?? null),
      onModel: (next) => {
        void setDraftModel(next);
      },
      onThinking: setDraftThinking,
      onCancel: parent ? cancelDraft : undefined,
      onSubmit: submitDraft,
    },
  };
  return { node: draft, parent: parent?.id, id: draftId };
}

/** Cards for queued inputs the graph has admitted but not written as turns yet. */
function addPendingRunCards(
  placed: Placement,
  children: Map<string, Placement["nodes"]>,
  nextNodes: RenderNode[],
  nextEdges: Edge[],
) {
  const pendingRows = new Map<string | null, number>();
  for (const run of preparingSession.value ? [] : (session.current?.graph?.runs ?? [])) {
    if (!run.pending || run.status !== "running") continue;
    const parentId = run.pending.parentNodeId;
    const anchor = placed.nodes.find((n) => n.id === parentId);
    const offset = pendingRows.get(parentId) ?? 0;
    pendingRows.set(parentId, offset + 1);
    const siblings = parentId ? (children.get(parentId) ?? []) : placed.nodes;
    const id = `pending:${run.runId}`;
    const submitted = session.currentPendingPrompts.find(
      (prompt) => prompt.requestId && prompt.requestId === run.requestId,
    );
    const pendingModel = run.pending.model ?? submitted?.model ?? run.runtime?.model ?? null;
    const model = pendingModel?.name
      ? pendingModel
      : (session.models.find((model) => model.provider === pendingModel?.provider && model.id === pendingModel.id) ??
        pendingModel);
    const node: GraphNode = {
      id,
      userEntryId: id,
      parentId,
      title: clipText(run.pending.text, 58),
      ...(run.pending.label ? { label: run.pending.label } : {}),
      preview: "",
      imageCount: run.pending.images?.length,
      timestamp: run.pending.timestamp ?? submitted?.message.timestamp ?? "",
      metrics:
        run.runtime?.timing && run.runtime.timing.startedAt === run.pending.timestamp ? run.runtime.timing : undefined,
      footer: {
        model,
        thinkingLevel: run.pending.thinkingLevel ?? submitted?.thinkingLevel ?? run.runtime?.thinkingLevel ?? "",
      },
      rawEntryIds: [],
      leafEntryId: id,
      toolCallCount: 0,
      hasError: false,
      depth: (anchor?.depth ?? -1) + 1,
    };
    nextNodes.push({
      id,
      type: "prompt",
      position: {
        x: anchor ? anchor.x + anchor.width + 92 : 48,
        y: (siblings.length ? Math.max(...siblings.map((n) => n.y)) + 178 : (anchor?.y ?? 48)) + offset * 178,
      },
      data: {
        node,
        active: true,
        current: false,
        running: true,
        runnable: false,
        compacting: () => Boolean(session.runFor(id)?.runtime?.isCompacting),
        activity: () => session.activityFor(id),
        blockedReason: "graph.blockedStreaming",
        content: () => ({ user: run.pending!.text, assistant: t("graph.agentRunning"), images: run.pending!.images }),
        onCompose: () => {},
      },
    });
    if (parentId) nextEdges.push({ id: `edge:${id}`, source: parentId, target: id, animated: true });
  }
}

function markRunningEdges(nextNodes: RenderNode[], nextEdges: Edge[]) {
  // Highlight paths to running turns, including submitted turns awaiting a node.
  // Shared ancestors are visited once, even when multiple branches are running.
  const parents = new Map<string, string | null>(
    nextNodes.filter((node) => node.type === "prompt").map((node) => [node.id, node.data.node.parentId]),
  );
  const runningPath = new Set<string>();
  for (const node of nextNodes) {
    if (node.type !== "prompt" || !node.data.running) continue;
    let id: string | null = node.id;
    while (id && !runningPath.has(id)) {
      runningPath.add(id);
      id = parents.get(id) ?? null;
    }
  }
  for (const edge of nextEdges) {
    if (runningPath.has(edge.source) && runningPath.has(edge.target)) edge.class = "running-edge";
  }
}

function seedGeometry(
  nextNodes: RenderNode[],
  previousNodes: Map<string, RenderNode>,
  restoredSizes: Map<string, { width: number; height: number }>,
) {
  // Vue Flow treats zero-size, unmeasured nodes as visible everywhere. Supply
  // initial dimensions so opening a large graph never mounts all its cards.
  for (const node of nextNodes) {
    const existing = flow.value?.findNode(node.id);
    const previous = previousNodes.get(node.id);
    Object.assign(node, {
      dimensions: existing?.dimensions.width
        ? existing.dimensions
        : (previous?.dimensions ??
          restoredSizes.get(node.id) ??
          (node.type === "draft" ? DRAFT_SIZE : { width: 320, height: 146 })),
      handleBounds: existing?.handleBounds.source?.length
        ? existing.handleBounds
        : (previous?.handleBounds ?? {
            source: [{ type: "source", nodeId: node.id, position: "right", x: 316, y: 69, width: 8, height: 8 }],
            target: [{ type: "target", nodeId: node.id, position: "left", x: -4, y: 69, width: 8, height: 8 }],
          }),
    });
  }
}

function layoutBranches(items: RenderNode[], restored?: Map<string, NodeGeometry>) {
  // Runs on every rebuild and resize so settled lanes follow measured card
  // heights; transients reserve vertical space but never widen columns, and a
  // draft's reservation is capped at its opening slot so growth only overlays.
  const visible = items.filter((node) => typeof node.style === "function" || node.style?.visibility !== "hidden");
  const depths = new Map(projection.value?.nodes.map((node) => [node.id, node.depth]));
  const tree = visible.map((node) =>
    node.type === "draft"
      ? {
          id: node.id,
          parentId: node.data.parentId,
          timestamp: "\uffff",
          depth: (depths.get(node.data.parentId) ?? -1) + 1,
        }
      : { ...node.data.node, timestamp: transientNodeIds.has(node.id) ? "\uffff" : node.data.node.timestamp },
  );
  const order = new Map(branchOrder);
  if (draftParent.value !== undefined)
    order.set(draftParent.value ? `draft:${draftParent.value}` : "draft:root", draftOrder);
  const pending = !session.current?.graph && session.pendingPrompt;
  if (pending && pending.targetNodeId === draftParent.value) order.set(pending.message.entryId, draftOrder);
  const placed = layoutGraph(
    { nodes: tree },
    new Map(
      visible.map((node) => [
        node.id,
        node.type === "draft" ? { width: node.dimensions!.width, height: DRAFT_SIZE.height } : node.dimensions!,
      ]),
    ),
    order,
    transientNodeIds,
  );
  layoutGeometry = new Map(placed.nodes.map(({ id, x, y, width, height }) => [id, { x, y, width, height }]));
  // On return, use this session's geometry rather than the outgoing session's IDs.
  const known = new Set(restored?.keys() ?? nodes.value.map((node) => node.id));
  // Newly added cards and old cards displaced while away must make way for pins.
  // Hold cards that made way so the next rebuild cannot drop them onto the pin.
  for (const [id, position] of reserveManualPositions(
    placed.nodes,
    dragged,
    new Set(visible.filter((node) => !known.has(node.id)).map((node) => node.id)),
    restored,
  ))
    dragged.set(id, position);
  let moved = false;
  for (let i = 0; i < visible.length; i++) {
    const node = visible[i]!,
      position = placed.nodes[i]!;
    if (node.position.x === position.x && node.position.y === position.y) continue;
    node.position = { x: position.x, y: position.y };
    moved = true;
  }
  return moved;
}

let selectionRequest = 0;
let centerRequest = 0;
onBeforeUnmount(() => {
  selectionRequest++;
  centerRequest++;
  retryRequest++;
  flow.value = undefined;
});

async function select(id: string, openChat = false) {
  if (id.startsWith("draft:") || (id.startsWith("pending:") && !session.current?.graph)) return;
  const request = ++selectionRequest;
  centerRequest++;
  const current = session.current?.session.path;
  const mode = layout.mode;
  if (openChat && mode === "canvas") layout.activeChatColumn = null;
  await session.selectNode(id);
  if (mode !== layout.mode || !graphVisible.value) return;
  if (openChat && graphFilter.value !== "all" && !filterIds.value.has(id)) graphFilter.value = "all";
  const openingChat = openChat && layout.chatCollapsed;
  if (openingChat) {
    void layout.setCollapsed("chat", false);
    await nextTick();
    await whenTransitionsSettle(isPanelElement);
  }
  if (request !== selectionRequest || current !== session.current?.session.path || session.focusedNode !== id) return;
  if (!focusNodeVisible()) await center(id, { animate: false });
}

async function deleteNode(id: string, propagate = false) {
  deleteError.value = "";
  const request = ++centerRequest;
  const view = session.viewRequest;
  const key = sessionKey.value;
  try {
    await session.deleteNode(id);
    // The projection watcher rebuilds the graph. Keep the viewport stable unless
    // the surviving focus moved out of view, and yield to navigation during IO.
    await nextTick();
    if (request === centerRequest && view === session.viewRequest && key === sessionKey.value && !focusNodeVisible())
      await center(defaultFocusId(), { animate: false });
  } catch (error) {
    deleteError.value = String(error);
    if (propagate) throw error;
  }
}

async function exportSession(id: string, direction: "ancestors" | "descendants", propagate = false) {
  try {
    const result = await session.exportBranchSession(id, direction);
    if (result?.path) notice.showNotice(t("notice.exportedTo", { path: result.path }));
    return result;
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
    if (propagate) throw error;
  }
}

const archiveOpen = ref(false);
const archiveGraph = ref("");
const archiveBusy = ref(false);
const archiveRemote = ref(false);
const archiveResult = ref<{
  path: string;
  generated: number;
  reused: number;
  nodeCount: number;
  pendingCount?: number;
}>();
const archiveError = ref("");
let archiveRequest = 0;
watch(sessionKey, () => {
  ++archiveRequest;
  archiveOpen.value = false;
  archiveBusy.value = false;
  archiveGraph.value = "";
  archiveResult.value = undefined;
  archiveError.value = "";
});
async function generateArchive() {
  const graphId = session.current?.graph?.id;
  if (!graphId || archiveBusy.value) return;
  const request = ++archiveRequest;
  archiveOpen.value = true;
  archiveBusy.value = true;
  archiveGraph.value = graphId;
  archiveRemote.value = !!session.projects.find((project) => project.id === session.activeProjectId)?.project.remote;
  archiveResult.value = undefined;
  archiveError.value = "";
  try {
    const result = await session.control<NonNullable<typeof archiveResult.value>>({
      action: "archiveConversation",
      graphId,
    });
    if (request === archiveRequest) archiveResult.value = result;
  } catch (error) {
    if (request === archiveRequest) archiveError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (request === archiveRequest) archiveBusy.value = false;
  }
}
async function cancelArchive() {
  const request = archiveRequest;
  try {
    await session.control({ action: "abortConversationArchive", graphId: archiveGraph.value });
  } catch (error) {
    if (request === archiveRequest) archiveError.value = error instanceof Error ? error.message : String(error);
  }
}
async function openArchive() {
  if (!archiveResult.value) return;
  const request = archiveRequest;
  try {
    await desktop.invoke("app.openFileLink", { href: archiveResult.value.path });
  } catch (error) {
    if (request === archiveRequest) archiveError.value = error instanceof Error ? error.message : String(error);
  }
}

async function reopenSession() {
  const path = session.current?.session.path;
  if (!path || reopeningSession.value) return;
  reopeningSession.value = true;
  deleteError.value = "";
  reopenError.value = "";
  try {
    await session.open(path);
  } catch (error) {
    reopenError.value = String(error);
  } finally {
    reopeningSession.value = false;
  }
}

async function compose(id: string | null, direction?: BranchDirection, focusDraft = true) {
  ++retryRequest;
  if (draftParent.value !== id) resetDraft();
  draftOrder = direction === "up" ? -++orderSequence : direction === "down" ? ++orderSequence : 0;
  const node = projection.value?.nodes.find((item) => item.id === id);
  draftParent.value = id;
  draftModel.value = modelForContinuation(node?.footer) ?? session.current?.runtime.model ?? null;
  draftThinking.value = undefined;
  rebuild();
  await center(`draft:${id ?? "root"}`, { ensureReadable: true, focusDraft });
}

async function setDraftModel(model: RuntimeModel) {
  draftModel.value = model;
  if (model.reasoning === false) draftThinking.value = "off";
  rebuild();
  await session.setDefaultModel(model);
}
function setDraftThinking(level: string, explicit: boolean) {
  if (explicit) session.setUserThinking(level);
  draftThinking.value = level;
  rebuild();
}

// Retry reopens the failed turn's prompt as a draft attached to its parent, so
// submitting grows a sibling branch and the failed turn stays untouched. A
// failed root turn has no earlier parent; its draft attaches to itself, which
// continues that branch — the failure remains visible in the history either way.
async function retryTurn(id: string, focusDraft = true) {
  const node = projection.value?.nodes.find((item) => item.id === id);
  if (!node) return;
  const graph = session.current?.graph;
  const request = ++retryRequest,
    view = session.viewRequest,
    key = sessionKey.value;
  const draft = draftState.value,
    text = draft.text,
    attached = [...draft.images];
  const model = draftModel.value,
    thinking = draftThinking.value;
  const focus = session.focusedNode;
  const generation = session.poolGeneration;
  const isCurrent = () =>
    request === retryRequest &&
    view === session.viewRequest &&
    key === sessionKey.value &&
    generation === session.poolGeneration &&
    graph?.epoch === session.current?.graph?.epoch &&
    focus === session.focusedNode &&
    draftState.value === draft &&
    draft.text === text &&
    !draft.busy &&
    !draft.readingImages &&
    draftModel.value === model &&
    draftThinking.value === thinking &&
    draft.images.length === attached.length &&
    draft.images.every((image, index) => image === attached[index]) &&
    session.current?.runtime.available &&
    projection.value?.nodes.some((node) => node.id === id);
  // Capture the draft before either history or image IO can yield.
  const loading = contentWindowRequest(node);
  if (loading) await loading;
  if (!isCurrent()) return;
  const index = sessionEntryIndex(session.current?.entries ?? []);
  if (!node.rawEntryIds.every((entryId) => index.has(entryId))) {
    notice.showNotice(t("notice.historyUnavailable"), "error");
    return;
  }
  const content = nodeContent(id);
  if (!content.user.trim() && !content.images?.length) return;
  let images: PromptImage[];
  try {
    images = await Promise.all((content.images ?? []).map(sessionImageData));
  } catch (error) {
    if (isCurrent()) notice.showNotice(error instanceof Error ? error.message : String(error), "error");
    return;
  }
  if (!isCurrent()) return;
  const parent = node.parentId ?? node.id;
  const parentNode = projection.value?.nodes.find((item) => item.id === parent);
  resetDraft();
  draftParent.value = parent;
  // A retry continues the branch only from its tip; anywhere else it opens as
  // an explicit branch below, not an unmarked fork in the mainline row.
  draftOrder = parentNode?.continuable === false ? ++orderSequence : 0;
  draftModel.value =
    modelForContinuation(node.footer) ??
    modelForContinuation(parentNode?.footer) ??
    session.current?.runtime.model ??
    null;
  draftThinking.value = undefined;
  draftState.value = { ...emptyDraft(), text: content.user, images };
  rebuild();
  await center(`draft:${parent}`, { ensureReadable: true, focusDraft });
}

async function toggleSearch() {
  searchOpen.value = !searchOpen.value;
  if (!searchOpen.value) {
    searchQuery.value = "";
    searchPosition.value = -1;
  } else {
    await nextTick();
    searchInput.value?.$el.focus({ preventScroll: true });
  }
}

async function stepSearch(back: boolean) {
  const hits = searchHits.value;
  if (!hits.length) return;
  searchPosition.value = (searchPosition.value + (back ? -1 : 1) + hits.length) % hits.length;
  await select(hits[searchPosition.value]!, true);
}

watch(searchQuery, () => {
  searchPosition.value = -1;
});

function cancelDraft() {
  resetDraft();
  rebuild();
}

function resetDraft() {
  ++retryRequest;
  dragged.delete(draftParent.value ? `draft:${draftParent.value}` : "draft:root");
  draftState.value = emptyDraft();
  draftParent.value = undefined;
  draftModel.value = undefined;
  draftThinking.value = undefined;
  draftOrder = 0;
}

async function submitDraft(text: string, images?: PromptImage[]) {
  const order = draftOrder;
  const targetSession = sessionKey.value;
  const targetDraft = draftState.value;
  const targetSubmissions = submissions;
  const parentId = draftParent.value ?? null;
  const existingNodes = projection.value?.nodes ?? [];
  const slot = dragged.get(draftParent.value ? `draft:${draftParent.value}` : "draft:root");
  const position = slot && !slot.yielded ? { ...slot } : undefined;
  const requestId = session.current?.graph ? crypto.randomUUID() : undefined;
  if (requestId && order) rememberBranchOrder(`pending:${requestId}`, order);
  if (requestId) submissions.set(requestId, { parentId, position });
  const delivered = await runDraftSubmit(
    parentId,
    text,
    draftModel.value,
    draftThinking.value ?? inheritThinking(draftParent.value),
    images,
    requestId || targetDraft.worktree || targetDraft.promptOverride !== undefined
      ? {
          ...(requestId ? { requestId, ...(order ? { forceFork: true } : {}) } : {}),
          ...(targetDraft.worktree
            ? {
                worktree: true,
                ...(targetDraft.worktreeBranch?.trim() ? { worktreeBranch: targetDraft.worktreeBranch.trim() } : {}),
              }
            : {}),
          ...(targetDraft.promptOverride !== undefined ? { promptOverride: targetDraft.promptOverride } : {}),
        }
      : undefined,
  );
  if (!delivered) {
    targetDraft.error = submitError.value;
    if (requestId && targetSession === sessionKey.value) rememberBranchOrder(`pending:${requestId}`, undefined);
    if (requestId) targetSubmissions.delete(requestId);
    return false;
  }
  if (targetSession !== sessionKey.value) return true;
  const id =
    requestId && delivered.nodeId && !delivered.nodeId.startsWith("pending:")
      ? submittedNodeId(delivered.nodeId, parentId)
      : delivered.nodeId;
  if (id && order) rememberBranchOrder(id, order, requestId ? `pending:${requestId}` : undefined);
  const submittedPosition = requestId ? targetSubmissions.get(requestId)?.position : position;
  if (id && submittedPosition && !existingNodes.some((node) => node.id === id)) {
    if (!dragged.has(id)) {
      dragged.set(id, submittedPosition);
      if (!id.startsWith("pending:") && !submittedPosition.yielded) {
        dirtySessions.add(sessionKey.value);
        scheduleGraphLayoutSave();
      }
    }
  }
  if (requestId && !id?.startsWith("pending:")) submissions.delete(requestId);
  if (targetDraft !== draftState.value) {
    rebuild();
    return true;
  }
  if (session.current?.graph) {
    resetDraft();
    rebuild();
    await center(session.focusedNode ?? undefined, { ensureReadable: true });
    return true;
  }
  const acceptedId = acceptSubmittedNode();
  if (acceptedId) {
    rebuild();
    await center(acceptedId, { ensureReadable: true });
  }
  return true;
}

function acceptSubmittedNode() {
  const id = acceptSubmittedDraft();
  if (id && draftOrder && activeSession === sessionKey.value) rememberBranchOrder(id, draftOrder);
  if (id) {
    const position = dragged.get(draftParent.value ? `draft:${draftParent.value}` : "draft:root");
    if (position) {
      dragged.set(id, position);
      if (!position.yielded && !id.startsWith("draft:") && !id.startsWith("pending:")) {
        dirtySessions.add(sessionKey.value);
        scheduleGraphLayoutSave();
      }
    }
    resetDraft();
  }
  return id;
}

// One click discards every manual slot: the automatic layout then puts each
// branch back into its own lane, and the current card comes back into view.
async function tidy() {
  dragged.clear();
  // Reset coordinates while retaining the original turn's identity and order.
  for (const submission of submissions.values()) delete submission.position;
  rememberedLayouts.delete(sessionKey.value);
  rememberedViewports.delete(viewportKey(sessionKey.value));
  persistedViewportModes.get(sessionKey.value)?.delete(layout.mode);
  dirtySessions.add(sessionKey.value);
  rebuild();
  scheduleGraphLayoutSave();
  await center(defaultFocusId(), { ensureReadable: true });
}

function defaultFocusId() {
  const value = projection.value;
  if (!value) return undefined;
  if (value.nodes.length) return session.focusedNode ?? value.activeNodeId;
  return session.pendingPrompt?.message.entryId ?? "draft:root";
}

const isPanelElement = (target: Element) =>
  target.matches(".workbench-splitter > [data-panel], .navigator-container, #pixie-session-panel");
const viewportKey = (key: string, mode = layout.mode) => `${mode}:${key}`;

async function center(
  id = defaultFocusId(),
  options: { ensureReadable?: boolean; animate?: boolean; focusDraft?: boolean } = {},
) {
  const mode = layout.mode;
  const { ensureReadable = false, animate = true, focusDraft = mode === "canvas" } = options;
  const request = ++centerRequest;
  if (!graphVisible.value || !flow.value || !id) return;
  await nextTick();
  await nextFrame();
  if (ensureReadable) await whenTransitionsSettle(isPanelElement);
  if (request !== centerRequest || !flow.value) return;
  const node = flow.value.findNode(id);
  const cached = nodes.value.find((node) => node.id === id);
  const position = node?.computedPosition ?? cached?.position;
  // Large graphs remove offscreen nodes from Vue Flow. Retain their measured
  // size when centering, rather than falling back to an inaccurate card estimate.
  const size = node?.dimensions ?? cached?.dimensions;
  if (!position) return;
  const viewport = flow.value.getViewport();
  const pane = flow.value.dimensions.value;
  const nodeWidth = size?.width || (id.startsWith("draft:") ? DRAFT_SIZE.width : 320);
  const nodeHeight = size?.height || (id.startsWith("draft:") ? DRAFT_SIZE.height : 146);
  let zoom = ensureReadable ? Math.max(viewport.zoom, readableZoom) : viewport.zoom;
  if (layout.mode === "pixie" && pane.width > 0 && pane.height > 0) {
    const fitZoom = Math.max(0.25, Math.min((pane.width - 24) / nodeWidth, (pane.height - 24) / nodeHeight));
    zoom = Math.min(zoom, fitZoom);
  }
  const distant =
    Math.hypot(
      position.x * viewport.zoom + viewport.x - pane.width / 2,
      position.y * viewport.zoom + viewport.y - pane.height / 2,
    ) >
    Math.hypot(pane.width, pane.height) * 2;
  await flow.value.setCenter(
    position.x + nodeWidth / 2,
    position.y + nodeHeight / 2,
    // D3's zoom interpolation zooms far out between distant nodes, transiently
    // mounting thousands of cards. Jump directly across large branches.
    { zoom, duration: animate && !distant ? 280 : 0 },
  );
  if (request !== centerRequest || mode !== layout.mode) return;
  if (focusDraft && id.startsWith("draft:"))
    document.querySelector<HTMLTextAreaElement>(".draft-node textarea")?.focus({ preventScroll: true });
}

watch(
  [graphFilter, () => layout.mode],
  async ([filter, mode], [, previousMode]) => {
    if (mode !== previousMode || filter === "all") return;
    const target = projection.value?.nodes.find((node) => matchesGraphFilter(node, filter));
    if (target) await center(target.id, { ensureReadable: true, animate: false });
  },
  { flush: "post" },
);

// A session switch resumes that session's remembered viewport instead of
// re-centering; sessions seen for the first time still focus their active node.
async function restoreView() {
  if (!graphVisible.value) return;
  const saved = rememberedViewports.get(viewportKey(sessionKey.value));
  if (!saved) {
    await center(defaultFocusId(), { ensureReadable: true });
    restoringSessionViewport = false;
    return;
  }
  // Cancel any in-flight centering so it cannot override the restore. A 1ms
  // transition is visually instant, but it interrupts a running 280ms center
  // animation (d3 same-name transitions), so the restore is the final word.
  const request = ++centerRequest;
  await nextTick();
  if (request !== centerRequest || !flow.value) return;
  await flow.value.setViewport(saved, { duration: 1 });
  if (request === centerRequest) restoringSessionViewport = false;
}

let restoringModeViewport: number | undefined;
watch(
  [() => layout.mode, graphVisible],
  async ([, visible], [previous, wasVisible]) => {
    const request = ++centerRequest;
    const view = flow.value;
    const key = sessionKey.value;
    if (!view || !session.current) return;
    // Store only viewports the user could see. A hidden preview still measures.
    if (
      wasVisible &&
      restoringModeViewport === undefined &&
      !restoringSessionViewport &&
      (booted.value || !rememberedViewports.has(viewportKey(key, previous)))
    ) {
      rememberedViewports.set(viewportKey(key, previous), view.getViewport());
      if (persistedViewportModes.get(key)?.has(previous)) scheduleGraphLayoutSave();
    }
    if (!visible) return;
    restoringModeViewport = request;
    try {
      await whenTransitionsSettle(isPanelElement);
      if (request === centerRequest && view === flow.value && key === sessionKey.value) await restoreView();
    } finally {
      if (restoringModeViewport === request) restoringModeViewport = undefined;
    }
  },
  { flush: "sync" },
);

// The minimap colors nodes by the same running flag the pane cards use.
// Only prompt nodes carry the flag, so gate on the node type: draft nodes
// must never light up even if DraftNodeData grows a running field someday.
// Amber --running contrasts with the blue/green accent nodes around it.
function minimapNodeRunning(node: FlowNode) {
  return node.type === "prompt" && (node.data as PromptNodeData | undefined)?.running === true;
}

function minimapNodeColor(node: FlowNode) {
  return minimapNodeRunning(node) ? "var(--running)" : "var(--accent)";
}

function isUserViewportEvent(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  if (typeof WheelEvent !== "undefined" && event instanceof WheelEvent) return true;
  return "sourceEvent" in event && Boolean((event as { sourceEvent?: unknown }).sourceEvent);
}

function recordUserViewport(viewport = flow.value?.getViewport()) {
  if (!booted.value || !graphVisible.value || restoringModeViewport !== undefined || !viewport || !activeSession)
    return;
  restoringSessionViewport = false;
  rememberedViewports.set(viewportKey(activeSession), viewport);
  let modes = persistedViewportModes.get(activeSession);
  if (!modes) {
    modes = new Set();
    persistedViewportModes.set(activeSession, modes);
  }
  modes.add(layout.mode);
  dirtySessions.add(activeSession);
  scheduleGraphLayoutSave();
}

function noteMinimapInteraction() {
  lastMinimapInteraction = Date.now();
}

function onMoveEnd(payload: { event?: unknown; flowTransform: ViewportTransform }) {
  if (!isUserViewportEvent(payload?.event) && Date.now() - lastMinimapInteraction >= 500) return;
  recordUserViewport(payload.flowTransform);
}

async function navigateMinimap({ position }: { position: { x: number; y: number } }) {
  centerRequest++;
  if (!flow.value) return;
  // MiniMap emits graph coordinates, but pannable only wires dragging, not
  // click-to-navigate. Jump without a zoom animation, as GraphOverview does.
  await flow.value.setCenter(position.x, position.y, { zoom: flow.value.getViewport().zoom });
  recordUserViewport();
}

function focusNodeVisible(id = defaultFocusId(), pane = flow.value?.dimensions.value) {
  if (!graphVisible.value || !id || !flow.value || !pane) return true;
  const node = flow.value.findNode(id);
  const cached = nodes.value.find((node) => node.id === id);
  const position = node?.computedPosition ?? cached?.position;
  const size = node?.dimensions ?? cached?.dimensions;
  if (!position || !size?.width || !size.height) return false;
  const viewport = flow.value.getViewport();
  const left = position.x * viewport.zoom + viewport.x;
  const top = position.y * viewport.zoom + viewport.y;
  const right = left + size.width * viewport.zoom;
  const bottom = top + size.height * viewport.zoom;
  const tolerance = 8;
  return (
    left >= -tolerance && top >= -tolerance && right <= pane.width + tolerance && bottom <= pane.height + tolerance
  );
}

// When splitter transitions resize the pane, wait until they truly settle
// (event-driven, not a fixed 340ms guess) and only then bring the focus node
// back into view if the new bounds clipped it.
let recenterPending = false;

watch(
  () => flow.value?.dimensions.value,
  (size, previous) => {
    if (!graphVisible.value || !booted.value || !size || !previous) return;
    if (Math.abs(size.width - previous.width) < 1 && Math.abs(size.height - previous.height) < 1) return;
    if (restoringModeViewport !== undefined || recenterPending || !focusNodeVisible(defaultFocusId(), previous)) return;
    recenterPending = true;
    const request = centerRequest;
    void whenTransitionsSettle(isPanelElement).then(() => {
      recenterPending = false;
      if (request !== centerRequest || restoringModeViewport !== undefined || focusNodeVisible()) return;
      void center(defaultFocusId(), { animate: false });
    });
  },
);

async function ready(store: VueFlowStore) {
  flow.value = store;
  try {
    await whenVisible();
    if (!layout.panelsSettled) {
      await Promise.race([
        new Promise<void>((resolve) => {
          const stop = watch(
            () => layout.panelsSettled,
            (settled) => {
              if (!settled) return;
              stop();
              resolve();
            },
          );
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
    }
    if (!graphVisible.value) return;
    // A remount (project switch) re-enters the remembered viewport instead of
    // resetting to the active node; first views still center on it.
    const remembered = rememberedViewports.get(viewportKey(sessionKey.value));
    if (remembered) await store.setViewport(remembered);
    else await center(defaultFocusId(), { ensureReadable: true, animate: false });
  } finally {
    booted.value = true;
    if (graphVisible.value) restoringSessionViewport = false;
  }
}

function holdsBranchModifier(event: NodeMouseEvent) {
  return Boolean((event as { event?: { shiftKey?: boolean } }).event?.shiftKey);
}

// Ctrl/Cmd held through a double-click pins the node into a side column.
function holdsPanelModifier(event: NodeMouseEvent) {
  const raw = (event as { event?: { ctrlKey?: boolean; metaKey?: boolean } }).event;
  return Boolean(raw?.ctrlKey || raw?.metaKey);
}

function openChatColumn(id: string) {
  if (id.startsWith("draft:") || id.startsWith("pending:") || !session.current?.graph) return;
  if (layout.mode === "pixie") return select(id, true);
  if (layout.chatColumns.includes(id)) return layout.openChatColumn(id);
  // One panel per branch: a column pinned to another node on the same
  // root-to-node path shows a subset of this node's history, so retarget it
  // instead of opening a redundant column beside it.
  const parents = new Map(session.current.projection.nodes.map((node) => [node.id, node.parentId ?? null]));
  const onPath = (from: string, onto: string) => {
    for (let cur: string | null = from; cur; cur = parents.get(cur) ?? null) if (cur === onto) return true;
    return false;
  };
  const clash = layout.chatColumns.find((pinned) => pinned !== id && (onPath(id, pinned) || onPath(pinned, id)));
  if (clash) layout.advanceChatColumn(clash, id);
  void layout.openChatColumn(id);
}

function nodeClicked(event: NodeMouseEvent) {
  // Any single click, Ctrl held or not, only highlights — the Ctrl gesture
  // for side columns lives on the double-click.
  session.highlightedNode = event.node.id;
  if (!focusNodeVisible(event.node.id)) void center(event.node.id, { animate: false });
}

// A plain double-click reveals the node in the primary chat panel; holding
// Ctrl pins it into a side column instead.
function nodeDoubleClicked(event: NodeMouseEvent) {
  if (holdsPanelModifier(event)) openChatColumn(event.node.id);
  else void select(event.node.id, true);
}

function startDrag(event: NodeMouseEvent) {
  dragFollowsBranch = holdsBranchModifier(event);
}

function trackDrag(event: NodeMouseEvent) {
  if (holdsBranchModifier(event)) dragFollowsBranch = true;
  // Rebuilds and measurements during a drag must use the current pointer position.
  dragged.set(event.node.id, { ...event.node.position, branch: dragFollowsBranch });
  const node = nodes.value.find((node) => node.id === event.node.id);
  if (node) node.position = { ...event.node.position };
}

function rememberDrag(event: NodeMouseEvent) {
  trackDrag(event);
  dragFollowsBranch = false;
  // Lay out from the drop at once, so a branch dragged along moves with its card
  // instead of following on some later rebuild.
  layoutBranches(nodes.value);
  nodes.value = [...nodes.value];
  if (!event.node.id.startsWith("draft:") && !event.node.id.startsWith("pending:")) {
    dirtySessions.add(sessionKey.value);
    scheduleGraphLayoutSave();
  }
}

function syncNodeDimensions(changes: NodeChange[]) {
  let resized = false;
  for (const change of changes) {
    if (change.type !== "dimensions") continue;
    const measured = flow.value?.findNode(change.id);
    const node = nodes.value.find((node) => node.id === change.id);
    // Viewport filtering re-submits these nodes; keep it from restoring the
    // estimated handles over Vue Flow's measured positions.
    // Initial measurements can arrive before pane-ready gives us the store.
    // The event carries the actual size even when findNode is unavailable.
    if (node && change.dimensions) {
      resized ||=
        node.dimensions?.width !== change.dimensions.width || node.dimensions?.height !== change.dimensions.height;
      node.dimensions = change.dimensions;
    }
    if (node && measured) node.handleBounds = measured.handleBounds;
  }
  if (resized && layoutBranches(nodes.value)) nodes.value = [...nodes.value];
}

const pendingRuns = computed(() =>
  JSON.stringify(session.current?.graph?.runs.filter((run) => run.pending && run.status === "running") ?? []),
);
watch(
  [
    () => sessionKey.value,
    () => session.creation,
    () => projection.value?.nodes,
    () => projection.value?.edges,
    () => projection.value?.activeBranchNodeIds,
    () => projection.value?.activeNodeId,
    () => session.current?.runtime.available,
    () => !session.current?.graph && session.current?.runtime.isStreaming,
    () => session.models,
    () => settings.settings?.app.personas,
    () => projection.value?.activePromptOverride,
    () => draftParent.value,
    () => draftState.value.busy,
    () => session.currentPendingPrompts,
    () => session.deleteBlockedReason,
    pendingRuns,
    searchHitIds,
    graphFilter,
  ],
  () => {
    if (!session.current && !preparingSession.value) booted.value = false;
    const changedSession = activeSession !== sessionKey.value;
    // Stash the outgoing session's arrangement and pane position before the
    // rebuild resets per-session state. A teardown (no projection) clears the
    // cards without adopting a new session, so the next fire must not overwrite
    // the good snapshot with the torn-down state; rendered sessions always
    // carry at least the draft card, so empty means torn down.
    if (changedSession && activeSession !== undefined && nodes.value.length) {
      const viewport = flow.value?.getViewport();
      if (
        viewport &&
        graphVisible.value &&
        restoringModeViewport === undefined &&
        !restoringSessionViewport &&
        (booted.value || !rememberedViewports.has(viewportKey(activeSession)))
      )
        rememberedViewports.set(viewportKey(activeSession), viewport);
      rememberedLayouts.set(activeSession, new Map(dragged));
      rememberedGeometry.set(activeSession, new Map(layoutGeometry));
      cancelScheduledSave();
      if (activeTarget) void flushGraphLayout(activeTarget, dragged, activeValidNodeIds);
    }
    if (changedSession && (session.current || preparingSession.value)) restoringSessionViewport = true;
    const submittedNode = acceptSubmittedNode();
    rebuild();
    if (submittedNode) {
      void center(submittedNode, { ensureReadable: true }).finally(() => {
        restoringSessionViewport = false;
      });
    } else if (changedSession) void restoreView();
  },
  { immediate: true },
);

const revealNode = (id: string, openChat = true) => {
  if (!filterIds.value.has(id)) graphFilter.value = "all";
  return select(id, openChat);
};
const unregisterCanvas = useCanvasStore().register(
  createCanvasActions({
    generation: () => canvasGeneration.value,
    draft: () => ({
      visible: nodes.value.some((node) => node.type === "draft"),
      parentId: draftParent.value ?? null,
      state: draftState.value,
      model: draftModel.value ?? session.current?.runtime.model,
      thinkingLevel: draftThinking.value ?? inheritThinking(draftParent.value),
    }),
    viewport: () => flow.value?.getViewport(),
    positions: () => nodes.value.map((node) => ({ id: node.id, ...node.position })),
    filter: () => graphFilter.value,
    search: () => ({ text: searchQuery.value, hits: searchHits.value }),
    compose: (id, direction) => compose(id, direction, layout.mode === "canvas"),
    rebuild,
    model: setDraftModel,
    thinking: (level) => setDraftThinking(level, true),
    cancel: cancelDraft,
    submit: async () => {
      const draft = draftState.value;
      const { text, images } = composerSubmission(draft);
      draft.busy = true;
      try {
        return await submitDraft(text, images);
      } finally {
        draft.busy = false;
      }
    },
    retry: (id) => retryTurn(id, layout.mode === "canvas"),
    select: revealNode,
    openPanel: openChatColumn,
    delete: (id) => deleteNode(id, true),
    export: (id) => exportSession(id, "descendants", true),
    canLabel: (id) => {
      const node = projection.value?.nodes.find((node) => node.id === id);
      return Boolean(node && canEditLabel(node));
    },
    setFilter: (filter) => {
      graphFilter.value = filter;
    },
    setSearch: async (text) => {
      searchOpen.value = Boolean(text);
      searchQuery.value = text;
      searchPosition.value = -1;
      await nextTick();
      await session.runGraphSearch(text.trim());
    },
    move: (id, x, y, branch) => {
      dragged.set(id, { x, y, branch });
      const node = nodes.value.find((node) => node.id === id);
      if (node) node.position = { x, y };
      layoutBranches(nodes.value);
      nodes.value = [...nodes.value];
      if (!id.startsWith("draft:") && !id.startsWith("pending:")) {
        dirtySessions.add(sessionKey.value);
        scheduleGraphLayoutSave();
      }
    },
    setViewport: async (viewport) => {
      if (!flow.value) throw new Error("The canvas viewport is not ready");
      centerRequest++;
      const result = await flow.value.setViewport(viewport);
      recordUserViewport(viewport);
      return result;
    },
    center: (id) => center(id, { ensureReadable: true }),
    tidy,
  }),
  revealNode,
);
onBeforeUnmount(unregisterCanvas);
</script>

<template>
  <main class="panel graph-panel @container/graph">
    <Alert
      v-if="deleteError || reopenError || sessionNeedsRecovery"
      class="absolute inset-x-3 top-3 z-5 w-auto justify-items-start gap-2 bg-card"
      variant="destructive"
    >
      {{
        t(deleteError ? "graph.deleteFailed" : "graph.recoveryNeeded", {
          error: deleteError || reopenError || session.current?.graph?.storageError,
        })
      }}
      <Button
        v-if="sessionNeedsRecovery"
        data-action="node-delete-recover"
        variant="outline"
        :disabled="reopeningSession"
        @click="reopenSession"
      >
        {{ t("graph.reopenSession") }}
      </Button>
    </Alert>
    <template v-if="!session.current && !preparingSession">
      <Empty v-if="layout.mode === 'pixie'" class="pixie-canvas-empty flex-1" variant="plain" role="status"
        ><EmptyDescription>{{ t("pixie.canvasPreviewEmpty") }}</EmptyDescription></Empty
      >
      <Empty v-else class="graph-empty flex-1" variant="plain">
        <EmptyMedia aria-hidden="true"
          ><Network class="-rotate-90 text-primary" :size="64" :stroke-width="1.6"
        /></EmptyMedia>
        <EmptyDescription class="max-w-sm">{{ t("graph.empty") }}</EmptyDescription>
        <Button
          size="lg"
          class="min-w-32"
          :disabled="session.loading"
          :aria-busy="session.loading"
          @click="emit('newSession')"
        >
          {{ t(session.loading ? "graph.startingSession" : "graph.newSession") }}
        </Button>
      </Empty>
    </template>

    <VueFlow
      v-else
      :nodes="renderGraph.nodes"
      :edges="renderGraph.edges"
      class="session-flow"
      :class="{ booting: !booted }"
      :min-zoom="0.25"
      :max-zoom="1.6"
      :nodes-draggable="true"
      :pan-on-drag="true"
      :zoom-on-scroll="true"
      :only-render-visible-elements="true"
      :delete-key-code="null"
      @pane-ready="ready"
      @node-click="nodeClicked"
      @node-double-click="nodeDoubleClicked"
      @node-drag-start="startDrag"
      @node-drag="trackDrag"
      @node-drag-stop="rememberDrag"
      @move-end="onMoveEnd"
      @nodes-change="syncNodeDimensions"
    >
      <template #node-prompt="props">
        <!-- Selection is presentation state; changing it must not call Vue Flow's setNodes. -->
        <PromptNode v-bind="props" :selected="(session.highlightedNode || session.focusedNode) === props.id" />
      </template>
      <template #node-draft="props">
        <DraftNode v-bind="props" :autofocus="layout.mode === 'canvas'" />
      </template>
      <MiniMap
        v-if="layout.minimapEnabled && graphVisible && nodes.length < 500"
        pannable
        zoomable
        :width="layout.mode === 'pixie' ? 120 : undefined"
        :height="layout.mode === 'pixie' ? 90 : undefined"
        :node-color="minimapNodeColor"
        mask-color="color-mix(in srgb, var(--surface) 72%, transparent)"
        :aria-label="t('graph.minimapLabel')"
        @click="navigateMinimap"
        @pointerdown="noteMinimapInteraction"
        @wheel.passive="noteMinimapInteraction"
      />
      <GraphOverview
        v-if="layout.minimapEnabled && graphVisible && nodes.length >= 500"
        :nodes="filteredGraph.nodes"
        :highlight="searchHitIds.size ? searchHitIds : undefined"
        @navigate="recordUserViewport()"
      />
    </VueFlow>

    <Empty
      v-if="graphFilter !== 'all' && !filterCount"
      variant="plain"
      class="pointer-events-none absolute top-3 left-1/2 z-10 w-fit -translate-x-1/2 rounded-lg bg-card py-2"
      role="status"
      ><EmptyDescription> {{ t("graph.filterEmpty") }}</EmptyDescription></Empty
    >
    <div class="relative shrink-0">
      <nav
        v-if="layout.mode === 'canvas' || graphFilter !== 'all'"
        v-sprite-obstacle
        class="graph-controls absolute right-2 bottom-full z-10 mb-1 flex max-w-[calc(100%-1rem)] flex-wrap items-center justify-end gap-0.5 rounded-lg bg-card"
      >
        <ActionHint v-if="layout.mode === 'canvas'" :label="t('graph.archive.generate')"
          ><Button
            variant="ghost"
            size="icon"
            data-action="archive-conversation"
            :disabled="
              !session.current?.graph || !session.current.runtime.available || archiveBusy || session.deletingNode
            "
            @click="generateArchive"
            ><BookOpen data-icon="inline-start" /></Button
        ></ActionHint>
        <NativeSelect
          size="sm"
          v-model="graphFilter"
          data-action="graph-filter"
          :aria-label="t('graph.filterLabel')"
          class="graph-filter min-w-0 max-w-[min(140px,100%)]"
        >
          <NativeSelectOption v-for="mode in GRAPH_FILTERS" :key="mode" :value="mode">{{
            t(`graph.filters.${mode}`)
          }}</NativeSelectOption>
        </NativeSelect>
        <template v-if="layout.mode === 'canvas'">
          <InputGroup
            v-if="searchOpen"
            variant="card"
            class="graph-search nodrag nowheel @max-[450px]/graph:order-first w-[210px] max-w-full @max-[230px]/graph:h-auto @max-[230px]/graph:flex-col"
            @mousedown.stop
            @wheel.stop
          >
            <InputGroupInput
              ref="searchInput"
              class="@max-[230px]/graph:min-h-8 @max-[230px]/graph:flex-none"
              :aria-label="t('graph.searchLabel')"
              v-model="searchQuery"
              type="text"
              data-action="graph-search-input"
              :placeholder="t('graph.searchPlaceholder')"
              :aria-description="t('graph.searchNavigate')"
              @keydown.enter.prevent="stepSearch($event.shiftKey)"
              @keydown.esc.stop.prevent="toggleSearch"
            />
            <InputGroupAddon
              align="inline-end"
              class="graph-search-count empty:hidden @max-[230px]/graph:px-1 @max-[230px]/graph:pt-0"
              role="status"
              >{{ searchCount }}</InputGroupAddon
            ></InputGroup
          >
          <ActionHint :label="t('graph.searchLabel')"
            ><Button variant="ghost" size="icon" :aria-expanded="searchOpen" @click="toggleSearch"
              ><Search data-icon="inline-start" /></Button
          ></ActionHint>
          <ActionHint :label="t('graph.toggleMinimap')"
            ><Toggle size="icon" :model-value="layout.minimapEnabled" @update:model-value="layout.toggleMinimap()"
              ><MapIcon data-icon="inline-start" /></Toggle
          ></ActionHint>
          <ActionHint :label="t('graph.tidyLayout')"
            ><Button variant="ghost" size="icon" @click="tidy()"><Focus data-icon="inline-start" /></Button
          ></ActionHint>
        </template>
      </nav>

      <footer v-if="layout.mode === 'canvas'" v-sprite-obstacle class="graph-footer">
        <span v-if="graphFilter !== 'all'">{{ t("graph.filterCount", { n: filterCount }) }}</span>
        <span>{{
          t("graph.turnsLinks", { turns: projection?.nodes.length ?? 0, links: projection?.edges.length ?? 0 })
        }}</span>
        <span>{{ t("graph.activeBranch", { n: projection?.activeBranchNodeIds.length ?? 0 }) }}</span>
        <span v-if="session.current?.graph">{{
          t("graph.parallelRuns", { n: session.current.graph.runs.filter((r) => r.status === "running").length })
        }}</span>
      </footer>
    </div>
    <Dialog v-if="archiveOpen" :open="true" @update:open="!$event && !archiveBusy && (archiveOpen = false)">
      <DialogContent
        :aria-describedby="undefined"
        @interact-outside="archiveBusy && $event.preventDefault()"
        size="sm"
        :close-disabled="archiveBusy"
        @escape-key-down="archiveBusy && $event.preventDefault()"
      >
        <DialogHeader>
          <DialogTitle>{{ t("graph.archive.generate") }}</DialogTitle>
        </DialogHeader>
        <div class="dialog-body">
          <p v-if="archiveBusy" class="flex items-center gap-2" role="status">
            <Spinner />{{ t("graph.archive.running") }}
          </p>
          <template v-if="archiveResult">
            <p>
              {{ t("graph.archive.complete", { ...archiveResult, pendingCount: archiveResult.pendingCount ?? 0 }) }}
            </p>
            <p style="overflow-wrap: anywhere">{{ archiveResult.path }}</p>
          </template>
          <Alert variant="destructive" v-if="archiveError">{{ archiveError }}</Alert>
        </div>
        <DialogFooter>
          <Button v-if="archiveBusy" variant="ghost" @click="cancelArchive">{{ t("common.cancel") }}</Button>
          <Button v-else variant="ghost" @click="archiveOpen = false">{{ t("common.close") }}</Button>
          <Button v-if="archiveResult && !archiveRemote" @click="openArchive">{{ t("graph.archive.open") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog v-if="labelTarget" :open="true" @update:open="!$event && !labelSaving && (labelTarget = undefined)">
      <DialogContent
        :aria-describedby="undefined"
        @interact-outside="labelSaving && $event.preventDefault()"
        as="form"
        size="sm"
        :close-disabled="labelSaving"
        @escape-key-down="labelSaving && $event.preventDefault()"
        @submit.prevent="saveLabel"
      >
        <DialogHeader>
          <DialogTitle>{{ t("graph.editLabel") }}</DialogTitle>
        </DialogHeader>
        <Field class="dialog-body" :data-invalid="!!labelError" :data-disabled="labelSaving"
          ><Input
            :aria-invalid="!!labelError"
            :aria-describedby="labelError ? 'node-label-hint node-label-error' : 'node-label-hint'"
            v-model="labelText"
            data-action="node-label-input"
            :aria-label="t('graph.editLabel')"
            maxlength="200"
            :disabled="labelSaving"
          />
          <FieldDescription id="node-label-hint">{{ t("graph.labelHint") }}</FieldDescription>
          <FieldError v-if="labelError" id="node-label-error">{{ labelError }}</FieldError></Field
        >
        <DialogFooter>
          <Button type="button" variant="ghost" :disabled="labelSaving" @click="labelTarget = undefined">{{
            t("common.cancel")
          }}</Button>
          <Button type="submit" data-action="node-label-save" :disabled="labelSaving">{{ t("common.save") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </main>
</template>

<style scoped>
.graph-panel {
  position: relative;
  background: var(--surface);
}
.session-flow {
  flex: 1;
  min-height: 0;
}
.session-flow :deep(.vue-flow__minimap) {
  right: auto;
  bottom: 5px;
  left: 5px;
  margin: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  box-shadow: var(--shadow-hover);
}
.session-flow.booting {
  opacity: 0;
  pointer-events: none;
}
/* Windows ships grab/grabbing/crosshair as solid black cursors, which vanish on the dark canvas; use two-tone SVG cursors (slate-blue core, white halo) instead. */
.session-flow :deep(.vue-flow__pane.draggable),
.session-flow :deep(.vue-flow__node.draggable),
.session-flow :deep(.vue-flow__minimap.pannable),
.session-flow :deep(.vue-flow__minimap-mask.pannable) {
  cursor:
    url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='26' height='26' viewBox='0 0 24 24' fill='none' stroke-linecap='round' stroke-linejoin='round'><g stroke='%23fff' stroke-width='5'><path d='M18 11.5V9a2 2 0 0 0-2-2a2 2 0 0 0-2 2v1.4 M14 10V8a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2 M10 9.9V9a2 2 0 0 0-2-2a2 2 0 0 0-2 2v5 M6 14a2 2 0 0 0-2-2a2 2 0 0 0-2 2 M18 11a2 2 0 1 1 4 0v3a8 8 0 0 1-8 8h-4a8 8 0 0 1-8-8 2 2 0 1 1 4 0'/></g><g stroke='%23526b91' stroke-width='2.6'><path d='M18 11.5V9a2 2 0 0 0-2-2a2 2 0 0 0-2 2v1.4 M14 10V8a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2 M10 9.9V9a2 2 0 0 0-2-2a2 2 0 0 0-2 2v5 M6 14a2 2 0 0 0-2-2a2 2 0 0 0-2 2 M18 11a2 2 0 1 1 4 0v3a8 8 0 0 1-8 8h-4a8 8 0 0 1-8-8 2 2 0 1 1 4 0'/></g></svg>")
      13 15,
    grab;
}
.session-flow :deep(.vue-flow__pane.dragging),
.session-flow :deep(.vue-flow__node.dragging),
.session-flow :deep(.vue-flow__minimap.dragging) {
  cursor:
    url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='26' height='26' viewBox='0 0 24 24' fill='none' stroke-linecap='round' stroke-linejoin='round'><g stroke='%23fff' stroke-width='5'><path d='M12.035 17.012a3 3 0 0 0-3-3l-.311-.002a.72.72 0 0 1-.505-1.229l1.195-1.195A2 2 0 0 1 10.828 11H12a2 2 0 0 0 0-4H9.243a3 3 0 0 0-2.122.879l-2.707 2.707A4.83 4.83 0 0 0 3 14a8 8 0 0 0 8 8h2a8 8 0 0 0 8-8V7a2 2 0 1 0-4 0v2a2 2 0 1 0 4 0 M13.888 9.662A2 2 0 0 0 17 8V5A2 2 0 1 0 13 5 M9 5A2 2 0 1 0 5 5V10 M9 7V4A2 2 0 1 1 13 4V7.268'/></g><g stroke='%23526b91' stroke-width='2.6'><path d='M12.035 17.012a3 3 0 0 0-3-3l-.311-.002a.72.72 0 0 1-.505-1.229l1.195-1.195A2 2 0 0 1 10.828 11H12a2 2 0 0 0 0-4H9.243a3 3 0 0 0-2.122.879l-2.707 2.707A4.83 4.83 0 0 0 3 14a8 8 0 0 0 8 8h2a8 8 0 0 0 8-8V7a2 2 0 1 0-4 0v2a2 2 0 1 0 4 0 M13.888 9.662A2 2 0 0 0 17 8V5A2 2 0 1 0 13 5 M9 5A2 2 0 1 0 5 5V10 M9 7V4A2 2 0 1 1 13 4V7.268'/></g></svg>")
      13 14,
    grabbing;
}
.session-flow :deep(.vue-flow__handle.connectable) {
  cursor:
    url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='26' height='26' viewBox='0 0 24 24' fill='none' stroke-linecap='round' stroke-linejoin='round'><g stroke='%23fff' stroke-width='5'><circle cx='12' cy='12' r='10'/><path d='M22 12h-4M6 12H2M12 6V2M12 22v-4'/></g><g stroke='%23526b91' stroke-width='2.6'><circle cx='12' cy='12' r='10'/><path d='M22 12h-4M6 12H2M12 6V2M12 22v-4'/></g></svg>")
      13 13,
    crosshair;
}
.graph-footer {
  display: flex;
  overflow-x: auto;
  white-space: nowrap;
  align-items: center;
  gap: 12px;
  justify-content: space-between;
  flex: 0 0 auto;
  min-height: 28px;
  padding: 5px 10px;
  border-top: 1px solid var(--border);
  color: var(--faint);
  font-size: var(--font-size-caption);
}
</style>
