<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Folder,
  LoaderCircle,
  MonitorUp,
  Server,
  ShieldCheck,
  TerminalSquare,
  X,
} from "@lucide/vue";
import type { FileNode, WslDistribution, RemoteConnectStage } from "../../../shared/types";
import Button from "../../components/ui/Button.vue";

const props = defineProps<{
  open: boolean;
  distributions: WslDistribution[];
  distributionsLoading?: boolean;
  sshHosts: string[];
  sshLoading?: boolean;
  connectedPath?: string;
  directories: FileNode[];
  directoryBusy: boolean;
  busy: boolean;
  error?: string;
  stages?: RemoteConnectStage[];
}>();
const emit = defineEmits<{
  close: [];
  back: [];
  connectWsl: [input: { distro: string; cwd: string; browse?: boolean }];
  connectSsh: [input: { host: string; cwd: string; browse?: boolean }];
  probeWsl: [];
  directoryDraft: [path: string];
  browseDirectory: [path: string];
  openDirectory: [path: string];
}>();

const { t } = useI18n();
const step = ref<1 | 2 | 3 | 4>(1);
const mode = ref<"wsl" | "ssh">("ssh");
const distro = ref("");
const host = ref("");
const path = ref("");
const typedPathPending = ref(false);
let typedPathTimer: ReturnType<typeof setTimeout> | undefined;
const selectedDistro = computed(() => props.distributions.find((item) => item.name === distro.value));
const normalizePath = (value?: string) => {
  const trimmed = value?.trim() ?? "";
  return trimmed === "/" ? trimmed : trimmed.replace(/\/+$/u, "");
};
const pathMatchesListing = computed(
  () => Boolean(props.connectedPath) && normalizePath(path.value) === normalizePath(props.connectedPath),
);
const pathLoading = computed(() => typedPathPending.value || props.directoryBusy);
const canBrowseTypedPath = computed(
  () => Boolean(path.value.trim()) && !pathMatchesListing.value && !props.directoryBusy,
);
const steps = computed(() => [t("remote.step1"), t("remote.step2"), t("remote.step3"), t("remote.step4")]);
const title = computed(
  () =>
    [
      t("remote.title1"),
      t("remote.title2", { mode: mode.value.toUpperCase() }),
      t("remote.title3"),
      t("remote.title4"),
    ][step.value - 1],
);
const subtitle = computed(
  () =>
    [
      t("remote.subtitle1"),
      mode.value === "ssh" ? t("remote.subtitle2Ssh") : t("remote.subtitle2Wsl"),
      t("remote.subtitle3"),
      t("remote.subtitle4"),
    ][step.value - 1],
);

watch(
  () => props.distributions,
  () => {
    if (!props.distributions.some((item) => item.name === distro.value))
      distro.value = props.distributions[0]?.name ?? "";
  },
  { immediate: true, deep: true },
);

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    step.value = 1;
    if (mode.value === "wsl") emit("probeWsl");
    if (!host.value && props.sshHosts.length === 1) host.value = props.sshHosts[0]!;
  },
);

watch(
  () => props.connectedPath,
  (connectedPath) => {
    if (!props.open || !connectedPath) return;
    path.value = connectedPath;
    typedPathPending.value = false;
    step.value = 4;
  },
);

watch(
  path,
  (draft) => {
    clearTimeout(typedPathTimer);
    typedPathTimer = undefined;
    const input = draft.trim();
    if (step.value !== 4 || !props.open || !input || pathMatchesListing.value) {
      typedPathPending.value = false;
      return;
    }
    typedPathPending.value = true;
    emit("directoryDraft", input);
    typedPathTimer = setTimeout(() => {
      typedPathTimer = undefined;
      typedPathPending.value = false;
      emit("browseDirectory", input);
    }, 400);
  },
  { flush: "sync" },
);

onBeforeUnmount(() => clearTimeout(typedPathTimer));

watch(
  () => [props.error, props.busy] as const,
  ([error, busy]) => {
    if (error && !busy) step.value = step.value === 4 || props.connectedPath ? 4 : 2;
  },
);

function choose(next: "wsl" | "ssh") {
  mode.value = next;
  if (next === "wsl") emit("probeWsl");
}

