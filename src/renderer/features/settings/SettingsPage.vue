<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from "vue";
import {
  ArrowLeft,
  Bot,
  Box,
  ChartColumn,
  Check,
  FlaskConical,
  History,
  Info,
  Keyboard,
  MonitorUp,
  Palette,
  Puzzle,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Wand2,
  Wrench,
} from "@lucide/vue";
import { useI18n } from "vue-i18n";
import Button from "../../components/ui/Button.vue";
import SearchField from "../../components/ui/SearchField.vue";
import AboutPage from "./AboutPage.vue";
import KeyboardShortcuts from "./KeyboardShortcuts.vue";
import ExtensionsPanel from "./ExtensionsPanel.vue";
import ExtensionInspector from "./ExtensionInspector.vue";
import ModelInspector from "./ModelInspector.vue";
import ModelsPanel from "./ModelsPanel.vue";
import PixiePanel from "./PixiePanel.vue";
import RemotePanel from "./RemotePanel.vue";
import SettingsRowsPanel from "./SettingsRowsPanel.vue";
import SkillsPanel from "./SkillsPanel.vue";
import UsageSettingsPanel from "./UsageSettingsPanel.vue";
import { useLayoutStore } from "../../stores/layout";
import { useSessionStore } from "../../stores/session";
import { useSettingsStore } from "../../stores/settings";
import { useWorkspaceStore } from "../../stores/workspace";
import { createInspectorFocus } from "./inspector-focus";
import {
  settingsDraftKey,
  settingsExtensionsKey,
  settingsInspectorKey,
  settingsModelsKey,
  settingsSkillsKey,
} from "./settings-context";
import { useSettingsDraft } from "./use-settings-draft";
import { useModels } from "./use-models";
import { useSkills } from "./use-skills";
import { useExtensions } from "./use-extensions";

const layout = useLayoutStore();
const workspace = useWorkspaceStore();
const session = useSessionStore();
const settingsStore = useSettingsStore();
const { t } = useI18n();

const inspectorFocus = createInspectorFocus();
// Created before the draft: the agent category's output-style select lists
// the loaded skills that opt in with an output-style marker.
const skillCtx = useSkills();
const outputStyleSkills = computed(() =>
  skillCtx.skills.value
    .filter((skill) => skill.outputStyle && !skill.disableModelInvocation)
    .map((skill) => skill.name),
);
const draftCtx = useSettingsDraft(outputStyleSkills);
const modelCtx = useModels(draftCtx.draft, inspectorFocus, () => closeDetailsPanel(), draftCtx.save);
const extensionCtx = useExtensions(inspectorFocus);

// The panels and inspectors read the state they render through these contexts.
provide(settingsDraftKey, draftCtx);
provide(settingsModelsKey, modelCtx);
provide(settingsSkillsKey, skillCtx);
provide(settingsExtensionsKey, extensionCtx);
provide(settingsInspectorKey, { close: closeDetailsPanel, registerCloseButton: inspectorFocus.register });

// What the shell renders itself: the root class and the header counts.
const { draft, searchableRows, saveStatus, highlightSetting, highlightedPath, pendingEdits, flushPendingEdits } =
  draftCtx;
const { selectedProvider } = modelCtx;
const { skills } = skillCtx;
const { extensions, selectedExtension } = extensionCtx;

const shortcutsPage = ref<InstanceType<typeof KeyboardShortcuts>>();
const mainEl = ref<HTMLElement>();
const searchField = ref<InstanceType<typeof SearchField>>();
const navQuery = ref("");

function close() {
  flushPendingEdits();
  return shortcutsPage.value?.requestClose() ?? Promise.resolve(false);
}
defineExpose({ close });

// Only one inspector can be open at a time; closing it clears the selection
// that rendered it and hands focus back to the element that opened it.
function closeDetailsPanel() {
  modelCtx.expandedProvider.value = "";
  modelCtx.editingProvider.value = "";
  extensionCtx.selectedExtensionPath.value = "";
  inspectorFocus.restore();
}

// The category sidebar resizes like the workbench navigator: drag the edge or
// arrow keys, clamped, persisted with the rest of the GUI layout.
const SETTINGS_SIDEBAR_MIN = 210,
  SETTINGS_SIDEBAR_MAX = 420;
