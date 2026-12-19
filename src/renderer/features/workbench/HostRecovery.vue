<script setup lang="ts">
import { Spinner } from "@/components/ui/spinner";
import {
  AlertDialogTrigger,
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogAction,
  AlertDialogCancel,
} from "@/components/ui/alert-dialog";
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block";
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from "@/components/ui/card";
import Disclosure from "@/components/Disclosure.vue";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { RefreshCw, Server } from "@lucide/vue";
import type { HostConnectionState } from "../../../shared/host-protocol";
import { Button } from "@/components/ui/button";

const props = defineProps<{ state: HostConnectionState; busy: boolean }>();
const emit = defineEmits<{ retry: []; restart: [id: string]; logs: []; quit: [] }>();
const { t } = useI18n();
const confirming = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
const hasWork = computed(() => {
  const host = props.state.host;
  return Boolean(
    host &&
    (host.running || host.pending || host.commands || host.remoteRunning || host.terminalUnknown || host.remoteUnknown),
  );
});
const reason = computed(() => {
  const host = props.state.host;
  if (!host?.verified) return "hostRecovery.unavailable";
  if (host.stopping) return "hostRecovery.stopping";
  if (host.terminalUnknown || host.remoteUnknown) return "hostRecovery.activityUnknown";
  if (hasWork.value) return "hostRecovery.tasksActive";
  if (host.clients) return "hostRecovery.clientsActive";
  if (host.remoteConnections) return "hostRecovery.remoteActive";
  return "hostRecovery.versionConflict";
});
watch(
  () => [props.busy, confirming.value],
  () => {
    clearTimeout(timer);
    if (!props.busy && !confirming.value) timer = setTimeout(() => emit("retry"), 5000);
  },
  { immediate: true },
);
watch(
  () => props.state.host?.id,
  () => {
    confirming.value = false;
  },
);
onBeforeUnmount(() => clearTimeout(timer));
function restart() {
  if (props.busy || !props.state.host?.verified) return;
  emit("restart", props.state.host.id);
}
</script>

