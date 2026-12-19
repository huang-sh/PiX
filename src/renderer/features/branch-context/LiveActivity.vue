<script setup lang="ts">
import Reasoning from "@/components/ai-elements/Reasoning.vue";
import Tool from "@/components/ai-elements/Tool.vue";
import { Trace } from "@/components/ui/trace";
import { Message, MessageContent, MessageFooter } from "@/components/ui/message";
import { Alert } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { ChevronRight } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { AgentActivity } from "../../../shared/types";
import MarkdownRenderer from "../../components/MarkdownRenderer.vue";
import MessageImages from "../../components/MessageImages.vue";
import CopyButton from "../../components/CopyButton.vue";
import ToolDuration from "./ToolDuration.vue";
import type { WorkspaceFileSource } from "../../stores/workspace";

const props = defineProps<{
  activity: AgentActivity;
  viewKey: string;
  source?: WorkspaceFileSource;
  errorText: (message: { errorMessage?: string }) => string;
}>();
const emit = defineEmits<{ change: [] }>();
const { t } = useI18n();
const liveTextLimit = ref(32768);

const liveOutputClipped = computed(() =>
  props.activity.items.some(
    (item) => item.status === "running" && Math.max(item.text.length, item.thinking?.length ?? 0) > liveTextLimit.value,
  ),
);
const liveText = (text: string) => (text.length > liveTextLimit.value ? text.slice(-liveTextLimit.value) : text);
watch(
  () => props.viewKey,
  () => {
    liveTextLimit.value = 32768;
  },
);
</script>

<template>
  <Collapsible class="agent-process live" :default-open="activity.active" :key="viewKey" @update:open="emit('change')">
    <CollapsibleTrigger class="w-full text-left">
      <Spinner aria-hidden="true" class="size-[14px]" />
      {{ activity.pass > 1 ? t("branch.workingPass", { n: activity.pass }) : t("branch.working") }}
      <ChevronRight class="disclosure" :size="13" /> </CollapsibleTrigger
    ><CollapsibleContent>
      <Trace class="process-items">
        <Button
          variant="ghost"
          size="sm"
          v-if="liveOutputClipped"
          type="button"
          class="load-earlier-turns"
          @click="liveTextLimit *= 2"
        >
          {{ t("branch.liveOutputTail", { n: liveTextLimit }) }}
        </Button>
        <template v-for="item in activity.items" :key="`${item.id}:${item.status === 'running'}`">
          <Reasoning
            v-if="item.thinking"
            :is-streaming="item.status === 'running'"
            @update:open="emit('change')"
            :content="item.status === 'running' ? liveText(item.thinking) : item.thinking"
          />
          <Tool
            v-if="item.kind === 'tool'"
            :class="[item.status, { 'nested-tool': item.parentToolCallId }]"
            :data-parent-tool-call="item.parentToolCallId"
            :default-open="item.status === 'running'"
            @update:open="emit('change')"
            :title="item.title || t('branch.tool')"
            :input="item.input"
            :state="item.status"
            :output="
              (item.status === 'running' ? liveText(item.text) : item.text) ||
              (item.status === 'running' ? t('branch.running') : t('common.noOutput'))
            "
          >
            <template #duration
              ><ToolDuration
                :running="activity.active && item.status === 'running'"
                :started-at="item.timestamp"
                :duration-ms="item.durationMs"
            /></template>
            <MessageImages :images="item.images" />
          </Tool>
          <Message as="article" v-else-if="item.text" class="process-item assistant"
            ><MessageContent class="gap-1">
              <MarkdownRenderer
                :content="item.status === 'running' ? liveText(item.text) : item.text"
                :custom-id="`${viewKey}:${item.id}`"
                :streaming="item.status === 'running'"
                :source="source"
                require-source />
              <MessageFooter class="gap-1 px-0"><CopyButton :text="item.text" /></MessageFooter></MessageContent
          ></Message>
          <Alert v-if="item.kind === 'assistant' && item.status === 'error'" variant="destructive">
            {{ errorText(item) }}</Alert
          >
        </template>
        <div v-if="!activity.items.length" class="process-item waiting flex items-center gap-1.5" role="status">
          <Spinner />
          {{ t("branch.waiting") }}
        </div>
      </Trace>
    </CollapsibleContent></Collapsible
  >
</template>
