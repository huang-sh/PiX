<script setup lang="ts">
import { useEventListener, useMutationObserver, useTimeoutFn } from "@vueuse/core";
import { ref, shallowRef } from "vue";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

// Share one floating layer across virtualized rows, diff lines and canvas nodes.
// Interactive buttons already have their own Reka trigger in ActionHint.
const target = shallowRef<HTMLElement>();
const text = ref("");
function description(element: HTMLElement) {
  return element.getAttribute(element.hasAttribute("data-hint-label") ? "aria-label" : "aria-description");
}
function reveal() {
  const element = target.value;
  if (!element?.isConnected) return close();
  text.value = description(element) ?? "";
}
const delay = useTimeoutFn(reveal, 400, { immediate: false });
function close() {
  delay.stop();
  text.value = "";
  target.value = undefined;
}
function enter(event: PointerEvent | FocusEvent) {
  if (!(event.target instanceof Element)) return;
  const keyboard = event.type === "focusin";
  if (keyboard && !event.target.matches(":focus-visible")) return;
  if ("pointerType" in event && (event.pointerType === "touch" || event.buttons)) return;
  const element = event.target.closest<HTMLElement>("[aria-description], [data-hint-label], [data-action-hint]");
  if (element === target.value && !keyboard) return;
  close();
  if (!element || element.hasAttribute("data-action-hint") || !description(element)) return;
  target.value = element;
  if (keyboard) reveal();
  else delay.start();
}
function leave(event: PointerEvent | FocusEvent) {
  if (event.relatedTarget instanceof Node && target.value?.contains(event.relatedTarget)) return;
  close();
}
useEventListener(document, "pointerover", enter, true);
useEventListener(document, "pointerout", leave, true);
useEventListener(document, "focusin", enter, true);
useEventListener(document, "focusout", leave, true);
useEventListener(document, "pointerdown", close, true);
useEventListener(document, "scroll", close, true);
useEventListener(window, "blur", close);
useMutationObserver(
  target,
  () => {
    if (text.value) reveal();
  },
  { attributeFilter: ["aria-description", "aria-label"] },
);
</script>

<template>
  <TooltipProvider>
    <Tooltip v-if="target && text" :open="true" disable-hoverable-content @update:open="!$event && close()">
      <TooltipTrigger as="span" hidden aria-hidden="true" :reference="target" />
      <TooltipContent
        :aria-label="text"
        :side-offset="5"
        :collision-padding="8"
        hide-when-detached
        class="pointer-events-none whitespace-pre-line wrap-anywhere"
        >{{ text }}</TooltipContent
      >
    </Tooltip>
  </TooltipProvider>
</template>
