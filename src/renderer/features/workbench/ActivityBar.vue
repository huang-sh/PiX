<script setup lang="ts">
import { ref } from "vue";
import { ContextMenuContent, ContextMenuItemIndicator, ContextMenuPortal, ContextMenuRadioGroup, ContextMenuRadioItem, ContextMenuRoot, ContextMenuTrigger } from "reka-ui";
import { Check, FolderGit2, Settings, Sparkles } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { useLayoutStore } from "../../stores/layout";
import { usePixieStore } from "../../stores/pixie";
import { useRevealWorkbench } from "../../lib/workbench-navigation";

const emit = defineEmits<{ sessions: [] }>();
const layout = useLayoutStore();
const pixie = usePixieStore();
const revealWorkbench = useRevealWorkbench();
const { t } = useI18n();
const menuOpen = ref(false);
function toggleSettings() {
  if (layout.screen === "settings") void revealWorkbench();
  else layout.screen = "settings";
}
function setDisplayMode(mode: unknown) {
  if (mode !== "pinned" && mode !== "auto-hide") return;
  void layout.setActivityBarPinned(mode === "pinned");
}
async function togglePixie() {
  if (layout.screen === "settings") {
    if (await revealWorkbench()) pixie.show();
  } else if (pixie.visible) pixie.hide();
  else pixie.show();
}
</script>

<template>
  <ContextMenuRoot @update:open="menuOpen = $event">
    <ContextMenuTrigger as-child>
      <div class="activity-bar-shell" :class="{ 'auto-hide': layout.layout.activityBarPinned === false, 'menu-open': menuOpen }">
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
            @click="toggleSettings"
          >
            <Settings :size="22" />
          </button>
        </nav>
      </div>
    </ContextMenuTrigger>
    <ContextMenuPortal>
      <ContextMenuContent class="menu-content" data-activity-menu :side-offset="5">
        <ContextMenuRadioGroup :model-value="layout.layout.activityBarPinned === false ? 'auto-hide' : 'pinned'" @update:model-value="setDisplayMode">
          <ContextMenuRadioItem v-for="mode in ['pinned', 'auto-hide']" :key="mode" :value="mode" class="menu-item" :disabled="!layout.hydrated">
            <span class="activity-menu-check"><ContextMenuItemIndicator><Check :size="16" /></ContextMenuItemIndicator></span>
            {{ t(mode === 'pinned' ? 'activity.pin' : 'activity.autoHide') }}
          </ContextMenuRadioItem>
        </ContextMenuRadioGroup>
      </ContextMenuContent>
    </ContextMenuPortal>
  </ContextMenuRoot>
</template>
