<script setup lang="ts">
import { Alert } from "@/components/ui/alert";
import {
  Combobox,
  ComboboxAnchor,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxViewport,
} from "@/components/ui/combobox";
import { Progress } from "@/components/ui/progress";
import { Stepper, StepperItem, StepperIndicator, StepperTitle } from "@/components/ui/stepper";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import ActionHint from "@/components/ActionHint.vue";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Folder,
  MonitorUp,
  Server,
  ShieldCheck,
  TerminalSquare,
  X,
} from "@lucide/vue";
import type { FileNode, WslDistribution, RemoteConnectStage } from "../../../shared/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";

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
    rememberTrigger();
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

let returnFocus: HTMLElement | null = null;
function rememberTrigger() {
  const active = document.activeElement;
  const menu = active?.closest('[role="menu"]');
  const labelledBy = menu?.getAttribute("aria-labelledby")?.split(/\s+/u) ?? [];
  const menuTrigger = labelledBy
    .map((id) => document.getElementById(id))
    .find((element) => element instanceof HTMLElement && element.isConnected);
  const original = menuTrigger ?? active;
  if (original instanceof HTMLElement && original !== document.body && !original.closest("[data-wsl-dialog]"))
    returnFocus = original;
}
function restoreTrigger(event: Event) {
  event.preventDefault();
  if (returnFocus?.isConnected) returnFocus.focus();
  returnFocus = null;
}
</script>

