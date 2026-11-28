<script setup lang="ts">
import { Check, KeyRound, Sparkles, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import Button from "../../components/ui/Button.vue";
import { useModelsContext, useSettingsDraftContext, useSettingsInspector } from "./settings-context";

const { locale, t } = useI18n();
const { close, registerCloseButton } = useSettingsInspector();
const { draft } = useSettingsDraftContext();
const {
  editingProvider,
  selectedProvider,
  keyDrafts,
  providerBusy,
  saveApiKey,
  loginOAuth,
  logout,
  customModels,
  runtimeBusy,
  editingCustomModel,
  addingCustomModel,
  expandedProvider,
  providerModels,
  modelKey,
  selectedModel,
  currentModel,
  defaultModel,
  modelSettingsKey,
  selectedRuntimeModel,
  applyModel,
  providerModelGroups,
  isChatModel,
} = useModelsContext();
</script>

<template>
  <aside
    v-if="selectedProvider"
    id="model-details-panel"
    class="settings-inspector model-inspector"
    aria-labelledby="model-details-title"
    @keydown.esc.stop="close"
  >
    <header class="settings-inspector-header">
      <div>
        <small>{{ t(editingProvider ? "settings.manageProvider" : "settings.chooseModel") }}</small>
        <h2 id="model-details-title">{{ selectedProvider.name }}</h2>
        <span>{{ selectedProvider.id }}</span>
      </div>
      <Button
        :ref="registerCloseButton"
        type="button"
        variant="ghost"
        size="icon"
        class="settings-inspector-close"
        :aria-label="t('common.close')"
        @click="close"
        ><X :size="18"
      /></Button>
    </header>
    <div
      :key="selectedProvider.id + (editingProvider ? ':setup' : ':models')"
      class="settings-inspector-body model-inspector-body"
      tabindex="0"
      :aria-label="t(editingProvider ? 'settings.manageProvider' : 'settings.chooseModel')"
    >
      <div
        v-if="editingProvider === selectedProvider.id"
        class="provider-setup"
        :data-provider-setup="selectedProvider.id"
      >
        <div class="provider-setup-heading">
          <strong>{{ t("settings.providerSetupTitle", { name: selectedProvider.name }) }}</strong><small>{{
            t(
              selectedProvider.authTypes.includes("api_key")
                ? "settings.providerKeyHint"
                : "settings.providerLoginHint",
            )
          }}</small>
        </div>
        <form
          v-if="selectedProvider.authTypes.includes('api_key')"
          class="provider-auth"
          @submit.prevent="saveApiKey(selectedProvider)"
        >
          <label>
            <KeyRound :size="14" />
            <input
              v-model="keyDrafts[selectedProvider.id]"
              type="password"
              autocomplete="off"
              :aria-label="t('settings.providerApiKeyLabel', { name: selectedProvider.name })"
              :data-provider-api-key="selectedProvider.id"
              :placeholder="
                selectedProvider.status?.type === 'api_key' ? t('settings.replaceApiKey') : t('settings.enterApiKey')
              "
            />
          </label>
          <Button
            size="sm"
            :disabled="providerBusy === selectedProvider.id || !keyDrafts[selectedProvider.id]?.trim()"
            >{{ t("settings.saveKey") }}</Button
          >
        </form>
        <div v-if="selectedProvider.authTypes.includes('oauth')" class="provider-auth">
          <Button
            variant="outline"
            size="sm"
            :data-provider-oauth="selectedProvider.id"
            data-oauth-method="browser"
            :disabled="providerBusy === selectedProvider.id"
            @click="loginOAuth(selectedProvider, 'browser')"
          >
            {{ providerBusy === selectedProvider.id ? t("settings.waitingSignIn") : t("settings.browser") }}
          </Button>
          <Button
            variant="outline"
            size="sm"
            :data-provider-oauth="selectedProvider.id"
            data-oauth-method="device-code"
            :disabled="providerBusy === selectedProvider.id"
            @click="loginOAuth(selectedProvider, 'device-code')"
          >
            {{ t("settings.deviceCode") }}
          </Button>
        </div>
        <small v-if="!selectedProvider.authTypes.length" class="provider-auth-note">{{
          t("settings.providerSetupNote")
        }}</small>
        <Button
          v-if="selectedProvider.status"
          variant="ghost"
          size="sm"
          class="provider-remove"
          :disabled="providerBusy === selectedProvider.id"
          @click="logout(selectedProvider)"
          >{{ t("settings.removeProviderCredentials") }}</Button
        >
        <section v-if="customModels.some((model) => model.provider === selectedProvider!.id)" data-custom-model-list>
          <div class="provider-model-heading">
            <strong>{{ t("settings.customModels") }}</strong>
          </div>
          <div
            v-for="model in customModels.filter((model) => model.provider === selectedProvider!.id)"
            :key="model.modelId"
            class="model-row"
          >
            <span
              ><strong>{{ model.name || model.modelId }}</strong
              ><small>{{ model.modelId }}</small></span
            >
            <Button
              variant="outline"
              size="sm"
              :data-edit-custom-model="`${model.provider}/${model.modelId}`"
              :disabled="runtimeBusy || !!providerBusy"
              @click="
                editingCustomModel = model;
                addingCustomModel = true;
              "
              >{{ t("settings.editCustomModel") }}</Button
            >
          </div>
        </section>
      </div>

      <div
        v-if="expandedProvider === selectedProvider.id"
        class="provider-model-list"
        :data-provider-models="selectedProvider.id"
      >
        <p v-if="!providerModels(selectedProvider).length" class="settings-empty">{{ t("settings.noModels") }}</p>
        <section
          v-for="group in providerModelGroups(selectedProvider)"
          :key="group.type"
          :data-model-group="group.type"
          :aria-label="t(`settings.modelTypes.${group.type}`)"
        >
          <div class="provider-model-heading">
            <strong>{{ t(`settings.modelTypes.${group.type}`) }} · {{ group.models.length }}</strong
            ><span>{{ t(`settings.modelTypeHints.${group.type}`) }}</span>
          </div>
          <article
            v-for="model in group.models"
            :key="modelKey(model)"
            class="model-row"
            :class="{ selected: selectedModel === modelKey(model) }"
            :data-model="`${model.provider}/${model.id}`"
            :data-model-type="group.type"
          >
            <button
              type="button"
              class="model-select"
              :aria-pressed="selectedModel === modelKey(model)"
              @click="selectedModel = modelKey(model)"
            >
              <span class="model-selection-mark" aria-hidden="true"
                ><Check v-if="selectedModel === modelKey(model)" :size="12"
              /></span>
              <span
                ><strong>{{ model.id }}</strong
                ><small>{{ model.name || model.provider }}</small
                ><span v-if="model.contextWindow || model.reasoning" class="model-specs"
                  ><span v-if="model.contextWindow">{{
                    t("settings.modelContext", { n: model.contextWindow.toLocaleString(locale) })
                  }}</span
                  ><span v-if="model.reasoning"><Sparkles :size="11" />{{ t("settings.modelReasoning") }}</span></span
                ></span
              >
            </button>
            <span v-if="isChatModel(model)" class="model-meta">
              <Button
                v-if="customModels.some((item) => item.provider === model.provider && item.modelId === model.id)"
                variant="outline"
                size="sm"
                :data-edit-custom-model="`${model.provider}/${model.id}`"
                :disabled="runtimeBusy || !!providerBusy"
                @click="
                  editingCustomModel = customModels.find(
                    (item) => item.provider === model.provider && item.modelId === model.id,
                  );
                  addingCustomModel = true;
                "
                >{{ t("settings.editCustomModel") }}</Button
              >
              <span v-if="currentModel === modelKey(model)" class="ui-badge is-accent">{{
                t("settings.badgeCurrent")
              }}</span>
              <span v-if="defaultModel === modelKey(model)" class="ui-badge">{{ t("settings.badgeDefault") }}</span>
              <span v-if="draft?.piGlobal.modelThinkingLevels?.[modelSettingsKey(model)]" class="ui-badge">{{
                t("settings.badgeThinking")
              }}</span>
            </span>
          </article>
        </section>
      </div>
    </div>
    <footer v-if="expandedProvider" class="model-actions">
      <span
        ><small>{{ t("settings.selectedModelLabel") }}</small
        ><strong>{{ selectedRuntimeModel?.id || "—" }}</strong></span
      >
      <Button
        v-if="selectedRuntimeModel && isChatModel(selectedRuntimeModel)"
        data-model-action="default"
        :disabled="selectedModel === defaultModel"
        @click="applyModel"
        >{{ t(selectedModel === defaultModel ? "settings.alreadyDefault" : "settings.setDefault") }}</Button
      >
      <small v-else>{{ t("settings.nonChatModelHint") }}</small>
    </footer>
  </aside>
</template>

<style scoped>
.provider-setup {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 13px;
  padding: 21px;
  border-top: 1px solid var(--border);
  background: var(--surface);
}
.provider-setup-heading {
  display: grid;
  flex-basis: 100%;
  gap: 5px;
}
.provider-setup-heading strong {
  font-size: var(--font-size-ui);
  font-weight: 600;
}
.provider-setup-heading small,
.provider-auth-note {
  color: var(--muted);
  font-size: var(--font-size-small);
  line-height: 1.6;
}
.provider-auth {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.provider-auth > label {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 600px;
  flex: 1;
  height: var(--control-height);
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface);
  color: var(--muted);
}
.provider-auth > label:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--ring);
}
.provider-auth input {
  min-width: 0;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text);
  box-shadow: none;
  font-size: var(--font-size-ui);
}
.provider-auth button {
  flex-shrink: 0;
}
.provider-remove {
  color: var(--danger);
}
.provider-model-list {
  background: var(--surface);
}
.provider-model-heading {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 9px;
  padding: 14px 19px;
  border-bottom: 1px solid var(--border);
}
.provider-model-heading strong {
  font-size: var(--font-size-ui);
  font-weight: 600;
}
.provider-model-heading span {
  color: var(--muted);
  font-size: var(--font-size-small);
}
.model-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 16px;
  width: 100%;
  min-height: 70px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--border);
  text-align: left;
  transition: background-color 120ms ease;
}
.model-row:hover {
  background: var(--surface-subtle);
}
.model-row.selected {
  background: var(--accent-soft);
  box-shadow: inset 3px 0 var(--accent);
}
.model-select {
  display: flex;
  align-items: center;
  gap: 11px;
  min-width: 0;
  height: 100%;
  padding: 0;
  text-align: left;
}
.model-select > span:last-child {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 3px;
}
.model-selection-mark {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 18px;
  height: 18px;
  border: 1px solid var(--border-strong);
  border-radius: 50%;
  transition:
    border-color 120ms ease,
    background-color 120ms ease;
}
.model-row.selected .model-selection-mark {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-foreground);
}
.model-row strong {
  color: var(--text);
  font-size: var(--font-size-ui);
  font-weight: 600;
  overflow-wrap: anywhere;
}
.model-row small {
  color: var(--muted);
  font-size: var(--font-size-caption);
  overflow-wrap: anywhere;
}
.model-specs {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 2px;
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.model-specs > span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.model-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.model-actions {
  position: sticky;
  bottom: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 15px;
  padding: 13px 19px;
  border-top: 1px solid var(--border);
  background: var(--surface);
}
.model-actions > span {
  display: grid;
  min-width: 0;
  gap: 3px;
}
.model-actions small {
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.model-actions strong {
  color: var(--text);
  font-size: var(--font-size-ui);
  font-weight: 500;
  overflow-wrap: anywhere;
}
.model-actions > button {
  flex-shrink: 0;
}
.model-inspector-body {
  padding: 0;
}
.model-inspector .settings-inspector-header {
  padding: 18px 20px;
}
.model-inspector .provider-setup {
  border-top: 0;
  align-items: stretch;
  flex-direction: column;
}
.model-inspector .model-row {
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
.model-inspector .model-meta {
  justify-content: flex-start;
  padding-left: 29px;
}
.model-inspector > .model-actions {
  position: static;
  flex-shrink: 0;
  flex-direction: row;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 0;
  padding: 16px 20px;
}
.model-inspector > .model-actions > small {
  white-space: normal;
}
@container (max-width: 700px) {
  .model-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .model-meta {
    justify-content: flex-start;
    padding-left: 29px;
  }
  .provider-remove {
    margin-left: auto;
  }
}
.model-inspector button:disabled {
  opacity: 0.45;
}
</style>
