<script setup lang="ts">
import { vSpriteObstacle } from "./sprite-obstacles";
import PixelPanel from "@/components/PixelPanel.vue";
import UserMessage from "@/components/ai-elements/UserMessage.vue";
import Conversation from "@/components/ai-elements/Conversation.vue";
import { Alert } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";
import ActionHint from "@/components/ActionHint.vue";
import PanelResizeHandle from "@/components/PanelResizeHandle.vue";
import { ArrowUpRight, GitBranch, PanelRight, Sparkles } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { promptRecall, withoutToolLabels } from "../../../shared/session";
import type { BranchMessage, DelegationDestination, PromptImage, RuntimeModel } from "../../../shared/types";
import { Button } from "@/components/ui/button";
import LiveActivity from "../branch-context/LiveActivity.vue";
import { useLayoutStore } from "../../stores/layout";
import PromptComposer from "../../components/PromptComposer.vue";
import { useRunCommand } from "../../composables/useRunCommand";
import { usePanelResize } from "../../composables/usePanelResize";
import BranchHistory, { type HistoryTurn as Turn } from "../branch-context/BranchHistory.vue";
import PixieTaskList from "./PixieTaskList.vue";
import { registerPixiePanel, usePixieStore } from "../../stores/pixie";
import { useSessionStore } from "../../stores/session";

const props = withDefaults(
  defineProps<{ minWidth?: number; maxWidth?: number; defaultWidth?: number; resizable?: boolean }>(),
  {
    minWidth: 245,
    maxWidth: 800,
    defaultWidth: 380,
    resizable: true,
  },
);
const emit = defineEmits<{ openDelegation: [destination: DelegationDestination] }>();
const session = useSessionStore();
const pixie = usePixieStore();
const layout = useLayoutStore();
const visible = computed(() => pixie.visible && layout.screen === "workbench");
const runCommand = useRunCommand();
const { t } = useI18n();
const previewAction = computed(() =>
  t(layout.pixiePreviewOpen ? "pixie.hideCanvasPreview" : "pixie.showCanvasPreview"),
);
const card = ref<HTMLElement>();
const conversation = ref<InstanceType<typeof Conversation>>();
const scroll = computed(() => conversation.value?.viewport);
const content = computed(() => conversation.value?.content);
const composer = ref<InstanceType<typeof PromptComposer>>();
const following = ref(true);
const expandedProcesses = ref(new Set<string>());
const pageSize = 40;
const firstEntry = ref<string>();
const loadingEarlier = ref(false);
let previousFocus: HTMLElement | null = null;
let pendingFocusReturn: { target: HTMLElement; origin: Element | null } | undefined;
let scrollFrame: number | undefined;
let lastScrollTop = 0;
let lastScrollExtent = 0;
let scrollbarPressed = false;
let upwardInput = false;
let touchGesture: { startY: number; target: EventTarget | null } | undefined;

const chatResize = usePanelResize("pixie", () => props);
const panelWidth = chatResize.width;

// Keep the transcript above the composer, including while a turn is running.
const messages = computed(() => pixie.snapshot?.projection.messages ?? []);
const historyKey = computed(() => `pixie:${pixie.snapshot?.session.id}:${pixie.snapshot?.session.path}`);
const promptHistory = computed(() => promptRecall(pixie.snapshot?.entries ?? []));
const expanded = computed(() => Boolean(messages.value.length || pixie.running || pixie.activity));
const activity = computed(() => pixie.activity);
const composerRunnable = computed(() => Boolean(pixie.snapshot));
const composerModel = computed<RuntimeModel | null>(() => pixie.model ?? pixie.snapshot?.runtime.model ?? null);
const composerThinking = computed(() => pixie.thinking ?? pixie.snapshot?.runtime.thinkingLevel ?? "off");
const composerPlaceholder = computed(() =>
  pixie.snapshot ? t("pixie.placeholder") : pixie.error ? t("pixie.retryHint") : t("pixie.preparing"),
);

