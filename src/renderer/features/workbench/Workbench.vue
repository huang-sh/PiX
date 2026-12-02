<script setup lang="ts">
import { SplitterGroup, SplitterPanel, SplitterResizeHandle } from "reka-ui";
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Maximize2, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import type { DelegationDestination, PanelId, ProjectGroup, SessionSummary } from "../../../shared/types";
import Button from "../../components/ui/Button.vue";
import BranchContextPanel from "../branch-context/BranchContextPanel.vue";
import GraphPanel from "../graph/GraphPanel.vue";
import SessionNavigator from "../navigator/SessionNavigator.vue";
import ToolPanel from "../tools/ToolPanel.vue";
import PixieChatPanel from "../pixie/PixieChatPanel.vue";
import PixieSessionPanel from "../pixie/PixieSessionPanel.vue";
import WelcomeScreen from "./WelcomeScreen.vue";
import {
  whenMeasured,
  whenPanelsSettle,
  whenTransitionsSettle,
  whenVisible,
  type PanelSettleTarget,
} from "../../lib/frame";
import { equalSplitWidth } from "../../lib/split";
import { usePanelResize } from "../../composables/usePanelResize";
import { usePixieStore } from "../../stores/pixie";
import { useLayoutStore } from "../../stores/layout";
import { useSessionStore } from "../../stores/session";
import { useWorkspaceStore } from "../../stores/workspace";

const emit = defineEmits<{
  pickProject: [];
  newSession: [];
  activateProject: [record: ProjectGroup];
  createProjectSession: [record: ProjectGroup];
  openProjectSession: [record: ProjectGroup, path: string];
  rename: [record: ProjectGroup, path: string, current: string];
  removeProjectSession: [record: ProjectGroup, path: string];
  forgetProject: [record: ProjectGroup];
  openDelegation: [destination: DelegationDestination];
  renameConversation: [path: string, current: string];
  removeConversation: [row: SessionSummary];
}>();

type PanelHandle = { collapse: () => void; expand: () => void; resize: (size: number) => void };
const layout = useLayoutStore();
const pixie = usePixieStore();
const session = useSessionStore();
const workspace = useWorkspaceStore();
const { t } = useI18n();
const shell = ref<HTMLElement>();
const navigatorElement = ref<HTMLElement>();
const PIXIE_CHAT_MIN_WIDTH = 390;
const PIXIE_CANVAS_MIN_WIDTH = 260;
const PIXIE_TOOLS_MIN_WIDTH = 220;
const shellWidth = ref(1032);
const toolsOpen = computed(() => !layout.layout.collapsed.content);
// The conversation sidebar keeps the navigator's density until the user widens it.
const sessionResize = usePanelResize(
  "pixieSession",
  () => ({
    minWidth: 160,
    maxWidth: Math.max(220, Math.round(shellWidth.value * 0.32)),
    defaultWidth: Math.round(Math.min(220, Math.max(160, shellWidth.value * 0.14))),
  }),
  { collapsible: true },
);
const pixieSessionWidth = sessionResize.width;
const navigatorCollapsed = computed(() => pixie.visible || layout.layout.collapsed.navigator);
const navigatorWidth = computed(() => Math.min(420, Math.max(210, layout.layout.widths.navigator)));
const pixieMainWidth = computed(() => shellWidth.value - pixieSessionWidth.value);
const pixiePreviewHidden = computed(() => pixie.visible && !layout.pixiePreviewOpen);
const pixiePreviewReserve = computed(() => (layout.pixiePreviewOpen ? PIXIE_CANVAS_MIN_WIDTH : 0));
const toolMinWidth = computed(() => (pixie.visible ? PIXIE_TOOLS_MIN_WIDTH : 300));
const toolMaxWidth = computed(() =>
  pixie.visible
    ? Math.max(toolMinWidth.value, pixieMainWidth.value - PIXIE_CHAT_MIN_WIDTH - pixiePreviewReserve.value - 1)
    : undefined,
);
const pixieToolPreference = ref<number>();
const toolWidth = computed(() =>
  toolMaxWidth.value === undefined
    ? layout.layout.widths.content
    : Math.min(toolMaxWidth.value, Math.max(toolMinWidth.value, pixieToolPreference.value ?? 260)),
);
const pixieWorkAreaWidth = computed(() => pixieMainWidth.value - (toolsOpen.value ? toolWidth.value + 1 : 0));
const pixiePreviewWidth = computed(() =>
  Math.min(400, Math.max(PIXIE_CANVAS_MIN_WIDTH, Math.round(pixieWorkAreaWidth.value * 0.35))),
);
const pixieChatMaxWidth = computed(() => Math.max(0, pixieWorkAreaWidth.value - pixiePreviewReserve.value));
const pixieChatMinWidth = computed(() => (pixiePreviewHidden.value ? pixieChatMaxWidth.value : PIXIE_CHAT_MIN_WIDTH));
const pixieChatDefaultWidth = computed(() =>
  layout.pixiePreviewOpen ? pixieWorkAreaWidth.value - pixiePreviewWidth.value : pixieWorkAreaWidth.value,
);
const chatPanel = ref<PanelHandle>();
const contentPanel = ref<PanelHandle>();
const saveTimer = ref<ReturnType<typeof setTimeout>>();
let navigatorHideTimer: ReturnType<typeof setTimeout> | undefined;
let navigatorHovered = false;
let navigatorMenus = 0;
let navigatorDrag: { id: number; x: number; width: number } | undefined;
let navigatorProtectedUntil = 0;
let restoringLayout = true;
let panelReconcilePhase: "settling" | "applying" | undefined;
let reconcileRequested = false;
// The width the splitter itself is at: its own drags report through resized(),
// so only a store-driven width (restore, pin, close) has to be pushed back —
// otherwise the next drag resumes from a stale baseline and jumps.
let syncedChatWidth = -1;

