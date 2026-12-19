<script setup lang="ts">
import { ArrowUpIcon, SquareIcon } from "@lucide/vue";
import { InputGroupButton } from "@/components/ui/input-group";
defineProps<{ status: "ready" | "streaming" }>();
</script>
<template>
  <InputGroupButton
    type="button"
    size="icon-sm"
    :variant="status === 'streaming' ? 'secondary' : 'default'"
    class="size-[var(--composer-control-size,28px)] self-center rounded-full"
  >
    <SquareIcon data-icon="inline-start" v-if="status === 'streaming'" fill="currentColor" />
    <ArrowUpIcon data-icon="inline-start" v-else />
  </InputGroupButton>
</template>
