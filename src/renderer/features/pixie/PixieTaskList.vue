<script setup lang="ts">
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ItemGroup, Item } from "@/components/ui/item";
import { Alert } from "@/components/ui/alert";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import ActionHint from "@/components/ActionHint.vue";
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CirclePause,
  CircleQuestionMark,
  CircleSlash,
  Clock,
  ListChecks,
} from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { DelegationDestination, PixieTaskRow } from "../../../shared/types";
import { Button } from "@/components/ui/button";

const props = defineProps<{
  tasks: readonly PixieTaskRow[];
  /** Names the delegated session a destination points at. */
  canvasName: (destination: DelegationDestination) => string;
  conversationId?: string;
  loading?: boolean;
  error?: string;
}>();
const emit = defineEmits<{ open: [destination: DelegationDestination]; retry: [] }>();
const { t } = useI18n();
const toggle = ref<InstanceType<typeof Button>>();
const manualOpen = ref<boolean>();

const statusIcons = {
  queued: Clock,
  running: Spinner,
  completed: CircleCheck,
  failed: CircleAlert,
  interrupted: CirclePause,
  uncertain: CircleQuestionMark,
  cancelled: CircleSlash,
};
type State = keyof typeof statusIcons;
type ScopedTask = PixieTaskRow & { destination: DelegationDestination };

// A failed admission can identify a canvas without providing a node to open.
const scoped = (task: PixieTaskRow): task is ScopedTask => Boolean(task.destination);

function taskStatus(task: PixieTaskRow): State {
  if (task.state === "submitting") return "queued";
  if (task.state === "settled") return task.error ? "failed" : "completed";
  return task.state;
}

// Group by project and canvas. Prefer a running or queued delegation over the newest settled one.
const rows = computed(() => {
  const sessions = new Map<string, ScopedTask[]>();
  for (const task of props.tasks) {
    if (!scoped(task)) continue;
    const key = JSON.stringify([task.destination.projectId, task.destination.canvasId]);
    const tasks = sessions.get(key);
    if (tasks) tasks.push(task);
    else sessions.set(key, [task]);
  }
  return [...sessions].map(([key, tasks]) => {
    const nodes = tasks.map((task) => ({
      destination: task.destination,
      purpose: task.purpose,
      error: task.error,
      state: taskStatus(task),
    }));
    const live = (state: State) => nodes.find((node) => node.state === state);
    const lead = live("running") ?? live("queued") ?? nodes[0]!;
    return {
      key,
      state: lead.state,
      nodes,
      name: props.canvasName(lead.destination),
      delegations: nodes
        .map(({ purpose, state, error }) => `${purpose} — ${t(`pixie.taskState.${state}`)}${error ? `\n${error}` : ""}`)
        .join("\n"),
      destination: lead.destination,
    };
  });
});

const open = computed(() => manualOpen.value ?? rows.value.length > 0);
watch(
  () => props.conversationId,
  () => {
    manualOpen.value = undefined;
  },
);

function close(event: KeyboardEvent) {
  if (!open.value) return;
  event.preventDefault();
  event.stopPropagation();
  manualOpen.value = false;
  toggle.value?.$el.focus();
}
</script>

