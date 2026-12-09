<script setup lang="ts">
import { ChevronRight, FolderOpen, Pencil, RefreshCw, RotateCcw, Trash2 } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { pixiePromptDefaults } from "../../../shared/pixie-prompt";
import type { PixiePromptCustomization } from "../../../shared/types";
import { desktop } from "../../api";
import Button from "../../components/ui/Button.vue";
import SelectField from "../../components/ui/SelectField.vue";
import Switch from "../../components/ui/Switch.vue";
import { usePixieStore } from "../../stores/pixie";
import { useNoticeStore } from "../../stores/notice";
import { useSettingsStore } from "../../stores/settings";
import { useSessionStore } from "../../stores/session";
import type { Row } from "./use-settings-draft";
import SettingRow from "./SettingRow.vue";

const { t } = useI18n();
defineProps<{ highlightedPath?: string }>();
const pixie = usePixieStore();
const session = useSessionStore();
const notice = useNoticeStore();
const settings = useSettingsStore();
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
const skillsEnabled = computed(() => settings.settings?.app.pixie?.skills?.enabled === true);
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
    fallback: false,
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

async function clearHistory() {
  if (clearing.value) return;
  clearing.value = true;
  try {
    const result = await desktop.invoke("pixie.clearHistory");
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
    <div class="settings-card pixie-basics">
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
    </div>
    <section class="settings-card">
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
          <Button
            variant="outline"
            size="icon"
            :title="t('settings.promptRefresh')"
            :disabled="previewBusy || promptSaving"
            @click="loadPreview"
          >
            <RefreshCw :size="15" :class="{ spin: previewBusy }" />
          </Button>
        </header>
        <label class="pixie-prompt-mode">
          <span>{{ t("settings.pixiePromptFullMode") }}</span>
          <Switch data-pixie-prompt-full-mode v-model="fullMode" :disabled="promptSaving || !!editing" />
        </label>
        <p v-if="fullMode" class="prompt-note">{{ t("settings.pixiePromptFullWarning") }}</p>
        <article v-for="name in sections" :key="name" class="prompt-block" :data-pixie-prompt-block="name">
          <header>
            <strong>{{ t(`settings.${labels[name]}`) }}</strong>
            <span class="ui-badge" :class="{ 'is-accent': !!settings.settings?.app.pixie?.prompt?.[name] }">
              {{
                t(
                  settings.settings?.app.pixie?.prompt?.[name]
                    ? "settings.promptCustomized"
                    : "settings.pixiePromptBuiltin",
                )
              }}
            </span>
            <span class="prompt-block-actions">
              <Button
                v-if="!editing"
                variant="ghost"
                size="icon"
                :title="t('settings.promptCustomize')"
                :disabled="promptSaving"
                :data-pixie-edit="name"
                @click="startEdit(name)"
                ><Pencil :size="13"
              /></Button>
              <Button
                v-if="settings.settings?.app.pixie?.prompt?.[name]"
                variant="ghost"
                size="icon"
                :title="t('settings.promptReset')"
                :disabled="promptSaving || !!editing"
                :data-pixie-reset="name"
                @click="resetPrompt(name)"
                ><RotateCcw :size="13"
              /></Button>
            </span>
          </header>
          <label v-if="name === 'identity' && personas.length" class="prompt-persona-picker">
            <span>{{ t("settings.promptChoosePersona") }}</span>
            <SelectField
              model-value=""
              data-pixie-prompt-persona
              :disabled="promptSaving || !!(editing && editing !== 'identity')"
              @change="seedIdentity"
            >
              <option value="">{{ t("settings.pixiePromptSeedPersona") }}</option>
              <option v-for="persona in personas" :key="persona.name" :value="persona.name">{{ persona.name }}</option>
            </SelectField>
          </label>
          <form v-if="editing === name" class="prompt-editor" :aria-busy="promptSaving" @submit.prevent="savePrompt">
            <label>
              <span>{{ t("settings.promptEditing", { section: t(`settings.${labels[name]}`) }) }}</span>
              <textarea
                v-model="draft[name]"
                rows="10"
                :disabled="promptSaving"
                :data-pixie-prompt-identity="name === 'identity' ? '' : undefined"
                :data-pixie-prompt-rules="name === 'rules' ? '' : undefined"
                :data-pixie-prompt-docs="name === 'docs' ? '' : undefined"
                :data-pixie-prompt-full="name === 'full' ? '' : undefined"
                @input="markPromptEdited(name)"
              />
            </label>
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
        <details class="pixie-preview-section">
          <summary><ChevronRight :size="15" />{{ t("settings.pixiePromptPreview") }}</summary>
          <article class="prompt-block is-readonly" data-pixie-prompt-preview>
            <small>{{ t("settings.pixiePromptPreviewHint") }}</small>
            <p v-if="previewError" class="ui-callout is-danger" role="alert">{{ previewError }}</p>
            <pre v-else>{{ previewBusy && !preview ? t("settings.promptLoading") : preview }}</pre>
          </article>
        </details>
        <div class="pixie-prompt-actions">
          <Button
            variant="ghost"
            size="sm"
            :disabled="promptSaving || !!editing"
            data-action="pixie-prompt-reset"
            @click="resetPrompt()"
          >
            <RotateCcw :size="14" /> {{ t("settings.pixiePromptReset") }}
          </Button>
        </div>
      </div>
    </section>
    <div class="settings-card pixie-storage">
      <label class="setting-row">
        <span>
          <strong>{{ t("settings.rows.pixieWorkspace") }}</strong>
          <small>{{ t("settings.rows.pixieWorkspaceDesc") }}</small>
        </span>
        <Button variant="outline" size="sm" data-action="pixie-reveal" @click="revealWorkspace">
          <FolderOpen :size="14" /> {{ t("settings.pixieOpen") }}
        </Button>
      </label>
      <label class="setting-row">
        <span>
          <strong>{{ t("settings.rows.pixieClear") }}</strong>
          <small>{{ t("settings.rows.pixieClearDesc") }}</small>
        </span>
        <Button variant="danger" size="sm" :disabled="clearing" data-action="pixie-clear" @click="clearHistory">
          <Trash2 :size="14" /> {{ t(clearing ? "settings.pixieClearing" : "settings.pixieClear") }}
        </Button>
      </label>
    </div>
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
.pixie-prompt-mode {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-subtle);
  font-size: var(--font-size-small);
  cursor: pointer;
}
.pixie-preview-section summary {
  display: flex;
  align-items: center;
  gap: 7px;
  width: fit-content;
  cursor: pointer;
  font-size: 12px;
  color: var(--muted);
  list-style: none;
}
.pixie-preview-section summary::-webkit-details-marker {
  display: none;
}
.pixie-preview-section[open] summary {
  margin-bottom: 10px;
}
.pixie-preview-section[open] summary svg {
  transform: rotate(90deg);
}
.pixie-prompt-actions {
  display: flex;
  justify-content: flex-end;
}
</style>
