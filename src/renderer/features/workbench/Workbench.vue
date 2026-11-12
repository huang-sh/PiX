<script setup lang="ts">
import {
  SplitterGroup,
  SplitterPanel,
  SplitterResizeHandle,
} from "reka-ui";
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { PanelId } from "../../../shared/types";
import type { ProjectGroup } from "../../../shared/types";
import BranchContextPanel from "../branch-context/BranchContextPanel.vue";
import GraphPanel from "../graph/GraphPanel.vue";
import SessionNavigator from "../navigator/SessionNavigator.vue";
import ToolPanel from "../tools/ToolPanel.vue";
import WelcomeScreen from "./WelcomeScreen.vue";
import { whenMeasured, whenPanelsSettle, whenTransitionsSettle, whenVisible, type PanelSettleTarget } from "../../lib/frame";
import { equalSplitWidth } from "../../lib/split";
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
}>();

type PanelHandle = { collapse: () => void; expand: () => void; resize: (size: number) => void };
const layout = useLayoutStore();
const pixie = usePixieStore();
const session = useSessionStore();
const workspace = useWorkspaceStore();
const { t } = useI18n();
const shell = ref<HTMLElement>();
const navigatorElement = ref<HTMLElement>();
const navigatorWidth = computed(() => Math.min(420, Math.max(210, layout.layout.widths.navigator)));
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
  if (layout.layout.collapsed[panel]) handle.collapse();
  else {
    const width = layout.layout.widths[panel];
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
  return (keyboardResize?.panel === panel && keyboardResize.event.eventPhase !== Event.NONE)
    || !!shell.value?.querySelector("[data-resize-handle-active]");
}

function resized(panel: PanelId, size: number) {
  if (restoringLayout) return;
  // Docking and restore animations can temporarily constrain the splitter.
  // Only deliberate resizes may change preferred widths during that interval.
  if ((pixie.visible || panelReconcilePhase === "settling") && !userResizing(panel)) return;
  if (size <= 0) return;
  const width = Math.round(size);
  if (width <= 0) return;
  // Programmatic resizes echo back through here; a no-op write would only
  // reschedule the debounced save with an identical payload.
  if (width === layout.layout.widths[panel]) return;
  layout.layout.widths[panel] = width;
  if (panel === "chat") syncedChatWidth = width;
  if (saveTimer.value) clearTimeout(saveTimer.value);
  saveTimer.value = setTimeout(() => void layout.save(), 250);
}

function panelState(panel: PanelId, collapsed: boolean) {
  if (restoringLayout) return;
  if (panelReconcilePhase === "settling" && !userResizing(panel)) return;
  if (layout.layout.collapsed[panel] === collapsed) return;
  if (collapsed && pixie.visible && !userResizing(panel))
    void layout.collapseForSpace(panel);
  else void layout.setCollapsed(panel, collapsed);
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
    if (!document.querySelector("[data-resize-handle-active]")) return;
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
      flexBasis: `${layout.layout.collapsed[panel] ? 0 : layout.layout.widths[panel]}px`,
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
  return navigatorHovered || navigatorMenus > 0 || !!navigatorDrag ||
    !!(focused && navigatorElement.value?.contains(focused) &&
      focused.matches('input, textarea, select, [contenteditable="true"], :focus-visible'));
}

function scheduleNavigatorHide() {
  cancelNavigatorHide();
  if (layout.layout.navigatorPinned || layout.layout.collapsed.navigator || navigatorBusy()) return;
  navigatorHideTimer = setTimeout(() => {
    if (!layout.layout.navigatorPinned && !navigatorBusy()) void layout.setCollapsed("navigator", true);
  }, Math.max(1000, navigatorProtectedUntil - Date.now()));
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
  if (layout.layout.navigatorPinned || layout.layout.collapsed.navigator || navigatorDrag) return;
  const target = event.target;
  if (!(target instanceof Element) || navigatorElement.value?.contains(target) ||
    target.closest('[data-action="navigator-panel"], [data-navigator-menu], [role="dialog"]')) return;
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
  void layout.setWidth("navigator", Math.min(420, Math.max(210, navigatorWidth.value + (event.key === "ArrowLeft" ? -10 : 10))));
}

// Shared by the chat panel's :min-size and the equal-split clamp below.
const CHAT_MIN_WIDTH = 310;

// The canvas must keep a full node-card column (graph-layout sizes node cards
// at 280px) when Pixie docks: folding side panels beats letting flex starve
// the graph to zero while every panel still reads "expanded" — and a
// flex-squeezed panel leaks its clamped width back into the saved layout.
const CANVAS_MIN_WIDTH = 280;

