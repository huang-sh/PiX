<script setup lang="ts" generic="T extends string">
import { RadioGroupItem, RadioGroupRoot } from "reka-ui";

defineProps<{ options: readonly { value: T; label: string; count?: number }[]; disabled?: boolean }>();
const selected = defineModel<T>({ required: true });
</script>

<template>
  <RadioGroupRoot v-model="selected" class="ui-segments" orientation="horizontal" :disabled="disabled">
    <RadioGroupItem v-for="option in options" :key="option.value" :value="option.value" :data-segment="option.value">
      {{ option.label }}<small v-if="option.count !== undefined">{{ option.count }}</small>
    </RadioGroupItem>
  </RadioGroupRoot>
</template>

<style scoped>
.ui-segments { display: inline-flex; justify-self: end; max-width: 100%; flex-wrap: wrap; gap: 2px; padding: 3px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--muted-surface); }
.ui-segments button { display: inline-flex; align-items: center; gap: 6px; min-height: 28px; padding: 0 10px; border-radius: var(--radius-sm); color: var(--muted); font-size: var(--font-size-caption); font-weight: 500; }
.ui-segments button[data-state="checked"] { background: var(--surface); color: var(--text); font-weight: 600; }
.ui-segments small { color: var(--muted); font-size: var(--font-size-caption); font-variant-numeric: tabular-nums; }
.ui-segments button:focus-visible { outline: 2px solid var(--accent); }
</style>
