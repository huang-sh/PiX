<script setup lang="ts">
import type { RadioGroupRootEmits, RadioGroupRootProps } from "reka-ui";
import type { HTMLAttributes } from "vue";
import { reactiveOmit } from "@vueuse/core";
import { cn } from "@/lib/utils";
import { RadioGroupRoot, useForwardPropsEmits } from "reka-ui";

const props = defineProps<RadioGroupRootProps & { variant?: "segmented"; class?: HTMLAttributes["class"] }>();
const emits = defineEmits<RadioGroupRootEmits>();

const delegatedProps = reactiveOmit(props, "class", "variant");

const forwarded = useForwardPropsEmits(delegatedProps, emits);
</script>

<template>
  <RadioGroupRoot
    v-slot="slotProps"
    :data-variant="props.variant"
    data-slot="radio-group"
    :class="
      cn(
        'grid gap-2 w-full',
        props.variant === 'segmented' &&
          'inline-flex w-auto max-w-full flex-wrap items-center justify-self-end gap-0.5 rounded-lg border border-border bg-muted p-0.5',
        props.class,
      )
    "
    v-bind="forwarded"
  >
    <slot v-bind="slotProps" />
  </RadioGroupRoot>
</template>
