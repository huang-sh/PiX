<script setup lang="ts">
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
defineOptions({ inheritAttrs: false });
defineProps<{
  label?: string;
  description?: string;
  side?: "top" | "bottom" | "left" | "right";
  sideOffset?: number;
  showOnFocus?: boolean;
}>();
</script>

<template>
  <TooltipProvider :delay-duration="400" :ignore-non-keyboard-focus="!showOnFocus">
    <Tooltip :disabled="!label && !description">
      <TooltipTrigger data-action-hint as-child v-bind="$attrs" :aria-label="label" :aria-description="description"
        ><slot
      /></TooltipTrigger>
      <TooltipContent :side="side" :side-offset="sideOffset ?? 5" class="whitespace-pre-line wrap-anywhere">{{
        label || description
      }}</TooltipContent>
    </Tooltip>
  </TooltipProvider>
</template>
