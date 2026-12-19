<script setup lang="ts">
import { ResizablePanelGroup, ResizablePanel } from "@/components/ui/resizable";
import PixelPanel from "@/components/PixelPanel.vue";
import { useMediaQuery } from "@vueuse/core";
import {
  Sidebar,
  SidebarHeader,
  SidebarContent,
  SidebarMenuButton,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Badge } from "@/components/ui/badge";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { useSidebarResize } from "@/composables/usePanelResize";
import PanelResizeHandle from "@/components/PanelResizeHandle.vue";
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
  Plug,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Wand2,
  Wrench,
} from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import SearchField from "../../components/SearchField.vue";
import AboutPage from "./AboutPage.vue";
import KeyboardShortcuts from "./KeyboardShortcuts.vue";
import ExtensionsPanel from "./ExtensionsPanel.vue";
import ExtensionInspector from "./ExtensionInspector.vue";
import ModelInspector from "./ModelInspector.vue";
import ModelsPanel from "./ModelsPanel.vue";
import PixiePanel from "./PixiePanel.vue";
import McpPanel from "./McpPanel.vue";
import RemotePanel from "./RemotePanel.vue";
import SettingsRowsPanel from "./SettingsRowsPanel.vue";
import SkillsPanel from "./SkillsPanel.vue";
import UsageSettingsPanel from "./UsageSettingsPanel.vue";
import { useLayoutStore } from "../../stores/layout";
import { useSessionStore } from "../../stores/session";
import { useSettingsStore } from "../../stores/settings";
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
const session = useSessionStore();
const settingsStore = useSettingsStore();
const { t } = useI18n();

const inspectorFocus = createInspectorFocus();
// Created before the draft: the agent category's output-style select lists
// the loaded skills that opt in with an output-style marker.
const skillCtx = useSkills();
const outputStyleSkills = computed(() =>
  skillCtx.skills.value
    .filter((skill) => skillCtx.skillOwner.value === "canvas" && skill.outputStyle && !skill.disableModelInvocation)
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
const narrow = useMediaQuery("(max-width: 1100px)");
const { skills } = skillCtx;
const { extensions, selectedExtension } = extensionCtx;

const inspector = computed(() =>
  layout.settingsCategory === "extensions" && selectedExtension.value
    ? ExtensionInspector
    : layout.settingsCategory === "models" && selectedProvider.value
      ? ModelInspector
      : undefined,
);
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
  if (!narrow.value) inspectorFocus.restore();
}

// Sheet and inline details render the same controls in the same order. Keep
// the editing position through a remount without copying the field value.
let resumeInspector: (() => void) | undefined;
watch(narrow, (inSheet) => {
  resumeInspector = undefined;
  const active = document.activeElement;
  const panel = active?.closest(".settings-inspector");
  if (!panel || !(active instanceof HTMLElement)) return;
  const controls = "button, input, [tabindex]";
  const index = Array.from(panel.querySelectorAll(controls)).indexOf(active);
  if (index < 0) return;
  const start = active instanceof HTMLInputElement ? active.selectionStart : null;
  const end = active instanceof HTMLInputElement ? active.selectionEnd : null;
  const id = panel.id;
  resumeInspector = () => {
    const target = document.getElementById(id)?.querySelectorAll<HTMLElement>(controls)[index];
    target?.focus();
    if (target instanceof HTMLInputElement && start !== null && end !== null) target.setSelectionRange(start, end);
  };
  if (!inSheet) void nextTick(resumeInspectorFocus);
});
function resumeInspectorFocus(event?: Event) {
  if (!resumeInspector) return;
  event?.preventDefault();
  resumeInspector();
  resumeInspector = undefined;
}

