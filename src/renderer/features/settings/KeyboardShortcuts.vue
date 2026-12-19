<script setup lang="ts">
import ActionHint from "@/components/ActionHint.vue";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { Kbd } from "@/components/ui/kbd";
import { Pencil, Plus, RotateCcw, Save, Search, Trash2 } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, ref, toRaw, watch } from "vue";
import { useI18n } from "vue-i18n";
import {
  SHORTCUTS,
  formatShortcut,
  shortcutBindings,
  shortcutConflict,
  type ShortcutId,
  type ShortcutOverrides,
} from "../../../shared/shortcuts";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import SearchField from "../../components/SearchField.vue";
import { captureShortcut, isMac } from "../../keyboard-shortcuts";
import { historyEnabled } from "../../experimental/history";
import { useLayoutStore } from "../../stores/layout";
import { useNoticeStore } from "../../stores/notice";
import { useSettingsStore } from "../../stores/settings";

const props = defineProps<{ highlightedPath?: string }>();
const layout = useLayoutStore();
const notice = useNoticeStore();
const settings = useSettingsStore();
const { t } = useI18n();
const clone = (value: ShortcutOverrides = {}) => structuredClone(toRaw(value));
const saved = ref(clone(settings.settings?.app.keyboardShortcuts));
const draft = ref(clone(saved.value));
const query = ref("");
watch(
  () => props.highlightedPath,
  (path) => {
    if (path?.startsWith("keyboardShortcuts.")) query.value = "";
  },
);
const busy = ref(false);
const error = ref("");
const leaveOpen = ref(false);
const editing = ref<{ id: ShortcutId; index: number }>();
const candidate = ref("");
const captureError = ref("");
const recorder = ref<HTMLElement>();
const display = (binding: string) => formatShortcut(binding, isMac());
const fingerprint = (value: ShortcutOverrides) => JSON.stringify(SHORTCUTS.map(({ id }) => value[id] ?? null));
const dirty = computed(() => fingerprint(draft.value) !== fingerprint(saved.value));
const filtered = computed(() => {
  const text = query.value.trim().toLowerCase();
  return (
    SHORTCUTS
      // The shortcut id stays registered (persisted overrides reference ids),
      // but a disabled experimental module advertises nothing.
      .filter(({ id }) => id !== "history" || historyEnabled.value)
      .filter(({ id }) =>
        [
          t(`shortcuts.actions.${id}`),
          t(`shortcuts.descriptions.${id}`),
          ...shortcutBindings(id, draft.value).map(display),
        ]
          .join(" ")
          .toLowerCase()
          .includes(text),
      )
  );
});

watch(
  () => settings.settings?.app.keyboardShortcuts,
  (value) => {
    if (!dirty.value) draft.value = clone(value);
    saved.value = clone(value);
  },
);

function conflictMessage(value: ShortcutOverrides) {
  const conflict = shortcutConflict(value);
  return conflict
    ? t("shortcuts.conflict", {
        key: display(conflict.binding),
        first: t(`shortcuts.actions.${conflict.first}`),
        second: t(`shortcuts.actions.${conflict.second}`),
      })
    : "";
}

function proposedBinding() {
  const next = clone(draft.value);
  if (!editing.value || !candidate.value) return next;
  const { id, index } = editing.value;
  const bindings = [...shortcutBindings(id, next)];
  if (index < 0) bindings.push(candidate.value);
  else bindings[index] = candidate.value;
  next[id] = bindings;
  return next;
}

const recordingError = computed(
  () => captureError.value || (candidate.value ? conflictMessage(proposedBinding()) : ""),
);

function edit(id: ShortcutId, index = -1) {
  candidate.value = "";
  captureError.value = "";
  editing.value = { id, index };
}

function record(event: KeyboardEvent) {
  if (event.key === "Tab" || event.key === "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  if (
    event.repeat ||
    event.isComposing ||
    event.keyCode === 229 ||
    ["Control", "Meta", "Alt", "Shift"].includes(event.key)
  )
    return;
  candidate.value = captureShortcut(event) ?? "";
  captureError.value = candidate.value ? "" : t("shortcuts.invalid");
}

function normalize(value: ShortcutOverrides) {
  for (const { id, defaults } of SHORTCUTS)
    if (JSON.stringify(value[id]) === JSON.stringify(defaults)) delete value[id];
  return value;
}

function confirmBinding() {
  if (!candidate.value || recordingError.value) return;
  draft.value = normalize(proposedBinding());
  error.value = "";
  editing.value = undefined;
}

function remove(id: ShortcutId, index: number) {
  const next = clone(draft.value);
  next[id] = shortcutBindings(id, next).filter((_, i) => i !== index);
  draft.value = normalize(next);
  error.value = "";
}

