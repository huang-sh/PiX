<script setup lang="ts">
import { Sidebar, SidebarContent, SidebarHeader, SidebarFooter } from "@/components/ui/sidebar";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { Toggle } from "@/components/ui/toggle";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import ActionHint from "@/components/ActionHint.vue";
import {
  Archive,
  ArchiveRestore,
  CircleStop,
  Folder,
  FolderOpen,
  FolderSync,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  SquarePen,
  Star,
  Upload,
} from "@lucide/vue";
import {
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useI18n } from "vue-i18n";
import { ref, watch } from "vue";
import type { ProjectGroup } from "../../../shared/types";
import { Button } from "@/components/ui/button";
import SearchField from "../../components/SearchField.vue";
import NavigatorMenu from "./NavigatorMenu.vue";
import { useSessionStore } from "../../stores/session";
import { useLayoutStore } from "../../stores/layout";
import { useNoticeStore } from "../../stores/notice";
import { copyText, desktop } from "../../api";
import { relativeTimeUnit } from "../../lib/relative-time";

const emit = defineEmits<{
  pickProject: [];
  activateProject: [record: ProjectGroup];
  createProjectSession: [record: ProjectGroup];
  openProjectSession: [record: ProjectGroup, path: string];
  rename: [record: ProjectGroup, path: string, current: string];
  removeProjectSession: [record: ProjectGroup, path: string];
  forgetProject: [record: ProjectGroup];
  menuOpenChange: [open: boolean];
}>();
const session = useSessionStore();
const layout = useLayoutStore();
const notice = useNoticeStore();
const { t } = useI18n();
const expanded = ref(new Set<string>());
const collapsed = ref(new Set<string>());
const previewCount = 5;

// Project session lists start collapsed; each one expands on demand and stays
// in whatever state the user last left it for the rest of the session.
const seen = new Set<string>();
watch(
  () => session.filteredProjects,
  (projects) => {
    const fresh = projects.filter((record) => !seen.has(record.id));
    if (!fresh.length) return;
    for (const record of fresh) seen.add(record.id);
    collapsed.value = new Set([...collapsed.value, ...fresh.map((record) => record.id)]);
  },
  { immediate: true },
);

function relative(value: string) {
  const { unit, n } = relativeTimeUnit(Date.now() - new Date(value).getTime());
  return t(`time.${unit}`, { n });
}

function visible(record: ProjectGroup) {
  return session.query || expanded.value.has(record.id) ? record.sessions : record.sessions.slice(0, previewCount);
}

function showAll(id: string) {
  expanded.value = new Set(expanded.value).add(id);
}

function toggleProject(id: string) {
  const next = new Set(collapsed.value);
  next.has(id) ? next.delete(id) : next.add(id);
  collapsed.value = next;
}

function remoteLabel(record: ProjectGroup) {
  const remote = record.project.remote;
  return remote?.kind === "ssh" ? remote.host : remote?.distro;
}

async function copy(value: string) {
  try {
    await copyText(value);
    notice.showNotice(t("common.copied"));
  } catch {
    notice.showNotice(t("common.copyFailed"), "error");
  }
}

async function revealSession(record: ProjectGroup, path: string) {
  try {
    await desktop.invoke("app.revealSession", { id: record.id, path });
  } catch {
    notice.showNotice(t("nav.revealFailed"), "error");
  }
}
</script>

