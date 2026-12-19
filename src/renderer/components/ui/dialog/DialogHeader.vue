<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "@/lib/utils";

const props = defineProps<{
  class?: HTMLAttributes["class"];
}>();
</script>

<template>
  <div
    data-slot="dialog-header"
    :class="cn('flex flex-none flex-col gap-0.5 border-b border-border px-[18px] py-[14px] pr-[52px]', props.class)"
  >
    <slot />
  </div>
</template>
