<script setup lang="ts">
import {
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from "reka-ui";
import { nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { i18n } from "./i18n";
import { sessionEventDecoder } from "../shared/session-updates";
import type {
  DelegationDestination,
  DesktopEvent,
  ProjectGroup,
} from "../shared/types";
import { desktop } from "./api";
import Button from "./components/ui/Button.vue";
import CommandPalette from "./features/commands/CommandPalette.vue";
import { createRunCommand, runCommandKey } from "./features/commands/runCommand";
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
import { usePixieStore } from "./stores/pixie";
import { useCanvasStore } from "./stores/canvas";
import { handleHistoryKeys, history, historyEnabled, HistoryButton, HistoryPanel, togglePanel } from "./experimental/history";
import { useSessionStore } from "./stores/session";
import { useWorkspaceStore } from "./stores/workspace";

import { useWorkspaceConnection } from "./features/workbench/use-workspace-connection";

const {
  wslOpen, wslBusy, wslError, remoteStages, remoteDisconnected,
  remoteReconnecting, remoteDisconnectNotice, wslDistributions, wslNamesLoading, sshHosts,
  sshLoading, remoteBrowseRoot, remoteDirectories, remoteDirectoryBusy, hostRecovery,
  hostBusy, bootstrap, restartHost, pickProject, openRemote,
  probeWslHomes, connectSsh, connectWsl, browseRemoteDirectory, openRemoteDirectory,
  resetRemoteConnection, closeRemoteDialog, disconnectRemote, activateProject, reconnectRemote,
  connectionEvent, invalidateHostStatus,
} = useWorkspaceConnection();
const settingsPage = ref<InstanceType<typeof SettingsPage>>();
function closeSettings() { return settingsPage.value?.close() ?? Promise.resolve(false); }
const session = useSessionStore();
const workspace = useWorkspaceStore();
const layout = useLayoutStore();
async function revealWorkbench() { return layout.screen !== "settings" || await closeSettings(); }
provide(revealWorkbenchKey, revealWorkbench);
async function activatePixie() {
  if (layout.screen === "settings") {
    if (await revealWorkbench()) pixie.show();
  } else pixie.activate();
}
const pixie = usePixieStore();
const canvas = useCanvasStore();
const pendingDelegation = shallowRef<{ conversationId: string; destination: DelegationDestination }>();
const { t } = useI18n();
let unsubscribe: (() => void) | undefined;
const renameOpen = ref(false);
const renamePath = ref("");
const renameName = ref("");
const renameInput = ref<HTMLInputElement>();
const compactOpen = ref(false);
const compactInstructions = ref("");
const compactBusy = ref(false);
const deleteOpen = ref(false);
const deleteTarget = ref<{ record: ProjectGroup; path: string; name: string } | null>(null);
const updateNotice = ref<{ version: string; url: string } | null>(null);
// macOS keeps a small titlebar inset when fullscreen hides the traffic lights
// and has no right-side window controls (see .platform-darwin in app.css).
const isDarwin = /Macintosh/i.test(navigator.userAgent);

async function inProject(record: ProjectGroup, action: () => Promise<void>) {
  const request = record.id === session.activeProjectId && record.connected
    ? session.viewRequest : ++session.viewRequest;
  if (!(await activateProject(record, request)) || request !== session.viewRequest) return;
  try {
    await action();
  } catch (error) {
    layout.showNotice(error instanceof Error ? error.message : String(error), "error");
  }
}

async function createProjectSession(record: ProjectGroup) {
  await inProject(record, () => session.create());
}

async function openProjectSession(record: ProjectGroup, path: string) {
  await inProject(record, () => session.open(path));
}

async function openDelegation(destination: DelegationDestination, follow = false) {
  if (!follow) pendingDelegation.value = undefined;
  const conversationId = pixie.snapshot?.session.id;
  const stillOnConversation = () => pixie.visible && layout.screen === "workbench" && pixie.snapshot?.session.id === conversationId;
  const record = session.projects.find(project => project.id === destination.projectId);
  if (!record) return layout.showNotice(t("pixie.missingProject"), "warning");
  await inProject(record, async () => {
    if (follow && !stillOnConversation()) return;
    if (session.loading || session.current?.session.path !== destination.sessionPath)
      await session.open(destination.sessionPath, undefined, true);
    await nextTick();
    if ((follow || pixie.visible) && !stillOnConversation()) return;
    if (session.activeProjectId !== record.id || session.current?.session.path !== destination.sessionPath) return;
    const current = session.current;
    const run = current?.graph?.runs.find(run => run.requestId === destination.taskId);
    const nodeId = destination.nodeId ?? (run?.requestNodeId !== undefined ? run.requestNodeId : run?.nodeId);
    const target = nodeId && current?.projection.nodes.some(node => node.id === nodeId) ? nodeId
      : run?.status === "running" && run.pending ? `pending:${run.runId}` : undefined;
    if (pixie.visible) {
      if (!layout.chatCollapsed) void layout.setCollapsed("chat", true);
      layout.setPixiePreviewOpen(true);
    }
    if (canvas.revealNode && target) await canvas.revealNode(target, layout.mode === "canvas");
    else if (!follow && nodeId) layout.showNotice(t("pixie.missingNode"), "warning");
  });
}

// Follow admissions for the open conversation once. Later progress and
// settlement update the canvas through its ordinary session event stream.
watch(() => {
  const pending = pendingDelegation.value;
  if (layout.screen !== "workbench" || !pixie.visible || !pending ||
    pixie.snapshot?.session.id !== pending.conversationId ||
    session.activeProjectId !== pending.destination.projectId ||
    !session.projects.some(project => project.id === pending.destination.projectId)) return;
  return pending;
}, pending => {
  if (!pending) return;
  pendingDelegation.value = undefined;
  void openDelegation(pending.destination, true);
}, { flush: "post" });

watch(() => pixie.snapshot?.session.id, (id, previous) => {
  if (previous && id !== previous && pendingDelegation.value?.conversationId === previous)
    pendingDelegation.value = undefined;
});
watch(() => session.activeProjectId, id => {
  if (pendingDelegation.value && pendingDelegation.value.destination.projectId !== id)
    pendingDelegation.value = undefined;
});

const visiblePixieConversation = () => pixie.visible && layout.screen === "workbench"
  ? pixie.snapshot?.session.id : undefined;
watch(visiblePixieConversation, conversationId => {
  if (conversationId) void pixie.loadTasks();
});

async function renameProjectSession(record: ProjectGroup, path: string, current: string) {
  await inProject(record, () => requestRename(path, current));
}

async function removeProjectSession(record: ProjectGroup, path: string) {
  const item = record.sessions.find((session) => session.path === path);
  const name = item?.name || item?.firstMessage || path;
  // The in-app dialog replaces the native OS prompt; deleting without any
  // confirmation remains reserved for users who turned the setting off.
  if (!layout.settings?.app.confirmDestructiveActions) {
    await inProject(record, () => session.remove(path, true));
    return;
  }
  deleteTarget.value = { record, path, name };
  deleteOpen.value = true;
}

async function submitDelete() {
  const target = deleteTarget.value;
  if (!target) return;
  deleteOpen.value = false;
  deleteTarget.value = null;
  await inProject(target.record, () => session.remove(target.path, true));
}

async function forgetProject(record: ProjectGroup) {
  try {
    await session.forgetProject(record.id);
  } catch (error) {
    layout.showNotice(error instanceof Error ? error.message : String(error), "error");
  }
}

async function requestRename(path: string, current: string) {
  renamePath.value = path;
  renameName.value = current;
  renameOpen.value = true;
  await nextTick();
  renameInput.value?.focus();
  renameInput.value?.select();
}

async function submitRename() {
  const name = renameName.value.trim();
  if (!name) return;
  try {
    await session.rename(renamePath.value, name);
    renameOpen.value = false;
  } catch (error) {
    layout.showNotice(error instanceof Error ? error.message : String(error), "error");
  }
}

async function submitCompact() {
  if (compactBusy.value) return;
  compactBusy.value = true;
  try {
    await session.control({ action: "compact", instructions: compactInstructions.value.trim() || undefined });
    compactOpen.value = false;
    layout.showNotice(t("notice.contextCompacted"));
  } catch (error) {
    layout.showNotice(error instanceof Error ? error.message : String(error), "error");
  } finally { compactBusy.value = false; }
}

const { runCommand, openSettings } = createRunCommand({ requestRename, closeSettings,
  requestCompact: () => { compactInstructions.value = ""; compactOpen.value = true; },
});
provide(runCommandKey, runCommand);

// The runtime flips available some time after the session opens (or reconnects);
// loadCommands at open-time races that transition and would stick empty.
watch(
  () => session.current?.runtime.available,
  (available, was) => {
    if (available && !was) void session.loadCommands();
  },
);

const decodeSessionEvent = sessionEventDecoder(() => desktop.invoke("session.snapshot"));
function onEvent(wireEvent: DesktopEvent) {
  if (wireEvent.type === "canvas.request") {
    const request = wireEvent.payload;
    void canvas.execute(request.command).then(
      result => desktop.invoke("canvas.respond", { id: request.id, result: JSON.parse(JSON.stringify(result)) }),
      error => desktop.invoke("canvas.respond", { id: request.id, error: error instanceof Error ? error.message : String(error) }),
    ).catch(error => console.error("Canvas reply failed", error));
    return;
  }
  // Pixie events are already scoped to their own runtime; they must not
  // reach the graph session store's decoder.
  if (wireEvent.type === "pixie") {
    if (wireEvent.payload.type === "delegation") {
      if (wireEvent.payload.payload.destination.projectId === session.activeProjectId)
        pendingDelegation.value = wireEvent.payload.payload;
    } else if (wireEvent.payload.type === "tasksChanged") {
      if (wireEvent.payload.payload.conversationId === visiblePixieConversation()) void pixie.loadTasks();
    } else pixie.onEvent(wireEvent.payload);
    return;
  }
  const event = decodeSessionEvent(wireEvent);
  if (!event) return;
  if (event.type === "host.connection" || event.type === "remote.progress" || event.type === "remote.connection") {
    connectionEvent(event);
    return;
  }
  workspace.record(event);
  if (event.type === "agent") {
    session.onAgentEvent(event.payload);
  } else if (event.type === "notice") {
    const payload = event.payload;
    if (payload.message) layout.showNotice(payload.message, payload.level);
  } else if (event.type === "sessions") {
    const payload = event.payload;
    if (payload.deletedPath && payload.sessions)
      session.applyDeletion(payload.deletedPath, payload.sessions);
    else if (payload.current) session.applySnapshot(payload.current);
    else if (payload.projects) session.applyProjects(payload.projects);
  } else if (event.type === "update.available") {
    updateNotice.value = event.payload;
  } else {
    switch (event.type) {
      case "canvas.request": case "pixie": // Handled before session decoding.
      case "shell": case "terminal": // Workspace and terminal subscribers.
      case "ui.request": case "ui.dismiss": // ExtensionDialogHost.
      case "host.shutdown": // Desktop transport.
        return;
      default: event satisfies never;
    }
  }
}

async function skipUpdate() {
  const version = updateNotice.value?.version;
  updateNotice.value = null;
  if (!version) return;
  try {
    await layout.updateAppSettings({ updateSkippedVersion: version });
  } catch (error) {
    layout.showNotice(error instanceof Error ? error.message : String(error), "error");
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
  const action = shortcutForEvent(event, layout.settings?.app.keyboardShortcuts);
  // The graph owns label editing and its selected-node / writable-branch guards.
  if (action === "editLabel") return;
  // A disabled experimental module's shortcut must fall through untouched, not
  // be preventDefault-ed into silence.
  if (action === "history" && !historyEnabled.value) return;
  if (action) {
    event.preventDefault();
    switch (action) {
      case "pixie": void activatePixie(); break;
      case "commands": layout.commandOpen = true; break;
      case "terminal": void layout.openTool("terminal"); break;
      case "navigator": if (!pixie.visible) void layout.toggle("navigator"); break;
      case "tools": void layout.toggle("content"); break;
      case "settings": openSettings(); break;
      case "history": togglePanel(); break;
    }
  } else if (event.key === "Escape" && layout.screen === "settings") closeSettings();
}

onMounted(() => {
  unsubscribe = desktop.onEvent(onEvent);
  window.addEventListener("keydown", keydown);
  Object.assign(window, {
    __pixTest: {
      state: () => JSON.parse(JSON.stringify({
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
      })),
      openSession: session.open,
      renameSession: (path: string) => {
        const record = session.projects.find(item => item.id === session.activeProjectId);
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
    <header v-if="hostRecovery" class="app-titlebar"><span class="window-controls-spacer left" /><span class="justify-self-center">PiX</span></header>
    <AppTitlebar v-else
      @pick-project="pickProject"
      @connect-remote="openRemote"
      @disconnect-remote="disconnectRemote"
    />
    <div class="app-body">
      <ActivityBar v-if="!hostRecovery" />
      <div class="app-content">
        <HostRecovery v-if="hostRecovery" :state="hostRecovery" :busy="hostBusy" @retry="bootstrap" @restart="restartHost" @logs="desktop.invoke('app.revealLogs')" @quit="desktop.invoke('app.quit')" />
        <div v-show="!hostRecovery" class="contents">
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
              @remove-project-session="removeProjectSession"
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
  <CommandPalette @run="runCommand" />
  <PixieSprite />
  <div v-if="updateNotice" class="update-banner" role="status">
    <span>{{ t("update.available", { version: updateNotice.version }) }}</span>
    <Button data-action="update-release" variant="outline" @click="openReleaseNotes">
      {{ t("update.viewRelease") }}
    </Button>
    <Button data-action="update-skip" variant="ghost" @click="skipUpdate">
      {{ t("update.skip") }}
    </Button>
  </div>
  <div v-if="remoteDisconnected" class="remote-disconnected" role="alert">
    <span v-if="remoteReconnecting">{{ t("remote.reconnecting") }}</span>
    <span v-else>{{ remoteDisconnectNotice || t("remote.connectionLost") }}</span>
    <Button data-action="remote-reconnect" variant="outline" :disabled="session.loading" @click="reconnectRemote">
      {{ session.loading ? t("remote.connecting") : t("remote.reconnect") }}
    </Button>
  </div>
  <ImagePreview />
  <ExtensionDialogHost />
  <DialogRoot :open="renameOpen" @update:open="renameOpen = $event">
    <DialogPortal>
      <DialogOverlay class="dialog-overlay" />
      <DialogContent class="rename-dialog" data-rename-dialog>
        <DialogTitle>{{ t("renameDialog.title") }}</DialogTitle>
        <form @submit.prevent="submitRename">
          <input ref="renameInput" v-model="renameName" data-session-name :aria-label="t('renameDialog.label')" />
          <footer>
            <Button data-action="rename-cancel" type="button" variant="ghost" @click="renameOpen = false">{{ t("common.cancel") }}</Button>
            <Button type="submit" :disabled="!renameName.trim()">{{ t("renameDialog.rename") }}</Button>
          </footer>
        </form>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
  <DialogRoot :open="compactOpen" @update:open="compactOpen = $event">
    <DialogPortal>
      <DialogOverlay class="dialog-overlay" />
      <DialogContent class="rename-dialog" data-compact-dialog>
        <DialogTitle>{{ t("command.compact") }}</DialogTitle>
        <form @submit.prevent="submitCompact">
          <input v-model="compactInstructions" :placeholder="t('compactPrompt')" :aria-label="t('compactPrompt')" :disabled="compactBusy" />
          <footer>
            <Button type="button" variant="ghost" :disabled="compactBusy" @click="compactOpen = false">{{ t("common.cancel") }}</Button>
            <Button type="submit" :disabled="compactBusy">{{ t(compactBusy ? "draft.working" : "command.compact") }}</Button>
          </footer>
        </form>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
  <DialogRoot :open="deleteOpen" @update:open="deleteOpen = $event">
    <DialogPortal>
      <DialogOverlay class="dialog-overlay" />
      <DialogContent class="rename-dialog confirm-dialog" data-delete-dialog>
        <DialogTitle>{{ t("deleteDialog.title") }}</DialogTitle>
        <p class="confirm-body">{{ t("deleteDialog.body", { name: deleteTarget?.name ?? "" }) }}</p>
        <p v-if="deleteTarget" class="confirm-detail">{{ deleteTarget.path }}</p>
        <footer>
          <Button data-action="delete-cancel" type="button" variant="ghost" @click="deleteOpen = false">{{ t("common.cancel") }}</Button>
          <Button data-action="delete-confirm" type="button" variant="danger" @click="submitDelete">{{ t("deleteDialog.delete") }}</Button>
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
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
    @browse-directory="browseRemoteDirectory"
    @open-directory="openRemoteDirectory"
    @connect-wsl="connectWsl"
    @connect-ssh="connectSsh"
    @probe-wsl="probeWslHomes"
  />
  <button
    v-if="layout.notice"
    class="toast"
    :class="layout.notice.level"
    :role="layout.notice.level === 'error' ? 'alert' : 'status'"
    @click="layout.dismissNotice()"
  >
    {{ layout.notice.message }} ×
  </button>
  <div v-if="historyEnabled && history.toast" class="toast toast-history" role="status" aria-live="polite">
    {{ history.toast }}
  </div>
  <HistoryPanel v-if="historyEnabled" />
  <HistoryButton v-if="historyEnabled" />
  <div v-if="session.loading" class="loading-bar" />
</template>
