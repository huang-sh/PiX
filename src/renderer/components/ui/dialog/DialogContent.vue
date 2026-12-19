<script setup lang="ts">
import type { DialogContentEmits, DialogContentProps } from "reka-ui";

import type { HTMLAttributes } from "vue";
import { XIcon } from "@lucide/vue";
import { reactiveOmit } from "@vueuse/core";
import { useI18n } from "vue-i18n";
import { cn } from "@/lib/utils";
import { DialogClose, DialogContent, DialogPortal, useForwardPropsEmits } from "reka-ui";
import { Button } from "@/components/ui/button";
import DialogOverlay from "./DialogOverlay.vue";

defineOptions({
  inheritAttrs: false,
});

const props = withDefaults(
  defineProps<
    DialogContentProps & {
      class?: HTMLAttributes["class"];
      showCloseButton?: boolean;
      closeDisabled?: boolean;
      size?: "sm" | "md" | "lg" | "preview";
    }
  >(),
  {
    showCloseButton: true,
    size: "md",
  },
);
const emits = defineEmits<DialogContentEmits & { overlayClick: [] }>();
const { t } = useI18n();
const delegatedProps = reactiveOmit(props, "class", "size", "closeDisabled", "showCloseButton");

const forwarded = useForwardPropsEmits(delegatedProps, emits);
</script>

<template>
  <DialogPortal>
    <DialogOverlay
      v-if="size === 'preview'"
      class="z-preview bg-black/80"
      data-image-preview-overlay
      @click="emits('overlayClick')"
    /><DialogOverlay v-else />
    <DialogContent
      data-slot="dialog-content"
      :data-size="size"
      v-bind="{ ...forwarded, ...$attrs }"
      :class="
        cn(
          'bg-popover text-popover-foreground border-border shadow-lg fixed top-1/2 left-1/2 z-dialog flex max-h-[calc(100vh-48px)] w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 flex-col gap-0 rounded-xl border outline-none duration-100 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[size=sm]:max-w-[420px] data-[size=md]:max-w-[560px] data-[size=lg]:max-w-[680px] @container/settings-content',
          props.class,
        )
      "
    >
      <slot />

      <DialogClose v-if="showCloseButton" data-slot="dialog-close" as-child>
        <Button variant="ghost" size="icon-sm" class="absolute top-3 right-3" :disabled="closeDisabled">
          <XIcon />
          <span class="sr-only">{{ t("common.close") }}</span>
        </Button>
      </DialogClose>
    </DialogContent>
  </DialogPortal>
</template>
