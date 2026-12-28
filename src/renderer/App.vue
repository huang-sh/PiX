<script setup lang="ts">
import { Progress } from "@/components/ui/progress";
import MetadataHint from "./components/MetadataHint.vue";
import {
  AlertDialog,
  AlertDialogHeader,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Alert } from "@/components/ui/alert";
import { X } from "@lucide/vue";
import { Toaster } from "@/components/ui/sonner";
import { toast } from "vue-sonner";
import "vue-sonner/style.css";
import { h, watch, nextTick, onBeforeUnmount, onMounted, provide, ref } from "vue";
import { useI18n } from "vue-i18n";
import { i18n } from "./i18n";
import type { ProjectGroup, SessionSummary } from "../shared/types";
import { desktop } from "./api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import CommandPalette from "./features/commands/CommandPalette.vue";
import { createRunCommand } from "./features/commands/runCommand";
import { runCommandKey } from "./composables/useRunCommand";
import { useDesktopEvents } from "./composables/useDesktopEvents";
import { revealWorkbenchKey } from "./lib/workbench-navigation";
import PixieSprite from "./features/pixie/PixieSprite.vue";
import ImagePreview from "./components/ImagePreview.vue";
import ExtensionDialogHost from "./components/ExtensionDialogHost.vue";
import SettingsPage from "./features/settings/SettingsPage.vue";
import { shortcutForEvent, shortcutsBlocked } from "./keyboard-shortcuts";
import ActivityBar from "./features/workbench/ActivityBar.vue";
import AppTitlebar from "./features/workbench/AppTitlebar.vue";
import WelcomeScreen from "./features/workbench/WelcomeScreen.vue";
import HostRecovery from "./features/workbench/HostRecovery.vue";
import WslConnectDialog from "./features/workbench/WslConnectDialog.vue";
import Workbench from "./features/workbench/Workbench.vue";
import { useLayoutStore } from "./stores/layout";
import { useNoticeStore } from "./stores/notice";
import { useSettingsStore } from "./stores/settings";
import { conversationTitle, usePixieStore } from "./stores/pixie";
import {
  handleHistoryKeys,
  history,
  historyEnabled,
  HistoryButton,
  HistoryPanel,
  togglePanel,
} from "./experimental/history";
import { useSessionStore } from "./stores/session";
import { useWorkspaceStore } from "./stores/workspace";

import { useWorkspaceConnection } from "./features/workbench/use-workspace-connection";

