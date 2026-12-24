<script setup lang="ts">
import { Asterisk, Check, Flower, Search, Sparkle } from "@lucide/vue";
import { RovingFocusGroup, RovingFocusItem, SliderRange, SliderRoot, SliderThumb, SliderTrack } from "reka-ui";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { RuntimeModel } from "../../shared/types";

const props = defineProps<{
  models: RuntimeModel[];
  model: RuntimeModel | null;
  levels: readonly string[];
  thinkingLevel: string;
}>();
const emit = defineEmits<{ select: [model: RuntimeModel]; thinking: [level: string] }>();
const { t } = useI18n();
const query = ref("");
const browsing = ref<string>();
const results = ref<HTMLElement>();

const matches = computed(() => {
  const term = query.value.trim().toLowerCase();
  return term
    ? props.models.filter(({ provider, id, name }) =>
        [provider, id, name].some((value) => value?.toLowerCase().includes(term)),
      )
    : props.models;
});
const providers = computed(() => [...new Set(matches.value.map((item) => item.provider))]);
const provider = computed(() => {
  const preferred = browsing.value ?? props.model?.provider;
  return preferred && providers.value.includes(preferred) ? preferred : providers.value[0];
});
const models = computed(() => matches.value.filter((item) => item.provider === provider.value));
const activeModel = computed(() => models.value.find(selected) ?? models.value[0]);
const levelIndex = computed(() => props.levels.indexOf(props.thinkingLevel));

watch(
  [results, provider, query, activeModel],
  () => {
    results.value?.querySelectorAll("[data-active]").forEach((item) => item.scrollIntoView({ block: "nearest" }));
  },
  { flush: "post" },
);

const icons = new Map([
  ["openai", Flower],
  ["anthropic", Asterisk],
  ["google", Sparkle],
]);
function providerName(id: string) {
  return id === "openai" ? "OpenAI" : id.charAt(0).toUpperCase() + id.slice(1);
}
function selected(item: RuntimeModel) {
  return item.provider === props.model?.provider && item.id === props.model.id;
}
function searchKey(event: KeyboardEvent) {
  if (event.isComposing || (event.key !== "ArrowDown" && event.key !== "Enter")) return;
  event.preventDefault();
  const target = results.value?.querySelector<HTMLButtonElement>("[data-model-id][data-active]");
  if (event.key === "ArrowDown") target?.focus();
  else target?.click();
}
function selectModel(item: RuntimeModel, event: MouseEvent) {
  if (event.detail === 0) {
    const row = event.currentTarget as HTMLButtonElement;
    const bounds = row.getBoundingClientRect();
    const center = bounds.top + bounds.height / 2;
    const viewport = results.value!.getBoundingClientRect();
    if (center < viewport.top || center > viewport.bottom) {
      row.scrollIntoView({ block: "nearest" });
      return;
    }
  }
  browsing.value = undefined;
  emit("select", item);
}
function changeLevel(values?: number[]) {
  const level = values && props.levels[values[0]!];
  if (level) emit("thinking", level);
}
</script>

<template>
  <label
    class="flex shrink-0 items-center gap-2 border-b border-border px-3 text-muted-foreground focus-within:text-foreground"
  >
    <Search class="size-4" aria-hidden="true" />
    <input
      v-model="query"
      type="search"
      class="h-11 min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
      :aria-label="t('settings.searchModels')"
      :placeholder="t('settings.searchModels')"
      @keydown="searchKey"
    />
  </label>
  <div v-if="providers.length" ref="results" class="flex h-56 min-h-0">
    <RovingFocusGroup
      orientation="vertical"
      class="flex w-13 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-border bg-muted/30 py-1.5"
    >
      <RovingFocusItem
        v-for="id in providers"
        :key="id"
        as="button"
        type="button"
        :data-model-provider="id"
        :active="id === provider"
        :aria-pressed="id === provider"
        :aria-label="providerName(id)"
        :title="providerName(id)"
        class="flex size-9 shrink-0 items-center justify-center rounded-lg font-semibold text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-ring aria-pressed:bg-primary/10 aria-pressed:text-primary"
        @click="browsing = id"
      >
        <component v-if="icons.has(id)" :is="icons.get(id)" aria-hidden="true" class="size-5" />
        <span v-else aria-hidden="true">{{ id.slice(0, 1).toUpperCase() }}</span>
      </RovingFocusItem>
    </RovingFocusGroup>
    <div class="min-w-0 flex-1 overflow-y-auto p-1.5" :key="provider">
      <RovingFocusGroup orientation="vertical">
        <RovingFocusItem
          v-for="item in models"
          :key="item.id"
          as="button"
          type="button"
          :data-model-id="item.id"
          :active="item === activeModel"
          :aria-pressed="selected(item)"
          :title="item.name || item.id"
          class="flex h-9 w-full items-center gap-2 rounded-md px-2.5 text-left hover:bg-muted focus-visible:outline-ring data-[active]:not-aria-pressed:bg-muted aria-pressed:bg-primary/10 aria-pressed:font-medium"
          @click="selectModel(item, $event)"
        >
          <span class="min-w-0 flex-1 truncate">{{ item.name || item.id }}</span>
          <Check v-if="selected(item)" class="size-4 text-primary" aria-hidden="true" />
        </RovingFocusItem>
      </RovingFocusGroup>
    </div>
  </div>
  <p v-else role="status" class="flex h-56 min-h-0 items-center justify-center px-4 text-center text-muted-foreground">
    {{ t("settings.noMatchingModels") }}
  </p>
  <div class="flex shrink-0 items-center gap-4 border-t border-border px-3 py-2.5">
    <span class="w-16 truncate font-medium" :title="thinkingLevel">{{ thinkingLevel }}</span>
    <SliderRoot
      :model-value="[levelIndex]"
      :max="Math.max(1, levels.length - 1)"
      :disabled="levels.length < 2"
      class="relative flex h-6 flex-1 touch-none items-center select-none data-disabled:opacity-50"
      @update:model-value="changeLevel"
    >
      <SliderTrack class="relative h-1 grow rounded-full bg-foreground/15">
        <SliderRange class="absolute h-full rounded-full bg-primary" />
      </SliderTrack>
      <div aria-hidden="true" class="pointer-events-none absolute inset-x-1.5 flex justify-between">
        <span
          v-for="(level, index) in levels"
          :key="level"
          :data-thinking-level="level"
          class="size-1.5 rounded-full ring-1 ring-popover"
          :class="index <= levelIndex ? 'bg-primary' : 'bg-muted-foreground'"
        />
      </div>
      <SliderThumb
        :aria-label="t('draft.thinkingMenu')"
        :aria-valuetext="thinkingLevel"
        class="size-3.5 rounded-full border-2 border-popover bg-primary shadow-sm ring-1 ring-foreground/15 focus-visible:outline-ring"
        @keydown.enter.prevent="levels.length > 1 && emit('thinking', thinkingLevel)"
      />
    </SliderRoot>
  </div>
</template>