// Pixie snapshots already contain the active conversation. Page the rendered
// suffix by whole turns, including tool steps and userless event replies.
function pageStart(end: number) {
  const list = messages.value;
  let start = end;
  for (let n = 0; n < pageSize && start > 0; n++) {
    const id = list[--start]!.turnId;
    while (start > 0 && list[start - 1]!.turnId === id) start--;
  }
  return start;
}
const windowStart = computed(() => {
  const id = firstEntry.value;
  const index = id ? messages.value.findIndex((message) => message.entryId === id) : -1;
  return index >= 0 ? index : pageStart(messages.value.length);
});
const turns = computed<Turn[]>(() => {
  const grouped: Array<{ id: string; user?: BranchMessage; body: BranchMessage[] }> = [];
  for (const message of messages.value.slice(windowStart.value)) {
    if (message.role === "user") grouped.push({ id: message.turnId, user: message, body: [] });
    else {
      let turn = grouped.at(-1);
      if (!turn || turn.id !== message.turnId) {
        turn = { id: message.turnId, body: [] };
        grouped.push(turn);
      }
      turn.body.push(message);
    }
  }
  return grouped.map(({ id, user, body }) => {
    const terminal = [...body].reverse().find((message) => message.role === "assistant");
    return { id, user, terminal, process: body.filter((message) => message !== terminal) };
  });
});
const processMessages = computed(() => {
  const result = new Map<string, BranchMessage[]>();
  for (const turn of turns.value) {
    if (!expandedProcesses.value.has(turn.id)) continue;
    result.set(
      turn.id,
      turn.process.map((message) => ({ ...message, text: withoutToolLabels(message.text) })),
    );
  }
  return result;
});

function destinationKey({ projectId, canvasId, nodeId }: DelegationDestination) {
  return JSON.stringify([projectId, canvasId, nodeId]);
}
function destinations(turn: Turn) {
  const unique = new Map<string, DelegationDestination>();
  for (const { delegation } of turn.process) if (delegation) unique.set(destinationKey(delegation), delegation);
  return [...unique.values()];
}

function canvasName(destination: DelegationDestination) {
  const { projectId, canvasId } = destination;
  const group = session.projects.find((project) => project.id === projectId);
  const current = session.activeProjectId === projectId && session.current?.session.id === canvasId;
  const row = current
    ? session.current!.session
    : (session.activeProjectId === projectId && session.sessions.find((row) => row.id === canvasId)) ||
      group?.sessions.find((row) => row.id === canvasId);
  const id = canvasId.slice(-8);
  return row?.name || row?.firstMessage?.split("\n")[0] || t("pixie.canvasId", { id });
}

function duration(turn: Turn) {
  const start = new Date(turn.user?.timestamp ?? "").getTime();
  const end = new Date(turn.terminal?.timestamp ?? turn.process.at(-1)?.timestamp ?? "").getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return t("time.aMoment");
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  return seconds >= 60
    ? `${t("time.minutes", { n: Math.floor(seconds / 60) })} ${t("time.seconds", { n: seconds % 60 })}`
    : t("time.seconds", { n: seconds });
}

// Model failures arrive as e.g. `401: {"message":"…","type":"authentication_error"}`;
// unwrap the trailing JSON payload so the card shows a readable one-liner.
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
      /* not JSON — fall through to the raw text */
    }
  }
  return raw;
}

async function showEarlierTurns() {
  const root = scroll.value;
  if (!root || loadingEarlier.value || !windowStart.value) return;
  const key = historyKey.value;
  const height = root.scrollHeight;
  upwardInput = false;
  interruptFollow();
  loadingEarlier.value = true;
  firstEntry.value = messages.value[pageStart(windowStart.value)]!.entryId;
  try {
    await nextTick();
    if (key !== historyKey.value || root !== scroll.value) return;
    // Keep wheel movement received during the prepend, not the pre-click top.
    root.scrollTop += root.scrollHeight - height;
    lastScrollTop = root.scrollTop;
    lastScrollExtent = root.scrollHeight - root.clientHeight;
  } finally {
    if (key === historyKey.value) loadingEarlier.value = false;
  }
}

function toggleProcess(id: string, open: boolean) {
  if (open) expandedProcesses.value.add(id);
  else expandedProcesses.value.delete(id);
  scrollLatest();
}