const {
  wslOpen,
  wslBusy,
  wslError,
  remoteStages,
  remoteDisconnected,
  remoteReconnecting,
  remoteDisconnectNotice,
  wslDistributions,
  wslNamesLoading,
  sshHosts,
  sshLoading,
  remoteBrowseRoot,
  remoteDirectories,
  remoteDirectoryBusy,
  hostRecovery,
  hostBusy,
  bootstrap,
  restartHost,
  pickProject,
  openRemote,
  probeWslHomes,
  connectSsh,
  connectWsl,
  draftRemoteDirectory,
  browseRemoteDirectory,
  openRemoteDirectory,
  resetRemoteConnection,
  closeRemoteDialog,
  disconnectRemote,
  activateProject,
  reconnectRemote,
  connectionEvent,
  invalidateHostStatus,
} = useWorkspaceConnection();
const settingsPage = ref<InstanceType<typeof SettingsPage>>();
const workspaceMenuOpen = ref(false);
function closeSettings() {
  return settingsPage.value?.close() ?? Promise.resolve(false);
}
const session = useSessionStore();
const workspace = useWorkspaceStore();
const layout = useLayoutStore();
const notice = useNoticeStore();
watch(
  () => notice.notice,
  (item, _, cleanup) => {
    if (!item) return;
    const id = toast(
      () =>
        h(
          Button,
          {
            type: "button",
            variant: "outline",
            class: [
              "toast",
              item.level,
              "w-full h-auto max-h-[60vh] overflow-y-auto justify-between gap-3 px-3 py-2.5 text-left whitespace-pre-wrap [overflow-wrap:anywhere]",
            ],
            role: item.level === "error" ? "alert" : "status",
            onClick: () => notice.dismissNotice(),
          },
          () => [item.message, h(X, { "aria-hidden": true, class: "size-4 text-muted-foreground" })],
        ),
      {
        duration: Infinity,
        classes: { content: "w-full min-w-0" },
        style: { padding: "0", border: "0" },
        onDismiss: () => {
          if (notice.notice === item) notice.dismissNotice();
        },
      },
    );
    cleanup(() => toast.dismiss(id));
  },
  { flush: "post" },
);
watch(
  () => historyEnabled.value && history.toast,
  (message, _, cleanup) => {
    if (!message) return;
    const id = toast(message, { position: "bottom-left", duration: Infinity });
    cleanup(() => toast.dismiss(id));
  },
  { flush: "post" },
);
const settings = useSettingsStore();
async function revealWorkbench() {
  return layout.screen !== "settings" || (await closeSettings());
}
provide(revealWorkbenchKey, revealWorkbench);
async function activatePixie() {
  if (layout.screen === "settings") {
    if (await revealWorkbench()) pixie.show();
  } else pixie.activate();
}
const pixie = usePixieStore();
const { t } = useI18n();
let unsubscribe: (() => void) | undefined;
const renameOpen = ref(false);
const renameName = ref("");
const renameInput = ref<InstanceType<typeof Input>>();
// The dialog renames for whichever list asked for it.
let renameApply: ((name: string) => Promise<void>) | undefined;
const compactOpen = ref(false);
const compactInstructions = ref("");
const compactBusy = ref(false);
const deleteOpen = ref(false);
const deleteTarget = ref<{ path: string; name: string; remove: () => Promise<void> } | null>(null);
// macOS keeps a small titlebar inset when fullscreen hides the traffic lights
// and has no right-side window controls (see .platform-darwin in styles/shell.css).
const isDarwin = /Macintosh/i.test(navigator.userAgent);

async function inProject(record: ProjectGroup, action: () => Promise<void>) {
  const request =
    record.id === session.activeProjectId && record.connected ? session.viewRequest : ++session.viewRequest;
  if (!(await activateProject(record, request)) || request !== session.viewRequest) return;
  try {
    await action();
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  }
}
const { onEvent, updateNotice, openDelegation } = useDesktopEvents({ inProject, connectionEvent });

async function createProjectSession(record: ProjectGroup) {
  await inProject(record, () => session.create());
}

async function openProjectSession(record: ProjectGroup, path: string) {
  await inProject(record, () => session.open(path));
}

async function renameProjectSession(record: ProjectGroup, path: string, current: string) {
  await inProject(record, () => requestRename(path, current));
}

function renameConversation(path: string, current: string) {
  return requestRename(path, current, (name) => pixie.renameSession(path, name));
}

async function removeProjectSession(record: ProjectGroup, path: string) {
  const item = record.sessions.find((session) => session.path === path);
  await confirmRemoval(path, item?.name || item?.firstMessage || path, () =>
    inProject(record, () => session.remove(path, true)),
  );
}

async function removeConversation(row: SessionSummary) {
  const { path, deleteToken } = row;
  if (!deleteToken) return;
  const view = session.viewRequest;
  await confirmRemoval(path, conversationTitle(row, t("pixie.untitledConversation")), async () => {
    if (session.viewRequest !== view) return;
    try {
      await pixie.deleteSession(path, deleteToken);
    } catch (error) {
      notice.showNotice(error instanceof Error ? error.message : String(error), "error");
    }
  });
}

/** The in-app dialog replaces the native OS prompt; deleting without any
 * confirmation remains reserved for users who turned the setting off. */
async function confirmRemoval(path: string, name: string, remove: () => Promise<void>) {
  if (deleteOpen.value) return;
  if (!settings.settings?.app.confirmDestructiveActions) {
    await remove();
    return;
  }
  deleteTarget.value = { path, name, remove };
  deleteOpen.value = true;
}

