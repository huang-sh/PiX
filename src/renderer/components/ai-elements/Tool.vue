<script setup lang="ts">
import { WrenchIcon, CircleAlert } from "@lucide/vue";
import {
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
  TraceLine,
  TraceTitle,
  TraceIcon,
} from "@/components/ui/trace";
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "vue-i18n";
import type { AgentActivity } from "../../../shared/types";
defineProps<{ title: string; input?: string; state: AgentActivity["items"][number]["status"]; output: string }>();
const { t } = useI18n();
</script>
<template>
  <TraceCollapsible class="process-item process-tool">
    <TraceCollapsibleTrigger class="min-h-9 w-full">
      <TraceLine class="flex-1" :status="state === 'complete' ? undefined : state">
        <TraceIcon>
          <Spinner v-if="state === 'running'" />
          <CircleAlert v-else-if="state === 'error'" />
          <WrenchIcon v-else />
        </TraceIcon>
        <TraceTitle class="max-w-[55%] font-medium">{{ title }}</TraceTitle>
        <span class="sr-only">{{
          state === "running"
            ? t("branch.running")
            : state === "error"
              ? t("branch.nestedStatus.error")
              : t("branch.nestedStatus.ok")
        }}</span>
        <slot name="status" />
        <code class="min-w-0 flex-1 truncate text-xs" :aria-description="input || undefined">{{ input }}</code>
        <slot name="duration" />
      </TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent class="mt-0">
      <CodeBlock size="sm" :variant="state === 'error' ? 'destructive' : 'default'">
        <CodeBlockContent wrap>{{ output }}</CodeBlockContent>
      </CodeBlock>
      <slot />
    </TraceCollapsibleContent>
  </TraceCollapsible>
</template>
