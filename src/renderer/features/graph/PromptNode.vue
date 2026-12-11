<script setup lang="ts">
import {
  AlertCircle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Brain,
  Check,
  ChevronRight,
  Clock,
  Coins,
  FolderOutput,
  GitBranch,
  Hash,
  Image,
  LoaderCircle,
  MessageSquare,
  PieChart,
  Plus,
  RotateCcw,
  Sparkles,
  Tag,
  Trash2,
  UserRound,
  Wrench,
} from "@lucide/vue";
import {
  ContextMenuRoot,
  ContextMenuTrigger,
  ContextMenuPortal,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
} from "reka-ui";
import { Handle, Position } from "@vue-flow/core";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { CSSProperties } from "vue";
import type { AgentActivity, GraphNode, SessionImage, RuntimeModel } from "../../../shared/types";
import { clipText } from "../../../shared/session";
import MarkdownRenderer from "../../components/MarkdownRenderer.vue";
import MessageImages from "../../components/MessageImages.vue";
import type { BranchDirection } from "../../graph-layout";
import { relativeTimeUnit } from "../../lib/relative-time";
import { FIXED_NODE_CARD_FIELDS, NODE_CARD_FIELDS, normalizeNodeCardFields } from "../../../shared/node-card";
import { usageTokens } from "../../../shared/usage";
import { useSettingsStore } from "../../stores/settings";
import { runDurations } from "../../../shared/run-timing";

interface NodeContent {
  user: string;
  images?: SessionImage[];
  assistant: string;
}

export interface PromptNodeData {
  node: GraphNode;
  sessionPath?: string;
  active: boolean;
  current: boolean;
  runnable: boolean;
  blockedReason: string;
  /** True while the submitted prompt is still being processed by the agent. */
  running?: boolean;
  compacting?: () => boolean;
  activity?: () => AgentActivity | undefined;
  /** True while the node matches the active graph search query. */
  searchHit?: boolean;
  filterContext?: boolean;
  onEditLabel?: () => void;
  content: () => NodeContent;
  /** Resolves once this node's own history is in the renderer, if it was not. */
  onLoadContent?: () => Promise<void>;
  onCompose: (direction?: BranchDirection) => void;
  /** Opens this node in a pinned chat column; graph sessions only. */
  onOpenPanel?: () => void;
  /** Present only on failed turns: reopens the prompt as an editable draft. */
  onRetry?: () => void;
  /** Copies the conversation before or after this node into a standalone graph. */
  onExportSession?: (direction: "ancestors" | "descendants") => void;
  /** Live id of the node the chat panel shows; focus moves do not re-render cards. */
  viewedNodeId?: () => string | null;
  exportBlockedReason?: string;
  onDelete?: () => void;
  deleteBlockedReason?: string;
}