<template>
  <Sidebar class="panel navigator-panel">
    <SidebarHeader class="panel-header flex-row">
      <strong>{{ t("nav.projects") }}</strong>
      <ActionHint :description="t(layout.layout.navigatorPinned ? 'nav.unpinPanel' : 'nav.pinPanel')"
        ><Button
          data-action="navigator-pin"
          variant="ghost"
          size="icon"
          :class="{ 'is-pinned': layout.layout.navigatorPinned }"
          :aria-label="t('nav.pinPanel')"
          :aria-pressed="layout.layout.navigatorPinned"
          @click="layout.toggleNavigatorPinned()"
        >
          <PinOff data-icon="inline-start" v-if="layout.layout.navigatorPinned" />
          <Pin data-icon="inline-start" v-else /> </Button
      ></ActionHint>
    </SidebarHeader>

    <div class="navigator-actions">
      <Button class="navigator-new-session" variant="ghost" @click="session.create()">
        <Plus data-icon="inline-start" />{{ t("nav.newSession") }}
      </Button>
      <ActionHint :label="t('nav.importSession')"
        ><Button variant="ghost" size="icon" :disabled="!session.activeProjectId" @click="session.importSession()">
          <Upload data-icon="inline-start" /> </Button
      ></ActionHint>
      <ActionHint :label="t('nav.refreshSessions')"
        ><Button variant="ghost" size="icon" :disabled="!session.activeProjectId" @click="session.refresh()">
          <RefreshCw data-icon="inline-start" /> </Button
      ></ActionHint>
    </div>

    <SearchField
      v-model="session.query"
      class="session-search w-auto"
      :placeholder="t('nav.searchSessions')"
      :aria-label="t('nav.searchSessions')"
    />

    <SidebarContent
      ><nav class="project-list">
        <Collapsible
          as="section"
          :open="!!session.query || !collapsed.has(record.id)"
          @update:open="toggleProject(record.id)"
          v-for="record in session.filteredProjects"
          :key="record.id"
          class="project-group"
          :data-project-id="record.id"
        >
          <div class="project-row" :class="{ active: record.id === session.activeProjectId }">
            <CollapsibleTrigger as-child
              ><ActionHint :description="record.project.path"
                ><Button variant="ghost" size="sm" class="project-main" type="button">
                  <FolderOpen data-icon="inline-start" v-if="!collapsed.has(record.id)" />
                  <FolderSync data-icon="inline-start" v-else-if="record.project.remote" />
                  <Folder data-icon="inline-start" v-else />
                  <strong>{{ record.project.name }}</strong>
                  <small v-if="record.project.remote">{{ remoteLabel(record) }}</small>
                </Button></ActionHint
              ></CollapsibleTrigger
            >
            <i
              v-if="record.project.remote"
              class="project-connection"
              :class="{ connected: record.connected }"
              :aria-description="record.connected ? t('nav.connected') : t('nav.disconnected')"
            />
            <div class="project-actions">
              <NavigatorMenu @open-change="emit('menuOpenChange', $event)">
                <DropdownMenuTrigger as-child
                  ><ActionHint :label="t('nav.projectActions')">
                    <Button variant="ghost" size="icon">
                      <MoreHorizontal data-icon="inline-start" />
                    </Button> </ActionHint
                ></DropdownMenuTrigger>
                <DropdownMenuContent data-navigator-menu class="min-w-44" :side-offset="5">
                  <DropdownMenuGroup>
                    <DropdownMenuItem @select="emit('activateProject', record)" inset>
                      {{ t("nav.openProject") }}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-action="project-archive"
                      @select="session.archiveProject(record.id, !record.archived)"
                    >
                      <Archive v-if="!record.archived" />
                      <ArchiveRestore v-else />
                      {{ t(record.archived ? "nav.unarchiveProject" : "nav.archiveProject") }}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      :disabled="record.id === session.activeProjectId"
                      @select="emit('forgetProject', record)"
                      inset
                    >
                      {{ t("nav.removeFromList") }}
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </NavigatorMenu>
              <ActionHint :label="t('nav.newSessionInProject')"
                ><Button
                  data-action="create-project-session"
                  variant="ghost"
                  size="icon"
                  @click="emit('createProjectSession', record)"
                >
                  <SquarePen data-icon="inline-start" /> </Button
              ></ActionHint>
            </div>
          </div>

          <CollapsibleContent
            ><div class="project-sessions">
              <div v-for="item in visible(record)" :key="item.path" class="session-row">
                <NavigatorMenu context @open-change="emit('menuOpenChange', $event)">
                  <ContextMenuTrigger as-child
                    ><ActionHint :description="item.name || item.firstMessage || item.id">
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        class="session-item"
                        :class="{
                          active: record.id === session.activeProjectId && session.current?.session.path === item.path,
                          archived: item.archived,
                        }"
                        @click="emit('openProjectSession', record, item.path)"
                      >
                        <span>
                          <strong>{{ item.name || item.firstMessage || item.id }}</strong>
                          <Star v-if="item.pinned" class="session-pin" data-icon="inline-end" aria-hidden="true" />
                          <small>{{ relative(item.modified) }}</small>
                          <Badge v-if="item.archived" variant="outline">{{ t("nav.archived") }}</Badge>
                        </span>
                        <Spinner
                          data-icon="inline-end"
                          v-if="item.running"
                          :aria-label="t('nav.stopSession')"
                          class="running"
                        />
                        <i
                          v-else-if="
                            record.id === session.activeProjectId && session.current?.session.path === item.path
                          "
                          class="current"
                          aria-hidden="true"
                        />
                      </Button> </ActionHint
                  ></ContextMenuTrigger>
                  <ContextMenuContent data-navigator-menu class="min-w-44">
                    <ContextMenuGroup>
                      <ContextMenuItem
                        v-if="item.running"
                        data-action="session-stop"
                        variant="destructive"
                        @select="session.stop(item.path, record.id)"
                      >
                        <CircleStop />{{ t("nav.stopSession") }}
                      </ContextMenuItem>
                      <ContextMenuItem data-action="session-pin" @select="session.pin(item.path, !item.pinned)">
                        <Star />{{ t(item.pinned ? "nav.unpinSession" : "nav.pinSession") }}
                      </ContextMenuItem>
                      <ContextMenuItem data-action="session-copy-path" @select="copy(item.path)" inset>
                        {{ t("nav.copyPath") }}
                      </ContextMenuItem>
                      <ContextMenuItem data-action="session-copy-id" @select="copy(item.id)" inset>
                        {{ t("nav.copySessionId") }}
                      </ContextMenuItem>
                      <ContextMenuItem
                        data-action="session-reveal"
                        :disabled="record.project.remote?.kind === 'ssh'"
                        :aria-description="
                          record.project.remote?.kind === 'ssh' ? t('nav.revealRemoteUnavailable') : undefined
                        "
                        @select="revealSession(record, item.path)"
                        inset
                      >
                        {{ t("nav.revealSession") }}
                      </ContextMenuItem>
                      <ContextMenuItem
                        data-action="session-rename"
                        @select="emit('rename', record, item.path, item.name ?? '')"
                        inset
                      >
                        {{ t("common.rename") }}
                      </ContextMenuItem>
                      <ContextMenuItem
                        data-action="session-archive"
                        @select="session.archiveSession(item.path, !item.archived)"
                      >
                        <Archive v-if="!item.archived" />
                        <ArchiveRestore v-else />
                        {{ t(item.archived ? "nav.unarchiveSession" : "nav.archiveSession") }}
                      </ContextMenuItem>
                      <ContextMenuItem
                        data-action="session-delete"
                        variant="destructive"
                        @select="emit('removeProjectSession', record, item.path)"
                        inset
                      >
                        {{ t("common.delete") }}
                      </ContextMenuItem>
                    </ContextMenuGroup>
                  </ContextMenuContent>
                </NavigatorMenu>
              </div>
              <Button
                variant="ghost"
                size="sm"
                v-if="!session.query && !expanded.has(record.id) && record.sessions.length > previewCount"
                type="button"
                class="show-more w-full justify-start"
                @click="showAll(record.id)"
              >
                {{ t("nav.showMore") }}
              </Button>
              <Empty v-if="!record.sessions.length" variant="plain" role="status"
                ><EmptyDescription>{{ t("nav.noSessions") }}</EmptyDescription></Empty
              >
            </div>
          </CollapsibleContent></Collapsible
        >
        <Empty v-if="!session.filteredProjects.length" variant="plain" role="status"
          ><EmptyDescription>{{ t("nav.noProjects") }}</EmptyDescription></Empty
        >
      </nav></SidebarContent
    >

    <SidebarFooter class="navigator-footer">
      <Toggle data-action="navigator-show-archived" class="w-full justify-start" v-model="session.showArchived">
        <Archive data-icon="inline-start" />{{ t(session.showArchived ? "nav.hideArchived" : "nav.showArchived") }}
      </Toggle>
    </SidebarFooter>
  </Sidebar>