<template>
  <section class="host-recovery" data-host-recovery aria-labelledby="host-recovery-title">
    <Card class="my-auto w-full max-w-[520px] shrink-0 p-6">
      <CardHeader class="block px-0"
        ><div class="host-recovery-icon"><Server :size="26" /></div>
        <p class="host-recovery-eyebrow">PiX {{ state.version }}</p>
        <CardTitle id="host-recovery-title" role="heading" aria-level="1">{{ t("hostRecovery.title") }}</CardTitle>
        <CardDescription class="host-recovery-description">{{ t(reason) }}</CardDescription></CardHeader
      ><CardContent class="px-0">
        <dl v-if="state.host" class="host-recovery-status mb-5 rounded-lg bg-muted px-4 py-3" aria-live="polite">
          <div>
            <dt>{{ t("hostRecovery.backgroundVersion") }}</dt>
            <dd>{{ state.host.version }}</dd>
          </div>
          <div v-if="state.host.running !== undefined">
            <dt>{{ t("hostRecovery.runningTasks") }}</dt>
            <dd>{{ state.host.running }}</dd>
          </div>
          <div v-if="state.host.remoteRunning">
            <dt>{{ t("hostRecovery.remoteRunningTasks") }}</dt>
            <dd>{{ state.host.remoteRunning }}</dd>
          </div>
          <div v-if="state.host.pending">
            <dt>{{ t("hostRecovery.pendingTasks") }}</dt>
            <dd>{{ t("hostRecovery.yes") }}</dd>
          </div>
          <div v-if="state.host.commands">
            <dt>{{ t("hostRecovery.commands") }}</dt>
            <dd>{{ state.host.commands }}</dd>
          </div>
          <div v-if="state.host.terminals">
            <dt>{{ t("hostRecovery.terminals") }}</dt>
            <dd>{{ state.host.terminals }}</dd>
          </div>
          <div v-if="state.host.terminalUnknown">
            <dt>{{ t("hostRecovery.terminalUnknown") }}</dt>
            <dd>{{ state.host.terminalUnknown }}</dd>
          </div>
          <div v-if="state.host.remoteUnknown">
            <dt>{{ t("hostRecovery.remoteUnknown") }}</dt>
            <dd>{{ state.host.remoteUnknown }}</dd>
          </div>
          <div v-if="state.host.clients !== undefined">
            <dt>{{ t("hostRecovery.otherClients") }}</dt>
            <dd>{{ state.host.clients }}</dd>
          </div>
          <div v-if="state.host.remoteConnections !== undefined">
            <dt>{{ t("hostRecovery.remoteConnections") }}</dt>
            <dd>{{ state.host.remoteConnections }}</dd>
          </div>
        </dl>

        <p class="host-recovery-hint">
          {{ t(state.host?.verified ? "hostRecovery.autoRetry" : "hostRecovery.unverifiedHint") }}
        </p>
        <div class="host-recovery-actions">
          <Button data-action="host-retry" :disabled="busy" @click="emit('retry')"
            ><Spinner data-icon="inline-start" v-if="busy" /><RefreshCw
              data-icon="inline-start"
              v-else
              aria-hidden="true"
            />{{ t(busy ? "hostRecovery.connecting" : "hostRecovery.retry") }}</Button
          >
          <AlertDialog :key="state.host?.id" v-model:open="confirming"
            ><AlertDialogTrigger as-child
              ><Button data-action="host-force" variant="outline" :disabled="busy || !state.host?.verified">{{
                t(hasWork ? "hostRecovery.restart" : "hostRecovery.idleRestart")
              }}</Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{{
                  t(hasWork ? "hostRecovery.confirmTitle" : "hostRecovery.idleConfirmTitle")
                }}</AlertDialogTitle>
                <AlertDialogDescription class="whitespace-pre-line">{{
                  t(hasWork ? "hostRecovery.confirmBody" : "hostRecovery.idleConfirmBody")
                }}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel data-action="host-force-cancel">{{ t("common.cancel") }}</AlertDialogCancel>
                <AlertDialogAction
                  data-action="host-force-confirm"
                  variant="destructive"
                  :disabled="busy || !state.host?.verified"
                  @click="restart"
                  >{{
                    t(hasWork ? "hostRecovery.confirmRestart" : "hostRecovery.idleConfirmRestart")
                  }}</AlertDialogAction
                >
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
        <Disclosure v-if="state.error" class="host-recovery-details" :label="t('hostRecovery.details')">
          <CodeBlock size="sm" variant="destructive" class="mt-2"
            ><CodeBlockContent wrap class="max-h-32">{{ state.error }}</CodeBlockContent></CodeBlock
          >
        </Disclosure> </CardContent
      ><CardFooter class="host-recovery-footer border-0 bg-transparent p-0">
        <Button variant="ghost" data-action="host-logs" @click="emit('logs')">{{ t("hostRecovery.logs") }}</Button>
        <Button variant="ghost" data-action="host-quit" @click="emit('quit')">{{ t("hostRecovery.quit") }}</Button>
      </CardFooter>
    </Card>
  </section>
</template>

<style scoped>
.host-recovery {
  display: flex;
  flex-direction: column;
  align-items: center;
  height: 100%;
  min-height: 0;
  overflow: auto;
  padding: 48px 24px;
  background: var(--background);
  color: var(--text);
}
.host-recovery-icon {
  display: grid;
  place-items: center;
  width: 56px;
  height: 56px;
  margin-bottom: 24px;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--surface);
  color: var(--accent);
}
.host-recovery-eyebrow {
  color: var(--muted);
  font-size: 12px;
  margin: 0 0 8px;
}
#host-recovery-title {
  font-size: 24px;
  font-weight: 600;
  margin: 0 0 12px;
  letter-spacing: -0.4px;
}
.host-recovery-description,
.host-recovery-hint {
  color: var(--muted);
  font-size: 14px;
  line-height: 1.7;
  margin: 0 0 24px;
}
.host-recovery-status > div {
  display: flex;
  justify-content: space-between;
  gap: 24px;
  padding: 6px 0;
  font-size: 13px;
}
dt {
  color: var(--muted);
}
dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.host-recovery-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.host-recovery-details {
  margin-top: 24px;
  color: var(--muted);
  font-size: 12px;
}
.host-recovery-footer {
  display: flex;
  gap: 4px;
  margin: 24px 0 0 -12px;
}
</style>