function reset(id?: ShortcutId) {
  const next = id ? clone(draft.value) : {};
  if (id) delete next[id];
  error.value = conflictMessage(next);
  if (!error.value) draft.value = next;
}

async function save() {
  if (busy.value) return false;
  error.value = conflictMessage(draft.value);
  if (error.value) return false;
  busy.value = true;
  try {
    const bundle = await settings.update("app", { keyboardShortcuts: clone(draft.value) });
    saved.value = clone(bundle.app.keyboardShortcuts);
    draft.value = clone(saved.value);
    notice.showNotice(t("settings.saved"));
    return true;
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason);
    return false;
  } finally {
    busy.value = false;
  }
}

let closeRequest: Promise<boolean> | undefined;
let resolveClose: ((closed: boolean) => void) | undefined;
function finishClose(closed: boolean) {
  leaveOpen.value = false;
  if (closed) layout.screen = "workbench";
  resolveClose?.(closed);
  closeRequest = undefined;
  resolveClose = undefined;
}
function requestClose(): Promise<boolean> {
  if (closeRequest) return closeRequest;
  if (busy.value) return Promise.resolve(false);
  if (!dirty.value) {
    layout.screen = "workbench";
    return Promise.resolve(true);
  }
  leaveOpen.value = true;
  closeRequest = new Promise((resolve) => {
    resolveClose = resolve;
  });
  return closeRequest;
}

async function saveAndLeave() {
  if (await save()) finishClose(true);
}

function discardAndLeave() {
  finishClose(true);
}
onBeforeUnmount(() => finishClose(false));

defineExpose({ requestClose });
</script>

