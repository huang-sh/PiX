<script setup lang="ts">
import { Field, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogAction,
  AlertDialogCancel,
} from "@/components/ui/alert-dialog";
import { Label } from "@/components/ui/label";
import ActionHint from "@/components/ActionHint.vue";
import SettingField from "./SettingField.vue";
import Disclosure from "@/components/Disclosure.vue";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { FolderOpen, Pencil, RefreshCw, RotateCcw, Trash2 } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { pixiePromptDefaults } from "../../../shared/pixie-prompt";
import type { PixiePromptCustomization } from "../../../shared/types";
import { desktop } from "../../api";
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { usePixieStore } from "../../stores/pixie";
import { useNoticeStore } from "../../stores/notice";
import { useSettingsStore } from "../../stores/settings";
import { useSessionStore } from "../../stores/session";
import type { Row } from "./use-settings-draft";
import SettingRow from "./SettingRow.vue";
import { Textarea } from "@/components/ui/textarea";

const { t } = useI18n();
defineProps<{ highlightedPath?: string }>();
const pixie = usePixieStore();
const session = useSessionStore();
const notice = useNoticeStore();
const settings = useSettingsStore();
const confirmClear = ref(false);
const clearing = ref(false);
// The prompt is fully customizable: the identity line, optional <rules>/<docs>
// sections, or the entire text verbatim in full-replacement mode. Empty fields
// fall back to the built-in prompt; matching the built-in identity keeps
// default mode.
const draft = ref<PixiePromptCustomization>({});
const promptSaving = ref(false);
type PromptSection = keyof PixiePromptCustomization;
const labels = {
  identity: "pixiePromptIdentity",
  rules: "pixiePromptRules",
  docs: "pixiePromptDocs",
  full: "pixiePromptFull",
};
const editing = ref<PromptSection | null>(null);
const root = ref<HTMLElement>();
let editBackup: PixiePromptCustomization = {};
const skillsEnabled = computed(() => settings.settings?.app.pixie?.skills?.enabled !== false);
const defaults = computed(() => ({ ...pixiePromptDefaults(skillsEnabled.value), full: "" }));
const seededDefault = ref<PromptSection | null>(null);
const sections = computed<PromptSection[]>(() => (fullMode.value ? ["full"] : ["identity", "rules", "docs"]));
const contentOf = (name: PromptSection) => draft.value[name]?.trim() || defaults.value[name];
async function startEdit(name: PromptSection, backup = { ...draft.value }) {
  editBackup = backup;
  seededDefault.value = !draft.value[name]?.trim() && name !== "full" ? name : null;
  editing.value = name;
  draft.value[name] = contentOf(name);
  await nextTick();
  root.value?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
}
function cancelEdit() {
  draft.value = { ...editBackup };
  seededDefault.value = null;
  editing.value = null;
}
function markPromptEdited(name: PromptSection) {
  if (seededDefault.value === name) seededDefault.value = null;
}
// The saved prompt as last adopted. Settings refreshes replace the whole
// bundle on every unrelated write (toggling a row, another window), so the
// draft resets only when the saved prompt itself changed — unsaved edits
// survive anything else. A local save adopts the normalized result.
let adopted: PixiePromptCustomization | undefined;
watch(
  () => settings.settings?.app.pixie?.prompt,
  (saved) => {
    if (
      saved?.identity === adopted?.identity &&
      saved?.rules === adopted?.rules &&
      saved?.docs === adopted?.docs &&
      saved?.full === adopted?.full
    )
      return;
    adopted = saved;
    draft.value = { ...saved };
    seededDefault.value = null;
    editing.value = null;
  },
  { immediate: true },
);
// Switching modes starts an edit; cancelling restores the previous mode and
// sections. Saving a full replacement removes the section overrides.
const fullMode = computed({
  get: () => draft.value.full !== undefined,
  set: (on: boolean) => {
    const backup = { ...draft.value };
    if (on) draft.value.full = "";
    else delete draft.value.full;
    void startEdit(on ? "full" : "identity", backup);
  },
});
const personas = computed(() => settings.settings?.app.personas ?? []);
const outputStyles = ref<Array<{ name: string; description: string }>>([]);
const outputStylesLoading = ref(false);
const outputStylesError = ref("");
const savedOutputStyle = computed(() => settings.settings?.app.pixie?.skills?.outputStyle?.trim() ?? "");
const outputStyleOptions = computed(() => [
  "",
  ...new Set([
    ...(savedOutputStyle.value ? [savedOutputStyle.value] : []),
    ...outputStyles.value.map((style) => style.name),
  ]),
]);

