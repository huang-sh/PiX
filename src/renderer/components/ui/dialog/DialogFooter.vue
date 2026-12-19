<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { useI18n } from "vue-i18n";
import { cn } from "@/lib/utils";
import { DialogClose } from "reka-ui";
import { Button } from "@/components/ui/button";

const props = withDefaults(
  defineProps<{
    class?: HTMLAttributes["class"];
    showCloseButton?: boolean;
  }>(),
  {
    showCloseButton: false,
  },
);

const { t } = useI18n();
</script>

<template>
  <div
    data-slot="dialog-footer"
    :class="cn('flex flex-none flex-wrap items-center justify-end gap-2 px-[18px] pb-[18px]', props.class)"
  >
    <slot />
    <DialogClose v-if="showCloseButton" as-child>
      <Button type="button" variant="outline">{{ t("common.close") }}</Button>
    </DialogClose>
  </div>
</template>
