<script setup lang="ts">
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { createReusableTemplate } from "@vueuse/core";
import { ChevronRight, File, Folder } from "@lucide/vue";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuGroup,
  ContextMenu,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useI18n } from "vue-i18n";
import type { FileNode } from "../../../shared/types";

withDefaults(
  defineProps<{
    nodes: FileNode[];
    depth?: number;
    query?: string;
    activePath?: string;
    local?: boolean;
    /** Linux only: registered .desktop applications for a node's MIME type. */
    openWithApps?: (node: FileNode) => { id: string; name: string }[];
  }>(),
  { depth: 0, query: "", activePath: "", local: true, openWithApps: undefined },
);
const emit = defineEmits<{
  open: [path: string];
  expand: [node: FileNode];
  copyPath: [node: FileNode];
  openExternal: [node: FileNode];
  openWith: [node: FileNode];
  openWithApp: [node: FileNode, appId: string];
  /** Fires when a row menu opens so the parent can load the app list. */
  menuOpen: [node: FileNode];
}>();

const [DefineRowMenu, RowMenu] = createReusableTemplate<{ node: FileNode }>();
const { t } = useI18n();
// Windows and macOS open a native chooser through the parent; Linux picks
// from the .desktop list in a submenu.
const isLinux = /^Linux/i.test(navigator.platform);
</script>

<template>
  <DefineRowMenu v-slot="{ node }"
    ><ContextMenuContent class="min-w-[230px]" :side-offset="2"
      ><ContextMenuGroup>
        <ContextMenuItem data-action="tree-copy-path" @select="emit('copyPath', node)">
          {{ t("tools.copyPath") }}
        </ContextMenuItem>
        <ContextMenuItem
          data-action="tree-open-external"
          :disabled="!local"
          :aria-description="!local ? t('tools.openExternallyRemote') : undefined"
          @select="emit('openExternal', node)"
        >
          {{ t("tools.openExternally") }}
        </ContextMenuItem>
        <ContextMenuSub v-if="isLinux">
          <ContextMenuSubTrigger data-action="tree-open-with">
            {{ t("tools.openWith") }}
          </ContextMenuSubTrigger>

          <ContextMenuSubContent class="min-w-[230px]" :side-offset="2"
            ><ContextMenuGroup>
              <ContextMenuItem
                v-for="app in openWithApps?.(node) ?? []"
                :key="app.id"
                :data-app="app.id"
                @select="emit('openWithApp', node, app.id)"
              >
                {{ app.name }}
              </ContextMenuItem>
              <ContextMenuItem v-if="!(openWithApps?.(node) ?? []).length" disabled data-app="none">
                {{ t("tools.openWithNone") }}
              </ContextMenuItem>
            </ContextMenuGroup></ContextMenuSubContent
          >
        </ContextMenuSub>
        <ContextMenuItem v-else data-action="tree-open-with" @select="emit('openWith', node)">
          {{ t("tools.openWith") }}
        </ContextMenuItem>
      </ContextMenuGroup></ContextMenuContent
    ></DefineRowMenu
  >
  <!-- Triggers wrap only the row itself, never the nested
       subtree, so a right-click on a child row cannot bubble into an
       ancestor directory's menu. -->
  <template v-for="node in nodes" :key="node.path">
    <Collapsible
      v-if="node.kind === 'directory'"
      :data-directory-path="node.path"
      :key="query.trim() ? 'search' : 'browse'"
      :default-open="Boolean(query.trim())"
      @update:open="(open) => open && !node.children && emit('expand', node)"
      @vue:mounted="query.trim() && !node.children && emit('expand', node)"
    >
      <ContextMenu @update:open="(open) => open && emit('menuOpen', node)">
        <ContextMenuTrigger as-child>
          <CollapsibleTrigger class="tree-directory" :style="{ paddingLeft: `${8 + depth * 14}px` }">
            <ChevronRight class="tree-chevron" :size="13" />
            <Folder :size="14" />
            <span>{{ node.name }}</span>
          </CollapsibleTrigger>
        </ContextMenuTrigger>

        <RowMenu :node="node" />
      </ContextMenu>
      <CollapsibleContent
        ><FileTree
          :nodes="node.children ?? []"
          :depth="depth + 1"
          :query="query"
          :active-path="activePath"
          :local="local"
          :open-with-apps="openWithApps"
          @open="emit('open', $event)"
          @expand="emit('expand', $event)"
          @copy-path="emit('copyPath', $event)"
          @open-external="emit('openExternal', $event)"
          @open-with="emit('openWith', $event)"
          @open-with-app="(node, appId) => emit('openWithApp', node, appId)"
          @menu-open="emit('menuOpen', $event)"
        /> </CollapsibleContent
    ></Collapsible>
    <ContextMenu v-else @update:open="(open) => open && emit('menuOpen', node)">
      <ContextMenuTrigger as-child>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          class="tree-file"
          :data-file-path="node.path"
          :class="{ active: node.path === activePath }"
          :style="{ paddingLeft: `${8 + depth * 14}px` }"
          @click="emit('open', node.path)"
        >
          <File data-icon="inline-start" />
          <span>{{ node.name }}</span>
        </Button>
      </ContextMenuTrigger>

      <RowMenu :node="node" />
    </ContextMenu>
  </template>
</template>

<style scoped>
.tree-directory,
.tree-file {
  display: flex;
  justify-content: flex-start;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 34px;
  border-radius: 7px;
  color: var(--text);
  font-size: var(--font-size-small);
  font-weight: 450;
  text-align: left;
  transition:
    background 140ms ease,
    color 140ms ease;
}
.tree-directory:hover,
.tree-file:hover {
  background: var(--surface-subtle);
  color: var(--accent-strong);
}
.file-tree .tree-file.active {
  background: var(--muted-surface);
  color: var(--text);
}
.tree-directory span,
.tree-file span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tree-directory svg:not(.tree-chevron),
.tree-file > svg {
  color: var(--muted);
}
.tree-directory .tree-chevron {
  flex: 0 0 auto;
  color: var(--faint);
  transition: transform 120ms ease;
}
.tree-directory[aria-expanded="true"] .tree-chevron {
  transform: rotate(90deg);
}
.tree-file > svg {
  flex: 0 0 13px;
  margin-left: 19px;
}
</style>
