<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { themeColors, type ThemeId } from "../../../shared/theme";
import SegmentedControl from "../../components/ui/SegmentedControl.vue";
import SelectField from "../../components/ui/SelectField.vue";
import Switch from "../../components/ui/Switch.vue";
import TagInput from "../../components/ui/TagInput.vue";
import { defaultToolsFallback, type Row } from "./use-settings-draft";
import { useSettingsDraftContext } from "./settings-context";

const props = defineProps<{ row: Row; disabled?: boolean; suggestions?: readonly string[] }>();
const { t } = useI18n();
const { rows, value, commitValue, rowHint, optionLabel, highlightedPath, pendingEdits } = useSettingsDraftContext();

const BUILTIN_TOOLS = [...defaultToolsFallback, "+codemode"];

const currentValue = computed(() => value(props.row));
const currentText = computed(() => String(currentValue.value));
const selectedItems = computed(() => (Array.isArray(currentValue.value) ? (currentValue.value as string[]) : []));
const availableTools = computed(() => [...new Set([...BUILTIN_TOOLS, ...selectedItems.value])]);
const options = computed(() => props.row.options?.map((value) => ({ value, label: optionLabel(value) })) ?? []);
const control = computed(() => props.row.control);
// A segmented control can only show values it lists, so a stored value outside
// the options falls back to the select, which names it as unavailable.
const isSegmented = computed(
  () => control.value === "segmented" && options.value.some((option) => option.value === currentText.value),
);
const showScope = computed(
  () =>
    props.row.scope === "project" ||
    props.row.path === "outputStyle" ||
    rows.value.some((row) => row.group === props.row.group && row.scope !== props.row.scope),
);
const label = computed(() => t(props.row.label));
const hint = computed(() => rowHint(props.row));
const editKey = computed(() => `${props.row.scope}:${props.row.path}`);
const typed = ref<string>();

function update(next: unknown) {
  commitValue(props.row, next);
}

function toggleTool(tool: string) {
  update(
    selectedItems.value.includes(tool)
      ? selectedItems.value.filter((item) => item !== tool)
      : [...selectedItems.value, tool],
  );
}

function stage(event: Event) {
  const input = event.target as HTMLInputElement;
  typed.value = input.value;
  pendingEdits.set(editKey.value, () => commitInput(input));
}

function commitInput(input: HTMLInputElement) {
  pendingEdits.delete(editKey.value);
  typed.value = undefined;
  if (input.type !== "number") {
    update(input.value);
    return;
  }
  const next = input.valueAsNumber;
  if (Number.isFinite(next) && !input.validity.rangeUnderflow && !input.validity.rangeOverflow) update(next);
  else input.value = currentText.value;
}

function saveInput(event: Event) {
  if (event instanceof KeyboardEvent && event.isComposing) return;
  commitInput(event.target as HTMLInputElement);
}
onBeforeUnmount(() => pendingEdits.get(editKey.value)?.());

function themeSwatchStyle(option: string) {
  const palette = themeColors[option as ThemeId] ?? themeColors.light;
  return {
    "--swatch-bg": palette.background,
    "--swatch-surface": palette.surface,
    "--swatch-accent": palette.accent,
  };
}
</script>

