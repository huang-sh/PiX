<script setup lang="ts">
import { Bot, ChevronDown, ChevronLeft, ChevronRight, FileText, Network, RefreshCw } from "@lucide/vue";
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type {
  UsageAgent,
  UsageAgentRow,
  UsageDayRow,
  UsageOverview,
  UsageRange,
  UsageSource,
} from "../../../shared/usage";
import {
  emptyAmount,
  usageTokens,
  usageDateBounds,
  USAGE_RANGES,
  USAGE_UNASSIGNED_PROJECT,
} from "../../../shared/usage";
import { desktop } from "../../api";
import Button from "../../components/ui/Button.vue";
import SearchField from "../../components/ui/SearchField.vue";
import SelectField from "../../components/ui/SelectField.vue";
import { useNoticeStore } from "../../stores/notice";
import { useSettingsStore } from "../../stores/settings";

const { t, locale } = useI18n();
const notice = useNoticeStore();
const settings = useSettingsStore();
const range = ref<UsageRange>("30d");
const projectFilter = ref("");
const sessionFilter = ref("");
const sourceFilter = ref<UsageSource>("all");
const dateText = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const initialStart = new Date();
initialStart.setDate(initialStart.getDate() - 29);
const from = ref(dateText(initialStart));
const to = ref(dateText(new Date()));
const choices = ref<UsageOverview["choices"]>();
const sessionChoices = computed(() =>
  (choices.value?.sessions ?? []).filter(
    (session) => !projectFilter.value || session.projectId === projectFilter.value,
  ),
);
const sourceLabels = { all: "allUsage", canvas: "agentCanvas", pixie: "agentPixie", summary: "sourceSummary" };
const projectName = (project: { id: string; name: string }) =>
  project.id === USAGE_UNASSIGNED_PROJECT ? t("settings.usage.unassignedProject") : project.name;
const filterError = computed(() => {
  if (range.value !== "custom") return "";
  try {
    usageDateBounds(from.value, to.value);
    return "";
  } catch {
    return t("settings.usage.invalidDates");
  }
});
watch(
  projectFilter,
  () => {
    sessionFilter.value = "";
  },
  { flush: "sync" },
);
function resetFilters() {
  projectFilter.value = "";
  sessionFilter.value = "";
  sourceFilter.value = "all";
  range.value = "30d";
  sessionSearch.value = "";
  query.value = "";
  status.value = "all";
  sessionPage.value = 1;
  page.value = 1;
  expandedRecord.value = undefined;
  const end = new Date(),
    start = new Date();
  start.setDate(end.getDate() - 29);
  from.value = dateText(start);
  to.value = dateText(end);
}
const overview = ref<UsageOverview>();
const loading = ref(false);
const error = ref("");
let loadSequence = 0;

// Subscription-billed providers (coding plans) the user marked as not billed
// per token; persisted with the app settings, applied by the main process.
const unbilled = computed(
  () => new Set((settings.settings?.app.usage?.unbilledProviders ?? []).map((p) => p.toLowerCase())),
);
const providerOf = (model: string) => {
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : model;
};
async function toggleBilling(provider: string) {
  if (!provider) return;
  const next = new Set(unbilled.value);
  next.has(provider.toLowerCase()) ? next.delete(provider.toLowerCase()) : next.add(provider.toLowerCase());
  try {
    await settings.update("app", { usage: { unbilledProviders: [...next] } });
    await load();
  } catch (e) {
    notice.showNotice(e instanceof Error ? e.message : String(e), "error");
  }
}

const rangeLabels: Record<UsageRange, string> = {
  today: "settings.usage.rangeToday",
  "7d": "settings.usage.range7d",
  "30d": "settings.usage.range30d",
  all: "settings.usage.rangeAll",
  custom: "settings.usage.rangeCustom",
};

// Costs below a dollar still matter for cheap models, so they keep their
// sub-cent precision instead of collapsing to $0.00.
const fmtCost = (value: number, unavailable = false) =>
  unavailable ? "—" : value > 0 ? `$${value >= 1 ? value.toFixed(2) : value.toFixed(4)}` : "$0";
const fmtTokens = (value: number, unavailable = false) =>
  unavailable
    ? "—"
    : new Intl.NumberFormat(locale.value, { notation: "compact", maximumFractionDigits: 1 }).format(value);
const trendMetric = ref<"cost" | "tokens">("cost");
const selectedDay = ref<string>();
const activeDay = computed(
  () => overview.value?.days.find((day) => day.day === selectedDay.value) ?? overview.value?.days.at(-1),
);
const dayValue = (day: UsageDayRow) => (trendMetric.value === "cost" ? day.cost : day.tokens);
const maxDayValue = computed(() => Math.max(0.000001, ...(overview.value?.days.map(dayValue) ?? [])));
const barHeight = (day: UsageDayRow) =>
  dayValue(day) <= 0 ? "2px" : `${Math.max(3, (dayValue(day) / maxDayValue.value) * 100)}%`;
const fmtDay = (day: string) =>
  new Date(`${day}T00:00:00`).toLocaleDateString(locale.value, { month: "short", day: "numeric" });
const dayTitle = (day: UsageDayRow) =>
  `${fmtDay(day.day)} · ${fmtCost(day.cost, day.usageUnavailable)} · ${fmtTokens(day.tokens, day.usageUnavailable)} tokens`;