function sync(panel: PanelId, handle?: PanelHandle) {
  if (!handle) return;
  if (layout.layout.collapsed[panel] || (panel === "chat" && pixie.visible)) handle.collapse();
  else {
    const width = panel === "content" ? toolWidth.value : layout.layout.widths[panel];
    handle.expand();
    // Pixel panels may initially measure before the parent has its final size.
    handle.resize(width);
    if (panel === "chat") syncedChatWidth = width;
  }
}

// Store-driven width changes (pinning widens the slot, closing restores it)
// must reach the splitter too: its drag baseline is its own layout, not the
// rendered flex-basis, so a stale copy makes the first drag jump.
function reconcileChatWidth() {
  if (layout.layout.widths.chat !== syncedChatWidth) sync("chat", chatPanel.value);
}

let keyboardResize: { panel: PanelId; event: KeyboardEvent } | undefined;

function splitKeyboardResize(panel: PanelId, event: KeyboardEvent) {
  if (event.defaultPrevented || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  // Reka reports keyboard sizes synchronously from this event's target handler.
  // Native dispatch can run microtasks between capture and target listeners;
  // eventPhase scopes intent to dispatch itself without a timer or focus flag.
  keyboardResize = { panel, event };
}

function userResizing(panel: PanelId) {
  return (
    (keyboardResize?.panel === panel && keyboardResize.event.eventPhase !== Event.NONE) ||
    !!shell.value?.querySelector('[data-resize-handle-active="pointer"]')
  );
}

function resized(panel: PanelId, size: number) {
  if (restoringLayout || (panel === "chat" && pixie.visible)) return;
  if ((pixie.visible || panelReconcilePhase === "settling") && !userResizing(panel)) return;
  if (size <= 0) return;
  const width = Math.round(size);
  if (width <= 0) return;
  if (panel === "content" && pixie.visible) {
    pixieToolPreference.value = width;
    return;
  }
  // Programmatic resizes echo back through here; a no-op write would only
  // reschedule the debounced save with an identical payload.
  if (width === layout.layout.widths[panel]) return;
  layout.layout.widths[panel] = width;
  if (panel === "chat") syncedChatWidth = width;
  if (saveTimer.value) clearTimeout(saveTimer.value);
  saveTimer.value = setTimeout(() => void layout.save(), 250);
}

function panelState(panel: PanelId, collapsed: boolean) {
  if (restoringLayout || (panel === "chat" && pixie.visible)) return;
  if ((pixie.visible || panelReconcilePhase === "settling") && !userResizing(panel)) return;
  if (layout.layout.collapsed[panel] !== collapsed) void layout.setCollapsed(panel, collapsed);
}

// A drag that crosses reka's collapse threshold lands while the stylesheet
// disables panel transitions for 1:1 pointer tracking. An inline transition
// for that one change out-ranks the drag rule, so the panel glides shut on
// the navigator's curve instead of snapping. Expands keep tracking the
// pointer: animating them would lag every drag frame behind it.
const GLIDE_TRANSITION = "flex-basis 260ms cubic-bezier(.22,1,.36,1), opacity 180ms ease";

function panelGlide(panel: PanelId) {
  const animating = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  function arm() {
    if (!shell.value?.querySelector('[data-resize-handle-active="pointer"]')) return;
    animating.value = true;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      animating.value = false;
      timer = undefined;
    }, 300);
  }
  onBeforeUnmount(() => {
    if (timer) clearTimeout(timer);
  });
  return {
    collapsed() {
      arm();
      panelState(panel, true);
    },
    expanded() {
      // A reverse drag that crosses the expand threshold must not inherit the
      // armed transition: it would lag the pointer and snap at the deadline.
      animating.value = false;
      if (timer) clearTimeout(timer);
      timer = undefined;
      panelState(panel, false);
    },
    style: computed(() => ({
      flexGrow: 0,
      flexBasis: `${layout.layout.collapsed[panel] ? 0 : panel === "content" ? toolWidth.value : layout.layout.widths[panel]}px`,
      ...(animating.value ? { transition: GLIDE_TRANSITION } : {}),
    })),
  };
}

