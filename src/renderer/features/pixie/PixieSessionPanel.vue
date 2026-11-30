<script setup lang="ts">
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  CircleAlert,
  LoaderCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Star,
  TriangleAlert,
} from "@lucide/vue";
import { ContextMenuContent, ContextMenuItem, ContextMenuPortal, ContextMenuTrigger } from "reka-ui";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { SessionSummary } from "../../../shared/types";
import Button from "../../components/ui/Button.vue";
import NavigatorMenu from "../navigator/NavigatorMenu.vue";
import { relativeTimeUnit } from "../../lib/relative-time";
import { copyText, desktop } from "../../api";
import { conversationTitle, usePixieStore } from "../../stores/pixie";
import { useNoticeStore } from "../../stores/notice";
import type { PanelResize } from "../../composables/usePanelResize";

const props = defineProps<{ resize: PanelResize }>();
const emit = defineEmits<{
  renameConversation: [path: string, current: string];
  removeConversation: [row: SessionSummary];
}>();
const pixie = usePixieStore();
const notice = useNoticeStore();
const { t } = useI18n();
const changing = ref(false);
const busy = computed(() => changing.value || pixie.running);
const current = computed(() => pixie.snapshot?.session);
const {
  width: panelWidth,
  maxWidth,
  collapsed,
  start: startResize,
  move: moveResize,
  finish: finishResize,
  keyboard: resizeWithKeyboard,
  reset: resetWidth,
  collapse,
  expand,
} = props.resize;

const sessions = computed(() => {
  const snapshot = pixie.snapshot;
  // A new conversation may be active before its first message is saved.
  const saved =
    snapshot && !pixie.sessions.some((row) => row.id === snapshot.session.id)
      ? [
          {
            ...snapshot.session,
            firstMessage: snapshot.projection.messages.some((message) => message.role === "user")
              ? snapshot.session.firstMessage
              : "",
          },
          ...pixie.sessions,
        ]
      : pixie.sessions;
  // The open conversation stays listed while it is open, archived or not;
  // pinned ones top the list and the rest follow their last change, as in the canvas navigator.
  return saved
    .filter((row) => pixie.showArchived || !row.archived || row.id === snapshot?.session.id)
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.modified.localeCompare(a.modified));
});

/** Conversations of the project in view first; the ones recorded for other projects wait behind a disclosure. */
const groups = computed(() => {
  const others = sessions.value.filter((row) => row.foreign && row.id !== current.value?.id);
  return [
    { key: "own", rows: sessions.value.filter((row) => !others.includes(row)) },
    ...(others.length ? [{ key: "others", rows: others }] : []),
  ];
});
const showOthers = ref(false);

watch(
  () => pixie.snapshot,
  () => void pixie.loadSessions(),
  { immediate: true },
);

function isCurrent(row: SessionSummary) {
  return current.value ? row.id === current.value.id : Boolean(row.active);
}

const untitled = computed(() => t("pixie.untitledConversation"));
const title = (row: SessionSummary) => conversationTitle(row, untitled.value);

function tooltip(row: SessionSummary) {
  return row.foreign ? `${title(row)}\n${t("pixie.foreignConversation")}` : title(row);
}

/** The second line: the project a conversation from elsewhere was recorded for, and what it delegated. */
function meta(row: SessionSummary) {
  return [row.foreign ? (row.project?.name ?? t("pixie.noProject")) : "", row.tasks ? taskCount(row.tasks.total) : ""]
    .filter(Boolean)
    .join(" · ");
}

