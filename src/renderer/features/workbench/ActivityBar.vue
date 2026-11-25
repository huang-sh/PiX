<script setup lang="ts">
import { ref } from "vue";
import { ContextMenuContent, ContextMenuItemIndicator, ContextMenuPortal, ContextMenuRadioGroup, ContextMenuRadioItem, ContextMenuRoot, ContextMenuTrigger } from "reka-ui";
import { Check, Network, Settings, Sparkles } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { useLayoutStore } from "../../stores/layout";
import { usePixieStore } from "../../stores/pixie";
import { useRevealWorkbench } from "../../lib/workbench-navigation";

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
async function selectMode(mode: "canvas" | "pixie") {
  if (!await revealWorkbench()) return;
  if (mode === "pixie") pixie.show();
  else pixie.hide();
}
</script>

<template>
  <ContextMenuRoot @update:open="menuOpen = $event">
    <ContextMenuTrigger as-child>
      <div class="activity-bar-shell" :class="{ 'auto-hide': layout.layout.activityBarPinned === false, 'menu-open': menuOpen }">
        <nav class="activity-bar" :aria-label="t('activity.label')">
          <button
            type="button"
            class="activity-button"
            :class="{ active: layout.screen === 'workbench' && pixie.visible }"
            data-action="activity-pixie"
            :title="t('activity.pixie')"
            :aria-label="t('activity.pixie')"
            :aria-pressed="layout.screen === 'workbench' && pixie.visible"
            aria-controls="pixie-session-panel pixie-chat-panel"
            :disabled="!layout.hydrated"
            @click="selectMode('pixie')"
          >
            <Sparkles :size="22" />
          </button>
          <button
            type="button"
            class="activity-button"
            data-action="activity-canvas"
            :class="{ active: layout.screen === 'workbench' && layout.mode === 'canvas' }"
            :title="t('activity.canvas')"
            :aria-label="t('activity.canvas')"
            :aria-pressed="layout.screen === 'workbench' && layout.mode === 'canvas'"
            aria-controls="graph-panel"
            :disabled="!layout.hydrated"
            @click="selectMode('canvas')"
          >
            <Network :size="22" />
          </button>
          <div class="activity-spacer" />
          <button
            type="button"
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
