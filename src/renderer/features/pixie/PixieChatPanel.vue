<script setup lang="ts">
import { Brain, History, LoaderCircle, MessageSquarePlus, PanelLeftClose, Sparkles, Terminal } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { withoutToolLabels } from "../../../shared/session";
import { relativeTimeUnit } from "../../lib/relative-time";
import type { BranchMessage, PromptImage, RuntimeModel, SessionSummary } from "../../../shared/types";
import CopyButton from "../../components/CopyButton.vue";
import MarkdownRenderer from "../../components/MarkdownRenderer.vue";
import MessageImages from "../../components/MessageImages.vue";
import PromptComposer from "../../components/PromptComposer.vue";
import { useRunCommand } from "../commands/runCommand";
import BranchHistory, { type HistoryTurn as Turn } from "../branch-context/BranchHistory.vue";
import { registerPixiePanel } from "../../stores/pixie";
import { usePixieStore } from "../../stores/pixie";

const pixie = usePixieStore();
const runCommand = useRunCommand();
const { t } = useI18n();
const card = ref<HTMLElement>();
const scroll = ref<HTMLElement>();
const composer = ref<InstanceType<typeof PromptComposer>>();
const following = ref(true);
const expandedProcesses = ref(new Set<string>());
const visibleTurnCount = ref(40);
const expandedLiveTools = ref(new Set<string>());
let previousFocus: HTMLElement | null = null;
let scrollFrame: number | undefined;
let lastScrollTop = 0;

// Keep the transcript above the composer, including while a turn is running.
const messages = computed(() => pixie.snapshot?.projection.messages ?? []);
const expanded = computed(() =>
  Boolean(messages.value.length || pixie.pending || pixie.activity));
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
  visibleTurnCount.value += 40;
  await nextTick();
  if (root) root.scrollTop = top + root.scrollHeight - height;
}

function toggleProcess(id: string, event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) expandedProcesses.value.add(id);
  else expandedProcesses.value.delete(id);
  scrollLatest();
}

const liveText = (text: string) => text.length > 32768 ? text.slice(-32768) : text;
function toggleLiveTool(id: string, event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) expandedLiveTools.value.add(id);
  else expandedLiveTools.value.delete(id);
  scrollLatest();
}

// --- Scrolling ---------------------------------------------------------------
function updateFollow() {
  const root = scroll.value;
  if (!root || scrollFrame !== undefined || root.scrollTop === lastScrollTop) return;
  lastScrollTop = root.scrollTop;
  following.value = root.scrollHeight - root.scrollTop - root.clientHeight < 48;
}
function scrollLatest() {
  if (scrollFrame !== undefined) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = undefined;
    const root = scroll.value;
    if (!root || !following.value) return;
    root.scrollTop = root.scrollHeight;
    // A delayed programmatic scroll event must not unpin newly grown output.
    lastScrollTop = root.scrollTop;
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

// --- Session history -----------------------------------------------------------
const historyOpen = ref(false);
function toggleHistory() {
  historyOpen.value = !historyOpen.value;
  if (historyOpen.value) void pixie.loadSessions();
}
async function pickSession(session: SessionSummary) {
  historyOpen.value = false;
  if (!session.active) await pixie.switchSession(session.path);
}
function relative(value: string) {
  const { unit, n } = relativeTimeUnit(Date.now() - new Date(value).getTime());
  return t(`time.${unit}`, { n });
}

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
  composer.value?.focus();
}
function collapse() {
  pixie.hide();
}
// Escape collapses the card, but only from inside it, and only after inner
// menus had their chance — the model dropdowns portal to body, so the check
// cannot stay inside the card — and IME composition never collapses anything.
function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
  if (document.querySelector('[data-state="open"]')) return;
  event.preventDefault();
  if (historyOpen.value) { historyOpen.value = false; return; }
  collapse();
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
  registerPixiePanel(undefined);
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
});
// Hiding returns focus to whatever the workbench held when the card opened.
watch(() => pixie.visible, visible => {
  if (!visible && previousFocus?.isConnected) previousFocus.focus();
  previousFocus = null;
});
// A card opened while the session was still preparing shows a disabled input,
// so the show-time focus landed nowhere; put the cursor in it once usable.
watch(() => pixie.snapshot?.session.path, () => {
  if (pixie.visible && !card.value?.contains(document.activeElement)) void focusComposer();
}, { flush: "post" });
// Every applied snapshot — a settled turn, a new conversation, a switch from
// another surface — refreshes an open picker: saved files appear as they are
// written and the live row moves with the conversation.
watch(() => pixie.snapshot, () => {
  if (historyOpen.value) void pixie.loadSessions();
});
</script>