const chatGlide = panelGlide("chat");
const contentGlide = panelGlide("content");
// Top-level bindings so the template auto-unwraps the style refs.
const chatPanelStyle = chatGlide.style;
const contentPanelStyle = contentGlide.style;

function cancelNavigatorHide() {
  if (navigatorHideTimer) clearTimeout(navigatorHideTimer);
  navigatorHideTimer = undefined;
}

function navigatorBusy() {
  const focused = document.activeElement;
  return (
    navigatorHovered ||
    navigatorMenus > 0 ||
    !!navigatorDrag ||
    !!(
      focused &&
      navigatorElement.value?.contains(focused) &&
      focused.matches('input, textarea, select, [contenteditable="true"], :focus-visible')
    )
  );
}

function scheduleNavigatorHide() {
  cancelNavigatorHide();
  if (pixie.visible || layout.layout.navigatorPinned || layout.layout.collapsed.navigator || navigatorBusy()) return;
  navigatorHideTimer = setTimeout(
    () => {
      if (!pixie.visible && !layout.layout.navigatorPinned && !navigatorBusy())
        void layout.setCollapsed("navigator", true);
    },
    Math.max(1000, navigatorProtectedUntil - Date.now()),
  );
}

function navigatorHover(inside: boolean) {
  navigatorHovered = inside;
  scheduleNavigatorHide();
}

function navigatorMenuChanged(open: boolean) {
  navigatorMenus = Math.max(0, navigatorMenus + (open ? 1 : -1));
  void nextTick(scheduleNavigatorHide);
}

function outsideNavigator(event: PointerEvent) {
  if (navigatorCollapsed.value || layout.layout.navigatorPinned || navigatorDrag) return;
  const target = event.target;
  if (
    !(target instanceof Element) ||
    navigatorElement.value?.contains(target) ||
    target.closest('[data-action="navigator-panel"], [data-navigator-menu], [role="dialog"]')
  )
    return;
  cancelNavigatorHide();
  void layout.setCollapsed("navigator", true);
}

function startNavigatorResize(event: PointerEvent) {
  if (event.button !== 0) return;
  navigatorDrag = { id: event.pointerId, x: event.clientX, width: navigatorWidth.value };
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  cancelNavigatorHide();
}

function resizeNavigator(event: PointerEvent) {
  if (!navigatorDrag || event.pointerId !== navigatorDrag.id) return;
  layout.layout.widths.navigator = Math.min(420, Math.max(210, navigatorDrag.width + event.clientX - navigatorDrag.x));
}

