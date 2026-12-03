<script setup lang="ts">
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
  ContextMenuItem,
  ContextMenuPortal,
  ContextMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuTrigger,
} from "reka-ui";
import { useI18n } from "vue-i18n";
import { ref, watch } from "vue";
import type { ProjectGroup } from "../../../shared/types";
import Button from "../../components/ui/Button.vue";
import SearchField from "../../components/ui/SearchField.vue";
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
  <aside class="panel navigator-panel">
    <header class="panel-header">
      <strong>{{ t("nav.projects") }}</strong>
      <Button
        data-action="navigator-pin"
        variant="ghost"
        size="icon"
        :class="{ 'is-pinned': layout.layout.navigatorPinned }"
        :title="t(layout.layout.navigatorPinned ? 'nav.unpinPanel' : 'nav.pinPanel')"
        :aria-label="t('nav.pinPanel')"
        :aria-pressed="layout.layout.navigatorPinned"
        @click="layout.toggleNavigatorPinned()"
      >
        <PinOff v-if="layout.layout.navigatorPinned" :size="16" />
        <Pin v-else :size="16" />
      </Button>
    </header>

    <div class="navigator-actions">
      <Button class="navigator-new-session" variant="ghost" @click="session.create()">
        <Plus :size="16" />{{ t("nav.newSession") }}
      </Button>
      <Button
        variant="ghost"
        size="icon"
        :title="t('nav.importSession')"
        :disabled="!session.activeProjectId"
        @click="session.importSession()"
      >
        <Upload :size="16" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        :title="t('nav.refreshSessions')"
        :disabled="!session.activeProjectId"
        @click="session.refresh()"
      >
        <RefreshCw :size="16" />
      </Button>
    </div>

    <SearchField
      v-model="session.query"
      class="session-search"
      :placeholder="t('nav.searchSessions')"
      :aria-label="t('nav.searchSessions')"
    />

    <nav class="project-list">
      <section
        v-for="record in session.filteredProjects"
        :key="record.id"
        class="project-group"
        :data-project-id="record.id"
      >
        <div class="project-row" :class="{ active: record.id === session.activeProjectId }">
          <button
            class="project-main"
            type="button"
            :title="record.project.path"
            :aria-expanded="!collapsed.has(record.id)"
            @click="toggleProject(record.id)"
          >
            <FolderOpen v-if="!collapsed.has(record.id)" :size="17" />
            <FolderSync v-else-if="record.project.remote" :size="17" />
            <Folder v-else :size="17" />
            <strong>{{ record.project.name }}</strong>
            <small v-if="record.project.remote">{{ remoteLabel(record) }}</small>
          </button>
          <i
            v-if="record.project.remote"
            class="project-connection"
            :class="{ connected: record.connected }"
            :title="record.connected ? t('nav.connected') : t('nav.disconnected')"
          />
          <div class="project-actions">
            <NavigatorMenu @open-change="emit('menuOpenChange', $event)">
              <DropdownMenuTrigger as-child>
                <Button variant="ghost" size="icon" :title="t('nav.projectActions')">
                  <MoreHorizontal :size="15" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuPortal>
                <DropdownMenuContent data-navigator-menu class="menu-content menu-with-icons" :side-offset="5">
                  <DropdownMenuItem class="menu-item" @select="emit('activateProject', record)">
                    {{ t("nav.openProject") }}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    data-action="project-archive"
                    class="menu-item"
                    @select="session.archiveProject(record.id, !record.archived)"
                  >
                    <Archive v-if="!record.archived" :size="14" />
                    <ArchiveRestore v-else :size="14" />
                    {{ t(record.archived ? "nav.unarchiveProject" : "nav.archiveProject") }}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    class="menu-item danger"
                    :disabled="record.id === session.activeProjectId"
                    @select="emit('forgetProject', record)"
                  >
                    {{ t("nav.removeFromList") }}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenuPortal>
            </NavigatorMenu>
            <Button
              data-action="create-project-session"
              variant="ghost"
              size="icon"
              :title="t('nav.newSessionInProject')"
              @click="emit('createProjectSession', record)"
            >
              <SquarePen :size="16" />
            </Button>
          </div>
        </div>

        <div v-if="!collapsed.has(record.id) || session.query" class="project-sessions">
          <div v-for="item in visible(record)" :key="item.path" class="session-row">
            <NavigatorMenu context @open-change="emit('menuOpenChange', $event)">
              <ContextMenuTrigger as-child>
                <button
                  type="button"
                  class="session-item"
                  :class="{
                    active: record.id === session.activeProjectId && session.current?.session.path === item.path,
                    archived: item.archived,
                  }"
                  :title="item.name || item.firstMessage || item.id"
                  @click="emit('openProjectSession', record, item.path)"
                >
                  <span>
                    <strong>{{ item.name || item.firstMessage || item.id }}</strong>
                    <Star v-if="item.pinned" class="session-pin" :size="12" aria-hidden="true" />
                    <small>{{ relative(item.modified) }}</small>
                    <small v-if="item.archived" class="archived-tag">{{ t("nav.archived") }}</small>
                  </span>
                  <i
                    :class="{
                      running: item.running,
                      current: record.id === session.activeProjectId && session.current?.session.path === item.path,
                    }"
                    :title="item.running ? t('nav.stopSession') : undefined"
                  />
                </button>
              </ContextMenuTrigger>
              <ContextMenuPortal>
                <ContextMenuContent data-navigator-menu class="menu-content menu-with-icons" :side-offset="5">
                  <ContextMenuItem
                    v-if="item.running"
                    data-action="session-stop"
                    class="menu-item danger"
                    @select="session.stop(item.path, record.id)"
                  >
                    <CircleStop :size="14" />{{ t("nav.stopSession") }}
                  </ContextMenuItem>
                  <ContextMenuItem
                    data-action="session-pin"
                    class="menu-item"
                    @select="session.pin(item.path, !item.pinned)"
                  >
                    <Star :size="14" />{{ t(item.pinned ? "nav.unpinSession" : "nav.pinSession") }}
                  </ContextMenuItem>
                  <ContextMenuItem data-action="session-copy-path" class="menu-item" @select="copy(item.path)">
                    {{ t("nav.copyPath") }}
                  </ContextMenuItem>
                  <ContextMenuItem data-action="session-copy-id" class="menu-item" @select="copy(item.id)">
                    {{ t("nav.copySessionId") }}
                  </ContextMenuItem>
                  <ContextMenuItem
                    data-action="session-reveal"
                    class="menu-item"
                    :disabled="record.project.remote?.kind === 'ssh'"
                    :title="record.project.remote?.kind === 'ssh' ? t('nav.revealRemoteUnavailable') : undefined"
                    @select="revealSession(record, item.path)"
                  >
                    {{ t("nav.revealSession") }}
                  </ContextMenuItem>
                  <ContextMenuItem
                    data-action="session-rename"
                    class="menu-item"
                    @select="emit('rename', record, item.path, item.name ?? '')"
                  >
                    {{ t("common.rename") }}
                  </ContextMenuItem>
                  <ContextMenuItem
                    data-action="session-archive"
                    class="menu-item"
                    @select="session.archiveSession(item.path, !item.archived)"
                  >
                    <Archive v-if="!item.archived" :size="14" />
                    <ArchiveRestore v-else :size="14" />
                    {{ t(item.archived ? "nav.unarchiveSession" : "nav.archiveSession") }}
                  </ContextMenuItem>
                  <ContextMenuItem
                    data-action="session-delete"
                    class="menu-item danger"
                    @select="emit('removeProjectSession', record, item.path)"
                  >
                    {{ t("common.delete") }}
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenuPortal>
            </NavigatorMenu>
          </div>
          <button
            v-if="!session.query && !expanded.has(record.id) && record.sessions.length > previewCount"
            type="button"
            class="show-more"
            @click="showAll(record.id)"
          >
            {{ t("nav.showMore") }}
          </button>
          <p v-if="!record.sessions.length" class="project-empty">{{ t("nav.noSessions") }}</p>
        </div>
      </section>
      <p v-if="!session.filteredProjects.length" class="empty-copy">{{ t("nav.noProjects") }}</p>
    </nav>

    <footer class="navigator-footer">
      <Button
        data-action="navigator-show-archived"
        variant="ghost"
        class="navigator-archived-toggle"
        :class="{ 'is-active': session.showArchived }"
        :aria-pressed="session.showArchived"
        @click="session.showArchived = !session.showArchived"
      >
        <Archive :size="16" />{{ t(session.showArchived ? "nav.hideArchived" : "nav.showArchived") }}
      </Button>
    </footer>
  </aside>