function connect() {
  step.value = 3;
  if (mode.value === "ssh") emit("connectSsh", { host: host.value.trim(), cwd: "~", browse: true });
  else
    emit("connectWsl", {
      distro: distro.value,
      cwd: selectedDistro.value?.home ?? "",
      browse: true,
    });
}

function browse(path: string) {
  clearTimeout(typedPathTimer);
  typedPathTimer = undefined;
  typedPathPending.value = false;
  emit("browseDirectory", path);
}

function enterDirectory(node: FileNode) {
  path.value = node.path;
  browse(node.path);
}

function parentDirectory() {
  const current = path.value.replace(/\/+$/u, "");
  const parent = current.slice(0, current.lastIndexOf("/")) || "/";
  path.value = parent;
  browse(parent);
}

function browseTypedPath() {
  const input = path.value.trim();
  if (input) browse(input);
}

function finish() {
  const cwd = path.value.trim();
  if (!cwd) return;
  step.value = 3;
  emit("openDirectory", cwd);
}

function previous() {
  if (step.value === 2) step.value = 1;
  else if (step.value === 4) {
    step.value = 2;
    emit("back");
  }
}
</script>

<template>
  <template v-if="open">
    <div class="dialog-overlay remote-overlay" @click.self="emit('close')" />
    <form class="remote-dialog" data-wsl-dialog @submit.prevent>
      <aside class="remote-stepper">
        <div class="remote-stepper-title"><MonitorUp :size="18" /> {{ t("remote.sidebarTitle") }}</div>
        <ol>
          <li
            v-for="(label, index) in steps"
            :key="label"
            :class="{ active: step === index + 1, done: step > index + 1 }"
          >
            <span class="remote-step-number">
              <Check v-if="step > index + 1" :size="14" />
              <template v-else>{{ index + 1 }}</template>
            </span>
            <strong>{{ label }}</strong>
          </li>
        </ol>
      </aside>

      <main class="remote-dialog-main">
        <header class="remote-dialog-header">
          <div>
            <h2>{{ title }}</h2>
            <p>{{ subtitle }}</p>
          </div>
          <Button
            data-action="wsl-close"
            variant="ghost"
            size="icon"
            type="button"
            :title="t('common.close')"
            @click="emit('close')"
          >
            <X :size="18" />
          </Button>
        </header>

        <section class="remote-dialog-page">
          <div v-if="step === 1" class="remote-methods">
            <button type="button" class="remote-method" :class="{ selected: mode === 'ssh' }" @click="choose('ssh')">
              <span class="remote-method-icon"><Server :size="25" /></span>
              <strong>SSH</strong>
              <small>{{ t("remote.sshSubtitle") }}</small>
              <span v-if="sshHosts.length" class="remote-method-meta">{{
                t(sshHosts.length === 1 ? "remote.oneHostFound" : "remote.hostsFound", { n: sshHosts.length })
              }}</span>
              <span v-else-if="sshLoading" class="remote-method-meta">{{ t("remote.sshChecking") }}</span>
            </button>
            <button
              data-action="remote-method-wsl"
              type="button"
              class="remote-method"
              :class="{ selected: mode === 'wsl' }"
              @click="choose('wsl')"
            >
              <span class="remote-method-icon"><TerminalSquare :size="25" /></span>
              <strong>WSL</strong>
              <small>{{ t("remote.wslSubtitle") }}</small>
              <span v-if="distributions.length" class="remote-method-meta">{{
                t(distributions.length === 1 ? "remote.oneDistroFound" : "remote.distrosFound", {
                  n: distributions.length,
                })
              }}</span>
              <span v-else-if="distributionsLoading" class="remote-method-meta">{{ t("remote.distrosChecking") }}</span>
            </button>
          </div>

          <div v-else-if="step === 2" class="remote-config">
            <label v-if="mode === 'ssh'">
              <span>{{ t("remote.sshHostLabel") }}</span>
              <input
                v-model="host"
                list="pix-ssh-hosts"
                :placeholder="t('remote.sshHostPlaceholder')"
                autocomplete="off"
              />
              <datalist id="pix-ssh-hosts">
                <option v-for="item in sshHosts" :key="item" :value="item" />
              </datalist>
              <small v-if="sshHosts.length">{{ t("remote.sshHostsDetected") }}</small>
              <small v-else-if="sshLoading">{{ t("remote.sshChecking") }}</small>
              <small v-else>{{ t("remote.sshNoHosts") }}</small>
              <div v-if="sshHosts.length" class="remote-host-list">
                <button
                  v-for="item in sshHosts"
                  :key="item"
                  type="button"
                  :class="{ selected: host === item }"
                  @click="host = item"
                >
                  <Server :size="16" />
                  <span
                    ><strong>{{ item }}</strong
                    ><small>{{ t("remote.sshConfig") }}</small></span
                  >
                  <Check v-if="host === item" :size="15" />
                </button>
              </div>
            </label>
            <label v-else>
              <span>{{ t("remote.wslDistroLabel") }}</span>
              <select v-model="distro" data-wsl-distro>
                <option v-for="item in distributions" :key="item.name" :value="item.name">{{ item.name }}</option>
              </select>
              <small v-if="selectedDistro?.home">{{
                t("remote.initialDirectory", { path: selectedDistro.home })
              }}</small>
              <small v-else-if="selectedDistro">{{ t("remote.detectingHome") }}</small>
              <small v-else-if="distributionsLoading">{{ t("remote.distrosChecking") }}</small>
              <small v-else>{{ t("remote.noDistros") }}</small>
            </label>
            <div class="remote-security-note">
              <ShieldCheck :size="20" />
              <div>
                <strong>{{ t("remote.credentialsLocalTitle") }}</strong>
                <p>
                  {{
                    (mode === "ssh" ? t("remote.securitySsh") : t("remote.securityWsl")) +
                    " " +
                    t("remote.securityLocal")
                  }}
                </p>
              </div>
            </div>
          </div>

          <div v-else-if="step === 3" class="remote-connecting" aria-live="polite">
            <span class="remote-spinner"><LoaderCircle :size="30" /></span>
            <h3>{{ busy ? t("remote.preparing") : t("remote.finishing") }}</h3>
            <p>{{ t("remote.connectingDetail") }}</p>
            <div class="remote-progress"><i /></div>
            <ol v-if="stages?.length" class="remote-stage-log" aria-label="Connection progress">
              <li v-for="(stage, index) in stages" :key="index" :class="{ current: index === stages.length - 1 }">
                {{ t(`remote.stages.${stage}`) }}
              </li>
            </ol>
          </div>

          <div v-else class="remote-browser">
            <div class="remote-connected">
              <Check :size="18" /><strong>{{ t("remote.connected") }}</strong
              ><span>{{ mode === "ssh" ? host : distro }}</span>
            </div>
            <label>
              <span>{{ t("remote.remoteDirectory") }}</span>
              <div class="remote-path-row">
                <input v-model="path" data-wsl-path autocomplete="off" @keydown.enter.prevent="browseTypedPath" />
                <Button
                  data-action="remote-browse-directory"
                  type="button"
                  variant="outline"
                  :disabled="!canBrowseTypedPath"
                  @click="browseTypedPath"
                >
                  <LoaderCircle v-if="directoryBusy" class="remote-inline-spinner" :size="15" />
                  {{ directoryBusy ? t("remote.loading") : t("common.go") }}
                </Button>
              </div>
              <small>{{ t("remote.selectFolderHint") }}</small>
            </label>
            <div class="remote-folder-list" :aria-busy="pathLoading">
              <template v-if="pathMatchesListing">
                <button v-if="path !== '/'" type="button" :disabled="pathLoading" @click="parentDirectory">
                  <Folder :size="17" /><span>..</span><small>{{ t("remote.parentDirectory") }}</small>
                </button>
                <button
                  v-for="node in directories"
                  :key="node.path"
                  type="button"
                  :disabled="pathLoading"
                  @click="enterDirectory(node)"
                >
                  <Folder :size="17" /><span>{{ node.name }}</span
                  ><ChevronRight :size="15" />
                </button>
                <p v-if="!pathLoading && !directories.length" class="remote-empty">{{ t("remote.noFolders") }}</p>
              </template>
            </div>
          </div>

          <p v-if="error" class="wsl-dialog-error">{{ error }}</p>
        </section>

        <footer class="remote-dialog-footer">
          <Button v-if="step === 1" variant="ghost" type="button" @click="emit('close')">{{
            t("common.cancel")
          }}</Button>
          <Button
            v-else-if="step !== 3"
            data-action="remote-back"
            variant="outline"
            type="button"
            :disabled="busy"
            @click="previous"
          >
            <ChevronLeft :size="15" /> {{ t("common.back") }}
          </Button>
          <Button v-else data-action="remote-cancel" variant="outline" type="button" @click="emit('close')">{{
            t("common.cancel")
          }}</Button>
          <Button v-if="step === 1" data-action="remote-next" class="remote-primary" type="button" @click="step = 2"
            >{{ t("common.next") }} <ChevronRight :size="15"
          /></Button>
          <Button
            v-else-if="step === 2"
            data-action="wsl-submit"
            class="remote-primary"
            type="button"
            :disabled="busy || (mode === 'ssh' ? !host.trim() : !distro)"
            @click="connect"
          >
            {{ t("remote.connect") }} <ChevronRight :size="15" />
          </Button>
          <Button v-else-if="step === 3" variant="ghost" type="button" disabled>{{ t("remote.connecting") }}</Button>
          <Button
            v-else
            data-action="remote-open-folder"
            class="remote-primary"
            type="button"
            :disabled="busy || pathLoading || !path.trim() || !pathMatchesListing"
            @click="finish"
            >{{ t("remote.openFolder") }}</Button
          >
        </footer>
      </main>
    </form>
  </template>
