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
import CopyButton from "@/components/CopyButton.vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import type { AgentActivity } from "../../../shared/types";
const props = defineProps<{
  title: string;
  input?: string;
  state: AgentActivity["items"][number]["status"];
  output: string;
}>();
const { t } = useI18n();

// History keeps hidden text searchable. Once revealed, keep the layout intact through the close animation.
const hasOpened = ref(false);
const showResult = computed(
  () => hasOpened.value && props.state !== "running" && props.output !== "" && props.output !== t("common.noOutput"),
);
const display = computed(() => {
  const { output } = props;
  if (output.length > 32_768 || !/^\s*(?:\{|\[)/.test(output)) return output;
  try {
    JSON.parse(output);
  } catch {
    return output;
  }

  // Reflow only whitespace: a parse/stringify round trip can lose precision, duplicate keys and key order.
  let text = "";
  let indent = "";
  let previous = "";
  for (const [token] of output.matchAll(/"(?:[^"\\]|\\.)*"|[\w.+-]+|\S/g)) {
    const closing = token === "}" || token === "]";
    const afterOpen = previous === "{" || previous === "[";
    if (closing) indent = indent.slice(2);
    if (previous === ":") text += " ";
    // Keep empty containers on one line.
    else if (previous === "," || afterOpen !== closing) text += "\n" + indent;
    text += token;
    if (token === "{" || token === "[") indent += "  ";
    if (indent.length > 64 || text.length > 131_072) return output;
    previous = token;
  }
  return text;
});
</script>
<template>
  <TraceCollapsible class="process-item process-tool" @update:open.once="hasOpened = true">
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
      <CodeBlock
        size="sm"
        :variant="state === 'error' ? 'destructive' : 'default'"
        class="flex-row items-start has-[>[data-slot=code-block-content]:focus-visible]:ring-1"
      >
        <CodeBlockContent
          wrap
          class="flex-1 data-wrap:wrap-anywhere focus-visible:outline-none!"
          :class="{ 'max-h-112': state !== 'running' }"
          >{{ showResult ? display : output }}</CodeBlockContent
        >
        <CopyButton
          v-if="showResult"
          :text="output"
          class="mt-1 mr-1 text-muted-foreground focus-visible:ring-1 focus-visible:outline-none!"
        />
      </CodeBlock>
      <slot />
    </TraceCollapsibleContent>
  </TraceCollapsible>
</template>
