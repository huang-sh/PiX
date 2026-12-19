<script setup lang="ts">
import { Search, X } from "@lucide/vue";
import { computed, ref, type ComponentPublicInstance } from "vue";
import { useI18n } from "vue-i18n";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";

// Toolbar search for the navigator and the settings panes, composed from the
// shadcn-vue input group. `class` sizes the field inside its toolbar; every
// other attribute (data-*, placeholder, aria-label, key handlers) belongs to
// the input.
defineOptions({ inheritAttrs: false });
const model = defineModel<string>({ required: true });
const { t } = useI18n();
const group = ref<ComponentPublicInstance>();
const input = computed<HTMLInputElement | null>(() => {
  const root = group.value?.$el as HTMLElement | undefined;
  return root?.querySelector<HTMLInputElement>("input") ?? null;
});

function clear() {
  model.value = "";
  input.value?.focus();
}

defineExpose({ input });
</script>

<template>
  <InputGroup ref="group" class="search-field" :class="$attrs.class">
    <InputGroupAddon align="inline-start">
      <Search :size="15" aria-hidden="true" />
    </InputGroupAddon>
    <InputGroupInput
      v-model="model"
      type="search"
      v-bind="{ ...$attrs, class: undefined }"
      @keydown.esc="model && ($event.stopPropagation(), clear())"
    />
    <InputGroupAddon v-if="model" align="inline-end">
      <InputGroupButton
        size="icon-xs"
        data-action="search-clear"
        :aria-label="t('common.clearSearch')"
        @mousedown.prevent
        @click="clear"
      >
        <X data-icon="inline-start" aria-hidden="true" />
      </InputGroupButton>
    </InputGroupAddon>
  </InputGroup>
</template>

<style scoped>
/* The PiX search field is 36px and starts the icon at the field edge. */
.search-field {
  height: var(--control-height);
  border-color: var(--border);
  background: var(--surface-subtle);
}
.search-field:has([data-slot="input-group-control"]:focus-visible) {
  background: var(--surface);
}
</style>