<template>
  <Transition name="pixie-card">
    <section
      v-show="pixie.visible"
      ref="card"
      class="pixie-card"
      :class="{ expanded }"
      id="pixie-chat-panel"
      role="complementary"
      :aria-label="t('pixie.title')"
      data-pixie-card
      @keydown="onKeydown"
    >
      <header class="pixie-header">
        <span class="pixie-title"><Sparkles :size="14" /> {{ t("pixie.title") }}</span>
        <button
          type="button"
          class="pixie-action"
          :class="{ on: historyOpen }"
          data-action="pixie-history"
          :title="t('pixie.history')"
          :aria-label="t('pixie.history')"
          :aria-expanded="historyOpen"
          @click="toggleHistory"
        ><History :size="15" /></button>
        <button
          type="button"
          class="pixie-action"
          data-action="pixie-new-session"
          :disabled="pixie.running"
          :title="t('pixie.newSession')"
          :aria-label="t('pixie.newSession')"
          @click="pixie.newSession()"
        ><MessageSquarePlus :size="15" /></button>
        <button
          type="button"
          class="pixie-action"
          data-action="pixie-collapse"
          :title="t('pixie.collapse')"
          :aria-label="t('pixie.collapse')"
          @click="collapse"
        ><PanelLeftClose :size="15" /></button>
      </header>

      <div v-if="historyOpen" class="pixie-sessions" data-pixie-sessions>
        <p v-if="pixie.sessionsError" class="pixie-session-empty pixie-session-error">
          <span>{{ pixie.sessionsError }}</span>
          <button type="button" data-action="pixie-history-retry" @click="pixie.loadSessions()">{{ t("pixie.retry") }}</button>
        </p>
        <p v-else-if="!pixie.sessions.length" class="pixie-session-empty">{{ t("pixie.historyEmpty") }}</p>
        <template v-else>
          <button
            v-for="session in pixie.sessions"
            :key="session.path"
            type="button"
            class="pixie-session"
            :class="{ active: session.active }"
            :disabled="pixie.running"
            @click="pickSession(session)"
          >
            <span class="pixie-session-title">{{ session.active ? "● " : "" }}{{ session.name ?? session.firstMessage }}</span>
            <small>{{ relative(session.modified) }}</small>
          </button>
        </template>
        </div>

        <div v-if="expanded" ref="scroll" class="pixie-messages" @scroll="updateFollow">
          <button v-if="messages.length >= visibleTurnCount * 2" type="button" class="load-earlier-turns" @click="showEarlierTurns">
            {{ t("branch.loadEarlier") }}
          </button>
          <BranchHistory
            view-key="pixie"
            :turns="turns"
            :process-messages="processMessages"
            :expanded-processes="expandedProcesses"
            :duration="duration"
            :error-text="errorText"
            @toggle="toggleProcess"
          />
          <article v-if="pixie.pending" class="branch-message user">
            <p>{{ pixie.pending.text }}</p>
            <MessageImages :images="pixie.pending.images" />
            <CopyButton :text="pixie.pending.text" />
          </article>
          <div v-if="pixie.running && !activity" class="process-item waiting" role="status">
            <LoaderCircle :size="14" class="spin" /> {{ t("branch.working") }}
          </div>
          <details v-if="activity" class="agent-process live" :open="activity.active" @toggle="scrollLatest()">
            <summary>
              <LoaderCircle :size="14" class="spin" />
              {{ activity.pass > 1 ? t("branch.workingPass", { n: activity.pass }) : t("branch.working") }}
            </summary>
            <div class="process-items">
              <template v-for="item in activity.items" :key="item.id">
                <details v-if="item.thinking" class="process-item process-thinking" :open="item.status === 'running'" @toggle="scrollLatest()">
                  <summary><Brain :size="13" /><strong>{{ t("branch.thinking") }}</strong></summary>
                  <p>{{ item.status === "running" ? liveText(item.thinking) : item.thinking }}</p>
                </details>
                <details
                  v-if="item.kind === 'tool'"
                  class="process-item process-tool"
                  :class="item.status"
                  :open="item.status === 'running'"
                  @toggle="toggleLiveTool(item.id, $event)"
                >
                  <summary>
                    <LoaderCircle v-if="item.status === 'running'" :size="13" class="spin" />
                    <Terminal v-else :size="13" />
                    <strong>{{ item.title }}</strong>
                    <code v-if="item.input" :title="item.input">{{ item.input }}</code>
                  </summary>
                  <pre v-if="item.status === 'running' || expandedLiveTools.has(item.id)">{{ (item.status === "running" ? liveText(item.text) : item.text) || (item.status === "running" ? t("branch.working") : t("common.noOutput")) }}</pre>
                </details>
                <div v-else-if="item.text" class="process-item assistant">
                  <MarkdownRenderer
                    :content="item.status === 'running' ? liveText(item.text) : item.text"
                    custom-id="pixie-live"
                    :streaming="item.status === 'running'"
                  />
                  <CopyButton :text="item.text" />
                </div>
                <div v-if="item.kind === 'assistant' && item.status === 'error'" class="process-item error">
                  {{ errorText(item) }}
                </div>
              </template>
              <div v-if="!activity.items.length" class="process-item waiting">
                {{ t("branch.waiting") }}
              </div>
            </div>
          </details>
        </div>
        <p v-else class="pixie-hint">{{ t("pixie.hint") }}</p>

        <p v-if="pixie.error" class="pixie-error" role="alert">
          <span>{{ pixie.error }}</span>
          <button type="button" data-action="pixie-retry" @click="pixie.ensure()">{{ t("pixie.retry") }}</button>
          <button v-if="!pixie.models.length" type="button" data-action="pixie-configure" @click="runCommand?.('settings')">
            {{ t("pixie.configureModels") }}
          </button>
        </p>

        <PromptComposer
          ref="composer"
          class="pixie-composer"
          :draft-state="pixie.draft"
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
      </section>
    </Transition>
