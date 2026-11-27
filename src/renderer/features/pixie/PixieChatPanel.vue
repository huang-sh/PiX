<script setup lang="ts">
import { ArrowUpRight, GitBranch, LoaderCircle, PanelRight, Sparkles } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { promptRecall, withoutToolLabels } from "../../../shared/session";
import type { BranchMessage, DelegationDestination, PromptImage, RuntimeModel } from "../../../shared/types";
import CopyButton from "../../components/CopyButton.vue";
import Button from "../../components/ui/Button.vue";
import LiveActivity from "../branch-context/LiveActivity.vue";
import { useLayoutStore } from "../../stores/layout";
import MessageImages from "../../components/MessageImages.vue";
import PromptComposer from "../../components/PromptComposer.vue";
import { useRunCommand } from "../../composables/useRunCommand";
import BranchHistory, { type HistoryTurn as Turn } from "../branch-context/BranchHistory.vue";
import PixieTaskList from "./PixieTaskList.vue";
import { registerPixiePanel, usePixieStore } from "../../stores/pixie";
import { useSessionStore } from "../../stores/session";

const props = withDefaults(defineProps<{ minWidth?: number; maxWidth?: number; defaultWidth?: number; resizable?: boolean }>(), {
  minWidth: 245,
  maxWidth: 800,
  defaultWidth: 380,
  resizable: true,
});
const emit = defineEmits<{ openDelegation: [destination: DelegationDestination] }>();
const session = useSessionStore();
const pixie = usePixieStore();
const layout = useLayoutStore();
const visible = computed(() => pixie.visible && layout.screen === "workbench");
const runCommand = useRunCommand();
const { t } = useI18n();
const previewAction = computed(() => t(layout.pixiePreviewOpen ? "pixie.hideCanvasPreview" : "pixie.showCanvasPreview"));
const card = ref<HTMLElement>();
const scroll = ref<HTMLElement>();
const content = ref<HTMLElement>();
const composer = ref<InstanceType<typeof PromptComposer>>();
const following = ref(true);
const expandedProcesses = ref(new Set<string>());
const visibleTurnCount = ref(40);
let previousFocus: HTMLElement | null = null;
let pendingFocusReturn: { target: HTMLElement; origin: Element | null } | undefined;
let scrollFrame: number | undefined;
let lastScrollTop = 0;
let lastScrollExtent = 0;
let scrollbarPressed = false;
let touchGesture: { startY: number; target: EventTarget | null } | undefined;

const minWidth = computed(() => props.minWidth);
const maxWidth = computed(() => Math.max(minWidth.value, props.maxWidth));
const clampWidth = (width: number) => Math.round(Math.min(maxWidth.value, Math.max(minWidth.value, width)));
const panelWidth = computed(() => clampWidth(layout.layout.widths.pixie ?? props.defaultWidth));
let widthDrag: { id: number; x: number; width: number } | undefined;
let resizeTravel = 0, previousResizeTravel = 0;
function startResize(event: PointerEvent) {
  if (event.button !== 0) return;
  previousResizeTravel = resizeTravel;
  resizeTravel = 0;
  widthDrag = { id: event.pointerId, x: event.clientX, width: panelWidth.value };
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}
function moveResize(event: PointerEvent) {
  if (!widthDrag || event.pointerId !== widthDrag.id) return;
  resizeTravel = Math.max(resizeTravel, Math.abs(event.clientX - widthDrag.x));
  layout.layout.widths.pixie = clampWidth(widthDrag.width + event.clientX - widthDrag.x);
}
function finishResize() {
  if (!widthDrag) return;
  widthDrag = undefined;
  void layout.save();
}
function resizeWithKeyboard(event: KeyboardEvent) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  layout.layout.widths.pixie = event.key === "Home" ? minWidth.value
    : event.key === "End" ? maxWidth.value
    : clampWidth(panelWidth.value + (event.key === "ArrowLeft" ? -10 : 10));
  void layout.save();
}
function resetWidth() {
  if (resizeTravel > 4 || previousResizeTravel > 4) return;
  delete layout.layout.widths.pixie;
  void layout.save();
}

// Keep the transcript above the composer, including while a turn is running.
const messages = computed(() => pixie.snapshot?.projection.messages ?? []);
const historyKey = computed(() => `pixie:${pixie.snapshot?.session.path ?? ""}`);
const promptHistory = computed(() => promptRecall(pixie.snapshot?.entries ?? []));
const expanded = computed(() =>
  Boolean(messages.value.length || pixie.running || pixie.activity));
