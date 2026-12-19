<script setup lang="ts">
import { Field } from "@/components/ui/field";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import ActionHint from "@/components/ActionHint.vue";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { InputGroup, InputGroupInput, InputGroupAddon, InputGroupButton } from "@/components/ui/input-group";
import { Input } from "@/components/ui/input";
import {
  ArrowUpRight,
  ChevronRight,
  FileText,
  FolderOpen,
  FolderTree,
  GitBranch,
  Globe,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  X,
} from "@lucide/vue";
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from "@/components/ui/resizable";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { copyText, desktop } from "../../api";
import { useLayoutStore, type ContentTab } from "../../stores/layout";
import { useNoticeStore } from "../../stores/notice";
import { useWorkspaceStore, type WorkspaceTab } from "../../stores/workspace";
import { useSessionStore } from "../../stores/session";
import { whenTransitionsSettle } from "../../lib/frame";
import type { FileNode } from "../../../shared/types";
import FileTree from "./FileTree.vue";
import { filterFileTree } from "./file-tree";
import TerminalView from "./TerminalView.vue";
import FileDiff from "./FileDiff.vue";
import PdfView from "./PdfView.vue";
import MarkdownRenderer from "../../components/MarkdownRenderer.vue";

const layout = useLayoutStore();
const notice = useNoticeStore();
const workspace = useWorkspaceStore();
const session = useSessionStore();
const terminalConnected = computed(
  () =>
    !workspace.project?.remote ||
    Boolean(session.projects.find((record) => record.id === session.activeProjectId)?.connected),
);
const { t } = useI18n();

