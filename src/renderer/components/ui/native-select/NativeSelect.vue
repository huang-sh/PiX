<script setup lang="ts">
import type { AcceptableValue } from "reka-ui";

import type { HTMLAttributes } from "vue";
import { ChevronDownIcon } from "@lucide/vue";
import { reactiveOmit } from "@vueuse/core";
import { computed, nextTick } from "vue";
import { cn } from "@/lib/utils";

defineOptions({
  inheritAttrs: false,
});

const props = defineProps<{
  modelValue?: AcceptableValue | AcceptableValue[];
  class?: HTMLAttributes["class"];
  size?: "sm" | "default";
}>();

const emit = defineEmits<{
  "update:modelValue": [value: AcceptableValue];
}>();

// Controlled when the owner binds modelValue: the element follows the prop and
// a refused pick is put back, so picking the same option again is a real change.
// Uncontrolled (nothing bound) keeps whatever the user selects.
const controlled = () => props.modelValue !== undefined && !Array.isArray(props.modelValue);
const elementValue = computed(() => (controlled() ? String(props.modelValue ?? "") : undefined));

function onChange(event: Event) {
  const element = event.target as HTMLSelectElement;
  const picked = element.value;
  emit("update:modelValue", picked);
  if (!controlled()) return;
  void nextTick(() => {
    // The element is already correct when the owner accepted the pick. When it
    // refused, the prop still names the previous value; assigning it back also
    // repairs a selection lost to options that had not rendered yet.
    const now = String(props.modelValue ?? "");
    if (now !== picked) element.value = now;
  });
}

const delegatedProps = reactiveOmit(props, "class", "size", "modelValue");
</script>

<template>
  <div
    :class="cn('group/native-select relative w-fit has-[select:disabled]:opacity-50', props.class)"
    data-slot="native-select-wrapper"
    :data-size="props.size ?? 'default'"
  >
    <select
      v-bind="{ ...$attrs, ...delegatedProps }"
      :value="elementValue"
      data-slot="native-select"
      @change="onChange"
      class="border-input placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground dark:bg-input/30 dark:hover:bg-input/50 focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive dark:aria-invalid:border-destructive/50 h-control w-full min-w-0 appearance-none rounded-lg border bg-transparent py-1 pr-8 pl-2.5 text-sm transition-colors select-none focus-visible:ring-3 aria-invalid:ring-3 data-[size=sm]:h-control-sm data-[size=sm]:rounded-[min(var(--radius-md),10px)] data-[size=sm]:py-0.5 outline-none disabled:pointer-events-none disabled:cursor-not-allowed"
      :data-size="props.size ?? 'default'"
    >
      <slot />
    </select>
    <ChevronDownIcon
      class="text-muted-foreground top-1/2 right-2.5 size-4 -translate-y-1/2 pointer-events-none absolute select-none"
      aria-hidden="true"
      data-slot="native-select-icon"
    />
  </div>
</template>
