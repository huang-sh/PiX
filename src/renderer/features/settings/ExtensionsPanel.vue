<script setup lang="ts">
import { ChevronRight, CircleAlert, Download, Folder, Puzzle, RefreshCw, Search, Terminal, Wrench, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { RECOMMENDED_EXTENSIONS } from "../../../shared/extensions";
import Button from "../../components/ui/Button.vue";
import { useExtensionsContext } from "./settings-context";

const { t } = useI18n();
const {
  extensions, extensionQuery, extensionScope, extensionBusy, extensionError, selectedExtension,
  filteredExtensions, extensionFilters, extensionName, extensionSummary, openExtensionDetails,
  loadExtensions, extensionInstalled, packageBusySource, packageError, runPackageAction,
} = useExtensionsContext();
</script>

<template>
  <section class="extension-card" :aria-busy="extensionBusy">
    <div class="extension-overview">
      <div class="extension-intro">
        <span class="extension-intro-icon"><Puzzle :size="25" aria-hidden="true" /></span>
        <div><h2>{{ t("settings.extensionLibrary") }}</h2><p>{{ t("settings.extensionLibraryHint") }}</p></div>
      </div>
    </div>
    <div class="extension-controls">
      <div class="settings-toolbar">
        <label class="settings-search">
          <Search :size="16" aria-hidden="true" />
          <input v-model="extensionQuery" data-extension-search :aria-label="t('settings.searchExtensions')" :placeholder="t('settings.searchExtensions')" />
          <button v-if="extensionQuery" type="button" :aria-label="t('settings.extensionClearSearch')" @click="extensionQuery = ''"><X :size="14" /></button>
        </label>
        <Button variant="outline" :title="t('settings.refreshExtensions')" :disabled="extensionBusy" @click="loadExtensions(true)">
          <RefreshCw :size="15" :class="{ spin: extensionBusy }" aria-hidden="true" />{{ t(extensionBusy ? "settings.extensionRefreshing" : "settings.refreshExtensions") }}
        </Button>
      </div>
      <div class="extension-filter-bar">
        <div class="extension-filters" role="group" :aria-label="t('settings.extensionFilterLabel')">
          <button v-for="filter in extensionFilters" :key="filter.scope" type="button" :data-extension-scope="filter.scope" :aria-pressed="extensionScope === filter.scope" @click="extensionScope = filter.scope">
            {{ t(`settings.extensionFilters.${filter.scope}`) }}<span>{{ filter.count }}</span>
          </button>
        </div>
        <span class="extension-result-count" role="status">{{ t("settings.extensionResults", { n: filteredExtensions.length }) }}</span>
      </div>
    </div>
    <div v-if="extensionError" class="extension-feedback extension-error" role="alert"><CircleAlert :size="19" /><div><strong>{{ t("settings.extensionLoadError") }}</strong><p>{{ extensionError }}</p></div></div>
    <div v-if="extensionBusy && !extensions.length" class="extension-empty" role="status"><RefreshCw :size="26" class="spin" /><h3>{{ t("settings.loadingExtensions") }}</h3></div>
    <div v-else-if="!extensions.length && !extensionError" class="extension-empty">
      <span class="extension-empty-icon"><Puzzle :size="28" /></span><h3>{{ t("settings.noExtensions") }}</h3><p>{{ t("settings.extensionEmptyHint") }}</p>
    </div>
    <div v-else-if="extensions.length && !filteredExtensions.length" class="extension-empty">
      <span class="extension-empty-icon"><Search :size="26" /></span><h3>{{ t("settings.noMatchingExtensions") }}</h3><p>{{ t("settings.extensionSearchHint") }}</p>
      <Button variant="outline" @click="extensionQuery = ''; extensionScope = 'all'">{{ t("settings.extensionResetFilters") }}</Button>
    </div>
    <div v-else-if="filteredExtensions.length" class="extension-grid">
      <article v-for="extension in filteredExtensions" :key="extension.resolvedPath" class="extension-item" :class="{ 'is-selected': selectedExtension === extension }" :data-extension="extensionName(extension.path)" :data-scope="extension.scope">
        <header class="extension-item-header">
          <span class="extension-item-icon"><Puzzle :size="22" aria-hidden="true" /></span>
          <div class="extension-identity"><h3 :title="extensionName(extension.path)">{{ extensionName(extension.path) }}</h3><span>{{ extension.source }}</span></div>
          <span class="extension-scope-badge">{{ t(`settings.extensionFilters.${extension.scope}`) }}</span>
        </header>
        <div class="extension-item-body">
          <p v-if="extension.bundled" class="extension-no-capabilities">{{ t("settings.extensionBundledNote") }}</p>
          <p class="extension-summary">{{ extensionSummary(extension) }}</p>
          <div class="extension-metrics"><span><Wrench :size="13" />{{ t("settings.extensionTools", { n: extension.tools.length }) }}</span><span><Terminal :size="13" />{{ t("settings.extensionCommands", { n: extension.commands.length }) }}</span></div>
        </div>
        <button type="button" class="extension-details" :aria-expanded="selectedExtension === extension" :aria-controls="selectedExtension === extension ? 'extension-details-panel' : undefined" @click="openExtensionDetails(extension, $event)">{{ t("settings.extensionDetails") }}<ChevronRight :size="15" /></button>
      </article>
    </div>
    <section class="extension-recommended" :aria-label="t('settings.recommendedTitle')">
      <div class="extension-recommended-heading">
        <h3>{{ t("settings.recommendedTitle") }}</h3>
        <p>{{ t("settings.recommendedHint") }}</p>
      </div>
      <div class="extension-grid">
        <article v-for="item in RECOMMENDED_EXTENSIONS" :key="item.source" class="extension-item" :data-recommended="item.name">
          <header class="extension-item-header">
            <span class="extension-item-icon"><Download :size="21" aria-hidden="true" /></span>
            <div class="extension-identity">
              <h3>{{ item.name }}</h3>
              <span>{{ item.source }}</span>
            </div>
            <Button v-if="extensionInstalled(item.name)" variant="outline" size="sm" class="extension-install-button" :disabled="!!packageBusySource" @click="runPackageAction(item.source, 'removeExtension')">
              <RefreshCw v-if="packageBusySource === item.source" :size="14" class="spin" aria-hidden="true" />
              <Trash2 v-else :size="14" aria-hidden="true" />
              {{ t(packageBusySource === item.source ? "settings.recommendedRemoving" : "settings.recommendedRemove") }}
            </Button>
            <Button v-else size="sm" class="extension-install-button" :disabled="!!packageBusySource" @click="runPackageAction(item.source, 'installExtension')">
              <RefreshCw v-if="packageBusySource === item.source" :size="14" class="spin" aria-hidden="true" />
              <Download v-else :size="14" aria-hidden="true" />
              {{ t(packageBusySource === item.source ? "settings.recommendedInstalling" : "settings.recommendedInstall") }}
            </Button>
          </header>
          <div class="extension-item-body">
            <p class="extension-summary">{{ t(`settings.recommended.${item.key}.description`) }}</p>
            <p v-if="packageError?.source === item.source" class="extension-install-error" role="alert">{{ packageError.message }}</p>
          </div>
        </article>
      </div>
    </section>
    <p class="extension-footnote"><Folder :size="14" aria-hidden="true" />{{ t("settings.extensionDiscoveryNote") }}</p>
  </section>
</template>

<style scoped>
.extension-card { container-type: inline-size; }
.extension-overview { overflow: hidden; border: 1px solid var(--border); border-radius: 16px; background: var(--surface); }
.extension-intro { display: flex; align-items: center; gap: 16px; padding: 25px 26px; background: var(--surface); }
.extension-intro-icon, .extension-empty-icon { display: grid; flex: 0 0 auto; place-items: center; width: 52px; height: 52px; border: 1px solid color-mix(in srgb, var(--accent) 20%, transparent); border-radius: 15px; background: var(--surface); color: var(--accent-strong); }
.extension-intro h2 { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: -.02em; }
.extension-intro p { margin: 6px 0 0; color: var(--muted); font-size: var(--font-size-ui); line-height: 1.6; }
.extension-controls { margin: var(--settings-section-gap) 0; }
.extension-controls .settings-toolbar { gap: 12px; padding: 0; border: 0; }
.extension-controls .settings-search { flex: 1; width: auto; max-width: 520px; height: 42px; background: var(--surface); color: var(--muted); }
.extension-controls .settings-search input { min-width: 0; color: var(--text); font-size: var(--font-size-ui); }
.extension-controls .settings-search > svg { flex-shrink: 0; }
.extension-controls .settings-search button { display: grid; flex: 0 0 auto; place-items: center; width: 26px; height: 26px; border-radius: 5px; }
.extension-controls .settings-search button:hover { background: var(--muted-surface); }
.extension-filter-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 18px; }
.extension-filters { display: flex; flex-wrap: wrap; gap: 4px; }
.extension-filters button { display: flex; align-items: center; gap: 7px; min-height: 34px; padding: 6px 10px; border-radius: 8px; color: var(--muted); font-size: var(--font-size-small); }
.extension-filters button:hover { background: var(--muted-surface); color: var(--text); }
.extension-filters button[aria-pressed="true"] { background: var(--muted-surface); color: var(--text); font-weight: 600; }
.extension-filters button span { min-width: 19px; padding: 1px 5px; border-radius: 5px; background: color-mix(in srgb, var(--muted) 9%, transparent); font-size: var(--font-size-caption); text-align: center; font-variant-numeric: tabular-nums; }
.extension-result-count { flex-shrink: 0; color: var(--muted); font-size: var(--font-size-small); }
.extension-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); align-items: start; gap: 14px; }
.extension-item { min-width: 0; overflow: hidden; border: 1px solid var(--border); border-radius: 13px; background: var(--surface); box-shadow: 0 3px 10px rgba(20,55,46,.025); transition: border-color 160ms ease; }
.extension-item:hover { border-color: var(--border-strong); }
.extension-item-header { display: flex; align-items: center; gap: 11px; padding: 19px 19px 0; }
.extension-item-icon { display: grid; flex: 0 0 auto; place-items: center; width: 43px; height: 43px; border: 1px solid color-mix(in srgb, var(--accent) 15%, transparent); border-radius: 12px; background: var(--accent-soft); color: var(--accent-strong); }
.extension-item[data-scope="user"] .extension-item-icon { background: color-mix(in srgb, #758bcc 13%, var(--surface)); color: light-dark(#536da8, #a9b9e5); border-color: color-mix(in srgb, #758bcc 20%, transparent); }
.extension-item[data-scope="temporary"] .extension-item-icon { background: color-mix(in srgb, #b98b4b 13%, var(--surface)); color: light-dark(#976c30, #d7b888); border-color: color-mix(in srgb, #b98b4b 20%, transparent); }
.extension-identity { flex: 1; min-width: 0; }
.extension-identity h3 { margin: 0; overflow-wrap: anywhere; font-size: var(--font-size-ui); font-weight: 650; line-height: 1.5; }
.extension-identity > span { display: block; margin-top: 2px; color: var(--muted); font-size: var(--font-size-caption); overflow-wrap: anywhere; }
.extension-item-body { padding: 13px 19px 18px; }
.extension-summary { display: -webkit-box; min-height: 38px; margin: 0; overflow: hidden; -webkit-line-clamp: 2; -webkit-box-orient: vertical; color: var(--muted); font-size: var(--font-size-ui); line-height: 1.65; overflow-wrap: anywhere; }
.extension-metrics { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 17px; }
.extension-metrics span { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: var(--font-size-small); }
.extension-metrics svg { color: var(--accent-strong); }
.extension-details { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; padding: 11px 19px; border-top: 1px solid var(--border); background: var(--surface-subtle); color: var(--muted); font-size: var(--font-size-small); cursor: pointer; text-align: left; }
.extension-details:hover, .extension-details[aria-expanded="true"] { color: var(--accent-strong); }
.extension-item.is-selected { border-color: var(--accent); }
.extension-feedback { display: flex; align-items: flex-start; gap: 10px; margin-bottom: 16px; padding: 16px; border: 1px solid color-mix(in srgb, var(--danger) 30%, var(--border)); border-radius: 12px; background: color-mix(in srgb, var(--danger) 5%, var(--surface)); color: var(--danger); font-size: var(--font-size-ui); }
.extension-feedback > svg { flex-shrink: 0; }
.extension-feedback p { margin: 5px 0 0; overflow-wrap: anywhere; }
.extension-empty { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 48px 24px; border: 1px dashed var(--border-strong); border-radius: 14px; background: var(--surface-subtle); color: var(--muted); text-align: center; }
.extension-empty h3 { margin: 0; color: var(--text); font-size: var(--font-size-ui); font-weight: 600; }
.extension-empty p { max-width: 400px; margin: 0 0 5px; font-size: var(--font-size-ui); line-height: 1.7; }
.extension-footnote { display: flex; align-items: flex-start; justify-content: center; gap: 7px; margin: 23px 0 0; color: var(--muted); font-size: var(--font-size-caption); line-height: 1.6; }
.extension-footnote svg { flex-shrink: 0; margin-top: 1px; }
.extension-recommended { margin-top: var(--settings-section-gap); }
.extension-recommended-heading { margin-bottom: 14px; }
.extension-recommended-heading h3 { margin: 0; color: var(--text); font-size: var(--font-size-ui); font-weight: 650; }
.extension-recommended-heading p { margin: 4px 0 0; color: var(--muted); font-size: var(--font-size-small); line-height: 1.6; }
.extension-install-button { align-self: flex-start; flex: 0 0 auto; }
.extension-install-error { margin: 10px 0 0; color: var(--danger); font-size: var(--font-size-small); line-height: 1.6; overflow-wrap: anywhere; }
@container (max-width: 650px) {
  .extension-grid { grid-template-columns: minmax(0,1fr); }
  .extension-filter-bar { align-items: flex-start; flex-direction: column; }
  .extension-intro { padding: 20px; }
}
</style>