// --- Scrolling ---------------------------------------------------------------
function cancelPendingFollow() {
  if (scrollFrame === undefined) return;
  cancelAnimationFrame(scrollFrame);
  scrollFrame = undefined;
}
function interruptFollow() {
  following.value = false;
  cancelPendingFollow();
}
function startTranscriptScroll() {
  scrollbarPressed = true;
  cancelPendingFollow();
}
function endTranscriptScroll() {
  scrollbarPressed = false;
}
function scrollTowardHistory(target: EventTarget | null) {
  const root = scroll.value;
  if (!root || !visible.value || descendantConsumesScroll(target, root)) return;
  // At the boundary the browser sends input but no further scroll event.
  if (root.scrollTop <= 0) return void showEarlierTurns();
  interruptFollow();
  upwardInput = true;
}
function interruptWheel(event: WheelEvent) {
  if (event.defaultPrevented || event.ctrlKey) return;
  if (event.deltaY < 0) scrollTowardHistory(event.target);
  else if (event.deltaY > 0) upwardInput = false;
}
function touchPoint(event: TouchEvent) {
  return event.touches[0] ?? event.changedTouches[0];
}
function startTouch(event: TouchEvent) {
  const point = touchPoint(event);
  touchGesture = point && event.touches.length === 1 ? { startY: point.clientY, target: event.target } : undefined;
}
function descendantConsumesScroll(target: EventTarget | null, root: HTMLElement) {
  let element = target instanceof Element ? target : null;
  while (element && element !== root) {
    if (element instanceof HTMLElement) {
      const style = getComputedStyle(element);
      const scrollable = /^(auto|scroll|overlay)$/.test(style.overflowY) && element.scrollHeight > element.clientHeight;
      if (
        scrollable &&
        (element.scrollTop > 0 || /^(contain|none)$/.test(style.overscrollBehaviorY || style.overscrollBehavior))
      )
        return true;
    }
    element = element.parentElement;
  }
  return false;
}
function moveTouch(event: TouchEvent) {
  const point = touchPoint(event);
  const gesture = touchGesture;
  if (!point || !gesture || event.touches.length !== 1) return;
  // Finger-down moves the viewport toward older output (scrollTop decreases).
  // Interrupt before the default scroll only when the outer transcript can
  // consume it. Finger-up at the bottom, small taps/drags, and independently
  // scrollable descendants must leave following intact.
  if (point.clientY - gesture.startY > 6) scrollTowardHistory(gesture.target);
}
function endTouch() {
  touchGesture = undefined;
}
function interruptKeyboardScroll(event: KeyboardEvent) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  )
    return;
  if (
    event.key === "ArrowUp" ||
    event.key === "PageUp" ||
    event.key === "Home" ||
    (event.key === " " && event.shiftKey)
  )
    scrollTowardHistory(target);
}
function updateFollow() {
  const root = scroll.value;
  if (!root || !visible.value) return;
  // Expanding a tool or receiving a reply can change the extent without a
  // scroll. Only the next scroll can consume an explicit upward input.
  const userScroll = upwardInput || scrollbarPressed;
  upwardInput = false;
  const extent = root.scrollHeight - root.clientHeight;
  if (root.scrollTop === lastScrollTop && extent === lastScrollExtent) return;
  const upwardDelta = lastScrollTop - root.scrollTop;
  const reflowed = extent !== lastScrollExtent;
  lastScrollTop = root.scrollTop;
  lastScrollExtent = extent;
  // Chromium can deliver a clamp from a previous, shorter layout after new
  // content has already grown. Reflow is not a reader scrolling toward history.
  if (!following.value || (upwardDelta > 1 && (scrollbarPressed || !reflowed)))
    following.value = extent - root.scrollTop < 48;
  if (!following.value) {
    cancelPendingFollow();
    // A new reply must not evict the first turn while reading the initial page.
    firstEntry.value ??= messages.value[windowStart.value]?.entryId;
    // The follow tolerance must not discard one-pixel steps toward history.
    if ((userScroll || !reflowed) && upwardDelta > 0 && root.scrollTop <= 96) void showEarlierTurns();
  } else if (reflowed) scrollLatest();
}
function scrollLatest() {
  if (scrollFrame !== undefined) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = undefined;
    const root = scroll.value;
    if (!root || !visible.value || !following.value) return;
    upwardInput = false;
    root.scrollTop = root.scrollHeight;
    // A delayed programmatic scroll event must not unpin newly grown output.
    lastScrollTop = root.scrollTop;
    lastScrollExtent = root.scrollHeight - root.clientHeight;
  });
}
watch(
  () => [
    messages.value.length,
    pixie.pending?.timestamp,
    activity.value?.items.map((item) => `${item.text.length}:${item.thinking?.length ?? 0}:${item.status}`).join(":"),
  ],
  scrollLatest,
);
watch(
  () => pixie.pending,
  (pending) => {
    if (pending) {
      firstEntry.value = undefined;
      following.value = true;
    }
    scrollLatest();
  },
);