const props = defineProps<{ id: string; data: PromptNodeData; selected?: boolean }>();
const fileSource = computed(() =>
  props.data.sessionPath && props.data.node.userEntryId
    ? { session: props.data.sessionPath, entryId: props.data.node.userEntryId }
    : undefined,
);
const { t } = useI18n();
const settings = useSettingsStore();
const showCommit = computed(() => settings.settings?.app.nodeCardShowCommit === true);
const root = ref<HTMLElement>();
const footer = ref<HTMLElement>();
const measure = ref<HTMLElement>();
const visibleCount = ref<number>(NODE_CARD_FIELDS.length);
const optionalWidths = ref<number[]>([]);
const preview = ref<HTMLElement>();
const previewing = ref(false);
const previewKind = ref<"content" | "info">("content");
const branchDirection = ref<BranchDirection | "right">();
const previewContent = ref<NodeContent>({ user: "", assistant: "" });
const previewStyle = ref<CSSProperties>({ visibility: "hidden", left: "0px", top: "0px" });
let openTimer: number | undefined;
let closeTimer: number | undefined;
const CLOSE_DELAY_MS = 500;
let previewObserver: ResizeObserver | undefined;
let footerObserver: ResizeObserver | undefined;
let elapsedTimer: number | undefined;
const now = ref(Date.now());
const displayModel = computed(() => props.data.node.footer?.model);
const usage = computed(() => props.data.node.footer?.contextUsage);
const runningText = computed(() => t(props.data.compacting?.() ? "graph.compacting" : "graph.agentRunning"));
const startedAt = computed(() => props.data.node.metrics?.startedAt ?? props.data.node.timestamp);
const durations = computed(() =>
  props.data.running
    ? runDurations(
        {
          startedAt: startedAt.value,
          agentStartedAt: props.data.node.metrics?.agentStartedAt,
          compactions: props.data.node.metrics?.compactions ?? [],
        },
        now.value,
      )
    : props.data.node.metrics,
);
const elapsed = computed(() =>
  props.data.running ? durations.value?.durationMs : props.data.node.metrics?.durationMs,
);
const cost = computed(() => {
  const costs = props.data.node.metrics?.costs;
  if (!costs || !Object.keys(costs).length) return undefined;
  const unbilled = new Set(settings.settings?.app.usage?.unbilledProviders?.map((provider) => provider.toLowerCase()));
  let total = 0;
  let billed = false;
  for (const [provider, amount] of Object.entries(costs)) {
    if (unbilled.has(provider.toLowerCase())) continue;
    if (amount === null) return undefined;
    billed = true;
    total += amount;
  }
  return { total, estimated: billed };
});
const allInfo = computed(() => {
  const amount = props.data.node.metrics?.usage;
  const tokens = amount ? usageTokens(amount) : undefined;
  const model = `${providerName(displayModel.value?.provider)} / ${modelName(displayModel.value)}`;
  const context = usage.value;
  const values = {
    model: { icon: Sparkles, text: model, detail: model },
    duration: { icon: Clock, text: formatDuration(elapsed.value), detail: formatDuration(elapsed.value) },
    cost: {
      icon: Coins,
      text: cost.value ? `${cost.value.estimated ? "≈" : ""}$${cost.value.total.toFixed(4)}` : "—",
      detail: cost.value ? `${cost.value.estimated ? "≈" : ""}$${cost.value.total.toFixed(6)} USD` : "—",
    },
    tokens: { icon: Hash, text: compactTokens(tokens), detail: tokens == null ? "—" : tokens.toLocaleString() },
    context: {
      icon: PieChart,
      text: context?.percent == null ? "—" : `${Math.round(context.percent)}% ${compactTokens(context.contextWindow)}`,
      detail: context
        ? `${context.tokens?.toLocaleString() ?? "—"} / ${context.contextWindow.toLocaleString()}${context.percent == null ? "" : ` (${Math.round(context.percent)}%)`}`
        : "—",
    },
    thinking: {
      icon: Brain,
      text: props.data.node.footer?.thinkingLevel ?? "—",
      detail: props.data.node.footer?.thinkingLevel ?? "—",
    },
    branch: {
      icon: GitBranch,
      text: props.data.node.gitBranch ?? "—",
      detail: props.data.node.gitCommit
        ? `${props.data.node.gitBranch} · ${props.data.node.gitCommit}`
        : (props.data.node.gitBranch ?? "—"),
    },
  };
  return NODE_CARD_FIELDS.map((id) => ({ id, ...values[id] }));
});
const selectedInfo = computed(() =>
  [...FIXED_NODE_CARD_FIELDS, ...normalizeNodeCardFields(settings.settings?.app.nodeCardFields)]
    .map((id) => allInfo.value.find((field) => field.id === id)!)
    .filter((field) => field.id !== "branch" || props.data.node.gitBranch),
);
const footerInfo = computed(() => [
  ...selectedInfo.value.slice(FIXED_NODE_CARD_FIELDS.length),
  ...selectedInfo.value.slice(0, FIXED_NODE_CARD_FIELDS.length),
]);
const visibleOptionalCount = computed(() =>
  Math.max(0, Math.min(visibleCount.value, selectedInfo.value.length) - FIXED_NODE_CARD_FIELDS.length),
);
const footerColumns = computed(() =>
  [
    ...Array.from({ length: Math.max(1, visibleOptionalCount.value) }, (_, index) => {
      const width = optionalWidths.value[index];
      return index === Math.max(1, visibleOptionalCount.value) - 1
        ? `minmax(${visibleOptionalCount.value && width ? `${width}px` : "0"},1fr)`
        : width
          ? `${width}px`
          : "auto";
    }),
    "minmax(0,auto)",
    "auto",
  ].join(" "),
);

function fitFooter() {
  if (!footer.value || !measure.value || !footer.value.clientWidth) return;
  const available = footer.value.clientWidth - 4;
  const widths = Array.from(measure.value.children, (item) => (item as HTMLElement).offsetWidth);
  // Reserve the same optional widths in the grid that determine which fields fit.
  optionalWidths.value = widths.slice(FIXED_NODE_CARD_FIELDS.length);
  let width = 0;
  let count = 0;
  for (const itemWidth of widths) {
    width += itemWidth + (count ? 2 : 0);
    if (width > available) break;
    count++;
  }
  visibleCount.value = Math.max(FIXED_NODE_CARD_FIELDS.length, count);
}