function metaTitle(row: SessionSummary) {
  const tasks = row.tasks;
  if (!tasks) return "";
  return [
    taskCount(tasks.total),
    tasks.running ? t("pixie.tasksRunning", { n: tasks.running }, tasks.running) : "",
    tasks.attention ? t("pixie.tasksAttention", { n: tasks.attention }, tasks.attention) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

const taskCount = (n: number) => t("pixie.taskCount", { n }, n);

function relative(value: string) {
  const { unit, n } = relativeTimeUnit(Date.now() - new Date(value).getTime());
  return t(`time.${unit}`, { n });
}

async function changeSession(row?: SessionSummary) {
  if (busy.value || (row && isCurrent(row))) return;
  changing.value = true;
  try {
    if (row) await pixie.switchSession(row.path);
    else await pixie.newSession();
  } finally {
    changing.value = false;
  }
}

// A menu action reports its failure as a notice; the list stays as it was.
async function perform(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  }
}

function reveal(row: SessionSummary) {
  return desktop
    .invoke("pixie.reveal", { path: row.path })
    .catch(() => notice.showNotice(t("nav.revealFailed"), "error"));
}

function copy(value: string) {
  return copyText(value).then(
    () => notice.showNotice(t("common.copied")),
    () => notice.showNotice(t("common.copyFailed"), "error"),
  );
}
</script>

<template>
  <aside
    id="pixie-session-panel"
    class="panel pixie-conversations"
    :class="{ 'is-collapsed': collapsed }"
    :style="{ width: `${panelWidth}px` }"
    :data-collapsed="collapsed"
  >
    <div
      class="session-resize resize-handle"
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      :aria-label="t('pixie.resizeSessions')"
      :aria-valuenow="panelWidth"
      :aria-valuemin="0"
      :aria-valuemax="maxWidth"
      :title="t('pixie.resizeSessionsHint')"
      data-pixie-session-resize
      @pointerdown.prevent="startResize"
      @pointermove="moveResize"
      @pointerup="finishResize"
      @pointercancel="finishResize"
      @lostpointercapture="finishResize"
      @keydown="resizeWithKeyboard"
      @dblclick="resetWidth"
    />
    <Button
      v-if="collapsed"
      type="button"
      variant="outline"
      size="icon"
      class="conversation-expand"
      data-action="pixie-expand-sessions"
      :aria-label="t('pixie.expandSessions')"
      :title="t('pixie.expandSessions')"
      @click="expand"
    >
      <PanelLeftOpen :size="15" aria-hidden="true" />
    </Button>
    <div v-show="!collapsed" class="conversation-content" :inert="collapsed">
      <div class="conversation-actions">
        <Button
          type="button"
          variant="outline"
          class="new-conversation"
          data-action="pixie-new-session"
          :disabled="busy"
          @click="changeSession()"
        >
          <Plus :size="14" aria-hidden="true" />
          <span>{{ t("pixie.newSession") }}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          class="conversation-collapse"
          data-action="pixie-collapse-sessions"
          :aria-label="t('pixie.collapseSessions')"
          :title="t('pixie.collapseSessions')"
          @click="collapse"
        >
          <PanelLeftClose :size="15" aria-hidden="true" />
        </Button>
      </div>
      <nav class="conversation-history" data-pixie-sessions aria-labelledby="pixie-conversations-title">
        <h2 id="pixie-conversations-title">{{ t("pixie.history") }}</h2>
        <div class="conversation-list">
          <div v-if="pixie.sessionsError" class="session-status session-error" role="alert">
            <p>{{ pixie.sessionsError }}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-action="pixie-history-retry"
              :disabled="pixie.sessionsLoading"
              @click="pixie.loadSessions()"
              >{{ t("pixie.retry") }}</Button
            >
          </div>
          <p v-else-if="!groups[0]!.rows.length" class="session-status" role="status">
            {{ t(pixie.sessionsLoading ? "pixie.historyLoading" : "pixie.historyEmpty") }}
          </p>
          <ul v-if="sessions.length" class="conversation-items">
            <template v-for="group in groups" :key="group.key">
              <li v-if="group.key === 'others'" class="other-projects">
                <button
                  type="button"
                  class="other-projects-toggle focus-ring-inside"
                  data-action="pixie-other-projects"
                  :aria-expanded="showOthers"
                  @click="showOthers = !showOthers"
                >
                  <ChevronRight :size="13" class="other-projects-chevron" aria-hidden="true" />
                  {{ t("pixie.otherProjects", { n: group.rows.length }) }}
                </button>
              </li>
              <template v-if="group.key !== 'others' || showOthers">
                <li v-for="row in group.rows" :key="row.id">
                  <NavigatorMenu context>
                    <ContextMenuTrigger as-child>
                      <button
                        type="button"
                        class="pixie-session focus-ring-inside"
                        :class="{ active: isCurrent(row), foreign: row.foreign }"
                        :title="tooltip(row)"
                        :aria-current="isCurrent(row) ? 'true' : undefined"
                        :data-conversation="row.id"
                        :disabled="busy && !isCurrent(row)"
                        @click="changeSession(row)"
                      >
                        <span class="conversation-copy">
                          <span class="conversation-title">
                            <Star v-if="row.pinned" :size="11" class="conversation-pin" aria-hidden="true" />
                            <span class="conversation-title-text">{{ title(row) }}</span>
                            <TriangleAlert
                              v-if="row.foreign"
                              :size="12"
                              class="conversation-foreign"
                              aria-hidden="true"
                            />
                            <small v-if="row.archived" class="archived-tag">{{ t("pixie.archivedConversation") }}</small>
                          </span>
                          <span class="conversation-meta" :title="metaTitle(row)">
                            <LoaderCircle
                              v-if="row.tasks?.running"
                              :size="11"
                              class="conversation-task-running spin"
                              aria-hidden="true"
                            />
                            <CircleAlert
                              v-else-if="row.tasks?.attention"
                              :size="11"
                              class="conversation-attention"
                              aria-hidden="true"
                            />
                            <span v-if="meta(row)" class="conversation-meta-text">{{ meta(row) }}</span>
                            <time v-if="row.modified" :datetime="row.modified">{{ relative(row.modified) }}</time>
                          </span>
                        </span>
                        <LoaderCircle
                          v-if="isCurrent(row) && pixie.running"
                          :size="13"
                          class="conversation-running spin"
                          role="img"
                          :aria-label="t('pixie.conversationRunning')"
                        />
                      </button>
                    </ContextMenuTrigger>
                    <ContextMenuPortal>
                      <ContextMenuContent data-pixie-menu class="menu-content" :side-offset="5">
                        <ContextMenuItem
                          data-action="pixie-session-rename"
                          class="menu-item"
                          :disabled="!row.path"
                          @select="emit('renameConversation', row.path, row.name ?? '')"
                          >{{ t("common.rename") }}</ContextMenuItem
                        >
                        <ContextMenuItem
                          data-action="pixie-session-pin"
                          class="menu-item"
                          :disabled="!row.path"
                          @select="perform(() => pixie.pinSession(row.path, !row.pinned))"
                        >
                          <Star :size="14" />
                          {{ t(row.pinned ? "pixie.unpinConversation" : "pixie.pinConversation") }}
                        </ContextMenuItem>
                        <ContextMenuItem
                          data-action="pixie-session-archive"
                          class="menu-item"
                          :disabled="!row.path"
                          @select="perform(() => pixie.archiveSession(row.path, !row.archived))"
                        >
                          <Archive v-if="!row.archived" :size="14" /><ArchiveRestore v-else :size="14" />
                          {{ t(row.archived ? "pixie.unarchiveConversation" : "pixie.archiveConversation") }}
                        </ContextMenuItem>
                        <ContextMenuItem
                          data-action="pixie-session-reveal"
                          class="menu-item"
                          :disabled="!row.path"
                          @select="reveal(row)"
                          >{{ t("nav.revealSession") }}</ContextMenuItem
                        >
                        <ContextMenuItem
                          data-action="pixie-session-copy-path"
                          class="menu-item"
                          :disabled="!row.path"
                          @select="copy(row.path)"
                          >{{ t("nav.copyPath") }}</ContextMenuItem
                        >
                        <ContextMenuItem
                          data-action="pixie-session-delete"
                          class="menu-item danger"
                          :disabled="!row.path"
                          @select="emit('removeConversation', row)"
                          >{{ t("common.delete") }}</ContextMenuItem
                        >
                      </ContextMenuContent>
                    </ContextMenuPortal>
                  </NavigatorMenu>
                </li>
              </template>
            </template>
          </ul>
        </div>
      </nav>
      <footer class="conversation-footer">
        <Button
          type="button"
          variant="ghost"
          class="archived-toggle"
          :class="{ 'is-active': pixie.showArchived }"
          :aria-pressed="pixie.showArchived"
          data-action="pixie-show-archived"
          @click="pixie.showArchived = !pixie.showArchived"
        >
          <Archive :size="15" aria-hidden="true" />
          {{ t(pixie.showArchived ? "pixie.hideArchived" : "pixie.showArchived") }}
        </Button>
      </footer>
    </div>
  </aside>
</template>

<style scoped>
.pixie-conversations {
  position: relative;
  flex: 0 0 auto;
  overflow: visible;
  background: var(--navigator);
}
.pixie-conversations.is-collapsed {
  background: transparent;
}
.conversation-content {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
}
.conversation-expand {
  position: absolute;
  z-index: 30;
  top: 8px;
  left: 8px;
  background: var(--surface);
  box-shadow: 0 2px 10px #0002;
}
.session-resize {
  position: absolute;
  inset: 0 0 0 auto;
  width: 1px;
  z-index: 10;
  cursor: col-resize;
  touch-action: none;
}
/* At zero width the right edge otherwise sits just outside the clipped shell.
   Keep the handle's full 9px hit target inside the chat without taking layout
   space; the expand button remains above it at the top of the column. */
.pixie-conversations.is-collapsed .session-resize {
  transform: translateX(6px);
}
.conversation-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 12px 7px 14px;
}
.new-conversation {
  justify-content: flex-start;
  flex: 1;
  min-width: 0;
  gap: 5px;
  padding-inline: 6px;
  text-align: left;
}
.new-conversation svg {
  flex: none;
}
.new-conversation span {
  min-width: 0;
  line-height: 1.2;
}
.conversation-history {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}
.conversation-history h2 {
  margin: 0 14px 6px;
  color: var(--muted);
  font-size: var(--font-size-caption);
  font-weight: 600;
}
.conversation-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 7px 12px;
}
.conversation-items {
  margin: 0;
  padding: 0;
  list-style: none;
}
.pixie-session {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 42px;
  padding: 5px 8px;
  border-radius: 7px;
  text-align: left;
  font-size: var(--font-size-small);
  font-weight: 400;
}
.pixie-session.active,
.pixie-session:enabled:hover {
  background: var(--muted-surface);
}
.pixie-session:disabled {
  color: var(--muted);
}
.conversation-copy {
  display: grid;
  flex: 1;
  gap: 1px;
  min-width: 0;
}
.conversation-title {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  line-height: 1.3;
}
.conversation-title-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.conversation-pin,
.conversation-foreign {
  flex: none;
}
.conversation-pin {
  color: var(--accent);
}
.conversation-foreign {
  color: var(--muted);
}
.archived-tag {
  flex: none;
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 0 4px;
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.pixie-session.foreign .conversation-title-text {
  color: var(--muted);
}
.conversation-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  color: var(--muted);
  font-size: var(--font-size-caption);
  font-variant-numeric: tabular-nums;
}
.conversation-meta-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.conversation-meta time {
  flex: none;
  margin-left: auto;
}
.conversation-task-running {
  flex: none;
  color: var(--running);
}
.conversation-attention {
  flex: none;
  color: var(--danger);
}
.conversation-running {
  flex: none;
  color: var(--running);
}
@media (prefers-reduced-motion: reduce) {
  .conversation-running,
  .conversation-task-running {
    animation: none;
  }
}
.other-projects {
  margin-top: 2px;
}
.other-projects-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  min-height: 30px;
  padding: 3px 8px;
  border-radius: 7px;
  color: var(--muted);
  font-size: var(--font-size-caption);
  font-weight: 600;
  text-align: left;
}
.other-projects-toggle:enabled:hover {
  background: var(--muted-surface);
}
.other-projects-chevron {
  flex: none;
  transition: transform 120ms ease;
}
.other-projects-toggle[aria-expanded="true"] .other-projects-chevron {
  transform: rotate(90deg);
}
.session-status {
  margin: 5px 7px 8px;
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.session-error p {
  margin-bottom: 6px;
  color: var(--danger);
  overflow-wrap: anywhere;
}
.conversation-footer {
  flex: none;
  padding: 6px 7px 8px;
  border-top: 1px solid var(--border);
}
.archived-toggle {
  justify-content: flex-start;
  width: 100%;
}
/* The accent marks the pressed state and yields to the hover colour. */
.archived-toggle.is-active:not(:hover) {
  color: var(--accent);
}
</style>
