<script setup lang="ts">
import { BrainIcon } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import {
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
  TraceLine,
  TraceIcon,
  TraceTitle,
} from "@/components/ui/trace";
defineProps<{ content: string; isStreaming?: boolean }>();
const { t } = useI18n();
</script>
<template>
  <TraceCollapsible :default-open="isStreaming" class="process-item process-thinking">
    <TraceCollapsibleTrigger class="min-h-9">
      <TraceLine :status="isStreaming ? 'running' : undefined">
        <TraceIcon><BrainIcon /></TraceIcon>
        <TraceTitle>{{ t("branch.thinking") }}</TraceTitle><slot />
      </TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent class="whitespace-pre-wrap wrap-anywhere">{{ content }}</TraceCollapsibleContent>
  </TraceCollapsible>
</template>