async function loadOutputStyles() {
  outputStylesLoading.value = true;
  outputStylesError.value = "";
  try {
    const result = await desktop.invoke("pixie.outputStyles");
    outputStyles.value = Array.isArray(result?.styles) ? result.styles : [];
  } catch (error) {
    outputStylesError.value = error instanceof Error ? error.message : String(error);
  } finally {
    outputStylesLoading.value = false;
  }
}
onMounted(loadOutputStyles);
watch(skillsEnabled, () => {
  const name = seededDefault.value;
  if (name === "identity" || name === "rules") draft.value[name] = defaults.value[name];
});

function seedIdentity(event: Event) {
  const select = event.target as HTMLSelectElement;
  const persona = personas.value.find((item) => item.name === select.value);
  if (persona) {
    if (editing.value !== "identity") void startEdit("identity");
    seededDefault.value = null;
    draft.value.identity = persona.text;
  }
  select.value = "";
}

// The model picker spells entries "provider/modelId" — the same string the
// runtime splits back into its set_model command.
const rows = computed<Row[]>(() => [
  {
    path: "pixie.sprite",
    label: "settings.rows.pixieSprite",
    scope: "app",
    type: "check",
    fallback: true,
    description: "settings.rows.pixieSpriteDesc",
  },
  {
    path: "pixie.restoreLastConversation",
    label: "settings.rows.pixieRestore",
    scope: "app",
    type: "check",
    fallback: true,
    description: "settings.rows.pixieRestoreDesc",
  },
  {
    path: "pixie.defaultModel",
    label: "settings.rows.pixieDefaultModel",
    scope: "app",
    type: "select",
    options: ["default", ...session.models.map((model) => `${model.provider}/${model.id}`)],
    fallback: "default",
    description: "settings.rows.pixieDefaultModelDesc",
  },
  {
    path: "pixie.skills.enabled",
    label: "settings.rows.pixieSkills",
    scope: "app",
    type: "check",
    fallback: true,
    description: "settings.rows.pixieSkillsDesc",
  },
  {
    path: "pixie.skills.outputStyle",
    label: "settings.rows.pixieOutputStyle",
    scope: "app",
    type: "select",
    options: outputStyleOptions.value,
    fallback: "",
    description: skillsEnabled.value
      ? "settings.rows.pixieOutputStyleDesc"
      : "settings.rows.pixieOutputStyleDisabledDesc",
  },
]);
const modelRow = computed(() => rows.value.find((row) => row.path === "pixie.defaultModel"));
const outputStyleRow = computed(() => rows.value.find((row) => row.path === "pixie.skills.outputStyle"));
// The raw "default" entry reads as a model id until the catalog loads; keep
// the picker disabled for that window instead of showing a broken list.
const modelOptionsReady = computed(() => (modelRow.value?.options?.length ?? 0) > 1);

function revealWorkspace() {
  void desktop.invoke("pixie.reveal", {}).catch(() => {});
}

// Save the complete configuration for new sessions. Explicit nulls clear
// settings from the previous editing mode.
async function savePrompt() {
  if (promptSaving.value) return;
  promptSaving.value = true;
  try {
    const identity = draft.value.identity?.trim();
    const full = draft.value.full?.trim();
    const prompt: Record<string, string | null> = full
      ? { full, identity: null, rules: null, docs: null }
      : {
          identity: identity && identity !== defaults.value.identity.trim() ? identity : null,
          rules:
            draft.value.rules?.trim() && draft.value.rules.trim() !== defaults.value.rules.trim()
              ? draft.value.rules.trim()
              : null,
          docs:
            draft.value.docs?.trim() && draft.value.docs.trim() !== defaults.value.docs.trim()
              ? draft.value.docs.trim()
              : null,
          full: null,
        };
    await settings.update("app", { pixie: { prompt } });
    draft.value = { ...settings.settings?.app.pixie?.prompt };
    seededDefault.value = null;
    editing.value = null;
    notice.showNotice(t("settings.pixiePromptSaved"));
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  } finally {
    promptSaving.value = false;
  }
}

function resetPrompt(name?: PromptSection) {
  if (promptSaving.value) return;
  seededDefault.value = null;
  if (name) delete draft.value[name];
  else draft.value = {};
  void savePrompt();
}

// Preview the prompt body a new session would use. Debounce typing and
// ignore stale replies.
const preview = ref("");
const previewBusy = ref(false);
const previewError = ref("");
let previewRequest = 0;
let previewTimer: ReturnType<typeof setTimeout> | undefined;

