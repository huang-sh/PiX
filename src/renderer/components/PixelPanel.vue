<script setup lang="ts">
import { ref, computed, watch } from "vue";
import { useResizeObserver } from "@vueuse/core";
import { ResizablePanel } from "@/components/ui/resizable";
import type { PanelResize } from "@/composables/usePanelResize";

const props = defineProps<{ resize: PanelResize }>();
const panel = ref<{ $el: HTMLElement; resize(size: number): void }>();
const { width, minWidth, maxWidth, dragging } = props.resize;

// A group can register panels while KeepAlive has detached the workbench.
// In percentage mode Reka can initialise both panes even at zero width.
const group = computed(() => panel.value?.$el?.parentElement?.closest<HTMLElement>("[data-panel-group]"));
const available = ref(0);
function measure() {
  const size = group.value?.getBoundingClientRect().width;
  if (size) available.value = size;
}
watch(group, measure, { flush: "post" });
useResizeObserver(group, measure);
function percent(px: number) {
  return available.value ? Math.min(100, (100 * px) / available.value) : 0;
}
watch(
  [width, available, dragging],
  () => {
    if (available.value && !dragging.value) panel.value?.resize(percent(width.value));
  },
  { flush: "post" },
);
function onResize(size: number) {
  if (dragging.value) props.resize.resized((size * available.value) / 100);
}
</script>

<template>
  <ResizablePanel
    as-child
    ref="panel"
    :order="1"
    :min-size="resize.collapsible ? 0 : percent(minWidth)"
    :max-size="available ? percent(maxWidth) : 100"
    :collapsible="resize.collapsible"
    :collapsed-size="0"
    :style="{ flexGrow: 0, flexBasis: 'auto', overflow: 'visible' }"
    @resize="onResize"
    ><slot
  /></ResizablePanel>
</template>
