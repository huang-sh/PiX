<script setup lang="ts">
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";

import { Spinner } from "@/components/ui/spinner";
import Disclosure from "@/components/Disclosure.vue";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Input } from "@/components/ui/input";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { DesktopEvent, ExtensionDialog } from "../../shared/types";
import { desktop } from "../api";
import { useNoticeStore } from "../stores/notice";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import MarkdownRenderer from "./MarkdownRenderer.vue";

const { t } = useI18n();
const queue = ref<ExtensionDialog[]>([]);
const current = computed(() => queue.value.find((request) => request.kind !== "oauth"));
const oauth = computed(() => queue.value.find((request) => request.kind === "oauth"));
const answer = ref("");
const oauthAnswer = ref("");
const busy = ref(false);
let unsubscribe: (() => void) | undefined;
let mounted = false;
let replaying = 0;
let hostConnected = true;
let hostEpoch = 0;
const dismissed = new Set<string>();
const disconnected = new Set<string>();
watch(
  () => current.value?.id,
  () => {
    answer.value = current.value?.options?.[0] ?? "";
  },
);
watch(
  () => oauth.value?.id,
  () => {
    oauthAnswer.value = "";
  },
);
function add(request: ExtensionDialog) {
  if (request.projectId && disconnected.has(request.projectId)) return;
  if (!dismissed.has(request.id) && !queue.value.some((item) => item.id === request.id)) queue.value.push(request);
}
async function restore() {
  replaying++;
  const epoch = hostEpoch;
  try {
    const requests = await desktop.invoke("ui.pending");
    if (mounted && hostConnected && epoch === hostEpoch) requests.forEach(add);
  } catch {
    /* The next successful connection triggers another replay. */
  } finally {
    if (--replaying === 0) dismissed.clear();
  }
}
function onEvent(event: DesktopEvent) {
  if (event.type === "host.connection") {
    hostConnected = event.payload.connected;
    if (hostConnected) void restore();
    else {
      hostEpoch++;
      queue.value = [];
      disconnected.clear();
    }
    return;
  }
  if (event.type === "ui.request") add(event.payload);
  if (event.type === "ui.dismiss") {
    const { id } = event.payload;
    if (replaying) dismissed.add(id);
    queue.value = queue.value.filter((item) => item.id !== id);
  }
  if (event.type === "remote.connection") {
    const { projectId, connected } = event.payload;
    if (connected) {
      disconnected.delete(projectId);
      void restore();
    } else {
      disconnected.add(projectId);
      queue.value = queue.value.filter((item) => item.projectId !== projectId);
    }
  }
}
async function respond(cancel = false, request = current.value, value = answer.value) {
  if (!request || busy.value) return;
  busy.value = true;
  try {
    await desktop.invoke("ui.respond", {
      id: request.id,
      projectId: request.projectId,
      value: cancel ? undefined : request.kind === "confirm" ? "yes" : value,
    });
    queue.value = queue.value.filter((item) => item.id !== request.id);
  } catch (error) {
    useNoticeStore().showNotice(error instanceof Error ? error.message : String(error), "error");
  } finally {
    busy.value = false;
  }
}
onMounted(() => {
  mounted = true;
  unsubscribe = desktop.onEvent(onEvent);
  void restore();
});
onBeforeUnmount(() => {
  mounted = false;
  unsubscribe?.();
});
</script>

<template>
  <!-- Dismissing by any route answers the extension with a cancel. -->
  <Dialog v-if="current" :open="true" @update:open="!$event && respond(true)">
    <DialogContent
      size="sm"
      data-extension-dialog
      :close-disabled="busy"
      @escape-key-down="busy && $event.preventDefault()"
      @interact-outside="busy && $event.preventDefault()"
    >
      <DialogHeader>
        <DialogTitle>{{ current.title }}</DialogTitle>
        <DialogDescription>{{ current.source }}</DialogDescription>
      </DialogHeader>
      <div class="dialog-body">
        <MarkdownRenderer
          v-if="current.message"
          :content="current.message"
          :custom-id="current.id"
          link-menu-portal="local"
        />
        <form v-if="current.kind === 'select' || current.kind === 'input'" @submit.prevent="respond()">
          <Field>
            <NativeSelect class="w-full" v-if="current.kind === 'select'" v-model="answer" :aria-label="current.title">
              <NativeSelectOption v-for="option in current.options" :key="option" :value="option">{{
                option
              }}</NativeSelectOption>
            </NativeSelect>
            <Input
              v-else
              v-model="answer"
              :placeholder="current.placeholder"
              :aria-label="current.title"
              autocomplete="off"
            />
          </Field>
        </form>
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" :disabled="busy" @click="respond(true)">{{ t("common.cancel") }}</Button>
        <Button type="button" :disabled="busy" @click="respond()">{{ t("common.continue") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
  <Alert
    v-if="oauth"
    :key="oauth.id"
    role="status"
    class="fixed right-4 bottom-4 z-menu max-h-[calc(100vh-80px)] w-[min(380px,calc(100vw-32px))] gap-3 overflow-auto p-4 shadow-lg"
    data-oauth-notice
    :aria-label="t('oauth.waiting')"
  >
    <AlertTitle class="flex items-center gap-2"><Spinner aria-hidden="true" />{{ t("oauth.waiting") }}</AlertTitle>
    <AlertDescription
      ><p>{{ oauth.source }}</p>
      <p>{{ t("oauth.browserHint") }}</p></AlertDescription
    >
    <Disclosure :label="t('oauth.manualFallback')">
      <form @submit.prevent="oauthAnswer.trim() && respond(false, oauth, oauthAnswer.trim())">
        <Field class="gap-1.5"
          ><FieldDescription>{{ t("oauth.manualHint") }}</FieldDescription>
          <FieldDescription v-if="oauth.placeholder">{{
            t("oauth.manualAddressHint", { url: oauth.placeholder })
          }}</FieldDescription>
          <FieldLabel :for="`oauth-answer-${oauth.id}`">{{ t("oauth.redirectUrl") }}</FieldLabel>
          <Input
            :id="`oauth-answer-${oauth.id}`"
            v-model="oauthAnswer"
            :placeholder="oauth.placeholder ? `${oauth.placeholder}?code=…&state=…&client_id=…` : undefined"
            autocomplete="off"
            :disabled="busy"
          />
        </Field>
        <footer class="mt-3 flex justify-end">
          <Button type="submit" size="sm" :disabled="busy || !oauthAnswer.trim()">{{ t("common.continue") }}</Button>
        </footer>
      </form>
    </Disclosure>
    <footer class="flex justify-end">
      <Button type="button" variant="ghost" size="sm" :disabled="busy" @click="respond(true, oauth)">{{
        t("oauth.cancel")
      }}</Button>
    </footer>
  </Alert>
</template>
