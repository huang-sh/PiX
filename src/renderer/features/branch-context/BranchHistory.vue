<script setup lang="ts">
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import UserMessage from "@/components/ai-elements/UserMessage.vue";
import { MessageScrollerItem } from "@/components/ui/message-scroller";
import Reasoning from "@/components/ai-elements/Reasoning.vue";
import Tool from "@/components/ai-elements/Tool.vue";

import { Message, MessageContent, MessageFooter } from "@/components/ui/message";
import { Alert } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { computed } from "vue";
import { userEntryOf, withoutToolLabels } from "../../../shared/session";
import { ChevronRight } from "@lucide/vue";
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
const emit = defineEmits<{ toggle: [id: string, open: boolean, viewKey: string] }>();
const { t } = useI18n();
</script>

<template>
  <div class="branch-history" style="display: contents">
    <MessageScrollerItem
      v-for="{ turn, steps } in history"
      :key="turn.id"
      :message-id="turn.id"
      class="chat-turn [content-visibility:visible]"
    >
      <UserMessage v-if="turn.user" :text="turn.user.text" :images="turn.user.images"
        ><ContextStatus :status="turn.user.contextStatus"
      /></UserMessage>
      <CompactionBubble
        v-for="(compaction, index) in turn.compactions"
        :key="`pre:${index}`"
        :compaction="compaction"
      />

      <Collapsible
        v-if="steps"
        class="agent-process"
        :open="expandedProcesses.has(turn.id)"
        @update:open="emit('toggle', turn.id, $event, viewKey)"
      >
        <CollapsibleTrigger class="w-full text-left">
          <template v-if="turn.running"
            ><Spinner aria-hidden="true" class="size-[14px]" /> {{ t("branch.running") }}</template
          >
          <template v-else>{{ t("branch.worked", { duration: duration(turn), n: steps }, steps) }}</template>
          <ChevronRight class="disclosure" :size="13" /> </CollapsibleTrigger
        ><CollapsibleContent
          ><Trace class="process-items">
            <template v-for="message in processMessages.get(turn.id)" :key="message.entryId">
              <Reasoning v-if="message.thinking" :content="message.thinking"
                ><ContextStatus :status="message.contextStatus"
              /></Reasoning>
              <Tool
                v-if="message.role === 'tool'"
                :unmount-on-hide="false"
                :class="{ error: message.isError }"
                :title="message.toolName || t('branch.tool')"
                :input="message.toolInput"
                :state="message.isError ? 'error' : 'complete'"
                :output="message.text || t('common.noOutput')"
              >
                <template #status><ContextStatus :status="message.contextStatus" /></template>
                <template #duration><ToolDuration :duration-ms="message.durationMs" /></template>
                <MessageImages :images="message.images" />
                <div v-if="message.nestedCalls?.length" class="nested-tools">
                  <small>{{ t("branch.nestedCalls") }}</small>
                  <p v-if="!message.nestedCallsComplete">{{ t("branch.nestedCallsIncomplete") }}</p>
                  <Trace>
                    <TraceCollapsible
                      v-for="call in message.nestedCalls"
                      :key="call.id"
                      :class="{ error: call.status !== 'ok' }"
                    >
                      <TraceCollapsibleTrigger class="w-full">
                        <TraceLine
                          :status="call.status === 'ok' ? undefined : call.status === 'error' ? 'error' : 'pending'"
                        >
                          <TraceTitle>{{ call.name }}</TraceTitle>
                          <span>{{
                            t(
                              `branch.nestedStatus.${call.status === "ok" ? "ok" : call.status === "error" ? "error" : "unfinished"}`,
                            )
                          }}</span>
                          <ToolDuration :duration-ms="call.durationMs" />
                        </TraceLine>
                      </TraceCollapsibleTrigger>
                      <TraceCollapsibleContent class="grid gap-1">
                        <CodeBlock v-if="call.input" size="sm"
                          ><CodeBlockContent wrap>{{ call.input }}</CodeBlockContent></CodeBlock
                        >
                        <CodeBlock v-if="call.error" variant="destructive" size="sm"
                          ><CodeBlockContent wrap>{{ call.error }}</CodeBlockContent></CodeBlock
                        >
                      </TraceCollapsibleContent>
                    </TraceCollapsible>
                  </Trace>
                </div>
              </Tool>
              <Message as="article" v-else-if="message.text || message.images?.length" class="process-item assistant"
                ><MessageContent class="gap-1"
                  ><MarkdownRenderer
                    :content="message.text"
                    :custom-id="message.entryId"
                    :source="sessionPath ? { session: sessionPath, entryId: message.entryId } : undefined" />
                  <MessageImages :images="message.images" /><MessageFooter class="gap-1 px-0">
                    <ContextStatus :status="message.contextStatus" />
                    <CopyButton :text="message.text" /> </MessageFooter
                ></MessageContent>
              </Message>
            </template>
            <Reasoning v-if="turn.terminal?.thinking" :content="turn.terminal.thinking"
              ><ContextStatus :status="turn.terminal.contextStatus" /></Reasoning></Trace></CollapsibleContent
      ></Collapsible>

      <Message as="article" v-if="turn.terminal?.isError" class="branch-message assistant error-response">
        <MessageContent class="gap-1"
          ><Alert variant="destructive" class="whitespace-pre-wrap">{{ errorText(turn.terminal) }}</Alert
          ><MessageFooter class="gap-1 px-0">
            <ContextStatus :status="turn.terminal.contextStatus" />
            <CopyButton :text="errorText(turn.terminal)" /> </MessageFooter
        ></MessageContent>
      </Message>

      <Message
        as="article"
        v-if="turn.terminal && (turn.terminal.text || turn.terminal.images?.length)"
        class="branch-message assistant"
        :class="turn.running || turn.terminal.isError ? 'progress-response' : 'final-response'"
      >
        <MessageContent class="gap-1"
          ><MarkdownRenderer
            :content="turn.terminal.text"
            :custom-id="turn.terminal.entryId"
            :source="sessionPath ? { session: sessionPath, entryId: turn.terminal.entryId } : undefined" />
          <MessageImages :images="turn.terminal.images" /><MessageFooter class="gap-1 px-0">
            <ContextStatus :status="turn.terminal.contextStatus" />
            <CopyButton :text="turn.terminal.text" /> </MessageFooter
        ></MessageContent>
      </Message>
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
    </MessageScrollerItem>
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

.chat-turn {
  margin-bottom: 4px;
}
.chat-turn:has(> .file-changes) + .chat-turn {
  margin-top: 24px;
}
</style>
