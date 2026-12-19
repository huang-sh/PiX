<script setup lang="ts">
import { Spinner } from "@/components/ui/spinner";
import ActionHint from "@/components/ActionHint.vue";
import SettingField from "./SettingField.vue";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import Disclosure from "@/components/Disclosure.vue";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from "@/components/ui/card";
import {
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
} from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import SearchField from "../../components/SearchField.vue";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import CustomModelForm from "./CustomModelForm.vue";
import SettingRow from "./SettingRow.vue";
import { useModelsContext, useSettingsDraftContext } from "./settings-context";

const { t } = useI18n();
const { draft, rows, optionLabel } = useSettingsDraftContext();
const {
  modelQuery,
  addingCustomModel,
  editingCustomModel,
  providers,
  providerFilter,
  runtimeBusy,
  providerBusy,
  runtimeError,
  providerFilters,
  filteredProviders,
  providerSections,
  providerModels,
  selectedProvider,
  editingProvider,
  toggleProvider,
  toggleProviderSetup,
  loadRuntime,
  customModelSaved,
  selectedRuntimeModel,
  selectedThinkingLevels,
  modelThinkingOverride,
  setModelThinkingOverride,
  setAllCycling,
  cyclingSuggestions,
  modelType,
  modelTypeFilters,
  filterModelType,
  isChatModel,
} = useModelsContext();
</script>