</template>

<style scoped>
.remote-overlay {
  animation: remote-fade 180ms ease-out both;
}
.remote-dialog {
  position: fixed;
  top: max(32px, 6vh);
  left: 50%;
  z-index: 151;
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  width: min(980px, calc(100vw - 64px));
  height: min(680px, calc(100vh - 64px));
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow);
  transform: translateX(-50%);
  animation: remote-dialog-in 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
.remote-stepper {
  padding: 28px 20px;
  border-right: 1px solid var(--border);
  background: var(--surface-subtle);
}
.remote-stepper-title {
  display: flex;
  align-items: center;
  gap: 9px;
  margin: 0 4px 28px;
  color: var(--muted);
  font-size: var(--font-size-ui);
  font-weight: 700;
}
.remote-stepper ol {
  display: grid;
  gap: 7px;
  padding: 0;
  margin: 0;
  list-style: none;
}
.remote-stepper li {
  display: flex;
  align-items: center;
  gap: 13px;
  min-height: 58px;
  padding: 0 13px;
  border-radius: 13px;
  color: var(--faint);
  transition:
    color 180ms ease,
    background 180ms ease,
    transform 180ms ease;
}
.remote-stepper li.active {
  color: var(--text);
  background: var(--surface);
  box-shadow: 0 1px 2px rgba(17, 32, 27, 0.04);
  transform: translateX(2px);
}
.remote-stepper li.done {
  color: var(--text);
}
.remote-stepper li strong {
  font-size: var(--font-size-ui);
  font-weight: 650;
}
.remote-step-number {
  display: grid;
  place-items: center;
  flex: 0 0 28px;
  width: 28px;
  height: 28px;
  border: 1px solid var(--border-strong);
  border-radius: 50%;
  color: var(--muted);
  font-size: var(--font-size-small);
  font-weight: 700;
  transition: all 180ms ease;
}
.remote-stepper li.active .remote-step-number {
  border-color: var(--text);
  background: var(--text);
  color: var(--surface);
}
.remote-stepper li.done .remote-step-number {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-foreground);
}
.remote-dialog-main {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  min-width: 0;
  min-height: 0;
}
.remote-dialog-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
  padding: 30px 34px 10px;
}
.remote-dialog-header h2 {
  margin: 0 0 8px;
  font-size: var(--font-size-body);
  font-weight: 600;
  line-height: 1.4;
}
.remote-dialog-header p {
  margin: 0;
  color: var(--muted);
  font-size: var(--font-size-ui);
  line-height: 1.6;
}
.remote-dialog-page {
  min-height: 0;
  overflow: auto;
  padding: 14px 34px 24px;
}
.remote-methods {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  align-content: start;
}
.remote-method {
  position: relative;
  display: grid;
  justify-items: start;
  min-height: 190px;
  padding: 24px;
  border: 1px solid var(--border);
  border-radius: 18px;
  background: var(--surface);
  text-align: left;
  transition:
    border-color 180ms ease,
    box-shadow 180ms ease,
    transform 180ms ease,
    background 180ms ease;
}
.remote-method:hover {
  border-color: var(--border-strong);
  box-shadow: 0 10px 30px rgba(22, 53, 44, 0.08);
  transform: translateY(-2px);
}
.remote-method.selected {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent-soft) 28%, var(--surface));
  box-shadow: 0 0 0 3px var(--ring);
}
.remote-method-icon {
  display: grid;
  place-items: center;
  width: 52px;
  height: 52px;
  margin-bottom: 22px;
  border: 1px solid var(--border);
  border-radius: 15px;
  background: var(--surface-subtle);
  color: var(--muted);
  transition: all 180ms ease;
}
.remote-method.selected .remote-method-icon {
  border-color: var(--text);
  background: var(--text);
  color: var(--surface);
}
.remote-method > strong {
  font-size: 17px;
}
.remote-method > small {
  margin-top: 5px;
  color: var(--muted);
  font-size: var(--font-size-ui);
}
.remote-method-meta {
  align-self: end;
  margin-top: 18px;
  color: var(--accent-strong);
  font-size: var(--font-size-caption);
  font-weight: 650;
}
.remote-config {
  display: grid;
  gap: 22px;
  max-width: 620px;
  padding-top: 8px;
}
.remote-config label,
.remote-browser label {
  display: grid;
  gap: 8px;
}
.remote-config label > span,
.remote-browser label > span {
  font-size: var(--font-size-ui);
  font-weight: 650;
}
.remote-config input,
.remote-config select,
.remote-browser input {
  width: 100%;
  height: 46px;
  padding: 0 13px;
  border-radius: 11px;
}
.remote-config small,
.remote-browser small {
  color: var(--muted);
  font-size: var(--font-size-caption);
  line-height: 1.5;
}
.remote-host-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-top: 4px;
}
.remote-host-list button {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  min-height: 54px;
  padding: 8px 11px;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--surface);
  color: var(--muted);
  text-align: left;
  transition: all 150ms ease;
}
.remote-host-list button:hover {
  border-color: var(--border-strong);
  background: var(--surface-subtle);
}
.remote-host-list button.selected {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.remote-host-list button span {
  display: grid;
  min-width: 0;
}
.remote-host-list button strong {
  overflow: hidden;
  color: var(--text);
  font-size: var(--font-size-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.remote-host-list button small {
  font-size: var(--font-size-caption);
}
.remote-security-note {
  display: flex;
  gap: 13px;
  padding: 16px;
  border: 1px solid color-mix(in srgb, var(--accent) 25%, var(--border));
  border-radius: 13px;
  background: color-mix(in srgb, var(--accent-soft) 52%, var(--surface));
  color: var(--accent-strong);
}
.remote-security-note svg {
  flex: 0 0 auto;
  margin-top: 1px;
}
.remote-security-note strong {
  display: block;
  font-size: var(--font-size-small);
}
.remote-security-note p {
  margin: 4px 0 0;
  color: var(--muted);
  font-size: var(--font-size-caption);
  line-height: 1.55;
}
.remote-connecting {
  display: grid;
  place-items: center;
  align-content: center;
  height: 100%;
  min-height: 330px;
  text-align: center;
}
.remote-spinner {
  display: grid;
  place-items: center;
  width: 68px;
  height: 68px;
  margin-bottom: 21px;
  border-radius: 20px;
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.remote-spinner svg {
  animation: spin 1.05s linear infinite;
}
.remote-inline-spinner {
  animation: spin 1.05s linear infinite;
}
.remote-connecting h3 {
  margin: 0;
  font-size: 16px;
}
.remote-connecting p {
  max-width: 410px;
  margin: 9px 0 22px;
  color: var(--muted);
  font-size: var(--font-size-small);
  line-height: 1.6;
}
.remote-progress {
  width: min(360px, 70%);
  height: 4px;
  overflow: hidden;
  border-radius: 99px;
  background: var(--muted-surface);
}
.remote-progress i {
  display: block;
  width: 38%;
  height: 100%;
  border-radius: inherit;
  background: var(--accent);
  animation: remote-progress 1.5s ease-in-out infinite;
}
.remote-browser {
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr);
  gap: 16px;
  height: 100%;
}
.remote-connected {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 48px;
  padding: 0 15px;
  border-radius: 12px;
  background: var(--accent);
  color: var(--accent-foreground);
}
.remote-connected strong {
  font-size: var(--font-size-ui);
}
.remote-connected span {
  overflow: hidden;
  margin-left: auto;
  opacity: 0.78;
  font-size: var(--font-size-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.remote-path-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 9px;
}
.remote-folder-list {
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 13px;
  background: var(--surface);
}
.remote-folder-list button {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr) auto;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 46px;
  padding: 0 14px;
  border-bottom: 1px solid var(--border);
  text-align: left;
  transition:
    background 140ms ease,
    color 140ms ease;
}
.remote-folder-list button:last-of-type {
  border-bottom: 0;
}
.remote-folder-list button:hover {
  background: var(--surface-subtle);
  color: var(--accent-strong);
}
.remote-folder-list button svg:last-child {
  color: var(--faint);
}
.remote-folder-list button small {
  justify-self: end;
}
.remote-empty {
  margin: 0;
  padding: 32px;
  color: var(--muted);
  font-size: var(--font-size-small);
  text-align: center;
}
.remote-dialog-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 72px;
  padding: 12px 34px 20px;
}
.remote-primary {
  min-width: 112px;
  background: var(--text);
  color: var(--surface);
}
.remote-primary:hover {
  background: #050807;
}
.remote-primary:disabled {
  background: var(--muted-surface);
  color: var(--faint);
}
.wsl-dialog-error {
  margin: 14px 0 0;
  padding: 10px 12px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--danger) 10%, var(--surface));
  color: var(--danger);
  font-size: var(--font-size-caption);
}
.remote-dialog-page > div {
  animation: remote-page-in 180ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes remote-fade {
  from {
    opacity: 0;
  }
}
@keyframes remote-dialog-in {
  from {
    opacity: 0;
    transform: translate(-50%, 10px) scale(0.985);
  }
}
@keyframes remote-page-in {
  from {
    opacity: 0;
    transform: translateX(10px);
  }
}
@keyframes remote-progress {
  0% {
    transform: translateX(-110%);
  }
  55%,
  100% {
    transform: translateX(270%);
  }
}
@media (max-width: 720px) {
  .remote-dialog {
    top: 20px;
    grid-template-columns: 68px minmax(0, 1fr);
    width: calc(100vw - 28px);
    height: calc(100vh - 40px);
  }
  .remote-stepper {
    padding: 22px 10px;
  }
  .remote-stepper-title {
    justify-content: center;
    margin: 0 0 22px;
  }
  .remote-stepper-title {
    font-size: 0;
  }
  .remote-stepper li {
    justify-content: center;
    min-height: 50px;
    padding: 0;
  }
  .remote-stepper li strong {
    display: none;
  }
  .remote-dialog-header {
    padding: 24px 22px 8px;
  }
  .remote-dialog-page {
    padding: 12px 22px 20px;
  }
  .remote-dialog-footer {
    padding: 10px 22px 18px;
  }
  .remote-methods {
    grid-template-columns: 1fr;
  }
  .remote-method {
    min-height: 150px;
  }
}
.remote-stage-log {
  margin: 16px 0 0;
  padding-left: 20px;
  text-align: left;
  color: var(--muted);
  font-size: var(--font-size-ui);
  line-height: 1.8;
}
.remote-stage-log .current {
  color: var(--text);
  font-weight: 600;
}
</style>