// --- Composer ----------------------------------------------------------------
function setThinking(level: string, explicit: boolean) {
  if (explicit) pixie.selectThinking(level);
  else pixie.thinking = level;
}
// The prompt itself runs in the background: the composer stays editable for
// the next draft while the live activity carries the stream. A failed send
// puts the text back — unless the user already typed something new.
async function submitComposer(text: string, images?: PromptImage[]) {
  if (pixie.running) return false;
  void pixie.send(text, images).then((delivered) => {
    if (delivered || pixie.draft.text.trim() || pixie.draft.images.length) return;
    pixie.draft.text = text;
    pixie.draft.images = images ?? [];
  });
  return true;
}

// --- Focus and keyboard ------------------------------------------------------
async function focusComposer() {
  await nextTick();
  if (!visible.value) return;
  composer.value?.focus();
}
// Escape returns to Canvas from chat after any open composer menu handles it.
function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
  if (document.querySelector(':is([role=menu], [role=listbox], [role=dialog], [role=alertdialog])[data-state="open"]'))
    return;
  event.preventDefault();
  pixie.hide();
}

onMounted(() => {
  registerPixiePanel({
    containsFocus: () => Boolean(card.value?.contains(document.activeElement)),
    focus: () => {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void focusComposer();
    },
  });
});
onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  registerPixiePanel(undefined);
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
});
// Restore the former focus if switching back left focus on the chat or body.
watch(
  () => pixie.visible,
  (visible) => {
    const origin = document.activeElement;
    pendingFocusReturn =
      !visible && previousFocus && card.value?.contains(origin) ? { target: previousFocus, origin } : undefined;
    if (!visible) previousFocus = null;
  },
  { flush: "sync" },
);
watch(
  () => [pixie.visible, layout.screen, ...Object.values(layout.layout.collapsed)],
  () => {
    const pending = pendingFocusReturn;
    if (!pending) return;
    if (
      pixie.visible ||
      layout.screen !== "workbench" ||
      !pending.target.isConnected ||
      (document.activeElement !== pending.origin && document.activeElement !== document.body)
    ) {
      pendingFocusReturn = undefined;
      return;
    }
    pendingFocusReturn = undefined;
    if (!pending.target.closest("[inert]")) pending.target.focus();
  },
  { flush: "post" },
);
watch(visible, (shown) => {
  if (!shown) {
    chatResize.setDragging(false);
    upwardInput = false;
    endTranscriptScroll();
  } else scrollLatest();
});
// A card opened while the session was still preparing shows a disabled input,
// so the show-time focus landed nowhere; put the cursor in it once usable.
watch(historyKey, () => {
  upwardInput = false;
  firstEntry.value = undefined;
  loadingEarlier.value = false;
  expandedProcesses.value.clear();
  following.value = true;
  lastScrollTop = 0;
  lastScrollExtent = 0;
  scrollLatest();
  if (visible.value && !card.value?.contains(document.activeElement)) void focusComposer();
});
// Markdown, images and width changes can grow messages after a snapshot.
// Follow them only while the reader is already following the latest output.
const resizeObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(scrollLatest);
watch(
  [scroll, content],
  ([root, inner]) => {
    resizeObserver?.disconnect();
    if (root) resizeObserver?.observe(root);
    if (inner) resizeObserver?.observe(inner);
    scrollLatest();
  },
  { flush: "post" },
);
</script>

