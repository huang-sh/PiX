<script setup lang="ts">
import { Download, Eye, Lock, Pencil, Plus, RefreshCw, Search, Sparkles, Trash2, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import Button from "../../components/ui/Button.vue";
import SkillEditorForm from "./SkillEditorForm.vue";
import { useSkillsContext } from "./settings-context";

const { t } = useI18n();
const {
  skills, skillQuery, skillScope, skillBusy, skillError, skillActionPath, skillImport, confirmingSkillPath,
  skillEditor, queriedSkills, skillSections, skillFilters, loadSkills, openCreateSkill, openEditSkill,
  skillSaved, toggleManualOnly, removeSkill, importSkillFile,
} = useSkillsContext();
</script>

<template>
  <section class="settings-card skill-card" :aria-busy="skillBusy">
    <div class="skill-toolbar">
      <div class="skill-segments" role="radiogroup" :aria-label="t('settings.skillFilterLabel')">
        <button v-for="filter in skillFilters" :key="filter.scope" type="button" role="radio" :aria-checked="skillScope === filter.scope" :class="{ active: skillScope === filter.scope }" :data-skill-filter="filter.scope" @click="skillScope = filter.scope">
          {{ t(`settings.skillFilters.${filter.scope}`) }}<span class="skill-segment-count">{{ filter.count }}</span>
        </button>
      </div>
      <label class="skill-search">
        <Search :size="13" aria-hidden="true" />
        <input type="search" v-model="skillQuery" data-skill-search :aria-label="t('settings.searchSkills')" :placeholder="t('settings.searchSkills')" />
        <button v-if="skillQuery" type="button" class="skill-search-clear" :aria-label="t('common.close')" @click="skillQuery = ''"><X :size="11" /></button>
      </label>
      <div class="skill-toolbar-actions">
        <input ref="skillImport" type="file" accept=".md,text/markdown" hidden @change="importSkillFile" />
        <Button variant="outline" size="sm" data-skill-import :title="t('settings.skillImportHint')" :disabled="!!skillActionPath" @click="skillImport?.click()"><Download :size="14" />{{ t("settings.importSkill") }}</Button>
        <Button size="sm" data-skill-new :disabled="!!skillActionPath" @click="openCreateSkill"><Plus :size="14" />{{ t("settings.newSkill") }}</Button>
        <Button variant="outline" size="icon" :title="t('settings.refreshSkills')" :disabled="skillBusy" @click="loadSkills(true)">
          <RefreshCw :size="15" :class="{ spin: skillBusy }" />
        </Button>
      </div>
    </div>
    <div class="skill-panel" :class="{ 'is-refreshing': skillBusy && skills.length }">
      <p v-if="skillError" class="skill-error" role="alert">{{ skillError }}</p>
      <div v-if="skillBusy && !skills.length" class="skill-skeleton" role="status" :aria-label="t('settings.loadingSkills')">
        <div v-for="row in 3" :key="row" class="skill-skeleton-row">
          <span class="skill-skeleton-glyph" />
          <span class="skill-skeleton-lines"><span class="skill-skeleton-line" /><span class="skill-skeleton-line is-desc" /></span>
        </div>
      </div>
      <div v-else-if="skillQuery && !queriedSkills.length" class="skill-empty">
        <span class="skill-empty-icon"><Search :size="18" /></span>
        <strong>{{ t("settings.noMatchingSkills") }}</strong>
        <span>{{ t("settings.skillNoMatchHint") }}</span>
        <Button variant="outline" size="sm" @click="skillQuery = ''">{{ t("settings.modelResetFilters") }}</Button>
      </div>
      <template v-else>
        <section v-for="section in skillSections" :key="section.scope" class="skill-group">
          <header class="skill-group-header">
            <span class="skill-group-label">{{ section.label }}</span>
            <span class="skill-group-count">{{ section.skills.length }}</span>
          </header>
          <div v-if="section.skills.length" class="skill-list" role="list">
            <article v-for="skill in section.skills" :key="skill.path" class="skill-row" :class="{ 'is-off': skill.disableModelInvocation, 'is-busy': skillActionPath === skill.path }" role="listitem" :data-skill="skill.name" :title="skill.path">
              <span class="skill-glyph" aria-hidden="true"><Sparkles :size="15" /></span>
              <div class="skill-copy">
                <div class="skill-row-title">
                  <span class="skill-name">{{ skill.name }}</span>
                  <span class="skill-badge is-level">{{ t(`settings.skillFilters.${skill.scope}`) }}</span>
                  <span v-if="skill.disableModelInvocation && !skill.editable" class="skill-badge is-manual">{{ t("settings.manualSkill") }}</span>
                  <span v-if="!skill.editable" class="skill-badge"><Lock :size="10" />{{ t("settings.skillReadOnly") }}</span>
                  <span v-if="skill.shadowsBuiltin" class="skill-badge" :title="skill.shadowsBuiltin">{{ t("settings.skillShadowsBuiltin") }}</span>
                </div>
                <p class="skill-description" :title="skill.description">{{ skill.description }}</p>
              </div>
              <div class="skill-actions">
                <button v-if="skill.editable || skill.scope === 'builtin'" type="button" class="skill-switch" role="switch" data-skill-manual :aria-checked="!skill.disableModelInvocation" :aria-label="t('settings.skillAuto')" :title="t(skill.disableModelInvocation ? 'settings.skillManualOnlyHint' : 'settings.skillAutoHint')" :disabled="!!skillActionPath" @click="toggleManualOnly(skill)">
                  <span class="skill-switch-thumb" />
                </button>
                <Button v-if="!skill.editable" class="skill-action" variant="ghost" size="icon" data-skill-view :title="t('settings.viewSkill')" :disabled="!!skillActionPath" @click="openEditSkill(skill)"><Eye :size="15" /></Button>
                <Button v-if="skill.editable" class="skill-action" variant="ghost" size="icon" :title="t('settings.editSkill')" :disabled="!!skillActionPath" @click="openEditSkill(skill)"><Pencil :size="15" /></Button>
                <Button v-if="skill.editable" class="skill-action skill-action-delete" :class="confirmingSkillPath === skill.path ? 'is-arming' : undefined" variant="ghost" size="icon" :title="t(confirmingSkillPath === skill.path ? 'settings.skillDeleteConfirm' : 'settings.deleteSkill')" :disabled="!!skillActionPath" @click="removeSkill(skill)"><Trash2 :size="15" /></Button>
              </div>
            </article>
          </div>
          <p v-else class="skill-group-empty">{{ t("settings.skillGroupEmpty") }}</p>
        </section>
      </template>
    </div>
  </section>
  <SkillEditorForm v-if="skillEditor" :key="skillEditor.document?.path ?? `new:${skillEditor.scope}`" :skill="skillEditor.document" :scope="skillEditor.scope" :readonly="skillEditor.readonly" @saved="skillSaved" @cancel="skillEditor = undefined" />
</template>

<style scoped>
/*
  Skills page. The list is a column of soft tiles separated by gap rather than
  a bordered table, so a row reads as one object: quiet glyph, name with its
  level/manual chips, one clamped description line, and the switch — which is
  always visible because it is the state the list is read for. Edit and delete
  stay out of the way until the row is engaged.
*/
.skill-card { container-type: inline-size; display: flex; flex-direction: column; gap: 14px; padding: 16px; }
.skill-toolbar { --skill-control-height: 32px; display: flex; min-width: 0; flex-wrap: wrap; align-items: center; gap: 8px; }
.skill-segments { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 2px; height: var(--skill-control-height); padding: 2px; border-radius: 9px; background: var(--muted-surface); }
.skill-segments button { display: inline-flex; height: 100%; align-items: center; gap: 6px; padding: 0 11px; border-radius: 7px; color: var(--muted); font-size: var(--font-size-small); font-weight: 500; white-space: nowrap; }
.skill-segments button:hover { color: var(--text); }
.skill-segments button.active { background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(20, 30, 50, .10); }
.skill-segment-count { color: var(--faint); font-size: 11px; font-variant-numeric: tabular-nums; }
.skill-segments button.active .skill-segment-count { color: var(--muted); }
.skill-search { display: inline-flex; flex: 1 1 180px; max-width: 320px; align-items: center; gap: 6px; height: var(--skill-control-height); padding: 0 11px; border-radius: 999px; background: var(--muted-surface); color: var(--muted); }
.skill-search:focus-within { box-shadow: 0 0 0 1px var(--accent), 0 0 0 4px var(--ring); }
.skill-search input { min-width: 0; height: 100%; flex: 1; padding: 0; border: 0; background: transparent; box-shadow: none; color: var(--text); font-size: var(--font-size-small); }
.skill-search input::placeholder { color: var(--faint); }
.skill-search input::-webkit-search-cancel-button, .skill-search input::-webkit-search-decoration { appearance: none; }
.skill-search-clear { display: inline-flex; width: 18px; height: 18px; flex: 0 0 auto; align-items: center; justify-content: center; border-radius: 999px; color: var(--muted); }
.skill-search-clear:hover { background: var(--surface); color: var(--text); }
.skill-toolbar-actions { display: flex; flex: 0 0 auto; align-items: center; gap: 8px; margin-left: auto; }
.skill-toolbar-actions > .btn, .skill-toolbar-actions > button { min-height: var(--skill-control-height); }
.skill-panel { display: flex; min-width: 0; flex-direction: column; gap: 14px; }
.skill-panel.is-refreshing .skill-list { opacity: .6; transition: opacity 140ms ease; }
.skill-group { display: flex; min-width: 0; flex-direction: column; gap: 6px; }
.skill-group-header { display: flex; min-width: 0; align-items: center; gap: 8px; padding: 0 4px; }
.skill-group-label { flex: 0 0 auto; color: var(--muted); font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; white-space: nowrap; }
.skill-group-count { flex: 0 0 auto; padding: 1px 7px; border-radius: 999px; background: var(--muted-surface); color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.skill-group-empty { padding: 10px 14px; border-radius: 11px; background: var(--surface-subtle); color: var(--faint); font-size: var(--font-size-small); }
.skill-list { display: flex; min-width: 0; flex-direction: column; gap: 6px; }
.skill-row { display: flex; min-width: 0; align-items: center; gap: 12px; padding: 11px 14px; border-radius: 11px; background: var(--surface-subtle); transition: background 140ms ease; }
.skill-row:hover { background: var(--muted-surface); }
.skill-row.is-busy { opacity: .6; }
.skill-row.is-off .skill-glyph, .skill-row.is-off .skill-copy { opacity: .55; }
.skill-glyph { display: inline-flex; width: 28px; height: 28px; flex: 0 0 auto; align-items: center; justify-content: center; border-radius: 8px; color: var(--muted); }
.skill-row:hover .skill-glyph { color: var(--text); }
.skill-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 3px; }
.skill-row-title { display: flex; min-width: 0; flex-wrap: nowrap; align-items: center; gap: 6px; overflow: hidden; }
.skill-name { overflow: hidden; color: var(--text); font-size: var(--font-size-ui); font-weight: 650; line-height: 1.3; text-overflow: ellipsis; white-space: nowrap; }
.skill-badge { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; background: var(--muted-surface); color: var(--muted); font-size: 11px; font-weight: 500; line-height: 1.4; white-space: nowrap; }
.skill-badge.is-level { background: color-mix(in srgb, var(--muted-surface) 70%, var(--surface)); }
.skill-badge.is-manual { background: var(--accent-soft); color: var(--accent-strong); }
.skill-description { display: -webkit-box; margin: 0; overflow: hidden; color: var(--muted); font-size: var(--font-size-small); line-height: 1.4; -webkit-box-orient: vertical; -webkit-line-clamp: 1; }
.skill-actions { display: flex; flex: 0 0 auto; align-items: center; gap: 4px; }
.skill-action { opacity: 0; transition: opacity 140ms ease; }
.skill-row:hover .skill-action, .skill-row:focus-within .skill-action { opacity: 1; }
@media (hover: none) {
  .skill-action { opacity: 1; }
}
.skill-actions .is-arming { color: var(--danger); background: color-mix(in srgb, var(--danger) 12%, var(--surface)); }
.skill-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; padding: 38px 20px; border-radius: 12px; background: var(--surface-subtle); color: var(--faint); font-size: var(--font-size-small); text-align: center; }
.skill-empty-icon { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 9px; background: var(--muted-surface); color: var(--faint); }
.skill-empty strong { color: var(--text); font-size: var(--font-size-ui); font-weight: 600; }
.skill-empty > span:not(.skill-empty-icon) { max-width: 44ch; line-height: 1.45; }
.skill-error { margin: 0; padding: 8px 12px; border-radius: 8px; background: color-mix(in srgb, var(--danger) 8%, var(--surface)); color: var(--danger); font-size: var(--font-size-small); line-height: 1.5; }
.skill-action-delete:hover:not(:disabled) { color: var(--danger); }
.skill-skeleton { display: flex; flex-direction: column; gap: 6px; }
.skill-skeleton-row { display: flex; align-items: center; gap: 12px; padding: 11px 14px; border-radius: 11px; background: var(--surface-subtle); animation: skill-shimmer 1.3s ease-in-out infinite; }
.skill-skeleton-row:nth-child(2) { animation-delay: 160ms; }
.skill-skeleton-row:nth-child(3) { animation-delay: 320ms; }
.skill-skeleton-glyph { width: 28px; height: 28px; flex: 0 0 auto; border-radius: 8px; background: var(--muted-surface); }
.skill-skeleton-lines { display: flex; flex: 1; flex-direction: column; gap: 6px; }
.skill-skeleton-line { height: 10px; border-radius: 999px; background: var(--muted-surface); }
.skill-skeleton-line.is-desc { width: 56%; }
@keyframes skill-shimmer { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
/* The toolbar's own row cannot give a 2px outline room without overlapping its
   neighbours, so it goes inside the button. */
.skill-segments button:focus-visible { outline-offset: -2px; }
@container (max-width: 700px) {
  .skill-toolbar-actions { order: 2; margin-left: auto; }
  .skill-search { order: 3; flex: 1 1 100%; max-width: none; }
}
</style>