// Freeze percent constraints once per group, after its ancestors finish opening.
// A nonzero width (or a pause in resize delivery) can still be mid-transition.
// Remeasuring on ordinary renders would reset the user's dragged tree ratio.
const fileGroup = ref<{ $el: HTMLElement }>();
const filesMeasured = ref(false);
const fileGroupWidth = ref(0);
const pct = (px: number) => Math.min(95, Math.max(0, (px / Math.max(1, fileGroupWidth.value)) * 100));
const fileTreeOpen = ref(true);
// The tree opens 200px wide and can be dragged down to 180px, unless that
// would leave the editor less than its toolbar needs: two icon buttons, Edit
// and Save. In a narrow panel the tree opens with whatever room is left, and
// since it cannot give up more, only collapsing it widens the editor. With
// too little room to read a file name from it starts closed instead; the
// toolbar button still opens it.
const FILE_TREE_WIDTH = 200;
const FILE_TREE_MIN_WIDTH = 180;
const FILE_TREE_OPEN_MIN_WIDTH = 100;
const FILE_EDITOR_MIN_WIDTH = 200;
// Without a measured width (no ResizeObserver) there is no room to divide:
// keep the plain bounds so the tree still renders there.
const fileTreeRoom = computed(() =>
  fileGroupWidth.value > 0 ? fileGroupWidth.value - FILE_EDITOR_MIN_WIDTH : FILE_TREE_WIDTH,
);
const fileEditorMin = computed(() => (fileGroupWidth.value > 0 ? Math.max(20, pct(FILE_EDITOR_MIN_WIDTH)) : 20));
const fileTreeDefault = computed(() => (fileTreeOpen.value ? pct(Math.min(FILE_TREE_WIDTH, fileTreeRoom.value)) : 0));
const fileTreeMin = computed(() => pct(Math.min(FILE_TREE_MIN_WIDTH, fileTreeRoom.value)));
// The bounds are derived from the width passed here and from no later one.
function settleFileGroup(width: number) {
  fileGroupWidth.value = width;
  if (fileTreeRoom.value < FILE_TREE_OPEN_MIN_WIDTH) fileTreeOpen.value = false;
  filesMeasured.value = true;
}
watch(
  () => fileGroup.value?.$el,
  (element, _, onCleanup) => {
    filesMeasured.value = false;
    fileGroupWidth.value = 0;
    if (!(element instanceof HTMLElement)) return;
    if (typeof ResizeObserver === "undefined") {
      settleFileGroup(element.getBoundingClientRect().width);
      return;
    }
    const controller = new AbortController();
    let measuring = false;
    const observer = new ResizeObserver(async () => {
      if (controller.signal.aborted || measuring || element.getBoundingClientRect().width <= 0) return;
      measuring = true;
      await whenTransitionsSettle((target) => target.contains(element), Infinity, controller.signal);
      if (controller.signal.aborted) return;
      measuring = false;
      const width = element.getBoundingClientRect().width;
      if (width <= 0) return;
      observer.disconnect();
      settleFileGroup(width);
    });
    onCleanup(() => {
      controller.abort();
      observer.disconnect();
    });
    observer.observe(element);
  },
  { flush: "post" },
);
const address = ref(workspace.browserUrl);
function resetAddress() {
  address.value = workspace.browserUrl;
}
watch([() => workspace.browserUrl, () => workspace.activeTab, () => layout.contentSection], resetAddress);
function submitAddress() {
  try {
    workspace.openBrowser(address.value);
    resetAddress();
  } catch {
    notice.showNotice(t("tools.invalidUrl"), "error");
  }
}
const fileQuery = ref("");
const fileTreePanel = ref<{ collapse: () => void; expand: () => void }>();
// reka emits a spurious expand when a collapsible panel first gains a size,
// which used to revert a hide clicked before the panel mounted. Only an
// expand that follows a real collapse reopens the tree.
let fileTreeCollapsed = false;
function fileTreeCollapse() {
  fileTreeCollapsed = true;
  fileTreeOpen.value = false;
}
function fileTreeExpand() {
  if (!fileTreeCollapsed) return;
  fileTreeCollapsed = false;
  fileTreeOpen.value = true;
}
const lineNumbers = ref<HTMLElement>();
const fileEditor = ref<InstanceType<typeof Textarea>>();
const tools: { id: ContentTab; label: string; icon: unknown }[] = [
  { id: "files", label: "tools.files", icon: FolderTree },
  { id: "changes", label: "tools.changes", icon: GitBranch },
  { id: "terminal", label: "tools.terminal", icon: Terminal },
  { id: "browser", label: "tools.browser", icon: Globe },
  { id: "output", label: "tools.output", icon: FileText },
  { id: "events", label: "tools.events", icon: FileText },
];
const panelTools = tools.filter((tool) => ["files", "terminal", "browser"].includes(tool.id));
const toolById = (id: ContentTab) => tools.find((tool) => tool.id === id)!;
const active = computed(() => workspace.active);
const activeIndex = computed(() => workspace.tabs.findIndex((tab) => tab.id === active.value?.id));
function activateWorkspaceTab(index: unknown) {
  if (typeof index === "number" && workspace.tabs[index]) workspace.activeTab = workspace.tabs[index].id;
}
const workspaceSection = computed(() => ["browser", "changes"].includes(layout.contentSection));
const fileTabs = computed(() => workspace.tabs.filter((tab) => tab.kind === "file"));
const activeFile = computed(() => fileTabs.value.find((tab) => tab.id === workspace.activeTab) ?? fileTabs.value[0]);
const activeToolTab = computed(() =>
  layout.contentSection === "files" && activeFile.value
    ? fileTabs.value.indexOf(activeFile.value)
    : layout.contentSection,
);
function activateTab(value: string | number) {
  if (value === activeToolTab.value) return;
  const file = typeof value === "number" ? fileTabs.value[value] : undefined;
  if (file) {
    selectFile(file);
    return;
  }
  const tool = layout.contentTabs.find((id) => id === value);
  if (tool) layout.selectTool(tool);
}
const filteredFiles = computed(() => filterFileTree(workspace.files, fileQuery.value));
const terminalProjectKey = computed(() => JSON.stringify(workspace.project ?? {}));
watch(
  () =>
    layout.contentSection === "files" &&
    fileTreeOpen.value &&
    !layout.layout.collapsed.content &&
    terminalConnected.value &&
    terminalProjectKey.value,
  (visible, _, onCleanup) => {
    if (!visible || !workspace.project) return;
    let stopped = false;
    let refreshing = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (stopped || refreshing) return;
      clearTimeout(timer);
      refreshing = true;
      try {
        if (!document.hidden) await workspace.loadFiles();
      } finally {
        refreshing = false;
        if (!stopped) timer = setTimeout(refresh, 2000);
      }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    onCleanup(() => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    });
  },
  { immediate: true },
);
const breadcrumb = computed(() => activeFile.value?.path?.split("/") ?? []);
const gutter = computed(() => {
  const lines = activeFile.value?.document?.content.split("\n").length ?? 1;
  return Array.from({ length: lines }, (_, index) => index + 1).join("\n");
});
const isPdf = computed(() => activeFile.value?.document?.language === "pdf");
const isMarkdown = computed(() => activeFile.value?.document?.language === "markdown");
// Oversized binary documents arrive without a dataUrl; text previews keep
// their (bounded) content and stay in the editor instead.
const tooLarge = computed(() => {
  const document = activeFile.value?.document;
  return Boolean(document?.truncated && !document.dataUrl && !document.content);
});
const markdownEditing = ref(false);
watch(
  () => activeFile.value?.id,
  () => {
    markdownEditing.value = false;
  },
);

