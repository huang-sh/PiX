<script setup lang="ts">
import {
  CommandDialog,
  CommandInput,
  CommandList,
  CommandItem,
  CommandGroup,
  CommandEmpty,
} from "@/components/ui/command";
import { Kbd } from "@/components/ui/kbd";
import { Badge } from "@/components/ui/badge";

import { computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import { APP_COMMANDS } from "../../../shared/commands";
import type { RuntimeCommand } from "../../../shared/types";
import { useLayoutStore } from "../../stores/layout";
import { useSessionStore } from "../../stores/session";

const emit = defineEmits<{ run: [name: string] }>();
const layout = useLayoutStore();
const session = useSessionStore();
const { t, te } = useI18n();

const commands = computed(() => {
  const map = new Map<string, RuntimeCommand>();
  [...session.commands, ...APP_COMMANDS].forEach((command) => map.set(command.name, command));
  const query = layout.commandQuery.toLowerCase();
  return [...map.values()]
    .filter(
      (command) =>
        !query || `${command.name} ${command.description ?? ""} ${describe(command)}`.toLowerCase().includes(query),
    )
    .slice(0, 18);
});

function describe(command: RuntimeCommand) {
  const key = `command.${command.name}`;
  return te(key) ? t(key) : (command.description ?? "");
}

watch(
  () => layout.commandOpen,
  (open) => {
    if (!open) layout.commandQuery = "";
  },
);

function run(name: string) {
  layout.commandOpen = false;
  emit("run", name);
}
</script>

<template>
  <CommandDialog
    v-model:open="layout.commandOpen"
    :title="t('palette.title')"
    :description="t('palette.placeholder')"
    class="command-dialog top-[11vh] max-h-[75vh]"
  >
    <CommandInput
      v-model="layout.commandQuery"
      :placeholder="t('palette.placeholder')"
      :aria-label="t('palette.placeholder')"
    />
    <CommandList class="command-list min-h-0 max-h-[55vh]" :aria-label="t('palette.title')">
      <CommandEmpty v-if="!commands.length">{{ t("palette.empty") }}</CommandEmpty>
      <CommandGroup v-else>
        <CommandItem
          v-for="command in commands"
          :key="command.name"
          :value="command.name"
          class="min-h-12 justify-between gap-3"
          @select="run(command.name)"
        >
          <span class="flex min-w-0 flex-col gap-0.5 break-words"
            ><strong>/{{ command.name }}</strong
            ><small class="text-muted-foreground">{{ describe(command) }}</small></span
          >
          <Badge variant="outline">{{ command.source }}</Badge>
        </CommandItem>
      </CommandGroup>
    </CommandList>
    <footer class="flex items-center justify-end gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
      <Kbd>Esc</Kbd>{{ t("palette.close") }}
    </footer>
  </CommandDialog>
</template>
