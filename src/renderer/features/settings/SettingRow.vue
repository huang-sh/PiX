<script setup lang="ts">
import {
  Combobox,
  ComboboxAnchor,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxViewport,
} from "@/components/ui/combobox";
import { Slider } from "@/components/ui/slider";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Badge } from "@/components/ui/badge";
import { computed, onBeforeUnmount, ref, useId } from "vue";
import { useI18n } from "vue-i18n";
import { themeColors, type ThemeId } from "../../../shared/theme";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import {
  TagsInput,
  TagsInputInput,
  TagsInputItem,
  TagsInputItemDelete,
  TagsInputItemText,
} from "@/components/ui/tags-input";
import { defaultToolsFallback, type Row } from "./use-settings-draft";
import { useSettingsDraftContext } from "./settings-context";

const props = defineProps<{ row: Row; disabled?: boolean; suggestions?: readonly string[] }>();
const { t } = useI18n();
const { rows, value, commitValue, rowHint, optionLabel, highlightedPath, pendingEdits } = useSettingsDraftContext();

const BUILTIN_TOOLS = [...defaultToolsFallback, "+codemode"];

// One id per row instance. The suffix is derived once, so a locale switch cannot
// change an id and two rows with the same translated label stay distinct.
const uid = useId();
const controlId = `${uid}-control`;
const labelId = `${uid}-label`;
const hintId = `${uid}-hint`;
const errorId = `${uid}-error`;
const tagQuery = ref("");
const showSuggestions = ref(false);

// Set only by real validation below (a number outside its min/max). There is no
// per-row error source in the settings store today, so nothing is invented here.
const rowError = ref<string>();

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
// Text, number, select, switch and the slider's number field are labelable
// elements, so FieldLabel can point `for` at them. Theme swatches, segmented
// controls and the tool chips are groups, so they reference a title id instead.
// Only ids that actually exist are announced, so a row without a hint or error
// does not point at a dangling reference.
const describedBy = computed(
  () => [hint.value ? hintId : undefined, rowError.value ? errorId : undefined].filter(Boolean).join(" ") || undefined,
);
// A swatch, segment, tool or tag group takes its name from the title.
// The slider row labels its separate number input.
const labelsAControl = computed(
  () => control.value !== "theme" && !isSegmented.value && props.row.type !== "tools" && props.row.type !== "tags",
);
const hint = computed(() => rowHint(props.row));
const editKey = computed(() => `${props.row.scope}:${props.row.path}`);
const typed = ref<string>();

function update(next: unknown) {
  commitValue(props.row, next);
}

// The radio group reports a click on the already-selected option. The previous
// control did not, and re-committing a value that has not changed re-runs the
// row's side effects, so the accepted value is filtered here rather than in the
// primitive.
function selectSegment(next: string | number | bigint | Record<string, unknown> | null) {
  const accepted = String(next ?? "");
  if (accepted === currentText.value) return;
  update(next);
}

function stage(event: Event) {
  const input = event.target as HTMLInputElement;
  rowError.value = undefined;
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
  if (Number.isFinite(next) && !input.validity.rangeUnderflow && !input.validity.rangeOverflow) {
    rowError.value = undefined;
    update(next);
  } else {
    rowError.value = t("settings.rows.numberOutOfRange", { min: props.row.min ?? "—", max: props.row.max ?? "—" });
    input.value = currentText.value;
  }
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
    "--swatch-surface": option === "system" ? themeColors.dark.background : palette.surface,
    "--swatch-accent": palette.accent,
  };
}
function updateTags(value: unknown) {
  tagQuery.value = "";
  showSuggestions.value = false;
  if (Array.isArray(value)) update(value);
}
</script>

