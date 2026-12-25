<script setup lang="ts">
import ActionHint from "@/components/ActionHint.vue";
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from "@/components/ui/tooltip";
import {
  ChevronDown,
  Folder,
  MessageSquare,
  MonitorUp,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Unplug,
} from "@lucide/vue";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useLayoutStore } from "../../stores/layout";
import { useSettingsStore } from "../../stores/settings";
import { useWorkspaceStore } from "../../stores/workspace";
import { formatShortcut, shortcutBindings, type ShortcutId } from "../../../shared/shortcuts";
import { isMac } from "../../keyboard-shortcuts";

const emit = defineEmits<{
  pickProject: [];
  connectRemote: [];
  disconnectRemote: [];
  workspaceMenuOpenChange: [open: boolean];
}>();

const layout = useLayoutStore();
const settings = useSettingsStore();
const workspace = useWorkspaceStore();
const { t } = useI18n();
const workspaceMenuOpen = ref(false);
const sessionsCollapsed = computed(() =>
  layout.mode === "pixie" ? layout.pixieSessionCollapsed : layout.layout.collapsed.navigator,
);
const navigatorAction = computed(() =>
  sessionsCollapsed.value ? "titlebar.expandNavigator" : "titlebar.collapseNavigator",
);
let handingOff = false;
watch(
  workspaceMenuOpen,
  (open) => {
    if (open) handingOff = false;
    emit("workspaceMenuOpenChange", open);
  },
  { flush: "sync" },
);
onBeforeUnmount(() => {
  if (workspaceMenuOpen.value) emit("workspaceMenuOpenChange", false);
});
function closeAutoFocus(event: Event) {
  if (handingOff) event.preventDefault();
}
function closeMenuOnEscape(event: KeyboardEvent) {
  if (!workspaceMenuOpen.value) return;
  event.stopPropagation();
  workspaceMenuOpen.value = false;
}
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
  handingOff = true;
  workspaceMenuOpen.value = false;
  emit("pickProject");
}

function chooseRemote() {
  handingOff = true;
  workspaceMenuOpen.value = false;
  emit("connectRemote");
}

function disconnectRemote() {
  handingOff = true;
  workspaceMenuOpen.value = false;
  emit("disconnectRemote");
}
</script>

