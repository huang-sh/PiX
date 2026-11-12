<script setup lang="ts">
import { FolderGit2, Settings, Sparkles } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { useLayoutStore } from "../../stores/layout";
import { usePixieStore } from "../../stores/pixie";
import { useRevealWorkbench } from "../../lib/workbench-navigation";

const emit = defineEmits<{ sessions: []; settings: [] }>();
const layout = useLayoutStore();
const pixie = usePixieStore();
const revealWorkbench = useRevealWorkbench();
const { t } = useI18n();
async function togglePixie() {
  if (layout.screen === "settings") {
    if (await revealWorkbench()) pixie.show();
  } else if (pixie.visible) pixie.hide();
  else pixie.show();
}
</script>

<template>
  <nav class="activity-bar" :aria-label="t('activity.label')">
    <button
      class="activity-button"
      :class="{ active: layout.screen === 'workbench' && pixie.visible }"
      data-action="activity-pixie"
      :title="t('activity.pixie')"
      :aria-label="t('activity.pixie')"
      :aria-expanded="layout.screen === 'workbench' && pixie.visible"
      aria-controls="pixie-chat-panel"
      :disabled="!layout.hydrated"
      @click="togglePixie"
    >
      <Sparkles :size="22" />
    </button>
    <button
      class="activity-button"
      data-action="navigator-panel"
      :class="{ active: layout.screen === 'workbench' && !layout.layout.collapsed.navigator }"
      :title="t('nav.projects')"
      :aria-label="t('titlebar.toggleNavigator')"
      :aria-expanded="layout.screen === 'workbench' && !layout.layout.collapsed.navigator"
      aria-controls="navigator-panel"
      :disabled="!layout.hydrated"
      @click="emit('sessions')"
    >
      <FolderGit2 :size="22" />
      <span v-if="layout.layout.navigatorPinned" class="activity-pin" />
    </button>
    <div class="activity-spacer" />
    <button
      class="activity-button"
      data-action="activity-settings"
      :class="{ active: layout.screen === 'settings' }"
      :title="t('nav.settings')"
      :aria-label="t('nav.settings')"
      :aria-pressed="layout.screen === 'settings'"
      :disabled="!layout.hydrated"
      @click="emit('settings')"
    >
      <Settings :size="22" />
    </button>
  </nav>
</template>
