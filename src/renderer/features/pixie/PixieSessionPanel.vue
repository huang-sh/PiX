<script setup lang="ts">
import { LoaderCircle, Plus } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { SessionSummary } from "../../../shared/types";
import Button from "../../components/ui/Button.vue";
import { relativeTimeUnit } from "../../lib/relative-time";
import { usePixieStore } from "../../stores/pixie";

const pixie = usePixieStore();
const { t } = useI18n();
const changing = ref(false);
const busy = computed(() => changing.value || pixie.running);
const current = computed(() => pixie.snapshot?.session);
const sessions = computed(() => {
  const snapshot = pixie.snapshot;
  // A new conversation may be active before its first message is saved.
  if (!snapshot || pixie.sessions.some(row => row.id === snapshot.session.id)) return pixie.sessions;
  const firstMessage = snapshot.projection.messages.some(message => message.role === "user")
    ? snapshot.session.firstMessage : "";
  return [{ ...snapshot.session, firstMessage }, ...pixie.sessions];
});

watch(() => pixie.snapshot, () => void pixie.loadSessions(), { immediate: true });

function isCurrent(row: SessionSummary) {
  return current.value ? row.id === current.value.id : Boolean(row.active);
}

function title(row: SessionSummary) {
  return row.name || row.firstMessage || t("pixie.untitledConversation");
}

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
</script>

<template>
  <aside id="pixie-session-panel" class="panel pixie-conversations">
    <div class="conversation-actions">
      <Button
        type="button" size="sm" variant="outline" class="new-conversation"
        data-action="pixie-new-session"
        :disabled="busy"
        @click="changeSession()"
      >
        <Plus :size="14" aria-hidden="true" />
        <span>{{ t("pixie.newSession") }}</span>
      </Button>
    </div>
    <nav class="conversation-history" data-pixie-sessions aria-labelledby="pixie-conversations-title">
      <h2 id="pixie-conversations-title">{{ t("pixie.history") }}</h2>
      <div class="conversation-list">
        <div v-if="pixie.sessionsError" class="session-status session-error" role="alert">
          <p>{{ pixie.sessionsError }}</p>
          <Button
            type="button" size="sm" variant="outline" data-action="pixie-history-retry"
            :disabled="pixie.sessionsLoading" @click="pixie.loadSessions()"
          >{{ t("pixie.retry") }}</Button>
        </div>
        <p v-else-if="!sessions.length" class="session-status" role="status">
          {{ t(pixie.sessionsLoading ? "pixie.historyLoading" : "pixie.historyEmpty") }}
        </p>
        <ul v-if="sessions.length" class="conversation-items">
          <li v-for="row in sessions" :key="row.id">
            <button
              type="button" class="pixie-session" :class="{ active: isCurrent(row) }"
              :title="title(row)" :aria-current="isCurrent(row) ? 'true' : undefined"
              :disabled="busy && !isCurrent(row)" @click="changeSession(row)"
            >
              <span class="conversation-title">{{ title(row) }}</span>
              <LoaderCircle
                v-if="isCurrent(row) && pixie.running" :size="13" class="conversation-running spin"
                role="img" :aria-label="t('pixie.conversationRunning')"
              />
              <time v-if="row.modified" :datetime="row.modified">{{ relative(row.modified) }}</time>
            </button>
          </li>
        </ul>
      </div>
    </nav>
  </aside>
</template>

<style scoped>
.pixie-conversations { border-inline-end: 1px solid var(--border); background: var(--navigator); }
.conversation-actions { flex: none; padding: 12px 7px 14px; }
.new-conversation {
  justify-content: flex-start;
  width: 100%;
  min-height: 36px;
  gap: 5px;
  padding-inline: 6px;
  border-radius: 8px;
  font-size: var(--font-size-small);
  text-align: left;
}
.new-conversation svg { flex: none; }
.new-conversation span { min-width: 0; line-height: 1.2; }
.conversation-history { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.conversation-history h2 { margin: 0 14px 6px; color: var(--muted); font-size: var(--font-size-caption); font-weight: 600; }
.conversation-list { flex: 1; min-height: 0; overflow-y: auto; padding: 0 7px 12px; }
.conversation-items { margin: 0; padding: 0; list-style: none; }
.pixie-session {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 34px;
  padding: 5px 8px;
  border-radius: 7px;
  text-align: left;
  font-size: var(--font-size-small);
  font-weight: 400;
}
.pixie-session.active, .pixie-session:enabled:hover { background: var(--muted-surface); }
.pixie-session:disabled { color: var(--muted); }
.pixie-session:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.conversation-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pixie-session time { flex: none; color: var(--muted); font-size: var(--font-size-caption); font-variant-numeric: tabular-nums; }
.conversation-running { flex: none; color: var(--running); }
@media (prefers-reduced-motion: reduce) { .conversation-running { animation: none; } }
.session-status { margin: 5px 7px 8px; color: var(--muted); font-size: var(--font-size-caption); }
.session-error p { margin-bottom: 6px; color: var(--danger); overflow-wrap: anywhere; }
</style>
