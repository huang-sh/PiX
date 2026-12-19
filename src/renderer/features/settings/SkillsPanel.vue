<script setup lang="ts">
import { Spinner } from "@/components/ui/spinner";
import ActionHint from "@/components/ActionHint.vue";
import { Item, ItemGroup, ItemContent, ItemMedia, ItemDescription, ItemTitle, ItemActions } from "@/components/ui/item";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Download, Eye, Lock, Pencil, Plus, RefreshCw, Search, Sparkles, Trash2 } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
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
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import SearchField from "../../components/SearchField.vue";
import { Switch } from "@/components/ui/switch";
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
  <Card class="skill-card" :aria-busy="skillBusy"
    ><CardContent class="contents">
      <RadioGroup
        class="flex w-auto flex-wrap items-center gap-1"
        orientation="horizontal"
        v-model="skillOwner"
        :aria-label="t('settings.skillOwner')"
      >
        <RadioGroupItem
          variant="segment"
          v-for="owner in ['canvas', 'pixie'] as const"
          :key="owner"
          :data-skill-owner="owner"
          :value="owner"
          :disabled="skillBusy || !!skillActionPath"
        >
          {{ t(`settings.skillOwners.${owner}`) }}
        </RadioGroupItem>
      </RadioGroup>
      <p class="text-sm text-muted-foreground">{{ t("settings.skillOwnerHint") }}</p>
      <div class="settings-toolbar">
        <RadioGroup
          class="flex w-auto flex-wrap items-center gap-1"
          orientation="horizontal"
          v-model="skillScope"
          :aria-label="t('settings.skillFilterLabel')"
        >
          <RadioGroupItem
            variant="segment"
            v-for="filter in skillFilters"
            :key="filter.scope"
            :data-skill-scope="filter.scope"
            :value="filter.scope"
          >
            {{ t(`settings.skillFilters.${filter.scope}`) }}<Badge variant="outline">{{ filter.count }}</Badge>
          </RadioGroupItem>
        </RadioGroup>
        <SearchField
          v-model="skillQuery"
          class="skill-search"
          data-skill-search
          :aria-label="t('settings.searchSkills')"
          :placeholder="t('settings.searchSkills')"
        />
        <input ref="skillImport" type="file" accept=".md,text/markdown" hidden @change="importSkillFile" />
        <ActionHint :label="t('settings.skillImportHint')"
          ><Button variant="outline" data-skill-import :disabled="!!skillActionPath" @click="skillImport?.click()"
            ><Download data-icon="inline-start" /><span>{{ t("settings.importSkill") }}</span></Button
          ></ActionHint
        >
        <Button data-skill-new :disabled="!!skillActionPath" @click="openCreateSkill"
          ><Plus data-icon="inline-start" />{{ t("settings.newSkill") }}</Button
        >
        <ActionHint :label="t('settings.refreshSkills')"
          ><Button variant="outline" :disabled="skillBusy" @click="loadSkills(true)"
            ><Spinner data-icon="inline-start" v-if="skillBusy" /><RefreshCw
              data-icon="inline-start"
              v-else
              aria-hidden="true"
            /><span class="settings-toolbar-label">{{
              t(skillBusy ? "settings.refreshingSkills" : "settings.refreshSkills")
            }}</span></Button
          ></ActionHint
        >
      </div>
      <div class="skill-panel" :class="{ 'is-refreshing': skillBusy && skills.length }">
        <Alert v-if="skillError" variant="destructive">{{ skillError }}</Alert>
        <Empty v-if="skillBusy && !skills.length" role="status">
          <EmptyHeader>
            <EmptyMedia variant="icon"><Spinner class="size-[18px]" aria-hidden="true" /></EmptyMedia>
            <EmptyTitle>{{ t("settings.loadingSkills") }}</EmptyTitle>
          </EmptyHeader>
        </Empty>
        <Empty v-else-if="skillQuery && !queriedSkills.length">
          <EmptyHeader>
            <EmptyMedia variant="icon"><Search :size="18" aria-hidden="true" /></EmptyMedia>
            <EmptyTitle>{{ t("settings.noMatchingSkills") }}</EmptyTitle>
            <EmptyDescription>{{ t("settings.skillNoMatchHint") }}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" @click="skillQuery = ''">{{ t("settings.modelResetFilters") }}</Button>
          </EmptyContent>
        </Empty>
        <template v-else>
          <section v-for="section in skillSections" :key="section.scope" class="skill-group">
            <header class="skill-group-header">
              <span class="ui-eyebrow">{{ section.label }}</span>
              <Badge variant="outline">{{ section.skills.length }}</Badge>
            </header>
            <ItemGroup v-if="section.skills.length" class="skill-list gap-1.5">
              <!-- The switch stays visible because it is the state the list is
                 read for; edit and delete wait for the row to be engaged. -->
              <Item
                as="article"
                variant="muted"
                v-for="skill in section.skills"
                :key="skill.path"
                class="flex-nowrap"
                :class="{ 'is-off': skill.disableModelInvocation, 'is-busy': skillActionPath === skill.path }"
                role="listitem"
                :data-skill="skill.name"
                :aria-description="skill.path"
              >
                <ItemMedia variant="icon" aria-hidden="true"><Sparkles :size="15" /></ItemMedia>
                <ItemContent class="min-w-0">
                  <ItemTitle class="max-w-full flex-wrap">
                    <span class="truncate">{{ skill.name }}</span>
                    <Badge variant="outline">{{ t(`settings.skillFilters.${skill.scope}`) }}</Badge>
                    <Badge variant="secondary" v-if="skill.disableModelInvocation && !skill.editable">{{
                      t("settings.manualSkill")
                    }}</Badge>
                    <Badge variant="outline" v-if="!skill.editable"
                      ><Lock :size="10" />{{ t("settings.skillReadOnly") }}</Badge
                    >
                    <Badge variant="outline" v-if="skill.shadowsBuiltin" :aria-description="skill.shadowsBuiltin">{{
                      t("settings.skillShadowsBuiltin")
                    }}</Badge>
                  </ItemTitle>
                  <ItemDescription class="line-clamp-1" :aria-description="skill.description">{{
                    skill.description
                  }}</ItemDescription></ItemContent
                ><ItemActions>
                  <Switch
                    data-skill-manual
                    :model-value="!skill.disableModelInvocation"
                    :aria-label="t('settings.skillAuto')"
                    :aria-description="
                      t(skill.disableModelInvocation ? 'settings.skillManualOnlyHint' : 'settings.skillAutoHint')
                    "
                    :disabled="!!skillActionPath"
                    @update:model-value="toggleManualOnly(skill)"
                  />
                  <ActionHint v-if="!skill.editable" :label="t('settings.viewSkill')"
                    ><Button
                      class="skill-action"
                      variant="ghost"
                      size="icon"
                      data-skill-view
                      :disabled="!!skillActionPath"
                      @click="openEditSkill(skill)"
                      ><Eye data-icon="inline-start" /></Button
                  ></ActionHint>
                  <ActionHint v-if="skill.editable" :label="t('settings.editSkill')"
                    ><Button
                      class="skill-action"
                      variant="ghost"
                      size="icon"
                      :disabled="!!skillActionPath"
                      @click="openEditSkill(skill)"
                      ><Pencil data-icon="inline-start" /></Button
                  ></ActionHint>
                  <AlertDialog v-if="skill.editable">
                    <ActionHint :label="t('settings.deleteSkill')"
                      ><AlertDialogTrigger as-child>
                        <Button
                          class="skill-action-delete"
                          variant="destructive"
                          size="icon"
                          :disabled="!!skillActionPath"
                          ><Trash2 data-icon="inline-start"
                        /></Button> </AlertDialogTrigger
                    ></ActionHint>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>{{ t("settings.deleteSkill") }}</AlertDialogTitle>
                        <AlertDialogDescription>{{
                          t("settings.confirmDeleteNamed", { name: skill.name })
                        }}</AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>{{ t("common.cancel") }}</AlertDialogCancel>
                        <AlertDialogAction variant="destructive" @click="removeSkill(skill)">{{
                          t("settings.deleteSkill")
                        }}</AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </ItemActions></Item
              ></ItemGroup
            >
            <Empty v-else variant="plain" role="status"
              ><EmptyDescription>{{ t("settings.skillGroupEmpty") }}</EmptyDescription></Empty
            >
          </section>
        </template>
      </div>
    </CardContent></Card
  >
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
.is-busy {
  opacity: 0.6;
}
.is-off > [data-slot="item-media"],
.is-off > [data-slot="item-content"] {
  opacity: 0.55;
}
</style>