</template>

<style scoped>
.navigator-new-session {
  flex-grow: 1;
  justify-content: flex-start;
}
.navigator-archived-toggle {
  justify-content: flex-start;
}
/* The accent marks the pressed state and yields to the hover colour. */
.is-pinned:not(:hover),
.navigator-archived-toggle.is-active:not(:hover) {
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
  border-radius: var(--radius-sm);
}
.project-row:hover,
.project-row.active {
  background: color-mix(in srgb, var(--surface) 65%, transparent);
}
.project-main {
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
  background: #31a24c;
  box-shadow: 0 0 0 3px rgba(49, 162, 76, 0.1);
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
  border-radius: var(--radius-sm);
  text-align: left;
}
.session-item:hover {
  background: color-mix(in srgb, var(--surface) 74%, transparent);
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
  background: #5b7cfa;
  box-shadow: 0 0 0 3px rgba(91, 124, 250, 0.1);
}
.session-item > i.running {
  border: 2px solid var(--border-strong);
  border-top-color: var(--muted);
  background: transparent;
  animation: spin 0.8s linear infinite;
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
.session-item .archived-tag {
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 0 4px;
  color: var(--muted);
}
.session-item.archived strong {
  color: var(--muted);
}
.show-more {
  min-height: 34px;
  padding: 0 11px;
  color: var(--faint);
  font-size: var(--font-size-small);
  text-align: left;
}
.show-more:hover {
  color: var(--muted);
}
.project-empty {
  margin: 4px 11px 10px;
  color: var(--faint);
  font-size: var(--font-size-caption);
}
.navigator-footer {
  display: grid;
  gap: 2px;
  padding: 8px;
  border-top: 1px solid var(--border);
}
.navigator-footer > button {
  width: 100%;
}
</style>