const activity = computed(() => pixie.activity);
const composerRunnable = computed(() => Boolean(pixie.snapshot));
const composerModel = computed<RuntimeModel | null>(() =>
  pixie.model ?? pixie.snapshot?.runtime.model ?? null);
const composerThinking = computed(() =>
  pixie.thinking ?? pixie.snapshot?.runtime.thinkingLevel ?? "off");
const composerPlaceholder = computed(() => pixie.snapshot
  ? t("pixie.placeholder")
  : pixie.error ? t("pixie.retryHint") : t("pixie.preparing"));

const turns = computed<Turn[]>(() => {
  const grouped: Array<{ id: string; user?: BranchMessage; body: BranchMessage[] }> = [];
  for (const message of messages.value.slice(-visibleTurnCount.value * 2)) {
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
    const terminal = [...body].reverse().find(message => message.role === "assistant");
    return { id, user, terminal, process: body.filter(message => message !== terminal) };
  });
});
const processMessages = computed(() => {
  const result = new Map<string, BranchMessage[]>();
  for (const turn of turns.value) {
    if (!expandedProcesses.value.has(turn.id)) continue;
    result.set(turn.id, turn.process.map(message => ({ ...message, text: withoutToolLabels(message.text) })));
  }
  return result;
});

function destinations(turn: Turn) {
  const unique = new Map<string, DelegationDestination>();
  for (const { delegation } of turn.process) if (delegation) unique.set(delegation.taskId, delegation);
  return [...unique.values()];
}

function canvasName(destination: DelegationDestination) {
  const { projectId, sessionPath } = destination;
  const group = session.projects.find(project => project.id === projectId);
  const current = session.activeProjectId === projectId && session.current?.session.path === sessionPath;
  const row = current ? session.current!.session
    : (session.activeProjectId === projectId && session.sessions.find(row => row.path === sessionPath))
      || group?.sessions.find(row => row.path === sessionPath);
  const id = (row?.id || sessionPath.split(/[\\/]/).pop() || sessionPath).replace(/\.jsonl$/, "").slice(-8);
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
    } catch { /* not JSON — fall through to the raw text */ }
  }
  return raw;
}

async function showEarlierTurns() {
  const root = scroll.value;
  const height = root?.scrollHeight ?? 0, top = root?.scrollTop ?? 0;
  following.value = false;
  visibleTurnCount.value += 40;
  await nextTick();
  if (root) lastScrollTop = root.scrollTop = top + root.scrollHeight - height;
}

