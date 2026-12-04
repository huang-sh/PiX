<script setup lang="ts">
import { computed, ref, toRaw } from "vue";
import { Pencil, Plus, Trash2, VenetianMask } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import type { PersonaDefinition } from "../../../shared/types";
import Button from "../../components/ui/Button.vue";
import ConfirmButton from "../../components/ui/ConfirmButton.vue";
import Dialog from "../../components/ui/Dialog.vue";
import EmptyState from "../../components/ui/EmptyState.vue";
import { useSettingsStore } from "../../stores/settings";

const { t } = useI18n();
const settings = useSettingsStore();
const personas = computed(() => settings.settings?.app.personas ?? []);
// The form doubles as create (original null) and edit (original name).
const form = ref<{ original: string | null; name: string; text: string } | null>(null);
const error = ref("");
const saving = ref(false);

function openCreate() {
  if (saving.value) return;
  error.value = "";
  form.value = { original: null, name: "", text: "" };
}
function openEdit(persona: PersonaDefinition) {
  if (saving.value) return;
  error.value = "";
  form.value = { original: persona.name, name: persona.name, text: persona.text };
}
function closeForm() {
  form.value = null;
  error.value = "";
}
async function save() {
  const draft = form.value;
  if (!draft || saving.value) return;
  const name = draft.name.trim();
  if (!name) {
    error.value = t("settings.personaNameRequired");
    return;
  }
  if (!draft.text.trim()) {
    error.value = t("settings.personaTextRequired");
    return;
  }
  const others = personas.value.map(toRaw).filter((persona) => persona.name !== draft.original);
  if (others.some((persona) => persona.name === name)) {
    error.value = t("settings.personaNameTaken");
    return;
  }
  saving.value = true;
  error.value = "";
  try {
    await settings.update("app", {
      personas: [...others, { name, text: draft.text }].sort((a, b) => a.name.localeCompare(b.name)),
    });
    closeForm();
  } catch (saveError) {
    error.value = saveError instanceof Error ? saveError.message : String(saveError);
  } finally {
    saving.value = false;
  }
}
async function remove(persona: PersonaDefinition) {
  if (saving.value) return;
  saving.value = true;
  error.value = "";
  try {
    await settings.update("app", { personas: personas.value.map(toRaw).filter((item) => item.name !== persona.name) });
    if (form.value?.original === persona.name) closeForm();
  } catch (saveError) {
    error.value = saveError instanceof Error ? saveError.message : String(saveError);
  } finally {
    saving.value = false;
  }
}
const clip = (text: string) => {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > 90 ? `${single.slice(0, 89)}…` : single;
};
</script>

<template>
  <div class="persona-section" data-personas-panel>
    <header class="settings-section-head">
      <div>
        <h2>{{ t("settings.personasTitle") }}</h2>
        <p>{{ t("settings.personasHint") }}</p>
      </div>
      <Button size="sm" data-persona-new :disabled="saving" @click="openCreate"
        ><Plus :size="14" />{{ t("settings.personaNew") }}</Button
      >
    </header>
    <div v-if="error && !form" class="ui-callout is-danger" role="alert">{{ error }}</div>
    <Dialog
      v-if="form"
      as="form"
      size="md"
      data-persona-form
      :aria-busy="saving"
      :title="t(form.original ? 'settings.personaEdit' : 'settings.personaNew')"
      :busy="saving"
      @submit.prevent="save"
      @cancel="closeForm"
    >
      <label class="ui-field">
        <span>{{ t("settings.personaName") }}</span>
        <input
          v-model="form.name"
          data-persona-name
          :placeholder="t('settings.personaNamePlaceholder')"
          maxlength="60"
          :disabled="saving"
        />
      </label>
      <label class="ui-field">
        <span>{{ t("settings.personaText") }}</span>
        <textarea
          v-model="form.text"
          data-persona-text
          rows="8"
          :placeholder="t('settings.personaTextPlaceholder')"
          :disabled="saving"
        />
      </label>
      <div v-if="error" class="ui-callout is-danger" role="alert">{{ error }}</div>
      <template #footer>
        <Button variant="outline" type="button" :disabled="saving" @click="closeForm">{{ t("common.cancel") }}</Button>
        <Button type="submit" data-persona-save :disabled="saving">{{
          t(saving ? "settings.saving" : "common.save")
        }}</Button>
      </template>
    </Dialog>
    <div v-if="personas.length" class="persona-list" role="list">
      <article
        v-for="persona in personas"
        :key="persona.name"
        class="ui-row"
        role="listitem"
        :data-persona="persona.name"
      >
        <span class="ui-row-glyph" aria-hidden="true"><VenetianMask :size="15" /></span>
        <div class="ui-row-body">
          <span class="ui-row-name">{{ persona.name }}</span>
          <p class="ui-row-text">{{ clip(persona.text) }}</p>
        </div>
        <div class="ui-row-actions">
          <Button
            class="ui-row-action"
            variant="ghost"
            size="icon"
            :title="t('settings.personaEdit')"
            :aria-label="t('settings.personaEdit')"
            :disabled="saving"
            @click="openEdit(persona)"
            ><Pencil :size="15"
          /></Button>
          <ConfirmButton
            class="ui-row-action"
            variant="ghost"
            size="icon"
            :label="t('settings.deletePersona')"
            :confirm-label="t('settings.confirmDelete')"
            :data-persona-delete="persona.name"
            :disabled="saving"
            @confirm="remove(persona)"
            ><Trash2 :size="15"
          /></ConfirmButton>
        </div>
      </article>
    </div>
    <EmptyState
      v-else
      :icon="VenetianMask"
      :title="t('settings.personaEmpty')"
      :description="t('settings.personaEmptyHint')"
    />
  </div>
</template>

<style scoped>
.persona-section {
  display: grid;
  gap: 14px;
  padding: 16px 18px 18px;
}
.persona-list {
  display: grid;
  gap: 6px;
}
</style>