watch(
  [() => activeFile.value, () => activeFile.value?.line, () => layout.contentSection],
  async () => {
    const tab = activeFile.value;
    const line = tab?.line;
    if (
      !tab?.document ||
      !line ||
      layout.contentSection !== "files" ||
      tab.document.dataUrl ||
      isPdf.value ||
      tooLarge.value
    )
      return;
    markdownEditing.value = true;
    await nextTick();
    const editor: HTMLTextAreaElement | undefined = fileEditor.value?.$el;
    if (!editor || activeFile.value !== tab || tab.line !== line || layout.contentSection !== "files") return;
    const lines = editor.value.split("\n");
    const index = Math.min(line, lines.length) - 1;
    const start = lines.slice(0, index).reduce((offset, value) => offset + value.length + 1, 0);
    editor.focus();
    editor.setSelectionRange(start, start + lines[index]!.length);
    const style = getComputedStyle(editor);
    const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5 || 20;
    editor.scrollTop = Math.max(0, index * lineHeight - editor.clientHeight / 2 + lineHeight);
    if (lineNumbers.value) lineNumbers.value.scrollTop = editor.scrollTop;
    tab.line = undefined;
  },
  { immediate: true, flush: "post" },
);

async function openFile(path: string) {
  await workspace.openFile(path);
}

// Absolute tree paths keep the project root's separator style — drive-letter
// and UNC roots use "\", POSIX (local or remote) roots use "/".
function absoluteTreePath(node: FileNode): string {
  const root = workspace.project?.path ?? "";
  const separator = /^([a-zA-Z]:\\|\\\\)/.test(root) ? "\\" : "/";
  return `${root.replace(/[\\/]+$/, "")}${separator}${node.path}`;
}

async function copyTreePath(node: FileNode) {
  const value = absoluteTreePath(node);
  try {
    await copyText(value);
    notice.showNotice(t("common.copied"));
  } catch {
    notice.showNotice(t("common.copyFailed"), "error");
  }
}

async function openTreePath(node: FileNode) {
  try {
    await desktop.invoke("app.openPath", { path: node.path });
  } catch {
    notice.showNotice(t("tools.openFailed"), "error");
  }
}

async function openTreeWith(node: FileNode) {
  try {
    await desktop.invoke("app.openWith", { path: node.path });
  } catch {
    notice.showNotice(t("tools.openFailed"), "error");
  }
}

// Linux renders registered .desktop applications as a submenu; the lists are
// per row and loaded when its menu opens.
const treeOpenWithApps = ref<Record<string, { id: string; name: string }[]>>({});
const appsForTreeNode = (node: FileNode) => treeOpenWithApps.value[node.path] ?? [];

async function treeMenuOpened(node: FileNode) {
  if (!/^Linux/i.test(navigator.platform) || treeOpenWithApps.value[node.path]) return;
  try {
    treeOpenWithApps.value[node.path] = await desktop.invoke("app.openWithApps", { path: node.path });
  } catch {
    treeOpenWithApps.value[node.path] = [];
  }
}

async function openTreeWithApp(node: FileNode, appId: string) {
  try {
    await desktop.invoke("app.openWithApp", { path: node.path, appId });
  } catch {
    notice.showNotice(t("tools.openFailed"), "error");
  }
}

function editorInput(event: Event) {
  const tab = activeFile.value;
  if (tab?.document) tab.document.content = (event.target as HTMLTextAreaElement).value;
}

function editorScroll(event: Event) {
  if (lineNumbers.value) lineNumbers.value.scrollTop = (event.target as HTMLTextAreaElement).scrollTop;
}

function selectFile(tab: WorkspaceTab) {
  layout.selectTool("files");
  workspace.activeTab = tab.id;
}

function closeFile(id: string) {
  workspace.closeTab(id);
  if (fileTabs.value.length) workspace.activeTab = fileTabs.value[0]!.id;
}

function toggleFileTree() {
  // The ref flips first so unmeasured environments (jsdom, where the splitter
  // never initializes) still toggle the aside; collapse()/expand() assert
  // there, and @collapse/@expand re-confirm the ref once they run for real.
  const opening = !fileTreeOpen.value;
  fileTreeOpen.value = opening;
  try {
    if (opening) fileTreePanel.value?.expand();
    else fileTreePanel.value?.collapse();
  } catch {}
}

