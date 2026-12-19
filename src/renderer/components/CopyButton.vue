<script setup lang="ts">
import ActionHint from "@/components/ActionHint.vue";
import { Check, Copy, CircleAlert } from "@lucide/vue";
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { copyText } from "../api";
import { Button } from "@/components/ui/button";

const props = defineProps<{ text: string }>();
const { t } = useI18n();
const status = ref<"copy" | "copied" | "copyFailed">("copy");
const busy = ref(false);
const label = computed(() => t(`common.${status.value}`));
let reset: ReturnType<typeof setTimeout> | undefined;

async function copy() {
  if (!props.text || busy.value) return;
  clearTimeout(reset);
  busy.value = true;
  try {
    await copyText(props.text);
    status.value = "copied";
  } catch {
    status.value = "copyFailed";
  } finally {
    busy.value = false;
    reset = setTimeout(() => {
      status.value = "copy";
    }, 2000);
  }
}

onBeforeUnmount(() => clearTimeout(reset));
defineOptions({ inheritAttrs: false });
</script>

<template>
  <ActionHint :label="label"
    ><Button
      v-bind="$attrs"
      variant="ghost"
      size="icon"
      class="copy-button relative size-[28px] p-0 align-middle disabled:pointer-events-auto"
      type="button"
      :disabled="!text || busy"
      @click.stop="copy"
    >
      <Check data-icon="inline-start" v-if="status === 'copied'" />
      <CircleAlert data-icon="inline-start" v-else-if="status === 'copyFailed'" />
      <Copy data-icon="inline-start" v-else />
      <span class="sr-only" role="status">{{ status === "copy" ? "" : label }}</span>
    </Button></ActionHint
  >
</template>
