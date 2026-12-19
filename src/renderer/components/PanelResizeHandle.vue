<script setup lang="ts">
import { ResizableHandle } from "@/components/ui/resizable";
import { onBeforeUnmount } from "vue";
import type { PanelResize } from "@/composables/usePanelResize";
const props = defineProps<{ resize: PanelResize; label: string }>();
onBeforeUnmount(() => props.resize.setDragging(false));
</script>
<template>
  <ResizableHandle
    class="resize-handle"
    :aria-label="label"
    :aria-valuetext="`${resize.width.value}px`"
    @dragging="resize.setDragging"
    @keydown.capture="resize.keyboard"
    @dblclick="resize.reset"
  />
</template>
<style scoped>
.resize-handle {
  position: absolute;
  inset: 0 -1px 0 auto;
  touch-action: none;
}
</style>