</template>

<style scoped>
.pixie-card {
  position: relative;
  display: flex;
  flex: 0 0 380px;
  flex-direction: column;
  min-width: 0;
  max-width: 40vw;
  height: 100%;
  border-right: 1px solid var(--border);
  background: var(--surface);
  overflow: hidden;
}
.pixie-header {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 4px 6px 4px 12px;
  border-bottom: 1px solid var(--border);
  user-select: none;
}
.pixie-title { flex: 1; display: flex; align-items: center; gap: 7px; font-size: var(--font-size-ui); font-weight: 600; }
.pixie-action {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.pixie-action:hover:not(:disabled) { background: var(--surface-subtle); color: var(--text); }
.pixie-action:disabled { opacity: 0.45; cursor: default; }
.pixie-action.on { color: var(--text); background: var(--surface-subtle); }
.pixie-sessions {
  flex-shrink: 0;
  max-height: 220px;
  overflow-y: auto;
  margin: 6px 6px 0;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.pixie-session {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-bottom: 1px solid var(--border);
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}
.pixie-session:last-child { border-bottom: 0; }
.pixie-session:hover:not(:disabled) { background: var(--surface-subtle); }
.pixie-session:disabled { opacity: 0.55; cursor: default; }
.pixie-session-title {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-ui);
}
.pixie-session.active .pixie-session-title { font-weight: 600; color: var(--accent); }
.pixie-session small { flex-shrink: 0; color: var(--muted); font-size: var(--font-size-caption); }
.pixie-session-empty { margin: 0; padding: 10px 12px; color: var(--muted); font-size: var(--font-size-caption); }
.pixie-session-error { display: flex; align-items: center; gap: 8px; color: var(--danger); }
.pixie-session-error span { flex: 1; overflow-wrap: anywhere; }
.pixie-session-error button {
  flex-shrink: 0;
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font-size: var(--font-size-caption);
  cursor: pointer;
}
.pixie-hint { margin: 0; padding: 10px 12px 0; color: var(--muted); font-size: var(--font-size-caption); }
.pixie-messages {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  margin: 0 6px;
  padding: 0 6px;
}
.pixie-messages :deep(.branch-history) { display: block; }
.pixie-error {
  display: flex;
  align-items: flex-start;
  min-height: 0;
  max-height: 120px;
  overflow-y: auto;
  gap: 8px;
  margin: 0 6px;
  padding: 6px;
  color: var(--danger);
  font-size: var(--font-size-ui);
}
.pixie-error span { flex: 1; overflow-wrap: anywhere; }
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
.pixie-composer { flex-shrink: 0; max-height: calc(100% - 44px); overflow-y: auto; border-top: 1px solid var(--border); margin: 0 6px; padding: 0 6px 10px; }
.pixie-hint { flex: 1; }
.pixie-card:not(.expanded) .pixie-composer :deep(textarea) { min-height: 72px; }

.pixie-card-enter-active, .pixie-card-leave-active { transition: opacity 0.14s ease; }
.pixie-card-enter-from, .pixie-card-leave-to { opacity: 0; }
</style>
