<script setup lang="ts">
import { Field, FieldLabel } from "@/components/ui/field";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import ActionHint from "@/components/ActionHint.vue";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { computed, nextTick, ref, watch } from "vue";
import { Pencil, RefreshCw, RotateCcw } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import type { PromptCustomization, SystemPromptPreview } from "../../../shared/types";
import { Button } from "@/components/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { useSettingsStore } from "../../stores/settings";
import { useSessionStore } from "../../stores/session";
import { Textarea } from "@/components/ui/textarea";

const { t, te } = useI18n();
const settings = useSettingsStore();
const session = useSessionStore();
const customization = computed(() => settings.settings?.app.promptCustomization ?? {});
const personas = computed(() => settings.settings?.app.personas ?? []);
const preview = ref<SystemPromptPreview>();
const loading = ref(false);
const saving = ref(false);
const editing = ref<"preamble" | "rules" | "docs" | null>(null);
const editText = ref("");
const editInitialText = ref("");
const editPreambleSource = ref("");
const savedPersona = computed(() => {
  const { preamble, preamblePersona } = customization.value;
  if (!preamble) return "";
  if (preamblePersona === null) return "custom";
  if (preamblePersona) {
    const persona = personas.value.find((item) => item.name === preamblePersona && item.text === preamble);
    return persona ? `persona:${persona.name}` : "custom";
  }
  // Older settings have only text. Infer a name only when it is unambiguous.
  const matches = personas.value.filter((item) => item.text === preamble);
  return matches.length === 1 ? `persona:${matches[0]!.name}` : "custom";
});
const selectedPersona = computed(() => {
  if (editing.value !== "preamble") return savedPersona.value;
  if (editText.value !== editInitialText.value) return "custom";
  const source = editPreambleSource.value;
  if (!source || source === "custom") return source;
  return personas.value.some((item) => `persona:${item.name}` === source && item.text === editText.value)
    ? source
    : "custom";
});
const error = ref("");
const root = ref<HTMLElement>();
let previewRequest = 0;

const EDITABLE = ["preamble", "rules", "docs"] as const;
const DYNAMIC_HINT: Record<string, string> = {
  tools: "promptDynamicTools",
  project_context: "promptDynamicProject",
  skills: "promptDynamicSkills",
  cwd: "promptDynamicCwd",
  addendum: "promptDynamicAddendum",
};

async function loadPreview() {
  const request = ++previewRequest;
  loading.value = true;
  error.value = "";
  try {
    const result = await session.promptPreview();
    if (request !== previewRequest) return;
    preview.value = result;
    if (!preview.value?.text) error.value = t("settings.promptEmpty");
  } catch (loadError) {
    if (request !== previewRequest) return;
    // A stale or mismatched host must report itself instead of rendering blank.
    error.value = t("settings.promptLoadFailed", {
      message: loadError instanceof Error ? loadError.message : String(loadError),
    });
  } finally {
    if (request === previewRequest) loading.value = false;
  }
}
// Open sessions expose new settings after their idle reload. With no session,
// the preview can read the saved settings immediately.
watch(
  [
    () => session.activeProjectId,
    () => session.current?.session.path,
    () => session.promptPreviewRevision,
    () => (session.current ? undefined : settings.settings?.piGlobal?.outputStyle),
    () => (session.current ? undefined : settings.settings?.piProject?.outputStyle),
  ],
  loadPreview,
  { immediate: true },
);

const parsed = computed(() => preview.value ?? { preamble: "", sections: [] });
// Editable sections first, dynamic ones in render order after.
const sectionLabel = (name: string) => {
  const key = `settings.promptSections.${name}`;
  return te(key) ? t(key) : name;
};

