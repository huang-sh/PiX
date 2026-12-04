<script setup lang="ts">
import { Search } from "@lucide/vue";
import { DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from "reka-ui";
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { APP_COMMANDS } from "../../../shared/commands";
import type { RuntimeCommand } from "../../../shared/types";
import { useLayoutStore } from "../../stores/layout";
import { useSessionStore } from "../../stores/session";

const emit = defineEmits<{ run: [name: string] }>();
const layout = useLayoutStore();
const session = useSessionStore();
const { t, te } = useI18n();
const search = ref<HTMLInputElement>();
const commands = computed(() => {
  const map = new Map<string, RuntimeCommand>();
  [...session.commands, ...APP_COMMANDS].forEach((command) => map.set(command.name, command));
  const query = layout.commandQuery.toLowerCase();
  return [...map.values()]
    .filter((command) => !query || `${command.name} ${command.description ?? ""}`.toLowerCase().includes(query))
    .slice(0, 18);
});

function describe(command: RuntimeCommand) {
  const key = `command.${command.name}`;
  return te(key) ? t(key) : (command.description ?? "");
}

watch(
  () => layout.commandOpen,
  async (open) => {
    if (open) {
      await nextTick();
      search.value?.focus();
    } else layout.commandQuery = "";
  },
);

function run(name: string) {
  layout.commandOpen = false;
  emit("run", name);
}
</script>

<template>
  <DialogRoot :open="layout.commandOpen" @update:open="layout.commandOpen = $event">
    <DialogPortal>
      <DialogOverlay class="dialog-overlay" />
      <DialogContent as-child>
        <div class="command-dialog">
          <DialogTitle class="sr-only">{{ t("palette.title") }}</DialogTitle>
          <label>
            <Search :size="18" />
            <input ref="search" v-model="layout.commandQuery" :placeholder="t('palette.placeholder')" />
          </label>
          <div class="command-list">
            <button v-for="command in commands" :key="command.name" type="button" @click="run(command.name)">
              <span
                ><strong>/{{ command.name }}</strong
                ><small>{{ describe(command) }}</small></span
              >
              <em>{{ command.source }}</em>
            </button>
          </div>
          <footer>
            <span><kbd>Esc</kbd> {{ t("palette.close") }}</span>
          </footer>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<style scoped>
.command-dialog {
  position: fixed;
  top: 11vh;
  left: 50%;
  z-index: 151;
  display: grid;
  grid-template-rows: 50px minmax(0, 1fr) 32px;
  width: min(620px, calc(100vw - 40px));
  max-height: 70vh;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow);
  transform: translateX(-50%);
}
.command-dialog > label {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 0 13px;
  border-bottom: 1px solid var(--border);
}
.command-dialog > label input {
  flex: 1;
  height: 46px;
  border: 0;
  box-shadow: none;
}
.command-list {
  overflow: auto;
  padding: 6px;
}
.command-list button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 49px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  text-align: left;
}
.command-list button:hover {
  background: var(--muted-surface);
}
.command-list button span {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.command-list small {
  color: var(--muted);
}
.command-list em {
  color: var(--faint);
  font-size: var(--font-size-caption);
  font-style: normal;
  text-transform: uppercase;
}
.command-dialog > footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 0 10px;
  border-top: 1px solid var(--border);
  color: var(--faint);
  font-size: var(--font-size-caption);
}
</style>
