<script setup lang="ts">
import NodeRenderer, { enableKatex } from "markstream-vue";
import { DropdownMenuRoot, DropdownMenuPortal, DropdownMenuContent, DropdownMenuItem } from "reka-ui";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import type { ProjectInfo } from "../../shared/types";
import { copyText, desktop } from "../api";
import { colorScheme } from "../theme";
import { useI18n } from "vue-i18n";
import { useLayoutStore } from "../stores/layout";
import { useNoticeStore } from "../stores/notice";
import { useSettingsStore } from "../stores/settings";
import { useWorkspaceStore } from "../stores/workspace";
import { readCodeTypography } from "../lib/typography";

// Global switch for $...$/$$...$$ math nodes; katex itself is lazy-loaded on
// first formula, so non-math content pays nothing.
enableKatex();

const props = withDefaults(
  defineProps<{
    content: string;
    customId: string;
    filePath?: string;
    streaming?: boolean;
  }>(),
  {
    streaming: false,
  },
);

const codeBlockOptions = readCodeTypography();
const layout = useLayoutStore();
const notice = useNoticeStore();
const settings = useSettingsStore();
const workspace = useWorkspaceStore();
const { t } = useI18n();
const markdown = ref<HTMLElement | null>(null);
let listObserver: MutationObserver | undefined;
const linkMenuOpen = ref(false);
const contextLink = shallowRef<{
  href: string;
  url?: string;
  project: ProjectInfo | undefined;
  x: number;
  y: number;
}>();
const linkMenuAnchor = computed(() => ({
  getBoundingClientRect: () => new DOMRect(contextLink.value?.x ?? 0, contextLink.value?.y ?? 0, 0, 0),
}));
const externalFileBlocked = computed(() => {
  const link = contextLink.value;
  return (
    !link ||
    (!link.url &&
      (!link.project ||
        link.project !== workspace.project ||
        Boolean(link.project.remote) ||
        (!absoluteFilePath(fileLinkPath(link.href)) && !resolveProjectPath(link.href, link.project.path))))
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

// File previews resolve relative links from the document's directory; chat
// messages have no document path and keep their project-relative behavior.
function documentHref(href: string | null | undefined) {
  if (!href || !props.filePath || href.startsWith("#") || linkUrl(href) || absoluteFilePath(fileLinkPath(href)))
    return href;
  const directory = props.filePath.replaceAll("\\", "/").split("/").slice(0, -1);
  return [...directory.map(encodeURIComponent), href].join("/");
}

function onContentContextMenu(event: MouseEvent) {
  if (!(event.target instanceof Element)) return;
  const href = documentHref(event.target.closest("a[href]")?.getAttribute("href"));
  if (!href || href.startsWith("#")) return;
  const url = linkUrl(href);
  if (url && !["http:", "https:", "mailto:", "file:"].includes(url.protocol)) return;
  contextLink.value = {
    href,
    url: url && url.protocol !== "file:" ? url.href : undefined,
    project: workspace.project,
    x: event.clientX,
    y: event.clientY,
  };
  event.preventDefault();
  event.stopPropagation();
  linkMenuOpen.value = true;
}

async function openContextLink() {
  const link = contextLink.value;
  if (!link || externalFileBlocked.value) return;
  try {
    if (link.url) await desktop.invoke("app.openExternal", { url: link.url });
    else {
      await desktop.invoke("app.openFileLink", { href: link.href });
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
  const address = link.url ? link.href : fileLinkPath(link.href);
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
  // The renderer patches descendants asynchronously. Only list structure and
  // counter changes matter; prose tokens and our own style writes do not.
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
  });
  listObserver.observe(markdown.value, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["value"],
  });
  updateListIndents();
});

onBeforeUnmount(() => listObserver?.disconnect());

// Markdown links split into two families. Absolute http/https links render
// with target="_blank", which the main process hands to the OS browser;
// plain left-clicks go to the built-in Browser tool instead (modified clicks
// keep the OS path). Every other href — relative paths, file: URLs, absolute
// filesystem paths, #anchors — renders without a target, so its default
// action would navigate the app window itself; those resolve against the
// document directory (or project for chat) and open as workspace files,
// regardless of modifiers (anchors scroll within the message).
// What the built-in viewer cannot show — binary
// formats, files outside the project — falls through to the system's default
// application; only a missing file reports "not found".
async function onContentClick(event: MouseEvent) {
  if (!(event.target instanceof Element)) return;
  const href = documentHref(event.target.closest("a[href]")?.getAttribute("href"));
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
  const url = linkUrl(href);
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
  let path = resolveProjectPath(href, project?.path);
  // Decode after parsing so a percent-encoded colon stays in the filename.
  const suffix = /:([1-9]\d*)$/.exec(href);
  const line = suffix && Number.isSafeInteger(Number(suffix[1])) ? Number(suffix[1]) : undefined;
  event.preventDefault();
  // The built-in viewer owns project text, images and PDFs. Anything it cannot
  // show — a binary format, a file outside the project — may still exist on
  // disk, so hand the link to the system's default application before giving
  // up; only a link with no file behind it reports "not found". Remote
  // workspaces refuse the route and keep the notice.
  const openWithSystem = async () => {
    try {
      await desktop.invoke("app.openFileLink", { href });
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
  const linePath = line ? resolveProjectPath(href.slice(0, suffix!.index), project?.path) : null;
  try {
    if (linePath && project?.path.startsWith("/") && !project.path.startsWith("//")) {
      // POSIX filenames can end in :digits. Preserve existing file links,
      // and only interpret a line suffix if the literal file is missing.
      try {
        await workspace.openFile(path);
      } catch (error) {
        if (workspace.project !== project) return;
        // IPC preserves Node's message; errno names inside its path are data.
        if (!(error instanceof Error) || !/^(?:ENOENT|ENOTDIR):\s/.test(error.message)) throw error;
        path = linePath;
        await workspace.openFile(path, line);
      }
    } else {
      path = linePath ?? path;
      await workspace.openFile(path, linePath ? line : undefined);
    }
    if (workspace.project === project) await layout.openTool("files");
  } catch {
    if (workspace.project !== project) return;
    if (await openWithSystem()) return;
    notice.showNotice(t("links.fileNotFound", { path }), "warning");
  }
}

// Maps a markdown href onto a project-relative workspace path. file: URLs and
// drive-letter/UNC paths must sit under the project root; bare paths resolve
// against it ("x", "./x" and "/x" all count from the root, since chat has no
// per-file base). A "/x" href that spells out the project root itself counts
// as a POSIX absolute path instead. Anything escaping the root yields null.
function resolveProjectPath(href: string, root: string | undefined): string | null {
  if (!root) return null;
  // A single-letter prefix is a Windows drive ("D:/a.png"), not a URL scheme;
  // every scheme that reaches this handler (file:, mailto:, …) is longer.
  if (/^[a-z]{2,}:/i.test(href)) {
    if (!/^file:/i.test(href)) return null;
    try {
      // file:///D:/a/b.md → "/D:/a/b.md"; percent-decoded once, here.
      const segments = hrefSegments(decodePath(new URL(href).pathname));
      return segments ? sliceUnderRoot(segments, root) : null;
    } catch {
      return null;
    }
  }
  const normalized = decodePath(href).replaceAll("\\", "/");
  const segments = hrefSegments(normalized);
  if (!segments) return null;
  if (/^[a-zA-Z]:\//.test(normalized) || normalized.startsWith("//")) return sliceUnderRoot(segments, root);
  // A lone leading "/" is ambiguous in chat: "/README.md" is root-relative
  // shorthand, but "/Users/me/proj/x" spells out a POSIX absolute path. The
  // absolute reading only wins when it lands under the root; otherwise the
  // href stays root-relative like any bare path.
  if (normalized.startsWith("/")) {
    const sliced = sliceUnderRoot(segments, root);
    if (sliced) return sliced;
  }
  return segments.join("/");
}

// Splits a decoded path into clean segments, dropping "." and folding ".."
// upwards; null when a ".." would climb past the start or nothing remains.
function hrefSegments(path: string): string[] | null {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!segments.pop()) return null;
    } else segments.push(segment);
  }
  return segments.length ? segments : null;
}

// Absolute paths are matched segment-wise against the root (case-blind,
// Windows-friendly) instead of slicing strings, so case mismatches and
// multi-byte lowercasing cannot shift the boundary.
function sliceUnderRoot(segments: string[], root: string): string | null {
  const rootSegments = root.replaceAll("\\", "/").replace(/\/+$/, "").split("/").filter(Boolean);
  const underRoot =
    rootSegments.length < segments.length &&
    rootSegments.every((segment, index) => segments[index]!.toLowerCase() === segment.toLowerCase());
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
    class="agent-markdown"
    :data-streaming="streaming"
    @click="onContentClick"
    @contextmenu="onContentContextMenu"
  >
    <NodeRenderer
      :is-dark="colorScheme === 'dark'"
      :content="content"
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
    <DropdownMenuRoot v-model:open="linkMenuOpen" :modal="false">
      <DropdownMenuPortal>
        <DropdownMenuContent
          class="menu-content"
          :reference="linkMenuAnchor"
          side="bottom"
          align="start"
          @close-auto-focus.prevent
        >
          <DropdownMenuItem
            class="menu-item"
            data-action="markdown-open-external"
            :disabled="externalFileBlocked"
            :title="!contextLink?.url && contextLink?.project?.remote ? t('tools.openExternallyRemote') : undefined"
            @select="openContextLink"
            >{{ t("tools.openExternally") }}</DropdownMenuItem
          >
          <DropdownMenuItem class="menu-item" data-action="markdown-copy-address" @select="copyContextLink">
            {{ t("links.copyAddress") }}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenuRoot>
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
  color: light-dark(#292d34, #e2e4e9);
  overflow-wrap: anywhere;
  /* Set these on the renderer itself: its own defaults shadow inherited --ms-* values. */
  --ms-font-sans: var(--font-sans);
  --ms-font-mono: var(--font-mono);
  --ms-text-body: var(--markdown-body-size);
  --ms-text-label: var(--font-size-caption);
  --ms-leading-body: var(--line-height-body);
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
  --ms-flow-paragraph-y: 12px;
  --ms-flow-list-y: 12px;
  --ms-flow-list-item-y: 6px;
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
.agent-markdown :deep(.markstream-vue .strong-node) {
  font-weight: 600;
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
/* Keep wrapped identifiers readable without making each fragment look like a badge. */
.agent-markdown :deep(.markstream-vue .inline-code) {
  padding: 0 4px;
  border-radius: 3px;
  font-size: max(13px, 0.875em);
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
