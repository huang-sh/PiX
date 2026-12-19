<script setup lang="ts">
import { Badge } from "@/components/ui/badge";
import ActionHint from "@/components/ActionHint.vue";
import { Button } from "@/components/ui/button";
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { History } from "@lucide/vue";
import { history, togglePanel, undoDepth } from "./store";

const { t } = useI18n();

const depth = computed(() => undoDepth());
const badge = computed(() => (depth.value > 99 ? "99+" : depth.value > 0 ? String(depth.value) : ""));
defineOptions({ inheritAttrs: false });
</script>

<template>
  <ActionHint :label="t('history.button.title')"
    ><Button
      v-bind="$attrs"
      :variant="history.panelOpen ? 'secondary' : 'outline'"
      size="icon-lg"
      type="button"
      class="history-floating-btn shadow-sm"
      :aria-expanded="history.panelOpen"
      @click="togglePanel()"
    >
      <History data-icon="inline-start" />
      <Badge v-if="badge" class="absolute -top-1 -right-1 h-[17px] min-w-[17px] px-1 text-[10px] font-bold">{{
        badge
      }}</Badge>
    </Button></ActionHint
  >
</template>

<style scoped>
/* ── floating history button ───────────────────────────────────────── */

.history-floating-btn {
  position: fixed;
  /* Stacked above the graph controls row (right: 8px, bottom: 33px + 32px tall). */
  right: 8px;
  bottom: 68px;
  z-index: 155;
}
</style>
