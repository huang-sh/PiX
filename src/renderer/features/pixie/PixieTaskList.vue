<script setup lang="ts">
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CirclePause,
  CircleQuestionMark,
  CircleSlash,
  Clock,
  ListChecks,
  LoaderCircle,
} from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { DelegationDestination, PixieTaskRow } from "../../../shared/types";
import Button from "../../components/ui/Button.vue";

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
  running: LoaderCircle,
  completed: CircleCheck,
  failed: CircleAlert,
  interrupted: CirclePause,
  uncertain: CircleQuestionMark,
  cancelled: CircleSlash,
};
type State = keyof typeof statusIcons;
type ScopedTask = PixieTaskRow & { destination: DelegationDestination };

// A row without a destination names no session.
const scoped = (task: PixieTaskRow): task is ScopedTask => Boolean(task.destination);

function taskStatus(task: PixieTaskRow): State {
  if (task.state === "submitting") return "queued";
  if (task.state === "settled") return task.error ? "failed" : "completed";
  return task.state;
}

// One row per delegated session, newest session first. Tasks arrive newest
// first; a session speaks through its live delegation — running before
// queued — and otherwise through its newest one.
const rows = computed(() => {
  const sessions = new Map<string, ScopedTask[]>();
  for (const task of props.tasks) {
    if (!scoped(task)) continue;
    const key = JSON.stringify([task.destination.projectId, task.destination.sessionPath]);
    const tasks = sessions.get(key);
    if (tasks) tasks.push(task);
    else sessions.set(key, [task]);
  }
  return [...sessions].map(([key, tasks]) => {
    const live = (state: State) => tasks.find((task) => taskStatus(task) === state);
    const lead = live("running") ?? live("queued") ?? tasks[0]!;
    return {
      key,
      state: taskStatus(lead),
      count: tasks.length,
      name: props.canvasName(lead.destination),
      // One line per delegation: its purpose, state and error.
      delegations: tasks
        .map((task) => {
          const status = taskStatus(task);
          return `${task.purpose} — ${t(`pixie.taskState.${status}`)}${task.error ? `\n${task.error}` : ""}`;
        })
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
  <Button
    ref="toggle"
    type="button"
    variant="ghost"
    size="icon"
    class="tasks-toggle"
    data-action="pixie-tasks"
    :aria-expanded="open"
    aria-controls="pixie-tasks"
    :aria-label="t('pixie.tasks')"
    :title="t('pixie.tasks')"
    @click="manualOpen = !open"
    @keydown.esc="close"
    ><ListChecks :size="16" aria-hidden="true"
  /></Button>
  <nav
    v-show="open"
    id="pixie-tasks"
    class="pixie-tasks-card"
    aria-labelledby="pixie-tasks-title"
    data-pixie-tasks
    @keydown.esc="close"
  >
    <header class="tasks-card-header">
      <strong id="pixie-tasks-title">{{ t("pixie.tasks") }}</strong>
    </header>
    <div class="tasks-card-body">
      <div v-if="error" class="tasks-list-message tasks-list-error" role="alert">
        <p :title="error">{{ t("pixie.tasksLoadFailed") }}</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-action="pixie-tasks-retry"
          :disabled="loading"
          @click="emit('retry')"
          >{{ t("pixie.retry") }}</Button
        >
      </div>
      <p v-else-if="!rows.length" class="tasks-list-message" role="status">
        {{ t(loading ? "pixie.tasksLoading" : "pixie.tasksEmpty") }}
      </p>
      <ul v-if="rows.length" class="tasks-list">
        <li v-for="row in rows" :key="row.key">
          <button
            type="button"
            class="pixie-canvas-row focus-ring-inside"
            :title="row.delegations"
            :data-pixie-task="row.destination.taskId"
            :data-task-state="row.state"
            @click="emit('open', row.destination)"
          >
            <component
              :is="statusIcons[row.state]"
              :size="15"
              class="task-status-icon"
              :class="{ spin: row.state === 'running' }"
              aria-hidden="true"
            />
            <span class="task-copy">
              <strong>{{ row.name }}</strong>
              <small
                >{{ t(`pixie.taskState.${row.state}`)
                }}<template v-if="row.count > 1">
                  · {{ t("pixie.taskCount", { n: row.count }, row.count) }}</template
                ></small
              >
            </span>
            <ChevronRight :size="13" class="task-arrow" aria-hidden="true" />
          </button>
        </li>
      </ul>
    </div>
  </nav>
</template>

<style scoped>
.tasks-toggle {
  flex: none;
}
.tasks-toggle[aria-expanded="true"] {
  color: var(--accent);
  background: var(--muted-surface);
}
.pixie-tasks-card {
  position: absolute;
  top: calc(var(--panel-header-height) + 10px);
  right: 10px;
  z-index: 30;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0;
  width: min(280px, calc(100% - 20px));
  max-height: min(248px, calc(100% - var(--panel-header-height) - 20px));
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
  background: var(--surface);
  box-shadow: var(--shadow);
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
  margin: 0;
  padding: 0;
  list-style: none;
}
.pixie-canvas-row {
  display: grid;
  grid-template-columns: 15px minmax(0, 1fr) 13px;
  align-items: center;
  gap: 8px;
  width: 100%;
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
:is([data-task-state="running"], [data-task-state="completed"]) .task-status-icon {
  color: var(--accent);
}
[data-task-state="failed"] :is(.task-status-icon, small) {
  color: var(--danger);
}
.tasks-list-message {
  margin: 7px 8px 8px;
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.tasks-list-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--danger);
}
</style>
