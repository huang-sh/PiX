<script setup lang="ts">
import ActionHint from "@/components/ActionHint.vue";
import { Item, ItemGroup, ItemContent, ItemMedia, ItemDescription, ItemTitle, ItemActions } from "@/components/ui/item";
import { Alert } from "@/components/ui/alert";
import { computed, ref, toRaw, useId } from "vue";
import { Pencil, Plus, Trash2, VenetianMask } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import type { PersonaDefinition } from "../../../shared/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { useSettingsStore } from "../../stores/settings";

const { t } = useI18n();
const settings = useSettingsStore();
const personas = computed(() => settings.settings?.app.personas ?? []);
// The form doubles as create (original null) and edit (original name).
const form = ref<{ original: string | null; name: string; text: string } | null>(null);
const error = ref("");
const saving = ref(false);
const fieldId = useId();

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
        ><Plus data-icon="inline-start" />{{ t("settings.personaNew") }}</Button
      >
    </header>
    <Alert v-if="error && !form" variant="destructive">{{ error }}</Alert>
    <Dialog v-if="form" :open="true" @update:open="!$event && closeForm()">
      <DialogContent
        :aria-describedby="undefined"
        @interact-outside.prevent
        as="form"
        size="md"
        data-persona-form
        :aria-busy="saving"
        :close-disabled="saving"
        @escape-key-down="saving && $event.preventDefault()"
        @submit.prevent="save"
      >
        <DialogHeader>
          <DialogTitle>{{ t(form.original ? "settings.personaEdit" : "settings.personaNew") }}</DialogTitle>
        </DialogHeader>
        <FieldGroup class="dialog-body">
          <Field :data-disabled="saving">
            <FieldLabel :for="`${fieldId}-name`">{{ t("settings.personaName") }}</FieldLabel>
            <Input
              :id="`${fieldId}-name`"
              :aria-describedby="error ? `${fieldId}-error` : undefined"
              v-model="form.name"
              data-persona-name
              :placeholder="t('settings.personaNamePlaceholder')"
              maxlength="60"
              :disabled="saving"
            />
          </Field>
          <Field :data-disabled="saving">
            <FieldLabel :for="`${fieldId}-text`">{{ t("settings.personaText") }}</FieldLabel>
            <Textarea
              :id="`${fieldId}-text`"
              class="field-sizing-fixed resize-y"
              :aria-describedby="error ? `${fieldId}-error` : undefined"
              v-model="form.text"
              data-persona-text
              rows="8"
              :placeholder="t('settings.personaTextPlaceholder')"
              :disabled="saving"
            />
          </Field>
          <Alert variant="destructive" v-if="error" :id="`${fieldId}-error`">{{ error }}</Alert>
        </FieldGroup>
        <DialogFooter>
          <Button variant="outline" type="button" :disabled="saving" @click="closeForm">{{
            t("common.cancel")
          }}</Button>
          <Button type="submit" data-persona-save :disabled="saving">{{
            t(saving ? "settings.saving" : "common.save")
          }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <ItemGroup v-if="personas.length" class="persona-list gap-1.5">
      <Item
        as="article"
        variant="muted"
        v-for="persona in personas"
        :key="persona.name"
        class="flex-nowrap"
        role="listitem"
        :data-persona="persona.name"
      >
        <ItemMedia variant="icon" aria-hidden="true"><VenetianMask :size="15" /></ItemMedia>
        <ItemContent class="min-w-0">
          <ItemTitle class="max-w-full">{{ persona.name }}</ItemTitle>
          <ItemDescription class="line-clamp-1">{{ clip(persona.text) }}</ItemDescription></ItemContent
        ><ItemActions>
          <ActionHint :label="t('settings.personaEdit')"
            ><Button variant="ghost" size="icon" :disabled="saving" @click="openEdit(persona)"
              ><Pencil data-icon="inline-start" /></Button
          ></ActionHint>
          <AlertDialog>
            <ActionHint :label="t('settings.deletePersona')"
              ><AlertDialogTrigger as-child>
                <Button variant="ghost" size="icon" :data-persona-delete="persona.name" :disabled="saving"
                  ><Trash2 data-icon="inline-start"
                /></Button> </AlertDialogTrigger
            ></ActionHint>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{{ t("settings.deletePersona") }}</AlertDialogTitle>
                <AlertDialogDescription>{{
                  t("settings.confirmDeleteNamed", { name: persona.name })
                }}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{{ t("common.cancel") }}</AlertDialogCancel>
                <AlertDialogAction variant="destructive" :disabled="saving" @click="remove(persona)">{{
                  t("settings.deletePersona")
                }}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </ItemActions></Item
      ></ItemGroup
    >
    <Empty v-else>
      <EmptyHeader>
        <EmptyMedia variant="icon"><VenetianMask :size="18" aria-hidden="true" /></EmptyMedia>
        <EmptyTitle>{{ t("settings.personaEmpty") }}</EmptyTitle>
        <EmptyDescription>{{ t("settings.personaEmptyHint") }}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  </div>
</template>

<style scoped>
.persona-section {
  display: grid;
  gap: 14px;
  padding: 16px 18px 18px;
}
</style>
