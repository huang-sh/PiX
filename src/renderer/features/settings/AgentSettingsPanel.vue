<script setup lang="ts">
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { ref, watch } from "vue";
import { ListEnd, ScrollText, Wrench } from "@lucide/vue";
import { TabsContent, TabsList, Tabs, TabsTrigger } from "@/components/ui/tabs";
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
  <Tabs class="gap-0" v-model="activeTab" :unmount-on-hide="false">
    <TabsList variant="line" class="settings-tabs" :aria-label="t('settings.agentTabsLabel')">
      <TabsTrigger v-for="tab in tabs" :key="tab.id" :value="tab.id" :data-agent-tab="tab.id">
        <component data-icon="inline-start" :is="tab.icon" aria-hidden="true" />
        {{ t(`settings.agentTabs.${tab.id}`) }}
      </TabsTrigger>
    </TabsList>

    <TabsContent value="prompts" class="settings-tab-panel" data-agent-panel="prompts">
      <Card
        data-agent-group="personas"
        data-setting-path="personas"
        :class="{ 'is-highlighted': highlightedPath === 'personas' }"
        ><CardContent class="px-0"> <PersonasPanel /> </CardContent
      ></Card>
      <Card data-agent-group="style"
        ><CardContent class="px-0">
          <SettingRow
            v-for="row in rows.filter((row) => row.group === 'prompts')"
            :key="row.path"
            :row="row"
          /> </CardContent
      ></Card>
      <Card
        data-agent-group="systemPrompt"
        data-setting-path="systemPromptCustomization"
        :class="{ 'is-highlighted': highlightedPath === 'systemPromptCustomization' }"
        ><CardContent class="px-0"> <SystemPromptSection /> </CardContent
      ></Card>
    </TabsContent>

    <TabsContent value="queue" class="settings-tab-panel" data-agent-panel="queue">
      <Card data-agent-group="queue">
        <CardHeader class="border-b px-5 py-4">
          <CardTitle>{{ t("settings.agentGroups.queue") }}</CardTitle>
          <CardDescription>{{ t("settings.agentGroupHints.queue") }}</CardDescription> </CardHeader
        ><CardContent class="px-0">
          <SettingRow
            v-for="row in rows.filter((row) => row.group === 'queue')"
            :key="row.path"
            :row="row"
          /> </CardContent
      ></Card>
    </TabsContent>

    <TabsContent value="connection" class="settings-tab-panel" data-agent-panel="connection">
      <Card v-for="group in ['connection', 'retry'] as const" :key="group" :data-agent-group="group">
        <CardHeader class="border-b px-5 py-4">
          <CardTitle>{{ t(`settings.agentGroups.${group}`) }}</CardTitle>
          <CardDescription>{{ t(`settings.agentGroupHints.${group}`) }}</CardDescription> </CardHeader
        ><CardContent class="px-0">
          <SettingRow
            v-for="row in rows.filter((row) => row.group === group)"
            :key="row.path"
            :row="row"
          /> </CardContent
      ></Card>
    </TabsContent>
  </Tabs>
</template>
