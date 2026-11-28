<script setup lang="ts">
import { Box, Check, ChevronDown, ChevronRight, CircleAlert, KeyRound, Plus, RefreshCw, Search, Settings2, SlidersHorizontal, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import Button from "../../components/ui/Button.vue";
import SelectField from "../../components/ui/SelectField.vue";
import CustomModelForm from "./CustomModelForm.vue";
import SettingRow from "./SettingRow.vue";
import { useModelsContext, useSettingsDraftContext } from "./settings-context";

const { t } = useI18n();
const { draft, rows, optionLabel } = useSettingsDraftContext();
const {
  modelQuery, addingCustomModel, editingCustomModel, providers, providerFilter, runtimeBusy,
  providerBusy, runtimeError, providerFilters, filteredProviders, providerSections, providerModels,
  selectedProvider, editingProvider, toggleProvider, toggleProviderSetup, loadRuntime,
  customModelSaved, selectedRuntimeModel, selectedThinkingLevels, modelThinkingOverride,
  setModelThinkingOverride, setAllCycling, cyclingSuggestions, modelType, modelTypeFilters, filterModelType, isChatModel,
} = useModelsContext();
</script>

<template>
  <div class="model-workspace">
    <section class="model-overview" :aria-label="t('settings.modelOverview')">
      <div class="model-default-summary">
        <span class="model-overview-icon"><Box :size="20" aria-hidden="true" /></span>
        <div>
          <span class="model-eyebrow" :title="t('settings.defaultModelHint')">{{ t("settings.defaultModelLabel") }}</span>
          <h2 data-default-model>{{ draft?.effective.defaultModel || t("settings.noDefaultModel") }}</h2>
          <span v-if="draft?.effective.defaultProvider" class="model-summary-provider">{{ draft?.effective.defaultProvider }}</span>
        </div>
      </div>
      <a class="model-preferences-link" href="#model-preferences"><SlidersHorizontal :size="15" />{{ t("settings.modelPreferences") }}<ChevronDown :size="13" /></a>
    </section>
    <section class="provider-card model-card" :aria-busy="runtimeBusy">
      <div class="model-type-filters" role="group" :aria-label="t('settings.modelTypeFilterLabel')">
        <button v-for="filter in modelTypeFilters" :key="filter.id" type="button" :data-model-type-filter="filter.id" :aria-pressed="modelType === filter.id" @click="filterModelType(filter.id)"><strong>{{ t(`settings.modelTypes.${filter.id}`) }}</strong><span>{{ filter.count }}</span></button>
      </div>
      <p class="model-type-hint">{{ t('settings.modelTypesHint') }}</p>
      <div class="settings-toolbar model-toolbar">
        <label class="settings-search">
          <Search :size="16" aria-hidden="true" />
          <input v-model="modelQuery" data-model-search :aria-label="t('settings.searchModels')" :placeholder="t('settings.searchModels')" />
          <button v-if="modelQuery" type="button" class="model-search-clear" :aria-label="t('settings.modelClearSearch')" @click="modelQuery = ''"><X :size="14" /></button>
        </label>
        <Button variant="outline" :disabled="runtimeBusy || !!providerBusy" data-model-refresh :title="t('settings.refreshModelsHint')" :aria-label="t(runtimeBusy ? 'settings.refreshingModels' : 'settings.refreshModels')" @click="loadRuntime(true)"><RefreshCw :size="15" :class="{ spin: runtimeBusy }" /><span>{{ t(runtimeBusy ? "settings.refreshingModels" : "settings.refreshModels") }}</span></Button>
        <Button v-if="!addingCustomModel" variant="outline" data-add-custom-model :disabled="runtimeBusy || !!providerBusy" @click="editingCustomModel = undefined; addingCustomModel = true"><Plus :size="15" />{{ t("settings.addCustomModel") }}</Button>
      </div>
      <CustomModelForm v-if="addingCustomModel" :model="editingCustomModel" @saved="customModelSaved" @cancel="addingCustomModel = false; editingCustomModel = undefined" />
      <div class="model-filter-bar">
        <div class="model-filters" role="group" :aria-label="t('settings.providerFilterLabel')">
          <button v-for="filter in providerFilters" :key="filter.id" type="button" :data-provider-filter="filter.id" :aria-pressed="providerFilter === filter.id" @click="providerFilter = filter.id">{{ t(`settings.providerFilters.${filter.id}`) }}<span>{{ filter.count }}</span></button>
        </div>
        <span class="model-result-count" role="status">{{ t("settings.providerResults", { n: filteredProviders.length }) }}</span>
      </div>
      <div v-if="runtimeError" class="model-feedback" role="alert"><CircleAlert :size="18" /><div><strong>{{ t("settings.modelLoadError") }}</strong><p>{{ runtimeError }}</p></div></div>
      <div v-if="runtimeBusy && !providers.length" class="model-empty" role="status"><RefreshCw :size="26" class="spin" /><strong>{{ t("settings.loadingProviders") }}</strong></div>
      <div v-else-if="!filteredProviders.length && !runtimeError" class="model-empty">
        <Search :size="28" /><strong>{{ t("settings.noMatchingModels") }}</strong><p>{{ t("settings.modelSearchHint") }}</p>
        <Button v-if="modelQuery || providerFilter !== 'all' || modelType !== 'all'" variant="outline" @click="modelQuery = ''; providerFilter = 'all'; filterModelType('all')">{{ t("settings.modelResetFilters") }}</Button>
      </div>
      <template v-else-if="filteredProviders.length">
      <template v-for="section in providerSections" :key="section.id">
      <header class="provider-section-title" :data-provider-section="section.id">
        <h2>{{ section.label }}<span>{{ section.providers.length }}</span></h2>
      </header>
      <div class="provider-section-grid" :data-provider-section-grid="section.id">
      <section v-for="provider in section.providers" :key="provider.id" class="provider-group" :class="{ configured: !!provider.status, 'is-selected': selectedProvider === provider }" :data-provider="provider.id">
        <button type="button" class="provider-model-toggle" :aria-expanded="selectedProvider === provider"
          :aria-controls="selectedProvider === provider ? 'model-details-panel' : undefined"
          @click="providerModels(provider).length ? toggleProvider(provider, $event) : toggleProviderSetup(provider, $event)">
          <span class="provider-identity">
            <span class="provider-icon" aria-hidden="true">{{ provider.name.slice(0, 1).toUpperCase() }}</span>
            <span class="provider-name">
              <strong>{{ provider.name }}</strong>
              <small>{{ provider.authTypes.map(type => t(`settings.providerAuthTypes.${type}`)).join(' / ') || t('settings.providerAuthTypes.custom') }}</small>
            </span>
          </span>
          <span v-if="provider.status" class="provider-status configured" :title="provider.status.source">
            <Check :size="13" aria-hidden="true" />{{ t("settings.connected") }}
          </span>
          <span v-else class="provider-status">{{ t("settings.notConfigured") }}</span>
          <span class="provider-model-count">
            {{ t(providerModels(provider).length === 1 ? "settings.oneModel" : "settings.models", { n: providerModels(provider).length }) }}
            <ChevronRight :size="14" aria-hidden="true" />
          </span>
        </button>
        <Button variant="ghost" size="icon" :data-provider-configure="provider.id" :aria-expanded="editingProvider === provider.id"
          :aria-controls="editingProvider === provider.id ? 'model-details-panel' : undefined"
          :aria-label="t('settings.configureProviderNamed', { name: provider.name })"
          :title="t('settings.configureProviderNamed', { name: provider.name })" @click="toggleProviderSetup(provider, $event)">
          <Settings2 :size="16" aria-hidden="true" />
        </Button>
      </section>
      </div>
      </template>
      </template>
      <details class="credential-note">
        <summary><KeyRound :size="14" />{{ t("settings.credentialStorage") }}<ChevronDown :size="13" /></summary>
        <span>{{ t("settings.apiKeysNotePrefix") }}<code>~/.pix/agent/auth.json</code>{{ t("settings.apiKeysNoteSuffix") }}</span>
      </details>
    </section>
    <section id="model-preferences" class="settings-card model-options">
      <header class="model-options-header">
        <span class="model-preferences-title"><SlidersHorizontal :size="19" /><span><strong>{{ t("settings.modelPreferences") }}</strong><small>{{ t("settings.modelPreferencesHint") }}</small></span></span>
      </header>
      <label v-if="selectedRuntimeModel && isChatModel(selectedRuntimeModel)" class="setting-row" data-setting-path="modelThinkingLevels">
        <span>
          <strong>{{ t("settings.thinkingFor", { id: selectedRuntimeModel.id }) }}</strong>
          <small>{{ t("settings.thinkingOverrideHint") }}</small>
        </span>
        <SelectField :model-value="modelThinkingOverride()" @change="setModelThinkingOverride">
          <option value="">{{ t("settings.inheritDefault") }}</option>
          <option v-for="level in selectedThinkingLevels" :key="level" :value="level">{{ optionLabel(level) }}</option>
        </SelectField>
      </label>
      <SettingRow v-for="row in rows" :key="`${row.scope}:${row.path}`" :row="row"
        :suggestions="row.path === 'enabledModels' ? cyclingSuggestions : undefined">
        <span v-if="row.path === 'enabledModels' && !draft?.piGlobal.enabledModels?.length" class="model-cycle-status">
          {{ t(draft?.piGlobal.enabledModels === undefined ? "settings.cyclingAllActive" : "settings.cyclingNoneActive") }}
        </span>
      </SettingRow>
      <footer class="model-cycle-actions">
        <Button variant="ghost" size="sm" :disabled="draft?.piGlobal.enabledModels === undefined" @click="setAllCycling(true)">{{ t("settings.cycleAll") }}</Button>
        <Button variant="ghost" size="sm" :disabled="draft?.piGlobal.enabledModels?.length === 0" @click="setAllCycling(false)">{{ t("settings.clearCycle") }}</Button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.provider-card, .model-card { color: var(--text); }
.credential-note { position: relative; font-size: var(--font-size-caption); }
.credential-note summary { display: flex; align-items: center; gap: 6px; padding: 7px 9px; border-radius: 8px; color: var(--muted); cursor: pointer; list-style: none; }
.credential-note summary::-webkit-details-marker { display: none; }
.credential-note summary:hover { background: var(--surface-subtle); color: var(--text); }
.credential-note > span { position: absolute; top: calc(100% + 8px); right: 0; z-index: 3; width: max-content; max-width: 340px; padding: 9px 11px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface); box-shadow: var(--shadow); }
.provider-section-title { display: flex; align-items: center; gap: 7px; min-height: 43px; padding: 18px 18px 8px; color: var(--muted); font-size: var(--font-size-caption); text-transform: uppercase; letter-spacing: .08em; }
.provider-section-title span { display: grid; place-items: center; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: var(--muted-surface); color: var(--faint); font-size: var(--font-size-caption); letter-spacing: 0; }
.provider-section-title[data-provider-section="configured"] { color: var(--accent-strong); }
.provider-section-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 10px; padding: 0 16px 18px; }
.provider-section-grid[data-provider-section-grid="configured"] { grid-template-columns: 1fr; }
.model-workspace { container-type: inline-size; }
.model-overview { display: flex; align-items: center; justify-content: space-between; gap: 18px; margin-bottom: var(--settings-section-gap); padding: 14px 18px; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.model-default-summary { display: flex; align-items: center; min-width: 0; gap: 12px; }
.model-default-summary > div { min-width: 0; }
.model-overview-icon { display: grid; flex-shrink: 0; place-items: center; width: 36px; height: 36px; border-radius: var(--radius-md); background: var(--accent-soft); color: var(--accent-strong); }
.model-eyebrow { color: var(--muted); font-size: var(--font-size-caption); }
.model-default-summary h2 { margin: 2px 0 0; font-size: 15px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.model-summary-provider { color: var(--muted); font-size: var(--font-size-caption); }
.model-preferences-link { display: inline-flex; flex-shrink: 0; align-items: center; gap: 6px; padding: 6px 10px; border-radius: 8px; color: var(--muted); font-size: var(--font-size-small); text-decoration: none; transition: background-color 120ms ease, color 120ms ease; }
.model-preferences-link:hover { background: var(--muted-surface); color: var(--accent-strong); }
.model-workspace button:disabled { opacity: .45; }
.model-toolbar > button, .model-empty > button { border: 1px solid var(--border); background: var(--surface); }
.model-toolbar > button:hover:hover, .model-empty > button:hover { background: var(--muted-surface); }
.model-toolbar { flex-wrap: wrap; padding: 0; border: 0; gap: 8px; }
.model-toolbar > button { height: 36px; flex-shrink: 0; border-radius: var(--radius-md); }
.model-toolbar .settings-search { flex: 1; min-width: 160px; width: auto; max-width: none; height: 36px; background: var(--surface); color: var(--muted); }
.model-toolbar input { min-width: 0; color: var(--text); font-size: var(--font-size-small); }
.model-toolbar svg { flex-shrink: 0; }
.model-search-clear { display: grid; flex-shrink: 0; place-items: center; width: 24px; height: 24px; border-radius: 999px; color: var(--muted); }
.model-search-clear:hover { background: var(--muted-surface); color: var(--text); }
.model-filter-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin: 10px 0 0; }
.model-filters { display: flex; flex-wrap: wrap; gap: 4px; }
.model-type-filters { display: flex; flex-wrap: wrap; gap: 6px; }
.model-type-filters button { display: inline-flex; align-items: center; gap: 7px; min-height: 32px; padding: 5px 11px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); color: var(--muted); text-align: left; transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease; }
.model-type-filters button:hover { border-color: var(--border-strong); background: var(--surface-subtle); color: var(--text); }
.model-type-filters button[aria-pressed="true"] { border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); background: var(--accent-soft); color: var(--accent-strong); }
.model-type-filters strong { font-size: var(--font-size-small); font-weight: 500; white-space: nowrap; }
.model-type-filters button[aria-pressed="true"] strong { font-weight: 600; }
.model-type-filters span { padding: 1px 6px; border-radius: 999px; background: color-mix(in srgb, var(--muted) 10%, transparent); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.4; }
.model-type-filters button[aria-pressed="true"] span { background: color-mix(in srgb, var(--accent) 16%, transparent); }
.model-type-hint { margin: 8px 0 12px; color: var(--muted); font-size: var(--font-size-caption); line-height: 1.5; }
.model-filters button { display: flex; align-items: center; gap: 6px; min-height: 30px; padding: 4px 10px; border-radius: 8px; color: var(--muted); font-size: var(--font-size-small); }
.model-filters button:hover { background: var(--muted-surface); color: var(--text); }
.model-filters button[aria-pressed="true"] { background: var(--muted-surface); color: var(--text); font-weight: 600; }
.model-filters button span { min-width: 18px; padding: 1px 5px; border-radius: 5px; background: color-mix(in srgb,var(--muted) 9%,transparent); font-size: 11px; text-align: center; font-variant-numeric: tabular-nums; }
.model-result-count { flex-shrink: 0; color: var(--muted); font-size: var(--font-size-caption); }
.model-card .provider-section-title { min-height: 0; padding: 16px 0 6px; text-transform: none; letter-spacing: 0; }
.model-card .provider-section-title h2 { display: flex; align-items: center; gap: 8px; margin: 0; color: var(--muted); font-size: var(--font-size-caption); font-weight: 650; text-transform: uppercase; letter-spacing: .04em; }
.model-card .provider-section-title span { color: var(--muted); }
.model-card .provider-section-grid { grid-template-columns: minmax(0,1fr); gap: 0; padding: 0; overflow: hidden; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.provider-group { display: grid; grid-template-columns: minmax(0,1fr) auto; align-items: center; gap: 8px; min-width: 0; padding: 0 12px 0 0; transition: background-color 120ms ease; }
.provider-group + .provider-group { border-top: 1px solid var(--border); }
.provider-group:hover { background: var(--surface-subtle); }
.provider-group.is-selected { background: var(--accent-soft); box-shadow: inset 3px 0 var(--accent); }
.provider-identity { display: flex; align-items: center; gap: 12px; min-width: 0; }
.provider-name { display: flex; min-width: 0; flex-direction: column; gap: 2px; }
.provider-name strong { font-size: var(--font-size-ui); font-weight: 600; overflow-wrap: anywhere; }
.provider-name small { color: var(--muted); font-size: var(--font-size-caption); overflow-wrap: anywhere; }
.provider-icon { display: grid; flex: 0 0 auto; place-items: center; width: 32px; height: 32px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-subtle); color: var(--muted); font-size: 14px; font-weight: 600; }
.provider-group.configured .provider-icon { border-color: color-mix(in srgb,var(--accent) 22%,transparent); background: var(--accent-soft); color: var(--accent-strong); }
.provider-status { display: flex; flex-shrink: 0; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 999px; color: var(--muted); font-size: 11px; font-weight: 500; }
.provider-status.configured { background: var(--accent-soft); color: var(--accent-strong); }
.model-workspace .credential-note { margin: 16px 0; }
.model-workspace .credential-note summary { justify-content: center; }
.model-workspace .credential-note > span { position: static; display: block; width: auto; max-width: none; margin: 5px 0 0; padding: 12px; background: var(--surface); box-shadow: none; text-align: center; overflow-wrap: anywhere; }
.model-preferences-title { display: flex; align-items: center; gap: 11px; }
.model-preferences-title > svg { flex-shrink: 0; color: var(--accent-strong); }
.model-preferences-title > span { display: grid; gap: 5px; }
.provider-model-toggle { display: flex; align-items: center; width: 100%; min-width: 0; gap: 12px; padding: 12px 0 12px 16px; text-align: left; }
.provider-model-toggle .provider-identity { flex: 1; }
.provider-model-count { display: inline-flex; align-items: center; gap: 4px; color: var(--muted); font-size: var(--font-size-caption); white-space: nowrap; }
.model-cycle-status { color: var(--muted); font-size: var(--font-size-caption); }
.model-cycle-actions { justify-content: flex-end; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 13px 18px; }
.model-feedback { display: flex; align-items: flex-start; gap: 10px; margin-top: 16px; padding: 16px; border: 1px solid color-mix(in srgb,var(--danger) 30%,var(--border)); border-radius: var(--radius-lg); background: var(--surface); color: var(--danger); font-size: var(--font-size-ui); }
.model-feedback > svg { flex-shrink: 0; }
.model-feedback p { margin: 5px 0 0; overflow-wrap: anywhere; }
.model-empty { display: flex; flex-direction: column; align-items: center; gap: 12px; margin-top: 18px; padding: 40px 24px; border: 1px dashed var(--border-strong); border-radius: var(--radius-lg); background: var(--surface-subtle); color: var(--muted); text-align: center; }
.model-empty strong { color: var(--text); font-size: var(--font-size-ui); font-weight: 600; }
.model-empty p { margin: 0; font-size: var(--font-size-ui); line-height: 1.7; }
.model-workspace button:focus-visible, .model-workspace summary:focus-visible, .model-workspace a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@container (max-width: 700px) {
  .model-type-filters button { gap: 5px; padding-inline: 8px; }
  .model-toolbar [data-model-refresh] > span { display: none; }
}
@container (max-width: 460px) {
  .provider-model-toggle { gap: 8px; flex-wrap: wrap; }
  .model-overview { flex-wrap: wrap; gap: 12px; }
  .provider-group { grid-template-columns: minmax(0,1fr) auto; gap: 8px; }
}
</style>