async function loadPreview() {
  const request = ++previewRequest;
  previewBusy.value = true;
  previewError.value = "";
  try {
    const result = await desktop.invoke("pixie.previewPrompt", {
      identity: draft.value.identity?.trim() || undefined,
      rules: draft.value.rules?.trim() || undefined,
      docs: draft.value.docs?.trim() || undefined,
      full: draft.value.full?.trim() || undefined,
    });
    if (request !== previewRequest) return;
    preview.value = result?.text ?? "";
    if (!preview.value) previewError.value = t("settings.promptEmpty");
  } catch (error) {
    if (request !== previewRequest) return;
    previewError.value = t("settings.promptLoadFailed", {
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (request === previewRequest) previewBusy.value = false;
  }
}
watch(
  draft,
  () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(loadPreview, 300);
  },
  { deep: true, immediate: true },
);
onBeforeUnmount(() => clearTimeout(previewTimer));

async function clearHistory(confirmed: boolean) {
  if (clearing.value) return;
  clearing.value = true;
  try {
    const result = await desktop.invoke("pixie.clearHistory", { confirmed });
    if (result && "projection" in result) pixie.applySnapshot(result);
    else if (result?.cancelled) return;
    notice.showNotice(t("settings.pixieCleared"));
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  } finally {
    clearing.value = false;
  }
}
</script>

<template>
  <section class="pixie-settings" data-pixie-settings>
    <Card class="pixie-basics"
      ><CardContent class="px-0">
        <SettingRow
          v-for="row in rows"
          :key="row.path"
          :row="row"
          :disabled="
            (row === modelRow && !modelOptionsReady) ||
            (row === outputStyleRow && (!skillsEnabled || outputStylesLoading))
          "
        />
        <p v-if="outputStylesError" class="prompt-note" role="status">{{ outputStylesError }}</p>
      </CardContent></Card
    >
    <Card
      ><CardContent class="px-0">
        <div
          ref="root"
          class="prompt-section"
          :class="{ 'is-highlighted': highlightedPath === 'pixie.prompt' }"
          data-setting-path="pixie.prompt"
          data-pixie-prompt-section
        >
          <header class="settings-section-head">
            <div>
              <h2>{{ t("settings.rows.pixieSystemPrompt") }}</h2>
              <p>{{ t("settings.rows.pixieSystemPromptDesc") }}</p>
            </div>
            <ActionHint :label="t('settings.promptRefresh')"
              ><Button variant="outline" size="icon" :disabled="previewBusy || promptSaving" @click="loadPreview">
                <Spinner data-icon="inline-start" v-if="previewBusy" /><RefreshCw
                  data-icon="inline-start"
                  v-else
                  aria-hidden="true"
                /> </Button
            ></ActionHint>
          </header>
          <Label class="cursor-pointer justify-between gap-4 rounded-md border bg-muted/50 px-3 py-2.5">
            <span>{{ t("settings.pixiePromptFullMode") }}</span>
            <Switch data-pixie-prompt-full-mode v-model="fullMode" :disabled="promptSaving || !!editing" />
          </Label>
          <p v-if="fullMode" class="prompt-note">{{ t("settings.pixiePromptFullWarning") }}</p>
          <article v-for="name in sections" :key="name" class="prompt-block" :data-pixie-prompt-block="name">
            <header>
              <strong>{{ t(`settings.${labels[name]}`) }}</strong>
              <Badge :variant="!!settings.settings?.app.pixie?.prompt?.[name] ? 'secondary' : 'outline'">
                {{
                  t(
                    settings.settings?.app.pixie?.prompt?.[name]
                      ? "settings.promptCustomized"
                      : "settings.pixiePromptBuiltin",
                  )
                }}
              </Badge>
              <span class="prompt-block-actions">
                <ActionHint v-if="!editing" :label="t('settings.promptCustomize')"
                  ><Button
                    variant="ghost"
                    size="icon"
                    :disabled="promptSaving"
                    :data-pixie-edit="name"
                    @click="startEdit(name)"
                    ><Pencil data-icon="inline-start" /></Button
                ></ActionHint>
                <ActionHint v-if="settings.settings?.app.pixie?.prompt?.[name]" :label="t('settings.promptReset')"
                  ><Button
                    variant="ghost"
                    size="icon"
                    :disabled="promptSaving || !!editing"
                    :data-pixie-reset="name"
                    @click="resetPrompt(name)"
                    ><RotateCcw data-icon="inline-start" /></Button
                ></ActionHint>
              </span>
            </header>
            <Label v-if="name === 'identity' && personas.length" class="prompt-persona-picker grid gap-1.5 text-xs">
              <span>{{ t("settings.promptChoosePersona") }}</span>
              <NativeSelect
                class="w-full"
                model-value=""
                data-pixie-prompt-persona
                :disabled="promptSaving || !!(editing && editing !== 'identity')"
                @change="seedIdentity"
              >
                <NativeSelectOption value="">{{ t("settings.pixiePromptSeedPersona") }}</NativeSelectOption>
                <NativeSelectOption v-for="persona in personas" :key="persona.name" :value="persona.name">{{
                  persona.name
                }}</NativeSelectOption>
              </NativeSelect>
            </Label>
            <form v-if="editing === name" class="prompt-editor" :aria-busy="promptSaving" @submit.prevent="savePrompt">
              <Field :data-disabled="promptSaving"
                ><FieldLabel for="pixie-prompt">{{
                  t("settings.promptEditing", { section: t(`settings.${labels[name]}`) })
                }}</FieldLabel
                ><Textarea
                  id="pixie-prompt"
                  v-model="draft[name]"
                  rows="10"
                  :disabled="promptSaving"
                  :data-pixie-prompt-identity="name === 'identity' ? '' : undefined"
                  :data-pixie-prompt-rules="name === 'rules' ? '' : undefined"
                  :data-pixie-prompt-docs="name === 'docs' ? '' : undefined"
                  :data-pixie-prompt-full="name === 'full' ? '' : undefined"
                  @input="markPromptEdited(name)"
                />
              </Field>
              <footer>
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  :disabled="promptSaving"
                  data-action="pixie-prompt-cancel"
                  @click="cancelEdit"
                  >{{ t("common.cancel") }}</Button
                >
                <Button size="sm" type="submit" :disabled="promptSaving" data-action="pixie-prompt-save">{{
                  t(promptSaving ? "settings.saving" : "common.save")
                }}</Button>
              </footer>
            </form>
            <pre v-else :class="{ 'is-empty': !contentOf(name) }">{{
              contentOf(name) || t("settings.promptNotSet")
            }}</pre>
          </article>
          <Disclosure :label="t('settings.pixiePromptPreview')">
            <article class="prompt-block is-readonly" data-pixie-prompt-preview>
              <small>{{ t("settings.pixiePromptPreviewHint") }}</small>
              <Alert v-if="previewError" variant="destructive">{{ previewError }}</Alert>
              <pre v-else>{{ previewBusy && !preview ? t("settings.promptLoading") : preview }}</pre>
            </article>
          </Disclosure>
          <div class="pixie-prompt-actions">
            <Button
              variant="ghost"
              size="sm"
              :disabled="promptSaving || !!editing"
              data-action="pixie-prompt-reset"
              @click="resetPrompt()"
            >
              <RotateCcw data-icon="inline-start" /> {{ t("settings.pixiePromptReset") }}
            </Button>
          </div>
        </div>
      </CardContent></Card
    >
    <Card class="pixie-storage"
      ><CardContent class="px-0">
        <SettingField
          ><template #label>{{ t("settings.rows.pixieWorkspace") }}</template
          ><template #description>{{ t("settings.rows.pixieWorkspaceDesc") }}</template
          ><template #default="{ control }"
            ><Button v-bind="control" variant="outline" size="sm" data-action="pixie-reveal" @click="revealWorkspace">
              <FolderOpen data-icon="inline-start" /> {{ t("settings.pixieOpen") }}
            </Button>
          </template></SettingField
        >
        <SettingField
          ><template #label>{{ t("settings.rows.pixieClear") }}</template
          ><template #description>{{ t("settings.rows.pixieClearDesc") }}</template
          ><template #default="{ control }"
            ><Button
              v-bind="control"
              variant="destructive"
              size="sm"
              :disabled="clearing"
              data-action="pixie-clear"
              @click="
                settings.settings?.app.confirmDestructiveActions === false ? clearHistory(false) : (confirmClear = true)
              "
            >
              <Trash2 data-icon="inline-start" /> {{ t(clearing ? "settings.pixieClearing" : "settings.pixieClear") }}
            </Button>
          </template></SettingField
        >
      </CardContent></Card
    >
    <AlertDialog v-model:open="confirmClear">
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{{ t("settings.rows.pixieClear") }}</AlertDialogTitle>
          <AlertDialogDescription>{{ t("settings.pixieClearConfirm") }}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-action="pixie-clear-cancel">{{ t("common.cancel") }}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" data-action="pixie-clear-confirm" @click="clearHistory(true)">{{
            t("settings.pixieClear")
          }}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>
</template>

<style scoped>
.pixie-settings {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--settings-section-gap);
}
.pixie-settings :deep(.setting-row:last-child) {
  border-bottom: 0;
}
.pixie-storage button {
  justify-self: end;
}
.pixie-prompt-actions {
  display: flex;
  justify-content: flex-end;
}
</style>
