<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "@/lib/utils";

const props = defineProps<{
  class?: HTMLAttributes["class"];
}>();
</script>

<template>
  <div
    data-slot="card"
    :class="
      cn('group/card min-w-0 overflow-hidden rounded-xl border border-border bg-card text-card-foreground', props.class)
    "
  >
    <slot />
  </div>
</template>
