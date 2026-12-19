<script setup lang="ts">
import { ContextMenu as ContextMenuRoot } from "@/components/ui/context-menu";
import { DropdownMenu as DropdownMenuRoot } from "@/components/ui/dropdown-menu";
import { onBeforeUnmount, onDeactivated, ref } from "vue";

const props = defineProps<{ context?: boolean }>();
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
  <DropdownMenuRoot v-if="!props.context" :key="menuKey" :open="open" @update:open="changed">
    <slot />
  </DropdownMenuRoot>
  <ContextMenuRoot v-else :key="menuKey" @update:open="changed">
    <slot />
  </ContextMenuRoot>
</template>