function finishNavigatorResize() {
  if (!navigatorDrag) return;
  navigatorDrag = undefined;
  void layout.save();
  scheduleNavigatorHide();
}

function resizeNavigatorWithKeyboard(event: KeyboardEvent) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  void layout.setWidth(
    "navigator",
    Math.min(420, Math.max(210, navigatorWidth.value + (event.key === "ArrowLeft" ? -10 : 10))),
  );
}

// Shared by the chat panel's :min-size and the equal-split clamp below.
const CHAT_MIN_WIDTH = 310;

// The handle fires click after every drag release, and the OS folds two quick
// releases into a dblclick even when both were small drags. Track each press's
// own travel and judge only the two presses that make up the double click:
// micro-adjust drags cannot masquerade as a reset, while a completed drag
// right before a genuine double click does not poison it.
const SPLIT_GESTURE_TRAVEL_LIMIT = 4; // px within either press of a double click
let splitSegmentTravel = 0;
let splitPrevSegmentTravel = 0;
let splitGestureX = 0;
let splitGestureY = 0;
let splitGesturePressed = false;

function splitGestureDown(event: PointerEvent) {
  splitPrevSegmentTravel = splitSegmentTravel;
  splitSegmentTravel = 0;
  splitGestureX = event.clientX;
  splitGestureY = event.clientY;
  splitGesturePressed = true;
}

function splitGestureMove(event: PointerEvent) {
  if (!splitGesturePressed) return;
  splitSegmentTravel += Math.hypot(event.clientX - splitGestureX, event.clientY - splitGestureY);
  splitGestureX = event.clientX;
  splitGestureY = event.clientY;
}

function splitGestureUp() {
  splitGesturePressed = false;
}

// Double-click on the canvas/chat handle equalizes the two columns. The chat
// panel is pixel-sized and the graph panel flexes to the remainder, so chat
// takes half of the measured group (minus the handle). The store write reaches
// the splitter through the widths watcher, like pin-driven changes do. Double
// click instead of click: the handle still fires click after a drag release.
function resetChatSplit(event: MouseEvent) {
  if (restoringLayout) return;
  // The double click is made of the last two presses: if either was itself a
  // drag, this is a pair of micro-adjust drags, not a reset gesture.
  const dragLike = Math.max(splitPrevSegmentTravel, splitSegmentTravel) > SPLIT_GESTURE_TRAVEL_LIMIT;
  splitSegmentTravel = 0;
  splitPrevSegmentTravel = 0;
  if (dragLike) return;
  const handle = event.currentTarget;
  if (!(handle instanceof HTMLElement)) return;
  // reka renders the group id as data-panel-group-id, never as an id attribute.
  const group = document.querySelector<HTMLElement>('[data-panel-group-id="pix-primary"]');
  if (!group) return;
  const width = equalSplitWidth(group.clientWidth, handle.offsetWidth, CHAT_MIN_WIDTH);
  if (width === layout.layout.widths.chat) return;
  void layout.setWidth("chat", width);
}

function openProjectSession(record: ProjectGroup, path: string) {
  emit("openProjectSession", record, path);
}

function renameSession(record: ProjectGroup, path: string, current: string) {
  emit("rename", record, path, current);
}

function removeProjectSession(record: ProjectGroup, path: string) {
  emit("removeProjectSession", record, path);
}

watch(
  () => [navigatorCollapsed.value, layout.layout.navigatorPinned, layout.mode],
  ([collapsed], previous) => {
    cancelNavigatorHide();
    if (collapsed) navigatorHovered = false;
    else {
      if (previous?.[0]) navigatorProtectedUntil = Date.now() + 2000;
      scheduleNavigatorHide();
    }
  },
  { immediate: true },
);

