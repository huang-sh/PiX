<script setup lang="ts">
import { ChevronDown, Folder, MessageSquare, MonitorUp, PanelLeft, PanelRight, Unplug } from "@lucide/vue";
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import Button from "../../components/ui/Button.vue";
import GitBranchPicker from "../../components/GitBranchPicker.vue";
import { useLayoutStore } from "../../stores/layout";
import { useSettingsStore } from "../../stores/settings";
import { useWorkspaceStore } from "../../stores/workspace";
import { formatShortcut, shortcutBindings, type ShortcutId } from "../../../shared/shortcuts";
import { isMac } from "../../keyboard-shortcuts";

const emit = defineEmits<{ pickProject: []; connectRemote: []; disconnectRemote: [] }>();

const layout = useLayoutStore();
const settings = useSettingsStore();
const workspace = useWorkspaceStore();
const { t } = useI18n();
const workspaceMenuOpen = ref(false);
// Runtime binding (not a static src, which transformAssetUrls would compile):
// relative to the document URL, so the logo also loads over the built page's
// file:// base where an absolute /icon.png would point at the drive root.
const logoSrc = "icon.png";
function shortcutTitle(label: string, id: ShortcutId) {
  const keys = shortcutBindings(id, settings.settings?.app.keyboardShortcuts)
    .map((binding) => formatShortcut(binding, isMac()))
    .join(" / ");
  return keys ? `${t(label)} (${keys})` : t(label);
}

function chooseLocal() {
  workspaceMenuOpen.value = false;
  emit("pickProject");
}

function chooseRemote() {
  workspaceMenuOpen.value = false;
  emit("connectRemote");
}

function disconnectRemote() {
  workspaceMenuOpen.value = false;
  emit("disconnectRemote");
}
</script>

<template>
  <header class="app-titlebar">
    <div class="app-titlebar-side app-titlebar-left">
      <span class="window-controls-spacer left" />
      <span class="app-titlebar-brand"><img :src="logoSrc" alt="" /></span>
    </div>

    <div class="app-titlebar-workspace">
      <button
        class="app-titlebar-project"
        data-action="workspace-picker"
        type="button"
        :title="workspace.project?.path"
        :aria-expanded="workspaceMenuOpen"
        @click="workspaceMenuOpen = !workspaceMenuOpen"
      >
        <Folder :size="16" />
        <span>{{ workspace.project?.name ?? t("titlebar.chooseWorkspace") }}</span>
        <em v-if="workspace.project?.remote?.kind === 'wsl'">WSL · {{ workspace.project.remote.distro }}</em>
        <em v-else-if="workspace.project?.remote?.kind === 'ssh'">SSH · {{ workspace.project.remote.host }}</em>
        <ChevronDown class="app-titlebar-project-chevron" :size="14" />
      </button>

      <button
        v-if="workspaceMenuOpen"
        class="workspace-picker-backdrop"
        type="button"
        :aria-label="t('titlebar.closeMenu')"
        @click="workspaceMenuOpen = false"
      />
      <div v-if="workspaceMenuOpen" class="workspace-picker" data-workspace-picker role="menu">
        <div class="workspace-picker-current">
          <Folder :size="18" />
          <div>
            <strong>{{ workspace.project?.name ?? t("titlebar.noWorkspace") }}</strong>
            <span>{{ workspace.project?.path ?? t("titlebar.chooseHint") }}</span>
          </div>
        </div>
        <div class="workspace-picker-options">
          <button data-action="open-local-project" type="button" role="menuitem" @click="chooseLocal">
            <Folder :size="18" />
            <span
              ><strong>{{ t("titlebar.localFolder") }}</strong
              ><small>{{ t("titlebar.localFolderHint") }}</small></span
            >
          </button>
          <button data-action="connect-wsl" type="button" role="menuitem" @click="chooseRemote">
            <MonitorUp :size="18" />
            <span
              ><strong>{{
                workspace.project?.remote ? t("titlebar.changeRemote") : t("titlebar.remoteWorkspace")
              }}</strong
              ><small>{{ t("titlebar.remoteHint") }}</small></span
            >
          </button>
        </div>
        <button
          v-if="workspace.project?.remote"
          class="workspace-picker-disconnect"
          data-action="disconnect-wsl"
          type="button"
          role="menuitem"
          @click="disconnectRemote"
        >
          <Unplug :size="16" />
          {{ t("titlebar.disconnect", { kind: workspace.project.remote.kind.toUpperCase() }) }}
        </button>
      </div>
    </div>

    <div class="app-titlebar-side app-titlebar-right">
      <template v-if="layout.screen === 'workbench'">
        <GitBranchPicker />
        <Button
          v-if="layout.mode === 'canvas'"
          data-action="navigator-panel"
          :class="!layout.layout.collapsed.navigator ? 'active' : ''"
          variant="ghost"
          size="icon"
          :disabled="!layout.hydrated"
          :title="shortcutTitle('titlebar.toggleNavigator', 'navigator')"
          :aria-label="t('titlebar.toggleNavigator')"
          :aria-expanded="!layout.layout.collapsed.navigator"
          aria-controls="navigator-panel"
          @click="layout.toggle('navigator')"
        >
          <PanelLeft :size="17" />
        </Button>
        <Button
          v-if="layout.mode === 'canvas' || layout.pixiePreviewOpen"
          data-action="chat-panel"
          :class="!layout.chatCollapsed ? 'active' : ''"
          variant="ghost"
          size="icon"
          :title="t('titlebar.toggleBranchContext')"
          :aria-expanded="!layout.chatCollapsed"
          @click="layout.toggle('chat')"
        >
          <MessageSquare :size="17" />
        </Button>
        <Button
          data-action="tool-panel"
          :class="!layout.layout.collapsed.content ? 'active' : ''"
          variant="ghost"
          size="icon"
          :title="shortcutTitle('titlebar.toggleTools', 'tools')"
          :aria-expanded="!layout.layout.collapsed.content"
          @click="layout.toggle('content')"
        >
          <PanelRight :size="17" />
        </Button>
      </template>
      <span class="window-controls-spacer right" />
    </div>
  </header>
