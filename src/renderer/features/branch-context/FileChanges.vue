<script setup lang="ts">
import { Item } from "@/components/ui/item";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { computed, ref } from "vue";
import { ChevronRight, FileText } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import type { FileChange } from "../../../shared/file-changes";
import { useWorkspaceStore } from "../../stores/workspace";
import { useLayoutStore } from "../../stores/layout";
import { useNoticeStore } from "../../stores/notice";

const props = defineProps<{ changes: FileChange[]; sessionPath: string; entryId: string }>();
const { t } = useI18n();
const workspace = useWorkspaceStore();
const layout = useLayoutStore();
const notice = useNoticeStore();
const busy = ref<string | null>(null);
const totals = computed(() =>
  props.changes.reduce(
    (sum, file) => ({
      added: sum.added + (file.added ?? 0),
      removed: sum.removed + (file.removed ?? 0),
      partial: sum.partial || file.added === null || file.removed === null,
    }),
    { added: 0, removed: 0, partial: false },
  ),
);
const filename = (path: string) => path.split("/").at(-1);
const directory = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
async function open(change: FileChange, review: boolean) {
  busy.value = change.ref;
  const project = workspace.project;
  try {
    if (review) await workspace.openTurnChange(props.sessionPath, change);
    else if (
      !(await workspace.openFile(change.path, undefined, { session: props.sessionPath, entryId: props.entryId }))
    )
      return;
    if (workspace.project === project) await layout.openTool(review ? "changes" : "files");
  } catch (error) {
    notice.showNotice(error instanceof Error ? error.message : String(error), "error");
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <Collapsible v-if="changes.length" class="file-changes" default-open>
    <CollapsibleTrigger class="w-full text-left">
      <ChevronRight :size="13" class="disclosure" />
      <span class="change-count">{{ t("fileChanges.count", { n: changes.length }, changes.length) }}</span>
      <span class="change-added">+{{ totals.added }}</span>
      <span class="change-removed">−{{ totals.removed }}</span>
      <small v-if="totals.partial" :aria-description="t('fileChanges.partial')">{{
        t("fileChanges.partialLabel")
      }}</small> </CollapsibleTrigger
    ><CollapsibleContent>
      <ul>
        <Item as="li" size="xs" v-for="change in changes" :key="change.path">
          <FileText :size="14" class="change-icon" />
          <div class="change-filename" :aria-description="change.path">
            <strong>{{ filename(change.path) }}</strong><small>{{ directory(change.path) }}</small>
          </div>
          <span class="change-status" :aria-description="t(`fileChanges.${change.status}`)">{{
            { added: "A", modified: "M", deleted: "D", unchanged: "" }[change.status]
          }}</span>
          <span v-if="change.added !== null" class="change-added">+{{ change.added }}</span>
          <span v-if="change.removed !== null" class="change-removed">−{{ change.removed }}</span>
          <small v-if="change.reason" class="change-reason">{{ t(`fileChanges.${change.reason}`) }}</small>
          <div class="change-actions">
            <Button
              variant="outline"
              size="xs"
              type="button"
              :disabled="busy === change.ref || !!change.reason"
              @click="open(change, true)"
            >
              {{ t("fileChanges.review") }}
            </Button>
            <Button
              variant="outline"
              size="xs"
              type="button"
              :disabled="busy === change.ref || change.status === 'deleted'"
              @click="open(change, false)"
            >
              {{ t("common.open") }}
            </Button>
          </div>
        </Item>
      </ul>
    </CollapsibleContent></Collapsible
  >
</template>

<style scoped>
.file-changes {
  margin-top: 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
  font-size: var(--font-size-ui);
  container-type: inline-size;
}
[data-slot="collapsible-trigger"] {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  padding: 10px 12px;
  cursor: pointer;
}

[data-slot="collapsible-trigger"] .disclosure {
  transition: transform 0.15s;
}
.change-count {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-state="open"] [data-slot="collapsible-trigger"] .disclosure {
  transform: rotate(90deg);
}
ul {
  list-style: none;
  margin: 0;
  padding: 3px 0;
  border-top: 1px solid var(--border);
}
.change-icon {
  flex-shrink: 0;
  color: var(--muted);
}
.change-filename {
  flex: 1;
  min-width: 80px;
  overflow: hidden;
}
.change-filename strong,
.change-filename small {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
strong {
  font-weight: 500;
}
small,
.change-status {
  color: var(--muted);
  font-size: 11px;
}
.change-added {
  color: var(--success);
  font-variant-numeric: tabular-nums;
}
.change-removed {
  color: var(--danger);
  font-variant-numeric: tabular-nums;
}
.change-reason {
  max-width: 100%;
}
.change-actions {
  display: flex;
  gap: 5px;
  margin-left: auto;
}
/* The docked panel can be dragged narrow. The wide row needs roughly 290px of
   content before its name, directory, totals and actions stop fitting, so below
   300px the filename and its directory share one ellipsized line and the actions
   take their own line, instead of wrapping into four rows per file. The cut sits
   under the default panel width, which keeps the wide layout for default docks. */
@container (max-width: 300px) {
  li {
    padding: 5px 10px;
    row-gap: 3px;
  }
  .change-filename {
    min-width: 0;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .change-filename strong,
  .change-filename small {
    display: inline;
  }
  .change-filename small {
    margin-left: 5px;
  }
  .change-actions {
    flex-basis: 100%;
    justify-content: flex-end;
  }
}
</style>