<template>
  <Field
    orientation="horizontal"
    class="setting-row"
    :class="{ 'is-highlighted': highlightedPath === row.path, 'is-theme-row': control === 'theme' }"
    :data-setting-path="row.path"
    :data-invalid="rowError ? 'true' : undefined"
  >
    <FieldContent class="setting-row-label">
      <FieldLabel v-if="labelsAControl" :for="controlId" class="setting-label-line">
        <span>{{ label }}</span>
        <Badge v-if="showScope" :variant="row.scope === 'project' ? 'secondary' : 'outline'">{{
          t(`settings.scopeBadges.${row.scope}`)
        }}</Badge>
      </FieldLabel>
      <FieldTitle v-else :id="labelId" class="setting-label-line">
        <span>{{ label }}</span>
        <Badge v-if="showScope" :variant="row.scope === 'project' ? 'secondary' : 'outline'">{{
          t(`settings.scopeBadges.${row.scope}`)
        }}</Badge>
      </FieldTitle>
      <FieldDescription v-if="hint" :id="hintId">{{ hint }}</FieldDescription>
      <FieldError v-if="rowError" :id="errorId">{{ rowError }}</FieldError>
    </FieldContent>

    <RadioGroup
      v-if="control === 'theme'"
      class="theme-swatches"
      :model-value="currentText"
      :disabled="disabled"
      @update:model-value="selectSegment"
      :aria-labelledby="labelId"
    >
      <RadioGroupItem
        v-for="option in options"
        :key="option.value"
        :value="option.value"
        class="theme-swatch"
        :data-theme-option="option.value"
        :style="themeSwatchStyle(option.value)"
      >
        <span class="theme-swatch-preview" aria-hidden="true"><span class="theme-swatch-dot" /></span>
        <span class="theme-swatch-name">{{ option.label }}</span>
      </RadioGroupItem></RadioGroup
    >

    <RadioGroup
      v-else-if="isSegmented"
      :model-value="currentText"
      :disabled="disabled"
      :aria-labelledby="labelId"
      orientation="horizontal"
      variant="segmented"
      @update:model-value="selectSegment"
    >
      <RadioGroupItem
        v-for="option in options"
        :key="option.value"
        :value="option.value"
        :data-segment="option.value"
        variant="segment"
        >{{ option.label }}</RadioGroupItem
      >
    </RadioGroup>

    <div v-else-if="control === 'slider'" class="setting-slider-wrap">
      <Slider
        class="min-w-0 flex-1 py-2"
        :model-value="[Number(currentText)]"
        :min="row.min"
        :max="row.max"
        :thumb-label="label"
        :disabled="disabled"
        @update:model-value="$event?.[0] !== undefined && update($event[0])"
      />
      <Input
        :id="controlId"
        type="number"
        class="setting-slider-number"
        :model-value="typed ?? currentText"
        :min="row.min"
        :max="row.max"
        :aria-describedby="describedBy"
        :aria-invalid="rowError ? 'true' : undefined"
        :disabled="disabled"
        @input="stage"
        @change="saveInput"
        @keydown.enter="saveInput"
      />
      <span v-if="row.unit" class="setting-unit">{{ row.unit }}</span>
    </div>

    <ToggleGroup
      v-else-if="row.type === 'tools'"
      type="multiple"
      size="sm"
      :spacing="1"
      variant="outline"
      :model-value="selectedItems"
      :disabled="disabled"
      class="flex-wrap"
      :aria-labelledby="labelId"
      @update:model-value="update"
    >
      <ToggleGroupItem v-for="tool in availableTools" :key="tool" :value="tool">{{ tool }}</ToggleGroupItem>
    </ToggleGroup>

    <Combobox
      v-else-if="row.type === 'tags'"
      v-model:open="showSuggestions"
      :disabled="disabled"
      multiple
      :model-value="selectedItems"
      @update:model-value="updateTags"
      :open-on-click="!!suggestions?.length"
      :reset-search-term-on-blur="false"
      as-child
    >
      <div class="min-w-0">
        <ComboboxAnchor as-child>
          <TagsInput
            :model-value="selectedItems"
            :disabled="disabled"
            :aria-labelledby="labelId"
            :aria-describedby="describedBy"
            class="setting-tags"
            @update:model-value="updateTags"
          >
            <TagsInputItem v-for="item in selectedItems" :key="item" :value="item">
              <TagsInputItemText />
              <TagsInputItemDelete :disabled="disabled" :aria-label="t('settings.removeTag', { tag: item })" />
            </TagsInputItem>
            <ComboboxInput v-model="tagQuery" as-child :disabled="disabled">
              <TagsInputInput
                :id="controlId"
                :placeholder="row.placeholder"
                :disabled="disabled"
                :aria-labelledby="labelId"
              />
            </ComboboxInput>
            <slot />
          </TagsInput>
        </ComboboxAnchor>
        <ComboboxList v-if="suggestions?.length"
          ><ComboboxViewport
            ><ComboboxGroup>
              <ComboboxItem
                v-for="suggestion in suggestions.filter((item) => !selectedItems.includes(item))"
                :key="suggestion"
                :value="suggestion"
                >{{ suggestion }}</ComboboxItem
              >
            </ComboboxGroup></ComboboxViewport
          ></ComboboxList
        >
      </div></Combobox
    >
    <Switch
      v-else-if="row.type === 'check'"
      :id="controlId"
      :model-value="Boolean(currentValue)"
      :aria-describedby="describedBy"
      :disabled="disabled"
      @update:model-value="update"
    />

    <NativeSelect
      v-else-if="row.type === 'select'"
      :id="controlId"
      :model-value="currentText"
      :disabled="disabled"
      :aria-describedby="describedBy"
      :aria-invalid="rowError ? 'true' : undefined"
      class="setting-select w-full"
      @update:model-value="update"
    >
      <NativeSelectOption v-if="!options.some((option) => option.value === currentText)" :value="currentText" disabled>
        {{ t("settings.unavailableOption", { name: currentText }) }}
      </NativeSelectOption>
      <NativeSelectOption v-for="option in options" :key="option.value" :value="option.value">{{
        option.label
      }}</NativeSelectOption>
    </NativeSelect>

    <div v-else class="setting-field" :class="{ 'has-unit': row.unit }">
      <Input
        :id="controlId"
        :type="row.type ?? 'text'"
        :model-value="typed ?? currentText"
        :placeholder="row.placeholder"
        :min="row.min"
        :max="row.max"
        :step="row.step"
        :aria-describedby="describedBy"
        :aria-invalid="rowError ? 'true' : undefined"
        :disabled="disabled"
        @input="stage"
        @change="saveInput"
        @keydown.enter="saveInput"
      />
      <span v-if="row.unit" class="setting-unit">{{ row.unit }}</span>
    </div>
  </Field>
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
  border-radius: var(--corner-md);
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
.theme-swatch[aria-checked="true"] {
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
  border-radius: var(--corner-sm);
  background: linear-gradient(135deg, var(--swatch-bg) 48%, var(--swatch-surface) 48%);
  overflow: hidden;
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
.theme-swatch[aria-checked="true"] .theme-swatch-name {
  color: var(--accent-strong);
  font-weight: 600;
}

.setting-slider-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.setting-slider-wrap > .setting-slider-number {
  width: 68px;
  text-align: right;
  font-variant-numeric: tabular-nums;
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
</style>
