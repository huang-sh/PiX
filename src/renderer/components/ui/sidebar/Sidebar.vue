<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "@/lib/utils";
defineProps<{ class?: HTMLAttributes["class"] }>();
</script>
<template>
  <aside
    data-slot="sidebar"
    :class="cn('bg-sidebar text-sidebar-foreground flex flex-col min-h-0 min-w-0', $props.class)"
  >
    <slot />
  </aside>
</template>
