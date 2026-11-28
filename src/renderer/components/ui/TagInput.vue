<script setup lang="ts">
import { ref, useId } from "vue";
import { X } from "@lucide/vue";
import { useI18n } from "vue-i18n";

const props = defineProps<{
  label: string;
  placeholder?: string;
  disabled?: boolean;
  suggestions?: readonly string[];
}>();
const tags = defineModel<string[]>({ required: true });
const input = ref<HTMLInputElement>();
const suggestionId = useId();
const draft = ref("");
const { t } = useI18n();

function add(event: KeyboardEvent) {
  if (event.isComposing) return;
  event.preventDefault();
  const value = draft.value.trim();
  if (value) tags.value = [...tags.value, value];
  draft.value = "";
}

function remove(index: number) {
  tags.value = tags.value.filter((_, position) => position !== index);
  input.value?.focus();
}
</script>

<template>
  <div class="ui-tag-input" role="group" :aria-label="props.label">
    <div v-if="tags.length" class="ui-tags">
      <span v-for="(tag, index) in tags" :key="index" class="ui-tag">
        <span>{{ tag }}</span>
        <button
          type="button"
          :disabled="disabled"
          :aria-label="t('settings.removeTag', { tag })"
          @click="remove(index)"
        >
          <X :size="12" />
        </button>
      </span>
    </div>
    <div class="ui-tag-entry">
      <input
        ref="input"
        v-model="draft"
        :aria-label="label"
        :placeholder="placeholder"
        :disabled="disabled"
        :list="suggestions?.length ? suggestionId : undefined"
        @keydown.enter="add"
      />
      <datalist v-if="suggestions?.length" :id="suggestionId">
        <option v-for="suggestion in suggestions" :key="suggestion" :value="suggestion" />
      </datalist>
      <slot />
    </div>
  </div>
</template>

<style scoped>
.ui-tag-input,
.ui-tag-entry {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.ui-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.ui-tag {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
  gap: 3px;
  padding: 2px 4px 2px 7px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  font-family: var(--font-mono);
  font-size: var(--font-size-caption);
}
.ui-tag > span {
  overflow-wrap: anywhere;
}
.ui-tag button {
  display: grid;
  flex: none;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-sm);
  color: var(--muted);
}
.ui-tag button:hover {
  color: var(--text);
  background: var(--muted-surface);
}
</style>
