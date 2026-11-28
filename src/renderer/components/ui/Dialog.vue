<script setup lang="ts">
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from "reka-ui";
import { X } from "@lucide/vue";
import { computed, useAttrs } from "vue";
import { useI18n } from "vue-i18n";
import Button from "./Button.vue";

// Mounting the component opens the dialog and unmounting closes it. Extra
// attributes and listeners (data-*, `as`, open-auto-focus) reach the content
// element, so a caller can make the dialog itself a <form>.
defineOptions({ inheritAttrs: false });
const props = withDefaults(
  defineProps<{
    title: string;
    /** The line under the title, and the dialog's accessible description. */
    description?: string;
    size?: "sm" | "md" | "lg";
    /** Work is in flight: Esc, an outside press and the close button no longer dismiss. */
    busy?: boolean;
    /** An outside press dismisses. Forms leave it off so a stray click cannot drop a draft. */
    closeOnOutside?: boolean;
    closable?: boolean;
  }>(),
  { size: "md" },
);
const emit = defineEmits<{ cancel: [] }>();
const { t } = useI18n();
const attrs = useAttrs();
// reka always points aria-describedby at an id that nothing renders without
// a Description, and warns about it; take the attribute away instead.
const contentAttrs = computed(() =>
  props.description || "aria-describedby" in attrs ? attrs : { ...attrs, "aria-describedby": undefined },
);
</script>

<template>
  <DialogRoot :open="true" @update:open="!$event && !busy && emit('cancel')">
    <DialogPortal>
      <DialogOverlay class="dialog-overlay" />
      <DialogContent
        v-bind="contentAttrs"
        class="ui-dialog"
        :class="`is-${size}`"
        @interact-outside="!closeOnOutside && $event.preventDefault()"
        @escape-key-down="busy && $event.preventDefault()"
      >
        <header class="ui-dialog-head">
          <div class="ui-dialog-heading">
            <DialogTitle class="ui-dialog-title">{{ title }}</DialogTitle>
            <DialogDescription v-if="description" class="ui-dialog-description">{{ description }}</DialogDescription>
          </div>
          <!-- Inside an `as="form"` dialog a button without a type would submit. -->
          <Button
            v-if="closable"
            type="button"
            variant="ghost"
            size="icon"
            class="ui-dialog-close"
            :aria-label="t('common.close')"
            :disabled="busy"
            @click="emit('cancel')"
            ><X :size="16"
          /></Button>
        </header>
        <div class="ui-dialog-body"><slot /></div>
        <footer v-if="$slots.footer" class="ui-dialog-foot"><slot name="footer" /></footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<style scoped>
/* The head and the actions stay put; only the body scrolls. Layered like
   Button, so a host's unlayered rule can still adjust its own dialog. */
@layer components {
  .ui-dialog {
    --dialog-width: 560px;
    position: fixed;
    z-index: 151;
    top: 50%;
    left: 50%;
    display: flex;
    flex-direction: column;
    width: min(var(--dialog-width), calc(100vw - 32px));
    max-height: calc(100vh - 48px);
    transform: translate(-50%, -50%);
    /* Rows inside a form stack by the dialog's width, not the window's. */
    container: settings-content / inline-size;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
    box-shadow: var(--shadow);
    color: var(--text);
  }
  .ui-dialog.is-sm {
    --dialog-width: 420px;
  }
  .ui-dialog.is-lg {
    --dialog-width: 680px;
  }
  .ui-dialog-head {
    display: flex;
    flex: none;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 14px 14px 18px;
    border-bottom: 1px solid var(--border);
  }
  .ui-dialog-heading {
    min-width: 0;
  }
  .ui-dialog-title {
    margin: 0;
    font-size: var(--font-size-body);
    font-weight: 600;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  .ui-dialog-description {
    margin-top: 2px;
    color: var(--muted);
    font-size: var(--font-size-small);
    line-height: 1.5;
  }
  /* The close button shares the title's row without pushing it down. */
  .ui-dialog-close {
    margin: -4px -4px 0 0;
  }
  .ui-dialog-body {
    display: grid;
    flex: 1;
    align-content: start;
    gap: 12px;
    min-height: 0;
    overflow-y: auto;
    padding: 18px;
  }
  .ui-dialog-foot {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding: 0 18px 18px;
  }
  .ui-dialog-body :deep(input:not([type="checkbox"], [type="radio"])),
  .ui-dialog-body :deep(select) {
    width: 100%;
    height: var(--control-height);
    padding: 0 11px;
    border-radius: var(--radius-md);
  }
  .ui-dialog-body :deep(textarea) {
    width: 100%;
    padding: 8px 11px;
    border-radius: var(--radius-md);
  }
}
</style>