<template>
  <TooltipProvider :delay-duration="250" ignore-non-keyboard-focus
    ><header class="app-titlebar" @keydown.esc="closeMenuOnEscape">
      <div class="app-titlebar-side app-titlebar-left">
        <span class="window-controls-spacer left" />
        <span class="app-titlebar-brand"><img :src="logoSrc" alt="" /></span>
        <Tooltip v-if="layout.screen === 'workbench'"
          ><TooltipTrigger as-child
            ><Button
              :data-action="
                layout.mode === 'canvas'
                  ? 'navigator-panel'
                  : sessionsCollapsed
                    ? 'pixie-expand-sessions'
                    : 'pixie-collapse-sessions'
              "
              class="ml-1.5"
              variant="ghost"
              size="icon"
              :disabled="!layout.hydrated"
              :aria-label="t(navigatorAction)"
              :aria-expanded="!sessionsCollapsed"
              :aria-controls="layout.mode === 'pixie' ? 'pixie-session-panel' : 'navigator-panel'"
              @click="layout.toggleSessionPanel()"
            >
              <PanelLeftOpen v-if="sessionsCollapsed" data-icon="inline-start" />
              <PanelLeftClose v-else data-icon="inline-start" /> </Button></TooltipTrigger
          ><TooltipContent side="bottom" :side-offset="5" :collision-padding="8">{{
            shortcutTitle(navigatorAction, "navigator")
          }}</TooltipContent></Tooltip
        >
      </div>

      <div class="app-titlebar-workspace">
        <DropdownMenu v-model:open="workspaceMenuOpen" :modal="false">
          <DropdownMenuTrigger as-child
            ><ActionHint
              show-on-focus
              side="bottom"
              :description="workspaceMenuOpen ? undefined : workspace.project?.path"
              ><Button
                variant="ghost"
                size="sm"
                class="app-titlebar-project"
                data-action="workspace-picker"
                type="button"
              >
                <Folder data-icon="inline-start" />
                <span>{{ workspace.project?.name ?? t("titlebar.chooseWorkspace") }}</span>
                <em v-if="workspace.project?.remote?.kind === 'wsl'">WSL · {{ workspace.project.remote.distro }}</em>
                <em v-else-if="workspace.project?.remote?.kind === 'ssh'">SSH · {{ workspace.project.remote.host }}</em>
                <ChevronDown data-icon="inline-end" class="app-titlebar-project-chevron" /> </Button></ActionHint
          ></DropdownMenuTrigger>
          <DropdownMenuContent
            data-workspace-picker
            @close-auto-focus="closeAutoFocus"
            @keydown.esc="closeMenuOnEscape"
            align="center"
            :side-offset="8"
            :collision-padding="12"
            class="w-[min(390px,calc(100vw-24px))]"
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel class="flex items-center gap-2.5 p-3">
                <Folder class="shrink-0" />
                <span class="flex min-w-0 flex-col gap-1">
                  <strong class="truncate text-foreground">{{
                    workspace.project?.name ?? t("titlebar.noWorkspace")
                  }}</strong>
                  <span class="truncate">{{ workspace.project?.path ?? t("titlebar.chooseHint") }}</span>
                </span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-action="open-local-project"
                :text-value="t('titlebar.localFolder')"
                class="items-start gap-2.5 p-3"
                @select="chooseLocal"
              >
                <Folder />
                <span class="flex min-w-0 flex-col gap-1"
                  ><strong>{{ t("titlebar.localFolder") }}</strong
                  ><small class="text-muted-foreground">{{ t("titlebar.localFolderHint") }}</small></span
                >
              </DropdownMenuItem>
              <DropdownMenuItem
                data-action="connect-wsl"
                :text-value="t(workspace.project?.remote ? 'titlebar.changeRemote' : 'titlebar.remoteWorkspace')"
                class="items-start gap-2.5 p-3"
                @select="chooseRemote"
              >
                <MonitorUp />
                <span class="flex min-w-0 flex-col gap-1"
                  ><strong>{{
                    workspace.project?.remote ? t("titlebar.changeRemote") : t("titlebar.remoteWorkspace")
                  }}</strong
                  ><small class="text-muted-foreground">{{ t("titlebar.remoteHint") }}</small></span
                >
              </DropdownMenuItem>
              <DropdownMenuItem
                v-if="workspace.project?.remote"
                data-action="disconnect-wsl"
                variant="destructive"
                class="gap-2.5 p-3"
                @select="disconnectRemote"
              >
                <Unplug />{{ t("titlebar.disconnect", { kind: workspace.project.remote.kind.toUpperCase() }) }}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div class="app-titlebar-side app-titlebar-right">
        <template v-if="layout.screen === 'workbench'">
          <Tooltip v-if="layout.mode === 'canvas' || layout.pixiePreviewOpen"
            ><TooltipTrigger as-child
              ><Button
                data-action="chat-panel"
                variant="ghost"
                size="icon"
                :aria-label="t('titlebar.toggleBranchContext')"
                :aria-expanded="!layout.chatCollapsed"
                @click="layout.toggle('chat')"
              >
                <MessageSquare data-icon="inline-start" /> </Button></TooltipTrigger
            ><TooltipContent side="bottom" :side-offset="5" :collision-padding="8">{{
              t("titlebar.toggleBranchContext")
            }}</TooltipContent></Tooltip
          >
          <Tooltip
            ><TooltipTrigger as-child
              ><Button
                data-action="tool-panel"
                variant="ghost"
                size="icon"
                :aria-label="shortcutTitle('titlebar.toggleTools', 'tools')"
                :aria-expanded="!layout.layout.collapsed.content"
                @click="layout.toggle('content')"
              >
                <PanelRight data-icon="inline-start" /> </Button></TooltipTrigger
            ><TooltipContent side="bottom" :side-offset="5" :collision-padding="8">{{
              shortcutTitle("titlebar.toggleTools", "tools")
            }}</TooltipContent></Tooltip
          >
        </template>
        <span class="window-controls-spacer right" />
      </div></header
  ></TooltipProvider>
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
.app-titlebar-side > button[aria-expanded="true"] {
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
</style>