async function save(tab: WorkspaceTab) {
  if (tab.document) await workspace.saveFile(tab, tab.document.content);
}
</script>

<template>
  <Tabs as="section" class="panel tool-panel gap-0" :model-value="activeToolTab" @update:model-value="activateTab">
    <header class="tool-tabs-bar">
      <TabsList as="nav" class="tool-tabs" variant="line" :aria-label="t('tools.openTools')">
        <template v-for="id in layout.contentTabs" :key="id">
          <div
            v-if="id === 'files' && !fileTabs.length"
            class="tool-tab"
            data-tool-tab="files"
            :class="{ active: layout.contentSection === 'files' }"
          >
            <TabsTrigger class="tool-tab-main" value="files" @click="activateTab('files')">
              <FileText data-icon="inline-start" aria-hidden="true" />
              <span>{{ t("tools.openFile") }}</span>
            </TabsTrigger>
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              class="tool-tab-close mr-1"
              :aria-label="t('tools.closeTab', { name: t('tools.openFile') })"
              @click="layout.closeTool('files')"
            >
              <X data-icon="inline-start" />
            </Button>
          </div>

          <template v-else-if="id === 'files'">
            <div
              v-for="(tab, index) in fileTabs"
              :key="tab.id"
              class="tool-tab file-tool-tab"
              data-tool-tab="files"
              :data-file-tab="tab.path"
              :class="{ active: layout.contentSection === 'files' && activeFile?.id === tab.id }"
            >
              <TabsTrigger class="tool-tab-main" :value="index" @click="activateTab(index)">
                <FileText data-icon="inline-start" aria-hidden="true" />
                <span>{{ tab.title }}</span>
              </TabsTrigger>
              <Button
                variant="ghost"
                size="icon-xs"
                type="button"
                class="tool-tab-close mr-1"
                :aria-label="t('tools.closeTab', { name: tab.title })"
                @click="closeFile(tab.id)"
              >
                <X data-icon="inline-start" />
              </Button>
            </div>
          </template>

          <div v-else class="tool-tab" :data-tool-tab="id" :class="{ active: layout.contentSection === id }">
            <TabsTrigger class="tool-tab-main" :value="id" @click="activateTab(id)">
              <component :is="toolById(id).icon" data-icon="inline-start" aria-hidden="true" />
              <span>{{ t(toolById(id).label) }}</span>
            </TabsTrigger>
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              class="tool-tab-close mr-1"
              :aria-label="t('tools.closeTab', { name: t(toolById(id).label) })"
              @click="layout.closeTool(id)"
            >
              <X data-icon="inline-start" />
            </Button>
          </div>
        </template>
      </TabsList>

      <DropdownMenu v-if="layout.contentTabs.length">
        <DropdownMenuTrigger as-child
          ><ActionHint :label="t('tools.newToolTab')">
            <Button data-action="add-tool-tab" variant="ghost" size="icon">
              <Plus data-icon="inline-start" />
            </Button> </ActionHint
        ></DropdownMenuTrigger>
        <DropdownMenuContent
          data-tool-tab-menu
          class="w-[230px] min-w-0 max-w-[calc(100vw-24px)]"
          align="end"
          :side-offset="5"
          :collision-padding="12"
        >
          <DropdownMenuGroup>
            <DropdownMenuItem
              v-for="tool in panelTools"
              :key="tool.id"
              :data-tool-menu="tool.id"
              @select="layout.openTool(tool.id)"
            >
              <component :is="tool.icon" />
              <span>{{ t(tool.label) }}</span>
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </header>

    <TabsContent v-if="layout.contentTabs.includes('terminal')" value="terminal" class="contents" force-mount>
      <TerminalView
        v-show="layout.contentSection === 'terminal'"
        :active="layout.contentSection === 'terminal'"
        :project-key="terminalProjectKey"
        :connected="terminalConnected"
      />
    </TabsContent>

    <div v-if="layout.contentSection === 'home'" class="tool-home">
      <Button
        variant="outline"
        class="h-auto min-h-12 justify-start gap-3"
        v-for="tool in panelTools"
        :key="tool.id"
        type="button"
        :data-tool-section="tool.id"
        @click="layout.openTool(tool.id)"
      >
        <component data-icon="inline-start" :is="tool.icon" />
        <span>{{ t(tool.label) }}</span>
        <ChevronRight data-icon="inline-end" class="ml-auto" />
      </Button>
    </div>

    <TabsContent as="pre" value="output" v-else-if="layout.contentSection === 'output'" class="log-view full-tool">{{
      workspace.utilityOutput || t("tools.noOutput")
    }}</TabsContent>
    <TabsContent as="pre" value="events" v-else-if="layout.contentSection === 'events'" class="log-view full-tool">{{
      workspace.events.join("\n") || t("tools.noEvents")
    }}</TabsContent>

    <template v-else-if="layout.contentSection === 'files'">
      <!-- The tree's bounds are percents frozen at the group's settled width:
           live-derived percents changed on every workbench drag, which made
           reka re-initialize the layout and reset the tree to its default,
           while px units froze the width instead of letting the tree shrink
           with the panel. The tree waits for its opening transitions before
           mounting. The panel itself stays mounted
           while collapsed so its handle can drag it back out (reka snaps a
           collapsible panel shut past min-size and reopens past the halfway
           point); the button restores the pre-collapse width. No auto-save-
           id: the tree always opens at the default width, or in a narrow
           panel with the room the editor's toolbar leaves it. -->
      <ResizablePanelGroup ref="fileGroup" id="pix-file-workspace" direction="horizontal" class="file-workspace">
        <ResizablePanel
          v-if="filesMeasured"
          ref="fileTreePanel"
          id="file-tree-panel"
          :order="1"
          collapsible
          :collapsed-size="0"
          :default-size="fileTreeDefault"
          :min-size="fileTreeMin"
          :max-size="pct(800)"
          @collapse="fileTreeCollapse"
          @expand="fileTreeExpand"
        >
          <aside v-if="fileTreeOpen" class="file-explorer">
            <div class="file-filter">
              <Search :size="14" />
              <Input
                v-model="fileQuery"
                type="search"
                :placeholder="t('tools.filterFiles')"
                :aria-label="t('tools.filterFiles')"
              />
            </div>
            <div class="file-tree">
              <FileTree
                :key="fileQuery"
                :nodes="filteredFiles"
                :query="fileQuery"
                :active-path="activeFile?.path"
                :local="!workspace.project?.remote"
                :open-with-apps="appsForTreeNode"
                @open="openFile"
                @expand="workspace.loadChildren"
                @copy-path="copyTreePath"
                @open-external="openTreePath"
                @open-with="openTreeWith"
                @open-with-app="openTreeWithApp"
                @menu-open="treeMenuOpened"
              />
              <Empty v-if="fileQuery && !filteredFiles.length" variant="plain" role="status"
                ><EmptyDescription>{{ t("tools.noMatchingFiles") }}</EmptyDescription></Empty
              >
            </div>
          </aside>
        </ResizablePanel>

        <!-- Gated with the tree: a handle without both panels makes reka's
             drag assert, and dragging before the group settles can
             only misresize anyway. Stays mounted once the tree is collapsed —
             the handle is what drags a collapsed tree back out. -->
        <ResizableHandle
          v-if="filesMeasured"
          class="resize-handle file-resize-handle"
          :class="{ 'is-collapsed': !fileTreeOpen }"
          :aria-label="t('tools.resizeTree')"
        />

        <ResizablePanel id="file-editor-panel" :order="2" :min-size="fileEditorMin">
          <TabsContent :key="activeToolTab" :value="activeToolTab" as="main" class="file-main">
            <header class="file-toolbar">
              <Breadcrumb class="file-breadcrumb min-w-0" :aria-label="t('tools.filePath')">
                <BreadcrumbList class="flex-nowrap gap-1"
                  ><BreadcrumbItem class="min-w-0"
                    ><span class="truncate">{{
                      workspace.project?.name ?? workspace.project?.path
                    }}</span></BreadcrumbItem
                  >
                  <template v-for="(part, index) in breadcrumb" :key="`${index}:${part}`">
                    <BreadcrumbSeparator /><BreadcrumbItem class="min-w-0"
                      ><BreadcrumbPage v-if="index === breadcrumb.length - 1" class="truncate">{{
                        part
                      }}</BreadcrumbPage
                      ><span class="truncate" v-else>{{ part }}</span></BreadcrumbItem
                    >
                  </template></BreadcrumbList
                ></Breadcrumb
              >
              <div class="file-toolbar-actions">
                <ActionHint :label="t('tools.refreshFiles')"
                  ><Button variant="ghost" size="icon" @click="workspace.loadFiles()">
                    <RefreshCw data-icon="inline-start" /> </Button
                ></ActionHint>
                <ActionHint :label="fileTreeOpen ? t('tools.hideTree') : t('tools.showTree')"
                  ><Button
                    variant="ghost"
                    size="icon"
                    :aria-pressed="fileTreeOpen"
                    data-action="toggle-file-tree"
                    @click="toggleFileTree"
                  >
                    <PanelLeft data-icon="inline-start" /> </Button
                ></ActionHint>
                <Button
                  v-if="isMarkdown && (!activeFile?.document?.readonly || markdownEditing)"
                  size="sm"
                  :aria-pressed="markdownEditing"
                  data-action="toggle-markdown-edit"
                  @click="markdownEditing = !markdownEditing"
                  >{{ markdownEditing ? t("tools.preview") : t("tools.edit") }}</Button
                >
                <Button
                  v-if="activeFile?.document && !activeFile.document.readonly"
                  size="sm"
                  @click="save(activeFile)"
                  >{{ t("common.save") }}</Button
                >
              </div>
            </header>

            <Empty v-if="!activeFile" variant="plain" class="file-empty flex-1 gap-2"
              ><EmptyMedia aria-hidden="true"><FolderOpen :size="28" /></EmptyMedia
              ><EmptyTitle>{{ t("tools.openFile") }}</EmptyTitle>
              <EmptyDescription>{{ t("tools.selectFile") }}</EmptyDescription>
            </Empty>

            <Empty v-else-if="tooLarge" variant="plain" class="file-empty flex-1 gap-2" data-file-too-large
              ><EmptyMedia aria-hidden="true"><FileText :size="28" /></EmptyMedia
              ><EmptyTitle>{{ t("tools.fileTooLarge") }}</EmptyTitle>
            </Empty>

            <PdfView v-else-if="isPdf" class="full-tool" :data-url="activeFile?.document?.dataUrl ?? ''" />

            <div v-else-if="activeFile.document?.dataUrl" class="image-preview">
              <img :src="activeFile.document.dataUrl" :alt="activeFile.title" />
            </div>

            <div v-else-if="isMarkdown && !markdownEditing" class="file-markdown" data-markdown-preview>
              <MarkdownRenderer
                :content="activeFile.document?.content ?? ''"
                :custom-id="activeFile.id"
                :file-path="activeFile.path"
              />
            </div>

            <div v-else-if="activeFile.document" class="code-editor">
              <pre ref="lineNumbers" aria-hidden="true">{{ gutter }}</pre>
              <Textarea
                ref="fileEditor"
                class="file-editor field-sizing-fixed"
                :readonly="activeFile.document.readonly"
                :model-value="activeFile.document.content"
                :aria-label="t('tools.editFile', { name: activeFile.title })"
                @input="editorInput"
                @scroll="editorScroll"
              />
            </div>
          </TabsContent>
        </ResizablePanel>
      </ResizablePanelGroup>
    </template>

    <TabsContent
      v-else-if="workspaceSection"
      :key="layout.contentSection"
      :value="layout.contentSection"
      class="contents"
    >
      <div
        v-if="active?.kind !== 'turn-change' && (layout.contentSection !== 'browser' || active?.kind !== 'browser')"
        class="tool-explorer"
        :class="{ expanded: !workspace.tabs.length }"
      >
        <template v-if="layout.contentSection === 'changes'">
          <Button
            variant="ghost"
            size="sm"
            v-for="change in workspace.git.changes"
            :key="change.path"
            type="button"
            class="change-item"
            @click="workspace.openChange(change.path)"
          >
            <b>{{ change.status }}</b><span>{{ change.path }}</span>
          </Button>
          <Empty v-if="!workspace.git.available" variant="plain" role="status"
            ><EmptyDescription>{{ t("tools.gitUnavailable") }}</EmptyDescription></Empty
          >
          <Empty v-else-if="!workspace.git.changes.length" variant="plain" role="status"
            ><EmptyDescription>{{ t("tools.clean") }}</EmptyDescription></Empty
          >
        </template>

        <form v-else class="browser-launch flex flex-col gap-2 p-3" @submit.prevent="submitAddress">
          <Field orientation="horizontal">
            <Input
              v-model="address"
              @keydown.esc.stop.prevent="resetAddress"
              :aria-label="t('tools.searchUrl')"
              :placeholder="t('tools.searchUrl')"
            />
            <Button type="submit" size="sm">{{ t("common.open") }}</Button></Field
          >
          <nav class="flex gap-1.5">
            <Button variant="outline" size="xs" type="button" @click="workspace.openBrowser('https://pi.dev')"
              >pi.dev</Button
            >
            <Button variant="outline" size="xs" type="button" @click="workspace.openBrowser('https://github.com')"
              >GitHub</Button
            >
          </nav>
        </form>
      </div>

      <Tabs
        v-if="workspace.tabs.length"
        class="min-h-0 flex-1 gap-0"
        :model-value="activeIndex"
        @update:model-value="activateWorkspaceTab"
      >
        <TabsList as="nav" class="workspace-tabs tool-tabs" variant="line" :aria-label="t('tools.openTools')">
          <div
            v-for="(tab, index) in workspace.tabs"
            :key="tab.id"
            class="tool-tab"
            :class="{ active: index === activeIndex }"
          >
            <TabsTrigger class="tool-tab-main" :value="index" @click="activateWorkspaceTab(index)"
              ><span>{{ tab.title }}</span></TabsTrigger
            >
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              class="tool-tab-close mr-1"
              :aria-label="t('tools.closeTab', { name: tab.title })"
              @click="workspace.closeTab(tab.id)"
              ><X data-icon="inline-start"
            /></Button></div
        ></TabsList>
        <TabsContent v-if="active" :key="active.id" :value="activeIndex" class="workspace-view">
          <template v-if="active.kind === 'file' && active.document">
            <div class="editor-header">
              <span>{{ active.path }}</span>
              <Button
                v-if="active.document.language === 'markdown' && (!active.document.readonly || markdownEditing)"
                size="sm"
                :aria-pressed="markdownEditing"
                @click="markdownEditing = !markdownEditing"
                >{{ markdownEditing ? t("tools.preview") : t("tools.edit") }}</Button
              >
              <Button size="sm" @click="save(active)">{{ t("common.save") }}</Button>
            </div>
            <Empty
              v-if="active.document.truncated && !active.document.dataUrl && !active.document.content"
              variant="plain"
              class="file-empty flex-1 gap-2"
              data-file-too-large
              ><EmptyMedia aria-hidden="true"><FileText :size="28" /></EmptyMedia
              ><EmptyTitle>{{ t("tools.fileTooLarge") }}</EmptyTitle>
            </Empty>
            <PdfView
              v-else-if="active.document.language === 'pdf'"
              class="full-tool"
              :data-url="active.document.dataUrl ?? ''"
            />
            <div
              v-else-if="active.document.language === 'markdown' && !markdownEditing"
              class="file-markdown"
              data-markdown-preview
            >
              <MarkdownRenderer :content="active.document.content" :custom-id="active.id" :file-path="active.path" />
            </div>
            <Textarea
              v-else
              class="file-editor field-sizing-fixed"
              :aria-label="t('tools.editFile', { name: active.title })"
              :readonly="active.document.readonly"
              :model-value="active.document.content"
              @input="editorInput"
            />
          </template>
          <pre v-else-if="active.kind === 'changes'" class="diff-view">{{
            workspace.diff || t("tools.noChanges")
          }}</pre>
          <FileDiff v-else-if="active.kind === 'turn-change'" :patch="active.patch ?? ''" />
          <template v-else-if="active.kind === 'browser'">
            <form class="browser-bar shrink-0 border-b p-1" @submit.prevent="submitAddress">
              <Field orientation="horizontal" class="gap-1">
                <InputGroup class="h-control-sm">
                  <InputGroupInput
                    v-model="address"
                    :aria-label="t('tools.searchUrl')"
                    class="h-full text-xs"
                    @keydown.esc.stop.prevent="resetAddress"
                  />
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton type="submit">{{ t("common.go") }}</InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
                <ActionHint :label="t('tools.openExternally')">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    :disabled="!active.url"
                    @click="active.url && desktop.invoke('app.openExternal', { url: active.url })"
                  >
                    <ArrowUpRight data-icon="inline-start" />
                  </Button>
                </ActionHint>
              </Field>
            </form>
            <webview class="browser-frame" :src="active.url" partition="persist:pix-browser" />
          </template> </TabsContent
      ></Tabs>
    </TabsContent>
  </Tabs>