<template>
  <Dialog :open="open" @update:open="!$event && emit('close')">
    <DialogContent
      as="form"
      size="lg"
      :show-close-button="false"
      data-wsl-dialog
      class="grid h-[min(680px,calc(100dvh-48px))] grid-cols-[68px_minmax(0,1fr)] overflow-hidden min-[721px]:grid-cols-[220px_minmax(0,1fr)] data-[size=lg]:max-w-[980px]"
      @submit.prevent
      @open-auto-focus="rememberTrigger"
      @close-auto-focus="restoreTrigger"
    >
      <aside class="remote-stepper">
        <div class="remote-stepper-title"><MonitorUp :size="18" /> {{ t("remote.sidebarTitle") }}</div>
        <Stepper as="ol" :model-value="step" orientation="vertical" class="flex-col">
          <StepperItem
            as="li"
            v-for="(label, index) in steps"
            :key="label"
            :step="index + 1"
            :aria-current="step === index + 1 ? 'step' : undefined"
            class="min-h-14 gap-3 rounded-xl px-3 data-[state=active]:bg-card data-[state=active]:shadow-sm"
          >
            <StepperIndicator class="shrink-0"
              ><Check v-if="step > index + 1" aria-hidden="true" /><template v-else>{{
                index + 1
              }}</template></StepperIndicator
            >
            <StepperTitle class="remote-step-title">{{ label }}</StepperTitle>
          </StepperItem>
        </Stepper>
      </aside>
      <main class="remote-dialog-main">
        <DialogHeader class="flex-row items-start justify-between gap-3 pr-[18px]">
          <div class="min-w-0">
            <DialogTitle>{{ title }}</DialogTitle>
            <DialogDescription>{{ subtitle }}</DialogDescription>
          </div>
          <ActionHint :label="t('common.close')"
            ><Button data-action="wsl-close" variant="ghost" size="icon" type="button" @click="emit('close')">
              <X data-icon="inline-start" /> </Button
          ></ActionHint>
        </DialogHeader>
        <section class="remote-dialog-page">
          <RadioGroup
            :model-value="mode"
            :aria-label="title"
            orientation="horizontal"
            v-if="step === 1"
            class="remote-methods"
          >
            <RadioGroupItem type="button" class="remote-method" value="ssh" @click="choose('ssh')">
              <span class="remote-method-icon"><Server /></span>
              <strong>SSH</strong>
              <small>{{ t("remote.sshSubtitle") }}</small>
              <span v-if="sshHosts.length" class="remote-method-meta">{{
                t(sshHosts.length === 1 ? "remote.oneHostFound" : "remote.hostsFound", { n: sshHosts.length })
              }}</span>
              <span v-else-if="sshLoading" class="remote-method-meta">{{ t("remote.sshChecking") }}</span>
            </RadioGroupItem>
            <RadioGroupItem
              data-action="remote-method-wsl"
              type="button"
              class="remote-method"
              value="wsl"
              @click="choose('wsl')"
            >
              <span class="remote-method-icon"><TerminalSquare /></span>
              <strong>WSL</strong>
              <small>{{ t("remote.wslSubtitle") }}</small>
              <span v-if="distributions.length" class="remote-method-meta">{{
                t(distributions.length === 1 ? "remote.oneDistroFound" : "remote.distrosFound", {
                  n: distributions.length,
                })
              }}</span>
              <span v-else-if="distributionsLoading" class="remote-method-meta">{{ t("remote.distrosChecking") }}</span>
            </RadioGroupItem>
          </RadioGroup>
          <FieldGroup v-else-if="step === 2" class="remote-config">
            <Field v-if="mode === 'ssh'">
              <FieldLabel for="remote-ssh-host">{{ t("remote.sshHostLabel") }}</FieldLabel>
              <Combobox
                :reset-search-term-on-blur="false"
                :reset-search-term-on-select="false"
                open-on-click
                @update:model-value="
                  (value) => {
                    if (typeof value === 'string') host = value;
                  }
                "
              >
                <ComboboxAnchor as-child
                  ><ComboboxInput as-child v-model="host"
                    ><Input id="remote-ssh-host" :placeholder="t('remote.sshHostPlaceholder')" /></ComboboxInput
                ></ComboboxAnchor>
                <ComboboxList v-if="sshHosts.length" class="z-dialog"
                  ><ComboboxViewport
                    ><ComboboxGroup>
                      <ComboboxItem v-for="item in sshHosts" :key="item" :value="item">{{ item }}</ComboboxItem>
                    </ComboboxGroup></ComboboxViewport
                  ></ComboboxList
                >
              </Combobox>
              <FieldDescription>
                <small v-if="sshHosts.length">{{ t("remote.sshHostsDetected") }}</small>
                <small v-else-if="sshLoading">{{ t("remote.sshChecking") }}</small>
                <small v-else>{{ t("remote.sshNoHosts") }}</small>
              </FieldDescription>
              <div v-if="sshHosts.length" class="remote-host-list">
                <Button
                  v-for="item in sshHosts"
                  :key="item"
                  type="button"
                  class="grid h-auto min-h-[54px] min-w-0 grid-cols-[24px_minmax(0,1fr)_auto] justify-start gap-2 whitespace-normal text-left"
                  :variant="host === item ? 'secondary' : 'outline'"
                  :aria-pressed="host === item"
                  @click="host = item"
                >
                  <Server data-icon="inline-start" />
                  <span class="grid min-w-0"
                    ><strong class="truncate">{{ item }}</strong
                    ><small>{{ t("remote.sshConfig") }}</small></span
                  >
                  <Check data-icon="inline-end" v-if="host === item" />
                </Button>
              </div>
            </Field>
            <Field v-else>
              <FieldLabel for="remote-wsl-distro">{{ t("remote.wslDistroLabel") }}</FieldLabel>
              <NativeSelect id="remote-wsl-distro" v-model="distro" data-wsl-distro class="w-full">
                <NativeSelectOption v-for="item in distributions" :key="item.name" :value="item.name">{{
                  item.name
                }}</NativeSelectOption>
              </NativeSelect>
              <FieldDescription>
                <small v-if="selectedDistro?.home">{{
                  t("remote.initialDirectory", { path: selectedDistro.home })
                }}</small>
                <small v-else-if="selectedDistro">{{ t("remote.detectingHome") }}</small>
                <small v-else-if="distributionsLoading">{{ t("remote.distrosChecking") }}</small>
                <small v-else>{{ t("remote.noDistros") }}</small>
              </FieldDescription>
            </Field>
            <div class="flex items-start gap-3">
              <ShieldCheck class="shrink-0" :size="20" />
              <div>
                <strong>{{ t("remote.credentialsLocalTitle") }}</strong>
                <FieldDescription>{{
                  (mode === "ssh" ? t("remote.securitySsh") : t("remote.securityWsl")) + " " + t("remote.securityLocal")
                }}</FieldDescription>
              </div>
            </div>
          </FieldGroup>
          <div v-else-if="step === 3" class="remote-connecting" aria-live="polite">
            <span class="remote-spinner"><Spinner aria-hidden="true" class="size-[30px]" /></span>
            <h3>{{ busy ? t("remote.preparing") : t("remote.finishing") }}</h3>
            <p>{{ t("remote.connectingDetail") }}</p>
            <Progress :model-value="null" class="w-[70%] max-w-[360px]" :aria-label="t('remote.connectingDetail')" />
            <ol v-if="stages?.length" class="remote-stage-log" :aria-label="t('remote.connectionProgress')">
              <li v-for="(stage, index) in stages" :key="index" :class="{ current: index === stages.length - 1 }">
                {{ t(`remote.stages.${stage}`) }}
              </li>
            </ol>
          </div>
          <div v-else class="remote-browser">
            <div class="remote-connected">
              <Check :size="18" /><strong>{{ t("remote.connected") }}</strong>
              <span>{{ mode === "ssh" ? host : distro }}</span>
            </div>
            <Field>
              <FieldLabel for="remote-directory">{{ t("remote.remoteDirectory") }}</FieldLabel>
              <div class="remote-path-row">
                <Input
                  id="remote-directory"
                  v-model="path"
                  data-wsl-path
                  autocomplete="off"
                  @keydown.enter.prevent="browseTypedPath"
                />
                <Button
                  data-action="remote-browse-directory"
                  type="button"
                  variant="outline"
                  :disabled="!canBrowseTypedPath"
                  @click="browseTypedPath"
                >
                  <Spinner data-icon="inline-start" aria-hidden="true" v-if="directoryBusy" />
                  {{ directoryBusy ? t("remote.loading") : t("common.go") }}
                </Button>
              </div>
              <FieldDescription
                ><small>{{ t("remote.selectFolderHint") }}</small></FieldDescription
              >
            </Field>
            <div class="remote-folder-list" :aria-busy="pathLoading">
              <template v-if="pathMatchesListing">
                <Button
                  v-if="path !== '/'"
                  type="button"
                  variant="ghost"
                  class="remote-folder"
                  :disabled="pathLoading"
                  @click="parentDirectory"
                >
                  <Folder data-icon="inline-start" /><span>..</span><small>{{ t("remote.parentDirectory") }}</small>
                </Button>
                <Button
                  v-for="node in directories"
                  :key="node.path"
                  type="button"
                  variant="ghost"
                  class="remote-folder"
                  :disabled="pathLoading"
                  @click="enterDirectory(node)"
                >
                  <Folder data-icon="inline-start" /><span class="truncate">{{ node.name }}</span
                  ><ChevronRight data-icon="inline-end" />
                </Button>
                <Empty v-if="!pathLoading && !directories.length" variant="plain" role="status"
                  ><EmptyDescription>{{ t("remote.noFolders") }}</EmptyDescription></Empty
                >
              </template>
            </div>
          </div>
          <Alert variant="destructive" v-if="error" class="wsl-dialog-error">{{ error }}</Alert>
        </section>
        <DialogFooter class="justify-between pt-3">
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
            <ChevronLeft data-icon="inline-start" /> {{ t("common.back") }}
          </Button>
          <Button v-else data-action="remote-cancel" variant="outline" type="button" @click="emit('close')">{{
            t("common.cancel")
          }}</Button>
          <Button v-if="step === 1" data-action="remote-next" class="remote-primary" type="button" @click="step = 2">
            {{ t("common.next") }} <ChevronRight data-icon="inline-end" />
          </Button>
          <Button
            v-else-if="step === 2"
            data-action="wsl-submit"
            class="remote-primary"
            type="button"
            :disabled="busy || (mode === 'ssh' ? !host.trim() : !distro)"
            @click="connect"
          >
            {{ t("remote.connect") }} <ChevronRight data-icon="inline-end" />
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
        </DialogFooter>
      </main>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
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
.remote-dialog-main {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  min-width: 0;
  min-height: 0;
}
.remote-dialog-page {
  min-height: 0;
  overflow: auto;
  padding: 18px;
}
.remote-methods,
.remote-host-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  align-content: start;
}
.remote-method[aria-checked="true"] {
  background: var(--muted-surface);
  border-color: var(--accent);
}
.remote-method {
  border: 1px solid var(--border);
  border-radius: var(--corner-md);
  display: grid;
  justify-items: start;
  align-content: start;
  gap: 8px;
  height: auto;
  min-width: 0;
  min-height: 190px;
  padding: 20px;
  white-space: normal;
  text-align: left;
}
.remote-method-icon {
  display: grid;
  place-items: center;
  margin-bottom: 12px;
}
.remote-method-meta {
  margin-top: 12px;
}
.remote-config {
  max-width: 620px;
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
  display: grid;
  align-content: start;
  gap: 4px;
  min-height: 0;
  overflow: auto;
}
.remote-folder {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr) auto;
  gap: 7px;
  width: 100%;
  height: auto;
  min-height: 46px;
  text-align: left;
}
.remote-primary {
  min-width: 112px;
}
.wsl-dialog-error {
  margin-top: 14px;
}
@media (max-width: 720px) {
  .remote-stepper {
    padding: 22px 10px;
  }
  .remote-stepper-title {
    justify-content: center;
    margin: 0 0 22px;
    font-size: 0;
  }
  .remote-stepper li {
    justify-content: center;
    min-height: 50px;
    padding: 0;
  }
  .remote-step-title {
    position: absolute;
    clip-path: inset(50%);
    width: 1px;
    height: 1px;
    overflow: hidden;
  }
  .remote-methods,
  .remote-host-list {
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