<template>
  <section class="shortcut-settings" data-keyboard-shortcuts>
    <div class="settings-toolbar">
      <SearchField v-model="query" :placeholder="t('shortcuts.search')" :aria-label="t('shortcuts.search')" />
      <Button variant="outline" :disabled="busy || !Object.keys(draft).length" data-shortcut-reset-all @click="reset()"
        ><RotateCcw data-icon="inline-start" />{{ t("shortcuts.resetAll") }}</Button
      >
      <Button :disabled="busy || !dirty" data-shortcut-save @click="save"
        ><Save data-icon="inline-start" />{{ t(busy ? "settings.saving" : "common.save") }}</Button
      >
    </div>
    <p class="shortcut-scope">{{ t("shortcuts.scope") }}</p>
    <Alert v-if="error" variant="destructive">{{ error }}</Alert>
    <Card class="shortcut-list" :aria-busy="busy"
      ><CardContent class="px-0">
        <article
          v-for="{ id } in filtered"
          :key="id"
          class="setting-row shortcut-row"
          :class="{ 'is-highlighted': highlightedPath === `keyboardShortcuts.${id}` }"
          :data-setting-path="`keyboardShortcuts.${id}`"
          :data-shortcut="id"
        >
          <div class="shortcut-description">
            <strong>{{ t(`shortcuts.actions.${id}`) }}</strong><small>{{ t(`shortcuts.descriptions.${id}`) }}</small
            ><span v-if="Object.hasOwn(draft, id)" class="shortcut-custom">{{ t("shortcuts.customized") }}</span>
          </div>
          <div class="shortcut-bindings">
            <div v-for="(binding, index) in shortcutBindings(id, draft)" :key="binding" class="shortcut-binding">
              <Kbd>{{ display(binding) }}</Kbd>
              <ActionHint :description="t('shortcuts.edit')"
                ><Button
                  variant="ghost"
                  size="icon"
                  :disabled="busy"
                  data-shortcut-edit
                  :aria-label="
                    t('shortcuts.editBinding', { key: display(binding), action: t(`shortcuts.actions.${id}`) })
                  "
                  @click="edit(id, index)"
                  ><Pencil data-icon="inline-start" /></Button
              ></ActionHint>
              <ActionHint :description="t('common.remove')"
                ><Button
                  variant="ghost"
                  size="icon"
                  :disabled="busy"
                  data-shortcut-remove
                  :aria-label="
                    t('shortcuts.removeBinding', { key: display(binding), action: t(`shortcuts.actions.${id}`) })
                  "
                  @click="remove(id, index)"
                  ><Trash2 data-icon="inline-start" /></Button
              ></ActionHint>
            </div>
            <span v-if="!shortcutBindings(id, draft).length" class="shortcut-unassigned">{{
              t("shortcuts.unassigned")
            }}</span>
            <div class="shortcut-row-actions">
              <Button
                variant="ghost"
                size="sm"
                :disabled="busy"
                data-shortcut-add
                :aria-label="t('shortcuts.addFor', { action: t(`shortcuts.actions.${id}`) })"
                @click="edit(id)"
                ><Plus data-icon="inline-start" />{{ t("shortcuts.add") }}</Button
              >
              <Button
                v-if="Object.hasOwn(draft, id)"
                variant="ghost"
                size="sm"
                :disabled="busy"
                data-shortcut-reset
                @click="reset(id)"
                ><RotateCcw data-icon="inline-start" />{{ t("shortcuts.reset") }}</Button
              >
            </div>
          </div>
        </article>
        <Empty v-if="!filtered.length">
          <EmptyHeader>
            <EmptyMedia variant="icon"><Search :size="18" aria-hidden="true" /></EmptyMedia>
            <EmptyTitle>{{ t("shortcuts.noResults") }}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      </CardContent></Card
    >
    <p class="shortcut-footnote" role="status">{{ t(dirty ? "shortcuts.unsaved" : "shortcuts.savedHint") }}</p>

    <Dialog v-if="editing" :open="true" @update:open="!$event && (editing = undefined)">
      <DialogContent
        size="sm"
        class="shortcut-dialog"
        data-shortcut-recording
        @open-auto-focus.prevent="nextTick(() => recorder?.focus())"
      >
        <DialogHeader>
          <DialogTitle>{{ t("shortcuts.recordTitle") }}</DialogTitle>
          <DialogDescription>{{
            `${t(`shortcuts.actions.${editing.id}`)} · ${t("shortcuts.recordHint")}`
          }}</DialogDescription>
        </DialogHeader>
        <div class="dialog-body">
          <div
            ref="recorder"
            tabindex="0"
            class="shortcut-recorder"
            :aria-label="t('shortcuts.recordHint')"
            @keydown="record"
          >
            <Kbd v-if="candidate">{{ display(candidate) }}</Kbd><span v-else>{{ t("shortcuts.pressKeys") }}</span>
          </div>
          <Alert v-if="recordingError" variant="destructive">{{ recordingError }}</Alert>
        </div>
        <DialogFooter>
          <Button variant="outline" @click="editing = undefined">{{ t("common.cancel") }}</Button>
          <Button :disabled="!candidate || !!recordingError" data-shortcut-confirm @click="confirmBinding">{{
            t("shortcuts.confirm")
          }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog v-if="leaveOpen" :open="true" @update:open="!$event && !busy && finishClose(false)">
      <DialogContent
        @interact-outside="busy && $event.preventDefault()"
        size="sm"
        class="shortcut-dialog"
        :aria-busy="busy"
        :close-disabled="busy"
        @escape-key-down="busy && $event.preventDefault()"
      >
        <DialogHeader>
          <DialogTitle>{{ t("shortcuts.leaveTitle") }}</DialogTitle>
          <DialogDescription>{{ t("shortcuts.leaveHint") }}</DialogDescription>
        </DialogHeader>
        <div v-if="error" class="dialog-body">
          <Alert variant="destructive">{{ error }}</Alert>
        </div>
        <DialogFooter>
          <Button variant="outline" :disabled="busy" @click="finishClose(false)">{{ t("common.cancel") }}</Button>
          <Button variant="ghost" :disabled="busy" data-shortcut-discard @click="discardAndLeave">{{
            t("shortcuts.discard")
          }}</Button>
          <Button :disabled="busy" data-shortcut-save-leave @click="saveAndLeave">{{
            t(busy ? "settings.saving" : "shortcuts.saveLeave")
          }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
</template>

<style scoped>
.shortcut-scope,
.shortcut-footnote {
  margin: 14px 0 20px;
  color: var(--muted);
  font-size: var(--font-size-ui);
  line-height: 1.7;
}
.shortcut-row {
  --setting-control-max-width: 320px;
}
.shortcut-row:last-child {
  border-bottom: 0;
}
.shortcut-description {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
}
.shortcut-description strong {
  font-size: var(--font-size-ui);
  font-weight: 600;
}
.shortcut-description small,
.shortcut-unassigned {
  color: var(--muted);
  font-size: var(--font-size-ui);
  line-height: 1.6;
}
.shortcut-custom {
  color: var(--accent-strong);
  font-size: var(--font-size-caption);
}
.shortcut-bindings {
  display: grid;
  gap: 4px;
  justify-items: start;
}
.shortcut-binding,
.shortcut-row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
}
.shortcut-recorder {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 95px;
  padding: 14px;
  border: 1px dashed var(--border-strong);
  border-radius: 10px;
  color: var(--muted);
  font-size: var(--font-size-ui);
}
</style>