let sidebarDrag: { id: number; x: number; width: number } | undefined;
function clampSidebarWidth(width: number) {
  return Math.min(SETTINGS_SIDEBAR_MAX, Math.max(SETTINGS_SIDEBAR_MIN, width));
}
function startSidebarResize(event: PointerEvent) {
  if (event.button !== 0) return;
  sidebarDrag = { id: event.pointerId, x: event.clientX, width: layout.layout.widths.settings };
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}
function moveSidebarResize(event: PointerEvent) {
  if (!sidebarDrag || event.pointerId !== sidebarDrag.id) return;
  layout.layout.widths.settings = clampSidebarWidth(sidebarDrag.width + event.clientX - sidebarDrag.x);
}
function finishSidebarResize() {
  if (!sidebarDrag) return;
  sidebarDrag = undefined;
  void layout.save();
}
function resizeSidebarWithKeyboard(event: KeyboardEvent) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  layout.layout.widths.settings = Math.round(
    clampSidebarWidth(layout.layout.widths.settings + (event.key === "ArrowLeft" ? -10 : 10)),
  );
  void layout.save();
}

type CategoryEntry = readonly [string, string, typeof SlidersHorizontal];

const categoryMap = computed<Record<string, CategoryEntry>>(() => ({
  general: ["general", t("settings.categories.general"), SlidersHorizontal],
  appearance: ["appearance", t("settings.categories.appearance"), Palette],
  shortcuts: ["shortcuts", t("settings.categories.shortcuts"), Keyboard],
  models: ["models", t("settings.categories.models"), Box],
  sessions: ["sessions", t("settings.categories.sessions"), History],
  usage: ["usage", t("settings.categories.usage"), ChartColumn],
  agent: ["agent", t("settings.categories.agent"), Bot],
  tools: ["tools", t("settings.categories.tools"), Wrench],
  skills: ["skills", t("settings.categories.skills"), Sparkles],
  pixie: ["pixie", t("settings.categories.pixie"), Wand2],
  extensions: ["extensions", t("settings.categories.extensions"), Puzzle],
  shell: ["shell", t("settings.categories.shell"), Terminal],
  remote: ["remote", t("settings.categories.remote"), MonitorUp],
  experimental: ["experimental", t("settings.categories.experimental"), FlaskConical],
  about: ["about", t("settings.categories.about"), Info],
}));

const categoryGroups = computed(() => [
  { id: "application", items: ["general", "appearance", "shortcuts"].map((id) => categoryMap.value[id]!) },
  { id: "workflow", items: ["models", "agent", "tools", "skills", "pixie"].map((id) => categoryMap.value[id]!) },
  { id: "workspace", items: ["sessions", "usage", "extensions"].map((id) => categoryMap.value[id]!) },
  { id: "system", items: ["shell", "remote", "experimental"].map((id) => categoryMap.value[id]!) },
]);

const activeCategory = computed(() => categoryMap.value[layout.settingsCategory]);
const isWideCategory = computed(() => ["models", "usage", "skills", "extensions"].includes(layout.settingsCategory));

const categoryDescription = computed(() => {
  switch (layout.settingsCategory) {
    case "models":
      return t("settings.modelsDescription");
    case "skills":
      return t("settings.skillsDescription", { n: skills.value.length });
    case "extensions":
      return t("settings.extensionsDescription", { n: extensions.value.length });
    case "shortcuts":
      return t("shortcuts.description");
    case "pixie":
      return t("settings.pixieDescription");
    case "usage":
      return t("settings.usageDescription");
    default:
      return t(`settings.categoryDescriptions.${layout.settingsCategory}`);
  }
});

const searchResults = computed(() => {
  const query = navQuery.value.trim().toLowerCase();
  if (!query) return [];
  const categoryHits = Object.values(categoryMap.value)
    .filter(([id, label]) => label.toLowerCase().includes(query) || id.toLowerCase().includes(query))
    .map(([id, label, icon]) => ({ key: `cat:${id}`, category: id, categoryLabel: label, label, path: "", icon }));
  const rowHits = searchableRows.value
    .filter((row) => {
      const label = t(row.label).toLowerCase();
      const desc = row.description ? t(row.description).toLowerCase() : "";
      return label.includes(query) || desc.includes(query) || row.path.toLowerCase().includes(query);
    })
    .slice(0, 12)
    .map((row) => ({
      key: `row:${row.category}:${row.path}`,
      category: row.category,
      categoryLabel: categoryMap.value[row.category]?.[1] ?? row.category,
      label: t(row.label),
      path: row.path,
      icon: categoryMap.value[row.category]?.[2] ?? SlidersHorizontal,
    }));
  return [...categoryHits, ...rowHits];
});