</template>

<style scoped>
.tool-panel {
  background: var(--tool-surface);
  transition:
    transform 260ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 180ms ease;
}
#content-panel[data-state="collapsed"] .tool-panel {
  opacity: 0;
  transform: translateX(36px);
}
.tool-tabs-bar {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 var(--panel-header-height);
  min-width: 0;
  padding: 5px 45px 5px 7px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.tool-tabs {
  justify-content: flex-start;
  padding: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.tool-tabs::-webkit-scrollbar {
  display: none;
}
.tool-tab {
  display: flex;
  align-items: center;
  flex: 0 1 145px;
  min-width: 78px;
  height: 32px;
  overflow: hidden;
  border-radius: 8px;
  color: var(--muted);
}
.tool-tab:hover,
.tool-tab.active {
  background: var(--muted-surface);
  color: var(--text);
}
.tool-tab-main::after {
  display: none;
}
.tool-tab-main {
  color: inherit;
  justify-content: flex-start;
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0 4px 0 9px;
  text-align: left;
}
.tool-tab-main span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-caption);
  font-weight: 600;
}
.tool-home {
  display: grid;
  align-content: center;
  gap: 9px;
  flex: 1;
  width: min(320px, calc(100% - 32px));
  margin: auto;
}
.file-workspace {
  display: flex;
  flex: 1;
  min-height: 0;
  background: var(--surface);
}
.file-workspace > [data-panel] {
  min-width: 0;
  overflow: hidden;
}
.file-main {
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
}
.file-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex: 0 0 39px;
  padding: 0 7px 0 12px;
  border-bottom: 1px solid var(--border);
}
.file-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}
.file-resize-handle {
  cursor: col-resize;
}
/* A collapsed left tree puts this handle on top of the workbench's own
   left-edge handle. Offset only its hit target so reopening the tree cannot
   resize the whole Tool Panel at the same time. */
