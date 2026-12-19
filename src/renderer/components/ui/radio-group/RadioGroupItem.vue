<script setup lang="ts">
import type { RadioGroupItemProps } from "reka-ui";

import type { HTMLAttributes } from "vue";
import { computed, useSlots } from "vue";
import { CircleIcon } from "@lucide/vue";
import { reactiveOmit } from "@vueuse/core";
import { cn } from "@/lib/utils";
import { RadioGroupIndicator, RadioGroupItem, useForwardProps } from "reka-ui";

const props = defineProps<RadioGroupItemProps & { variant?: "segment"; class?: HTMLAttributes["class"] }>();

const delegatedProps = reactiveOmit(props, "class", "variant");

const forwardedProps = useForwardProps(delegatedProps);

// An indicator is only rendered while the item is checked, so it can carry the
// dot of a standalone radio but not a label. A labelled radio (the setting
// segments) renders its content directly and stays readable when unselected.
const slots = useSlots();
const labelled = computed(() => Boolean(slots.default));
</script>

<template>
  <RadioGroupItem
    :data-variant="props.variant"
    data-slot="radio-group-item"
    v-bind="forwardedProps"
    :class="
      cn(
        labelled
          ? 'inline-flex shrink-0 items-center rounded-md text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50'
          : 'border-input dark:bg-input/30 data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground dark:data-[state=checked]:bg-primary data-[state=checked]:border-primary aria-invalid:aria-checked:border-primary aria-invalid:border-destructive focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 dark:aria-invalid:border-destructive/50 flex size-4 rounded-full focus-visible:ring-3 aria-invalid:ring-3 group/radio-group-item peer relative aspect-square shrink-0 border outline-none after:absolute after:-inset-x-3 after:-inset-y-2 disabled:cursor-not-allowed disabled:opacity-50',
        props.variant === 'segment' &&
          'gap-1.5 px-2.5 min-h-7 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground data-[state=checked]:bg-background data-[state=checked]:font-semibold data-[state=checked]:text-foreground',
        props.class,
      )
    "
  >
    <RadioGroupIndicator
      v-if="!labelled"
      :data-variant="props.variant"
      data-slot="radio-group-indicator"
      class="flex size-4 items-center justify-center"
    >
      <CircleIcon
        class="bg-primary-foreground absolute top-1/2 left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full"
      />
    </RadioGroupIndicator>
    <slot v-else />
  </RadioGroupItem>
</template>