async function startEdit(section: "preamble" | "rules" | "docs") {
  if (saving.value) return;
  error.value = "";
  editing.value = section;
  const current = customization.value[section];
  if (current) editText.value = current;
  else if (section === "preamble") editText.value = parsed.value.preamble;
  else editText.value = parsed.value.sections.find((item) => item.name === section)?.content ?? "";
  editInitialText.value = editText.value;
  if (section === "preamble") editPreambleSource.value = savedPersona.value;
  await nextTick();
  const textarea = root.value?.querySelector<HTMLTextAreaElement>("[data-prompt-editor-text]");
  textarea?.focus({ preventScroll: true });
  textarea?.scrollIntoView?.({ block: "nearest" });
}
async function choosePersona(event: Event) {
  const select = event.target as HTMLSelectElement;
  if (saving.value || (editing.value && editing.value !== "preamble")) return;
  if (select.value === "") {
    await resetSection("preamble");
    return;
  }
  const persona = personas.value.find((item) => `persona:${item.name}` === select.value);
  if (!persona) return;
  await startEdit("preamble");
  editText.value = persona.text;
  editInitialText.value = persona.text;
  editPreambleSource.value = `persona:${persona.name}`;
}
async function saveEdit() {
  if (!editing.value || saving.value) return;
  const next: PromptCustomization = { ...customization.value };
  if (editText.value.trim() && !(editing.value === "preamble" && selectedPersona.value === ""))
    next[editing.value] = editText.value;
  else delete next[editing.value];
  if (editing.value === "preamble") {
    const persona = personas.value.find(
      (item) => `persona:${item.name}` === selectedPersona.value && item.text === editText.value,
    );
    if (next.preamble) next.preamblePersona = persona?.name ?? null;
    else delete next.preamblePersona;
  }
  saving.value = true;
  error.value = "";
  try {
    await settings.update("app", { promptCustomization: next });
    editing.value = null;
    await loadPreview();
  } catch (saveError) {
    error.value = saveError instanceof Error ? saveError.message : String(saveError);
  } finally {
    saving.value = false;
  }
}
async function resetSection(section: "preamble" | "rules" | "docs") {
  if (saving.value) return;
  const next: PromptCustomization = { ...customization.value };
  delete next[section];
  if (section === "preamble") delete next.preamblePersona;
  saving.value = true;
  error.value = "";
  try {
    await settings.update("app", { promptCustomization: next });
    if (editing.value === section) editing.value = null;
    await loadPreview();
  } catch (saveError) {
    error.value = saveError instanceof Error ? saveError.message : String(saveError);
  } finally {
    saving.value = false;
  }
}
/** Display the effective render, including persona precedence. */
const contentOf = (name: "preamble" | "rules" | "docs") =>
  (preview.value
    ? name === "preamble"
      ? parsed.value.preamble
      : parsed.value.sections.find((s) => s.name === name)?.content
    : customization.value[name]) ?? "";
</script>