</template>

<style scoped>
.app-titlebar-side {
  display: flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  height: 100%;
}
.app-titlebar-left {
  justify-content: flex-start;
}
.app-titlebar-right {
  justify-content: flex-end;
}
.app-titlebar-side > button.active {
  background: var(--muted-surface);
  color: var(--text);
}
.app-titlebar-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: 3px;
}
.app-titlebar-brand img {
  width: 25px;
  height: 25px;
  object-fit: contain;
}
.app-titlebar-workspace {
  position: relative;
  min-width: 0;
  width: 100%;
  -webkit-app-region: no-drag;
}
.app-titlebar-project {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 13px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: color-mix(in srgb, var(--surface) 75%, transparent);
}
.app-titlebar-project:hover {
  background: var(--surface);
}
.app-titlebar-project span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.app-titlebar-project em {
  flex: 0 0 auto;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-size: var(--font-size-caption);
  font-style: normal;
  font-weight: 700;
}
.app-titlebar-project-chevron {
  flex: 0 0 auto;
  color: var(--faint);
  transition: transform 160ms ease;
}
.app-titlebar-project[aria-expanded="true"] .app-titlebar-project-chevron {
  transform: rotate(180deg);
}
.workspace-picker-backdrop {
  position: fixed;
  z-index: 1;
  inset: 40px 0 0;
  width: 100vw;
  height: calc(100vh - 40px);
  padding: 0;
  border: 0;
  background: transparent;
  cursor: default;
}
.workspace-picker {
  position: absolute;
  z-index: 2;
  top: 35px;
  left: 50%;
  width: min(390px, calc(100vw - 24px));
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  box-shadow: var(--shadow);
  transform: translateX(-50%);
  animation: workspace-picker-in 150ms cubic-bezier(0.22, 1, 0.36, 1);
}
.workspace-picker-current {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 10px 11px 12px;
  border-bottom: 1px solid var(--border);
}
.workspace-picker-current > svg {
  flex: 0 0 auto;
  color: var(--accent-strong);
}
.workspace-picker-current div,
.workspace-picker-options button span {
  display: flex;
  flex-direction: column;
  min-width: 0;
  text-align: left;
}
.workspace-picker-current strong,
.workspace-picker-current span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.workspace-picker-current strong {
  font-size: var(--font-size-ui);
}
.workspace-picker-current span {
  margin-top: 2px;
  color: var(--faint);
  font-size: var(--font-size-caption);
}
.workspace-picker-options {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 7px;
  padding-top: 8px;
}
.workspace-picker-options button {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  min-width: 0;
  padding: 11px;
  border: 1px solid transparent;
  border-radius: 9px;
  background: var(--surface-subtle);
}
.workspace-picker-options button:hover {
  border-color: var(--border-strong);
  background: var(--muted-surface);
}
.workspace-picker-options button > svg {
  flex: 0 0 auto;
  margin-top: 1px;
}
.workspace-picker-options strong {
  font-size: var(--font-size-small);
}
.workspace-picker-options small {
  margin-top: 4px;
  color: var(--faint);
  font-size: var(--font-size-caption);
  line-height: 1.35;
}
.workspace-picker-disconnect {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  margin-top: 8px;
  padding: 8px 11px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--faint);
  font-size: var(--font-size-caption);
}
.workspace-picker-disconnect:hover {
  background: color-mix(in srgb, var(--danger) 10%, var(--surface));
  color: var(--danger);
}
@keyframes workspace-picker-in {
  from {
    opacity: 0;
    transform: translate(-50%, -5px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translate(-50%, 0) scale(1);
  }
}
</style>
