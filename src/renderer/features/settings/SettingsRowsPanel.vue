<script setup lang="ts">
import { useLayoutStore } from "../../stores/layout";
import { useSettingsStore } from "../../stores/settings";
import SettingRow from "./SettingRow.vue";
import { useI18n } from "vue-i18n";
import { useSettingsDraftContext } from "./settings-context";
import NodeCardSettings from "./NodeCardSettings.vue";
import AgentSettingsPanel from "./AgentSettingsPanel.vue";

const layout = useLayoutStore();
const settings = useSettingsStore();
const { t } = useI18n();
const { rows } = useSettingsDraftContext();
</script>

<template>
  <div v-if="layout.settingsCategory === 'appearance'" class="settings-stack">
    <section
      v-for="group in ['interface', 'canvas'] as const"
      :key="group"
      class="settings-card"
      :data-appearance-group="group"
    >
      <header class="appearance-group-header">
        <h2 class="ui-eyebrow settings-group-title">{{ t(`settings.appearanceGroups.${group}`) }}</h2>
        <div v-if="group === 'canvas'" class="dot-grid-preview" role="img" :aria-label="t('settings.dotGridPreview')" />
      </header>
      <SettingRow
        v-for="row in rows.filter((row) => row.group === group)"
        :key="row.path"
        :row="row"
        :disabled="row.path === 'theme' && settings.themeSaving"
      />
    </section>
    <NodeCardSettings />
  </div>
  <AgentSettingsPanel v-else-if="layout.settingsCategory === 'agent'" />
  <section v-else class="settings-card">
    <p v-if="layout.settingsCategory === 'tools'" class="settings-hint">{{ t("settings.mcpHint") }}</p>
    <SettingRow
      v-for="row in rows"
      :key="`${row.scope}:${row.path}`"
      :row="row"
      :disabled="row.path === 'theme' && settings.themeSaving"
    />
  </section>
</template>

<style scoped>
.appearance-group-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.dot-grid-preview {
  width: 80px;
  height: 48px;
  margin: 8px 18px 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: radial-gradient(
      circle,
      var(--border-strong) var(--dot-grid-dot, 2px),
      transparent var(--dot-grid-dot, 2px)
    )
    center / var(--dot-grid-size, 24px) var(--dot-grid-size, 24px) var(--surface-subtle);
}
:global(html[data-dot-grid="off"]) .dot-grid-preview {
  background-image: none;
}
.settings-hint {
  margin: 0;
  padding: 18px;
  border-bottom: 1px solid var(--border);
  color: var(--muted);
  font-size: var(--font-size-caption);
}
</style>