async function selectSearchResult(item: { category: string; path: string }) {
  navQuery.value = "";
  if (item.path) highlightSetting(item.category, item.path);
  else layout.settingsCategory = item.category;
  await nextTick();
  if (item.path) {
    const target = mainEl.value?.querySelector<HTMLElement>(`[data-setting-path="${CSS.escape(item.path)}"]`);
    target?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    target?.querySelector<HTMLElement>("input, select, button")?.focus({ preventScroll: true });
  }
}

function handleGlobalFind(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
    event.preventDefault();
    searchField.value?.input?.focus();
    searchField.value?.input?.select();
  }
}

onMounted(() => window.addEventListener("keydown", handleGlobalFind));
onBeforeUnmount(() => window.removeEventListener("keydown", handleGlobalFind));

watch(
  [() => layout.settingsCategory, () => session.current?.session.id],
  () => {
    extensionCtx.selectedExtensionPath.value = "";
    modelCtx.expandedProvider.value = "";
    modelCtx.editingProvider.value = "";
    skillCtx.skillEditor.value = undefined;
    void modelCtx.loadRuntime();
    void skillCtx.loadSkills();
    void extensionCtx.loadExtensions();
  },
  { immediate: true },
);
</script>

<template>
  <div
    class="settings-page"
    :class="{
      'has-details-panel':
        (layout.settingsCategory === 'extensions' && selectedExtension) ||
        (layout.settingsCategory === 'models' && selectedProvider),
    }"
    :style="{ '--settings-sidebar-width': `${layout.layout.widths.settings}px` }"
    v-if="draft"
  >
    <aside>
      <Button variant="ghost" class="settings-back" @click="close">
        <ArrowLeft :size="15" />{{ t("settings.back") }}
      </Button>
      <SearchField
        ref="searchField"
        v-model="navQuery"
        class="settings-nav-search"
        :placeholder="t('settings.searchPlaceholder')"
        :aria-label="t('settings.searchSettings')"
        @keydown.enter.prevent="searchResults[0] && selectSearchResult(searchResults[0])"
      />

      <div v-if="navQuery.trim()" class="settings-search-results">
        <button
          v-for="item in searchResults"
          :key="item.key"
          type="button"
          class="settings-search-item"
          @click="selectSearchResult(item)"
        >
          <component :is="item.icon" :size="15" aria-hidden="true" />
          <span>
            <strong>{{ item.label }}</strong>
            <small v-if="item.path">{{ item.categoryLabel }}</small>
          </span>
        </button>
        <p v-if="!searchResults.length" class="settings-search-empty">{{ t("settings.searchNoResults") }}</p>
      </div>

      <nav v-show="!navQuery.trim()">
        <div v-for="group in categoryGroups" :key="group.id" class="settings-nav-group">
          <span class="ui-eyebrow settings-nav-label">{{ t(`settings.navGroups.${group.id}`) }}</span>
          <button
            v-for="category in group.items"
            :key="category[0]"
            type="button"
            :data-settings-category="category[0]"
            :class="{ active: layout.settingsCategory === category[0] }"
            @click="layout.settingsCategory = category[0]"
          >
            <component :is="category[2]" :size="16" aria-hidden="true" />
            {{ category[1] }}
          </button>
        </div>
      </nav>
      <div v-show="!navQuery.trim()" class="settings-nav-group is-bottom">
        <button
          type="button"
          data-settings-category="about"
          :class="{ active: layout.settingsCategory === 'about' }"
          @click="layout.settingsCategory = 'about'"
        >
          <Info :size="16" aria-hidden="true" />
          {{ categoryMap.about![1] }}
        </button>
      </div>
      <footer v-if="workspace.project">
        <strong>{{ workspace.project.name }}</strong><small :title="workspace.project.path">{{
          workspace.project.path
        }}</small>
      </footer>
      <div
        class="settings-resize resize-handle"
        role="separator"
        tabindex="0"
        aria-orientation="vertical"
        :aria-label="t('settings.resizeNav')"
        :aria-valuenow="layout.layout.widths.settings"
        :aria-valuemin="SETTINGS_SIDEBAR_MIN"
        :aria-valuemax="SETTINGS_SIDEBAR_MAX"
        @pointerdown.prevent="startSidebarResize"
        @pointermove="moveSidebarResize"
        @pointerup="finishSidebarResize"
        @lostpointercapture="finishSidebarResize"
        @keydown="resizeSidebarWithKeyboard"
      />
    </aside>

    <main ref="mainEl" :class="{ 'is-wide': isWideCategory }">
      <header>
        <div>
          <h1>{{ activeCategory?.[1] }}</h1>
          <p>{{ categoryDescription }}</p>
        </div>
        <div
          v-if="settingsStore.themeSaving || saveStatus !== 'idle' || pendingEdits.size"
          class="settings-save-pill"
          :class="{ 'is-saved': !settingsStore.themeSaving && !pendingEdits.size && saveStatus === 'saved' }"
          role="status"
        >
          <RefreshCw
            v-if="settingsStore.themeSaving || saveStatus === 'saving'"
            :size="12"
            class="spin"
            aria-hidden="true"
          />
          <Check v-else-if="!pendingEdits.size" :size="12" aria-hidden="true" />
          <span>{{
            t(
              settingsStore.themeSaving || saveStatus === "saving"
                ? "settings.saveStatus.saving"
                : pendingEdits.size
                  ? "settings.saveStatus.pending"
                  : "settings.saveStatus.saved",
            )
          }}</span>
        </div>
      </header>

      <KeyboardShortcuts
        ref="shortcutsPage"
        :highlighted-path="highlightedPath"
        v-show="layout.settingsCategory === 'shortcuts'"
      />
      <ModelsPanel v-if="layout.settingsCategory === 'models'" />
      <SkillsPanel v-else-if="layout.settingsCategory === 'skills'" />
      <PixiePanel v-else-if="layout.settingsCategory === 'pixie'" :highlighted-path="highlightedPath" />
      <UsageSettingsPanel v-else-if="layout.settingsCategory === 'usage'" :highlighted-path="highlightedPath" />
      <RemotePanel v-else-if="layout.settingsCategory === 'remote'" />
      <ExtensionsPanel v-else-if="layout.settingsCategory === 'extensions'" />
      <AboutPage v-else-if="layout.settingsCategory === 'about'" />
      <SettingsRowsPanel v-else-if="layout.settingsCategory !== 'shortcuts'" />
    </main>
    <ModelInspector v-if="layout.settingsCategory === 'models'" />
    <ExtensionInspector v-if="layout.settingsCategory === 'extensions'" />
  </div>
