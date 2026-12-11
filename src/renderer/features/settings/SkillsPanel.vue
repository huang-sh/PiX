<script setup lang="ts">
import { Download, Eye, Lock, Pencil, Plus, RefreshCw, Search, Sparkles, Trash2 } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import Button from "../../components/ui/Button.vue";
import ConfirmButton from "../../components/ui/ConfirmButton.vue";
import EmptyState from "../../components/ui/EmptyState.vue";
import SearchField from "../../components/ui/SearchField.vue";
import Switch from "../../components/ui/Switch.vue";
import SkillEditorForm from "./SkillEditorForm.vue";
import { useSkillsContext } from "./settings-context";

const { t } = useI18n();
const {
  skillOwner,
  skills,
  skillQuery,
  skillScope,
  skillBusy,
  skillError,
  skillActionPath,
  skillImport,
  skillEditor,
  queriedSkills,
  skillSections,
  skillFilters,
  loadSkills,
  openCreateSkill,
  openEditSkill,
  skillSaved,
  toggleManualOnly,
  removeSkill,
  importSkillFile,
} = useSkillsContext();
</script>

<template>
  <section class="settings-card skill-card" :aria-busy="skillBusy">
    <div class="ui-chips" role="group" :aria-label="t('settings.skillOwner')">
      <button
        v-for="owner in ['canvas', 'pixie'] as const"
        :key="owner"
        type="button"
        :data-skill-owner="owner"
        :aria-pressed="skillOwner === owner"
        :disabled="skillBusy || !!skillActionPath"
        @click="skillOwner = owner"
      >
        {{ t(`settings.skillOwners.${owner}`) }}
      </button>
    </div>
    <p class="ui-row-text">{{ t("settings.skillOwnerHint") }}</p>
    <div class="settings-toolbar">
      <div class="ui-chips" role="group" :aria-label="t('settings.skillFilterLabel')">
        <button
          v-for="filter in skillFilters"
          :key="filter.scope"
          type="button"
          :data-skill-scope="filter.scope"
          :aria-pressed="skillScope === filter.scope"
          @click="skillScope = filter.scope"
        >
          {{ t(`settings.skillFilters.${filter.scope}`) }}<span class="ui-badge">{{ filter.count }}</span>
        </button>
      </div>
      <SearchField
        v-model="skillQuery"
        class="skill-search"
        data-skill-search
        :aria-label="t('settings.searchSkills')"
        :placeholder="t('settings.searchSkills')"
      />
      <input ref="skillImport" type="file" accept=".md,text/markdown" hidden @change="importSkillFile" />
      <Button
        variant="outline"
        data-skill-import
        :title="t('settings.skillImportHint')"
        :disabled="!!skillActionPath"
        @click="skillImport?.click()"
        ><Download :size="15" /><span>{{ t("settings.importSkill") }}</span></Button
      >
      <Button data-skill-new :disabled="!!skillActionPath" @click="openCreateSkill"
        ><Plus :size="15" />{{ t("settings.newSkill") }}</Button
      >
      <Button variant="outline" :title="t('settings.refreshSkills')" :disabled="skillBusy" @click="loadSkills(true)"
        ><RefreshCw :size="15" :class="{ spin: skillBusy }" /><span class="settings-toolbar-label">{{
          t(skillBusy ? "settings.refreshingSkills" : "settings.refreshSkills")
        }}</span></Button
      >
    </div>
    <div class="skill-panel" :class="{ 'is-refreshing': skillBusy && skills.length }">
      <div v-if="skillError" class="ui-callout is-danger" role="alert">{{ skillError }}</div>
      <EmptyState v-if="skillBusy && !skills.length" :title="t('settings.loadingSkills')" loading />
      <EmptyState
        v-else-if="skillQuery && !queriedSkills.length"
        :icon="Search"
        :title="t('settings.noMatchingSkills')"
        :description="t('settings.skillNoMatchHint')"
      >
        <Button variant="outline" @click="skillQuery = ''">{{ t("settings.modelResetFilters") }}</Button>
      </EmptyState>
      <template v-else>
        <section v-for="section in skillSections" :key="section.scope" class="skill-group">
          <header class="skill-group-header">
            <span class="ui-eyebrow">{{ section.label }}</span>
            <span class="ui-badge">{{ section.skills.length }}</span>
          </header>
          <div v-if="section.skills.length" class="skill-list" role="list">
            <!-- The switch stays visible because it is the state the list is
                 read for; edit and delete wait for the row to be engaged. -->
            <article
              v-for="skill in section.skills"
              :key="skill.path"
              class="ui-row"
              :class="{ 'is-off': skill.disableModelInvocation, 'is-busy': skillActionPath === skill.path }"
              role="listitem"
              :data-skill="skill.name"
              :title="skill.path"
            >
              <span class="ui-row-glyph" aria-hidden="true"><Sparkles :size="15" /></span>
              <div class="ui-row-body">
                <div class="ui-row-title">
                  <span class="ui-row-name">{{ skill.name }}</span>
                  <span class="ui-badge">{{ t(`settings.skillFilters.${skill.scope}`) }}</span>
                  <span v-if="skill.disableModelInvocation && !skill.editable" class="ui-badge is-accent">{{
                    t("settings.manualSkill")
                  }}</span>
                  <span v-if="!skill.editable" class="ui-badge"
                    ><Lock :size="10" />{{ t("settings.skillReadOnly") }}</span
                  >
                  <span v-if="skill.shadowsBuiltin" class="ui-badge" :title="skill.shadowsBuiltin">{{
                    t("settings.skillShadowsBuiltin")
                  }}</span>
                </div>
                <p class="ui-row-text" :title="skill.description">{{ skill.description }}</p>
              </div>
              <div class="ui-row-actions">
                <Switch
                  data-skill-manual
                  :model-value="!skill.disableModelInvocation"
                  :aria-label="t('settings.skillAuto')"
                  :title="t(skill.disableModelInvocation ? 'settings.skillManualOnlyHint' : 'settings.skillAutoHint')"
                  :disabled="!!skillActionPath"
                  @update:model-value="toggleManualOnly(skill)"
                />
                <Button
                  v-if="!skill.editable"
                  class="skill-action ui-row-action"
                  variant="ghost"
                  size="icon"
                  data-skill-view
                  :title="t('settings.viewSkill')"
                  :disabled="!!skillActionPath"
                  @click="openEditSkill(skill)"
                  ><Eye :size="15"
                /></Button>
                <Button
                  v-if="skill.editable"
                  class="skill-action ui-row-action"
                  variant="ghost"
                  size="icon"
                  :title="t('settings.editSkill')"
                  :disabled="!!skillActionPath"
                  @click="openEditSkill(skill)"
                  ><Pencil :size="15"
                /></Button>
                <ConfirmButton
                  v-if="skill.editable"
                  class="skill-action-delete ui-row-action"
                  variant="ghost"
                  size="icon"
                  :label="t('settings.deleteSkill')"
                  :confirm-label="t('settings.confirmDelete')"
                  :disabled="!!skillActionPath"
                  @confirm="removeSkill(skill)"
                  ><Trash2 :size="15"
                /></ConfirmButton>
              </div>
            </article>
          </div>
          <p v-else class="skill-group-empty">{{ t("settings.skillGroupEmpty") }}</p>
        </section>
      </template>
    </div>
  </section>
  <SkillEditorForm
    v-if="skillEditor"
    :key="skillEditor.document?.path ?? `new:${skillEditor.scope}`"
    :skill="skillEditor.document"
    :scope="skillEditor.scope"
    :owner="skillOwner"
    :readonly="skillEditor.readonly"
    @saved="skillSaved"
    @cancel="skillEditor = undefined"
  />
</template>

<style scoped>
.skill-card {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
}
.skill-search {
  max-width: 320px;
}
.skill-panel {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 14px;
}
.skill-panel.is-refreshing .skill-list {
  opacity: 0.6;
  transition: opacity 140ms ease;
}
.skill-group {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
}
.skill-group-header {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
  padding: 0 4px;
}
.skill-group-empty {
  padding: 10px 14px;
  border-radius: var(--radius-md);
  background: var(--surface-subtle);
  color: var(--faint);
  font-size: var(--font-size-small);
}
.skill-list {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
}
.ui-row.is-busy {
  opacity: 0.6;
}
.ui-row.is-off .ui-row-glyph,
.ui-row.is-off .ui-row-body {
  opacity: 0.55;
}
.skill-action-delete:hover:not(:disabled) {
  color: var(--danger);
}
</style>