function toggleProcess(id: string, event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) expandedProcesses.value.add(id);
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
function interruptWheel(event: WheelEvent) {
  // Downward wheel input agrees with following at the bottom. Upward input
  // must win before its default scroll and scroll event race the queued RAF.
  if (event.deltaY < 0) interruptFollow();
}
function touchPoint(event: TouchEvent) {
  return event.touches[0] ?? event.changedTouches[0];
}
function startTouch(event: TouchEvent) {
  const point = touchPoint(event);
  touchGesture = point && event.touches.length === 1
    ? { startY: point.clientY, target: event.target } : undefined;
}
function descendantConsumesTouch(target: EventTarget | null, root: HTMLElement) {
  let element = target instanceof Element ? target : null;
  while (element && element !== root) {
    if (element instanceof HTMLElement) {
      const style = getComputedStyle(element);
      const scrollable = /^(auto|scroll|overlay)$/.test(style.overflowY)
        && element.scrollHeight > element.clientHeight;
      if (scrollable && (element.scrollTop > 0
        || /^(contain|none)$/.test(style.overscrollBehaviorY || style.overscrollBehavior))) return true;
    }
    element = element.parentElement;
  }
  return false;
}
function moveTouch(event: TouchEvent) {
  const root = scroll.value;
  const point = touchPoint(event);
  const gesture = touchGesture;
  if (!root || !point || !gesture || event.touches.length !== 1) return;
  // Finger-down moves the viewport toward older output (scrollTop decreases).
  // Interrupt before the default scroll only when the outer transcript can
  // consume it. Finger-up at the bottom, small taps/drags, and independently
  // scrollable descendants must leave following intact.
  if (point.clientY - gesture.startY > 6 && root.scrollTop > 0
    && !descendantConsumesTouch(gesture.target, root)) interruptFollow();
}
function endTouch() {
  touchGesture = undefined;
}
function interruptKeyboardScroll(event: KeyboardEvent) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
    || target instanceof HTMLSelectElement || (target instanceof HTMLElement && target.isContentEditable)) return;
  if (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home"
    || (event.key === " " && event.shiftKey)) interruptFollow();
}
function updateFollow() {
  const root = scroll.value;
  if (!root || !visible.value) return;
  const extent = root.scrollHeight - root.clientHeight;
  if (root.scrollTop === lastScrollTop && extent === lastScrollExtent) return;
  const movedUp = root.scrollTop < lastScrollTop - 1;
  const reflowed = extent !== lastScrollExtent;
  lastScrollTop = root.scrollTop;
  lastScrollExtent = extent;
  // Chromium can deliver a clamp from a previous, shorter layout after new
  // content has already grown. Reflow is not a reader scrolling toward history.
  if (!following.value || (movedUp && (scrollbarPressed || !reflowed)))
    following.value = extent - root.scrollTop < 48;
  if (!following.value) cancelPendingFollow();
  else if (reflowed) scrollLatest();
}
function scrollLatest() {
  if (scrollFrame !== undefined) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = undefined;
    const root = scroll.value;
    if (!root || !visible.value || !following.value) return;
    root.scrollTop = root.scrollHeight;
    // A delayed programmatic scroll event must not unpin newly grown output.
    lastScrollTop = root.scrollTop;
    lastScrollExtent = root.scrollHeight - root.clientHeight;
  });
}
watch(() => [
  messages.value.length,
  pixie.pending?.timestamp,
  activity.value?.items.map(item => `${item.text.length}:${item.thinking?.length ?? 0}:${item.status}`).join(":"),
], scrollLatest);
watch(() => pixie.pending, pending => {
  if (pending) following.value = true;
  scrollLatest();
});