// Pinned chat columns die with their node or their session, and a column that
// submitted follows its branch (pending pin → real node, failed run → parent).
watch(
  () => session.current?.session.path,
  () => layout.clearChatColumns(),
);
watch([() => session.current?.projection.nodes, () => session.current?.graph?.runs, () => layout.chatColumns], () => {
  const current = session.current;
  layout.trackChatColumns(new Set(current?.projection.nodes.map((node) => node.id)), current?.graph?.runs ?? []);
});
watch(
  () => layout.layout.collapsed.chat,
  () => sync("chat", chatPanel.value),
);
watch(
  () => layout.layout.widths.chat,
  () => {
    if (!restoringLayout) reconcileChatWidth();
  },
);
watch(
  () => layout.layout.collapsed.content,
  () => sync("content", contentPanel.value),
);
watch(
  toolMaxWidth,
  () => {
    if (pixie.visible) void reconcilePanels();
  },
  { flush: "post" },
);
watch(
  () => layout.mode,
  () => {
    void reconcilePanels();
  },
  { flush: "sync" },
);

let disposed = false;
async function reconcilePanels() {
  if (restoringLayout) return;
  if (panelReconcilePhase) {
    reconcileRequested = true;
    return;
  }
  const group = shell.value?.querySelector('[data-panel-group-id="pix-primary"]');
  if (!group) return;
  panelReconcilePhase = "settling";
  reconcileRequested = false;
  try {
    // The shell is measured before nested splitter groups. Wait for their
    // measurement and reactive layout update before asking them to expand.
    await whenMeasured(group);
    await nextTick();
    if (disposed || !shell.value?.clientWidth) return;
    // Intermediate panel widths must not become the next drag baseline.
    await whenTransitionsSettle(
      (element) =>
        element === navigatorElement.value ||
        element === shell.value?.querySelector("#chat-panel") ||
        element === shell.value?.querySelector("#content-panel"),
    );
    if (disposed || !shell.value?.clientWidth) return;
    await whenMeasured(group);
    await nextTick();
    if (disposed || !shell.value?.clientWidth) return;
    // Reka retains the old percentages when KeepAlive detaches the groups.
    // Reapply pixel widths from the outside in before the next user resize.
    // Final constraints are real: a window narrowed in Settings may no
    // longer fit the old widths, so accept the splitter's clamped sizes now.
    panelReconcilePhase = "applying";
    sync("content", contentPanel.value);
    sync("chat", chatPanel.value);
    await nextTick();
  } finally {
    panelReconcilePhase = undefined;
    // Coalesce switches that arrived during the previous measurement.
    if (reconcileRequested && !disposed && shell.value?.clientWidth) void reconcilePanels();
  }
}
const shellObserver =
  typeof ResizeObserver === "undefined"
    ? undefined
    : new ResizeObserver(() => {
        const width = shell.value?.clientWidth;
        if (width) shellWidth.value = width;
      });
onActivated(() => {
  void reconcilePanels();
});
onMounted(() => {
  if (shell.value) shellObserver?.observe(shell.value);
  document.addEventListener("pointerdown", outsideNavigator, true);
  document.addEventListener("pointermove", resizeNavigator);
  document.addEventListener("pointerup", finishNavigatorResize);
  document.addEventListener("pointercancel", finishNavigatorResize);
});
onBeforeUnmount(() => {
  disposed = true;
  shellObserver?.disconnect();
  cancelNavigatorHide();
  if (saveTimer.value) clearTimeout(saveTimer.value);
  document.removeEventListener("pointerdown", outsideNavigator, true);
  document.removeEventListener("pointermove", resizeNavigator);
  document.removeEventListener("pointerup", finishNavigatorResize);
  document.removeEventListener("pointercancel", finishNavigatorResize);
});

// Panel restore is driven by render events, not fixed waits: wait for the
// window to be visible, wait until the splitter groups are measured (panel
// calls no-op before that), apply the persisted layout, then wait until the
// DOM actually reached it before letting splitter events write back.
function restoreTargets(): PanelSettleTarget[] {
  const targets: PanelSettleTarget[] = [];
  for (const panel of ["navigator", "chat", "content"] as const) {
    const element = document.getElementById(`${panel}-panel`);
    if (element && !(panel === "chat" && pixie.visible)) {
      targets.push({
        element,
        collapsed: panel === "navigator" ? navigatorCollapsed.value : layout.layout.collapsed[panel],
        width:
          panel === "navigator"
            ? navigatorWidth.value
            : panel === "content"
              ? toolWidth.value
              : layout.layout.widths[panel],
      });
    }
  }
  return targets;
}

