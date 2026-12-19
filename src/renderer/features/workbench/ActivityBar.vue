<script setup lang="ts">
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { ref } from "vue";
import {
  ContextMenuContent,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenu,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Network, Settings, Sparkles } from "@lucide/vue";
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
  if (!(await revealWorkbench())) return;
  if (mode === "pixie") pixie.show();
  else pixie.hide();
}
</script>

<template>
  <TooltipProvider :delay-duration="400"
    ><ContextMenu @update:open="menuOpen = $event">
      <ContextMenuTrigger as-child>
        <div
          class="activity-bar-shell"
          :class="{ 'auto-hide': layout.layout.activityBarPinned === false, 'menu-open': menuOpen }"
        >
          <nav class="activity-bar" :aria-label="t('activity.label')">
            <Tooltip
              ><TooltipTrigger as-child
                ><Button
                  variant="ghost"
                  size="icon-lg"
                  type="button"
                  class="activity-button size-[40px] focus-ring-inside"
                  data-action="activity-pixie"
                  :aria-label="t('activity.pixie')"
                  :aria-pressed="layout.screen === 'workbench' && pixie.visible"
                  aria-controls="pixie-session-panel pixie-chat-panel"
                  :disabled="!layout.hydrated"
                  @click="selectMode('pixie')"
                >
                  <Sparkles data-icon="inline-start" /> </Button></TooltipTrigger
              ><TooltipContent side="right" :side-offset="8">{{ t("activity.pixie") }}</TooltipContent></Tooltip
            >
            <Tooltip
              ><TooltipTrigger as-child
                ><Button
                  variant="ghost"
                  size="icon-lg"
                  type="button"
                  class="activity-button size-[40px] focus-ring-inside"
                  data-action="activity-canvas"
                  :aria-label="t('activity.canvas')"
                  :aria-pressed="layout.screen === 'workbench' && layout.mode === 'canvas'"
                  aria-controls="graph-panel"
                  :disabled="!layout.hydrated"
                  @click="selectMode('canvas')"
                >
                  <Network data-icon="inline-start" /> </Button></TooltipTrigger
              ><TooltipContent side="right" :side-offset="8">{{ t("activity.canvas") }}</TooltipContent></Tooltip
            >
            <div class="activity-spacer" />
            <Tooltip
              ><TooltipTrigger as-child
                ><Button
                  variant="ghost"
                  size="icon-lg"
                  type="button"
                  class="activity-button size-[40px] focus-ring-inside"
                  data-action="activity-settings"
                  :aria-label="t('nav.settings')"
                  :aria-pressed="layout.screen === 'settings'"
                  :disabled="!layout.hydrated"
                  @click="toggleSettings"
                >
                  <Settings data-icon="inline-start" /> </Button></TooltipTrigger
              ><TooltipContent side="right" :side-offset="8">{{ t("nav.settings") }}</TooltipContent></Tooltip
            >
          </nav>
        </div>
      </ContextMenuTrigger>

      <ContextMenuContent data-activity-menu :side-offset="5">
        <ContextMenuRadioGroup
          :model-value="layout.layout.activityBarPinned === false ? 'auto-hide' : 'pinned'"
          @update:model-value="setDisplayMode"
        >
          <ContextMenuRadioItem
            v-for="mode in ['pinned', 'auto-hide']"
            :key="mode"
            :value="mode"
            :disabled="!layout.hydrated"
          >
            {{ t(mode === "pinned" ? "activity.pin" : "activity.autoHide") }}
          </ContextMenuRadioItem>
        </ContextMenuRadioGroup>
      </ContextMenuContent>
    </ContextMenu></TooltipProvider
  >
</template>

<style scoped>
.activity-bar-shell {
  z-index: 40;
  flex: 0 0 48px;
  display: flex;
}
.activity-bar-shell.auto-hide {
  position: absolute;
  inset: 0 auto 0 0;
  width: 4px;
}
.activity-bar-shell.auto-hide .activity-bar {
  transform: translateX(-100%);
  transition: transform 150ms ease;
}
.activity-bar-shell.auto-hide:is(:hover, :has(:focus-visible), .menu-open) {
  width: 48px;
}
.activity-bar-shell.auto-hide:is(:hover, :has(:focus-visible), .menu-open) .activity-bar {
  transform: translateX(0);
  box-shadow: var(--shadow);
}

@media (prefers-reduced-motion: reduce) {
  .activity-bar-shell.auto-hide .activity-bar {
    transition: none;
  }
}
.activity-bar {
  display: flex;
  flex: 0 0 48px;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 8px 0;
  border-right: 1px solid var(--border);
  background: var(--navigator);
}
.activity-button[aria-pressed="true"] {
  color: var(--accent-strong);
  background: var(--accent-soft);
}
.activity-spacer {
  flex: 1;
}
</style>
