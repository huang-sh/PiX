<script setup lang="ts" generic="T extends string">
import { computed } from "vue";

const props = defineProps<{ modelValue?: T }>();
const emit = defineEmits<{ "update:modelValue": [value: T] }>();
const selected = computed({ get: () => props.modelValue, set: (value: T) => emit("update:modelValue", value) });
</script>

<template>
  <select v-model="selected" class="ui-select">
    <slot />
  </select>
</template>
