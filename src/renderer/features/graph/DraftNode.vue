<script setup lang="ts">
import { X } from "@lucide/vue";
import { Handle, Position } from "@vue-flow/core";
import { useI18n } from "vue-i18n";
import type { PromptImage, RuntimeModel } from "../../../shared/types";
import type { NodePromptOverride, PersonaDefinition } from "../../../shared/types";
import PromptComposer from "../../components/PromptComposer.vue";
import Button from "../../components/ui/Button.vue";
import type { ComposerDraft } from "../../lib/composer-submission";

export interface DraftNodeData {
  draftState?: ComposerDraft;
  parentId: string | null;
  runnable: boolean;
  initializing?: boolean;
  creationError?: string;
  onRetry?: () => void;
  model: RuntimeModel | null;
  thinkingLevel: string;
  models: RuntimeModel[];
  personas?: PersonaDefinition[];
  promptOverride?: NodePromptOverride | null;
  onModel: (model: RuntimeModel) => void;
  onThinking: (level: string, explicit: boolean) => void;
  onCancel?: () => void;
  onSubmit: (text: string, images?: PromptImage[]) => Promise<boolean>;
}

const props = withDefaults(defineProps<{ id: string; data: DraftNodeData; autofocus?: boolean }>(), {
  autofocus: true,
});
// An existing draft stays mounted across modes. Only its initial mode decides
// whether mounting the editor claims focus.
const autofocusOnMount = props.autofocus;
const { t } = useI18n();
</script>

<template>
  <article class="draft-node nowheel" @click.stop>
    <Handle v-if="data.parentId" type="target" :position="Position.Left" />
    <header class="draft-drag-handle">
      <span><i />{{ t("draft.title") }}</span>
      <button v-if="data.onCancel" class="nodrag" type="button" :title="t('draft.close')" @click="data.onCancel">
        <X :size="14" />
      </button>
    </header>
    <PromptComposer
      class="nodrag"
      :draft-state="data.draftState"
      worktree-available
      :runnable="data.runnable"
      :editable="data.initializing || Boolean(data.creationError)"
      :model="data.model"
      :thinking-level="data.thinkingLevel"
      :models="data.models"
      :personas="data.personas"
      :prompt-override="data.promptOverride"
      :placeholder="
        data.initializing
          ? t('graph.preparingSession')
          : data.runnable || data.creationError
            ? t('draft.placeholder')
            : t('graph.blockedReadonly')
      "
      :autofocus="autofocusOnMount"
      auto-grow
      :on-model="data.onModel"
      :on-thinking="data.onThinking"
      :on-submit="data.onSubmit"
    />
    <div v-if="data.creationError" role="alert">
      <p>{{ data.creationError }}</p>
      <Button variant="outline" @click="data.onRetry?.()">{{ t("graph.retrySession") }}</Button>
    </div>
  </article>
</template>

<style scoped>
.draft-node > header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 24px;
  color: var(--faint);
  font-size: var(--font-size-caption);
  text-transform: uppercase;
  letter-spacing: 0.07em;
  cursor: grab;
  user-select: none;
}
.vue-flow__node.dragging .draft-drag-handle {
  cursor: grabbing;
}
.draft-node > header span {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--accent-strong);
  font-weight: 800;
}
.draft-node {
  width: 440px;
  padding: 14px;
  border: 1px dashed var(--accent);
  border-radius: 14px;
  background: var(--surface);
  box-shadow:
    0 0 0 2px var(--ring),
    0 4px 12px rgba(28, 36, 48, 0.06);
  text-align: left;
}
.draft-node > header i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 0 4px var(--ring);
}
.draft-node > header button {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  color: var(--faint);
}
.draft-node > header button:hover {
  background: var(--muted-surface);
  color: var(--text);
}
</style>