<template>
  <PixelPanel id="pixie-chat-panel" :resize="chatResize"
    ><section
      v-show="visible"
      ref="card"
      class="pixie-card"
      :class="{ expanded }"
      :style="{ overflow: 'hidden', flexBasis: `${panelWidth}px` }"
      id="pixie-chat-panel"
      role="complementary"
      :aria-label="t('pixie.title')"
      data-pixie-card
      @keydown="onKeydown"
    >
      <PanelResizeHandle
        class="pixie-resize"
        :resize="chatResize"
        v-if="resizable"
        :label="t('pixie.resize')"
        :aria-description="t('pixie.resizeHint')"
        data-pixie-resize
      />
      <header class="panel-header pixie-header">
        <span class="pixie-title"><Sparkles :size="14" /> {{ t("pixie.title") }}</span>
        <ActionHint :label="previewAction"
          ><Button
            type="button"
            :variant="layout.pixiePreviewOpen ? 'secondary' : 'ghost'"
            size="icon"
            data-action="pixie-toggle-preview"
            :aria-expanded="layout.pixiePreviewOpen"
            aria-controls="graph-panel"
            @click="layout.setPixiePreviewOpen(!layout.pixiePreviewOpen)"
            ><PanelRight data-icon="inline-start" aria-hidden="true" /></Button
        ></ActionHint>
        <PixieTaskList
          :tasks="pixie.tasks"
          :canvas-name="canvasName"
          :conversation-id="pixie.snapshot?.session.id"
          :loading="pixie.tasksLoading"
          :error="pixie.tasksError"
          @open="emit('openDelegation', $event)"
          @retry="pixie.loadTasks()"
        />
      </header>

      <!-- Streaming Markdown replaces descendants asynchronously. Disable
         Chromium anchoring so it cannot fight our ResizeObserver follow. -->
      <Conversation
        v-if="expanded"
        ref="conversation"
        content-class="pixie-messages-inner"
        label="Pixie"
        class="pixie-messages"
        @scroll="updateFollow"
        @wheel.passive="interruptWheel"
        @touchstart.passive="startTouch"
        @touchmove.passive="moveTouch"
        @touchend.passive="endTouch"
        @touchcancel.passive="endTouch"
        @pointerdown.self="startTranscriptScroll"
        @pointerup.self="endTranscriptScroll"
        @pointercancel.self="endTranscriptScroll"
        @keydown="interruptKeyboardScroll"
      >
        <Button
          variant="ghost"
          size="sm"
          v-if="windowStart > 0"
          :disabled="loadingEarlier"
          :aria-busy="loadingEarlier"
          type="button"
          class="load-earlier-turns"
          @click="showEarlierTurns"
        >
          {{ t(loadingEarlier ? "branch.loadingEarlier" : "pixie.loadEarlier") }}
        </Button>
        <BranchHistory
          :view-key="historyKey"
          :turns="turns"
          :process-messages="processMessages"
          :expanded-processes="expandedProcesses"
          :duration="duration"
          :error-text="errorText"
          @toggle="toggleProcess"
        >
          <template #after-turn="{ turn }">
            <ActionHint
              v-for="destination in destinations(turn)"
              :key="destinationKey(destination)"
              :label="t('pixie.openDelegation', { canvas: canvasName(destination), task: destination.purpose })"
              ><Button
                variant="ghost"
                size="sm"
                type="button"
                class="delegation-link"
                :data-pixie-delegation="destination.nodeId"
                :data-canvas-id="destination.canvasId"
                @click="emit('openDelegation', destination)"
              >
                <GitBranch data-icon="inline-start" aria-hidden="true" />
                <span class="delegation-canvas">{{ canvasName(destination) }}</span>
                <span aria-hidden="true">›</span>
                <span class="delegation-task">{{ destination.purpose }}</span>
                <ArrowUpRight data-icon="inline-end" aria-hidden="true" /> </Button
            ></ActionHint>
          </template>
        </BranchHistory>
        <UserMessage v-if="pixie.pending" :text="pixie.pending.text" :images="pixie.pending.images" />
        <div v-if="pixie.running && !activity" class="process-item waiting" role="status">
          <Spinner aria-hidden="true" class="size-[14px]" /> {{ t("branch.working") }}
        </div>
        <LiveActivity
          v-if="activity"
          :activity="activity"
          :view-key="historyKey"
          :error-text="errorText"
          @change="scrollLatest"
        />
      </Conversation>
      <div class="pixie-composer chat-composer">
        <h1 v-if="!expanded && composerRunnable" class="pixie-start-heading">{{ t("pixie.startHeading") }}</h1>
        <Alert v-if="pixie.snapshot?.toolWarning" role="status">{{ pixie.snapshot.toolWarning }}</Alert>
        <Alert
          v-if="pixie.openFailure || pixie.error"
          class="flex max-h-[120px] min-h-0 flex-wrap items-start gap-2 overflow-y-auto"
          variant="destructive"
        >
          <span class="flex-[1_1_220px]" :title="pixie.openFailure?.message">{{
            pixie.openFailure ? t("pixie.historyLoadFailed") : pixie.error
          }}</span>
          <Button
            variant="outline"
            size="sm"
            type="button"
            data-action="pixie-retry"
            @click="pixie.openFailure ? pixie.switchSession(pixie.openFailure.path) : pixie.ensure()"
            >{{ t("pixie.retry") }}</Button
          >
          <Button
            variant="outline"
            size="sm"
            v-if="!pixie.openFailure && !pixie.models.length"
            type="button"
            data-action="pixie-configure"
            @click="runCommand?.('settings')"
          >
            {{ t("pixie.configureModels") }}
          </Button>
        </Alert>
        <PromptComposer
          v-sprite-obstacle
          ref="composer"
          :draft-state="pixie.draft"
          :history="promptHistory"
          :runnable="composerRunnable"
          :model="composerModel"
          :thinking-level="composerThinking"
          :models="pixie.models"
          :placeholder="composerPlaceholder"
          :commands="[]"
          :running="pixie.running"
          :on-model="pixie.selectModel"
          :on-thinking="setThinking"
          :on-submit="submitComposer"
          :on-stop="() => pixie.stop()"
        />
      </div></section
  ></PixelPanel>
