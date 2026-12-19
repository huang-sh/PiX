<script setup lang="ts">
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { useLayoutStore } from "../../stores/layout";
import { useI18n } from "vue-i18n";
import { useSettingsStore } from "../../stores/settings";
import SettingRow from "./SettingRow.vue";
import { useSettingsDraftContext } from "./settings-context";
import NodeCardSettings from "./NodeCardSettings.vue";
import AgentSettingsPanel from "./AgentSettingsPanel.vue";

const { t } = useI18n();
const layout = useLayoutStore();
const settings = useSettingsStore();
const { rows } = useSettingsDraftContext();
</script>

<template>
  <div v-if="layout.settingsCategory === 'appearance'" class="settings-stack">
    <Card v-for="group in ['interface', 'canvas'] as const" :key="group" :data-appearance-group="group">
      <CardHeader class="appearance-group-header px-0">
        <CardTitle role="heading" aria-level="2" class="ui-eyebrow settings-group-title">{{
          t(`settings.appearanceGroups.${group}`)
        }}</CardTitle>
        <div
          v-if="group === 'canvas'"
          class="dot-grid-preview"
          role="img"
          :aria-label="t('settings.dotGridPreview')"
        /> </CardHeader
      ><CardContent class="px-0">
        <SettingRow
          v-for="row in rows.filter((row) => row.group === group)"
          :key="row.path"
          :row="row"
          :disabled="row.path === 'theme' && settings.themeSaving"
        /> </CardContent
    ></Card>
    <NodeCardSettings />
  </div>
  <AgentSettingsPanel v-else-if="layout.settingsCategory === 'agent'" />
  <Card v-else
    ><CardContent class="px-0">
      <SettingRow
        v-for="row in rows"
        :key="`${row.scope}:${row.path}`"
        :row="row"
        :disabled="row.path === 'theme' && settings.themeSaving"
      /> </CardContent
  ></Card>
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
  border-radius: var(--corner-md);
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