<template>
  <div
    class="setting-row"
    :class="{ 'is-highlighted': highlightedPath === row.path, 'is-theme-row': control === 'theme' }"
    :data-setting-path="row.path"
  >
    <span>
      <span class="setting-label-line">
        <strong>{{ label }}</strong>
        <span v-if="showScope" class="ui-badge" :class="{ 'is-accent': row.scope === 'project' }">{{
          t(`settings.scopeBadges.${row.scope}`)
        }}</span>
      </span>
      <small v-if="hint">{{ hint }}</small>
    </span>

    <div v-if="control === 'theme'" class="theme-swatches" role="group" :aria-label="label">
      <button
        v-for="option in options"
        :key="option.value"
        type="button"
        class="theme-swatch"
        :class="{ active: currentText === option.value, 'is-system': option.value === 'system' }"
        :aria-pressed="currentText === option.value"
        :disabled="disabled"
        :data-theme-option="option.value"
        :style="themeSwatchStyle(option.value)"
        @click="update(option.value)"
      >
        <span class="theme-swatch-preview" aria-hidden="true"><span class="theme-swatch-dot" /></span>
        <span class="theme-swatch-name">{{ option.label }}</span>
      </button>
    </div>

    <SegmentedControl
      v-else-if="isSegmented"
      :model-value="currentText"
      :options="options"
      :disabled="disabled"
      :aria-label="label"
      @update:model-value="update"
    />

    <div v-else-if="control === 'slider'" class="setting-slider-wrap">
      <input
        type="range"
        class="setting-slider"
        :value="currentText"
        :min="row.min"
        :max="row.max"
        :aria-label="label"
        :disabled="disabled"
        @input="update(($event.target as HTMLInputElement).valueAsNumber)"
      />
      <input
        type="number"
        class="setting-slider-number"
        :value="typed ?? currentText"
        :min="row.min"
        :max="row.max"
        :aria-label="label"
        :disabled="disabled"
        @input="stage"
        @change="saveInput"
        @keydown.enter="saveInput"
      />
      <span v-if="row.unit" class="setting-unit">{{ row.unit }}</span>
    </div>

    <div v-else-if="row.type === 'tools'" class="setting-tool-chips" role="group" :aria-label="label">
      <button
        v-for="tool in availableTools"
        :key="tool"
        type="button"
        class="setting-tool-chip"
        :class="{ active: selectedItems.includes(tool) }"
        :aria-pressed="selectedItems.includes(tool)"
        :disabled="disabled"
        @click="toggleTool(tool)"
      >
        {{ tool }}
      </button>
    </div>

    <TagInput
      v-else-if="row.type === 'tags'"
      :model-value="selectedItems"
      :label="label"
      :placeholder="row.placeholder"
      :disabled="disabled"
      :suggestions="suggestions"
      @update:model-value="update"
    >
      <slot />
    </TagInput>

    <Switch
      v-else-if="row.type === 'check'"
      :model-value="Boolean(currentValue)"
      :aria-label="label"
      :disabled="disabled"
      @update:model-value="update"
    />

    <SelectField
      v-else-if="row.type === 'select'"
      :model-value="currentText"
      :disabled="disabled"
      :aria-label="label"
      @update:model-value="update"
    >
      <option v-if="!options.some((option) => option.value === currentText)" :value="currentText" disabled>
        {{ t("settings.unavailableOption", { name: currentText }) }}
      </option>
      <option v-for="option in options" :key="option.value" :value="option.value">{{ option.label }}</option>
    </SelectField>

    <div v-else class="setting-field" :class="{ 'has-unit': row.unit }">
      <input
        :type="row.type ?? 'text'"
        :value="typed ?? currentText"
        :placeholder="row.placeholder"
        :min="row.min"
        :max="row.max"
        :step="row.step"
        :aria-label="label"
        :disabled="disabled"
        @input="stage"
        @change="saveInput"
        @keydown.enter="saveInput"
      />
      <span v-if="row.unit" class="setting-unit">{{ row.unit }}</span>
    </div>
  </div>
</template>

<style scoped>
.setting-label-line {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.setting-row.is-theme-row {
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
}
.theme-swatches {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(96px, 100%), 1fr));
  gap: 8px;
}
.theme-swatch {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface);
  color: var(--text);
  text-align: left;
  transition:
    border-color 140ms ease,
    background-color 140ms ease,
    box-shadow 140ms ease;
}
.theme-swatch:hover:not(:disabled) {
  border-color: var(--border-strong);
  background: var(--surface-subtle);
}
.theme-swatch.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  box-shadow: 0 0 0 1px var(--accent);
}
.theme-swatch:disabled {
  opacity: 0.55;
  cursor: default;
}
.theme-swatch-preview {
  position: relative;
  display: block;
  width: 100%;
  height: 22px;
  border: 1px solid color-mix(in srgb, var(--border-strong) 55%, transparent);
  border-radius: var(--radius-sm);
  background: linear-gradient(135deg, var(--swatch-bg) 48%, var(--swatch-surface) 48%);
  overflow: hidden;
}
.theme-swatch.is-system .theme-swatch-preview {
  background: linear-gradient(135deg, #f5f7fa 50%, #141c19 50%);
}
.theme-swatch-dot {
  position: absolute;
  right: 5px;
  bottom: 5px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--swatch-accent);
}
.theme-swatch-name {
  font-size: var(--font-size-caption);
  font-weight: 500;
  line-height: 1.2;
}
.theme-swatch.active .theme-swatch-name {
  color: var(--accent-strong);
  font-weight: 600;
}

.setting-slider-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.setting-slider {
  order: 1;
  flex: 1;
  min-width: 0;
  height: 4px;
  border: 0;
  padding: 0;
  accent-color: var(--accent);
  background: transparent;
  box-shadow: none;
  cursor: pointer;
}
.setting-slider:focus {
  box-shadow: none;
}
.setting-slider-wrap > .setting-slider-number {
  order: 2;
  width: 68px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.setting-slider-wrap > .setting-unit {
  order: 3;
}

.setting-field {
  position: relative;
  display: flex;
  align-items: center;
}
.setting-field.has-unit > input {
  padding-right: 54px;
  font-variant-numeric: tabular-nums;
}
.setting-field > .setting-unit {
  position: absolute;
  right: 11px;
  pointer-events: none;
}
.setting-unit {
  color: var(--faint);
  font-size: var(--font-size-caption);
  font-weight: 500;
}

.setting-tool-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.setting-tool-chip {
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 500;
  transition:
    border-color 120ms ease,
    background-color 120ms ease,
    color 120ms ease;
}
.setting-tool-chip:hover {
  border-color: var(--border-strong);
  color: var(--text);
}
.setting-tool-chip.active {
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 600;
}
</style>
