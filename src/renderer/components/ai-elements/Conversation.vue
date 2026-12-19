<script setup lang="ts">
import { computed, ref } from "vue";
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
defineOptions({ inheritAttrs: false });
defineProps<{ label: string; contentClass: string }>();
const viewport = ref<InstanceType<typeof MessageScrollerViewport>>();
const content = ref<InstanceType<typeof MessageScrollerContent>>();
defineExpose({
  viewport: computed<HTMLElement | undefined>(() => viewport.value?.$el),
  content: computed<HTMLElement | undefined>(() => content.value?.$el),
});
</script>
<template>
  <!-- PiX restores a different offset per branch and owns streaming follow and prepend anchoring. -->
  <MessageScrollerProvider default-scroll-position="start" :auto-scroll="false">
    <MessageScroller class="h-auto min-w-0 flex-1">
      <MessageScrollerViewport
        ref="viewport"
        :aria-label="label"
        :preserve-scroll-on-prepend="false"
        style="overflow-anchor: none"
        v-bind="$attrs"
      >
        <MessageScrollerContent ref="content" :aria-label="label" :class="['block min-h-0 min-w-0', contentClass]">
          <slot />
        </MessageScrollerContent>
      </MessageScrollerViewport>
    </MessageScroller>
  </MessageScrollerProvider>
</template>
