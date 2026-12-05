<script setup lang="ts">
import { computed } from "vue";
import { userEntryOf, withoutToolLabels } from "../../../shared/session";
import { Brain, ChevronRight, LoaderCircle, Terminal } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import type { BranchMessage } from "../../../shared/types";
import MarkdownRenderer from "../../components/MarkdownRenderer.vue";
import MessageImages from "../../components/MessageImages.vue";
import CopyButton from "../../components/CopyButton.vue";
import ContextStatus from "./ContextStatus.vue";
import ToolDuration from "./ToolDuration.vue";
import FileChanges from "./FileChanges.vue";
import CompactionBubble from "./CompactionBubble.vue";
import type { CompactionRecord } from "../../../shared/run-timing";
import type { FileChange } from "../../../shared/file-changes";

export interface HistoryTurn {
  id: string;
  user?: BranchMessage;
  process: BranchMessage[];
  /** The turn's last assistant message: its text is the answer, its isError the failure. */
  terminal?: BranchMessage;
  running?: boolean;
  fileChanges?: FileChange[];
  compactions?: CompactionRecord[];
  trailingCompactions?: CompactionRecord[];
}

const props = defineProps<{
  viewKey: string;
  sessionPath?: string;
  turns: HistoryTurn[];
  processMessages: Map<string, BranchMessage[]>;
  expandedProcesses: Set<string>;
  duration: (turn: HistoryTurn) => string;
  errorText: (message: { errorMessage?: string }) => string;
}>();
const history = computed(() =>
  props.turns.map((turn) => {
    let steps = turn.terminal?.thinking ? 1 : 0;
    for (const message of turn.process) {
      if (message.thinking) steps++;
      if (message.role === "tool" || message.images?.length || (message.text && withoutToolLabels(message.text)))
        steps++;
    }
    return { turn, steps };
  }),
);
const emit = defineEmits<{ toggle: [id: string, event: Event, viewKey: string] }>();
const { t } = useI18n();
</script>

