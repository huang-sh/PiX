import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { desktop } from "../../api";
import { useLayoutStore } from "../../stores/layout";
import { useNoticeStore } from "../../stores/notice";
import { useSessionStore } from "../../stores/session";
import { useSettingsStore } from "../../stores/settings";
import { useWorkspaceStore } from "../../stores/workspace";
import {
  projectId,
  type DesktopEvent,
  type DirectoryListing,
  type ProjectGroup,
  type RemoteConnectStage,
  type SettingsBundle,
  type WslDistribution,
} from "../../../shared/types";
import type { BootstrapData } from "../../../shared/desktop-routes";
import type { HostConnectionState } from "../../../shared/host-protocol";

export function useWorkspaceConnection() {
  const layout = useLayoutStore(),
    notice = useNoticeStore(),
    session = useSessionStore(),
    settings = useSettingsStore(),
    workspace = useWorkspaceStore();
  const { locale, t } = useI18n();
  const wslOpen = ref(false);
  const wslBusy = ref(false);
  const wslError = ref("");
  const remoteStages = ref<RemoteConnectStage[]>([]);
  const remoteDisconnected = ref(false);
  const remoteReconnecting = ref(false);
  const remoteDisconnectNotice = ref("");
  // The disconnect message can carry a host stack trace; only its first line fits a notice.
  function remoteLostText(message?: string) {
    const detail = (message?.split("\n")[0] ?? "").slice(0, 160).trim();
    return detail ? `${t("remote.connectionLost")} — ${detail}` : t("remote.connectionLost");
  }
  let remoteUiAttempt = 0;
  const wslDistributions = ref<WslDistribution[]>([]);
  const wslNamesLoading = ref(false);
  const wslHomeCache = new Map<string, string>();
  let wslHomesProbe: Promise<void> | null = null;
  const sshHosts = ref<string[]>([]);
  const sshLoading = ref(false);
  const remoteBrowseRoot = ref("");
  const remoteDirectories = ref<DirectoryListing["entries"]>([]);
  const remoteDirectoryBusy = ref(false);
  const hostRecovery = ref<HostConnectionState | null>(null);
  const hostBusy = ref(false);
  let remoteDirectoryRequest = 0;
  let hostStatusRequest = 0;

  function applyLanguage(bundle: SettingsBundle) {
    locale.value =
      bundle.app.language === "system" ? (navigator.language === "zh-CN" ? "zh-CN" : "en") : bundle.app.language;
  }

  // Opening or switching a project never auto-opens a session — the user
  // lands in the project's empty state and picks or starts a session. The
  // only auto-open left is the opt-in "open last session on startup".
  async function hydrate(data: BootstrapData, openFirst = false, request = ++session.viewRequest) {
    if (request !== session.viewRequest) return;
    workspace.hydrate(data.project, data.settings.app.browserHome);
    settings.applySettings(data.settings);
    layout.hydrate(data.layout);
    applyLanguage(data.settings);
    if (data.project && data.current?.session.path) {
      await layout.loadGraphLayout(projectId(data.project), data.current.session.path).catch(() => null);
      if (request !== session.viewRequest) return;
    }
    session.hydrate(data.project, data.sessions ?? [], data.projects ?? [], data.current, request);
    remoteDisconnected.value = Boolean(
      data.project?.remote && !data.projects?.find((record) => record.id === session.activeProjectId)?.connected,
    );
    // A degraded remote bootstrap means the main process is already retrying the
    // connection; the banner reflects that instead of asking for a manual click.
    remoteReconnecting.value = remoteDisconnected.value;
    remoteDisconnectNotice.value = "";
    if (remoteDisconnected.value) {
      session.loading = false;
      return;
    }
    // Re-seed active streams after hydrate cleared local state, even if the model
    // is currently paused and will not send another token for a while.
    if (data.current) await desktop.invoke("session.snapshot");
    if (request !== session.viewRequest) return;
    await workspace.load();
    if (request !== session.viewRequest) return;
    if (openFirst && !session.current && session.sessions[0]) await session.open(session.sessions[0].path, request);
    if (request !== session.viewRequest) return;
    await Promise.all([session.loadCommands(), session.loadModels().catch(() => {})]);
    if (request === session.viewRequest) session.loading = false;
  }

  async function refreshHostRecovery(error?: unknown) {
    const request = ++hostStatusRequest;
    const view = session.viewRequest;
    let state: HostConnectionState;
    try {
      state = await desktop.invoke("app.hostStatus");
    } catch (error) {
      if (request !== hostStatusRequest || view !== session.viewRequest) return;
      throw error;
    }
    if (request !== hostStatusRequest || view !== session.viewRequest) return;
    if (state.connected === false) {
      if (state.language)
        locale.value =
          state.language === "system" ? (navigator.language.startsWith("zh") ? "zh-CN" : "en") : state.language;
      hostRecovery.value = {
        ...state,
        error:
          state.error ??
          (error === undefined ? hostRecovery.value?.error : error instanceof Error ? error.message : String(error)),
      };
      session.loading = false;
    } else if (state.connected === true) hostRecovery.value = null;
    return state;
  }

  async function bootstrap() {
    if (hostBusy.value) return;
    hostBusy.value = true;
    hostStatusRequest++;
    const request = ++session.viewRequest;
    try {
      if (hostRecovery.value?.host?.stopping) {
        const state = await refreshHostRecovery();
        if (!state || (state.connected === false && state.host?.stopping)) return;
      }
      const data = await desktop.invoke("app.bootstrap");
      hostRecovery.value = null;
      await hydrate(data, data.settings.app.openLastSessionOnStartup, request);
    } catch (error) {
      if (request !== session.viewRequest) return;
      session.loading = false;
      try {
        const state = await refreshHostRecovery(error);
        if (!state || state.connected === false) return;
      } catch {
        /* A non-host bootstrap failure still uses the regular notice. */
      }
      notice.showNotice(error instanceof Error ? error.message : String(error), "error");
    } finally {
      hostBusy.value = false;
    }
  }

  async function restartHost(id: string) {
    if (hostBusy.value) return;
    hostBusy.value = true;
    hostStatusRequest++;
    try {
      await desktop.invoke("app.hostRestart", { id, force: true });
    } catch (error) {
      if (hostRecovery.value) hostRecovery.value.error = error instanceof Error ? error.message : String(error);
      try {
        const state = await refreshHostRecovery(error);
        if (state?.connected) notice.showNotice(error instanceof Error ? error.message : String(error), "error");
      } catch {}
      return;
    } finally {
      hostBusy.value = false;
    }
    await bootstrap();
  }

  async function pickProject() {
    // A cancelled native picker does not navigate away from an in-flight creation.
    const request = session.viewRequest;
    const data = await desktop.invoke("app.pickProject");
    if (data && request === session.viewRequest) await hydrate(data, false, ++session.viewRequest);
  }

  // wsl.exe can stall for its full timeout while the WSL service cold-starts,
  // so neither list may gate the other — each renders as soon as it arrives.
  function openRemote() {
    wslOpen.value = true;
    wslBusy.value = false;
    wslError.value = "";
    remoteStages.value = [];
    ++remoteDirectoryRequest;
    remoteBrowseRoot.value = "";
    remoteDirectories.value = [];
    remoteDirectoryBusy.value = false;
    sshLoading.value = true;
    wslNamesLoading.value = true;
    desktop
      .invoke("ssh.list")
      .then((hosts) => (sshHosts.value = hosts))
      .catch(() => {})
      .finally(() => (sshLoading.value = false));
    desktop
      .invoke("wsl.names")
      .then((names) => {
        wslDistributions.value = names.map((name) => ({
          name,
          home: wslHomeCache.get(name) ?? "",
        }));
      })
      .catch(() => {})
      .finally(() => (wslNamesLoading.value = false));
  }

  // Per-distro home probing boots the whole WSL VM, so it only runs once the
  // user actually picks the WSL branch, and its result is cached per distro.
  function probeWslHomes() {
    if (wslDistributions.value.every((item) => wslHomeCache.has(item.name))) return Promise.resolve();
    wslHomesProbe ??= (async () => {
      try {
        const probed = await desktop.invoke("wsl.list").catch(() => []);
        for (const item of probed) wslHomeCache.set(item.name, item.home);
        wslDistributions.value = wslDistributions.value.map((item) => ({
          name: item.name,
          home: wslHomeCache.get(item.name) ?? "",
        }));
      } finally {
        wslHomesProbe = null;
      }
    })();
    return wslHomesProbe;
  }

  async function connectSsh(input: { host: string; cwd: string; browse?: boolean }) {
    const request = ++session.viewRequest;
    const attempt = ++remoteUiAttempt;
    ++remoteDirectoryRequest;
    remoteStages.value = [];
    remoteBrowseRoot.value = "";
    remoteDirectories.value = [];
    remoteDirectoryBusy.value = false;
    wslBusy.value = true;
    wslError.value = "";
    try {
      const data = await desktop.invoke("ssh.connect", input);
      if (attempt !== remoteUiAttempt) return;
      if (input.browse && data.project) await browseRemoteDirectory(data.project.path);
      else {
        if (!("settings" in data)) throw new Error("Incomplete project response");
        await hydrate(data, false, request);
        remoteBrowseRoot.value = "";
        wslOpen.value = false;
        notice.showNotice(t("notice.connectedTo", { name: input.host }));
      }
    } catch (error) {
      if (attempt !== remoteUiAttempt) return;
      remoteBrowseRoot.value = "";
      remoteDirectories.value = [];
      wslError.value = error instanceof Error ? error.message : String(error);
    } finally {
      if (attempt === remoteUiAttempt) wslBusy.value = false;
    }
  }

  async function connectWsl(input: { distro: string; cwd: string; browse?: boolean }) {
    const request = ++session.viewRequest;
    const attempt = ++remoteUiAttempt;
    ++remoteDirectoryRequest;
    remoteStages.value = [];
    remoteBrowseRoot.value = "";
    remoteDirectories.value = [];
    remoteDirectoryBusy.value = false;
    wslBusy.value = true;
    wslError.value = "";
    try {
      const data = await desktop.invoke("wsl.connect", input);
      if (attempt !== remoteUiAttempt) return;
      if (input.browse && data.project) await browseRemoteDirectory(data.project.path);
      else {
        if (!("settings" in data)) throw new Error("Incomplete project response");
        await hydrate(data, false, request);
        remoteBrowseRoot.value = "";
        wslOpen.value = false;
        notice.showNotice(t("notice.connectedTo", { name: input.distro }));
      }
    } catch (error) {
      if (attempt !== remoteUiAttempt) return;
      remoteBrowseRoot.value = "";
      remoteDirectories.value = [];
      wslError.value = error instanceof Error ? error.message : String(error);
    } finally {
      if (attempt === remoteUiAttempt) wslBusy.value = false;
    }
  }

  function draftRemoteDirectory(_path?: string) {
    ++remoteDirectoryRequest;
    remoteBrowseRoot.value = "";
    remoteDirectories.value = [];
    remoteDirectoryBusy.value = false;
    wslError.value = "";
  }

  async function browseRemoteDirectory(path: string) {
    const attempt = remoteUiAttempt;
    const request = ++remoteDirectoryRequest;
    remoteDirectoryBusy.value = true;
    remoteBrowseRoot.value = "";
    remoteDirectories.value = [];
    wslError.value = "";
    try {
      const listing = await desktop.invoke("remote.directories", { path });
      if (attempt !== remoteUiAttempt || request !== remoteDirectoryRequest) return;
      remoteBrowseRoot.value = listing.path;
      remoteDirectories.value = listing.entries;
    } catch (error) {
      if (attempt !== remoteUiAttempt || request !== remoteDirectoryRequest) return;
      wslError.value = error instanceof Error ? error.message : String(error);
    } finally {
      if (attempt === remoteUiAttempt && request === remoteDirectoryRequest) remoteDirectoryBusy.value = false;
    }
  }

  async function openRemoteDirectory(path: string) {
    const request = ++session.viewRequest;
    const attempt = remoteUiAttempt;
    ++remoteDirectoryRequest;
    remoteDirectoryBusy.value = false;
    remoteDirectories.value = [];
    wslBusy.value = true;
    wslError.value = "";
    try {
      const data = await desktop.invoke("remote.openProject", { path });
      // A cancelled dialog can still complete its commit, but a newer project
      // selection must keep its view.
      await hydrate(data, false, request);
      remoteBrowseRoot.value = "";
      remoteDirectories.value = [];
      wslOpen.value = false;
      notice.showNotice(t("notice.opened", { path }));
    } catch (error) {
      if (attempt !== remoteUiAttempt) return;
      wslError.value = error instanceof Error ? error.message : String(error);
    } finally {
      if (attempt === remoteUiAttempt) wslBusy.value = false;
    }
  }

  async function resetRemoteConnection() {
    ++remoteUiAttempt;
    ++remoteDirectoryRequest;
    wslBusy.value = true;
    wslError.value = "";
    try {
      await desktop.invoke("remote.cancel");
      remoteBrowseRoot.value = "";
      remoteDirectories.value = [];
      remoteDirectoryBusy.value = false;
      remoteStages.value = [];
    } catch (error) {
      wslError.value = error instanceof Error ? error.message : String(error);
    } finally {
      wslBusy.value = false;
    }
  }

  async function closeRemoteDialog() {
    wslOpen.value = false;
    await resetRemoteConnection();
  }

  async function disconnectRemote() {
    const request = ++session.viewRequest;
    try {
      await hydrate(await desktop.invoke("remote.disconnect"), false, request);
      if (request !== session.viewRequest) return;
      notice.showNotice(t("notice.disconnectedRemote"));
    } catch (error) {
      notice.showNotice(error instanceof Error ? error.message : String(error), "error");
    }
  }

  async function activateProject(record: ProjectGroup, request?: number) {
    // Staying in the connected project does not replace the current view. Let a
    // pending session.open finish in both the renderer and the main process.
    if (record.id === session.activeProjectId && record.connected)
      return request === undefined || request === session.viewRequest;
    request ??= ++session.viewRequest;
    if (request !== session.viewRequest) return false;
    session.loading = true;
    try {
      const remote = record.project.remote;
      const data =
        remote?.kind === "wsl"
          ? await desktop.invoke("wsl.connect", {
              distro: remote.distro,
              cwd: record.project.path,
            })
          : remote?.kind === "ssh"
            ? await desktop.invoke("ssh.connect", {
                host: remote.host,
                cwd: record.project.path,
              })
            : await desktop.invoke("app.openProject", { id: record.id });
      if (!("settings" in data)) throw new Error("Incomplete project response");
      await hydrate(data, false, request);
      return request === session.viewRequest;
    } catch (error) {
      if (request !== session.viewRequest) return false;
      // A failed remote preparation leaves the old workspace and session intact.
      if (!record.project.remote) {
        try {
          await hydrate(await desktop.invoke("app.bootstrap"), false, request);
        } catch {}
      }
      notice.showNotice(error instanceof Error ? error.message : String(error), "error");
      return false;
    } finally {
      if (request === session.viewRequest) session.loading = false;
    }
  }

  async function reconnectRemote() {
    const record = session.projects.find((item) => item.id === session.activeProjectId);
    if (!record || session.loading) return;
    const path = session.current?.session.path;
    const creationDraft = session.creating || session.creation?.status === "failed";
    if (await activateProject(record)) {
      if (path && !creationDraft) {
        try {
          await session.open(path);
        } catch (error) {
          notice.showNotice(String(error), "error");
        }
      }
    }
  }

  function connectionEvent(event: DesktopEvent) {
    if (event.type === "host.connection") {
      hostStatusRequest++;
      const { connected, reconnecting } = event.payload;
      // Normal transport recovery restores its own view. Rehydrating here would
      // reset open panels and drafts after an otherwise transparent reconnect.
      if (!reconnecting && !connected) {
        void refreshHostRecovery()
          .then((state) => {
            if (state?.connected && state.error) notice.showNotice(state.error, "error");
          })
          .catch((error) => notice.showNotice(error instanceof Error ? error.message : String(error), "error"));
      } else if (!reconnecting && hostRecovery.value) void bootstrap();
      return;
    }
    if (event.type === "remote.progress") {
      if (wslOpen.value && wslBusy.value) {
        const { stage } = event.payload;
        if (remoteStages.value.at(-1) !== stage) remoteStages.value.push(stage);
      }
      return;
    }
    if (event.type === "remote.connection") {
      const payload = event.payload;
      if (!payload.connected) {
        session.disconnected(payload.projectId);
        if (payload.projectId === session.activeProjectId) {
          remoteDisconnected.value = true;
          remoteReconnecting.value = Boolean(payload.reconnecting);
          if (payload.reconnecting) {
            remoteDisconnectNotice.value = "";
          } else {
            remoteDisconnectNotice.value = remoteLostText(payload.message);
            notice.showNotice(remoteDisconnectNotice.value, "error");
          }
        }
      } else if (payload.projectId === session.activeProjectId && remoteDisconnected.value) {
        // The main process restored the transport; rehydrate through the pooled
        // host and reopen the session the workspace was showing.
        void reconnectRemote();
      }
      return;
    }
  }
  function invalidateHostStatus() {
    hostStatusRequest++;
  }
  return {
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
  };
}
