<script setup lang="ts">
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import PixelPanel from "@/components/PixelPanel.vue";
import { Alert } from "@/components/ui/alert";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import ActionHint from "@/components/ActionHint.vue";
import PanelResizeHandle from "@/components/PanelResizeHandle.vue";
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  CircleAlert,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Star,
  TriangleAlert,
} from "@lucide/vue";
import {
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { SessionSummary } from "../../../shared/types";
import { Button } from "@/components/ui/button";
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
const newSessionBusy = computed(() => changing.value || pixie.running);
const current = computed(() => pixie.snapshot?.session);
const { width: panelWidth, collapsed, collapse, expand } = props.resize;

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
    .filter((row) => !row.archived || row.id === snapshot?.session.id)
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

/** The second line names the project a conversation from elsewhere was recorded for. */
function meta(row: SessionSummary) {
  return row.foreign ? (row.project?.name ?? t("pixie.noProject")) : "";
}

function metaTitle(row: SessionSummary) {
  const tasks = row.tasks;
  if (!tasks) return "";
  return [
    tasks.running ? t("pixie.tasksRunning", { n: tasks.running }, tasks.running) : "",
    tasks.attention ? t("pixie.tasksAttention", { n: tasks.attention }, tasks.attention) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function relative(value: string) {
  const { unit, n } = relativeTimeUnit(Date.now() - new Date(value).getTime());
  return t(`time.${unit}`, { n });
}

async function changeSession(row?: SessionSummary) {
  if (changing.value || (row ? isCurrent(row) : pixie.running)) return;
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
  <PixelPanel id="pixie-session-panel" :resize="resize"
    ><aside
      id="pixie-session-panel"
      class="panel pixie-conversations"
      :class="{ 'is-collapsed': collapsed }"
      :style="{ width: `${panelWidth}px` }"
      :data-collapsed="collapsed"
    >
      <PanelResizeHandle
        class="session-resize"
        :resize="resize"
        :label="t('pixie.resizeSessions')"
        :aria-description="t('pixie.resizeSessionsHint')"
        data-pixie-session-resize
      />
      <ActionHint v-if="collapsed" :label="t('pixie.expandSessions')"
        ><Button
          type="button"
          variant="outline"
          size="icon"
          class="conversation-expand shadow-md"
          data-action="pixie-expand-sessions"
          @click="expand"
        >
          <PanelLeftOpen data-icon="inline-start" aria-hidden="true" /> </Button
      ></ActionHint>
      <div v-show="!collapsed" class="conversation-content" :inert="collapsed">
        <div class="conversation-actions">
          <Button
            type="button"
            variant="outline"
            class="new-conversation"
            data-action="pixie-new-session"
            :disabled="newSessionBusy"
            @click="changeSession()"
          >
            <Plus data-icon="inline-start" aria-hidden="true" />
            <span class="truncate">{{ t("pixie.newSession") }}</span>
          </Button>
          <ActionHint :label="t('pixie.collapseSessions')"
            ><Button
              type="button"
              variant="ghost"
              size="icon"
              class="conversation-collapse"
              data-action="pixie-collapse-sessions"
              @click="collapse"
            >
              <PanelLeftClose data-icon="inline-start" aria-hidden="true" /> </Button
          ></ActionHint>
        </div>
        <nav class="conversation-history" data-pixie-sessions aria-labelledby="pixie-conversations-title">
          <h2 id="pixie-conversations-title">{{ t("pixie.history") }}</h2>
          <div class="conversation-list">
            <Alert v-if="pixie.sessionsError" class="justify-items-start gap-2" variant="destructive">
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
            </Alert>
            <Empty v-else-if="!groups[0]!.rows.length" variant="plain" role="status"
              ><EmptyDescription>{{
                t(pixie.sessionsLoading ? "pixie.historyLoading" : "pixie.historyEmpty")
              }}</EmptyDescription></Empty
            >
            <Collapsible
              v-for="group in groups"
              :key="group.key"
              :default-open="group.key === 'own'"
              :class="{ 'other-projects': group.key === 'others' }"
            >
              <CollapsibleTrigger v-if="group.key === 'others'" as-child>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  class="other-projects-toggle justify-start focus-ring-inside"
                  data-action="pixie-other-projects"
                >
                  <ChevronRight data-icon="inline-start" class="other-projects-chevron" aria-hidden="true" />
                  {{ t("pixie.otherProjects", { n: group.rows.length }) }}
                </Button> </CollapsibleTrigger
              ><CollapsibleContent as="ul" class="conversation-items">
                <li v-for="row in group.rows" :key="row.id">
                  <NavigatorMenu context>
                    <ContextMenuTrigger as-child
                      ><ActionHint :description="tooltip(row)">
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          class="pixie-session h-auto justify-start focus-ring-inside"
                          :class="{ active: isCurrent(row), foreign: row.foreign }"
                          :aria-current="isCurrent(row) ? 'true' : undefined"
                          :data-conversation="row.id"
                          :data-running="row.running || (isCurrent(row) && pixie.running) || undefined"
                          :disabled="changing && !isCurrent(row)"
                          @click="changeSession(row)"
                        >
                          <span class="conversation-copy">
                            <span class="conversation-title">
                              <Star
                                v-if="row.pinned"
                                data-icon="inline-start"
                                class="conversation-pin"
                                aria-hidden="true"
                              />
                              <span class="conversation-title-text">{{ title(row) }}</span>
                              <TriangleAlert
                                v-if="row.foreign"
                                data-icon="inline-end"
                                class="conversation-foreign"
                                aria-hidden="true"
                              />
                            </span>
                            <span class="conversation-meta" :aria-description="metaTitle(row)">
                              <Spinner
                                v-if="row.tasks?.running"
                                class="conversation-task-running"
                                data-icon="inline-start"
                                aria-hidden="true"
                              />
                              <CircleAlert
                                v-else-if="row.tasks?.attention"
                                data-icon="inline-start"
                                class="conversation-attention"
                                aria-hidden="true"
                              />
                              <span v-if="meta(row)" class="conversation-meta-text">{{ meta(row) }}</span>
                              <time v-if="row.modified" :datetime="row.modified">{{ relative(row.modified) }}</time>
                            </span>
                          </span>
                          <Spinner
                            data-icon="inline-end"
                            v-if="row.running || (isCurrent(row) && pixie.running)"
                            class="conversation-running"
                            role="img"
                            :aria-label="t('pixie.conversationRunning')"
                          />
                        </Button> </ActionHint
                    ></ContextMenuTrigger>
                    <ContextMenuContent data-pixie-menu class="min-w-44">
                      <ContextMenuGroup>
                        <ContextMenuItem
                          data-action="pixie-session-rename"
                          :disabled="!row.path"
                          @select="emit('renameConversation', row.path, row.name ?? '')"
                          inset
                          >{{ t("common.rename") }}</ContextMenuItem
                        >
                        <ContextMenuItem
                          data-action="pixie-session-pin"
                          :disabled="!row.path"
                          @select="perform(() => pixie.pinSession(row.path, !row.pinned))"
                        >
                          <Star />
                          {{ t(row.pinned ? "pixie.unpinConversation" : "pixie.pinConversation") }}
                        </ContextMenuItem>
                        <ContextMenuItem
                          data-action="pixie-session-archive"
                          :disabled="!row.path"
                          @select="perform(() => pixie.archiveSession(row.path, !row.archived))"
                        >
                          <Archive v-if="!row.archived" /><ArchiveRestore v-else />
                          {{ t(row.archived ? "pixie.unarchiveConversation" : "pixie.archiveConversation") }}
                        </ContextMenuItem>
                        <ContextMenuItem
                          data-action="pixie-session-reveal"
                          :disabled="!row.path"
                          @select="reveal(row)"
                          inset
                          >{{ t("nav.revealSession") }}</ContextMenuItem
                        >
                        <ContextMenuItem
                          data-action="pixie-session-copy-path"
                          :disabled="!row.path"
                          @select="copy(row.path)"
                          inset
                          >{{ t("nav.copyPath") }}</ContextMenuItem
                        >
                        <ContextMenuItem
                          data-action="pixie-session-delete"
                          variant="destructive"
                          :disabled="!row.path"
                          @select="emit('removeConversation', row)"
                          inset
                          >{{ t("common.delete") }}</ContextMenuItem
                        >
                      </ContextMenuGroup>
                    </ContextMenuContent>
                  </NavigatorMenu>
                </li>
              </CollapsibleContent></Collapsible
            >
          </div>
        </nav>
      </div>
    </aside></PixelPanel
  >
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
}
.session-resize {
  right: 0;
  z-index: 10;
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
  border-radius: var(--corner-sm);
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
  border-radius: var(--corner-sm);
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
</style>