</template>

<style scoped>
.settings-back {
  justify-content: flex-start;
  color: var(--muted);
}
.settings-back:hover {
  color: var(--text);
}

.settings-page {
  --settings-section-gap: 18px;
  --settings-nav-width: var(--settings-sidebar-width, 260px);
  display: grid;
  grid-template-columns: var(--settings-nav-width) minmax(0, 1fr);
  width: 100%;
  height: 100%;
  background: var(--background);
}
.settings-page > aside {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  padding: 12px 10px;
  border-right: 1px solid var(--border);
  background: var(--navigator);
}
.settings-page > aside > .settings-resize {
  position: absolute;
  top: 0;
  right: -1px;
  bottom: 0;
  width: 1px;
  touch-action: none;
}

.settings-nav-search {
  margin: 8px 2px 6px;
  background: var(--surface);
}

.settings-search-results {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px 0;
}
.settings-search-item {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 7px 9px;
  border-radius: var(--radius-md);
  color: var(--text);
  text-align: left;
  transition: background-color 120ms ease;
}
.settings-search-item:hover {
  background: var(--surface);
}
.settings-search-item > svg {
  flex: 0 0 auto;
  color: var(--muted);
}
.settings-search-item > span {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}
.settings-search-item strong {
  overflow: hidden;
  font-size: var(--font-size-small);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.settings-search-item small {
  color: var(--faint);
  font-size: var(--font-size-micro);
}
.settings-search-empty {
  padding: 24px 10px;
  color: var(--faint);
  font-size: var(--font-size-small);
  text-align: center;
}

/* The bottom of the list fades where it is cut off, so a clipped category does
   not read as the one right above About. When everything fits, only padding
   sits in the faded band. */
.settings-page > aside > nav {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 4px 0 16px;
  mask-image: linear-gradient(to bottom, #000 calc(100% - 16px), transparent);
}
.settings-nav-group {
  display: grid;
  gap: 2px;
}
.settings-nav-group.is-bottom {
  flex: none;
  padding: 0 0 8px;
  border-top: 1px solid var(--border);
}
.settings-nav-label {
  padding: 4px 10px 2px;
}
.settings-nav-group > button {
  display: flex;
  align-items: center;
  gap: 9px;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--radius-md);
  color: var(--muted);
  font-size: var(--font-size-small);
  font-weight: 500;
  text-align: left;
  transition:
    background-color 120ms ease,
    color 120ms ease;
}
.settings-nav-group > button svg {
  flex: 0 0 auto;
}
.settings-nav-group > button:hover {
  background: color-mix(in srgb, var(--surface) 65%, transparent);
  color: var(--text);
}
.settings-nav-group > button.active {
  background: var(--surface);
  color: var(--text);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
}
.settings-nav-group > button.active svg {
  color: var(--accent-strong);
}

.settings-page > aside > footer {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  margin-top: auto;
  padding: 10px 10px 4px;
  border-top: 1px solid var(--border);
  font-size: var(--font-size-caption);
}
.settings-page > aside > footer strong,
.settings-page > aside > footer small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.settings-page > aside > footer small {
  color: var(--faint);
  font-size: var(--font-size-micro);
}

.settings-page > main {
  container: settings-content / inline-size;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  padding: 28px clamp(24px, 4vw, 56px) 88px;
}
.settings-page > main > * {
  max-width: 780px;
  margin-inline: auto;
}
.settings-page > main.is-wide > * {
  max-width: 1080px;
}
.settings-page > main > header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 16px;
  margin: 0 auto 20px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border);
}
.settings-page h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: -0.025em;
}
.settings-page > main > header p {
  margin: 4px 0 0;
  color: var(--muted);
  font-size: var(--font-size-small);
  line-height: 1.5;
}
.settings-save-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--muted);
  font-size: var(--font-size-caption);
  font-weight: 500;
}
.settings-save-pill.is-saved {
  border-color: color-mix(in srgb, var(--success) 30%, var(--border));
  color: var(--success);
}