<template>
  <Popover :open="open" @update:open="manualOpen = $event"
    ><PopoverTrigger as-child
      ><ActionHint :label="t('pixie.nodes')"
        ><Button
          v-bind="$attrs"
          ref="toggle"
          type="button"
          :variant="open ? 'secondary' : 'ghost'"
          size="icon"
          data-action="pixie-tasks"
          :aria-expanded="open"
          @keydown.esc="close"
          ><ListChecks data-icon="inline-start" aria-hidden="true" /></Button
      ></ActionHint>
    </PopoverTrigger>
    <PopoverContent
      inline
      align="end"
      :side-offset="12"
      :collision-padding="10"
      update-position-strategy="always"
      @open-auto-focus.prevent
      @close-auto-focus.prevent
      @interact-outside.prevent
      class="pixie-tasks-card"
      aria-labelledby="pixie-tasks-title"
      data-pixie-tasks
      @keydown.esc="close"
    >
      <header class="tasks-card-header">
        <strong id="pixie-tasks-title">{{ t("pixie.nodes") }}</strong>
      </header>
      <div class="tasks-card-body">
        <Alert v-if="error" class="flex items-center justify-between gap-2" variant="destructive">
          <p :aria-description="error">{{ t("pixie.nodesLoadFailed") }}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-action="pixie-tasks-retry"
            :disabled="loading"
            @click="emit('retry')"
            >{{ t("pixie.retry") }}</Button
          >
        </Alert>
        <Empty v-else-if="!rows.length" variant="plain" role="status"
          ><EmptyDescription>{{ t(loading ? "pixie.nodesLoading" : "pixie.nodesEmpty") }}</EmptyDescription></Empty
        >
        <ItemGroup as="ul" v-if="rows.length" class="tasks-list">
          <Collapsible v-for="row in rows" :key="row.key" as-child>
            <Item as="li" size="xs" class="gap-0 p-0">
              <!-- Leave room for the disclosure button if the hint flips to the right. -->
              <ActionHint
                side="left"
                :side-offset="row.nodes.length > 1 ? 32 : undefined"
                :description="row.delegations"
                ><Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  class="pixie-canvas-row min-w-0 flex-1 focus-ring-inside"
                  :data-pixie-task="row.destination.nodeId"
                  :data-canvas-id="row.destination.canvasId"
                  :data-task-state="row.state"
                  @click="emit('open', row.destination)"
                >
                  <component
                    data-icon="inline-start"
                    :is="statusIcons[row.state]"
                    class="task-status-icon"
                    aria-hidden="true"
                  />
                  <span class="task-copy">
                    <strong>{{ row.name }}</strong>
                    <small
                      >{{ t(`pixie.taskState.${row.state}`)
                      }}<template v-if="row.nodes.length > 1">
                        · {{ t("pixie.nodeCount", { n: row.nodes.length }, row.nodes.length) }}</template
                      ></small
                    >
                  </span>
                </Button>
              </ActionHint>
              <template v-if="row.nodes.length > 1">
                <CollapsibleTrigger as-child>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    class="task-toggle focus-ring-inside"
                    :aria-label="row.name + ' · ' + t('pixie.nodes')"
                  >
                    <ChevronRight class="task-arrow" aria-hidden="true" />
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent class="w-full min-w-0 pl-5">
                  <Button
                    v-for="node in row.nodes"
                    :key="node.destination.nodeId"
                    type="button"
                    variant="ghost"
                    size="sm"
                    class="w-full justify-start focus-ring-inside"
                    :data-pixie-node="node.destination.nodeId"
                    :data-task-state="node.state"
                    @click="emit('open', node.destination)"
                  >
                    <component :is="statusIcons[node.state]" class="task-status-icon" aria-hidden="true" />
                    <span class="truncate">{{ node.purpose }}</span>
                    <span class="sr-only">{{ t(`pixie.taskState.${node.state}`) }}</span>
                  </Button>
                </CollapsibleContent>
              </template>
            </Item>
          </Collapsible>
        </ItemGroup>
      </div>
    </PopoverContent></Popover
  >
</template>

<style scoped>
.pixie-tasks-card {
  width: min(280px, var(--reka-popover-content-available-width));
  max-height: min(248px, var(--reka-popover-content-available-height));
  padding: 4px;
  gap: 0;
  overflow: hidden;
}
.tasks-card-header {
  flex: none;
  margin: 0 4px;
  padding: 6px 4px 7px;
  border-bottom: 1px solid var(--border);
}
.tasks-card-body {
  min-height: 0;
  padding-top: 3px;
  overflow: auto;
  overscroll-behavior: contain;
}
.tasks-list {
  gap: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}
.pixie-canvas-row {
  display: grid;
  grid-template-columns: 15px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 5px 8px;
  border-radius: 8px;
  text-align: left;
}
.pixie-canvas-row:hover {
  background: var(--muted-surface);
}
.task-copy {
  display: grid;
  min-width: 0;
}
.task-copy strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.task-status-icon,
.task-copy small {
  color: var(--muted);
}
.task-copy small {
  font-size: var(--font-size-caption);
}
.task-arrow {
  color: var(--faint);
}
.task-toggle[aria-expanded="true"] .task-arrow {
  transform: rotate(90deg);
}
:is([data-task-state="running"], [data-task-state="completed"]) .task-status-icon {
  color: var(--accent);
}
[data-task-state="failed"] :is(.task-status-icon, small) {
  color: var(--danger);
}
</style>
