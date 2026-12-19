<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "@/lib/utils";

const props = defineProps<{
  variant?: "default" | "plain";
  class?: HTMLAttributes["class"];
}>();
</script>

<template>
  <div
    data-slot="empty"
    :class="
      cn(
        props.variant === 'plain'
          ? 'p-3'
          : 'rounded-lg border border-dashed border-[var(--border-strong)] bg-[var(--surface-subtle)] p-6',
        'gap-4 text-muted-foreground flex w-full min-w-0 flex-col items-center justify-center text-center text-balance',
        props.class,
      )
    "
  >
    <slot />
  </div>
</template>
