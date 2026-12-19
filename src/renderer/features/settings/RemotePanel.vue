<script setup lang="ts">
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { Card, CardContent } from "@/components/ui/card";
import { onMounted, ref } from "vue";
import { MonitorUp } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { desktop } from "../../api";
import { useNoticeStore } from "../../stores/notice";
import { Button } from "@/components/ui/button";
import SettingRow from "./SettingRow.vue";

import type { DeployedWorkspace } from "../../../shared/desktop-routes";

const { t } = useI18n();
const notice = useNoticeStore();
const deployed = ref<DeployedWorkspace[]>([]);
const revoking = ref("");

async function refresh() {
  try {
    deployed.value = await desktop.invoke("remote.deployed");
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  }
}

async function revoke(row: DeployedWorkspace) {
  revoking.value = row.id;
  try {
    const result = await desktop.invoke("remote.revoke", { id: row.id });
    notice.showNotice(t("settings.remote.revoked", { n: result.revoked.length }));
    await refresh();
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  } finally {
    revoking.value = "";
  }
}

onMounted(refresh);
</script>

<template>
  <div class="settings-stack">
    <Card :aria-label="t('settings.remote.deploy')"
      ><CardContent class="px-0">
        <SettingRow
          :row="{
            path: 'deployModelCredentialsToRemote',
            label: t('settings.remote.deploy'),
            scope: 'app',
            type: 'check',
            description: t('settings.remote.deployDesc'),
          }"
        />
        <p class="remote-hint">{{ t("settings.remote.deployHint") }}</p>
      </CardContent></Card
    >

    <Card :aria-label="t('settings.remote.deployedTitle')"
      ><CardContent class="px-0">
        <h3 class="remote-subheading">{{ t("settings.remote.deployedTitle") }}</h3>
        <Empty v-if="deployed.length === 0" class="border-0 bg-transparent"
          ><EmptyDescription>{{ t("settings.remote.deployedEmpty") }}</EmptyDescription></Empty
        >
        <div v-for="row in deployed" :key="row.id" class="remote-deployed-row">
          <MonitorUp :size="16" aria-hidden="true" />
          <div class="remote-deployed-main">
            <strong>{{ row.target }}</strong>
            <span class="remote-deployed-path">{{ row.path }}</span>
            <span class="remote-deployed-state" :data-connected="row.connected">
              {{ row.connected ? t("settings.remote.hostConnected") : t("settings.remote.hostOffline") }}
            </span>
          </div>
          <div class="remote-deployed-side">
            <span v-if="row.pushedProviders.length">
              {{ t("settings.remote.pushedCount", { n: row.pushedProviders.length }) }}
            </span>
            <Button
              variant="outline"
              :disabled="!row.connected || row.pushedProviders.length === 0 || revoking === row.id"
              @click="revoke(row)"
            >
              {{ revoking === row.id ? t("settings.remote.working") : t("settings.remote.revoke") }}
            </Button>
          </div>
        </div>
        <p class="remote-hint">{{ t("settings.remote.deployedHint") }}</p>
      </CardContent></Card
    >
  </div>
</template>

<style scoped>
.remote-subheading {
  margin: 0;
  padding: 16px 18px 4px;
  color: var(--text);
}
.remote-hint {
  margin: 0;
  padding: 10px 18px 16px;
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.remote-deployed-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 13px 18px;
  border-top: 1px solid var(--border);
  color: var(--text);
}
.remote-deployed-row > svg {
  flex: none;
  color: var(--muted);
}
.remote-deployed-main {
  display: grid;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.remote-deployed-path {
  color: var(--muted);
  font-size: var(--font-size-caption);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.remote-deployed-state {
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.remote-deployed-state[data-connected="true"] {
  color: var(--accent-strong);
}
.remote-deployed-side {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--muted);
  font-size: var(--font-size-caption);
}
</style>