<template>
  <div class="model-workspace">
    <section class="model-overview" :aria-label="t('settings.modelOverview')">
      <div class="model-default-summary">
        <span class="model-overview-icon"><Box :size="20" aria-hidden="true" /></span>
        <div>
          <span class="model-eyebrow" :aria-description="t('settings.defaultModelHint')">{{
            t("settings.defaultModelLabel")
          }}</span>
          <h2 data-default-model>{{ draft?.effective.defaultModel || t("settings.noDefaultModel") }}</h2>
          <span v-if="draft?.effective.defaultProvider" class="model-summary-provider">{{
            draft?.effective.defaultProvider
          }}</span>
        </div>
      </div>
      <Button as="a" variant="ghost" size="sm" class="no-underline" href="#model-preferences"
        ><SlidersHorizontal data-icon="inline-start" />{{ t("settings.modelPreferences")
        }}<ChevronDown data-icon="inline-end"
      /></Button>
    </section>
    <section class="model-card" :aria-busy="runtimeBusy">
      <div class="settings-toolbar model-toolbar">
        <SearchField
          v-model="modelQuery"
          data-model-search
          :aria-label="t('settings.searchModels')"
          :placeholder="t('settings.searchModels')"
        />
        <ActionHint :description="t('settings.refreshModelsHint')"
          ><Button
            variant="outline"
            :disabled="runtimeBusy || !!providerBusy"
            data-model-refresh
            :aria-label="t(runtimeBusy ? 'settings.refreshingModels' : 'settings.refreshModels')"
            @click="loadRuntime(true)"
            ><Spinner data-icon="inline-start" v-if="runtimeBusy" /><RefreshCw
              data-icon="inline-start"
              v-else
              aria-hidden="true"
            /><span class="settings-toolbar-label">{{
              t(runtimeBusy ? "settings.refreshingModels" : "settings.refreshModels")
            }}</span></Button
          ></ActionHint
        >
        <Button
          v-if="!addingCustomModel"
          variant="outline"
          data-add-custom-model
          :disabled="runtimeBusy || !!providerBusy"
          @click="
            editingCustomModel = undefined;
            addingCustomModel = true;
          "
          ><Plus data-icon="inline-start" />{{ t("settings.addCustomModel") }}</Button
        >
      </div>
      <CustomModelForm
        v-if="addingCustomModel"
        :model="editingCustomModel"
        @saved="customModelSaved"
        @cancel="
          addingCustomModel = false;
          editingCustomModel = undefined;
        "
      />
      <!-- Model type and connection status narrow the same list, so they sit on one row. -->
      <div class="model-filters">
        <RadioGroup
          class="flex w-auto flex-wrap items-center gap-1"
          orientation="horizontal"
          :model-value="modelType"
          :aria-label="t('settings.modelTypeFilterLabel')"
        >
          <RadioGroupItem
            variant="segment"
            v-for="filter in modelTypeFilters"
            :key="filter.id"
            :data-model-type-filter="filter.id"
            :value="filter.id"
            @click="filterModelType(filter.id)"
          >
            {{ t(`settings.modelTypes.${filter.id}`) }}<Badge variant="outline">{{ filter.count }}</Badge>
          </RadioGroupItem>
        </RadioGroup>
        <RadioGroup
          class="flex w-auto flex-wrap items-center gap-1"
          orientation="horizontal"
          v-model="providerFilter"
          :aria-label="t('settings.providerFilterLabel')"
        >
          <RadioGroupItem
            variant="segment"
            v-for="filter in providerFilters"
            :key="filter.id"
            :data-provider-filter="filter.id"
            :value="filter.id"
          >
            {{ t(`settings.providerFilters.${filter.id}`) }}<Badge variant="outline">{{ filter.count }}</Badge>
          </RadioGroupItem>
        </RadioGroup>
        <span class="model-result-count" role="status">{{
          t("settings.providerResults", { n: filteredProviders.length })
        }}</span>
      </div>
      <Alert v-if="runtimeError" variant="destructive">
        <CircleAlert :size="18" />
        <div>
          <strong>{{ t("settings.modelLoadError") }}</strong>
          <p>{{ runtimeError }}</p>
        </div></Alert
      >
      <Empty v-if="runtimeBusy && !providers.length" role="status">
        <EmptyHeader>
          <EmptyMedia variant="icon"><Spinner class="size-[18px]" aria-hidden="true" /></EmptyMedia>
          <EmptyTitle>{{ t("settings.loadingProviders") }}</EmptyTitle>
        </EmptyHeader>
      </Empty>
      <Empty v-else-if="!filteredProviders.length && !runtimeError" class="model-empty">
        <EmptyHeader>
          <EmptyMedia variant="icon"><Search :size="18" aria-hidden="true" /></EmptyMedia>
          <EmptyTitle>{{ t("settings.noMatchingModels") }}</EmptyTitle>
          <EmptyDescription>{{ t("settings.modelSearchHint") }}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            v-if="modelQuery || providerFilter !== 'all' || modelType !== 'all'"
            variant="outline"
            @click="
              modelQuery = '';
              providerFilter = 'all';
              filterModelType('all');
            "
            >{{ t("settings.modelResetFilters") }}</Button
          >
        </EmptyContent>
      </Empty>
      <template v-else-if="filteredProviders.length">
        <template v-for="section in providerSections" :key="section.id">
          <header class="provider-section-title" :data-provider-section="section.id">
            <h2 class="ui-eyebrow">
              {{ section.label }}<Badge variant="outline">{{ section.providers.length }}</Badge>
            </h2>
          </header>
          <Card :data-provider-section-grid="section.id"
            ><CardContent class="px-0">
              <section
                v-for="provider in section.providers"
                :key="provider.id"
                class="provider-group"
                :class="{ configured: !!provider.status, 'is-selected': selectedProvider === provider }"
                :data-provider="provider.id"
              >
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  class="provider-model-toggle h-auto justify-start whitespace-normal"
                  :aria-expanded="selectedProvider === provider"
                  :aria-controls="selectedProvider === provider ? 'model-details-panel' : undefined"
                  @click="
                    providerModels(provider).length
                      ? toggleProvider(provider, $event)
                      : toggleProviderSetup(provider, $event)
                  "
                >
                  <span class="provider-identity">
                    <span class="provider-icon" aria-hidden="true">{{ provider.name.slice(0, 1).toUpperCase() }}</span>
                    <span class="provider-name">
                      <strong>{{ provider.name }}</strong>
                      <small>{{
                        provider.authTypes.map((type) => t(`settings.providerAuthTypes.${type}`)).join(" / ") ||
                        t("settings.providerAuthTypes.custom")
                      }}</small>
                    </span>
                  </span>
                  <Badge
                    variant="secondary"
                    v-if="provider.status"
                    class="provider-status configured"
                    :aria-description="provider.status.source"
                  >
                    <Check data-icon="inline-start" aria-hidden="true" />{{ t("settings.connected") }}
                  </Badge>
                  <Badge variant="outline" v-else class="provider-status">{{ t("settings.notConfigured") }}</Badge>
                  <span class="provider-model-count">
                    {{
                      t(providerModels(provider).length === 1 ? "settings.oneModel" : "settings.models", {
                        n: providerModels(provider).length,
                      })
                    }}
                    <ChevronRight data-icon="inline-end" aria-hidden="true" />
                  </span>
                </Button>
                <ActionHint :label="t('settings.configureProviderNamed', { name: provider.name })"
                  ><Button
                    variant="ghost"
                    size="icon"
                    :data-provider-configure="provider.id"
                    :aria-expanded="editingProvider === provider.id"
                    :aria-controls="editingProvider === provider.id ? 'model-details-panel' : undefined"
                    @click="toggleProviderSetup(provider, $event)"
                  >
                    <Settings2 data-icon="inline-start" aria-hidden="true" /> </Button
                ></ActionHint>
              </section> </CardContent
          ></Card>
        </template>
      </template>
      <Disclosure class="credential-note my-4 text-center" :label="t('settings.credentialStorage')"
        ><template #icon><KeyRound :size="14" /></template>
        <span
          >{{ t("settings.apiKeysNotePrefix") }}<code>~/.pix/agent/auth.json</code
          >{{ t("settings.apiKeysNoteSuffix") }}</span
        >
      </Disclosure>
    </section>
    <Card id="model-preferences" class="model-options">
      <CardHeader class="model-options-header px-0">
        <div class="model-preferences-title">
          <SlidersHorizontal :size="19" />
          <div>
            <CardTitle>{{ t("settings.modelPreferences") }}</CardTitle><CardDescription>{{
              t("settings.modelPreferencesHint")
            }}</CardDescription>
          </div>
        </div></CardHeader
      ><CardContent class="px-0">
        <SettingField
          v-if="selectedRuntimeModel && isChatModel(selectedRuntimeModel)"
          data-setting-path="modelThinkingLevels"
          ><template #label>{{ t("settings.thinkingFor", { id: selectedRuntimeModel.id }) }}</template
          ><template #description>{{ t("settings.thinkingOverrideHint") }}</template
          ><template #default="{ control }"
            ><NativeSelect
              v-bind="control"
              class="w-full"
              :model-value="modelThinkingOverride()"
              @change="setModelThinkingOverride"
            >
              <NativeSelectOption value="">{{ t("settings.inheritDefault") }}</NativeSelectOption>
              <NativeSelectOption v-for="level in selectedThinkingLevels" :key="level" :value="level">{{
                optionLabel(level)
              }}</NativeSelectOption>
            </NativeSelect>
          </template></SettingField
        >
        <SettingRow
          v-for="row in rows"
          :key="`${row.scope}:${row.path}`"
          :row="row"
          :suggestions="row.path === 'enabledModels' ? cyclingSuggestions : undefined"
        >
          <span
            v-if="row.path === 'enabledModels' && !draft?.piGlobal.enabledModels?.length"
            class="model-cycle-status"
          >
            {{
              t(
                draft?.piGlobal.enabledModels === undefined
                  ? "settings.cyclingAllActive"
                  : "settings.cyclingNoneActive",
              )
            }}
          </span>
        </SettingRow> </CardContent
      ><CardFooter class="model-cycle-actions">
        <Button
          variant="ghost"
          size="sm"
          :disabled="draft?.piGlobal.enabledModels === undefined"
          @click="setAllCycling(true)"
          >{{ t("settings.cycleAll") }}</Button
        >
        <Button
          variant="ghost"
          size="sm"
          :disabled="draft?.piGlobal.enabledModels?.length === 0"
          @click="setAllCycling(false)"
          >{{ t("settings.clearCycle") }}</Button
        >
      </CardFooter>
    </Card>
  </div>
