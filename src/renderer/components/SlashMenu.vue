<script setup lang="ts">
import { PopoverContent, PopoverRoot } from "reka-ui";
import { ref, watch } from "vue";
import type { RuntimeCommand } from "../../shared/types";

const props = defineProps<{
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
  <PopoverRoot v-if="anchor" :open="true">
    <Teleport to="body">
      <PopoverContent
        as-child
        id="slash-menu-listbox"
        :reference="anchor"
        side="top"
        align="start"
        :side-offset="6"
        :collision-padding="8"
        update-position-strategy="always"
        role="listbox"
        :aria-label="label"
        @open-auto-focus.prevent
        @close-auto-focus.prevent
        @interact-outside.prevent
        @mousedown.prevent
      >
        <div class="slash-menu">
          <div ref="scrollEl" class="slash-menu-scroll">
            <button
              v-for="(command, index) in commands"
              :id="`slash-option-${index}`"
              :key="`${command.source}:${command.name}`"
              type="button"
              role="option"
              class="menu-item slash-item"
              :data-index="index"
              :data-highlighted="index === activeIndex ? '' : undefined"
              :aria-selected="index === activeIndex"
              @mousemove="emit('hover', index)"
              @click="emit('select', index)"
            >
              <span class="slash-name">/{{ command.name }}</span>
              <span class="slash-desc">{{ describe(command) }}</span>
              <span v-if="command.argumentHint" class="slash-hint">{{ command.argumentHint }}</span>
              <span v-if="badge(command)" class="slash-badge">{{ badge(command) }}</span>
            </button>
            <p v-if="!commands.length" class="slash-empty">{{ emptyLabel }}</p>
          </div>
        </div>
      </PopoverContent>
    </Teleport>
  </PopoverRoot>
</template>

<style scoped>
.slash-menu {
  z-index: 140;
  display: flex;
  flex-direction: column;
  width: min(clamp(240px, var(--reka-popover-trigger-width), 460px), var(--reka-popover-content-available-width));
  max-height: min(280px, var(--reka-popover-content-available-height));
  padding: 5px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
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
.slash-item {
  flex-shrink: 0;
  justify-content: flex-start;
  gap: 8px;
}
.slash-name {
  color: var(--text);
  white-space: nowrap;
}
.slash-desc {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--muted);
  font-size: var(--font-size-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.slash-hint {
  color: var(--faint);
  font-size: var(--font-size-caption);
  white-space: nowrap;
}
.slash-badge {
  padding: 1px 5px;
  border: 1px solid var(--border);
  border-radius: 5px;
  color: var(--faint);
  font-size: var(--font-size-caption);
  text-transform: uppercase;
  white-space: nowrap;
}
.slash-empty {
  padding: 8px 9px;
  margin: 0;
  color: var(--faint);
  font-size: var(--font-size-small);
}
</style>