// Default to folding chat, then tools, then the pinned navigator. Keep the
// most recently opened/pinned/resized panel until the alternatives are gone.
// Remember that preference across observer callbacks and our own space folds.
const spacePanels = ["chat", "content", "navigator"] as const;
let preferredSpacePanel: PanelId | undefined;
const restoredSpacePanels = new Set<PanelId>();

function coordinatePixieSpace() {
  const shellWidth = shell.value?.clientWidth ?? 0;
  if (!shellWidth || restoringLayout) return;
  // Hidden separators measure zero, but reopening their panel needs a divider
  // too. Fall back to its CSS width when all splitters are hidden.
  const separator = Math.max(1, ...Array.from(shell.value?.querySelectorAll<HTMLElement>(
    '[data-panel-group-id="pix-workbench"] .resize-handle') ?? [], element => element.offsetWidth));
  const panelWidth = (panel: PanelId) => {
    if (panel === "navigator") return layout.layout.navigatorPinned ? navigatorWidth.value : 0;
    return layout.layout.widths[panel] + separator;
  };
  const occupiedWidth = (panel: PanelId) => layout.layout.collapsed[panel] ? 0 : panelWidth(panel);
  let occupied = spacePanels.reduce((sum, panel) => sum + occupiedWidth(panel), 0);
  const order = [...spacePanels.filter(panel => panel !== preferredSpacePanel),
    ...spacePanels.filter(panel => panel === preferredSpacePanel)];
  for (const panel of order) {
    if (shellWidth - occupied >= CANVAS_MIN_WIDTH) break;
    const width = occupiedWidth(panel);
    if (!width) continue;
    occupied -= width;
    void layout.collapseForSpace(panel);
  }
  // Restore only temporary folds that now fit, in reverse folding order.
  // Enter the existing measurement/settling phase before expanding so Reka
  // cannot reject the restore using the dock's previous, narrower geometry.
  for (const panel of [...order].reverse()) {
    if (!layout.spaceCollapsed.includes(panel)) continue;
    const width = panelWidth(panel);
    if (shellWidth - occupied - width < CANVAS_MIN_WIDTH) continue;
    if (panelReconcilePhase !== "settling") {
      void reconcilePanels();
      return;
    }
    occupied += width;
    restoredSpacePanels.add(panel);
    void layout.restoreSpacePanels([panel]);
  }
}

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

watch(() => [layout.layout.collapsed.navigator, layout.layout.navigatorPinned], ([collapsed], previous) => {
  cancelNavigatorHide();
  if (collapsed) navigatorHovered = false;
  else {
    if (previous?.[0]) navigatorProtectedUntil = Date.now() + 2000;
    scheduleNavigatorHide();
  }
}, { immediate: true });