watch(
  () => layout.hydrated,
  async (hydrated) => {
    if (!hydrated || !restoringLayout) return;
    await whenVisible();
    await nextTick();
    if (shell.value) await whenMeasured(shell.value);
    sync("chat", chatPanel.value);
    sync("content", contentPanel.value);
    await whenPanelsSettle(restoreTargets());
    restoringLayout = false;
    layout.panelsSettled = true;
    // A pin during the restore window skipped the width watcher: reconcile it now
    // that the splitter can absorb a resize.
    reconcileChatWidth();
  },
  { immediate: true },
);
</script>

<template>
  <div ref="shell" class="shell" :data-mode="layout.mode" :class="{ 'panels-ready': layout.panelsSettled }">
    <PixieSessionPanel
      v-if="pixie.visible"
      class="pixie-session-sidebar"
      :resize="sessionResize"
      @rename-conversation="(path, current) => emit('renameConversation', path, current)"
      @remove-conversation="emit('removeConversation', $event)"
    />
    <div class="canvas-region">
      <Transition name="navigator" :css="layout.panelsSettled && !pixie.visible">
        <div
          id="navigator-panel"
          ref="navigatorElement"
          v-show="!navigatorCollapsed"
          class="navigator-container"
          :data-state="navigatorCollapsed ? 'collapsed' : 'expanded'"
          :class="{ floating: !layout.layout.navigatorPinned }"
          :style="{ width: `${navigatorWidth}px`, '--navigator-width': `${navigatorWidth}px` }"
          :inert="navigatorCollapsed"
          @mouseenter="navigatorHover(true)"
          @mouseleave="navigatorHover(false)"
          @focusin="cancelNavigatorHide"
          @focusout="nextTick(scheduleNavigatorHide)"
        >
          <KeepAlive>
            <SessionNavigator
              v-if="!pixie.visible"
              class="navigator"
              @menu-open-change="navigatorMenuChanged"
              @pick-project="$emit('pickProject')"
              @activate-project="emit('activateProject', $event)"
              @create-project-session="emit('createProjectSession', $event)"
              @open-project-session="openProjectSession"
              @rename="renameSession"
              @remove-project-session="removeProjectSession"
              @forget-project="emit('forgetProject', $event)"
            />
          </KeepAlive>
          <div
            v-if="!pixie.visible"
            class="navigator-resize resize-handle"
            role="separator"
            tabindex="0"
            aria-orientation="vertical"
            :aria-label="t('titlebar.resizeNavigator')"
            :aria-valuenow="navigatorWidth"
            :aria-valuemin="210"
            :aria-valuemax="420"
            @pointerdown.prevent="startNavigatorResize"
            @lostpointercapture="finishNavigatorResize"
            @keydown="resizeNavigatorWithKeyboard"
          />
        </div>
      </Transition>
      <!-- Render pixel widths directly: the splitter's rounded flex ratios and
           handle space otherwise change right-panel widths when the group resizes. -->
      <SplitterGroup id="pix-workbench" direction="horizontal" class="workbench-splitter">
        <SplitterPanel
          id="primary-panels"
          :class="{ 'pixie-work-area': pixie.visible }"
          :style="pixie.visible ? { flexGrow: 1 } : undefined"
          :order="1"
        >
          <PixieChatPanel
            :default-width="pixieChatDefaultWidth"
            :min-width="pixieChatMinWidth"
            :max-width="pixieChatMaxWidth"
            :resizable="layout.pixiePreviewOpen"
            @open-delegation="emit('openDelegation', $event)"
          />
          <!-- Keep a measured graph surface available to canvas tools while the preview is hidden. -->
          <SplitterGroup
            id="pix-primary"
            direction="horizontal"
            class="workbench-splitter canvas-panels"
            :class="{ 'pixie-preview-hidden': pixiePreviewHidden }"
            :style="pixiePreviewHidden ? { width: `${pixiePreviewWidth}px` } : undefined"
            :inert="pixiePreviewHidden"
          >
            <SplitterPanel
              id="graph-panel"
              :class="{ 'pixie-canvas-preview': pixie.visible }"
              :style="pixie.visible ? { flexGrow: 1 } : undefined"
              :data-pixie-preview="pixie.visible && layout.pixiePreviewOpen ? '' : undefined"
              :order="2"
              :min-size="24"
            >
              <div v-if="pixie.visible && layout.pixiePreviewOpen" class="panel-header pixie-canvas-header">
                <strong>{{ t("pixie.canvasPreview") }}</strong>
                <Button
                  v-if="session.current"
                  data-action="pixie-expand-canvas"
                  variant="ghost"
                  size="icon"
                  :aria-label="t('pixie.expandCanvas')"
                  :title="t('pixie.expandCanvas')"
                  @click="pixie.hide()"
                >
                  <Maximize2 :size="15" aria-hidden="true" />
                </Button>
                <Button
                  data-action="pixie-close-canvas-preview"
                  variant="ghost"
                  size="icon"
                  :aria-label="t('pixie.closeCanvasPreview')"
                  :title="t('pixie.closeCanvasPreview')"
                  @click="layout.setPixiePreviewOpen(false)"
                >
                  <X :size="15" aria-hidden="true" />
                </Button>
              </div>
              <WelcomeScreen v-if="!workspace.project && !pixie.visible" @open-project="$emit('pickProject')" />
              <p v-if="!workspace.project && pixie.visible && layout.pixiePreviewOpen" class="pixie-canvas-empty">
                {{ t("pixie.canvasPreviewEmpty") }}
              </p>
              <GraphPanel v-show="workspace.project" class="graph" @new-session="$emit('newSession')" />
            </SplitterPanel>
            <SplitterResizeHandle
              class="resize-handle"
              :class="{ 'is-hidden': pixie.visible || layout.chatCollapsed }"
              :inert="pixie.visible || layout.chatCollapsed"
              :aria-label="t('titlebar.resizeChatSplit')"
              :title="t('titlebar.resetChatSplit')"
              @pointerdown="splitGestureDown"
              @pointermove="splitGestureMove"
              @pointerup="splitGestureUp"
              @pointercancel="splitGestureUp"
              @dblclick="resetChatSplit"
              @keydown.capture="splitKeyboardResize('chat', $event)"
            />

            <SplitterPanel
              id="chat-panel"
              ref="chatPanel"
              :style="chatPanelStyle"
              :class="{ 'branch-overlay': pixie.visible }"
              :data-open="!layout.chatCollapsed"
              :inert="layout.chatCollapsed"
              :order="3"
              collapsible
              :collapsed-size="0"
              size-unit="px"
              :default-size="layout.layout.widths.chat"
              :min-size="CHAT_MIN_WIDTH"
              @resize="resized('chat', $event)"
              @collapse="chatGlide.collapsed"
              @expand="chatGlide.expanded"
            >
              <div class="chat-columns">
                <BranchContextPanel class="chat" />
                <BranchContextPanel
                  v-for="id in layout.chatColumns"
                  v-show="!pixie.visible"
                  :key="id"
                  :node-id="id"
                  class="chat"
                />
              </div>
            </SplitterPanel>
          </SplitterGroup>
        </SplitterPanel>
        <SplitterResizeHandle
          class="resize-handle"
          :class="{ 'is-hidden': layout.layout.collapsed.content }"
          @keydown.capture="splitKeyboardResize('content', $event)"
        />

        <SplitterPanel
          id="content-panel"
          ref="contentPanel"
          :style="contentPanelStyle"
          :inert="layout.layout.collapsed.content"
          :order="2"
          collapsible
          :collapsed-size="0"
          size-unit="px"
          :default-size="layout.layout.widths.content"
          :min-size="toolMinWidth"
          :max-size="toolMaxWidth"
          @resize="resized('content', $event)"
          @collapse="contentGlide.collapsed"
          @expand="contentGlide.expanded"
        >
          <ToolPanel class="content" />
        </SplitterPanel>
      </SplitterGroup>
    </div>
  </div>