.settings-page.has-details-panel {
  position: relative;
  grid-template-columns: var(--settings-nav-width) minmax(0, 1fr) clamp(340px, 32vw, 460px);
}
.settings-page.has-details-panel > main {
  padding-left: 24px;
  padding-right: 24px;
}
.settings-page > .settings-inspector {
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  padding: 0;
  border-right: 0;
  border-left: 1px solid var(--border);
  background: var(--surface);
}
@media (max-width: 1100px) {
  .settings-page.has-details-panel {
    grid-template-columns: var(--settings-nav-width) minmax(0, 1fr);
  }
  .settings-page > .settings-inspector {
    position: absolute;
    inset: 0 0 0 auto;
    z-index: 50;
    width: min(440px, 100%);
    box-shadow: -12px 0 32px rgba(14, 38, 31, 0.14);
  }
}
@media (max-width: 1180px) {
  .settings-page {
    --settings-nav-width: min(var(--settings-sidebar-width, 260px), 27%);
  }
  .settings-page > main {
    padding-inline: 24px;
  }
}
@media (max-width: 750px) {
  .settings-page {
    --settings-nav-width: clamp(7rem, 28%, 13rem);
    --settings-section-gap: 12px;
  }
  .settings-page > aside {
    padding: 8px 6px;
  }
  .settings-page > aside > .settings-resize {
    display: none;
  }
  .settings-back,
  .settings-nav-group > button {
    height: auto;
    min-height: 34px;
    padding: 6px;
    gap: 6px;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .settings-back {
    text-align: left;
  }
  .settings-back > svg,
  .settings-nav-search > svg {
    flex: none;
  }
  .settings-page > aside > nav {
    gap: 8px;
  }
  .settings-nav-group.is-bottom {
    padding-block: 4px;
  }
  .settings-nav-label {
    padding-inline: 6px;
    overflow-wrap: anywhere;
  }
  .settings-search-item strong {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .settings-page > aside > footer {
    padding: 5px 4px;
  }
  .settings-page > main,
  .settings-page.has-details-panel > main {
    padding: 18px 12px 32px;
  }
}
</style>