watch([selectedInfo, showCommit], async () => {
  await nextTick();
  fitFooter();
});
watch(
  () => props.data.running,
  (running) => {
    window.clearInterval(elapsedTimer);
    now.value = Date.now();
    if (running)
      elapsedTimer = window.setInterval(() => {
        now.value = Date.now();
      }, 1000);
  },
  { immediate: true },
);
const liveResponse = computed(() => {
  const items = props.data.activity?.()?.items ?? [];
  for (let index = items.length - 1; index >= 0; index--)
    if (items[index]!.kind === "assistant" && items[index]!.text) return items[index]!.text;
  return undefined;
});
const responsePreview = computed(() =>
  liveResponse.value ? clipText(liveResponse.value, 240) : props.data.node.preview,
);
// Focus moves never rebuild the cards, so the viewed-node check stays live here.
const exportBlocked = computed(() => {
  if (props.data.viewedNodeId && props.data.viewedNodeId() !== props.data.node.id)
    return t("graph.exportBranchBlockedNotCurrent");
  return props.data.exportBlockedReason ? t(props.data.exportBlockedReason) : undefined;
});

function clearTimers() {
  window.clearTimeout(openTimer);
  window.clearTimeout(closeTimer);
}

function closePreview() {
  previewObserver?.disconnect();
  previewing.value = false;
}

function placePreview() {
  const anchor = root.value?.getBoundingClientRect();
  const card = preview.value?.getBoundingClientRect();
  if (!anchor || !card) return;
  const gap = 12;
  const pad = 12;
  const left = innerWidth - anchor.right >= card.width + gap ? anchor.right + gap : anchor.left - card.width - gap;
  previewStyle.value = {
    visibility: "visible",
    left: `${Math.max(pad, Math.min(left, innerWidth - card.width - pad))}px`,
    top: `${Math.max(pad, Math.min(anchor.top + anchor.height / 2 - card.height / 2, innerHeight - card.height - pad))}px`,
  };
}

function showPreview(event: MouseEvent, kind: "content" | "info" = "content") {
  if (event.buttons) return; // a held button means a drag is in progress: no hover card
  window.clearTimeout(openTimer);
  window.clearTimeout(closeTimer);
  openTimer = window.setTimeout(async () => {
    await openPreview(kind);
  }, 280);
}

let previewToken = 0;
async function openPreview(kind: "content" | "info") {
  const token = ++previewToken;
  previewKind.value = kind;
  if (kind === "content") {
    // Loading a windowed-out turn takes a round trip; a newer hover wins.
    await props.data.onLoadContent?.();
    if (token !== previewToken) return;
    previewContent.value = props.data.content();
  }
  previewing.value = true;
  await nextTick();
  if (typeof ResizeObserver !== "undefined" && preview.value) {
    previewObserver?.disconnect();
    previewObserver = new ResizeObserver(placePreview);
    previewObserver.observe(preview.value);
  }
  requestAnimationFrame(placePreview);
}

function showInfo() {
  clearTimers();
  void openPreview("info");
}

function blurInfo() {
  if (!preview.value?.matches(":hover")) hidePreview();
}

function leaveInfo(event: MouseEvent) {
  if (root.value?.contains(event.relatedTarget as Node | null)) showPreview(event);
  else hidePreview();
}

function keepPreview() {
  window.clearTimeout(closeTimer);
}

// The branch pill is a control, not node content. Reaching it from the node
// freezes the card state; arriving from elsewhere (card, canvas) counts as
// off the node, so an open card still runs its close delay.
function holdPreview(event: MouseEvent) {
  clearTimers();
  if (previewing.value && !root.value?.contains(event.relatedTarget as Node | null)) {
    closeTimer = window.setTimeout(closePreview, CLOSE_DELAY_MS);
  }
}

function hidePreview() {
  clearTimers();
  closeTimer = window.setTimeout(closePreview, CLOSE_DELAY_MS);
}

function suppressPreview() {
  clearTimers();
  closePreview();
}

// Any pointer press outside an open hover card (or its pending open timer)
// closes it immediately, so press-and-hold interactions (canvas pan, node
// drag) never open or keep the card around.
function onPointerDown(event: PointerEvent) {
  if (!preview.value?.contains(event.target as Node)) suppressPreview();
}

function compose(direction?: BranchDirection) {
  suppressPreview();
  if (!props.data.runnable) return;
  // A directionless compose keeps the mainline lane on continuation tips; other
  // nodes open below, matching the arrows they offer.
  props.data.onCompose(direction ?? (props.data.node.continuable === false ? "down" : undefined));
}

const arrowDirections = computed(() =>
  props.data.node.continuable !== false ? (["up", "right", "down"] as const) : (["up", "down"] as const),
);

function pointBranch(event: MouseEvent) {
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const offset = (event.clientY - box.top) / box.height;
  const thirds = props.data.node.continuable !== false;
  const edge = thirds ? 1 / 3 : 1 / 2;
  branchDirection.value = offset < edge ? "up" : offset > 1 - edge || !thirds ? "down" : "right";
}

function focusBranch(direction: BranchDirection | "right", event: KeyboardEvent) {
  if (direction === "right" && props.data.node.continuable === false) return;
  branchDirection.value = direction;
  (event.currentTarget as HTMLElement).parentElement
    ?.querySelector<HTMLButtonElement>(`[data-direction="${direction}"]`)
    ?.focus();
}

