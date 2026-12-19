<script setup lang="ts">
import NodeRenderer, { enableKatex } from "markstream-vue";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import type { ProjectInfo } from "../../shared/types";
import { copyText, desktop } from "../api";
import { colorScheme } from "../theme";
import { useI18n } from "vue-i18n";
import { ConfigProvider } from "reka-ui";
import { useLayoutStore } from "../stores/layout";
import { useNoticeStore } from "../stores/notice";
import { useSettingsStore } from "../stores/settings";
import { useWorkspaceStore, type WorkspaceFileSource } from "../stores/workspace";
import { readCodeTypography } from "../lib/typography";

// Global switch for $...$/$$...$$ math nodes; katex itself is lazy-loaded on
// first formula, so non-math content pays nothing.
enableKatex();

const props = withDefaults(
  defineProps<{
    content: string;
    customId: string;
    filePath?: string;
    source?: WorkspaceFileSource;
    requireSource?: boolean;
    streaming?: boolean;
    linkMenuPortal?: "body" | "local";
  }>(),
  {
    streaming: false,
    linkMenuPortal: "body",
  },
);

const renderedContent = computed(() => {
  if (!props.filePath || !/(?:^|[\\/])\.pix[\\/]memory[\\/]/.test(props.filePath)) return props.content;
  return props.content.replace(/^---\r?\n(?:source_jsonl|session_guide):[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
});

const codeBlockOptions = readCodeTypography();
const layout = useLayoutStore();
const notice = useNoticeStore();
const settings = useSettingsStore();
const workspace = useWorkspaceStore();
const { t } = useI18n();
const markdown = ref<HTMLElement | null>(null);
let listObserver: MutationObserver | undefined;
const linkMenuOpen = ref(false);
const linkMenuTarget = shallowRef<HTMLElement>();
const linkMenuTeleportTo = computed<"body" | HTMLElement | undefined>(() =>
  props.linkMenuPortal === "local" ? (markdown.value ?? undefined) : "body",
);
const contextLink = shallowRef<{
  href: string;
  url?: string;
  inlineFile?: boolean;
  project: ProjectInfo | undefined;
  source?: WorkspaceFileSource;
  x: number;
  y: number;
}>();
const linkMenuAnchor = computed(() => {
  const x = contextLink.value?.x ?? 0;
  const y = contextLink.value?.y ?? 0;
  return { getBoundingClientRect: () => new DOMRect(x, y, 0, 0) };
});
const externalFileBlocked = computed(() => {
  const link = contextLink.value;
  return (
    !link ||
    (!link.url &&
      (!link.project ||
        (props.requireSource && !link.source) ||
        link.project !== workspace.project ||
        Boolean(link.project.remote) ||
        (!absoluteFilePath(fileLinkPath(link.href)) && !resolveWorkspacePath(link.href, link.project.path))))
  );
});

function linkUrl(href: string) {
  // Drive-letter paths are files even though URL parses their drive as a scheme.
  if (/^[a-zA-Z]:[\\/]/.test(decodePath(href))) return;
  try {
    return new URL(href);
  } catch {
    return;
  }
}

function fileLinkPath(href: string) {
  const url = linkUrl(href);
  if (url?.protocol === "file:") {
    const path = decodePath(url.pathname).replace(/^\/([a-zA-Z]:[\\/])/, "$1");
    return url.hostname ? `//${url.hostname}${path}` : path;
  }
  return decodePath(href);
}

function absoluteFilePath(path: string) {
  return path.startsWith("/") || /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(path);
}

// File previews resolve from the document's directory; chat links resolve on
// the host from their source entry's working directory.
function documentHref(href: string | null | undefined) {
  if (!href || !props.filePath || href.startsWith("#") || linkUrl(href) || absoluteFilePath(fileLinkPath(href)))
    return href;
  const directory = props.filePath.replaceAll("\\", "/").split("/").slice(0, -1);
  return [...directory.map(encodeURIComponent), href].join("/");
}

function inlineFileCandidate(target: Element) {
  if (props.requireSource && !props.source) return;
  const code = target.closest("code");
  if (!code || code.closest("pre, a")) return;
  const path = code.textContent?.trim();
  if (
    !path ||
    /[\r\n|<>`]/u.test(path) ||
    /\s[\\/]|[\\/]\s/.test(path) ||
    !/(?:[\\/]\S|\.[\p{L}\p{N}]+$)/u.test(path) ||
    (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path))
  )
    return;
  return path;
}

let checkedPaths = new Map<string, boolean>();
function inlineFilePath(target: Element) {
  const path = inlineFileCandidate(target);
  return path && target.closest<HTMLElement>("code")?.dataset.projectFile === path ? path : undefined;
}

async function updateInlineFilePaths() {
  const checked = checkedPaths;
  const paths: string[] = [];
  for (const code of markdown.value?.querySelectorAll<HTMLElement>("code") ?? []) {
    const path = !props.filePath && workspace.project ? inlineFileCandidate(code) : undefined;
    if (path && !checked.has(path)) {
      checked.set(path, false);
      paths.push(path);
    }
    if (path && checked.get(path)) {
      code.dataset.projectFile = path;
      code.setAttribute("role", "button");
      code.tabIndex = 0;
      code.title = t("links.openPreview");
      code.setAttribute("aria-label", `${t("links.openPreview")}: ${path}`);
    } else if (code.hasAttribute("data-project-file")) {
      for (const attribute of ["data-project-file", "role", "tabindex", "title", "aria-label"])
        code.removeAttribute(attribute);
    }
  }
  for (let offset = 0; offset < paths.length; offset += 256) {
    const found = await desktop
      .invoke("workspace.projectFiles", {
        paths: paths.slice(offset, offset + 256),
        source: props.source,
      })
      .catch(() => []);
    if (checked !== checkedPaths) return;
    for (const path of found) checked.set(path, true);
    if (found.length) void updateInlineFilePaths();
  }
}

async function openInlineFile(path: string, project: ProjectInfo | undefined, source: WorkspaceFileSource | undefined) {
  if (props.requireSource && !source) return;
  if (!project || workspace.project !== project) return;
  try {
    const opened = await workspace.openFile(path, undefined, source, true);
    if (opened && workspace.project === project) await layout.openTool("files");
  } catch (error) {
    if (workspace.project === project)
      notice.showNotice(
        t("links.openFailed", { error: error instanceof Error ? error.message : String(error) }),
        "error",
      );
  }
}

function onContentKeydown(event: KeyboardEvent) {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (!(event.target instanceof Element)) return;
  const path = inlineFilePath(event.target);
  if (!path) return;
  event.preventDefault();
  event.stopPropagation();
  void openInlineFile(path, workspace.project, props.source);
}

function onContentContextMenu(event: MouseEvent) {
  if (!(event.target instanceof Element)) return;
  const anchor = event.target.closest("a[href]");
  const inlinePath = !anchor && !props.filePath ? inlineFilePath(event.target) : undefined;
  const href = documentHref(anchor?.getAttribute("href")) ?? inlinePath;
  if (!href || (!inlinePath && href.startsWith("#"))) return;
  const url = inlinePath ? undefined : linkUrl(href);
  if (url && !["http:", "https:", "mailto:", "file:"].includes(url.protocol)) return;
  linkMenuTarget.value =
    anchor instanceof HTMLElement
      ? anchor
      : (event.target.closest<HTMLElement>("code[data-project-file]") ?? undefined);
  contextLink.value = {
    href,
    url: url && url.protocol !== "file:" ? url.href : undefined,
    inlineFile: Boolean(inlinePath),
    project: workspace.project,
    source: props.source,
    x: event.clientX,
    y: event.clientY,
  };
  event.preventDefault();
  event.stopPropagation();
  linkMenuOpen.value = true;
}

function onLinkMenuCloseAutoFocus(event: Event) {
  event.preventDefault();
  if (
    event.target instanceof HTMLElement &&
    event.target.contains(document.activeElement) &&
    linkMenuTarget.value?.isConnected
  ) {
    linkMenuTarget.value.focus({ preventScroll: true });
  }
}

async function openContextLink() {
  const link = contextLink.value;
  if (!link) return;
  if (link.inlineFile) return openInlineFile(link.href, link.project, link.source);
  if (externalFileBlocked.value) return;
  try {
    if (link.url) await desktop.invoke("app.openExternal", { url: link.url });
    else {
      let href = link.href;
      if (link.source) {
        const path = resolveWorkspacePath(href, link.project?.path, true);
        if (!path) return;
        href = await desktop.invoke("workspace.resolvePath", { ...link.source, path });
        if (workspace.project !== link.project) return;
      }
      await desktop.invoke("app.openFileLink", { href });
    }
  } catch (error) {
    if (link.url || workspace.project === link.project)
      notice.showNotice(
        t("links.openFailed", { error: error instanceof Error ? error.message : String(error) }),
        "error",
      );
  }
}

async function copyContextLink() {
  const link = contextLink.value;
  if (!link) return;
  // Files copy as readable paths; web URLs retain encoded query separators.
  const address = link.url || link.inlineFile ? link.href : fileLinkPath(link.href);
  try {
    await copyText(address);
    notice.showNotice(t("common.copied"));
  } catch {
    notice.showNotice(t("common.copyFailed"), "error");
  }
}

function updateListIndents() {
  for (const list of markdown.value?.querySelectorAll("ol.list-node") ?? []) {
    let digits = 1;
    for (const item of list.children) {
      if (item instanceof HTMLLIElement) digits = Math.max(digits, String(item.value).length);
    }
    // Include punctuation and a gap; ch also follows compact/hover font sizes.
    (list as HTMLOListElement).style.setProperty("--ms-flow-list-indent", `${digits + 2}ch`);
  }
}

onMounted(() => {
  if (!markdown.value) return;
  // The renderer patches descendants asynchronously. Observe code text as well
  // as list structure; our decoration attributes are outside the filter.
  listObserver = new MutationObserver((records) => {
    if (
      records.some(
        (record) =>
          record.type === "attributes" ||
          record.target instanceof HTMLOListElement ||
          [...record.addedNodes].some(
            (node) => node instanceof Element && (node.matches("ol.list-node") || node.querySelector("ol.list-node")),
          ),
      )
    )
      updateListIndents();
    if (
      records.some((record) => {
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        return (
          target?.closest("code") ||
          [...record.addedNodes].some(
            (node) => node instanceof Element && (node.matches("code") || node.querySelector("code")),
          )
        );
      })
    )
      updateInlineFilePaths();
  });
  listObserver.observe(markdown.value, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["value"],
  });
  updateListIndents();
  updateInlineFilePaths();
});

watch(
  [
    () => props.filePath,
    () => props.source?.entryId,
    () => props.source?.session,
    () => props.requireSource,
    () => workspace.project,
    () => props.streaming,
  ],
  () => {
    checkedPaths = new Map();
    void updateInlineFilePaths();
  },
  {
    flush: "post",
  },
);

watch(() => t("links.openPreview"), updateInlineFilePaths);

onBeforeUnmount(() => {
  checkedPaths = new Map();
  listObserver?.disconnect();
});

// Markdown links split into two families. Absolute http/https links render
// with target="_blank", which the main process hands to the OS browser;
// plain left-clicks go to the built-in Browser tool instead (modified clicks
// keep the OS path). Every other href — relative paths, file: URLs, absolute
// filesystem paths, #anchors — renders without a target, so its default
// action would navigate the app window itself; those resolve against the
// document directory or source task and open as workspace files,
// regardless of modifiers (anchors scroll within the message).
// What the built-in viewer cannot show — binary
// formats — falls through to the system's default
// application; only a missing file reports "not found".
async function onContentClick(event: MouseEvent) {
  if (!(event.target instanceof Element)) return;
  const inlinePath = !props.filePath ? inlineFilePath(event.target) : undefined;
  if (inlinePath) {
    if (
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey ||
      window.getSelection()?.isCollapsed === false
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    await openInlineFile(inlinePath, workspace.project, props.source);
    return;
  }
  const href = documentHref(event.target.closest("a[href]")?.getAttribute("href"));
  const url = href ? linkUrl(href) : undefined;
  if (href && props.requireSource && !props.source && !href.startsWith("#") && (!url || url.protocol === "file:")) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  const inApp = settings.settings?.app.openLinksInApp === true;
  // File-preview navigation stays usable independently of chat-link preferences.
  if (!href || (!inApp && !props.filePath)) return;
  if (href.startsWith("#")) {
    event.preventDefault();
    const id = CSS.escape(href.slice(1));
    (event.currentTarget as HTMLElement)
      .querySelector(`[id="${id}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  if (url) {
    // Only web links and file: URLs are ours; mailto: and other schemes keep
    // the default path (the main process allowlists them anyway).
    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "file:") return;
    if (url.protocol !== "file:") {
      if (!inApp) return;
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      workspace.openBrowser(url.href);
      void layout.openTool("browser");
      return;
    }
  }
  const project = workspace.project;
  let path = resolveWorkspacePath(href, project?.path, Boolean(props.source));
  // Decode after parsing so a percent-encoded colon stays in the filename.
  const suffix = /:([1-9]\d*)$/.exec(href);
  const line = suffix && Number.isSafeInteger(Number(suffix[1])) ? Number(suffix[1]) : undefined;
  event.preventDefault();
  // The built-in viewer owns text, images and PDFs. Anything it cannot
  // show — a binary format — may still exist on
  // disk, so hand the link to the system's default application before giving
  // up; only a link with no file behind it reports "not found". Remote
  // workspaces refuse the route and keep the notice.
  const openWithSystem = async () => {
    if (props.source && !path) return false;
    try {
      const target =
        props.source && path ? await desktop.invoke("workspace.resolvePath", { ...props.source, path }) : href;
      if (workspace.project !== project) return false;
      await desktop.invoke("app.openFileLink", { href: target });
      return true;
    } catch {
      return false;
    }
  };
  if (!path) {
    if (await openWithSystem()) return;
    notice.showNotice(t("links.fileNotFound", { path: href }), "warning");
    return;
  }
  const linePath = line
    ? resolveWorkspacePath(href.slice(0, suffix!.index), project?.path, Boolean(props.source))
    : null;
  try {
    if (linePath && project?.path.startsWith("/") && !project.path.startsWith("//")) {
      // POSIX filenames can end in :digits. Preserve existing file links,
      // and only interpret a line suffix if the literal file is missing.
      try {
        if (!(await workspace.openFile(path, undefined, props.source))) return;
      } catch (error) {
        if (workspace.project !== project) return;
        // IPC preserves Node's message; errno names inside its path are data.
        if (!(error instanceof Error) || !/^(?:ENOENT|ENOTDIR):\s/.test(error.message)) throw error;
        path = linePath;
        if (!(await workspace.openFile(path, line, props.source))) return;
      }
    } else {
      path = linePath ?? path;
      if (!(await workspace.openFile(path, linePath ? line : undefined, props.source))) return;
    }
    if (workspace.project === project) await layout.openTool("files");
  } catch {
    if (workspace.project !== project) return;
    if (await openWithSystem()) return;
    notice.showNotice(t("links.fileNotFound", { path }), "warning");
  }
}

// Keep project files relative for existing tabs, while preserving outside
// absolute paths and parent references for the host to resolve. A single
// leading-slash filename such as /README.md remains chat's project shorthand.
function resolveWorkspacePath(href: string, root: string | undefined, contextual = false): string | null {
  if (!root) return null;
  const url = linkUrl(href);
  if (url && url.protocol !== "file:") return null;
  const normalized = fileLinkPath(href).replaceAll("\\", "/");
  const segments = hrefSegments(normalized);
  if (!segments) return null;
  if (absoluteFilePath(normalized)) {
    if (contextual) return !url && /^\/[^/]+$/.test(normalized) ? segments.join("/") : normalized;
    const sliced = sliceUnderRoot(segments, root);
    if (sliced) return sliced;
    if (!url && /^\/[^/]+$/.test(normalized)) return segments.join("/");
    return normalized;
  }
  return segments.join("/");
}

// Splits a decoded path into clean segments, dropping "." and folding ".."
// upwards while retaining parent references beyond the project directory.
function hrefSegments(path: string): string[] | null {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === ".." && segments.length && segments.at(-1) !== "..") segments.pop();
    else segments.push(segment);
  }
  return segments.length ? segments : null;
}

// Match whole path segments, ignoring case only for Windows paths.
function sliceUnderRoot(segments: string[], root: string): string | null {
  const rootSegments = root.replaceAll("\\", "/").replace(/\/+$/, "").split("/").filter(Boolean);
  const windows = /^(?:[a-zA-Z]:[\\/]|[\\/]{2})/.test(root);
  const underRoot =
    rootSegments.length < segments.length &&
    rootSegments.every((segment, index) =>
      windows ? segments[index]!.toLowerCase() === segment.toLowerCase() : segments[index] === segment,
    );
  return underRoot ? segments.slice(rootSegments.length).join("/") : null;
}

// Percent-decoding must never throw away the click, and "+" is literal in paths.
function decodePath(value: string): string {
  try {
    return decodeURIComponent(value.replaceAll("+", "%2B"));
  } catch {
    return value;
  }
}
</script>

<template>
  <div
    ref="markdown"
    class="agent-markdown typeset typeset-pix"
    :data-streaming="streaming"
    @click="onContentClick"
    @keydown="onContentKeydown"
    @contextmenu="onContentContextMenu"
  >
    <NodeRenderer
      :is-dark="colorScheme === 'dark'"
      :content="renderedContent"
      :custom-id="customId"
      mode="chat"
      :final="!streaming"
      :smooth-streaming="false"
      :typewriter="false"
      :fade="false"
      html-policy="safe"
      :render-code-blocks-as-pre="true"
      :code-block-options="codeBlockOptions"
    />
    <ConfigProvider :teleport-to="linkMenuTeleportTo">
      <DropdownMenu v-model:open="linkMenuOpen" :modal="false">
        <DropdownMenuContent
          class="w-max min-w-[178px] max-w-[calc(100vw-24px)]"
          :reference="linkMenuAnchor"
          side="bottom"
          align="start"
          :side-offset="0"
          :aria-label="t('links.actions')"
          @keydown.esc.prevent.stop="linkMenuOpen = false"
          @close-auto-focus="onLinkMenuCloseAutoFocus"
          @pointerup.capture.right.prevent
        >
          <DropdownMenuGroup>
            <DropdownMenuItem
              v-if="contextLink?.inlineFile"
              data-action="markdown-open-project-file"
              :disabled="!contextLink.project || contextLink.project !== workspace.project"
              @select="openContextLink"
            >
              {{ t("links.openProjectFile") }}
            </DropdownMenuItem>
            <DropdownMenuItem
              v-else
              data-action="markdown-open-external"
              :disabled="externalFileBlocked"
              :aria-description="
                !contextLink?.url && contextLink?.project?.remote ? t('tools.openExternallyRemote') : undefined
              "
              @select="openContextLink"
              >{{ t("tools.openExternally") }}</DropdownMenuItem
            >
            <DropdownMenuItem data-action="markdown-copy-address" @select="copyContextLink">
              {{ t("links.copyAddress") }}
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </ConfigProvider>
  </div>
</template>

<style scoped>
.agent-markdown {
  min-width: 0;
  color: inherit;
  --markdown-body-size: var(--font-size-body);
  --markdown-h1-size: 22px;
  --markdown-h2-size: 19px;
  --markdown-h3-size: 17px;
}
.agent-markdown :deep(.markstream-vue) {
  color: var(--text);
  overflow-wrap: anywhere;
  /* Set these on the renderer itself: its own defaults shadow inherited --ms-* values. */
  --ms-text-label: var(--font-size-caption);
  --ms-text-h1: var(--markdown-h1-size);
  --ms-text-h2: var(--markdown-h2-size);
  --ms-text-h3: var(--markdown-h3-size);
  --ms-text-h4: var(--markdown-body-size);
  --ms-text-h5: var(--markdown-body-size);
  --ms-text-h6: var(--markdown-body-size);
  --ms-weight-h1: 600;
  --markstream-code-font-family: var(--font-mono);
  --vscode-editor-font-size: var(--font-size-code);
  --vscode-editor-line-height: calc(var(--font-size-code) * var(--line-height-code));
  --ms-flow-list-indent-mobile: 20px;
  --ms-flow-heading-1-mt: 24px;
  --ms-flow-heading-1-mb: 8px;
  --ms-flow-heading-2-mt: 24px;
  --ms-flow-heading-2-mb: 8px;
  --ms-flow-heading-3-mt: 24px;
  --ms-flow-heading-3-mb: 8px;
  --ms-flow-table-y: 0.85em;
  --ms-flow-codeblock-y: 0.85em;
  --inline-code-fg: currentColor;
  --inline-code-bg: color-mix(in srgb, var(--text) 5%, var(--surface));
  --code-bg: var(--surface);
  --code-header-bg: var(--surface-subtle);
  --code-border: var(--border);
  --code-action-fg: var(--muted);
  --ms-shadow-subtle: none;
}
/* The renderer's mobile list rule otherwise replaces the configured spacing. */
.agent-markdown :deep(.markstream-vue .list-node) {
  --ms-flow-list-indent: 20px;
  margin-block: var(--ms-flow-list-y);
}
/* Compatibility override: markstream-vue's li:has(.checkbox-node) also hides
   ancestor markers. Match only this item's own paragraph, rendered directly or
   through the nested renderer. These selectors depend on the library's DOM/classes.
   After upgrades, run npm run test:gui:typography. Once the upstream rule is fixed,
   remove the list-style-type/margin-left overrides below, keeping padding-left. */
.agent-markdown :deep(.markstream-vue .list-item) {
  list-style-type: inherit;
  margin-left: 0;
  padding-left: 0;
}
.agent-markdown
  :deep(
    .markstream-vue
      .list-item:has(
        > .paragraph-node > .checkbox-node,
        > .markstream-vue > .node-slot[data-node-type="paragraph"] > .node-content > .paragraph-node > .checkbox-node
      )
  ) {
  list-style-type: none;
  margin-left: calc(-1 * var(--ms-flow-list-indent));
}
.agent-markdown :deep(code[data-project-file]) {
  cursor: pointer;
  color: var(--accent);
}
.agent-markdown :deep(code[data-project-file]::before) {
  content: "";
  display: inline-block;
  width: 0.9em;
  height: 0.9em;
  margin-inline-end: 4px;
  vertical-align: -0.1em;
  background: currentColor;
  mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h6'/%3E%3C/svg%3E")
    center / contain no-repeat;
}
.agent-markdown :deep(code[data-project-file]:is(:hover, :focus-visible)) {
  text-decoration: underline dashed;
  text-underline-offset: 3px;
}
.agent-markdown :deep(code[data-project-file]:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
/* The library's code "⋯" menu uses text-xs (10.5px); hold the caption floor. */
.agent-markdown :deep(.markstream-vue .code-more-menu button) {
  font-size: var(--font-size-caption);
}
.agent-markdown :deep(.markstream-vue > .node-slot:first-child > .node-content > :is(.paragraph-node, .heading-node)) {
  margin-top: 0;
}
.agent-markdown :deep(.node-slot:last-of-type .paragraph-node) {
  margin-bottom: 0;
}
.process-item .agent-markdown {
  color: var(--text);
  --markdown-body-size: var(--font-size-ui);
}
</style>
