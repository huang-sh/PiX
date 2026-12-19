<script setup lang="ts">
import { Card, CardContent } from "@/components/ui/card";
import { ChartColumn, Wallet } from "@lucide/vue";
import { TabsContent, TabsList, Tabs, TabsTrigger } from "@/components/ui/tabs";
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import ProviderBalances from "./ProviderBalances.vue";
import UsagePanel from "./UsagePanel.vue";

const props = defineProps<{ highlightedPath?: string }>();
const { t } = useI18n();
const tab = ref("statistics");
watch(
  () => props.highlightedPath,
  (path) => {
    if (path === "usage.balanceQueries") tab.value = "balances";
  },
  { immediate: true },
);
</script>

<template>
  <Tabs v-model="tab" class="gap-0" :unmount-on-hide="false">
    <TabsList variant="line" class="settings-tabs" :aria-label="t('settings.usage.tabsLabel')">
      <TabsTrigger value="statistics" data-usage-tab="statistics"
        ><ChartColumn data-icon="inline-start" aria-hidden="true" />{{
          t("settings.usage.tabs.statistics")
        }}</TabsTrigger
      >
      <TabsTrigger value="balances" data-usage-tab="balances"
        ><Wallet data-icon="inline-start" aria-hidden="true" />{{ t("settings.usage.tabs.balances") }}</TabsTrigger
      >
    </TabsList>
    <TabsContent value="statistics" class="settings-tab-panel" data-usage-panel="statistics">
      <UsagePanel />
    </TabsContent>
    <TabsContent value="balances" class="settings-tab-panel" data-usage-panel="balances">
      <Card
        data-setting-path="usage.balanceQueries"
        :class="{ 'is-highlighted': highlightedPath === 'usage.balanceQueries' }"
        ><CardContent class="px-0"> <ProviderBalances :active="tab === 'balances'" /> </CardContent
      ></Card>
    </TabsContent>
  </Tabs>
</template>
