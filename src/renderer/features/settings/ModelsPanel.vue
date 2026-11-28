<script setup lang="ts">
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
import Button from "../../components/ui/Button.vue";
import EmptyState from "../../components/ui/EmptyState.vue";
import SearchField from "../../components/ui/SearchField.vue";
import SelectField from "../../components/ui/SelectField.vue";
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
          <span class="model-eyebrow" :title="t('settings.defaultModelHint')">{{
            t("settings.defaultModelLabel")
          }}</span>
          <h2 data-default-model>{{ draft?.effective.defaultModel || t("settings.noDefaultModel") }}</h2>
          <span v-if="draft?.effective.defaultProvider" class="model-summary-provider">{{
            draft?.effective.defaultProvider
          }}</span>
        </div>
      </div>
      <a class="model-preferences-link" href="#model-preferences"
        ><SlidersHorizontal :size="15" />{{ t("settings.modelPreferences") }}<ChevronDown :size="13"
      /></a>
    </section>
    <section class="model-card" :aria-busy="runtimeBusy">
      <div class="settings-toolbar model-toolbar">
        <SearchField
          v-model="modelQuery"
          data-model-search
          :aria-label="t('settings.searchModels')"
          :placeholder="t('settings.searchModels')"
        />
        <Button
          variant="outline"
          :disabled="runtimeBusy || !!providerBusy"
          data-model-refresh
          :title="t('settings.refreshModelsHint')"
          :aria-label="t(runtimeBusy ? 'settings.refreshingModels' : 'settings.refreshModels')"
          @click="loadRuntime(true)"
          ><RefreshCw :size="15" :class="{ spin: runtimeBusy }" /><span class="settings-toolbar-label">{{
            t(runtimeBusy ? "settings.refreshingModels" : "settings.refreshModels")
          }}</span></Button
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
          ><Plus :size="15" />{{ t("settings.addCustomModel") }}</Button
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
        <div class="ui-chips" role="group" :aria-label="t('settings.modelTypeFilterLabel')">
          <button
            v-for="filter in modelTypeFilters"
            :key="filter.id"
            type="button"
            :data-model-type-filter="filter.id"
            :aria-pressed="modelType === filter.id"
            @click="filterModelType(filter.id)"
          >
            {{ t(`settings.modelTypes.${filter.id}`) }}<span class="ui-badge">{{ filter.count }}</span>
          </button>
        </div>
        <div class="ui-chips" role="group" :aria-label="t('settings.providerFilterLabel')">
          <button
            v-for="filter in providerFilters"
            :key="filter.id"
            type="button"
            :data-provider-filter="filter.id"
            :aria-pressed="providerFilter === filter.id"
            @click="providerFilter = filter.id"
          >
            {{ t(`settings.providerFilters.${filter.id}`) }}<span class="ui-badge">{{ filter.count }}</span>
          </button>
        </div>
        <span class="model-result-count" role="status">{{
          t("settings.providerResults", { n: filteredProviders.length })
        }}</span>
      </div>
      <div v-if="runtimeError" class="ui-callout is-danger" role="alert">
        <CircleAlert :size="18" />
        <div>
          <strong>{{ t("settings.modelLoadError") }}</strong>
          <p>{{ runtimeError }}</p>
        </div>
      </div>
      <EmptyState v-if="runtimeBusy && !providers.length" :title="t('settings.loadingProviders')" loading />
      <EmptyState
        v-else-if="!filteredProviders.length && !runtimeError"
        class="model-empty"
        :icon="Search"
        :title="t('settings.noMatchingModels')"
        :description="t('settings.modelSearchHint')"
      >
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
      </EmptyState>
      <template v-else-if="filteredProviders.length">
        <template v-for="section in providerSections" :key="section.id">
          <header class="provider-section-title" :data-provider-section="section.id">
            <h2 class="ui-eyebrow">
              {{ section.label }}<span class="ui-badge">{{ section.providers.length }}</span>
            </h2>
          </header>
          <div class="provider-section-grid" :data-provider-section-grid="section.id">
            <section
              v-for="provider in section.providers"
              :key="provider.id"
              class="provider-group"
              :class="{ configured: !!provider.status, 'is-selected': selectedProvider === provider }"
              :data-provider="provider.id"
            >
              <button
                type="button"
                class="provider-model-toggle"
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
                <span
                  v-if="provider.status"
                  class="ui-badge is-accent provider-status configured"
                  :title="provider.status.source"
                >
                  <Check :size="13" aria-hidden="true" />{{ t("settings.connected") }}
                </span>
                <span v-else class="ui-badge provider-status">{{ t("settings.notConfigured") }}</span>
                <span class="provider-model-count">
                  {{
                    t(providerModels(provider).length === 1 ? "settings.oneModel" : "settings.models", {
                      n: providerModels(provider).length,
                    })
                  }}
                  <ChevronRight :size="14" aria-hidden="true" />
                </span>
              </button>
              <Button
                variant="ghost"
                size="icon"
                :data-provider-configure="provider.id"
                :aria-expanded="editingProvider === provider.id"
                :aria-controls="editingProvider === provider.id ? 'model-details-panel' : undefined"
                :aria-label="t('settings.configureProviderNamed', { name: provider.name })"
                :title="t('settings.configureProviderNamed', { name: provider.name })"
                @click="toggleProviderSetup(provider, $event)"
              >
                <Settings2 :size="16" aria-hidden="true" />
              </Button>
            </section>
          </div>
        </template>
      </template>
      <details class="credential-note">
        <summary><KeyRound :size="14" />{{ t("settings.credentialStorage") }}<ChevronDown :size="13" /></summary>
        <span
          >{{ t("settings.apiKeysNotePrefix") }}<code>~/.pix/agent/auth.json</code
          >{{ t("settings.apiKeysNoteSuffix") }}</span
        >
      </details>
    </section>
    <section id="model-preferences" class="settings-card model-options">
      <header class="model-options-header">
        <span class="model-preferences-title"
          ><SlidersHorizontal :size="19" /><span
            ><strong>{{ t("settings.modelPreferences") }}</strong
            ><small>{{ t("settings.modelPreferencesHint") }}</small></span
          ></span
        >
      </header>
      <label
        v-if="selectedRuntimeModel && isChatModel(selectedRuntimeModel)"
        class="setting-row"
        data-setting-path="modelThinkingLevels"
      >
        <span>
          <strong>{{ t("settings.thinkingFor", { id: selectedRuntimeModel.id }) }}</strong>
          <small>{{ t("settings.thinkingOverrideHint") }}</small>
        </span>
        <SelectField :model-value="modelThinkingOverride()" @change="setModelThinkingOverride">
          <option value="">{{ t("settings.inheritDefault") }}</option>
          <option v-for="level in selectedThinkingLevels" :key="level" :value="level">{{ optionLabel(level) }}</option>
        </SelectField>
      </label>
      <SettingRow
        v-for="row in rows"
        :key="`${row.scope}:${row.path}`"
        :row="row"
        :suggestions="row.path === 'enabledModels' ? cyclingSuggestions : undefined"
      >
        <span v-if="row.path === 'enabledModels' && !draft?.piGlobal.enabledModels?.length" class="model-cycle-status">
          {{
            t(draft?.piGlobal.enabledModels === undefined ? "settings.cyclingAllActive" : "settings.cyclingNoneActive")
          }}
        </span>
      </SettingRow>
      <footer class="model-cycle-actions">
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
      </footer>
    </section>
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
  border-radius: var(--radius-lg);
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
  border-radius: var(--radius-md);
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
.model-preferences-link {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: var(--radius-md);
  color: var(--muted);
  font-size: var(--font-size-small);
  text-decoration: none;
  transition:
    background-color 120ms ease,
    color 120ms ease;
}
.model-preferences-link:hover {
  background: var(--muted-surface);
  color: var(--accent-strong);
}
.model-card {
  color: var(--text);
}
.model-workspace button:disabled {
  opacity: 0.45;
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
.model-workspace .ui-callout,
.model-workspace .ui-empty {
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
.provider-section-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface);
}
.provider-group {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 0 12px 0 0;
  transition: background-color 120ms ease;
}
.provider-group + .provider-group {
  border-top: 1px solid var(--border);
}
.provider-group:hover {
  background: var(--surface-subtle);
}
.provider-group.is-selected {
  background: var(--accent-soft);
  box-shadow: inset 3px 0 var(--accent);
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
  border-radius: var(--radius-md);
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
.credential-note {
  position: relative;
  margin: 16px 0;
  font-size: var(--font-size-caption);
}
.credential-note summary {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 8px;
  color: var(--muted);
  cursor: pointer;
  list-style: none;
}
.credential-note summary::-webkit-details-marker {
  display: none;
}
.credential-note summary:hover {
  background: var(--surface-subtle);
  color: var(--text);
}
.credential-note > span {
  display: block;
  margin-top: 5px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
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
.model-preferences-title > span {
  display: grid;
  gap: 5px;
}
.provider-model-toggle {
  display: flex;
  align-items: center;
  width: 100%;
  min-width: 0;
  gap: 12px;
  padding: 12px 0 12px 16px;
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
  .provider-model-toggle {
    gap: 8px;
    flex-wrap: wrap;
  }
  .model-overview {
    flex-wrap: wrap;
    gap: 12px;
  }
  .provider-group {
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 8px;
  }
}
</style>