const sidebarResize = useSidebarResize("settings");
const sidebarWidth = sidebarResize.width;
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
  mcp: ["mcp", t("settings.categories.mcp"), Plug],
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
  { id: "workflow", items: ["models", "agent", "tools", "mcp", "skills", "pixie"].map((id) => categoryMap.value[id]!) },
  { id: "workspace", items: ["sessions", "usage", "extensions"].map((id) => categoryMap.value[id]!) },
  { id: "system", items: ["shell", "remote", "experimental", "about"].map((id) => categoryMap.value[id]!) },
]);

const activeCategory = computed(() => categoryMap.value[layout.settingsCategory]);
const isAbout = computed(() => layout.settingsCategory === "about");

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
  if (!item.path) {
    mainEl.value?.parentElement?.querySelector<HTMLElement>('[data-settings-category][aria-current="page"]')?.focus();
  } else {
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
    if (layout.settingsCategory === "agent" && skillCtx.skillOwner.value !== "canvas")
      skillCtx.skillOwner.value = "canvas";
    else void skillCtx.loadSkills();
    void extensionCtx.loadExtensions();
  },
  { immediate: true },
);
</script>

<template>
  <ResizablePanelGroup id="pix-settings" direction="horizontal" as-child v-if="draft"
    ><div
      style="display: grid"
      class="settings-page"
      :class="{ 'has-details-panel': inspector && !narrow }"
      :style="{ '--settings-sidebar-width': `${sidebarWidth}px` }"
    >
      <PixelPanel :resize="sidebarResize"
        ><Sidebar>
          <SidebarHeader class="p-0"
            ><Button variant="ghost" class="settings-back" @click="close">
              <ArrowLeft data-icon="inline-start" />{{ t("settings.back") }}
            </Button>
            <SearchField
              ref="searchField"
              v-model="navQuery"
              class="settings-nav-search mx-0.5 mb-1.5"
              :placeholder="t('settings.searchPlaceholder')"
              :aria-label="t('settings.searchSettings')"
              @keydown.enter.prevent="searchResults[0] && selectSearchResult(searchResults[0])"
            /> </SidebarHeader
          ><SidebarContent v-if="navQuery.trim()" class="gap-0.5 py-1">
            <Button
              variant="ghost"
              size="sm"
              class="settings-search-item h-auto justify-start gap-2 py-2 text-left"
              v-for="item in searchResults"
              :key="item.key"
              type="button"
              @click="selectSearchResult(item)"
            >
              <component data-icon="inline-start" :is="item.icon" aria-hidden="true" />
              <span class="flex min-w-0 flex-col gap-0.5">
                <strong class="truncate">{{ item.label }}</strong>
                <small v-if="item.path" class="truncate">{{ item.categoryLabel }}</small>
              </span>
            </Button>
            <Empty v-if="!searchResults.length" variant="plain" role="status"
              ><EmptyDescription>{{ t("settings.searchNoResults") }}</EmptyDescription></Empty
            >
          </SidebarContent>

          <SidebarContent v-show="!navQuery.trim()" class="py-1"
            ><nav class="flex flex-col gap-3 max-[750px]:gap-2">
              <SidebarGroup v-for="group in categoryGroups" :key="group.id" class="settings-nav-group p-0">
                <SidebarGroupLabel class="ui-eyebrow settings-nav-label h-auto">{{
                  t(`settings.navGroups.${group.id}`)
                }}</SidebarGroupLabel><SidebarMenu class="gap-0.5"
                  ><SidebarMenuItem v-for="category in group.items" :key="category[0]">
                    <SidebarMenuButton
                      :is-active="layout.settingsCategory === category[0]"
                      class="min-h-control-sm"
                      type="button"
                      :data-settings-category="category[0]"
                      :aria-current="layout.settingsCategory === category[0] ? 'page' : undefined"
                      @click="layout.settingsCategory = category[0]"
                    >
                      <component data-icon="inline-start" :is="category[2]" aria-hidden="true" />
                      {{ category[1] }}
                    </SidebarMenuButton></SidebarMenuItem
                  ></SidebarMenu
                >
              </SidebarGroup>
            </nav></SidebarContent
          >
          <PanelResizeHandle
            class="settings-resize"
            :resize="sidebarResize"
            :label="t('settings.resizeNav')"
          /> </Sidebar
      ></PixelPanel>

      <ResizablePanel as-child :order="2" :min-size="0"
        ><main
          style="overflow: auto"
          ref="mainEl"
          :class="{ 'is-about': isAbout }"
          :aria-label="isAbout ? activeCategory?.[1] : undefined"
        >
          <header v-if="!isAbout">
            <div>
              <h1>{{ activeCategory?.[1] }}</h1>
              <p>{{ categoryDescription }}</p>
            </div>
            <Badge
              variant="outline"
              v-if="settingsStore.themeSaving || saveStatus !== 'idle' || pendingEdits.size"
              class="settings-save-pill"
              :class="{ 'is-saved': !settingsStore.themeSaving && !pendingEdits.size && saveStatus === 'saved' }"
              role="status"
            >
              <Spinner
                v-if="settingsStore.themeSaving || saveStatus === 'saving'"
                class="size-[12px]"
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
            </Badge>
          </header>

          <KeyboardShortcuts
            ref="shortcutsPage"
            :highlighted-path="highlightedPath"
            v-show="layout.settingsCategory === 'shortcuts'"
          />
          <ModelsPanel v-if="layout.settingsCategory === 'models'" />
          <McpPanel v-else-if="layout.settingsCategory === 'mcp'" />
          <SkillsPanel v-else-if="layout.settingsCategory === 'skills'" />
          <PixiePanel v-else-if="layout.settingsCategory === 'pixie'" :highlighted-path="highlightedPath" />
          <UsageSettingsPanel v-else-if="layout.settingsCategory === 'usage'" :highlighted-path="highlightedPath" />
          <RemotePanel v-else-if="layout.settingsCategory === 'remote'" />
          <ExtensionsPanel v-else-if="layout.settingsCategory === 'extensions'" />
          <AboutPage v-else-if="isAbout" />
          <SettingsRowsPanel v-else-if="layout.settingsCategory !== 'shortcuts'" /></main
      ></ResizablePanel>
      <Sheet v-if="narrow && inspector" :open="true" @update:open="!$event && closeDetailsPanel()">
        <SheetContent
          :show-close-button="false"
          :aria-describedby="undefined"
          class="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[440px]"
          @open-auto-focus="resumeInspectorFocus"
          @close-auto-focus.prevent="!inspector && inspectorFocus.restore()"
        >
          <SheetTitle class="sr-only">{{ activeCategory?.[1] }}</SheetTitle>
          <component :is="inspector" />
        </SheetContent>
      </Sheet>
      <component v-else-if="inspector" :is="inspector" /></div
  ></ResizablePanelGroup>
</template>

<style scoped>
.settings-page {
  --settings-section-gap: 20px;
  --settings-nav-width: var(--settings-sidebar-width, 260px);
  grid-template-columns: var(--settings-nav-width) minmax(0, 1fr);
  width: 100%;
  height: 100%;
  background: var(--background);
}
.settings-page > aside {
  position: relative;
  padding: 12px 10px;
  border-right: 1px solid var(--border);
}
.settings-nav-label {
  padding: 4px 10px 2px;
}
.settings-page > main {
  container: settings-content / inline-size;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  padding: 32px clamp(24px, 4vw, 56px) 64px;
}
.settings-page > main.is-about {
  display: flex;
  flex-direction: column;
  justify-content: safe center;
  padding-block: 24px clamp(24px, 10vh, 112px);
}
.settings-page > main > * {
  max-width: 960px;
  margin-inline: auto;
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
  .settings-nav-group [data-settings-category] {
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
  .settings-nav-label {
    padding-inline: 6px;
    overflow-wrap: anywhere;
  }
  .settings-search-item strong,
  .settings-search-item small {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .settings-page > main,
  .settings-page.has-details-panel > main {
    padding: 18px 12px 32px;
  }
}
</style>