.file-resize-handle.is-collapsed {
  transform: translateX(8px);
}
.file-explorer {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  background: var(--surface);
}
.file-filter {
  position: sticky;
  z-index: 2;
  top: 7px;
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr);
  align-items: center;
  gap: 2px;
  height: 31px;
  margin: 7px;
  padding: 0 6px 0 8px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface);
}
.file-filter > svg {
  color: var(--faint);
}
.file-filter input {
  min-width: 0;
  height: 31px;
  padding: 0 4px;
  border: 0;
  background: transparent;
  box-shadow: none;
  font-size: var(--font-size-small);
}
.file-filter:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--ring);
}
.image-preview {
  display: grid;
  place-items: center;
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 24px;
  background-color: var(--muted-surface);
  background-image:
    linear-gradient(45deg, var(--border) 25%, transparent 25%),
    linear-gradient(-45deg, var(--border) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, var(--border) 75%),
    linear-gradient(-45deg, transparent 75%, var(--border) 75%);
  background-position:
    0 0,
    0 8px,
    8px -8px,
    -8px 0;
  background-size: 16px 16px;
}
.image-preview img {
  display: block;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  box-shadow: var(--shadow);
}
.file-markdown {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 8px 24px 80px;
}
.code-editor {
  display: grid;
  grid-template-columns: minmax(52px, max-content) minmax(0, 1fr);
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: var(--surface);
}
.code-editor > pre {
  margin: 0;
  overflow: hidden;
  padding: 10px 8px 80px 0;
  border-right: 1px solid color-mix(in srgb, var(--border) 62%, transparent);
  color: var(--faint);
  font: var(--font-size-code)/var(--line-height-code) var(--font-mono);
  text-align: right;
  user-select: none;
}
.tool-explorer {
  flex: 0 0 36%;
  min-height: 130px;
  overflow: auto;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--muted-surface) 52%, var(--tool-surface));
}
.tool-explorer.expanded {
  flex: 1;
  border-bottom: 0;
}
.file-tree {
  padding: 4px 7px 12px;
}
.change-item {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr);
  align-items: center;
  width: calc(100% - 12px);
  height: 30px;
  margin: 3px 6px;
  padding: 0 7px;
  border-radius: 6px;
  color: var(--muted);
  font-size: var(--font-size-caption);
  text-align: left;
}
.change-item:hover {
  background: var(--surface);
}
.change-item b {
  color: var(--accent-strong);
}
.change-item span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.workspace-tabs {
  width: 100%;
  flex: 0 0 40px;
  padding-inline: 7px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.workspace-view {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  background: var(--surface);
}
.editor-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: 0 0 38px;
  padding: 0 8px;
  border-bottom: 1px solid var(--border);
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.editor-header span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-editor {
  flex: 1;
  min-height: 0;
  width: 100%;
  padding: 10px 11px 80px;
  resize: none;
  border: 0;
  border-radius: 0;
  box-shadow: none;
  font: var(--font-size-code)/var(--line-height-code) var(--font-mono);
  tab-size: 2;
  white-space: pre;
}
.code-editor .file-editor {
  height: 100%;
}
.diff-view,
.log-view {
  flex: 1;
  min-height: 0;
  margin: 0;
  overflow: auto;
  padding: 11px;
  white-space: pre;
  color: var(--muted);
  font: var(--font-size-code)/var(--line-height-code) var(--font-mono);
}
.browser-frame {
  flex: 1;
  width: 100%;
  min-height: 0;
  border: 0;
  background: white;
}
</style>