// Pinned chat columns die with their node or their session, and a column that
// submitted follows its branch (pending pin → real node, failed run → parent).
watch(() => session.current?.session.path, () => layout.clearChatColumns());
watch([() => session.current?.projection.nodes, () => session.current?.graph?.runs, () => layout.chatColumns], () => {
  const current = session.current;
  layout.trackChatColumns(
    new Set(current?.projection.nodes.map((node) => node.id)),
    current?.graph?.runs ?? [],
  );
});
watch(() => layout.layout.collapsed.chat, () => sync("chat", chatPanel.value));
watch(() => layout.layout.widths.chat, () => {
  if (!restoringLayout) reconcileChatWidth();
});
watch(() => layout.layout.collapsed.content, collapsed => {
  // Opening Tools can shrink Pixie's dock in the same render. Expanding the
  // splitter against its old measurement would immediately fold Tools again.
  if (pixie.visible && !collapsed) void reconcilePanels();
  else sync("content", contentPanel.value);
});
// Internal panel changes do not resize the shell. Observe their space demands
// too, post-patch so the measurement includes the dock's actual width.
watch(() => ({
  visible: pixie.visible,
  pinned: layout.layout.navigatorPinned,
  collapsed: { ...layout.layout.collapsed },
  widths: { ...layout.layout.widths },
}), (current, previous) => {
  if (current.visible !== previous.visible) preferredSpacePanel = undefined;
  if (!current.visible) { restoredSpacePanels.clear(); return; }
  preferredSpacePanel = spacePanels.find(panel => previous.collapsed[panel] && !current.collapsed[panel]
    && !restoredSpacePanels.has(panel))
    ?? (!previous.pinned && current.pinned ? "navigator" : undefined)
    ?? spacePanels.find(panel => !current.collapsed[panel] && current.widths[panel] !== previous.widths[panel])
    ?? preferredSpacePanel;
  restoredSpacePanels.clear();
  coordinatePixieSpace();
}, { flush: "post" });
// Restore only after the dock has released actual space, including when the
// cached workbench returns from Settings. A visibility watch runs too early.
// While the dock is open, the same observation re-negotiates its space: the
// window may have resized, and a fresh fold keeps the canvas usable.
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
    if (pixie.visible) coordinatePixieSpace();
    else void layout.restoreSpacePanels();
    await nextTick();
    // Returning through the Session icon can also animate a pinned navigator
    // open. Its intermediate widths must not become the next drag baseline.
    await whenTransitionsSettle(element => element === navigatorElement.value
      || element === shell.value?.querySelector("#chat-panel")
      || element === shell.value?.querySelector("#content-panel"));
    if (disposed || !shell.value?.clientWidth) return;
    await whenMeasured(group);
    await nextTick();
    if (disposed || !shell.value?.clientWidth) return;
    // KeepAlive detaches the groups at zero width. Reka retains their old
    // percentages across that gap, including panels that never folded.
    // Reapply pixel widths from the outside in before the next user resize.
    // Final constraints are real: a window narrowed in Settings may no
    // longer fit the old widths, so accept the splitter's clamped sizes now.
    panelReconcilePhase = "applying";
    sync("content", contentPanel.value);
    sync("chat", chatPanel.value);
    await nextTick();
  } finally {
    panelReconcilePhase = undefined;
    // A dock toggle or reactivation during an animation needs its own pass;
    // coalesce those requests instead of dropping the final visible state.
    if (reconcileRequested && !disposed && shell.value?.clientWidth)
      void reconcilePanels();
  }
}
const spaceObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
  if (!shell.value?.clientWidth) return;
  if (pixie.visible) coordinatePixieSpace();
  else if (layout.spaceCollapsed.length) void reconcilePanels();
});
onActivated(() => { void reconcilePanels(); });
onMounted(() => {
  if (shell.value) spaceObserver?.observe(shell.value);
  document.addEventListener("pointerdown", outsideNavigator, true);
  document.addEventListener("pointermove", resizeNavigator);
  document.addEventListener("pointerup", finishNavigatorResize);
  document.addEventListener("pointercancel", finishNavigatorResize);
});
onBeforeUnmount(() => {
  disposed = true;
  spaceObserver?.disconnect();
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
    if (element) {
      targets.push({
        element,
        collapsed: layout.layout.collapsed[panel],
        width: panel === "navigator" ? navigatorWidth.value : layout.layout.widths[panel],
      });
    }
  }
  return targets;
}

watch(() => layout.hydrated, async (hydrated) => {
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
  if (pixie.visible) coordinatePixieSpace();
}, { immediate: true });
</script>

<template>
  <div ref="shell" class="shell" :class="{ 'panels-ready': layout.panelsSettled }">
    <Transition name="navigator" :css="layout.panelsSettled">
      <div
        id="navigator-panel"
        ref="navigatorElement"
        v-show="!layout.layout.collapsed.navigator"
        class="navigator-container"
        :data-state="layout.layout.collapsed.navigator ? 'collapsed' : 'expanded'"
        :class="{ floating: !layout.layout.navigatorPinned }"
        :style="{ width: `${navigatorWidth}px`, '--navigator-width': `${navigatorWidth}px` }"
        :inert="layout.layout.collapsed.navigator"
        @mouseenter="navigatorHover(true)"
        @mouseleave="navigatorHover(false)"
        @focusin="cancelNavigatorHide"
        @focusout="nextTick(scheduleNavigatorHide)"
      >
        <SessionNavigator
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
        <div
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
      <SplitterPanel id="primary-panels" :order="1">
        <SplitterGroup id="pix-primary" direction="horizontal" class="workbench-splitter">
          <SplitterPanel id="graph-panel" :order="2" :min-size="24">
            <WelcomeScreen v-if="!workspace.project" @open-project="$emit('pickProject')" />
            <GraphPanel v-show="workspace.project" class="graph" @new-session="$emit('newSession')" />
          </SplitterPanel>
          <SplitterResizeHandle
            class="resize-handle"
            :class="{ hidden: layout.layout.collapsed.chat }"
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
            :inert="layout.layout.collapsed.chat"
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
        :class="{ hidden: layout.layout.collapsed.content }"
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
        :min-size="300"
        @resize="resized('content', $event)"
        @collapse="contentGlide.collapsed"
        @expand="contentGlide.expanded"
      >
        <ToolPanel class="content" />
      </SplitterPanel>
    </SplitterGroup>
  </div>
</template>
