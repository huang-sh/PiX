<script setup lang="ts">
import { Search, X } from "@lucide/vue";
import { ref } from "vue";
import { useI18n } from "vue-i18n";

// `class` sizes the field inside its toolbar; every other attribute
// (data-*, placeholder, aria-label, key handlers) belongs to the input.
defineOptions({ inheritAttrs: false });
const model = defineModel<string>({ required: true });
const { t } = useI18n();
const input = ref<HTMLInputElement>();

function clear() {
  model.value = "";
  input.value?.focus();
}

defineExpose({ input });
</script>

<template>
  <label class="ui-search" :class="$attrs.class">
    <Search :size="15" aria-hidden="true" />
    <input
      ref="input"
      v-model="model"
      type="search"
      v-bind="{ ...$attrs, class: undefined }"
      @keydown.esc="model && ($event.stopPropagation(), clear())"
    />
    <button
      v-if="model"
      type="button"
      class="ui-search-clear"
      :aria-label="t('common.clearSearch')"
      @mousedown.prevent
      @click="clear"
    >
      <X :size="12" aria-hidden="true" />
    </button>
  </label>
</template>

<style scoped>
@layer components {
  .ui-search {
    display: flex;
    align-items: center;
    gap: 8px;
    height: var(--control-height);
    padding: 0 6px 0 11px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--surface-subtle);
    color: var(--muted);
    transition:
      border-color 140ms ease,
      box-shadow 140ms ease,
      background-color 140ms ease;
  }
  .ui-search svg {
    flex: none;
  }
  .ui-search:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--ring);
    background: var(--surface);
  }
  .ui-search input::placeholder {
    color: var(--faint);
  }
  .ui-search-clear {
    display: grid;
    flex: none;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 999px;
    color: var(--muted);
  }
  .ui-search-clear:hover {
    background: var(--muted-surface);
    color: var(--text);
  }
}
/* Unlayered on purpose: the global input default in base.css is unlayered too,
   and the input must not grow a second border and fill inside the field. The
   field's own ring shows where focus is. */
.ui-search input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text);
  font-size: var(--font-size-small);
}
/* The field draws its own clear button; drop the browser's. */
.ui-search input::-webkit-search-cancel-button,
.ui-search input::-webkit-search-decoration {
  appearance: none;
}
/* The field's own ring already shows where focus is. */
.ui-search-clear:focus-visible {
  outline: none;
}
</style>
