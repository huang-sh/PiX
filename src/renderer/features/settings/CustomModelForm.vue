<script setup lang="ts">
import { FieldSet, FieldLegend } from "@/components/ui/field";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { Label } from "@/components/ui/label";
import SettingField from "./SettingField.vue";
import { Checkbox, CheckboxGroup } from "@/components/ui/checkbox";
import { Alert } from "@/components/ui/alert";

import { computed, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { CUSTOM_MODEL_APIS, type CustomModelInput, type DiscoveredModel } from "../../../shared/types";
import { useSessionStore } from "../../stores/session";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import SearchField from "../../components/SearchField.vue";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

const props = defineProps<{ model?: CustomModelInput }>();
const emit = defineEmits<{ saved: [provider: string, modelId: string]; cancel: [] }>();
const { t } = useI18n();
const session = useSessionStore();
const busy = ref(false);
const error = ref("");
const keyless = ref(false);
const fetching = ref(false);
const working = computed(() => busy.value || fetching.value);
const discovered = ref<DiscoveredModel[] | null>(null);
const selectedIds = ref<string[]>([]);
const query = ref("");
const draft = reactive<CustomModelInput>({
  provider: "",
  modelId: "",
  name: "",
  baseUrl: "",
  api: "openai-completions",
  apiKey: "",
  contextWindow: 128000,
  maxTokens: 16384,
  reasoning: false,
  imageInput: false,
  ...props.model,
});
const fields = [
  { key: "provider", label: "customProviderId", placeholder: "my-provider", type: "text", required: true },
  { key: "baseUrl", label: "customBaseUrl", placeholder: "http://localhost:11434/v1", type: "url", required: true },
  { key: "modelId", label: "customModelId", placeholder: "qwen2.5-coder:7b", type: "text", required: true },
  { key: "name", label: "customModelName", placeholder: "", type: "text", required: false },
] as const;

const filteredModels = computed(
  () =>
    discovered.value?.filter((model) =>
      `${model.id} ${model.name ?? ""}`.toLowerCase().includes(query.value.trim().toLowerCase()),
    ) ?? [],
);
const modelsToAdd = computed(() => {
  const models = new Map<string, { modelId: string; name?: string }>();
  for (const model of discovered.value ?? [])
    if (selectedIds.value.includes(model.id) && !model.exists)
      models.set(model.id, { modelId: model.id, name: model.name });
  for (const id of draft.modelId
    .split(/[\n,]+/)
    .map((id) => id.trim())
    .filter(Boolean))
    if (!models.has(id)) models.set(id, { modelId: id });
  const result = [...models.values()];
  if (result.length === 1 && draft.name?.trim()) result[0]!.name = draft.name.trim();
  return result;
});

watch(
  () => [draft.provider, draft.baseUrl, draft.api, draft.apiKey, keyless.value],
  () => {
    discovered.value = null;
    selectedIds.value = [];
    query.value = "";
    error.value = "";
  },
);

async function fetchModels() {
  if (working.value) return;
  fetching.value = true;
  error.value = "";
  try {
    discovered.value = await session.control<DiscoveredModel[]>({
      action: "discoverModels",
      provider: draft.provider,
      baseUrl: draft.baseUrl,
      api: draft.api,
      apiKey: keyless.value ? "pix-local" : draft.apiKey,
    });
    selectedIds.value = [];
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    fetching.value = false;
  }
}

function selectAll() {
  selectedIds.value = [
    ...new Set([
      ...selectedIds.value,
      ...filteredModels.value.filter((model) => !model.exists).map((model) => model.id),
    ]),
  ];
}

async function save() {
  if (working.value) return;
  if (!props.model && !modelsToAdd.value.length) {
    error.value = t("settings.customChooseModels");
    return;
  }
  busy.value = true;
  error.value = "";
  try {
    const common = { ...draft, apiKey: keyless.value ? "pix-local" : draft.apiKey };
    if (props.model) await session.control({ ...common, action: "updateCustomModel" });
    else if (modelsToAdd.value.length === 1)
      await session.control({ ...common, ...modelsToAdd.value[0]!, action: "addCustomModel" });
    else {
      const { modelId, name, ...provider } = common;
      await session.control({
        ...provider,
        action: "addCustomModels",
        models: modelsToAdd.value.map((model) => ({ ...model })),
      });
    }
    const firstId = props.model ? draft.modelId.trim() : modelsToAdd.value[0]!.modelId;
    draft.apiKey = "";
    emit("saved", draft.provider.trim(), firstId);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <!-- The dialog is the form, so Enter in any field saves and the footer's button submits. -->
  <Dialog :open="true" @update:open="!$event && !working && emit('cancel')">
    <DialogContent
      :aria-describedby="undefined"
      @interact-outside.prevent
      as="form"
      size="lg"
      data-custom-model-form
      :aria-busy="working"
      :close-disabled="working"
      @escape-key-down="working && $event.preventDefault()"
      @submit.prevent="save"
    >
      <DialogHeader>
        <DialogTitle>{{ t(props.model ? "settings.editCustomModel" : "settings.addCustomModel") }}</DialogTitle>
      </DialogHeader>
      <div class="dialog-body">
        <FieldSet :disabled="working" class="model-options min-w-0 gap-0"
          ><FieldLegend class="sr-only">{{
            t(props.model ? "settings.editCustomModel" : "settings.addCustomModel")
          }}</FieldLegend>
          <template v-for="field in fields" :key="field.key">
            <SettingField v-if="field.key !== 'name' || props.model || modelsToAdd.length <= 1"
              ><template #label>{{
                t(`settings.${field.key === "modelId" && !props.model ? "customModelIds" : field.label}`)
              }}</template
              ><template v-if="field.key === 'provider' || field.key === 'modelId'" #description
                ><template v-if="field.key === 'provider'">{{ t("settings.customProviderHint") }}</template
                ><template v-if="field.key === 'modelId'">{{
                  t(props.model ? "settings.customIdentityHint" : "settings.customModelIdsHint")
                }}</template></template
              ><template #default="{ control }"
                ><Textarea
                  v-bind="control"
                  v-if="field.key === 'modelId' && !props.model"
                  v-model="draft.modelId"
                  name="modelId"
                  rows="3"
                  :placeholder="field.placeholder" /><Input
                  v-bind="control"
                  v-else
                  v-model="draft[field.key]"
                  :readonly="!!props.model && (field.key === 'provider' || field.key === 'modelId')"
                  :name="field.key"
                  :type="field.type"
                  :required="field.required"
                  :placeholder="field.placeholder" /></template
            ></SettingField>
          </template>
          <SettingField
            ><template #label>{{ t("settings.customApi") }}</template
            ><template #default="{ control }"
              ><NativeSelect v-bind="control" class="w-full" v-model="draft.api" name="api"
                ><NativeSelectOption v-for="api in CUSTOM_MODEL_APIS" :key="api" :value="api">{{
                  api
                }}</NativeSelectOption></NativeSelect
              ></template
            ></SettingField
          >
          <SettingField
            ><template #label>{{ t("settings.customKeyless") }}</template
            ><template #description>{{ t("settings.customKeylessHint") }}</template
            ><template #default="{ control }"
              ><Switch v-bind="control" v-model="keyless" name="keyless" data-custom-keyless /></template
          ></SettingField>
          <SettingField v-if="!keyless"
            ><template #label>API Key</template><template #description>{{ t("settings.customApiKeyHint") }}</template
            ><template #default="{ control }"
              ><Input
                v-bind="control"
                v-model="draft.apiKey"
                name="apiKey"
                type="password"
                autocomplete="new-password" /></template
          ></SettingField>
          <section v-if="!props.model" class="model-discovery">
            <div class="discovery-actions">
              <Button
                type="button"
                variant="outline"
                data-discover-models
                :disabled="working || !draft.provider.trim() || !draft.baseUrl.trim()"
                @click="fetchModels"
                >{{ t(fetching ? "settings.customFetchingModels" : "settings.customFetchModels") }}</Button><span
                v-if="modelsToAdd.length"
                role="status"
                >{{ t("settings.customModelsSelected", { n: modelsToAdd.length }) }}</span
              >
            </div>
            <p class="discovery-hint">{{ t("settings.customDiscoveryHint") }}</p>
            <template v-if="discovered !== null">
              <SearchField
                v-if="discovered.length"
                v-model="query"
                data-discovered-model-search
                :placeholder="t('settings.customSearchModels')"
                :aria-label="t('settings.customSearchModels')"
                @keydown.enter.prevent
              />
              <div v-if="discovered.length" class="discovery-actions">
                <Button type="button" variant="ghost" size="sm" data-select-all-models @click="selectAll">{{
                  t("settings.customSelectAll")
                }}</Button><Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-clear-models
                  @click="selectedIds = []"
                  >{{ t("settings.customClearSelection") }}</Button
                >
              </div>
              <FieldSet class="gap-0"
                ><FieldLegend class="sr-only">{{ t("settings.customAvailableModels") }}</FieldLegend
                ><CheckboxGroup
                  v-model="selectedIds"
                  role="group"
                  orientation="vertical"
                  class="discovered-models"
                  :aria-label="t('settings.customAvailableModels')"
                >
                  <Label v-for="model in filteredModels" :key="model.id" class="discovered-model"
                    ><Checkbox :value="model.id" :disabled="model.exists" :data-discovered-model="model.id" /><span
                      ><strong>{{ model.name || model.id }}</strong
                      ><small v-if="model.name && model.name !== model.id">{{ model.id }}</small></span
                    ><small v-if="model.exists">{{ t("settings.customModelExists") }}</small></Label
                  >
                  <Empty v-if="!filteredModels.length" variant="plain" role="status"
                    ><EmptyDescription>
                      {{ t(discovered.length ? "settings.noMatchingModels" : "settings.customNoModels") }}
                    </EmptyDescription></Empty
                  >
                </CheckboxGroup></FieldSet
              >
            </template>
            <p v-if="modelsToAdd.length > 1" class="discovery-hint">{{ t("settings.customSharedOptionsHint") }}</p>
          </section>
          <SettingField
            ><template #label>{{ t("settings.customContextWindow") }}</template
            ><template #default="{ control }"
              ><Input
                v-bind="control"
                v-model.number="draft.contextWindow"
                name="contextWindow"
                type="number"
                required
                min="1"
                step="1" /></template
          ></SettingField>
          <SettingField
            ><template #label>{{ t("settings.customMaxTokens") }}</template
            ><template #default="{ control }"
              ><Input
                v-bind="control"
                v-model.number="draft.maxTokens"
                name="maxTokens"
                type="number"
                required
                min="1"
                step="1" /></template
          ></SettingField>
          <SettingField
            ><template #label>{{ t("settings.customReasoning") }}</template
            ><template #default="{ control }"
              ><Switch
                v-bind="control"
                name="reasoning"
                data-custom-reasoning
                :model-value="draft.reasoning === true"
                @update:model-value="draft.reasoning = $event" /></template
          ></SettingField>
          <SettingField
            ><template #label>{{ t("settings.customImageInput") }}</template
            ><template #default="{ control }"
              ><Switch
                v-bind="control"
                name="imageInput"
                data-custom-image-input
                :model-value="draft.imageInput === true"
                @update:model-value="draft.imageInput = $event" /></template
          ></SettingField>
        </FieldSet>
        <p class="custom-model-note">{{ t("settings.customStorageHint") }}</p>
        <Alert v-if="error" variant="destructive">{{ error }}</Alert>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" :disabled="working" @click="emit('cancel')">{{
          t("settings.customCancel")
        }}</Button>
        <Button type="submit" :disabled="working">{{
          busy
            ? t("settings.saving")
            : props.model
              ? t("common.save")
              : modelsToAdd.length > 1
                ? t("settings.customAddModels", { n: modelsToAdd.length })
                : t("settings.addCustomModel")
        }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.custom-model-note {
  padding: 14px 18px;
  color: var(--muted);
  font-size: var(--font-size-ui);
  line-height: 1.6;
}
.model-discovery {
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
}
.discovery-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.discovery-actions > span,
.discovery-hint,
.discovered-model small,
.discovered-models > p {
  color: var(--muted);
  font-size: var(--font-size-ui);
}
.discovery-hint {
  margin: 10px 0;
  line-height: 1.5;
}
.discovered-models {
  max-height: 240px;
  overflow-y: auto;
}
.discovered-model {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
  cursor: pointer;
}
.discovered-model > span {
  display: grid;
  flex: 1;
  min-width: 0;
  gap: 3px;
  overflow-wrap: anywhere;
}
.discovered-model:has([role="checkbox"]:disabled) {
  opacity: 0.6;
  cursor: default;
}
.model-discovery > .search-field {
  margin: 4px 0;
}
.setting-row [data-slot="textarea"] {
  width: 100%;
  min-width: 0;
  padding: 9px 11px;
  resize: vertical;
  font-size: var(--font-size-ui);
}
</style>
