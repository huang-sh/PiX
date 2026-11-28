<script setup lang="ts">
import { ref, watch } from "vue";
import { ListEnd, ScrollText, Wrench } from "@lucide/vue";
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from "reka-ui";
import { useI18n } from "vue-i18n";
import PersonasPanel from "./PersonasPanel.vue";
import SettingRow from "./SettingRow.vue";
import SystemPromptSection from "./SystemPromptSection.vue";
import { useSettingsDraftContext } from "./settings-context";

const { t } = useI18n();
const { rows, highlightedSetting, highlightedPath } = useSettingsDraftContext();
const activeTab = ref("prompts");
watch(
  highlightedSetting,
  (target) => {
    if (target?.category !== "agent") return;
    const group = rows.value.find((row) => row.path === target.path)?.group;
    activeTab.value =
      group === "queue" ? "queue" : group === "connection" || group === "retry" ? "connection" : "prompts";
  },
  { immediate: true },
);

const tabs = [
  { id: "prompts", icon: ScrollText },
  { id: "queue", icon: ListEnd },
  { id: "connection", icon: Wrench },
] as const;
</script>

<template>
  <TabsRoot class="settings-tabbed" v-model="activeTab" :unmount-on-hide="false">
    <TabsList class="settings-tabs" :aria-label="t('settings.agentTabsLabel')">
      <TabsTrigger v-for="tab in tabs" :key="tab.id" :value="tab.id" :data-agent-tab="tab.id">
        <component :is="tab.icon" :size="16" aria-hidden="true" />
        {{ t(`settings.agentTabs.${tab.id}`) }}
      </TabsTrigger>
    </TabsList>

    <TabsContent value="prompts" class="settings-tab-panel" data-agent-panel="prompts">
      <section
        class="settings-card"
        data-agent-group="personas"
        data-setting-path="personas"
        :class="{ 'is-highlighted': highlightedPath === 'personas' }"
      >
        <PersonasPanel />
      </section>
      <section class="settings-card" data-agent-group="style">
        <SettingRow v-for="row in rows.filter((row) => row.group === 'prompts')" :key="row.path" :row="row" />
      </section>
      <section
        class="settings-card"
        data-agent-group="systemPrompt"
        data-setting-path="systemPromptCustomization"
        :class="{ 'is-highlighted': highlightedPath === 'systemPromptCustomization' }"
      >
        <SystemPromptSection />
      </section>
    </TabsContent>

    <TabsContent value="queue" class="settings-tab-panel" data-agent-panel="queue">
      <section class="settings-card" data-agent-group="queue">
        <header class="agent-settings-card-head">
          <h2>{{ t("settings.agentGroups.queue") }}</h2>
          <p>{{ t("settings.agentGroupHints.queue") }}</p>
        </header>
        <SettingRow v-for="row in rows.filter((row) => row.group === 'queue')" :key="row.path" :row="row" />
      </section>
    </TabsContent>

    <TabsContent value="connection" class="settings-tab-panel" data-agent-panel="connection">
      <section
        v-for="group in ['connection', 'retry'] as const"
        :key="group"
        class="settings-card"
        :data-agent-group="group"
      >
        <header class="agent-settings-card-head">
          <h2>{{ t(`settings.agentGroups.${group}`) }}</h2>
          <p>{{ t(`settings.agentGroupHints.${group}`) }}</p>
        </header>
        <SettingRow v-for="row in rows.filter((row) => row.group === group)" :key="row.path" :row="row" />
      </section>
    </TabsContent>
  </TabsRoot>
</template>

<style scoped>
.agent-settings-card-head {
  padding: 18px;
  border-bottom: 1px solid var(--border);
}
.agent-settings-card-head h2 {
  margin: 0 0 4px;
  font-size: var(--font-size-ui);
  font-weight: 650;
}
.agent-settings-card-head p {
  margin: 0;
  color: var(--muted);
  font-size: var(--font-size-caption);
}
</style>