</template>

<style scoped>
.delegation-link {
  display: flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  align-self: flex-start;
  margin: 4px 0;
  padding: 4px 6px;
  border-radius: 4px;
  color: var(--accent);
  text-align: left;
  font-size: var(--font-size-caption);
  cursor: pointer;
  border: 0;
  background: transparent;
}
.delegation-link:hover {
  background: var(--surface-subtle);
}
.delegation-link svg {
  flex: none;
}
.delegation-canvas,
.delegation-task {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.delegation-canvas {
  max-width: 45%;
}

.pixie-card {
  --pixie-reading-width: 720px;
  --pixie-gutter: clamp(14px, 3%, 32px);
  --pixie-chat-surface: color-mix(in srgb, var(--surface) 72%, var(--surface-subtle));
  position: relative;
  display: flex;
  flex: 0 1 auto;
  max-width: 100%;
  flex-direction: column;
  min-width: 0;
  height: 100%;
  border-right: 1px solid var(--border);
  background: var(--pixie-chat-surface);
  overflow: hidden;
}
.pixie-resize {
  right: 0;
  z-index: 10;
}
.pixie-header {
  padding-inline: 12px;
  border-bottom: 0;
  background: var(--pixie-chat-surface);
  user-select: none;
}
.pixie-title {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: var(--font-size-ui);
  font-weight: 600;
}
:deep(.pixie-messages) {
  overscroll-behavior: contain;
  padding: 8px var(--pixie-gutter) 0;
}
:deep(.pixie-messages-inner) {
  max-width: var(--pixie-reading-width);
  margin-inline: auto;
}
:deep(.pixie-messages .branch-history) {
  display: block;
}
/* Markstream otherwise estimates every offscreen answer at 600px, so a
   measured prepend collapses as soon as the reader scrolls into it. */
:deep(.pixie-messages .branch-history .markdown-renderer) {
  content-visibility: visible;
}
.pixie-composer {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
  max-height: calc(100% - var(--panel-header-height));
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 8px var(--pixie-gutter) 18px;
  background: transparent;
}
.pixie-card:not(.expanded) .pixie-composer {
  flex: 1 1 auto;
  justify-content: safe center;
  padding-block: 18px clamp(22px, 6vh, 56px);
}
.pixie-composer > * {
  flex-shrink: 0;
  width: 100%;
  max-width: var(--pixie-reading-width);
  margin-inline: auto;
}
.pixie-start-heading {
  margin-block: 0 clamp(10px, 2.4vh, 22px);
  color: var(--text);
  font-size: clamp(22px, 2.25vw, 30px);
  font-weight: 620;
  line-height: 1.25;
  text-align: center;
  text-wrap: balance;
}
.pixie-composer :deep(.prompt-composer textarea) {
  display: block;
  min-height: 40px;
  max-height: min(220px, 38vh);
  padding: 7px 7px 5px;
}
.pixie-card:not(.expanded) .pixie-composer :deep(.prompt-composer textarea) {
  min-height: 48px;
}
@supports (field-sizing: content) {
  .pixie-composer :deep(.prompt-composer textarea) {
    field-sizing: content;
    resize: none;
  }
}
/* The Pixie composer runs a 32px send/stop control; the shared composer
   defaults to 28px and reads this property. */
.pixie-composer {
  --composer-control-size: 32px;
}
</style>
