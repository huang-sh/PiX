<script setup lang="ts">
import { Spinner } from "@/components/ui/spinner";
import ActionHint from "@/components/ActionHint.vue";
import { Check, ChevronDown, GitBranch } from "@lucide/vue";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { isSessionRunning } from "../../shared/session";
import { useNoticeStore } from "../stores/notice";
import { useSessionStore } from "../stores/session";
import { useWorkspaceStore } from "../stores/workspace";

const workspace = useWorkspaceStore();
const session = useSessionStore();
const notice = useNoticeStore();
const { t } = useI18n();
const branches = ref<string[]>([]);
const loading = ref(false);
const error = ref("");
const open = ref(false);
let request = 0;
watch(
  () => workspace.project,
  () => {
    request++;
    open.value = false;
    branches.value = [];
    loading.value = false;
  },
  { flush: "sync" },
);
const busy = computed(
  () => Boolean(session.current && isSessionRunning(session.current)) || session.sessions.some((item) => item.running),
);
const unsaved = computed(() =>
  workspace.tabs.some((tab) => tab.kind === "file" && tab.document?.content !== tab.savedContent),
);
const blocked = computed(() =>
  workspace.gitSwitching
    ? t("tools.gitSwitching")
    : busy.value
      ? t("tools.gitBusy")
      : unsaved.value
        ? t("tools.gitUnsaved")
        : "",
);

async function load(show: boolean) {
  if (!show) return;
  const project = workspace.project;
  const ticket = ++request;
  loading.value = true;
  branches.value = [];
  error.value = "";
  try {
    const [names] = await Promise.all([workspace.loadBranches(), workspace.loadGit()]);
    if (workspace.project === project && ticket === request) branches.value = names;
  } catch (failure) {
    if (workspace.project === project && ticket === request) error.value = String(failure);
  } finally {
    if (ticket === request) loading.value = false;
  }
}

async function select(branch: string) {
  if (blocked.value) return;
  const project = workspace.project;
  try {
    await workspace.switchGitBranch(branch);
  } catch (failure) {
    if (workspace.project === project)
      notice.showNotice(failure instanceof Error ? failure.message : String(failure), "error");
  }
}
</script>

<template>
  <DropdownMenu v-if="workspace.project && workspace.git.available" v-model:open="open" @update:open="load">
    <DropdownMenuTrigger as-child
      ><ActionHint :description="blocked || t('tools.gitSwitchHint', { branch: workspace.git.branch })">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          class="git-branch-picker"
          :disabled="Boolean(blocked)"
          :aria-label="t('tools.gitSwitch')"
        >
          <Spinner data-icon="inline-start" v-if="workspace.gitSwitching" aria-hidden="true" />
          <GitBranch data-icon="inline-start" v-else aria-hidden="true" />
          <span>{{ workspace.git.branch || "HEAD" }}</span><ChevronDown data-icon="inline-end" aria-hidden="true" />
        </Button> </ActionHint
    ></DropdownMenuTrigger>
    <DropdownMenuContent
      align="end"
      :side-offset="5"
      :collision-padding="12"
      class="w-max min-w-48 max-w-[min(360px,calc(100vw-24px))]"
    >
      <DropdownMenuGroup>
        <DropdownMenuLabel class="max-w-70 whitespace-normal font-normal">{{
          t("tools.gitSwitchScope")
        }}</DropdownMenuLabel>
        <DropdownMenuLabel v-if="loading">{{ t("tools.gitLoading") }}</DropdownMenuLabel>
        <DropdownMenuLabel v-else-if="error" role="alert">{{ error }}</DropdownMenuLabel>
        <DropdownMenuLabel v-else-if="!branches.length">{{ t("tools.gitNoBranches") }}</DropdownMenuLabel>
        <DropdownMenuItem
          v-for="branch in branches"
          :key="branch"
          :data-git-branch="branch"
          :disabled="Boolean(blocked) || branch === workspace.git.branch"
          :aria-description="branch"
          @select="select(branch)"
        >
          <Check v-if="branch === workspace.git.branch" aria-hidden="true" /><GitBranch v-else aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate">{{ branch }}</span>
        </DropdownMenuItem>
      </DropdownMenuGroup>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

<style scoped>
.git-branch-picker {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 180px;
  height: 28px;
  padding: 0 6px;
  border-radius: 5px;
  color: var(--muted);
  font-size: var(--font-size-caption);
  cursor: pointer;
  -webkit-app-region: no-drag;
}
.git-branch-picker:disabled {
  opacity: 0.55;
  cursor: default;
}
.git-branch-picker:hover:not(:disabled) {
  background: var(--surface-subtle);
}
.git-branch-picker > svg {
  flex-shrink: 0;
}
.git-branch-picker > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.branch-panel .git-branch-picker {
  max-width: 40%;
  flex-shrink: 0;
}
</style>
