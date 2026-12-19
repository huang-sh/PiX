<script setup lang="ts">
import { ChevronRight } from "@lucide/vue";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

defineProps<{ label: string }>();
</script>
<template>
  <Collapsible :unmount-on-hide="false">
    <CollapsibleTrigger
      class="group inline-flex items-center gap-1.5 rounded-sm py-1 text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <slot name="icon" />{{ label
      }}<ChevronRight
        aria-hidden="true"
        class="size-3.5 transition-transform group-aria-expanded:rotate-90 motion-reduce:transition-none"
      />
    </CollapsibleTrigger>
    <CollapsibleContent class="pt-1.5"><slot /></CollapsibleContent>
  </Collapsible>
</template>