function providerName(value?: string) {
  if (!value) return "—";
  return value.toLowerCase() === "openai" ? "OpenAI" : value.charAt(0).toUpperCase() + value.slice(1);
}

function modelName(value?: RuntimeModel | null) {
  return value?.name || value?.id || "—";
}

function compactTokens(value?: number | null) {
  if (value == null) return "—";
  if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`;
  return value >= 1000 ? `${Math.round(value / 100) / 10}K` : String(value);
}

function formatDuration(value?: number) {
  if (value == null || !Number.isFinite(value)) return "—";
  const seconds = Math.floor(value / 1000);
  if (seconds < 60) return t("graph.nodeInfo.seconds", { n: seconds });
  if (seconds < 3600) return t("graph.nodeInfo.minutesSeconds", { m: Math.floor(seconds / 60), s: seconds % 60 });
  return t("graph.nodeInfo.hoursMinutes", { h: Math.floor(seconds / 3600), m: Math.floor(seconds / 60) % 60 });
}

onMounted(() => {
  window.addEventListener("pointerdown", onPointerDown, true);
  if (typeof ResizeObserver !== "undefined" && footer.value) {
    footerObserver = new ResizeObserver(fitFooter);
    footerObserver.observe(footer.value);
    if (measure.value) footerObserver.observe(measure.value);
  }
  fitFooter();
});

onBeforeUnmount(() => {
  window.removeEventListener("pointerdown", onPointerDown, true);
  clearTimers();
  previewObserver?.disconnect();
  footerObserver?.disconnect();
  window.clearInterval(elapsedTimer);
});

function relative(value: string) {
  if (!Number.isFinite(Date.parse(value))) return "—";
  const { unit, n } = relativeTimeUnit(Date.now() - new Date(value).getTime());
  return t(`time.${unit}`, { n });
}
</script>

<template>
  <ContextMenuRoot :modal="false" @update:open="suppressPreview">
    <ContextMenuTrigger as-child>
      <article
        ref="root"
        class="prompt-node"
        :class="{
          active: data.active,
          current: data.current,
          running: data.running,
          selected,
          'search-hit': data.searchHit,
          'filter-context': data.filterContext,
        }"
        @mouseenter="showPreview"
        @mouseleave="hidePreview"
        @contextmenu.stop
      >
        <Handle v-if="data.node.parentId" type="target" :position="Position.Left" />
        <Handle type="source" :position="Position.Right" />
        <section class="turn-copy">
          <span class="turn-role" :title="t('graph.you')" :aria-label="t('graph.you')"><UserRound :size="13" /></span>
          <strong>{{ data.node.title }}</strong>
          <aside class="node-meta">
            <span
              v-if="data.running"
              class="node-run-state"
              role="status"
              :title="runningText"
              :aria-label="runningText"
              ><LoaderCircle :size="12" class="spin"
            /></span>
            <span v-if="data.node.imageCount" :title="t('draft.attachedImages', { n: data.node.imageCount })"
              ><Image :size="11" />{{ data.node.imageCount }}</span
            >
            <span v-if="data.current" :title="t('graph.currentTurn')" :aria-label="t('graph.currentTurn')"
              ><Check :size="11"
            /></span>
            <span
              v-if="data.node.hasError"
              class="node-error"
              :title="t('graph.responseError')"
              :aria-label="t('graph.responseError')"
              ><AlertCircle :size="12"
            /></span>
            <span v-else-if="data.node.toolCallCount" :title="t('graph.toolCalls', { n: data.node.toolCallCount })"
              ><Wrench :size="11" />{{ data.node.toolCallCount }}</span
            >
            <button
              v-if="data.onRetry"
              type="button"
              class="node-retry nodrag nowheel focus-ring-inside"
              :title="t('graph.retryTurnHint')"
              :aria-label="t('graph.retryTurn')"
              @focus="suppressPreview"
              @click.stop="data.onRetry()"
            >
              <RotateCcw :size="12" />
            </button>
            <time>{{ relative(startedAt) }}</time>
          </aside>
          <span class="turn-role pi" title="Pi" aria-label="Pi"><Sparkles :size="13" /></span>
          <p :class="{ 'node-running': data.running }">
            <template v-if="data.running && (!responsePreview || data.compacting?.())">{{ runningText }}</template>
            <template v-else>{{ responsePreview || t("graph.waitingAssistant") }}</template>
          </p>
        </section>
        <span v-if="data.node.label" class="node-label" :title="data.node.label"
          ><Tag :size="12" /><span>{{ data.node.label }}</span></span
        >
        <footer
          ref="footer"
          class="node-footer nodrag nowheel"
          :style="{ gridTemplateColumns: footerColumns }"
          role="button"
          tabindex="0"
          :aria-label="t('graph.nodeInfo.details')"
          :aria-expanded="previewing && previewKind === 'info'"
          @mouseenter.stop="showPreview($event, 'info')"
          @mouseleave="leaveInfo"
          @focus="showInfo"
          @blur="blurInfo"
          @click.stop="showInfo"
          @keydown.enter.prevent.stop="showInfo"
          @keydown.space.prevent.stop="showInfo"
          @keydown.esc.prevent.stop="suppressPreview"
        >
          <span
            v-for="(field, index) in footerInfo"
            v-show="FIXED_NODE_CARD_FIELDS.includes(field.id) || index < visibleOptionalCount"
            :key="field.id"
            class="node-info-item node-footer-value"
            :class="[
              `node-${field.id}-value`,
              { 'node-context-usage': field.id === 'context', 'node-info-last': index === visibleOptionalCount - 1 },
            ]"
            :data-node-info="field.id"
            :title="`${t(`graph.nodeInfo.${field.id}`)}: ${field.detail}`"
          >
            <template v-if="field.id === 'context'">
              <i :style="{ '--usage': `${Math.max(0, Math.min(100, usage?.percent ?? 0)) * 3.6}deg` }" />
              <b>{{ usage?.percent == null ? "—" : `${Math.round(usage.percent)}%` }}</b><em>{{
                compactTokens(usage?.contextWindow)
              }}</em>
            </template>
            <template v-else
              ><component v-if="field.id !== 'model'" :is="field.icon" :size="12" aria-hidden="true" /><span>{{
                field.text
              }}</span
              ><span v-if="field.id === 'branch' && showCommit && data.node.gitCommit" class="node-git-commit">
                · {{ data.node.gitCommit.slice(0, 7) }}</span
              ></template
            >
          </span>
          <span ref="measure" class="node-info-measure" aria-hidden="true">
            <span
              v-for="field in selectedInfo"
              :key="field.id"
              class="node-info-item node-footer-value"
              :class="[`node-${field.id}-value`, { 'node-context-usage': field.id === 'context' }]"
            >
              <template v-if="field.id === 'context'">
                <i /><b>{{ usage?.percent == null ? "—" : `${Math.round(usage.percent)}%` }}</b
                ><em>{{ compactTokens(usage?.contextWindow) }}</em>
              </template>
              <template v-else
                ><component v-if="field.id !== 'model'" :is="field.icon" :size="12" /><span>{{ field.text }}</span
                ><span v-if="field.id === 'branch' && showCommit && data.node.gitCommit" class="node-git-commit">
                  · {{ data.node.gitCommit.slice(0, 7) }}</span
                ></template
              >
            </span>
          </span>
        </footer>
        <div
          class="node-branch-controls nodrag nowheel"
          :class="branchDirection ? `direction-${branchDirection}` : ''"
          @mouseenter="holdPreview"
          @mousemove="pointBranch"
          @mouseleave="
            branchDirection = undefined;
            showPreview($event);
          "
        >
          <button
            type="button"
            class="node-add nodrag nowheel"
            :aria-disabled="!data.runnable"
            :title="data.runnable ? undefined : t(data.blockedReason)"
            :aria-label="
              data.runnable
                ? t(data.node.continuable === false ? 'graph.branchDown' : 'graph.continueFromTurn')
                : t(data.blockedReason)
            "
            @focus="suppressPreview"
            @keydown.up.prevent.stop="focusBranch('up', $event)"
            @keydown.down.prevent.stop="focusBranch('down', $event)"
            @keydown.right.prevent.stop="focusBranch('right', $event)"
            @click.stop="compose()"
          >
            <Plus :size="15" />
          </button>
          <button
            v-for="direction in arrowDirections"
            :key="direction"
            type="button"
            class="node-branch-arrow focus-ring-inside"
            :data-direction="direction"
            :class="{ 'is-visible': branchDirection === direction }"
            :aria-disabled="!data.runnable"
            :title="data.runnable ? undefined : t(data.blockedReason)"
            :aria-label="
              t(
                direction === 'up'
                  ? 'graph.branchUp'
                  : direction === 'down'
                    ? 'graph.branchDown'
                    : 'graph.continueMainline',
              )
            "
            @focus="
              branchDirection = direction;
              suppressPreview();
            "
            @blur="branchDirection = undefined"
            @click.stop="compose(direction === 'right' ? undefined : direction)"
          >
            <ArrowUp v-if="direction === 'up'" :size="18" :stroke-width="3" /><ArrowDown
              v-else-if="direction === 'down'"
              :size="18"
              :stroke-width="3"
            /><ArrowRight v-else :size="18" :stroke-width="3" />
          </button>
        </div>
      </article>
    </ContextMenuTrigger>
    <ContextMenuPortal>
      <ContextMenuContent class="menu-content nodrag nowheel" :side-offset="4" @close-auto-focus.prevent>
        <ContextMenuItem
          class="menu-item"
          data-action="node-edit-label"
          :disabled="!data.onEditLabel"
          @select="data.onEditLabel?.()"
          ><Tag :size="14" />{{ t("graph.editLabel") }}</ContextMenuItem
        >
        <ContextMenuItem
          v-if="data.onOpenPanel"
          class="menu-item"
          data-action="node-open-chat"
          :title="t('graph.openInPanelHint')"
          @select="data.onOpenPanel()"
          ><MessageSquare :size="14" />{{ t("graph.openInPanel") }}</ContextMenuItem
        >
        <ContextMenuItem
          v-if="data.node.hasError"
          class="menu-item"
          data-action="node-retry"
          :disabled="!data.onRetry"
          :title="t('graph.retryTurnHint')"
          @select="data.onRetry?.()"
          ><RotateCcw :size="14" />{{ t("graph.retryTurn") }}</ContextMenuItem
        >
        <ContextMenuSub v-if="data.onExportSession">
          <ContextMenuSubTrigger
            class="menu-item"
            data-action="node-export-session"
            :disabled="Boolean(exportBlocked)"
            :title="exportBlocked"
            ><FolderOutput :size="14" />{{ t("graph.exportBranch") }}<ChevronRight :size="14"
          /></ContextMenuSubTrigger>
          <ContextMenuPortal>
            <ContextMenuSubContent class="menu-content" :side-offset="2">
              <ContextMenuItem
                class="menu-item"
                data-action="node-export-ancestors"
                :title="t('graph.exportAncestorsHint')"
                @select="data.onExportSession('ancestors')"
                ><ArrowUp :size="14" />{{ t("graph.exportAncestors") }}</ContextMenuItem
              >
              <ContextMenuItem
                class="menu-item"
                data-action="node-export-descendants"
                :title="t('graph.exportDescendantsHint')"
                @select="data.onExportSession('descendants')"
                ><ArrowDown :size="14" />{{ t("graph.exportDescendants") }}</ContextMenuItem
              >
            </ContextMenuSubContent>
          </ContextMenuPortal>
        </ContextMenuSub>
        <ContextMenuItem
          class="menu-item danger"
          data-action="node-delete"
          :disabled="!data.onDelete || Boolean(data.deleteBlockedReason)"
          :title="t(data.deleteBlockedReason || 'graph.deleteNodeHint')"
          @select="data.onDelete?.()"
          ><Trash2 :size="14" />{{ t("graph.deleteNode") }}</ContextMenuItem
        >
      </ContextMenuContent>
    </ContextMenuPortal>
  </ContextMenuRoot>

  <Teleport to="body">
    <aside
      v-if="previewing"
      ref="preview"
      class="node-hover-card"
      :style="previewStyle"
      @mouseenter="keepPreview"
      @mouseleave="hidePreview"
      @keydown.esc.prevent.stop="suppressPreview"
    >
      <template v-if="previewKind === 'info'">
        <h3 class="node-info-heading">{{ t("graph.nodeInfo.details") }}</h3>
        <dl class="node-info-details">
          <template v-for="field in allInfo" :key="field.id">
            <dt>{{ t(`graph.nodeInfo.${field.id}`) }}</dt>
            <dd>{{ field.detail }}</dd>
          </template>
          <template v-if="data.node.metrics?.usage">
            <dt>{{ t("graph.nodeInfo.input") }}</dt>
            <dd>{{ data.node.metrics.usage.input.toLocaleString() }}</dd>
            <dt>{{ t("graph.nodeInfo.output") }}</dt>
            <dd>{{ data.node.metrics.usage.output.toLocaleString() }}</dd>
            <dt>{{ t("graph.nodeInfo.cacheRead") }}</dt>
            <dd>{{ data.node.metrics.usage.cacheRead.toLocaleString() }}</dd>
            <dt>{{ t("graph.nodeInfo.cacheWrite") }}</dt>
            <dd>{{ data.node.metrics.usage.cacheWrite.toLocaleString() }}</dd>
          </template>
          <template v-if="data.node.metrics?.compactions?.length">
            <dt>{{ t("graph.nodeInfo.compactionDuration") }}</dt>
            <dd>{{ formatDuration(durations?.compactionDurationMs) }}</dd>
            <dt>{{ t("graph.nodeInfo.agentDuration") }}</dt>
            <dd>{{ formatDuration(durations?.agentDurationMs) }}</dd>
          </template>
          <dt>{{ t("graph.nodeInfo.started") }}</dt>
          <dd>{{ Number.isFinite(Date.parse(startedAt)) ? new Date(startedAt).toLocaleString() : "—" }}</dd>
        </dl>
        <p class="node-info-note">{{ t("graph.nodeInfo.note") }}</p>
      </template>
      <template v-else>
        <section>
          <UserRound :size="15" :aria-label="t('graph.you')" />
          <MarkdownRenderer
            v-if="previewContent.user || !previewContent.images?.length"
            :content="previewContent.user || t('common.empty')"
            :custom-id="`${id}:hover:user`"
            :source="fileSource"
            require-source
          />
          <MessageImages :images="previewContent.images" />
        </section>
        <section>
          <Sparkles :size="15" aria-label="Pi" />
          <MarkdownRenderer
            :content="previewContent.assistant || t('graph.noAssistantResponse')"
            :custom-id="`${id}:hover:assistant`"
            :source="fileSource"
            require-source
          />
        </section>
      </template>
    </aside>
  </Teleport>
</template>

<style scoped>
.prompt-node {
  position: relative;
  width: 320px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 2px 6px rgba(28, 36, 48, 0.04);
  text-align: left;
  transition:
    border-color 150ms ease,
    box-shadow 150ms ease;
}
.prompt-node:hover {
  border-color: var(--border-strong);
  box-shadow: 0 4px 12px rgba(28, 36, 48, 0.07);
}
.prompt-node.active {
  border-color: color-mix(in srgb, var(--accent) 52%, var(--border));
}
.prompt-node.running::before {
  content: "";
  position: absolute;
  top: 8px;
  bottom: 8px;
  left: 0;
  width: 3px;
  border-radius: 2px;
  background: var(--accent);
}
.prompt-node.selected {
  border-color: var(--accent);
  box-shadow:
    0 0 0 2px var(--ring),
    0 4px 12px rgba(28, 36, 48, 0.06);
}
.prompt-node.search-hit {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.node-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--faint);
  font-size: var(--font-size-caption);
  font-style: normal;
}
.node-meta span {
  display: flex;
  align-items: center;
  gap: 2px;
}
.node-meta .node-error {
  color: var(--danger);
}
.node-meta .node-retry {
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  margin: 0 -2px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: none;
  color: var(--danger);
  cursor: pointer;
}
.node-meta .node-retry:hover {
  background: color-mix(in srgb, var(--danger) 10%, var(--surface));
}
.turn-copy {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr) auto;
  gap: 5px 7px;
}
.turn-role {
  display: flex;
  justify-content: center;
  padding-top: 2px;
  color: var(--faint);
}
.turn-role.pi {
  color: var(--accent);
}
.turn-copy strong {
  display: -webkit-box;
  overflow: hidden;
  font-size: var(--font-size-ui);
  line-height: 1.45;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.turn-copy p {
  display: -webkit-box;
  grid-column: 2 / 4;
  min-height: 34px;
  margin: 0;
  overflow: hidden;
  color: var(--muted);
  font-size: var(--font-size-ui);
  line-height: 1.65;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}
.turn-copy p.node-running {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--accent-strong);
}
.node-footer {
  position: relative;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) minmax(0, auto) auto;
  align-items: center;
  gap: 2px;
  min-height: 30px;
  margin: 5px -8px -8px;
  padding: 3px 2px 0;
  border-top: 1px solid var(--border);
  color: var(--faint);
  cursor: pointer;
}
.node-footer-value {
  display: flex;
  align-items: center;
  min-width: 0;
  height: 21px;
  padding: 0 2px;
  color: var(--muted);
  font-size: var(--font-size-caption);
  font-weight: 600;
  text-transform: capitalize;
}
.node-footer-value > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.node-info-item {
  flex: none;
  gap: 4px;
  max-width: 132px;
  white-space: nowrap;
}
.node-info-item > svg {
  flex: none;
}
.node-info-last {
  justify-self: end;
}
.node-footer > .node-model-value {
  grid-column: -3;
  max-width: none;
}
.node-footer > .node-thinking-value {
  grid-column: -2;
  max-width: none;
}
.node-thinking-value {
  gap: 0;
}
.node-thinking-value > svg {
  margin-right: 3px;
}
.node-branch-value {
  min-width: calc(5ch + 24px);
  max-width: 100%;
  justify-self: start;
  text-transform: none;
}
.node-branch-value:has(.node-git-commit) {
  min-width: calc(10ch + 24px);
}
.node-git-commit {
  flex: none;
}
.node-context-usage {
  gap: 2px;
  justify-self: end;
}
.node-context-usage i {
  --usage: 0deg;
  position: relative;
  flex: 0 0 12px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: conic-gradient(var(--accent) var(--usage), var(--border) 0);
}
.node-context-usage i::after {
  content: "";
  position: absolute;
  inset: 3px;
  border-radius: 50%;
  background: var(--surface);
}
.node-context-usage b {
  font-weight: 650;
}
.node-context-usage em {
  overflow: hidden;
  font-style: normal;
  text-overflow: ellipsis;
}
.node-info-measure {
  position: absolute;
  top: 0;
  left: 0;
  display: flex;
  gap: 2px;
  width: max-content;
  visibility: hidden;
  pointer-events: none;
}
.node-info-measure .node-model-value {
  width: 6em;
}
.node-info-measure .node-branch-value {
  width: 0;
}
.node-info-heading {
  margin: 12px 0;
  font-size: var(--font-size-ui);
}
.node-info-details {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 8px 20px;
  margin: 12px 0;
  font-size: var(--font-size-caption);
}
.node-info-details dt {
  color: var(--muted);
}
.node-info-details dd {
  min-width: 0;
  margin: 0;
  text-align: right;
  overflow-wrap: anywhere;
}
.node-info-note {
  margin: 12px 0;
  color: var(--faint);
  font-size: var(--font-size-caption);
  line-height: 1.6;
}
.node-add {
  position: absolute;
  top: 50%;
  right: -16px;
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border: 2px solid var(--surface);
  border-radius: 50%;
  background: var(--accent);
  color: var(--accent-foreground);
  box-shadow: 0 5px 15px color-mix(in srgb, var(--accent) 24%, transparent);
  opacity: 0;
  transform: translateY(-50%) scale(0.86);
  transition:
    opacity 140ms ease,
    transform 140ms ease,
    background 140ms ease;
}
.prompt-node:hover .node-add,
.prompt-node.selected .node-add,
.prompt-node:focus-within .node-add {
  opacity: 1;
  transform: translateY(-50%) scale(1);
}
.node-add:hover {
  background: var(--accent-strong);
}
.node-add[aria-disabled="true"] {
  cursor: not-allowed;
  background: var(--border-strong);
  color: var(--faint);
  box-shadow: none;
}
.node-branch-controls {
  position: absolute;
  top: 50%;
  right: -18px;
  width: 34px;
  height: 88px;
  transform: translateY(-50%);
  pointer-events: none;
}
.node-branch-controls::before {
  content: "";
  position: absolute;
  inset: 29px 0;
  border: 1px solid var(--border);
  border-radius: 18px;
  background: var(--surface);
  box-shadow: 0 2px 8px rgba(28, 36, 48, 0.12);
  opacity: 0;
  transition:
    top 140ms ease,
    bottom 140ms ease,
    opacity 140ms ease;
  pointer-events: none;
}
.node-branch-controls.direction-up::before {
  top: 0;
  opacity: 1;
}
.node-branch-controls.direction-down::before {
  bottom: 0;
  opacity: 1;
}
.node-branch-controls.direction-right::before {
  right: -30px;
  opacity: 1;
}
.prompt-node:hover .node-branch-controls,
.prompt-node.selected .node-branch-controls,
.prompt-node:focus-within .node-branch-controls {
  pointer-events: auto;
}
.node-branch-controls .node-add {
  right: 2px;
}
.node-branch-arrow {
  position: absolute;
  left: 2px;
  display: grid;
  place-items: center;
  width: 30px;
  height: 27px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  opacity: 0;
  transition:
    opacity 120ms ease,
    background 120ms ease;
}
.node-branch-arrow[data-direction="up"] {
  top: 2px;
  border-radius: 15px 15px 5px 5px;
}
.node-branch-arrow[data-direction="down"] {
  bottom: 2px;
  border-radius: 5px 5px 15px 15px;
}
.node-branch-arrow[data-direction="right"] {
  left: 34px;
  top: 30px;
  border-radius: 5px 15px 15px 5px;
}
.node-branch-arrow.is-visible,
.node-branch-arrow:focus-visible {
  opacity: 1;
}
.node-branch-arrow:hover {
  color: var(--accent-strong);
  background: color-mix(in srgb, var(--accent) 8%, var(--surface));
}
.node-branch-arrow[aria-disabled="true"] {
  color: var(--faint);
  background: none;
  cursor: not-allowed;
}
.node-hover-card {
  position: fixed;
  z-index: 220;
  width: min(440px, calc(100vw - 24px));
  max-height: min(520px, calc(100vh - 24px));
  overflow: auto;
  padding: 4px 15px;
  border: 1px solid var(--border-strong);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: var(--shadow);
}
.node-hover-card > section {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr);
  gap: 9px;
  padding: 13px 0;
}
.node-hover-card > section + section {
  border-top: 1px solid var(--border);
}
.node-hover-card > section > svg {
  margin-top: 3px;
  color: var(--faint);
}
.node-hover-card :deep(.message-images) {
  grid-column: 2;
}
.node-hover-card > section:last-child > svg {
  color: var(--accent);
}
.node-hover-card :deep(.agent-markdown) {
  --markdown-body-size: var(--font-size-ui);
  --markdown-h1-size: 20px;
  --markdown-h2-size: 18px;
  --markdown-h3-size: 16px;
}
.prompt-node.filter-context {
  opacity: 0.5;
}
.node-label {
  display: flex;
  align-items: center;
  gap: 5px;
  width: fit-content;
  max-width: 100%;
  margin-top: 7px;
  padding: 2px 6px;
  border-radius: 5px;
  color: var(--accent-strong);
  background: var(--accent-soft);
  font-size: var(--font-size-caption);
}
.node-label svg {
  flex-shrink: 0;
}
.node-label span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
</style>