const expandedAgent = ref<Exclude<UsageSource, "all">>();
const trendChart = ref<HTMLElement>();
async function moveDay(delta: number) {
  const days = overview.value?.days ?? [];
  if (!days.length) return;
  const index = days.findIndex((day) => day.day === activeDay.value?.day);
  selectedDay.value = days[Math.max(0, Math.min(days.length - 1, index + delta))]!.day;
  await nextTick();
  trendChart.value?.querySelector<HTMLButtonElement>(`[data-usage-day="${selectedDay.value}"]`)?.focus();
}
const detail = ref<"models" | "summaries" | "projects" | "sessions">("projects");
const detailOptions = ["projects", "sessions", "models", "summaries"] as const;
const detailLabels = {
  models: "modelsTitle",
  summaries: "summaryHistory",
  projects: "projectsTitle",
  sessions: "sessionsTitle",
};
const sessionSearch = ref("");
const sessionPage = ref(1);
const filteredSessions = computed(() => {
  const text = sessionSearch.value.trim().toLocaleLowerCase();
  return (overview.value?.sessions ?? []).filter(
    (row) =>
      !text || [row.name, row.firstMessage, row.path, row.project?.name].join(" ").toLocaleLowerCase().includes(text),
  );
});
const sessionPages = computed(() => Math.max(1, Math.ceil(filteredSessions.value.length / 10)));
const visibleSessions = computed(() =>
  filteredSessions.value.slice((sessionPage.value - 1) * 10, sessionPage.value * 10),
);
watch([sessionSearch, overview], () => {
  sessionPage.value = 1;
});
function selectProject(id: string) {
  projectFilter.value = id;
  detail.value = "sessions";
}
function selectSession(key: string) {
  sessionFilter.value = key;
}
const detailTabs = ref<HTMLElement>();
async function moveTab(delta: number) {
  const options = detailOptions;
  detail.value =
    options[(options.findIndex((option) => option === detail.value) + delta + options.length) % options.length]!;
  await nextTick();
  detailTabs.value?.querySelector<HTMLButtonElement>(`[data-usage-detail="${detail.value}"]`)?.focus();
}
const sources = {
  canvas: { label: "agentCanvas", icon: Network },
  pixie: { label: "agentPixie", icon: Bot },
  summary: { label: "sourceSummary", icon: FileText },
};
const sourceRows = computed(() => [
  ...(["canvas", "pixie"] as UsageAgent[]).map(
    (agent) =>
      overview.value?.agents.find((row) => row.agent === agent) ?? {
        agent,
        sessions: 0,
        usage: emptyAmount(),
        estimatedCost: 0,
        usageUnavailable: false,
      },
  ),
  {
    agent: "summary" as const,
    sessions: 0,
    usage: overview.value?.summaries?.usage ?? emptyAmount(),
    estimatedCost: overview.value?.summaries?.estimatedCost ?? 0,
    usageUnavailable: summaryUnreported.value,
  },
]);
const costShares = computed(() => (overview.value?.totals.cost ?? 0) > 0);
const sourceShare = (row: Pick<UsageAgentRow, "usage">) => {
  const total = costShares.value ? overview.value?.totals.cost : overview.value && usageTokens(overview.value.totals);
  return total ? (costShares.value ? row.usage.cost : usageTokens(row.usage)) / total : 0;
};
const fmtPercent = (value: number) =>
  new Intl.NumberFormat(locale.value, { style: "percent", maximumFractionDigits: 1 }).format(value);