</template>

<style scoped>
.model-workspace {
  container-type: inline-size;
}
.model-overview {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  margin-bottom: var(--settings-section-gap);
  padding: 14px 18px;
  border: 1px solid var(--border);
  border-radius: var(--corner-lg);
  background: var(--surface);
}
.model-default-summary {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 12px;
}
.model-default-summary > div {
  min-width: 0;
}
.model-overview-icon {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: var(--corner-md);
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.model-eyebrow {
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.model-default-summary h2 {
  margin: 2px 0 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.model-summary-provider {
  color: var(--muted);
  font-size: var(--font-size-caption);
}
@container settings-content (width < 44rem) {
  .model-toolbar > .search-field {
    flex-basis: 100%;
  }
  .model-toolbar > button {
    flex: 1 1 auto;
    white-space: normal;
    height: auto;
    min-height: var(--control-height);
  }
}
.model-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  margin-top: 10px;
}
.model-result-count {
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.model-workspace [data-slot="alert"],
.model-workspace .model-empty {
  margin-top: 16px;
}
.provider-section-title {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 16px 0 6px;
  color: var(--muted);
}
.provider-section-title h2 {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
}
.provider-group {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding-inline-end: var(--settings-row-padding-inline);
  transition: background-color 120ms ease;
}
.provider-group:hover {
  background: var(--surface-subtle);
}
.provider-group.is-selected {
  background: var(--accent-soft);
}
.provider-identity {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.provider-name {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}
.provider-name strong {
  font-size: var(--font-size-ui);
  font-weight: 600;
  overflow-wrap: anywhere;
}
.provider-name small {
  color: var(--muted);
  font-size: var(--font-size-caption);
  overflow-wrap: anywhere;
}
.provider-icon {
  display: grid;
  flex: 0 0 auto;
  place-items: center;
  width: 32px;
  height: 32px;
  border: 1px solid var(--border);
  border-radius: var(--corner-md);
  background: var(--surface-subtle);
  color: var(--muted);
  font-size: 14px;
  font-weight: 600;
}
.provider-group.configured .provider-icon {
  border-color: color-mix(in srgb, var(--accent) 22%, transparent);
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.credential-note span {
  display: block;
  margin-top: 5px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: var(--corner-md);
  background: var(--surface);
  text-align: center;
  overflow-wrap: anywhere;
}
.model-preferences-title {
  display: flex;
  align-items: center;
  gap: 11px;
}
.model-preferences-title > svg {
  flex-shrink: 0;
  color: var(--accent-strong);
}
.model-preferences-title > div {
  display: grid;
  gap: 5px;
}
.provider-model-toggle {
  display: flex;
  align-self: stretch;
  align-items: center;
  width: 100%;
  min-width: 0;
  gap: 12px;
  padding-block: var(--settings-row-padding-block);
  padding-inline-start: var(--settings-row-padding-inline);
  text-align: left;
}
.provider-model-toggle .provider-identity {
  flex: 1;
}
.provider-model-count {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--muted);
  font-size: var(--font-size-caption);
  white-space: nowrap;
}
.model-cycle-status {
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.model-cycle-actions {
  justify-content: flex-end;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 13px 18px;
}
@container (max-width: 460px) {
  .provider-model-toggle .provider-identity {
    flex-basis: 100%;
  }
  .provider-model-toggle {
    gap: 8px;
    flex-wrap: wrap;
  }
  .model-overview {
    flex-wrap: wrap;
    gap: 12px;
  }
}
</style>
