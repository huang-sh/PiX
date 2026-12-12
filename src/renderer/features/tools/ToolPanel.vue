<script setup lang="ts">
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
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
  SplitterGroup,
  SplitterPanel,
  SplitterResizeHandle,
} from "reka-ui";
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import Button from "../../components/ui/Button.vue";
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
const launchUrl = ref(workspace.browserUrl);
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
const fileEditor = ref<HTMLTextAreaElement>();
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
const workspaceSection = computed(() => ["browser", "changes"].includes(layout.contentSection));
const fileTabs = computed(() => workspace.tabs.filter((tab) => tab.kind === "file"));
const activeFile = computed(() => fileTabs.value.find((tab) => tab.id === workspace.activeTab) ?? fileTabs.value[0]);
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
    const editor = fileEditor.value;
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
  <section class="panel tool-panel">
    <header class="tool-tabs-bar">
      <nav class="tool-tabs" role="tablist" :aria-label="t('tools.openTools')">
        <template v-for="id in layout.contentTabs" :key="id">
          <div
            v-if="id === 'files' && !fileTabs.length"
            class="tool-tab"
            data-tool-tab="files"
            :class="{ active: layout.contentSection === 'files' }"
          >
            <button
              type="button"
              class="tool-tab-main"
              role="tab"
              :aria-selected="layout.contentSection === 'files'"
              @click="layout.selectTool('files')"
            >
              <FileText :size="14" />
              <span>{{ t("tools.openFile") }}</span>
            </button>
            <button
              type="button"
              class="tool-tab-close"
              :aria-label="t('tools.closeTab', { name: t('tools.openFile') })"
              @click="layout.closeTool('files')"
            >
              <X :size="12" />
            </button>
          </div>

          <template v-else-if="id === 'files'">
            <div
              v-for="tab in fileTabs"
              :key="tab.id"
              class="tool-tab file-tool-tab"
              data-tool-tab="files"
              :data-file-tab="tab.path"
              :class="{ active: layout.contentSection === 'files' && activeFile?.id === tab.id }"
            >
              <button
                type="button"
                class="tool-tab-main"
                role="tab"
                :aria-selected="layout.contentSection === 'files' && activeFile?.id === tab.id"
                @click="selectFile(tab)"
              >
                <FileText :size="14" />
                <span>{{ tab.title }}</span>
              </button>
              <button
                type="button"
                class="tool-tab-close"
                :aria-label="t('tools.closeTab', { name: tab.title })"
                @click="closeFile(tab.id)"
              >
                <X :size="12" />
              </button>
            </div>
          </template>

          <div v-else class="tool-tab" :data-tool-tab="id" :class="{ active: layout.contentSection === id }">
            <button
              type="button"
              class="tool-tab-main"
              role="tab"
              :aria-selected="layout.contentSection === id"
              @click="layout.selectTool(id)"
            >
              <component :is="toolById(id).icon" :size="14" />
              <span>{{ t(toolById(id).label) }}</span>
            </button>
            <button
              type="button"
              class="tool-tab-close"
              :aria-label="t('tools.closeTab', { name: t(toolById(id).label) })"
              @click="layout.closeTool(id)"
            >
              <X :size="12" />
            </button>
          </div>
        </template>
      </nav>

      <DropdownMenuRoot v-if="layout.contentTabs.length">
        <DropdownMenuTrigger as-child>
          <Button data-action="add-tool-tab" variant="ghost" size="icon" :title="t('tools.newToolTab')">
            <Plus :size="17" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent class="menu-content tool-menu-content" align="end" :side-offset="5">
            <DropdownMenuItem
              v-for="tool in panelTools"
              :key="tool.id"
              class="menu-item tool-menu-item"
              :data-tool-menu="tool.id"
              @select="layout.openTool(tool.id)"
            >
              <component :is="tool.icon" :size="16" />
              <span>{{ t(tool.label) }}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
    </header>

    <TerminalView
      v-if="layout.contentTabs.includes('terminal')"
      v-show="layout.contentSection === 'terminal'"
      :active="layout.contentSection === 'terminal'"
      :project-key="terminalProjectKey"
      :connected="terminalConnected"
    />

    <div v-if="layout.contentSection === 'home'" class="tool-home">
      <button
        v-for="tool in panelTools"
        :key="tool.id"
        type="button"
        :data-tool-section="tool.id"
        @click="layout.openTool(tool.id)"
      >
        <component :is="tool.icon" :size="17" />
        <span>{{ t(tool.label) }}</span>
        <ChevronRight :size="15" />
      </button>
    </div>

    <template v-else-if="layout.contentSection === 'terminal'" />

    <pre v-else-if="layout.contentSection === 'output'" class="log-view full-tool">{{
      workspace.utilityOutput || t("tools.noOutput")
    }}</pre>
    <pre v-else-if="layout.contentSection === 'events'" class="log-view full-tool">{{
      workspace.events.join("\n") || t("tools.noEvents")
    }}</pre>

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
      <SplitterGroup ref="fileGroup" id="pix-file-workspace" direction="horizontal" class="file-workspace">
        <SplitterPanel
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
              <input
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
              <p v-if="fileQuery && !filteredFiles.length" class="empty-copy">{{ t("tools.noMatchingFiles") }}</p>
            </div>
          </aside>
        </SplitterPanel>

        <!-- Gated with the tree: a handle without both panels makes reka's
             drag assert, and dragging before the group settles can
             only misresize anyway. Stays mounted once the tree is collapsed —
             the handle is what drags a collapsed tree back out. -->
        <SplitterResizeHandle
          v-if="filesMeasured"
          class="resize-handle file-resize-handle"
          :class="{ 'is-collapsed': !fileTreeOpen }"
          :aria-label="t('tools.resizeTree')"
        />

        <SplitterPanel id="file-editor-panel" :order="2" :min-size="fileEditorMin">
          <main class="file-main">
            <header class="file-toolbar">
              <nav class="file-breadcrumb" :aria-label="t('tools.filePath')">
                <span>{{ workspace.project?.name ?? workspace.project?.path }}</span>
                <template v-for="(part, index) in breadcrumb" :key="`${index}:${part}`">
                  <ChevronRight :size="12" />
                  <strong>{{ part }}</strong>
                </template>
              </nav>
              <div class="file-toolbar-actions">
                <Button variant="ghost" size="icon" :title="t('tools.refreshFiles')" @click="workspace.loadFiles()">
                  <RefreshCw :size="14" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  :title="fileTreeOpen ? t('tools.hideTree') : t('tools.showTree')"
                  :aria-pressed="fileTreeOpen"
                  data-action="toggle-file-tree"
                  @click="toggleFileTree"
                >
                  <PanelLeft :size="16" />
                </Button>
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

            <div v-if="!activeFile" class="file-empty">
              <FolderOpen :size="28" />
              <strong>{{ t("tools.openFile") }}</strong>
              <span>{{ t("tools.selectFile") }}</span>
            </div>

            <div v-else-if="tooLarge" class="file-empty" data-file-too-large>
              <FileText :size="28" />
              <strong>{{ t("tools.fileTooLarge") }}</strong>
            </div>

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
              <textarea
                ref="fileEditor"
                class="file-editor"
                :readonly="activeFile.document.readonly"
                :value="activeFile.document.content"
                :aria-label="t('tools.editFile', { name: activeFile.title })"
                @input="editorInput"
                @scroll="editorScroll"
              />
            </div>
          </main>
        </SplitterPanel>
      </SplitterGroup>
    </template>

    <template v-else>
      <div
        v-if="active?.kind !== 'turn-change' && (layout.contentSection !== 'browser' || active?.kind !== 'browser')"
        class="tool-explorer"
        :class="{ expanded: !workspace.tabs.length }"
      >
        <template v-if="layout.contentSection === 'changes'">
          <button
            v-for="change in workspace.git.changes"
            :key="change.path"
            type="button"
            class="change-item"
            @click="workspace.openChange(change.path)"
          >
            <b>{{ change.status }}</b><span>{{ change.path }}</span>
          </button>
          <p v-if="!workspace.git.available" class="empty-copy">{{ t("tools.gitUnavailable") }}</p>
          <p v-else-if="!workspace.git.changes.length" class="empty-copy">{{ t("tools.clean") }}</p>
        </template>

        <form v-else class="browser-launch" @submit.prevent="workspace.openBrowser(launchUrl)">
          <input v-model="launchUrl" :placeholder="t('tools.searchUrl')" />
          <Button type="submit" size="sm">{{ t("common.open") }}</Button>
          <nav>
            <button type="button" @click="workspace.openBrowser('https://pi.dev')">pi.dev</button>
            <button type="button" @click="workspace.openBrowser('https://github.com')">GitHub</button>
          </nav>
        </form>
      </div>

      <div v-if="workspaceSection && workspace.tabs.length" class="content-workspace">
        <nav class="workspace-tabs">
          <button
            v-for="tab in workspace.tabs"
            :key="tab.id"
            type="button"
            :class="{ active: workspace.activeTab === tab.id }"
            @click="workspace.activeTab = tab.id"
          >
            <span>{{ tab.title }}</span>
            <X :size="13" @click.stop="workspace.closeTab(tab.id)" />
          </button>
        </nav>

        <div v-if="active" class="workspace-view">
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
            <div
              v-if="active.document.truncated && !active.document.dataUrl && !active.document.content"
              class="file-empty"
              data-file-too-large
            >
              <FileText :size="28" />
              <strong>{{ t("tools.fileTooLarge") }}</strong>
            </div>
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
            <textarea
              v-else
              class="file-editor"
              :readonly="active.document.readonly"
              :value="active.document.content"
              @input="editorInput"
            />
          </template>
          <pre v-else-if="active.kind === 'changes'" class="diff-view">{{
            workspace.diff || t("tools.noChanges")
          }}</pre>
          <FileDiff v-else-if="active.kind === 'turn-change'" :patch="active.patch ?? ''" />
          <template v-else-if="active.kind === 'browser'">
            <form class="browser-bar" @submit.prevent="workspace.openBrowser(active.url)">
              <input :value="active.url" @input="active.url = ($event.target as HTMLInputElement).value" />
              <Button type="submit" size="sm">{{ t("common.go") }}</Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                :disabled="!active.url"
                @click="active.url && desktop.invoke('app.openExternal', { url: active.url })"
              >
                <ArrowUpRight :size="15" />
              </Button>
            </form>
            <webview class="browser-frame" :src="active.url" partition="persist:pix-browser" />
          </template>
        </div>
      </div>
    </template>
  </section>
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
.tool-tab:hover {
  background: var(--muted-surface);
  color: var(--text);
}
.tool-tab.active {
  background: var(--muted-surface);
  color: var(--text);
}
.tool-tab-main {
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
.tool-tab-close {
  display: grid;
  place-items: center;
  flex: 0 0 25px;
  height: 25px;
  margin-right: 3px;
  border-radius: 6px;
  color: var(--faint);
}
.tool-tab-close:hover {
  background: color-mix(in srgb, var(--border-strong) 45%, transparent);
  color: var(--text);
}
.tool-home {
  display: grid;
  align-content: center;
  gap: 9px;
  flex: 1;
  width: min(320px, calc(100% - 32px));
  margin: auto;
}
.tool-home > button {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr) 18px;
  align-items: center;
  min-height: 48px;
  padding: 0 13px;
  border: 1px solid transparent;
  border-radius: 10px;
  background: var(--muted-surface);
  color: var(--text);
  text-align: left;
  transition:
    transform 150ms ease,
    border-color 150ms ease,
    background 150ms ease;
}
.tool-home > button:hover {
  border-color: var(--border-strong);
  background: var(--surface);
  color: var(--text);
  transform: translateX(-3px);
}
.tool-home > button span {
  font-weight: 600;
}
.tool-home > button > :last-child {
  justify-self: end;
  color: var(--text);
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
.file-breadcrumb {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 3px;
  color: var(--faint);
  font-size: var(--font-size-caption);
}
.file-breadcrumb span,
.file-breadcrumb strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-breadcrumb strong {
  color: var(--muted);
  font-weight: 600;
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
.file-empty {
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 8px;
  flex: 1;
  color: var(--faint);
  text-align: center;
}
.file-empty strong {
  color: var(--text);
  font-size: var(--font-size-ui);
}
.file-empty span {
  font-size: var(--font-size-caption);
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
  box-shadow: 0 8px 30px rgb(15 30 26 / 14%);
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
.browser-launch {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 7px;
  padding: 12px;
}
.browser-launch input {
  min-width: 0;
  height: 34px;
  padding: 0 9px;
}
.browser-launch nav {
  display: flex;
  gap: 6px;
  grid-column: 1 / -1;
}
.browser-launch nav button {
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.content-workspace {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
}
.workspace-tabs {
  display: flex;
  flex: 0 0 37px;
  overflow-x: auto;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.workspace-tabs button {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 92px;
  max-width: 160px;
  padding: 0 8px 0 10px;
  border-right: 1px solid var(--border);
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.workspace-tabs button span {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.workspace-tabs button.active {
  background: var(--tool-surface);
  color: var(--text);
  box-shadow: inset 0 -2px var(--accent);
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
.browser-bar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 5px;
  flex: 0 0 39px;
  padding: 4px 5px;
  border-bottom: 1px solid var(--border);
}
.browser-bar input {
  min-width: 0;
  padding: 0 8px;
  font-size: var(--font-size-caption);
}
.browser-frame {
  flex: 1;
  width: 100%;
  min-height: 0;
  border: 0;
  background: white;
}
.tool-menu-item {
  min-height: 40px;
}
.tool-menu-item kbd {
  margin-left: auto;
}
</style>