watch(deleteOpen, (open) => {
  if (!open) deleteTarget.value = null;
});

async function submitDelete() {
  const target = deleteTarget.value;
  if (!target) return;
  deleteOpen.value = false;
  deleteTarget.value = null;
  await target.remove();
}

async function forgetProject(record: ProjectGroup) {
  try {
    await session.forgetProject(record.id);
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  }
}

async function requestRename(path: string, current: string, apply = (name: string) => session.rename(path, name)) {
  renameApply = apply;
  renameName.value = current;
  renameOpen.value = true;
  await nextTick();
  renameInput.value?.$el.focus();
  renameInput.value?.$el.select();
}

async function submitRename() {
  const name = renameName.value.trim();
  if (!name) return;
  try {
    await renameApply?.(name);
    renameOpen.value = false;
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  }
}

async function submitCompact() {
  if (compactBusy.value) return;
  compactBusy.value = true;
  try {
    await session.control({ action: "compact", instructions: compactInstructions.value.trim() || undefined });
    compactOpen.value = false;
    notice.showNotice(t("notice.contextCompacted"));
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  } finally {
    compactBusy.value = false;
  }
}

const { runCommand, openSettings } = createRunCommand({
  requestRename,
  closeSettings,
  requestCompact: () => {
    compactInstructions.value = "";
    compactOpen.value = true;
  },
});
provide(runCommandKey, runCommand);

async function skipUpdate() {
  const version = updateNotice.value?.version;
  updateNotice.value = null;
  if (!version) return;
  try {
    await settings.update("app", { updateSkippedVersion: version });
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  }
}

function openReleaseNotes() {
  const url = updateNotice.value?.url;
  if (!url) return;
  void desktop.invoke("app.openExternal", { url }).catch(() => {});
}

function keydown(event: KeyboardEvent) {
  if (hostRecovery.value) return;
  if (shortcutsBlocked(event)) return;
  if (handleHistoryKeys(event)) return;
  const action = shortcutForEvent(event, settings.settings?.app.keyboardShortcuts);
  // The graph owns label editing and its selected-node / writable-branch guards.
  if (action === "editLabel") return;
  // A disabled experimental module's shortcut must fall through untouched, not
  // be preventDefault-ed into silence.
  if (action === "history" && !historyEnabled.value) return;
  if (action) {
    event.preventDefault();
    switch (action) {
      case "pixie":
        void activatePixie();
        break;
      case "commands":
        layout.commandOpen = true;
        break;
      case "terminal":
        void layout.openTool("terminal");
        break;
      case "navigator":
        void layout.toggleSessionPanel();
        break;
      case "tools":
        void layout.toggle("content");
        break;
      case "settings":
        openSettings();
        break;
      case "history":
        togglePanel();
        break;
    }
  } else if (event.key === "Escape" && layout.screen === "settings") closeSettings();
}

onMounted(() => {
  unsubscribe = desktop.onEvent(onEvent);
  window.addEventListener("keydown", keydown);
  Object.assign(window, {
    __pixTest: {
      state: () =>
        JSON.parse(
          JSON.stringify({
            loading: session.loading,
            hostRecovery: hostRecovery.value,
            project: workspace.project,
            welcome: !workspace.project,
            sessions: session.sessions,
            current: session.current,
            commands: session.commands,
            focusedNode: session.focusedNode,
            windowAttempts: [...session.windowAttempts],
            layout: layout.layout,
            contentSection: layout.contentSection,
            contentTabs: layout.contentTabs,
            chatColumns: layout.chatColumns,
            remoteBrowseRoot: remoteBrowseRoot.value,
          }),
        ),
      openSession: session.open,
      renameSession: (path: string) => {
        const record = session.projects.find((item) => item.id === session.activeProjectId);
        if (!record) throw new Error("No active project");
        return renameProjectSession(record, path, "");
      },
      selectNode: session.selectNode,
      openChatColumn: layout.openChatColumn,
      closeChatColumn: layout.closeChatColumn,
      toggle: (panel: "navigator" | "chat" | "content") => layout.toggle(panel),
      settings: () => void (layout.screen = "settings"),
      // The gui test asserts that a hot update of any i18n domain file reaches
      // the dictionary the app is actually rendering from.
      messages: (locale: "en" | "zh-CN") => JSON.parse(JSON.stringify(i18n.global.getLocaleMessage(locale))),
    },
  });
  void bootstrap();
});

