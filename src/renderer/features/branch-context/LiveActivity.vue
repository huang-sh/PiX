<script setup lang="ts">
import { Brain, ChevronRight, LoaderCircle, Terminal } from "@lucide/vue";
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
const expandedLiveTools = ref(new Set<string>());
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
    expandedLiveTools.value.clear();
  },
);
function toggleLiveTool(id: string, event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) expandedLiveTools.value.add(id);
  else expandedLiveTools.value.delete(id);
  emit("change");
}
</script>

<template>
  <details class="agent-process live" :open="activity.active" @toggle="emit('change')">
    <summary>
      <LoaderCircle :size="14" class="spin" />
      {{ activity.pass > 1 ? t("branch.workingPass", { n: activity.pass }) : t("branch.working") }}
      <ChevronRight class="disclosure" :size="13" />
    </summary>
    <div class="process-items">
      <button v-if="liveOutputClipped" type="button" class="load-earlier-turns" @click="liveTextLimit *= 2">
        {{ t("branch.liveOutputTail", { n: liveTextLimit }) }}
      </button>
      <template v-for="item in activity.items" :key="item.id">
        <details
          v-if="item.thinking"
          class="process-item process-thinking"
          :open="item.status === 'running'"
          @toggle="emit('change')"
        >
          <summary>
            <Brain :size="13" /><strong>{{ t("branch.thinking") }}</strong>
          </summary>
          <p>{{ item.status === "running" ? liveText(item.thinking) : item.thinking }}</p>
        </details>
        <details
          v-if="item.kind === 'tool'"
          class="process-item process-tool"
          :class="[item.status, { 'nested-tool': item.parentToolCallId }]"
          :data-parent-tool-call="item.parentToolCallId"
          :open="item.status === 'running'"
          @toggle="toggleLiveTool(item.id, $event)"
        >
          <summary>
            <LoaderCircle v-if="item.status === 'running'" :size="13" class="spin" />
            <Terminal v-else :size="13" />
            <strong>{{ item.title }}</strong>
            <code v-if="item.input" :title="item.input">{{ item.input }}</code>
            <ToolDuration
              :running="activity.active && item.status === 'running'"
              :started-at="item.timestamp"
              :duration-ms="item.durationMs"
            />
          </summary>
          <pre v-if="item.status === 'running' || expandedLiveTools.has(item.id)">{{
            (item.status === "running" ? liveText(item.text) : item.text) ||
            (item.status === "running" ? t("branch.running") : t("common.noOutput"))
          }}</pre>
          <MessageImages v-if="item.status === 'running' || expandedLiveTools.has(item.id)" :images="item.images" />
        </details>
        <div v-else-if="item.text" class="process-item assistant">
          <MarkdownRenderer
            :content="item.status === 'running' ? liveText(item.text) : item.text"
            :custom-id="`${viewKey}:${item.id}`"
            :streaming="item.status === 'running'"
            :source="source"
            require-source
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
</template>
