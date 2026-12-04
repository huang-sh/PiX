<script setup lang="ts">
import { RefreshCw } from "@lucide/vue";
import type { Component } from "vue";

// Nothing to show: a list that is still loading, came back empty, or was
// filtered down to nothing. The default slot holds a way forward, if there is one.
defineProps<{ title: string; description?: string; icon?: Component; loading?: boolean }>();
</script>

<template>
  <div class="ui-empty" :role="loading ? 'status' : undefined">
    <span v-if="loading || icon" class="ui-empty-icon">
      <RefreshCw v-if="loading" :size="22" class="spin" aria-hidden="true" />
      <component :is="icon" v-else :size="20" aria-hidden="true" />
    </span>
    <strong>{{ title }}</strong>
    <p v-if="description">{{ description }}</p>
    <slot />
  </div>
</template>

<style scoped>
@layer components {
  .ui-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    padding: 36px 24px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius-lg);
    background: var(--surface-subtle);
    color: var(--muted);
    text-align: center;
  }
  .ui-empty-icon {
    display: grid;
    flex: none;
    place-items: center;
    width: 40px;
    height: 40px;
    margin-bottom: 2px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--surface);
    color: var(--faint);
  }
  .ui-empty strong {
    color: var(--text);
    font-size: var(--font-size-ui);
    font-weight: 600;
  }
  .ui-empty p {
    max-width: 400px;
    margin: 0;
    font-size: var(--font-size-ui);
    line-height: 1.6;
  }
}
</style>