onBeforeUnmount(() => {
  invalidateHostStatus();
  unsubscribe?.();
  window.removeEventListener("keydown", keydown);
});
</script>

<template>
  <div class="app-frame" :class="{ 'platform-darwin': isDarwin }">
    <header v-if="hostRecovery" class="app-titlebar">
      <span class="window-controls-spacer left" /><span class="app-titlebar-name">PiX</span>
    </header>
    <AppTitlebar
      v-else
      @pick-project="pickProject"
      @connect-remote="openRemote"
      @disconnect-remote="disconnectRemote"
      @workspace-menu-open-change="workspaceMenuOpen = $event"
    />
    <div>
      <Alert v-if="updateNotice" class="update-banner" role="status">
        <span>{{ t("update.available", { version: updateNotice.version }) }}</span>
        <Button size="sm" data-action="update-release" variant="outline" @click="openReleaseNotes">
          {{ t("update.viewRelease") }}
        </Button>
        <Button size="sm" data-action="update-skip" variant="ghost" @click="skipUpdate">
          {{ t("update.skip") }}
        </Button>
      </Alert>
      <Alert variant="destructive" v-if="remoteDisconnected" class="remote-disconnected" role="alert">
        <span v-if="remoteReconnecting">{{ t("remote.reconnecting") }}</span>
        <span v-else>{{ remoteDisconnectNotice || t("remote.connectionLost") }}</span>
        <Button
          size="sm"
          data-action="remote-reconnect"
          variant="outline"
          :disabled="session.loading"
          @click="reconnectRemote"
        >
          {{ session.loading ? t("remote.connecting") : t("remote.reconnect") }}
        </Button>
      </Alert>
    </div>
    <div class="app-body" :inert="workspaceMenuOpen || undefined">
      <ActivityBar v-if="!hostRecovery" />
      <div class="app-content">
        <HostRecovery
          v-if="hostRecovery"
          :state="hostRecovery"
          :busy="hostBusy"
          @retry="bootstrap"
          @restart="restartHost"
          @logs="desktop.invoke('app.revealLogs')"
          @quit="desktop.invoke('app.quit')"
        />
        <div v-show="!hostRecovery" class="app-stage">
          <SettingsPage v-if="layout.screen === 'settings'" ref="settingsPage" />
          <KeepAlive>
            <Workbench
              v-if="layout.hydrated && layout.screen === 'workbench'"
              @pick-project="pickProject"
              @new-session="session.create"
              @activate-project="activateProject"
              @create-project-session="createProjectSession"
              @open-project-session="openProjectSession"
              @rename="renameProjectSession"
              @rename-conversation="renameConversation"
              @remove-project-session="removeProjectSession"
              @remove-conversation="removeConversation"
              @forget-project="forgetProject"
              @open-delegation="openDelegation"
            />
          </KeepAlive>
          <WelcomeScreen
            v-if="!layout.hydrated && layout.screen === 'workbench' && !workspace.project"
            @open-project="pickProject"
          />
        </div>
      </div>
    </div>
  </div>
  <MetadataHint /><CommandPalette @run="runCommand" />
  <PixieSprite />
  <ImagePreview />
  <ExtensionDialogHost />
  <Dialog v-if="renameOpen" :open="true" @update:open="!$event && (renameOpen = false)">
    <DialogContent :aria-describedby="undefined" as="form" size="sm" data-rename-dialog @submit.prevent="submitRename">
      <DialogHeader>
        <DialogTitle>{{ t("renameDialog.title") }}</DialogTitle>
      </DialogHeader>
      <div class="dialog-body">
        <Input ref="renameInput" v-model="renameName" data-session-name :aria-label="t('renameDialog.label')" />
      </div>
      <DialogFooter>
        <Button data-action="rename-cancel" type="button" variant="ghost" @click="renameOpen = false">{{
          t("common.cancel")
        }}</Button>
        <Button type="submit" :disabled="!renameName.trim()">{{ t("renameDialog.rename") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
  <Dialog v-if="compactOpen" :open="true" @update:open="!$event && !compactBusy && (compactOpen = false)">
    <DialogContent
      :aria-describedby="undefined"
      @interact-outside="compactBusy && $event.preventDefault()"
      as="form"
      size="sm"
      data-compact-dialog
      :close-disabled="compactBusy"
      @escape-key-down="compactBusy && $event.preventDefault()"
      @submit.prevent="submitCompact"
    >
      <DialogHeader>
        <DialogTitle>{{ t("command.compact") }}</DialogTitle>
      </DialogHeader>
      <div class="dialog-body">
        <Input
          v-model="compactInstructions"
          :placeholder="t('compactPrompt')"
          :aria-label="t('compactPrompt')"
          :disabled="compactBusy"
        />
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" :disabled="compactBusy" @click="compactOpen = false">{{
          t("common.cancel")
        }}</Button>
        <Button type="submit" :disabled="compactBusy">{{
          t(compactBusy ? "draft.working" : "command.compact")
        }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
  <AlertDialog v-if="deleteOpen" :open="true" @update:open="!$event && (deleteOpen = false)">
    <AlertDialogContent size="sm" data-delete-dialog>
      <AlertDialogHeader>
        <AlertDialogTitle>{{ t("deleteDialog.title") }}</AlertDialogTitle>
        <AlertDialogDescription class="wrap-anywhere">{{
          t("deleteDialog.body", { name: deleteTarget?.name ?? "" })
        }}</AlertDialogDescription>
      </AlertDialogHeader>
      <p v-if="deleteTarget" class="text-xs text-muted-foreground wrap-anywhere">{{ deleteTarget.path }}</p>
      <AlertDialogFooter>
        <AlertDialogCancel data-action="delete-cancel">{{ t("common.cancel") }}</AlertDialogCancel>
        <AlertDialogAction data-action="delete-confirm" type="button" variant="destructive" @click="submitDelete">{{
          t("deleteDialog.delete")
        }}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
  <WslConnectDialog
    :open="wslOpen"
    :distributions="wslDistributions"
    :distributions-loading="wslNamesLoading"
    :ssh-hosts="sshHosts"
    :ssh-loading="sshLoading"
    :connected-path="remoteBrowseRoot"
    :directories="remoteDirectories"
    :directory-busy="remoteDirectoryBusy"
    :busy="wslBusy"
    :error="wslError"
    :stages="remoteStages"
    @close="closeRemoteDialog"
    @back="resetRemoteConnection"
    @directory-draft="draftRemoteDirectory"
    @browse-directory="browseRemoteDirectory"
    @open-directory="openRemoteDirectory"
    @connect-wsl="connectWsl"
    @connect-ssh="connectSsh"
    @probe-wsl="probeWslHomes"
  />
  <Toaster :offset="14" />
  <HistoryPanel v-if="historyEnabled" />
  <HistoryButton v-if="historyEnabled" />
  <Progress
    v-if="session.loading"
    :model-value="null"
    :aria-label="t('remote.loading')"
    class="fixed inset-x-0 top-0 z-banner h-0.5"
  />
</template>

<style scoped>
.app-titlebar-name {
  justify-self: center;
}
.app-stage {
  display: contents;
}

:global(.toast.error) {
  border-color: var(--danger);
  background: var(--surface);
}
:global(.toast.warning) {
  border-color: var(--warn);
}
.update-banner,
.remote-disconnected {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 8px;
  padding: 4px 12px;
  border: 0;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  background: var(--accent-soft);
  font-size: var(--font-size-ui);
}
.remote-disconnected {
  border-color: var(--danger);
  background: var(--surface);
}
</style>
