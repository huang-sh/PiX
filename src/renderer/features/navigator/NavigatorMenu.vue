<script setup lang="ts">
import { ContextMenuRoot, DropdownMenuRoot } from "reka-ui";
import { onBeforeUnmount, onDeactivated, ref } from "vue";

defineProps<{ context?: boolean }>();
const emit = defineEmits<{ openChange: [open: boolean] }>();
const open = ref(false);
const menuKey = ref(0);
function changed(value: boolean) {
  if (open.value === value) return;
  open.value = value;
  emit("openChange", value);
}
onDeactivated(() => {
  if (!open.value) return;
  changed(false);
  // Cached navigators retain their teleports. Remount this menu to release its
  // modal locks and reset the context menu's internally managed open state.
  menuKey.value++;
});
// A list refresh can remove the trigger without a normal menu close event.
onBeforeUnmount(() => changed(false));
</script>

<template>
  <component :is="context ? ContextMenuRoot : DropdownMenuRoot" :key="menuKey" :open="open" @update:open="changed"
    ><slot
  /></component>
</template>