<template>
  <div ref="root" class="prompt-section" data-prompt-section>
    <header class="settings-section-head">
      <div>
        <h2>{{ t("settings.promptTitle") }}</h2>
        <p>{{ t("settings.promptHint") }}</p>
      </div>
      <ActionHint :label="t('settings.promptRefresh')"
        ><Button variant="outline" size="icon" :disabled="loading || saving" @click="loadPreview">
          <Spinner data-icon="inline-start" v-if="loading" /><RefreshCw
            data-icon="inline-start"
            v-else
            aria-hidden="true"
          /> </Button
      ></ActionHint>
    </header>
    <Alert v-if="error && !editing" variant="destructive">{{ error }}</Alert>
    <p v-if="!error && !session.current" class="prompt-note" data-prompt-no-session>
      {{ t("settings.promptPreviewFresh") }}
    </p>
    <p
      v-if="session.current?.runtime.isStreaming || session.current?.runtime.isCompacting"
      class="prompt-note"
      data-prompt-waiting
    >
      {{ t("settings.promptPreviewWaiting") }}
    </p>

    <template v-if="preview || Object.keys(customization).length">
      <article v-for="name in EDITABLE" :key="name" class="prompt-block" :data-prompt-block="name">
        <header>
          <strong>{{ sectionLabel(name) }}</strong>
          <Badge variant="secondary" v-if="customization[name]">{{ t("settings.promptCustomized") }}</Badge>
          <Badge variant="outline" v-else>{{ t("settings.promptDynamic") }}</Badge>
          <span class="prompt-block-actions">
            <ActionHint v-if="!editing" :label="t('settings.promptCustomize')"
              ><Button variant="ghost" size="icon" :disabled="saving" @click="startEdit(name)"
                ><Pencil data-icon="inline-start" /></Button
            ></ActionHint>
            <ActionHint v-if="customization[name]" :label="t('settings.promptReset')"
              ><Button variant="ghost" size="icon" :disabled="saving" @click="resetSection(name)"
                ><RotateCcw data-icon="inline-start" /></Button
            ></ActionHint>
          </span>
        </header>
        <Label v-if="name === 'preamble'" class="prompt-persona-picker grid gap-1.5 text-xs">
          <span>{{ t("settings.promptChoosePersona") }}</span>
          <NativeSelect
            class="w-full"
            data-prompt-persona
            :model-value="selectedPersona"
            :disabled="saving || !!(editing && editing !== 'preamble')"
            @change="choosePersona"
          >
            <NativeSelectOption value="">{{ t("settings.promptDefaultPersona") }}</NativeSelectOption>
            <NativeSelectOption v-if="selectedPersona === 'custom'" value="custom" disabled>
              {{ t("settings.promptCustomPersona") }}
            </NativeSelectOption>
            <NativeSelectOption v-for="persona in personas" :key="persona.name" :value="`persona:${persona.name}`">
              {{ persona.name }}
            </NativeSelectOption>
          </NativeSelect>
          <small>{{ t("settings.promptChoosePersonaHint") }}</small>
        </Label>
        <form
          v-if="editing === name"
          class="prompt-editor"
          data-prompt-editor
          :aria-busy="saving"
          @submit.prevent="saveEdit"
        >
          <Field :data-disabled="saving"
            ><FieldLabel for="system-prompt">{{
              t("settings.promptEditing", { section: sectionLabel(name) })
            }}</FieldLabel
            ><Textarea id="system-prompt" v-model="editText" data-prompt-editor-text rows="10" :disabled="saving" />
          </Field>
          <Alert v-if="error" variant="destructive">{{ error }}</Alert>
          <footer>
            <Button variant="outline" size="sm" type="button" :disabled="saving" @click="editing = null">{{
              t("common.cancel")
            }}</Button>
            <Button size="sm" type="submit" data-prompt-editor-save :disabled="saving">{{
              t(saving ? "settings.saving" : "common.save")
            }}</Button>
          </footer>
        </form>
        <pre v-else-if="contentOf(name)">{{ contentOf(name) }}</pre>
        <pre v-else class="is-empty">{{ t("settings.promptNotSet") }}</pre>
      </article>

      <!-- Read-only dynamic sections -->
      <article
        v-for="section in parsed.sections.filter((s) => !EDITABLE.includes(s.name as (typeof EDITABLE)[number]))"
        :key="section.name"
        class="prompt-block is-readonly"
        :data-prompt-block="section.name"
      >
        <header>
          <strong>{{ sectionLabel(section.name) }}</strong>
          <Badge variant="outline">{{ t("settings.promptDynamic") }}</Badge>
        </header>
        <pre>{{ section.content }}</pre>
        <small v-if="DYNAMIC_HINT[section.name]">{{ t(`settings.${DYNAMIC_HINT[section.name]}`) }}</small>
      </article>
    </template>
    <Empty v-if="!preview && loading" role="status">
      <EmptyHeader>
        <EmptyMedia variant="icon"><Spinner class="size-[18px]" aria-hidden="true" /></EmptyMedia>
        <EmptyTitle>{{ t("settings.promptLoading") }}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  </div>
</template>