</template>

<style scoped>
/* Splitter handles are the splitter's own elements, so reach them with :deep. */
:deep(.resize-handle.is-hidden) {
  display: none;
  flex-basis: 0;
  width: 0;
  opacity: 0;
  pointer-events: none;
}

.shell,
.workbench-splitter {
  width: 100%;
  height: 100%;
}
.shell {
  display: flex;
  position: relative;
  overflow: clip;
  background: var(--surface);
}
.canvas-region {
  position: relative;
  display: flex;
  flex: 1;
  min-width: 0;
}
.canvas-region > .workbench-splitter {
  flex: 1;
  min-width: 0;
}
.pixie-session-sidebar {
  flex: 0 0 auto;
}
.canvas-panels {
  position: relative;
}
.pixie-work-area {
  display: flex;
  position: relative;
}
.pixie-work-area > .canvas-panels {
  flex: 1;
  min-width: 0;
}
.pixie-work-area > .pixie-preview-hidden {
  position: absolute;
  inset: var(--panel-header-height) 0 0 auto;
  height: auto;
  visibility: hidden;
  /* Vue Flow can set visibility on individual measured nodes. */
  opacity: 0;
}
.pixie-canvas-preview {
  display: flex;
  flex-direction: column;
}
.pixie-canvas-header {
  justify-content: flex-start;
  gap: 4px;
  padding: 0 8px;
}
.pixie-canvas-header > strong {
  flex: 1;
  color: var(--muted);
  font-weight: 600;
}
.pixie-canvas-preview > :deep(:is(.graph, .welcome)) {
  flex: 1 1 0;
  min-height: 0;
}
.pixie-canvas-preview :deep(.session-flow .graph-overview) {
  width: 120px;
  height: 84px;
}
.pixie-canvas-empty {
  margin: auto;
  padding: 16px;
  color: var(--muted);
  text-align: center;
  font-size: var(--font-size-ui);
}
.shell #chat-panel.branch-overlay {
  position: absolute;
  inset: var(--panel-header-height) 0 0 auto;
  z-index: 20;
  width: 100%;
  max-width: 420px;
  background: var(--surface);
  border-left: 1px solid var(--border);
  box-shadow: -8px 0 24px #0002;
  opacity: 1;
}
.shell #chat-panel.branch-overlay[data-open="false"] {
  visibility: hidden;
}
.navigator-container {
  position: relative;
  flex: 0 0 auto;
  height: 100%;
  max-width: 100%;
  border-right: 1px solid var(--border);
}
.navigator-container.floating {
  position: absolute;
  inset: 0 auto 0 0;
  z-index: 30;
  box-shadow: 8px 0 24px #0002;
}
.navigator-container > .navigator-resize {
  position: absolute;
  top: 0;
  right: -1px;
  bottom: 0;
  width: 1px;
  touch-action: none;
}
.navigator-enter-active,
.navigator-leave-active {
  transition:
    transform 260ms cubic-bezier(0.22, 1, 0.36, 1),
    margin-left 260ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 180ms ease;
}
.navigator-enter-from,
.navigator-leave-to {
  margin-left: calc(-1 * var(--navigator-width));
  opacity: 0;
}
.navigator-container.floating {
  margin-left: 0;
}
.floating.navigator-enter-from,
.floating.navigator-leave-to {
  transform: translateX(-100%);
}
.workbench-splitter {
  display: flex;
}
.workbench-splitter > [data-panel] {
  min-width: 0;
  overflow: hidden;
  /* Apply splitter size corrections immediately when the pinned navigator changes width. */
  transition: opacity 220ms ease;
}
.workbench-splitter > [data-state="collapsed"] {
  opacity: 0;
}
/* Animate explicit pixel widths, not the splitter's responsive flex ratios. */
.panels-ready #chat-panel,
.panels-ready #content-panel {
  transition:
    flex-basis 260ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 180ms ease;
}
.shell:has([data-resize-handle-active="pointer"], [data-resize-handle]:focus-visible) #chat-panel,
.shell:has([data-resize-handle-active="pointer"], [data-resize-handle]:focus-visible) #content-panel {
  transition: none;
}
/* The chat slot holds the selection-following column plus up to two pinned
   columns; equal widths, no per-column resize. */
.chat-columns {
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}
.chat-columns > .chat {
  flex: 1 1 0;
  min-width: 0;
}
.chat-columns > .chat + .chat {
  border-left: 1px solid var(--border);
}
</style>