const fmtTime = (value: string) =>
  new Date(value).toLocaleString(locale.value, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const summaryRecords = computed(() => overview.value?.summaries?.records ?? []);
const summaryUsage = computed(() => overview.value?.summaries?.usage ?? emptyAmount());
const summaryUnreported = computed(
  () =>
    !!overview.value?.summaries?.requests && overview.value.summaries.requests === overview.value.summaries.unavailable,
);
const query = ref("");
const status = ref("all");
const page = ref(1);
const pageSize = 10;
const expandedRecord = ref<string>();
const filteredRecords = computed(() => {
  const text = query.value.trim().toLocaleLowerCase();
  return summaryRecords.value.filter(
    (row) =>
      (status.value === "all" || (status.value === "unreported" ? !row.reported : row.status === status.value)) &&
      (!text ||
        [row.sessionName, row.sessionPath, row.model, row.project?.name].join(" ").toLocaleLowerCase().includes(text)),
  );
});
const pageCount = computed(() => Math.max(1, Math.ceil(filteredRecords.value.length / pageSize)));
const pageRecords = computed(() => filteredRecords.value.slice((page.value - 1) * pageSize, page.value * pageSize));
watch([query, status, summaryRecords], () => {
  page.value = 1;
  expandedRecord.value = undefined;
});

async function load() {
  const sequence = ++loadSequence;
  error.value = "";
  if (filterError.value) {
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const next = await desktop.invoke("usage.overview", {
      range: range.value,
      scope: "all",
      source: sourceFilter.value,
      ...(projectFilter.value ? { projectId: projectFilter.value } : {}),
      ...(sessionFilter.value ? { sessionKey: sessionFilter.value } : {}),
      ...(range.value === "custom" ? { from: from.value, to: to.value } : {}),
    });
    if (sequence === loadSequence) {
      overview.value = next;
      choices.value = next.choices;
      selectedDay.value = undefined;
    }
  } catch (e) {
    if (sequence !== loadSequence) return;
    overview.value = undefined;
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (sequence === loadSequence) loading.value = false;
  }
}

onMounted(load);
watch([range, projectFilter, sessionFilter, sourceFilter, from, to], load);
</script>

<template>
  <section class="settings-card usage-panel" :aria-busy="loading" data-usage-settings>
    <div class="usage-filter-bar">
      <div class="settings-toolbar usage-toolbar">
        <div class="usage-ranges" role="group" :aria-label="t('settings.usage.period')">
          <button
            v-for="option in USAGE_RANGES"
            :key="option"
            type="button"
            :class="{ active: range === option }"
            :aria-pressed="range === option"
            :data-usage-range="option"
            @click="range = option"
          >
            {{ t(rangeLabels[option]) }}
          </button>
        </div>
        <div class="usage-toolbar-right">
          <Button variant="ghost" size="sm" data-usage-reset @click="resetFilters">{{
            t("settings.usage.clearFilters")
          }}</Button>
          <Button
            variant="outline"
            size="sm"
            :disabled="loading || !!filterError"
            data-action="usage-refresh"
            @click="load"
          >
            <RefreshCw :size="14" :class="{ spin: loading }" />
            {{ t(loading ? "settings.usage.refreshing" : "settings.usage.refresh") }}
          </Button>
        </div>
      </div>
      <div v-if="range === 'custom'" class="usage-custom-dates">
        <label>{{ t("settings.usage.fromDate") }}<input v-model="from" type="date" :max="to" data-usage-from /></label>
        <label>{{ t("settings.usage.toDate") }}<input v-model="to" type="date" :min="from" data-usage-to /></label>
      </div>
      <div class="usage-filters">
        <label
          >{{ t("settings.usage.colProject") }}
          <SelectField v-model="projectFilter" data-usage-project>
            <option value="">{{ t("settings.usage.scopeAll") }}</option>
            <option
              v-for="project in choices?.projects ?? []"
              :key="project.id"
              :value="project.id"
              :title="project.path"
            >
              {{ projectName(project) }}
            </option>
          </SelectField>
        </label>
        <label
          >Session
          <SelectField v-model="sessionFilter" data-usage-session>
            <option value="">{{ t("settings.usage.allSessions") }}</option>
            <option v-for="session in sessionChoices" :key="session.key" :value="session.key" :title="session.path">
              {{ session.name }} · {{ session.path.split(/[/\\]/).at(-1) }}
            </option>
          </SelectField>
        </label>
        <label
          >{{ t("settings.usage.usageType") }}
          <SelectField v-model="sourceFilter" data-usage-source>
            <option v-for="value in ['all', 'canvas', 'pixie', 'summary'] as const" :key="value" :value="value">
              {{ t(`settings.usage.${sourceLabels[value]}`) }}
            </option>
          </SelectField>
        </label>
      </div>
    </div>

    <p v-if="error || filterError" class="usage-feedback" role="alert">{{ filterError || error }}</p>
    <p
      v-else-if="overview && !overview.sessionCount && !overview.summaries?.requests"
      class="usage-feedback"
      role="status"
    >
      {{ t("settings.usage.empty") }}
    </p>

    <template v-if="overview && !filterError">
      <div class="usage-headline">
        <div class="usage-card-cost">
          <small
            >{{ range === "custom" ? `${from} – ${to}` : t(rangeLabels[range]) }} ·
            {{ t(`settings.usage.${sourceLabels[sourceFilter]}`) }} · {{ t("settings.usage.cost") }}</small
          >
          <strong>{{ fmtCost(overview.totals.cost, overview.usageUnavailable) }}</strong>
          <span
            >{{ t("settings.usage.todayCost") }}
            <b>{{ fmtCost(overview.today.cost, overview.todayUsageUnavailable) }}</b></span
          >
          <em v-if="overview.estimatedCost > 0" class="usage-est-note">{{
            t("settings.usage.includesEstimated", { v: fmtCost(overview.estimatedCost) })
          }}</em>
        </div>
        <dl class="usage-total-metrics">
          <div v-for="key in ['input', 'output', 'cacheRead', 'cacheWrite'] as const" :key="key">
            <dt>{{ t(`settings.usage.${key === "input" ? "tokensIn" : key === "output" ? "tokensOut" : key}`) }}</dt>
            <dd
              :title="
                overview.usageUnavailable ? t('settings.usage.unreported') : overview.totals[key].toLocaleString()
              "
            >
              {{ fmtTokens(overview.totals[key], overview.usageUnavailable) }}
            </dd>
          </div>
        </dl>
      </div>

      <p v-if="overview.summaries?.unavailable" class="usage-note" role="status" data-usage-unavailable>
        {{ t("settings.usage.unavailableHint", { n: overview.summaries.unavailable }) }}
      </p>

      <div class="usage-analysis">
        <div class="usage-sources usage-surface">
          <div class="usage-section-heading">
            <h3>{{ t("settings.usage.agentsTitle") }}</h3>
            <span>{{ t(costShares ? "settings.usage.costShare" : "settings.usage.tokenShare") }}</span>
          </div>
          <div
            v-for="row in sourceRows"
            :key="row.agent"
            class="usage-source"
            :class="{ selected: sourceFilter === row.agent }"
            :data-usage-source-row="row.agent"
            :data-usage-agent="row.agent === 'summary' ? undefined : row.agent"
          >
            <div class="usage-source-actions">
              <button
                class="usage-source-select"
                :data-usage-source-select="row.agent"
                :aria-pressed="sourceFilter === row.agent"
                @click="sourceFilter = sourceFilter === row.agent ? 'all' : row.agent"
              >
                <span class="usage-source-icon"><component :is="sources[row.agent].icon" :size="17" /></span>
                <span class="usage-agent-name">
                  <strong>{{ t(`settings.usage.${sources[row.agent].label}`) }}</strong>
                  <small
                    >{{
                      row.agent === "summary"
                        ? t("settings.usage.requestCount", { n: overview.summaries?.requests ?? 0 })
                        : t("settings.usage.sessionCount", { n: row.sessions })
                    }}
                    · {{ fmtTokens(usageTokens(row.usage), row.usageUnavailable) }} tokens</small
                  >
                </span>
                <span class="usage-agent-amount">
                  <strong
                    >{{ fmtCost(row.usage.cost, row.usageUnavailable)
                    }}<em
                      v-if="row.estimatedCost > 0"
                      class="usage-est-mark"
                      :title="t('settings.usage.estimatedTip', { v: fmtCost(row.estimatedCost) })"
                      >≈</em
                    ></strong
                  >
                  <small>{{ row.usageUnavailable ? "—" : fmtPercent(sourceShare(row)) }}</small>
                </span>
              </button>
              <button
                class="usage-agent-toggle"
                :data-agent-toggle="row.agent"
                :aria-label="`${t(`settings.usage.${sources[row.agent].label}`)} · ${t('settings.usage.details')}`"
                :aria-expanded="expandedAgent === row.agent"
                :aria-controls="`usage-agent-${row.agent}`"
                @click="expandedAgent = expandedAgent === row.agent ? undefined : row.agent"
              >
                <ChevronDown :size="14" :class="{ rotated: expandedAgent === row.agent }" />
              </button>
            </div>
            <dl v-if="expandedAgent === row.agent" :id="`usage-agent-${row.agent}`" class="usage-agent-details">
              <div v-for="key in ['input', 'output', 'cacheRead', 'cacheWrite'] as const" :key="key">
                <dt>
                  {{ t(`settings.usage.${key === "input" ? "tokensIn" : key === "output" ? "tokensOut" : key}`) }}
                </dt>
                <dd>{{ row.usageUnavailable ? "—" : row.usage[key].toLocaleString() }}</dd>
              </div>
            </dl>
          </div>
          <p class="usage-note">{{ t("settings.usage.sourcesHint") }}</p>
        </div>
        <div class="usage-trend usage-surface">
          <div class="usage-section-heading">
            <h3>{{ t("settings.usage.dailyTitle") }}</h3>
            <div class="usage-switch" role="group" :aria-label="t('settings.usage.dailyTitle')">
              <button
                v-for="metric in ['cost', 'tokens'] as const"
                :key="metric"
                :data-trend-metric="metric"
                :aria-pressed="trendMetric === metric"
                @click="trendMetric = metric"
              >
                {{ metric === "cost" ? t("settings.usage.cost") : "Tokens" }}
              </button>
            </div>
          </div>
          <div class="usage-trend-readout">
            <template v-if="activeDay"
              ><strong>{{
                trendMetric === "cost"
                  ? fmtCost(activeDay.cost, activeDay.usageUnavailable)
                  : fmtTokens(activeDay.tokens, activeDay.usageUnavailable)
              }}</strong
              ><span>{{ fmtDay(activeDay.day) }}</span
              ><small
                >{{
                  trendMetric === "cost"
                    ? `${fmtTokens(activeDay.tokens, activeDay.usageUnavailable)} tokens`
                    : fmtCost(activeDay.cost, activeDay.usageUnavailable)
                }}<template v-if="activeDay.estimatedCost > 0">
                  · ≈{{ fmtCost(activeDay.estimatedCost) }}</template
                ></small
              ></template
            >
          </div>
          <div ref="trendChart" class="usage-chart" :aria-label="t('settings.usage.dailyCostBars')">
            <button
              v-for="day in overview.days"
              :key="day.day"
              class="usage-bar-col"
              :data-usage-day="day.day"
              :aria-label="dayTitle(day)"
              :aria-pressed="activeDay?.day === day.day"
              :tabindex="activeDay?.day === day.day ? 0 : -1"
              :title="dayTitle(day)"
              @focus="selectedDay = day.day"
              @mouseenter="selectedDay = day.day"
              @click="selectedDay = day.day"
              @keydown.left.prevent="moveDay(-1)"
              @keydown.right.prevent="moveDay(1)"
            >
              <span v-if="!day.usageUnavailable" class="usage-bar" :style="{ height: barHeight(day) }"></span>
            </button>
          </div>
          <div class="usage-chart-axis">
            <span>{{ overview.days[0] ? fmtDay(overview.days[0].day) : "—" }}</span><span>{{
              overview.days.length > 1 ? fmtDay(overview.days.at(-1)!.day) : ""
            }}</span>
          </div>
        </div>
      </div>

      <div class="usage-detail-section">
        <div ref="detailTabs" class="usage-detail-tabs" role="tablist" :aria-label="t('settings.usage.details')">
          <button
            v-for="option in detailOptions"
            :id="`usage-tab-${option}`"
            :key="option"
            role="tab"
            :data-usage-detail="option"
            :aria-selected="detail === option"
            :tabindex="detail === option ? 0 : -1"
            :aria-controls="`usage-detail-${option}`"
            @click="detail = option"
            @keydown.right.prevent="moveTab(1)"
            @keydown.left.prevent="moveTab(-1)"
          >
            {{ t(`settings.usage.${detailLabels[option]}`)
            }}<span v-if="option === 'summaries'">{{ overview.summaries?.requests ?? 0 }}</span>
          </button>
        </div>
        <div
          :id="`usage-detail-${detail}`"
          role="tabpanel"
          :aria-labelledby="`usage-tab-${detail}`"
          class="usage-detail-panel"
        >
          <div v-if="detail === 'models'" class="usage-block">
            <div class="usage-table-scroll">
              <table class="usage-table">
                <thead>
                  <tr>
                    <th>{{ t("settings.usage.colModel") }}</th>
                    <th>{{ t("settings.usage.colTokensIn") }}</th>
                    <th>{{ t("settings.usage.colTokensOut") }}</th>
                    <th>{{ t("settings.usage.colCacheR") }}</th>
                    <th>{{ t("settings.usage.colCacheW") }}</th>
                    <th>{{ t("settings.usage.colCost") }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in overview.models" :key="row.model">
                    <td class="usage-model">
                      {{ row.model }}
                      <button
                        type="button"
                        class="usage-sub"
                        :class="{ on: unbilled.has(providerOf(row.model)) }"
                        :title="t('settings.usage.subMarkTitle')"
                        :data-usage-sub="providerOf(row.model)"
                        @click="toggleBilling(providerOf(row.model))"
                      >
                        {{ t("settings.usage.subMark") }}
                      </button>
                    </td>
                    <td>{{ fmtTokens(row.usage.input, row.usageUnavailable) }}</td>
                    <td>{{ fmtTokens(row.usage.output, row.usageUnavailable) }}</td>
                    <td>{{ fmtTokens(row.usage.cacheRead, row.usageUnavailable) }}</td>
                    <td>{{ fmtTokens(row.usage.cacheWrite, row.usageUnavailable) }}</td>
                    <td>
                      <template v-if="unbilled.has(providerOf(row.model))">—</template>
                      <template v-else>
                        {{ fmtCost(row.usage.cost, row.usageUnavailable)
                        }}<em
                          v-if="row.estimatedCost > 0"
                          class="usage-est-mark"
                          :title="t('settings.usage.estimatedTip', { v: fmtCost(row.estimatedCost) })"
                          >≈</em
                        >
                      </template>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div v-if="detail === 'projects'" class="usage-block">
            <div class="usage-table-scroll">
              <table class="usage-table">
                <thead>
                  <tr>
                    <th>{{ t("settings.usage.colProject") }}</th>
                    <th>{{ t("settings.usage.sessions") }}</th>
                    <th>Tokens</th>
                    <th>{{ t("settings.usage.colTokensIn") }}</th>
                    <th>{{ t("settings.usage.colTokensOut") }}</th>
                    <th>{{ t("settings.usage.colCost") }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in overview.projects" :key="row.id">
                    <td class="usage-model" :title="row.path">
                      <button class="usage-drill" :data-usage-project-row="row.id" @click="selectProject(row.id)">
                        {{ projectName(row) }}
                      </button>
                    </td>
                    <td>{{ row.sessions }}</td>
                    <td>{{ fmtTokens(usageTokens(row.usage), row.usageUnavailable) }}</td>
                    <td>{{ fmtTokens(row.usage.input, row.usageUnavailable) }}</td>
                    <td>{{ fmtTokens(row.usage.output, row.usageUnavailable) }}</td>
                    <td>
                      {{ fmtCost(row.usage.cost, row.usageUnavailable)
                      }}<em
                        v-if="row.estimatedCost > 0"
                        class="usage-est-mark"
                        :title="t('settings.usage.estimatedTip', { v: fmtCost(row.estimatedCost) })"
                        >≈</em
                      >
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div v-if="detail === 'sessions'" class="usage-block">
            <SearchField
              v-model="sessionSearch"
              class="usage-search"
              :placeholder="t('settings.usage.searchSessions')"
              :aria-label="t('settings.usage.searchSessions')"
              data-usage-session-search
            />
            <div class="usage-table-scroll">
              <table class="usage-table usage-session-table">
                <thead>
                  <tr>
                    <th>Session</th>
                    <th>{{ t("settings.usage.colProject") }}</th>
                    <th>Agent</th>
                    <th>Tokens</th>
                    <th>{{ t("settings.usage.colTokensIn") }}</th>
                    <th>{{ t("settings.usage.colTokensOut") }}</th>
                    <th>{{ t("settings.usage.colCost") }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in visibleSessions" :key="row.key">
                    <td class="usage-model" :title="row.path">
                      <button class="usage-drill" :data-usage-session-row="row.key" @click="selectSession(row.key)">
                        {{ row.name || row.firstMessage || row.path.split(/[/\\]/).at(-1) }}
                      </button>
                    </td>
                    <td>{{ row.project?.name || t("settings.usage.unassignedProject") }}</td>
                    <td>{{ t(row.agent === "pixie" ? "settings.usage.agentPixie" : "settings.usage.agentCanvas") }}</td>
                    <td>{{ fmtTokens(usageTokens(row.usage), row.usageUnavailable) }}</td>
                    <td>{{ fmtTokens(row.usage.input, row.usageUnavailable) }}</td>
                    <td>{{ fmtTokens(row.usage.output, row.usageUnavailable) }}</td>
                    <td>
                      {{ fmtCost(row.usage.cost, row.usageUnavailable)
                      }}<em
                        v-if="row.estimatedCost > 0"
                        class="usage-est-mark"
                        :title="t('settings.usage.estimatedTip', { v: fmtCost(row.estimatedCost) })"
                        >≈</em
                      >
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-if="!filteredSessions.length" class="usage-feedback">{{ t("settings.usage.noMatches") }}</p>
            <div class="usage-pagination">
              <span>{{ t("settings.usage.sessionCount", { n: filteredSessions.length }) }}</span>
              <div>
                <Button
                  variant="ghost"
                  size="icon"
                  :aria-label="t('settings.usage.previousPage')"
                  :disabled="sessionPage === 1"
                  data-usage-session-prev
                  @click="sessionPage--"
                  ><ChevronLeft :size="16"
                /></Button>
                <span>{{ sessionPage }} / {{ sessionPages }}</span>
                <Button
                  variant="ghost"
                  size="icon"
                  :aria-label="t('settings.usage.nextPage')"
                  :disabled="sessionPage === sessionPages"
                  data-usage-session-next
                  @click="sessionPage++"
                  ><ChevronRight :size="16"
                /></Button>
              </div>
            </div>
          </div>

          <div v-if="detail === 'summaries'" class="usage-block usage-summary-history" data-summary-history>
            <div class="usage-summary-totals">
              <div>
                <small>{{ t("settings.usage.cost") }}</small><strong data-summary-cost
                  >{{ summaryUnreported ? "—" : fmtCost(summaryUsage.cost)
                  }}<em
                    v-if="overview.summaries?.estimatedCost"
                    class="usage-est-mark"
                    :title="t('settings.usage.estimatedTip', { v: fmtCost(overview.summaries.estimatedCost) })"
                    >≈</em
                  ></strong
                >
              </div>
              <div>
                <small>{{ t("settings.usage.tokensIn") }}</small><strong>{{
                  summaryUnreported ? "—" : fmtTokens(summaryUsage.input)
                }}</strong>
              </div>
              <div>
                <small>{{ t("settings.usage.tokensOut") }}</small><strong>{{
                  summaryUnreported ? "—" : fmtTokens(summaryUsage.output)
                }}</strong>
              </div>
              <div>
                <small>{{ t("settings.usage.requests") }}</small><strong>{{
                  overview.summaries?.requests ?? 0
                }}</strong>
              </div>
            </div>
            <p class="usage-note">
              {{ t("settings.usage.summaryIncluded") }}
              <template v-if="overview.summaries?.unavailable">{{
                t("settings.usage.unavailableHint", { n: overview.summaries.unavailable })
              }}</template>
            </p>
            <div class="usage-record-filters">
              <SearchField
                v-model="query"
                class="usage-search"
                :placeholder="t('settings.usage.searchRecords')"
                :aria-label="t('settings.usage.searchRecords')"
                data-summary-search
              />
              <SelectField v-model="status" :aria-label="t('settings.usage.status')" data-summary-status
                ><option value="all">{{ t("settings.usage.allStatuses") }}</option>
                <option v-for="value in ['completed', 'error', 'aborted']" :key="value" :value="value">
                  {{ t(`settings.usage.summaryStatus.${value}`) }}
                </option>
                <option value="unreported">{{ t("settings.usage.unreported") }}</option></SelectField
              >
            </div>
            <p v-if="!summaryRecords.length" class="usage-feedback">{{ t("settings.usage.summaryEmpty") }}</p>
            <div v-else-if="!filteredRecords.length" class="usage-no-matches">
              <p>{{ t("settings.usage.noMatches") }}</p>
              <Button
                variant="ghost"
                size="sm"
                data-summary-clear
                @click="
                  query = '';
                  status = 'all';
                "
                >{{ t("settings.usage.clearFilters") }}</Button
              >
            </div>
            <div v-else class="usage-table-scroll">
              <table class="usage-table usage-record-table">
                <thead>
                  <tr>
                    <th>{{ t("settings.usage.summarySource") }}</th>
                    <th>{{ t("settings.usage.colModel") }}</th>
                    <th>Tokens</th>
                    <th>{{ t("settings.usage.colCost") }}</th>
                    <th>{{ t("settings.usage.status") }}</th>
                  </tr>
                </thead>
                <tbody>
                  <template v-for="row in pageRecords" :key="row.id">
                    <tr data-summary-record>
                      <td class="usage-record-source">
                        <button
                          class="usage-record-toggle"
                          :aria-expanded="expandedRecord === row.id"
                          :aria-controls="`usage-record-${row.id}`"
                          @click="expandedRecord = expandedRecord === row.id ? undefined : row.id"
                        >
                          <ChevronRight :size="14" :class="{ rotated: expandedRecord === row.id }" /><span
                            ><strong :title="row.sessionPath">{{ row.sessionName }}</strong
                            ><small
                              >{{ fmtTime(row.timestamp) }} ·
                              {{
                                t(
                                  row.scope === "session"
                                    ? "settings.usage.sessionSummary"
                                    : "settings.usage.intervalSummary",
                                )
                              }}</small
                            ></span
                          >
                        </button>
                      </td>
                      <td class="usage-model" :title="row.model">{{ row.model }}</td>
                      <td>{{ row.reported ? fmtTokens(usageTokens(row.usage)) : "—" }}</td>
                      <td>
                        {{ row.reported ? fmtCost(row.usage.cost) : "—"
                        }}<em
                          v-if="row.estimatedCost > 0"
                          class="usage-est-mark"
                          :title="t('settings.usage.estimatedTip', { v: fmtCost(row.estimatedCost) })"
                          >≈</em
                        >
                      </td>
                      <td>
                        <span class="usage-status" :data-status="row.status">{{
                          t(`settings.usage.summaryStatus.${row.status}`)
                        }}</span><small v-if="!row.reported" class="usage-unreported">{{
                          t("settings.usage.unreported")
                        }}</small>
                      </td>
                    </tr>
                    <tr v-if="expandedRecord === row.id" :id="`usage-record-${row.id}`" class="usage-record-expanded">
                      <td colspan="5">
                        <dl>
                          <div v-for="key in ['input', 'output', 'cacheRead', 'cacheWrite'] as const" :key="key">
                            <dt>
                              {{
                                t(
                                  `settings.usage.${key === "input" ? "tokensIn" : key === "output" ? "tokensOut" : key}`,
                                )
                              }}
                            </dt>
                            <dd>{{ row.reported ? row.usage[key].toLocaleString() : "—" }}</dd>
                          </div>
                        </dl>
                        <p v-if="row.project">{{ row.project.name }}</p>
                        <code>{{ row.sessionPath }}</code><small>{{
                          new Date(row.timestamp).toLocaleString(locale)
                        }}</small>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>
            <div v-if="summaryRecords.length" class="usage-pagination">
              <span
                >{{
                  t("settings.usage.recordWindow", {
                    n: summaryRecords.length,
                    total: overview.summaries?.requests ?? 0,
                  })
                }}<template v-if="query || status !== 'all'">
                  · {{ t("settings.usage.matches", { n: filteredRecords.length }) }}</template
                ></span
              >
              <div>
                <Button
                  variant="ghost"
                  size="icon"
                  :aria-label="t('settings.usage.previousPage')"
                  :disabled="page === 1"
                  data-summary-prev
                  @click="
                    page--;
                    expandedRecord = undefined;
                  "
                  ><ChevronLeft :size="16" /></Button
                ><span>{{ page }} / {{ pageCount }}</span
                ><Button
                  variant="ghost"
                  size="icon"
                  :aria-label="t('settings.usage.nextPage')"
                  :disabled="page === pageCount"
                  data-summary-next
                  @click="
                    page++;
                    expandedRecord = undefined;
                  "
                  ><ChevronRight :size="16"
                /></Button>
              </div>
            </div>
          </div>
        </div>
      </div>
      <p class="usage-note">{{ t("settings.usage.costSourceNote") }}</p>
    </template>
  </section>
</template>

<style scoped>
.usage-panel {
  container-type: inline-size;
  display: grid;
  gap: 24px;
  padding: 0 18px 18px;
  overflow: clip;
}
.usage-filter-bar {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--surface);
  margin: 0 -18px;
  border-bottom: 1px solid var(--border);
}
.usage-toolbar {
  justify-content: space-between;
}
.usage-filters {
  display: grid;
  grid-template-columns: 1fr 1.6fr 1fr;
  gap: 12px;
  padding: 0 16px 16px;
}
.usage-filters label,
.usage-custom-dates label {
  display: grid;
  gap: 6px;
  min-width: 0;
  color: var(--muted);
  font-size: 11px;
}
.usage-filters select,
.usage-custom-dates input {
  min-width: 0;
  width: 100%;
  height: var(--control-height);
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  color: var(--text);
  background-color: var(--surface);
  font-size: 12px;
}
.usage-custom-dates {
  display: flex;
  gap: 12px;
  padding: 0 16px 16px;
}
.usage-drill {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--accent-strong, var(--accent));
  cursor: pointer;
  text-align: left;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
}
.usage-drill:hover {
  text-decoration: underline;
}
.usage-session-table {
  min-width: 650px;
}
.usage-toolbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.usage-ranges,
.usage-switch {
  display: inline-flex;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.usage-ranges button,
.usage-switch button {
  padding: 5px 10px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  cursor: pointer;
}
.usage-ranges button.active,
.usage-switch button[aria-pressed="true"] {
  background: var(--accent-soft);
  color: var(--accent-strong, var(--accent));
}
.usage-panel button:disabled {
  opacity: 0.4;
  cursor: default;
}
.usage-headline {
  display: grid;
  grid-template-columns: minmax(160px, 1fr) 2fr;
  gap: 24px;
  padding: 4px 0 8px;
  align-items: center;
}
.usage-card-cost {
  display: grid;
  justify-items: start;
  gap: 6px;
}
.usage-card-cost small,
.usage-card-cost > span {
  color: var(--muted);
  font-size: 12px;
}
.usage-card-cost > strong {
  font-size: 36px;
  letter-spacing: -1px;
  line-height: 1.2;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.usage-card-cost b {
  margin-left: 6px;
  color: var(--text);
  font-weight: 500;
}
.usage-total-metrics {
  margin: 0;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 20px;
}
.usage-total-metrics dt {
  color: var(--muted);
  font-size: 12px;
  margin-bottom: 7px;
}
.usage-total-metrics dd {
  margin: 0;
  font-size: 21px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.usage-analysis {
  display: grid;
  grid-template-columns: 1fr 1fr;
  align-items: start;
  gap: 16px;
}
.usage-surface {
  min-width: 0;
  padding: 18px;
  border: 1px solid var(--border);
  border-radius: 12px;
}
.usage-section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.usage-section-heading h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.usage-section-heading > span {
  color: var(--muted);
  font-size: 11px;
}
.usage-source {
  --source-color: var(--accent);
  padding: 0 6px;
  margin: 0 -6px;
  border-radius: 6px;
}
.usage-source.selected {
  background: color-mix(in srgb, var(--source-color) 7%, transparent);
}
.usage-source[data-usage-source-row="summary"] {
  --source-color: #279878;
}
.usage-source-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 28px;
  align-items: center;
  gap: 3px;
}
.usage-source[data-usage-agent="pixie"] {
  --source-color: #9470db;
}
.usage-source + .usage-source {
  border-top: 1px solid var(--border);
}
.usage-source-select {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) auto;
  width: 100%;
  gap: 10px;
  align-items: center;
  padding: 13px 0;
  border: 0;
  background: transparent;
  text-align: left;
  color: var(--text);
  cursor: pointer;
}
.usage-agent-toggle {
  display: grid;
  place-items: center;
  width: 28px;
  height: 32px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
}
.usage-agent-toggle:hover {
  background: var(--muted-surface);
}
.usage-source-select:hover .usage-agent-name strong {
  color: var(--source-color);
}
.usage-source-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  color: var(--source-color);
  background: color-mix(in srgb, var(--source-color) 10%, transparent);
}
.usage-agent-name,
.usage-agent-amount {
  display: grid;
  gap: 4px;
}
.usage-agent-name strong {
  font-size: 13px;
  font-weight: 500;
}
.usage-agent-name small,
.usage-agent-amount small {
  color: var(--muted);
  font-size: 11px;
}
.usage-agent-amount {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.usage-agent-amount strong {
  font-size: 15px;
  font-weight: 600;
}
.usage-agent-toggle > svg {
  color: var(--muted);
  transition: transform 0.15s;
}
.usage-agent-toggle > svg.rotated {
  transform: rotate(180deg);
}
.usage-agent-details {
  margin: 0 0 14px 42px;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 16px;
  font-size: 12px;
}
.usage-agent-details div {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.usage-agent-details dt {
  color: var(--muted);
}
.usage-agent-details dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.usage-note,
.usage-est-note {
  margin: 0;
  font-size: 11px;
  color: var(--muted);
  font-style: normal;
  line-height: 1.6;
}
.usage-est-mark {
  margin-left: 4px;
  color: var(--muted);
  font-style: normal;
  cursor: help;
}
.usage-switch {
  padding: 2px;
  border: 0;
  background: var(--muted-surface);
}
.usage-switch button {
  font-size: 11px;
  padding: 3px 8px;
}
.usage-trend-readout {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  min-height: 40px;
  padding-top: 13px;
}
.usage-trend-readout strong {
  font-size: 19px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.usage-trend-readout span,
.usage-trend-readout small {
  color: var(--muted);
  font-size: 11px;
}
.usage-trend-readout small {
  margin-left: auto;
}
.usage-chart {
  display: flex;
  height: 94px;
  gap: 3px;
  align-items: stretch;
  border-bottom: 1px solid var(--border);
  margin-top: 6px;
}
.usage-bar-col {
  display: flex;
  align-items: flex-end;
  justify-content: center;
  flex: 1;
  min-width: 0;
  border: 0;
  padding: 0;
  background: transparent;
  cursor: pointer;
}
.usage-bar {
  display: block;
  width: 100%;
  max-width: 24px;
  border-radius: 3px 3px 0 0;
  background: color-mix(in srgb, var(--accent) 32%, transparent);
}
.usage-bar-col[aria-pressed="true"] .usage-bar,
.usage-bar-col:hover .usage-bar {
  background: var(--accent);
}
.usage-chart-axis {
  display: flex;
  justify-content: space-between;
  margin-top: 7px;
  color: var(--muted);
  font-size: 10px;
}
.usage-detail-section {
  min-width: 0;
}
.usage-detail-tabs {
  display: flex;
  gap: 22px;
  border-bottom: 1px solid var(--border);
}
.usage-detail-tabs button {
  display: flex;
  align-items: center;
  gap: 6px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  padding: 0 0 11px;
  font-size: 13px;
  color: var(--muted);
  cursor: pointer;
}
.usage-detail-tabs button[aria-selected="true"] {
  color: var(--accent-strong, var(--accent));
  border-bottom-color: var(--accent);
}
.usage-detail-tabs button span {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--muted-surface);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}
.usage-detail-panel {
  min-width: 0;
  padding-top: 16px;
}
.usage-block {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.usage-summary-totals {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  padding: 4px 0;
  gap: 16px;
}
.usage-summary-totals > div {
  display: grid;
  gap: 5px;
}
.usage-summary-totals small {
  color: var(--muted);
  font-size: 11px;
}
.usage-summary-totals strong {
  font-size: 19px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.usage-record-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}
.usage-search {
  flex: 1 1 200px;
}
.usage-record-filters select {
  height: var(--control-height);
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background-color: var(--surface);
  color: var(--text);
  font-size: 12px;
}
.usage-table-scroll {
  min-width: 0;
  overflow-x: auto;
}
.usage-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.usage-table th {
  padding: 8px 10px;
  text-align: right;
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
.usage-table td {
  padding: 11px 10px;
  border-bottom: 1px solid var(--border);
  text-align: right;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.usage-table th:first-child,
.usage-table td:first-child {
  text-align: left;
  padding-left: 0;
}
.usage-model {
  font-family: var(--font-mono, monospace);
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.usage-record-table {
  min-width: 570px;
}
.usage-record-source {
  max-width: 280px;
  min-width: 170px;
}
.usage-record-toggle {
  display: flex;
  width: 100%;
  align-items: center;
  text-align: left;
  gap: 6px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text);
  cursor: pointer;
}
.usage-record-toggle > span {
  min-width: 0;
}
.usage-record-toggle strong {
  display: block;
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
}
.usage-record-toggle small {
  display: block;
  margin-top: 5px;
  color: var(--muted);
  font-size: 10px;
}
.usage-record-toggle > svg {
  flex-shrink: 0;
  color: var(--muted);
}
.usage-record-toggle > svg.rotated {
  transform: rotate(90deg);
}
.usage-record-expanded td {
  background: var(--muted-surface);
  padding: 14px 16px !important;
  white-space: normal;
}
.usage-record-expanded dl {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 16px;
  margin: 0 0 12px;
}
.usage-record-expanded dt {
  color: var(--muted);
  font-size: 11px;
  margin-bottom: 4px;
}
.usage-record-expanded dd {
  margin: 0;
}
.usage-record-expanded code {
  display: block;
  overflow-wrap: anywhere;
  white-space: normal;
  max-width: 65ch;
  font-size: 11px;
  color: var(--muted);
}
.usage-record-expanded small {
  display: block;
  color: var(--muted);
  margin-top: 6px;
}
.usage-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
}
.usage-status::before {
  content: "";
  width: 5px;
  height: 5px;
  background: #279878;
  border-radius: 50%;
}
.usage-status[data-status="error"]::before {
  background: var(--danger, #c05050);
}
.usage-status[data-status="aborted"]::before {
  background: var(--muted);
}
.usage-unreported {
  display: block;
  color: var(--muted);
  font-size: 10px;
  margin-top: 4px;
}
.usage-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--muted);
}
.usage-pagination > div {
  display: flex;
  align-items: center;
  gap: 10px;
}
.usage-feedback,
.usage-no-matches {
  color: var(--muted);
  font-size: 12px;
  text-align: center;
  padding: 24px 0;
}
.usage-sub {
  margin-left: 7px;
  padding: 1px 7px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: transparent;
  color: var(--muted);
  font-size: 10px;
  font-family: inherit;
  cursor: pointer;
}
.usage-sub:hover {
  border-color: var(--accent);
  color: var(--text);
}
.usage-sub.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-strong, var(--accent));
}
@container (max-width: 720px) {
  .usage-analysis {
    grid-template-columns: 1fr;
  }
  .usage-total-metrics {
    grid-template-columns: 1fr 1fr;
    gap: 16px;
  }
  .usage-headline {
    grid-template-columns: minmax(120px, 1fr) 1.4fr;
    gap: 18px;
  }
  .usage-card-cost > strong {
    font-size: 30px;
  }
}
@container (max-width: 420px) {
  .usage-headline {
    grid-template-columns: 1fr;
  }
  .usage-filters {
    grid-template-columns: 1fr;
  }
  .usage-summary-totals {
    grid-template-columns: 1fr 1fr;
  }
  .usage-detail-tabs {
    gap: 14px;
  }
}
</style>
