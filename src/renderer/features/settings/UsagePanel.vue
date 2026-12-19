<script setup lang="ts">
import { Spinner } from "@/components/ui/spinner";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import ActionHint from "@/components/ActionHint.vue";
import { Pagination, PaginationNext, PaginationPrevious } from "@/components/ui/pagination";
import { Table, TableHead, TableBody, TableHeader, TableRow, TableCell } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Card, CardContent } from "@/components/ui/card";
import { Bot, ChevronDown, ChevronLeft, ChevronRight, FileText, Network, RefreshCw } from "@lucide/vue";
import { defineAsyncComponent, computed, nextTick, onMounted, ref, watch } from "vue";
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
import { Button } from "@/components/ui/button";
import SearchField from "../../components/SearchField.vue";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { useNoticeStore } from "../../stores/notice";
import { useSettingsStore } from "../../stores/settings";
import { Input } from "@/components/ui/input";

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
const UsageChart = defineAsyncComponent(() => import("./UsageChart.vue"));
const chartDays = computed(
  () =>
    overview.value?.days.map((day) => ({
      day: day.day,
      value: day.usageUnavailable ? null : dayValue(day),
    })) ?? [],
);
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
const pageSize = 10;
const visibleSessions = computed(() =>
  filteredSessions.value.slice((sessionPage.value - 1) * pageSize, sessionPage.value * pageSize),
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

const pageRecords = computed(() => filteredRecords.value.slice((page.value - 1) * pageSize, page.value * pageSize));
watch(page, () => {
  expandedRecord.value = undefined;
});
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
  <Card class="usage-panel" :aria-busy="loading" data-usage-settings
    ><CardContent class="contents">
      <div class="usage-filter-bar">
        <div class="settings-toolbar usage-toolbar">
          <RadioGroup
            v-model="range"
            variant="segmented"
            orientation="horizontal"
            :aria-label="t('settings.usage.period')"
          >
            <RadioGroupItem
              variant="segment"
              :value="option"
              v-for="option in USAGE_RANGES"
              :key="option"
              :data-usage-range="option"
            >
              {{ t(rangeLabels[option]) }}
            </RadioGroupItem>
          </RadioGroup>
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
              <Spinner data-icon="inline-start" v-if="loading" /><RefreshCw
                data-icon="inline-start"
                v-else
                aria-hidden="true"
              />
              {{ t(loading ? "settings.usage.refreshing" : "settings.usage.refresh") }}
            </Button>
          </div>
        </div>
        <div v-if="range === 'custom'" class="usage-custom-dates">
          <Field class="min-w-0 gap-1.5"
            ><FieldLabel class="text-xs" for="usage-from">{{ t("settings.usage.fromDate") }}</FieldLabel
            ><Input id="usage-from" v-model="from" type="date" :max="to" data-usage-from
          /></Field>
          <Field class="min-w-0 gap-1.5"
            ><FieldLabel class="text-xs" for="usage-to">{{ t("settings.usage.toDate") }}</FieldLabel
            ><Input id="usage-to" v-model="to" type="date" :min="from" data-usage-to
          /></Field>
        </div>
        <FieldGroup class="usage-filters">
          <Field class="min-w-0 gap-1.5"
            ><FieldLabel class="text-xs" for="usage-projectFilter">{{ t("settings.usage.colProject") }}</FieldLabel
            ><NativeSelect id="usage-projectFilter" class="w-full" v-model="projectFilter" data-usage-project>
              <NativeSelectOption value="">{{ t("settings.usage.scopeAll") }}</NativeSelectOption>
              <NativeSelectOption
                v-for="project in choices?.projects ?? []"
                :key="project.id"
                :value="project.id"
                :title="project.path"
              >
                {{ projectName(project) }}
              </NativeSelectOption>
            </NativeSelect>
          </Field>
          <Field class="min-w-0 gap-1.5"
            ><FieldLabel class="text-xs" for="usage-sessionFilter">Session</FieldLabel
            ><NativeSelect id="usage-sessionFilter" class="w-full" v-model="sessionFilter" data-usage-session>
              <NativeSelectOption value="">{{ t("settings.usage.allSessions") }}</NativeSelectOption>
              <NativeSelectOption
                v-for="session in sessionChoices"
                :key="session.key"
                :value="session.key"
                :title="session.path"
              >
                {{ session.name }} · {{ session.path.split(/[/\\]/).at(-1) }}
              </NativeSelectOption>
            </NativeSelect>
          </Field>
          <Field class="min-w-0 gap-1.5"
            ><FieldLabel class="text-xs" for="usage-sourceFilter">{{ t("settings.usage.usageType") }}</FieldLabel
            ><NativeSelect id="usage-sourceFilter" class="w-full" v-model="sourceFilter" data-usage-source>
              <NativeSelectOption
                v-for="value in ['all', 'canvas', 'pixie', 'summary'] as const"
                :key="value"
                :value="value"
              >
                {{ t(`settings.usage.${sourceLabels[value]}`) }}
              </NativeSelectOption>
            </NativeSelect>
          </Field></FieldGroup
        >
      </div>

      <Alert v-if="error || filterError" variant="destructive">{{ filterError || error }}</Alert>
      <Empty
        v-else-if="overview && !overview.sessionCount && !overview.summaries?.requests"
        variant="plain"
        role="status"
        ><EmptyDescription>{{ t("settings.usage.empty") }}</EmptyDescription></Empty
      >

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
              <ActionHint
                :description="
                  overview.usageUnavailable ? t('settings.usage.unreported') : overview.totals[key].toLocaleString()
                "
              >
                <dd tabindex="0">{{ fmtTokens(overview.totals[key], overview.usageUnavailable) }}</dd></ActionHint
              >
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
            <Collapsible
              :open="expandedAgent === row.agent"
              @update:open="expandedAgent = $event ? row.agent : undefined"
              v-for="row in sourceRows"
              :key="row.agent"
              class="usage-source"
              :class="{ selected: sourceFilter === row.agent }"
              :data-usage-source-row="row.agent"
              :data-usage-agent="row.agent === 'summary' ? undefined : row.agent"
            >
              <div class="usage-source-actions">
                <Button
                  variant="ghost"
                  class="usage-source-select h-auto"
                  :data-usage-source-select="row.agent"
                  :aria-pressed="sourceFilter === row.agent"
                  @click="sourceFilter = sourceFilter === row.agent ? 'all' : row.agent"
                >
                  <span class="usage-source-icon"
                    ><component :is="sources[row.agent].icon" data-icon="inline-start" aria-hidden="true"
                  /></span>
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
                        :aria-description="t('settings.usage.estimatedTip', { v: fmtCost(row.estimatedCost) })"
                        >≈</em
                      ></strong
                    >
                    <small>{{ row.usageUnavailable ? "—" : fmtPercent(sourceShare(row)) }}</small>
                  </span>
                </Button>
                <CollapsibleTrigger as-child
                  ><Button
                    variant="ghost"
                    size="icon-sm"
                    class="usage-agent-toggle"
                    :data-agent-toggle="row.agent"
                    :aria-label="`${t(`settings.usage.${sources[row.agent].label}`)} · ${t('settings.usage.details')}`"
                  >
                    <ChevronDown data-icon="inline-end" :class="{ rotated: expandedAgent === row.agent }" /> </Button
                ></CollapsibleTrigger>
              </div>
              <CollapsibleContent
                ><dl class="usage-agent-details">
                  <div v-for="key in ['input', 'output', 'cacheRead', 'cacheWrite'] as const" :key="key">
                    <dt>
                      {{ t(`settings.usage.${key === "input" ? "tokensIn" : key === "output" ? "tokensOut" : key}`) }}
                    </dt>
                    <dd>{{ row.usageUnavailable ? "—" : row.usage[key].toLocaleString() }}</dd>
                  </div>
                </dl></CollapsibleContent
              >
            </Collapsible>
            <p class="usage-note">{{ t("settings.usage.sourcesHint") }}</p>
          </div>
          <div class="usage-trend usage-surface">
            <div class="usage-section-heading">
              <h3>{{ t("settings.usage.dailyTitle") }}</h3>
              <RadioGroup
                v-model="trendMetric"
                variant="segmented"
                orientation="horizontal"
                :aria-label="t('settings.usage.dailyTitle')"
              >
                <RadioGroupItem
                  variant="segment"
                  :value="metric"
                  v-for="metric in ['cost', 'tokens'] as const"
                  :key="metric"
                  :data-trend-metric="metric"
                >
                  {{ metric === "cost" ? t("settings.usage.cost") : "Tokens" }}
                </RadioGroupItem>
              </RadioGroup>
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
              <UsageChart
                v-if="chartDays.some((day) => day.value !== null)"
                :days="chartDays"
                :active="activeDay?.day"
              />
              <ActionHint v-for="day in overview.days" :key="day.day" :label="dayTitle(day)"
                ><Button
                  variant="ghost"
                  size="sm"
                  class="usage-bar-col h-full"
                  :data-usage-day="day.day"
                  :aria-pressed="activeDay?.day === day.day"
                  :tabindex="activeDay?.day === day.day ? 0 : -1"
                  @focus="selectedDay = day.day"
                  @mouseenter="selectedDay = day.day"
                  @click="selectedDay = day.day"
                  @keydown.left.prevent="moveDay(-1)"
                  @keydown.right.prevent="moveDay(1)"
                >
                </Button
              ></ActionHint>
            </div>
            <div class="usage-chart-axis">
              <span>{{ overview.days[0] ? fmtDay(overview.days[0].day) : "—" }}</span><span>{{
                overview.days.length > 1 ? fmtDay(overview.days.at(-1)!.day) : ""
              }}</span>
            </div>
          </div>
        </div>

        <Tabs v-model="detail" class="min-w-0 gap-0">
          <TabsList variant="line" class="usage-detail-tabs" :aria-label="t('settings.usage.details')">
            <TabsTrigger
              v-for="option in detailOptions"
              :key="option"
              :value="option"
              :data-usage-detail="option"
              @click="detail = option"
            >
              {{ t(`settings.usage.${detailLabels[option]}`)
              }}<span v-if="option === 'summaries'">{{ overview.summaries?.requests ?? 0 }}</span>
            </TabsTrigger></TabsList
          >
          <TabsContent :key="detail" :value="detail" class="usage-detail-panel">
            <div v-if="detail === 'models'" class="usage-block">
              <Table class="usage-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>{{ t("settings.usage.colModel") }}</TableHead>
                    <TableHead>{{ t("settings.usage.colTokensIn") }}</TableHead>
                    <TableHead>{{ t("settings.usage.colTokensOut") }}</TableHead>
                    <TableHead>{{ t("settings.usage.colCacheR") }}</TableHead>
                    <TableHead>{{ t("settings.usage.colCacheW") }}</TableHead>
                    <TableHead>{{ t("settings.usage.colCost") }}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow v-for="row in overview.models" :key="row.model">
                    <TableCell class="usage-model">
                      {{ row.model }}
                      <ActionHint :label="t('settings.usage.subMarkTitle')"
                        ><Button
                          type="button"
                          :variant="unbilled.has(providerOf(row.model)) ? 'secondary' : 'outline'"
                          size="xs"
                          class="usage-sub h-auto"
                          :data-usage-sub="providerOf(row.model)"
                          @click="toggleBilling(providerOf(row.model))"
                        >
                          {{ t("settings.usage.subMark") }}
                        </Button></ActionHint
                      >
                    </TableCell>
                    <TableCell>{{ fmtTokens(row.usage.input, row.usageUnavailable) }}</TableCell>
                    <TableCell>{{ fmtTokens(row.usage.output, row.usageUnavailable) }}</TableCell>
                    <TableCell>{{ fmtTokens(row.usage.cacheRead, row.usageUnavailable) }}</TableCell>
                    <TableCell>{{ fmtTokens(row.usage.cacheWrite, row.usageUnavailable) }}</TableCell>
                    <TableCell>
                      <template v-if="unbilled.has(providerOf(row.model))">—</template>
                      <template v-else>
                        {{ fmtCost(row.usage.cost, row.usageUnavailable)
                        }}<em
                          v-if="row.estimatedCost > 0"
                          class="usage-est-mark"
                          :aria-description="t('settings.usage.estimatedTip', { v: fmtCost(row.estimatedCost) })"
                          >≈</em
                        >
                      </template>
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </div>

            <div v-if="detail === 'projects'" class="usage-block">
              <Table class="usage-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>{{ t("settings.usage.colProject") }}</TableHead>
                    <TableHead>{{ t("settings.usage.sessions") }}</TableHead>
                    <TableHead>Tokens</TableHead>
                    <TableHead>{{ t("settings.usage.colTokensIn") }}</TableHead>
                    <TableHead>{{ t("settings.usage.colTokensOut") }}</TableHead>
                    <TableHead>{{ t("settings.usage.colCost") }}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow v-for="row in overview.projects" :key="row.id">
                    <TableCell class="usage-model" :aria-description="row.path">
                      <Button
                        variant="link"
                        size="xs"
                        class="usage-drill h-auto"
                        :data-usage-project-row="row.id"
                        @click="selectProject(row.id)"
                      >
                        <span class="truncate">{{ projectName(row) }}</span>
                      </Button>
                    </TableCell>
                    <TableCell>{{ row.sessions }}</TableCell>
                    <TableCell>{{ fmtTokens(usageTokens(row.usage), row.usageUnavailable) }}</TableCell>
                    <TableCell>{{ fmtTokens(row.usage.input, row.usageUnavailable) }}</TableCell>
                    <TableCell>{{ fmtTokens(row.usage.output, row.usageUnavailable) }}</TableCell>
                    <TableCell>
                      {{ fmtCost(row.usage.cost, row.usageUnavailable)
                      }}<em
                        v-if="row.estimatedCost > 0"
                        class="usage-est-mark"
                        :aria-description="t('settings.usage.estimatedTip', { v: fmtCost(row.estimatedCost) })"
                        >≈</em
                      >
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </div>

            <div v-if="detail === 'sessions'" class="usage-block">
              <SearchField
                v-model="sessionSearch"
                class="usage-search"
                :placeholder="t('settings.usage.searchSessions')"
                :aria-label="t('settings.usage.searchSessions')"
                data-usage-session-search
              />
              <Table class="usage-table usage-session-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>Session</TableHead>
                    <TableHead>{{ t("settings.usage.colProject") }}</TableHead>
                    <TableHead>Agent</TableHead>
                    <TableHead>Tokens</TableHead>
                    <TableHead>{{ t("settings.usage.colTokensIn") }}</TableHead>
                    <TableHead>{{ t("settings.usage.colTokensOut") }}</TableHead>
                    <TableHead>{{ t("settings.usage.colCost") }}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow v-for="row in visibleSessions" :key="row.key">
                    <TableCell class="usage-model" :aria-description="row.path">
                      <Button
                        variant="link"
                        size="xs"
                        class="usage-drill h-auto"
                        :data-usage-session-row="row.key"
                        @click="selectSession(row.key)"
                      >
                        <span class="truncate">{{
                          row.name || row.firstMessage || row.path.split(/[/\\]/).at(-1)
                        }}</span>
                      </Button>
                    </TableCell>
                    <TableCell>{{ row.project?.name || t("settings.usage.unassignedProject") }}</TableCell>
                    <TableCell>{{
                      t(row.agent === "pixie" ? "settings.usage.agentPixie" : "settings.usage.agentCanvas")
                    }}</TableCell>
                    <TableCell>{{ fmtTokens(usageTokens(row.usage), row.usageUnavailable) }}</TableCell>
                    <TableCell>{{ fmtTokens(row.usage.input, row.usageUnavailable) }}</TableCell>
                    <TableCell>{{ fmtTokens(row.usage.output, row.usageUnavailable) }}</TableCell>
                    <TableCell>
                      {{ fmtCost(row.usage.cost, row.usageUnavailable)
                      }}<em
                        v-if="row.estimatedCost > 0"
                        class="usage-est-mark"
                        :aria-description="t('settings.usage.estimatedTip', { v: fmtCost(row.estimatedCost) })"
                        >≈</em
                      >
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>
              <Empty v-if="!filteredSessions.length" variant="plain" role="status"
                ><EmptyDescription>{{ t("settings.usage.noMatches") }}</EmptyDescription></Empty
              >
              <div class="usage-pagination">
                <span>{{ t("settings.usage.sessionCount", { n: filteredSessions.length }) }}</span>
                <Pagination
                  v-slot="{ pageCount }"
                  v-model:page="sessionPage"
                  :total="filteredSessions.length"
                  :items-per-page="pageSize"
                  class="m-0 w-auto items-center gap-2"
                  :aria-label="t('settings.usage.sessionsTitle')"
                >
                  <PaginationPrevious size="icon" :aria-label="t('settings.usage.previousPage')" data-usage-session-prev
                    ><ChevronLeft
                  /></PaginationPrevious>
                  <span class="tabular-nums">{{ sessionPage }} / {{ pageCount }}</span>
                  <PaginationNext size="icon" :aria-label="t('settings.usage.nextPage')" data-usage-session-next
                    ><ChevronRight
                  /></PaginationNext>
                </Pagination>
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
                      :aria-description="
                        t('settings.usage.estimatedTip', { v: fmtCost(overview.summaries.estimatedCost) })
                      "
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
                <NativeSelect
                  class="w-full"
                  v-model="status"
                  :aria-label="t('settings.usage.status')"
                  data-summary-status
                  ><NativeSelectOption value="all">{{ t("settings.usage.allStatuses") }}</NativeSelectOption>
                  <NativeSelectOption v-for="value in ['completed', 'error', 'aborted']" :key="value" :value="value">
                    {{ t(`settings.usage.summaryStatus.${value}`) }}
                  </NativeSelectOption>
                  <NativeSelectOption value="unreported">{{
                    t("settings.usage.unreported")
                  }}</NativeSelectOption></NativeSelect
                >
              </div>
              <Empty v-if="!summaryRecords.length" variant="plain" role="status"
                ><EmptyDescription>{{ t("settings.usage.summaryEmpty") }}</EmptyDescription></Empty
              >
              <Empty v-else-if="!filteredRecords.length" variant="plain"
                ><EmptyDescription>{{ t("settings.usage.noMatches") }}</EmptyDescription>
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
              </Empty>
              <Table v-else class="usage-table usage-record-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>{{ t("settings.usage.summarySource") }}</TableHead>
                    <TableHead>{{ t("settings.usage.colModel") }}</TableHead>
                    <TableHead>Tokens</TableHead>
                    <TableHead>{{ t("settings.usage.colCost") }}</TableHead>
                    <TableHead>{{ t("settings.usage.status") }}</TableHead>
                  </TableRow>
                </TableHeader>
                <Collapsible
                  as-child
                  v-for="row in pageRecords"
                  :key="row.id"
                  :open="expandedRecord === row.id"
                  @update:open="expandedRecord = $event ? row.id : undefined"
                  ><TableBody>
                    <TableRow data-summary-record>
                      <TableCell class="usage-record-source">
                        <CollapsibleTrigger as-child
                          ><Button variant="ghost" class="usage-record-toggle h-auto">
                            <ChevronRight
                              data-icon="inline-start"
                              :class="{ rotated: expandedRecord === row.id }"
                            /><span
                              ><strong :aria-description="row.sessionPath">{{ row.sessionName }}</strong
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
                          </Button></CollapsibleTrigger
                        >
                      </TableCell>
                      <TableCell class="usage-model" :aria-description="row.model">{{ row.model }}</TableCell>
                      <TableCell>{{ row.reported ? fmtTokens(usageTokens(row.usage)) : "—" }}</TableCell>
                      <TableCell>
                        {{ row.reported ? fmtCost(row.usage.cost) : "—"
                        }}<em
                          v-if="row.estimatedCost > 0"
                          class="usage-est-mark"
                          :aria-description="t('settings.usage.estimatedTip', { v: fmtCost(row.estimatedCost) })"
                          >≈</em
                        >
                      </TableCell>
                      <TableCell>
                        <Badge
                          :variant="row.status === 'error' ? 'destructive' : 'secondary'"
                          class="usage-status"
                          :data-status="row.status"
                          >{{ t(`settings.usage.summaryStatus.${row.status}`) }}</Badge><small
                          v-if="!row.reported"
                          class="usage-unreported"
                          >{{ t("settings.usage.unreported") }}</small
                        >
                      </TableCell>
                    </TableRow>
                    <CollapsibleContent as-child
                      ><TableRow class="usage-record-expanded">
                        <TableCell colspan="5">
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
                        </TableCell>
                      </TableRow></CollapsibleContent
                    >
                  </TableBody></Collapsible
                >
              </Table>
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
                <Pagination
                  v-slot="{ pageCount }"
                  v-model:page="page"
                  :total="filteredRecords.length"
                  :items-per-page="pageSize"
                  class="m-0 w-auto items-center gap-2"
                  :aria-label="t('settings.usage.summaryHistory')"
                >
                  <PaginationPrevious size="icon" :aria-label="t('settings.usage.previousPage')" data-summary-prev
                    ><ChevronLeft
                  /></PaginationPrevious>
                  <span class="tabular-nums">{{ page }} / {{ pageCount }}</span>
                  <PaginationNext size="icon" :aria-label="t('settings.usage.nextPage')" data-summary-next
                    ><ChevronRight
                  /></PaginationNext>
                </Pagination>
              </div>
            </div> </TabsContent
        ></Tabs>
        <p class="usage-note">{{ t("settings.usage.costSourceNote") }}</p>
      </template>
    </CardContent></Card
  >
</template>

<style scoped>
.usage-panel {
  container-type: inline-size;
  grid-template-columns: minmax(0, 1fr);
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
  padding: 16px 16px 12px;
  justify-content: space-between;
}
.usage-filters {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr) minmax(0, 1fr);
  gap: 12px;
  padding: 0 16px 16px;
}
.usage-custom-dates {
  display: flex;
  gap: 12px;
  padding: 0 16px 16px;
}
.usage-drill {
  padding: 0;
  text-align: left;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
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
  --source-color: var(--success);
}
.usage-source-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 28px;
  align-items: center;
  gap: 3px;
}
.usage-source[data-usage-agent="pixie"] {
  --source-color: var(--running);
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
  text-align: left;
}
.usage-agent-toggle {
  display: grid;
  place-items: center;
  width: 28px;
  height: 32px;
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
  position: relative;
  display: flex;
  height: 94px;
  align-items: stretch;
  border-bottom: 1px solid var(--border);
  margin-top: 6px;
}
.usage-bar-col {
  position: relative;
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
.usage-chart-axis {
  display: flex;
  justify-content: space-between;
  margin-top: 7px;
  color: var(--muted);
  font-size: 10px;
}
.usage-detail-tabs {
  width: 100%;
  justify-content: flex-start;
  gap: 8px;
  overflow-x: auto;
  border-bottom: 1px solid var(--border);
}
.usage-detail-tabs button {
  flex: none;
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
  grid-template-columns: minmax(0, 1fr);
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
.usage-table {
  font-variant-numeric: tabular-nums;
}
.usage-table :is(th, td):not(:first-child) {
  text-align: right;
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
  justify-content: flex-start;
  text-align: left;
  gap: 6px;
  padding: 0;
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
.usage-sub {
  margin-left: 7px;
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
}
</style>
