<script setup lang="ts">
import { DialogContent, DialogOverlay, DialogRoot, DialogTitle } from "reka-ui";
import { nextTick, onBeforeUnmount } from "vue";

defineProps<{ title: string; busy?: boolean; wide?: boolean }>();
const emit = defineEmits<{ cancel: [] }>();
const opener = document.activeElement;
onBeforeUnmount(() => {
  void nextTick(() => {
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
  });
});
</script>

<template>
  <DialogRoot :open="true" @update:open="!$event && !busy && emit('cancel')">
    <DialogOverlay class="dialog-overlay" />
    <DialogContent class="settings-dialog" :class="{ 'is-wide': wide }" :aria-describedby="undefined"
      @interact-outside.prevent @escape-key-down="busy && $event.preventDefault()">
      <header><DialogTitle>{{ title }}</DialogTitle></header>
      <slot />
    </DialogContent>
  </DialogRoot>
</template>

<style scoped>
.settings-dialog { container: settings-content / inline-size; position: fixed; z-index: 151; top: 50%; left: 50%; transform: translate(-50%, -50%); width: min(520px, calc(100vw - 32px)); max-height: 90vh; overflow: auto; scrollbar-gutter: stable both-edges; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow); }
.settings-dialog.is-wide { width: min(680px, calc(100vw - 32px)); }
.settings-dialog > header { padding: 14px 18px; border-bottom: 1px solid var(--border); }
.settings-dialog h2 { margin: 0; font-size: var(--font-size-ui); font-weight: 600; }
</style>