</template>

<style scoped>
.navigator-new-session {
  flex-grow: 1;
  justify-content: flex-start;
}
/* The accent marks the pressed state and yields to the hover colour. */
.is-pinned:not(:hover) {
  color: var(--accent);
}

.navigator-panel {
  background: var(--navigator);
}
.navigator-panel .panel-header {
  background: var(--navigator);
}
.navigator-actions {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 10px 9px 6px;
}
.session-search {
  margin: 2px 10px 8px;
  background: var(--surface);
}
.project-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 7px 12px;
}
.project-group {
  margin-bottom: 9px;
}
.project-row {
  display: flex;
  align-items: center;
  min-height: 42px;
  border-radius: var(--corner-sm);
}
.project-row:hover,
.project-row.active {
  background: color-mix(in srgb, var(--surface) 65%, transparent);
}
.project-main {
  justify-content: flex-start;
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 0;
  gap: 9px;
  padding: 0 8px;
  text-align: left;
}
.project-main svg {
  flex: 0 0 auto;
  color: var(--muted);
}
.project-main strong {
  overflow: hidden;
  font-size: var(--font-size-ui);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.project-main small {
  overflow: hidden;
  margin-left: auto;
  color: var(--faint);
  font-size: var(--font-size-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.project-connection {
  flex: 0 0 8px;
  width: 8px;
  height: 8px;
  margin: 0 7px;
  border-radius: 50%;
  background: var(--border-strong);
}
.project-connection.connected {
  background: var(--success);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--success) 12%, transparent);
}
.project-actions {
  display: flex;
  flex: 0 0 auto;
  opacity: 0;
}
.project-row:hover .project-actions,
.project-row:focus-within .project-actions {
  opacity: 1;
}
.project-row:hover .project-connection,
.project-row:focus-within .project-connection {
  display: none;
}
.project-sessions {
  padding-left: 28px;
}
.session-item {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 10px;
  align-items: center;
  width: 100%;
  min-height: 32px;
  margin: 1px 0;
  padding: 5px 7px 5px 11px;
  border-radius: var(--corner-sm);
  text-align: left;
}
.session-item.active {
  background: var(--muted-surface);
}
.session-item > i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}
.session-item > i.current {
  background: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.session-item > span {
  display: flex;
  align-items: baseline;
  min-width: 0;
  gap: 8px;
  padding-right: 8px;
}
.session-item strong {
  overflow: hidden;
  font-size: var(--font-size-ui);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.session-item small {
  flex-shrink: 0;
  margin-left: auto;
  color: var(--faint);
  font-size: var(--font-size-caption);
  white-space: nowrap;
}
.session-item .session-pin {
  flex-shrink: 0;
  color: var(--accent);
}
.session-item.archived strong {
  color: var(--muted);
}
.navigator-footer {
  display: grid;
  gap: 2px;
  padding: 8px;
  border-top: 1px solid var(--border);
}
</style>