// --- Composer ----------------------------------------------------------------
function selectModel(model: RuntimeModel) {
  pixie.model = model;
  if (model.reasoning === false) pixie.thinking = "off";
}
function setThinking(level: string, explicit: boolean) {
  if (explicit) pixie.thinking = level;
}
// The prompt itself runs in the background: the composer stays editable for
// the next draft while the live activity carries the stream. A failed send
// puts the text back — unless the user already typed something new.
async function submitComposer(text: string, images?: PromptImage[]) {
  if (pixie.running) return false;
  void pixie.send(text, images).then(delivered => {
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
  if (document.querySelector('[data-state="open"]')) return;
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
  finishResize();
  resizeObserver?.disconnect();
  registerPixiePanel(undefined);
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
});
// Restore the former focus if switching back left focus on the chat or body.
watch(() => pixie.visible, visible => {
  const origin = document.activeElement;
  pendingFocusReturn = !visible && previousFocus && card.value?.contains(origin)
    ? { target: previousFocus, origin }
    : undefined;
  if (!visible) previousFocus = null;
}, { flush: "sync" });
watch(() => [pixie.visible, layout.screen, ...Object.values(layout.layout.collapsed)], () => {
  const pending = pendingFocusReturn;
  if (!pending) return;
  if (pixie.visible || layout.screen !== "workbench" || !pending.target.isConnected
    || (document.activeElement !== pending.origin && document.activeElement !== document.body)) {
    pendingFocusReturn = undefined;
    return;
  }
  pendingFocusReturn = undefined;
  if (!pending.target.closest("[inert]")) pending.target.focus();
}, { flush: "post" });
watch(visible, shown => {
  if (!shown) { finishResize(); endTranscriptScroll(); }
  else scrollLatest();
});
watch(() => props.resizable, resizable => { if (!resizable) finishResize(); });
// A card opened while the session was still preparing shows a disabled input,
// so the show-time focus landed nowhere; put the cursor in it once usable.
watch(() => pixie.snapshot?.session.path, () => {
  visibleTurnCount.value = 40;
  expandedProcesses.value.clear();
  following.value = true;
  lastScrollTop = 0;
  lastScrollExtent = 0;
  scrollLatest();
  if (visible.value && !card.value?.contains(document.activeElement)) void focusComposer();
}, { flush: "post" });
// Markdown, images and width changes can grow messages after a snapshot.
// Follow them only while the reader is already following the latest output.
const resizeObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(scrollLatest);
watch([scroll, content], ([root, inner]) => {
  resizeObserver?.disconnect();
  if (root) resizeObserver?.observe(root);
  if (inner) resizeObserver?.observe(inner);
  scrollLatest();
}, { flush: "post" });
</script>

<template>
  <section
    v-show="visible"
    ref="card"
    class="pixie-card"
    :class="{ expanded }"
    :style="{ flexBasis: `${panelWidth}px` }"
    id="pixie-chat-panel"
    role="complementary"
    :aria-label="t('pixie.title')"
    data-pixie-card
    @keydown="onKeydown"
  >
    <div v-if="resizable" class="pixie-resize resize-handle" role="separator" tabindex="0"
      aria-orientation="vertical" :aria-label="t('pixie.resize')"
      :aria-valuenow="panelWidth" :aria-valuemin="minWidth" :aria-valuemax="maxWidth"
      :title="t('pixie.resizeHint')" data-pixie-resize
      @pointerdown.prevent="startResize" @pointermove="moveResize"
      @pointerup="finishResize" @pointercancel="finishResize" @lostpointercapture="finishResize"
      @keydown="resizeWithKeyboard" @dblclick="resetWidth"
    />
    <header class="panel-header pixie-header">
      <span class="pixie-title"><Sparkles :size="14" /> {{ t("pixie.title") }}</span>
      <Button
        type="button" variant="ghost" size="icon" class="preview-toggle" data-action="pixie-toggle-preview"
        :title="previewAction" :aria-label="previewAction"
        :aria-expanded="layout.pixiePreviewOpen" aria-controls="graph-panel"
        @click="layout.setPixiePreviewOpen(!layout.pixiePreviewOpen)"
      ><PanelRight :size="16" aria-hidden="true" /></Button>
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
    <div v-if="expanded" ref="scroll" class="pixie-messages" style="overflow-anchor: none"
      @scroll="updateFollow" @wheel.passive="interruptWheel"
      @touchstart.passive="startTouch" @touchmove.passive="moveTouch"
      @touchend.passive="endTouch" @touchcancel.passive="endTouch"
      @pointerdown.self="startTranscriptScroll" @pointerup.self="endTranscriptScroll"
      @pointercancel.self="endTranscriptScroll" @keydown="interruptKeyboardScroll">
      <div ref="content" class="pixie-messages-inner">
        <button v-if="messages.length >= visibleTurnCount * 2" type="button" class="load-earlier-turns" @click="showEarlierTurns">
          {{ t("branch.loadEarlier") }}
        </button>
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
            <button v-for="destination in destinations(turn)" :key="destination.taskId" type="button"
              class="delegation-link" :data-pixie-delegation="destination.taskId"
              :title="t('pixie.openDelegation', { canvas: canvasName(destination), task: destination.purpose })"
              :aria-label="t('pixie.openDelegation', { canvas: canvasName(destination), task: destination.purpose })"
              @click="emit('openDelegation', destination)">
              <GitBranch :size="14" aria-hidden="true" />
              <span class="delegation-canvas">{{ canvasName(destination) }}</span>
              <span aria-hidden="true">›</span>
              <span class="delegation-task">{{ destination.purpose }}</span>
              <ArrowUpRight :size="13" aria-hidden="true" />
            </button>
          </template>
        </BranchHistory>
        <article v-if="pixie.pending" class="branch-message user">
          <p>{{ pixie.pending.text }}</p>
          <MessageImages :images="pixie.pending.images" />
          <CopyButton :text="pixie.pending.text" />
        </article>
        <div v-if="pixie.running && !activity" class="process-item waiting" role="status">
          <LoaderCircle :size="14" class="spin" /> {{ t("branch.working") }}
        </div>
        <LiveActivity v-if="activity" :activity="activity" :view-key="historyKey"
          :error-text="errorText" @change="scrollLatest" />
      </div>
    </div>
    <div class="pixie-composer chat-composer">
      <h1 v-if="!expanded && composerRunnable" class="pixie-start-heading">{{ t("pixie.startHeading") }}</h1>
      <p v-if="pixie.snapshot?.toolWarning" class="pixie-hint" role="status">{{ pixie.snapshot.toolWarning }}</p>
      <p v-if="pixie.error" class="pixie-error" role="alert">
        <span>{{ pixie.error }}</span>
        <button type="button" data-action="pixie-retry" @click="pixie.ensure()">{{ t("pixie.retry") }}</button>
        <button v-if="!pixie.models.length" type="button" data-action="pixie-configure" @click="runCommand?.('settings')">
          {{ t("pixie.configureModels") }}
        </button>
      </p>
      <PromptComposer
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
        :on-model="selectModel"
        :on-thinking="setThinking"
        :on-submit="submitComposer"
        :on-stop="() => pixie.stop()"
      />
    </div>
  </section>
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
.delegation-link:hover { background: var(--surface-subtle); }
.delegation-link svg { flex: none; }
.delegation-canvas, .delegation-task { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.delegation-canvas { max-width: 45%; }

.pixie-card {
  --pixie-reading-width: 720px;
  --pixie-gutter: clamp(14px, 3%, 32px);
  --pixie-chat-surface: color-mix(in srgb, var(--surface) 72%, var(--surface-subtle));
  position: relative;
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  min-width: 0;
  height: 100%;
  border-right: 1px solid var(--border);
  background: var(--pixie-chat-surface);
  overflow: hidden;
}
.pixie-resize { position: absolute; inset: 0 0 0 auto; width: 1px; z-index: 10; cursor: col-resize; touch-action: none; }
.pixie-resize:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.pixie-header {
  padding-inline: 12px;
  border-bottom: 0;
  background: var(--pixie-chat-surface);
  user-select: none;
}
.pixie-title { flex: 1; display: flex; align-items: center; gap: 7px; font-size: var(--font-size-ui); font-weight: 600; }
.preview-toggle[aria-expanded="true"] { color: var(--accent); background: var(--muted-surface); }
.pixie-messages {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 8px var(--pixie-gutter) 0;
}
.pixie-messages-inner { max-width: var(--pixie-reading-width); margin-inline: auto; }
.pixie-messages :deep(.branch-history) { display: block; }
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
.pixie-composer :deep(.prompt-composer) {
  padding: 6px 9px 8px;
  border-color: var(--border);
  border-radius: 20px;
  box-shadow: 0 2px 6px #0000000a;
}
.pixie-composer :deep(.prompt-composer:focus-within) {
  border-color: color-mix(in srgb, var(--muted) 72%, var(--surface));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--border-strong) 28%, transparent);
}
.pixie-composer :deep(.prompt-composer textarea) {
  display: block;
  min-height: 40px;
  max-height: min(220px, 38vh);
  padding: 7px 7px 5px;
  scrollbar-width: thin;
}
.pixie-card:not(.expanded) .pixie-composer :deep(.prompt-composer textarea) { min-height: 48px; }
@supports (field-sizing: content) {
  .pixie-composer :deep(.prompt-composer textarea) {
    field-sizing: content;
    resize: none;
  }
}
.pixie-composer :deep(.prompt-composer > footer) {
  min-height: 32px;
  margin-top: 3px;
  padding-top: 0;
}
.pixie-composer :deep(.composer-settings) { gap: 4px; }
.pixie-composer :deep(.composer-attach) { border-radius: 50%; }
.pixie-composer :deep(.node-footer-select) {
  gap: 3px;
  height: 27px;
  padding-inline: 8px;
  border-radius: 999px;
  color: var(--muted);
}
.pixie-composer :deep(.node-footer-select:is(:hover, :focus-visible, [aria-expanded="true"])) {
  background: var(--muted-surface);
}
.pixie-composer :deep(.node-thinking-select) { flex: none; }
.pixie-composer :deep(.node-thinking-select > svg:first-child) { color: inherit; }
.pixie-composer :deep(.node-footer-select > span) { color: inherit; font-weight: 500; }
.pixie-composer :deep(.composer-submit) {
  width: 32px;
  height: 32px;
}
.pixie-composer :deep(.composer-submit:disabled) {
  background: color-mix(in srgb, var(--text) 32%, var(--surface));
  color: var(--surface);
}
.pixie-hint { padding: 4px 6px; color: var(--muted); }
.pixie-error {
  display: flex;
  align-items: flex-start;
  flex-wrap: wrap;
  min-height: 0;
  max-height: 120px;
  overflow-y: auto;
  gap: 8px;
  padding: 6px;
  color: var(--danger);
  font-size: var(--font-size-ui);
}
.pixie-error span { flex: 1 1 220px; overflow-wrap: anywhere; }
.pixie-error button {
  padding: 3px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  font-size: var(--font-size-caption);
  cursor: pointer;
  white-space: nowrap;
}
</style>
