<script setup lang="ts">
import { Command, CommandGroup, CommandItem, CommandList, CommandEmpty } from "@/components/ui/command";
import { Badge } from "@/components/ui/badge";

import { PopoverContent, Popover } from "@/components/ui/popover";
import { ref, watch } from "vue";
import type { RuntimeCommand } from "../../shared/types";

const props = defineProps<{
  listId: string;
  commands: RuntimeCommand[];
  activeIndex: number;
  anchor: HTMLElement | null;
  describe: (command: RuntimeCommand) => string;
  label: string;
  emptyLabel: string;
}>();
const emit = defineEmits<{ select: [index: number]; hover: [index: number] }>();

const scrollEl = ref<HTMLElement>();

// Focus stays in the textarea, so the browser never auto-reveals the
// highlighted option — drive it manually like any aria-activedescendant listbox.
function revealActive() {
  const option = scrollEl.value?.querySelector(`[data-index="${props.activeIndex}"]`);
  // jsdom lacks scrollIntoView; the guard keeps component tests mountable.
  if (option && typeof option.scrollIntoView === "function") option.scrollIntoView({ block: "nearest" });
}
watch(() => props.activeIndex, revealActive, { flush: "post" });
// Collision handling can shrink the menu after the keyboard selection changes.
watch(scrollEl, (element, _previous, onCleanup) => {
  if (!element || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(revealActive);
  observer.observe(element);
  onCleanup(() => observer.disconnect());
});

function badge(command: RuntimeCommand) {
  return command.source === "prompt" || command.source === "skill" || command.source === "extension"
    ? command.source
    : "";
}
</script>

<template>
  <Popover v-if="anchor" :open="true">
    <PopoverContent
      as-child
      :reference="anchor"
      side="top"
      align="start"
      :side-offset="6"
      :collision-padding="8"
      update-position-strategy="always"
      role="presentation"
      @open-auto-focus.prevent
      @close-auto-focus.prevent
      @interact-outside.prevent
      @mousedown.prevent
    >
      <div class="slash-menu" ref="scrollEl">
        <Command
          :model-value="activeIndex"
          :highlight-on-hover="false"
          keep-focus-on-value-change
          class="h-auto min-h-0 p-0"
        >
          <CommandList :id="listId" tabindex="-1" :aria-label="label" class="slash-menu-scroll">
            <CommandGroup v-if="commands.length" class="p-0"
              ><CommandItem
                as-child
                :value="index"
                v-for="(command, index) in commands"
                :id="`${listId}-${index}`"
                :key="`${command.source}:${command.name}`"
                class="slash-item"
                :data-index="index"
                @mousemove="emit('hover', index)"
                @select.prevent="emit('select', index)"
              >
                <div tabindex="-1">
                  <span class="slash-name truncate text-foreground">/{{ command.name }}</span>
                  <span class="slash-desc min-w-0 flex-1 truncate text-left text-muted-foreground">{{
                    describe(command)
                  }}</span>
                  <span v-if="command.argumentHint" class="slash-hint max-w-1/3 truncate text-muted-foreground">{{
                    command.argumentHint
                  }}</span>
                  <Badge v-if="badge(command)" variant="outline" class="uppercase">{{ badge(command) }}</Badge>
                </div></CommandItem
              ></CommandGroup
            >
            <CommandEmpty v-if="!commands.length" class="py-2 text-muted-foreground">{{ emptyLabel }}</CommandEmpty>
          </CommandList></Command
        >
      </div>
    </PopoverContent>
  </Popover>
</template>

<style scoped>
.slash-menu {
  display: flex;
  flex-direction: column;
  width: min(clamp(240px, var(--reka-popover-trigger-width), 460px), var(--reka-popover-content-available-width));
  max-height: min(280px, var(--reka-popover-content-available-height));
  padding: 5px;
  border: 1px solid var(--border);
  border-radius: var(--corner-lg);
  background: var(--surface);
  box-shadow: var(--shadow);
  animation: menu-in 130ms ease-out;
}
.slash-menu-scroll {
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: 1px;
  overflow: auto;
}
.slash-item[aria-selected="true"] {
  background: var(--accent-soft);
}
.slash-item {
  flex-shrink: 0;
  justify-content: flex-start;
  gap: 8px;
}
.slash-desc,
.slash-hint {
  font-size: var(--font-size-caption);
}
</style>
