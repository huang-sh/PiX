<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import Button from "./Button.vue";

// A destructive action behind a second press. The first press arms the
// button for `timeout` ms; the next one in that window runs it. `label` and
// `confirmLabel` name the two states; the optional `confirm` slot replaces the
// default one while armed, so a labelled button can say what it will do.
const props = withDefaults(
  defineProps<{ label: string; confirmLabel: string; disabled?: boolean; timeout?: number }>(),
  { timeout: 4000 },
);
const emit = defineEmits<{ confirm: [] }>();
const armed = ref(false);
let disarm: ReturnType<typeof setTimeout> | undefined;

function stop() {
  clearTimeout(disarm);
  armed.value = false;
}
function press() {
  if (armed.value) {
    stop();
    emit("confirm");
    return;
  }
  armed.value = true;
  disarm = setTimeout(stop, props.timeout);
}
watch(
  () => props.disabled,
  (disabled) => {
    if (disabled) stop();
  },
);
onBeforeUnmount(stop);
</script>

<template>
  <Button
    type="button"
    :class="{ 'is-arming': armed }"
    :title="armed ? confirmLabel : label"
    :aria-label="armed ? confirmLabel : label"
    :disabled="disabled"
    @click="press"
  >
    <slot v-if="!armed" />
    <slot v-else name="confirm"><slot /></slot>
  </Button>
</template>

<style scoped>
.is-arming {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 8%, var(--surface));
}
</style>