<template>
  <div class="branch-history" style="display: contents">
    <section v-for="{ turn, steps } in history" :key="turn.id" class="chat-turn">
      <article v-if="turn.user" class="branch-message user">
        <p v-if="turn.user.text || !turn.user.images?.length">{{ turn.user.text || t("common.empty") }}</p>
        <MessageImages :images="turn.user.images" />
        <div class="message-actions">
          <ContextStatus :status="turn.user.contextStatus" />
          <CopyButton :text="turn.user.text" />
        </div>
      </article>
      <CompactionBubble
        v-for="(compaction, index) in turn.compactions"
        :key="`pre:${index}`"
        :compaction="compaction"
      />

      <details
        v-if="steps"
        class="agent-process"
        :open="expandedProcesses.has(turn.id)"
        @toggle="emit('toggle', turn.id, $event, viewKey)"
      >
        <summary>
          <template v-if="turn.running"><LoaderCircle :size="14" class="spin" /> {{ t("branch.running") }}</template>
          <template v-else>{{ t("branch.worked", { duration: duration(turn), n: steps }, steps) }}</template>
          <ChevronRight class="disclosure" :size="13" />
        </summary>
        <div v-if="expandedProcesses.has(turn.id)" class="process-items">
          <template v-for="message in processMessages.get(turn.id)" :key="message.entryId">
            <details v-if="message.thinking" class="process-item process-thinking">
              <summary>
                <Brain :size="13" /><strong
                  >{{ t("branch.thinking") }}<ContextStatus :status="message.contextStatus"
                /></strong>
              </summary>
              <p>{{ message.thinking }}</p>
            </details>
            <details
              v-if="message.role === 'tool'"
              class="process-item process-tool"
              :class="{ error: message.isError }"
            >
              <summary>
                <Terminal :size="13" />
                <strong
                  >{{ message.toolName || t("branch.tool") }}<ContextStatus :status="message.contextStatus"
                /></strong>
                <code v-if="message.toolInput" :title="message.toolInput">{{ message.toolInput }}</code>
                <ToolDuration :duration-ms="message.durationMs" />
              </summary>
              <pre>{{ message.text || t("common.noOutput") }}</pre>
              <MessageImages :images="message.images" />
              <div v-if="message.nestedCalls?.length" class="nested-tools">
                <small>{{ t("branch.nestedCalls") }}</small>
                <p v-if="!message.nestedCallsComplete">{{ t("branch.nestedCallsIncomplete") }}</p>
                <details v-for="call in message.nestedCalls" :key="call.id" :class="{ error: call.status !== 'ok' }">
                  <summary>
                    <strong>{{ call.name }}</strong> ·
                    {{
                      t(
                        `branch.nestedStatus.${call.status === "ok" ? "ok" : call.status === "error" ? "error" : "unfinished"}`,
                      )
                    }}
                    <ToolDuration :duration-ms="call.durationMs" />
                  </summary>
                  <pre v-if="call.input">{{ call.input }}</pre>
                  <pre v-if="call.error">{{ call.error }}</pre>
                </details>
              </div>
            </details>
            <div v-else-if="message.text || message.images?.length" class="process-item assistant">
              <MarkdownRenderer
                :content="message.text"
                :custom-id="message.entryId"
                :source="sessionPath ? { session: sessionPath, entryId: message.entryId } : undefined"
              />
              <MessageImages :images="message.images" />
              <div class="message-actions">
                <ContextStatus :status="message.contextStatus" />
                <CopyButton :text="message.text" />
              </div>
            </div>
          </template>
          <details v-if="turn.terminal?.thinking" class="process-item process-thinking">
            <summary>
              <Brain :size="13" /><strong
                >{{ t("branch.thinking") }}<ContextStatus :status="turn.terminal.contextStatus"
              /></strong>
            </summary>
            <p>{{ turn.terminal.thinking }}</p>
          </details>
        </div>
      </details>

      <article v-if="turn.terminal?.isError" class="branch-message assistant error-response">
        <p class="error-message">{{ errorText(turn.terminal) }}</p>
        <div class="message-actions">
          <ContextStatus :status="turn.terminal.contextStatus" />
          <CopyButton :text="errorText(turn.terminal)" />
        </div>
      </article>

      <article
        v-if="turn.terminal && (turn.terminal.text || turn.terminal.images?.length)"
        class="branch-message assistant"
        :class="turn.running || turn.terminal.isError ? 'progress-response' : 'final-response'"
      >
        <MarkdownRenderer
          :content="turn.terminal.text"
          :custom-id="turn.terminal.entryId"
          :source="sessionPath ? { session: sessionPath, entryId: turn.terminal.entryId } : undefined"
        />
        <MessageImages :images="turn.terminal.images" />
        <div class="message-actions">
          <ContextStatus :status="turn.terminal.contextStatus" />
          <CopyButton :text="turn.terminal.text" />
        </div>
      </article>
      <slot name="after-turn" :turn="turn" />
      <FileChanges
        v-if="!turn.running && turn.fileChanges?.length && sessionPath"
        :changes="turn.fileChanges"
        :session-path="sessionPath"
        :entry-id="turn.user?.entryId ?? userEntryOf(turn.id)"
      />
      <CompactionBubble
        v-for="(compaction, index) in turn.trailingCompactions"
        :key="`post:${index}`"
        :compaction="compaction"
      />
    </section>
  </div>
</template>

<style scoped>
.nested-tools {
  margin: 8px 0 0 16px;
  padding-left: 10px;
  border-left: 1px solid var(--border);
}
.nested-tools small {
  color: var(--muted);
}

.branch-message.user > .copy-button {
  display: flex;
  margin-left: auto;
}
.message-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}
.branch-message.user > .message-actions {
  justify-content: flex-end;
}
.chat-turn {
  margin-bottom: 4px;
}
.chat-turn:has(> .file-changes) + .chat-turn {
  margin-top: 24px;
}
</style>
