<script setup lang="ts">
import type { ProgressRootProps } from "reka-ui";
import type { HTMLAttributes } from "vue";
import { reactiveOmit } from "@vueuse/core";
import { cn } from "@/lib/utils";
import { ProgressIndicator, ProgressRoot } from "reka-ui";

const props = withDefaults(defineProps<ProgressRootProps & { class?: HTMLAttributes["class"] }>(), {
  modelValue: 0,
});

const delegatedProps = reactiveOmit(props, "class");
</script>

<template>
  <ProgressRoot
    data-slot="progress"
    v-bind="delegatedProps"
    :class="cn('bg-muted h-1 rounded-full relative flex w-full items-center overflow-x-hidden', props.class)"
  >
    <ProgressIndicator
      data-slot="progress-indicator"
      class="bg-primary size-full flex-1 transition-transform"
      :style="
        modelValue == null ? undefined : { transform: 'translateX(' + ((modelValue / (max || 100)) * 100 - 100) + '%)' }
      "
    />
  </ProgressRoot>
</template>

<style scoped>
[data-slot="progress-indicator"][data-state="indeterminate"] {
  flex: 0 0 38%;
  animation: progress-sweep 1.5s ease-in-out infinite;
}
@keyframes progress-sweep {
  from {
    transform: translateX(-100%);
  }
  to {
    transform: translateX(265%);
  }
}
@media (prefers-reduced-motion: reduce) {
  [data-slot="progress-indicator"][data-state="indeterminate"] {
    animation: none;
    margin-inline: auto;
  }
}
</style>
