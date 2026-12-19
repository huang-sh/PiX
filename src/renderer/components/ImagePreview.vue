<script setup lang="ts">
import { Spinner } from "@/components/ui/spinner";
import { Alert } from "@/components/ui/alert";
import ActionHint from "@/components/ActionHint.vue";
import { Button } from "@/components/ui/button";
import { X, ZoomIn, ZoomOut } from "@lucide/vue";
import { DialogClose, DialogContent, Dialog, DialogTitle } from "@/components/ui/dialog";
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useLayoutStore } from "../stores/layout";

const layout = useLayoutStore();
const { t } = useI18n();
const zoomed = ref(false);
let returnFocus: HTMLElement | undefined;
watch(
  () => layout.imagePreview,
  (image) => {
    if (!image) return;
    zoomed.value = false;
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  },
);
function restoreFocus(event: Event) {
  if (!returnFocus?.isConnected) return;
  event.preventDefault();
  returnFocus.focus({ preventScroll: true });
}
</script>

<template>
  <Dialog :open="!!layout.imagePreview" @update:open="!$event && (layout.imagePreview = undefined)">
    <DialogContent
      :show-close-button="false"
      size="preview"
      @overlay-click="layout.imagePreview = undefined"
      class="image-viewer z-preview-content h-[90vh] w-[94vw] min-w-0 p-3"
      data-image-preview
      :aria-describedby="undefined"
      @close-auto-focus="restoreFocus"
    >
      <header>
        <DialogTitle>{{ t("draft.imagePreview") }} · {{ layout.imagePreview?.alt }}</DialogTitle>
        <ActionHint :label="t(zoomed ? 'draft.imageFit' : 'draft.imageActualSize')"
          ><Button
            variant="ghost"
            size="icon-lg"
            type="button"
            data-image-preview-zoom
            :aria-pressed="zoomed"
            @click="zoomed = !zoomed"
          >
            <ZoomOut data-icon="inline-start" v-if="zoomed" /><ZoomIn data-icon="inline-start" v-else /> </Button
        ></ActionHint>
        <ActionHint :label="t('draft.closeImagePreview')"
          ><DialogClose as-child
            ><Button variant="ghost" size="icon-lg" type="button" data-image-preview-close>
              <X data-icon="inline-start" /></Button></DialogClose
        ></ActionHint>
      </header>
      <div class="image-viewer-stage" :class="{ 'is-zoomed': zoomed }" @click.self="layout.imagePreview = undefined">
        <Alert v-if="layout.imagePreview?.error" variant="destructive">{{ layout.imagePreview.error }}</Alert>
        <p v-else-if="!layout.imagePreview?.src" class="flex items-center gap-2" role="status">
          <Spinner />{{ t("draft.imagesReading") }}
        </p>
        <img
          v-else-if="layout.imagePreview"
          :src="layout.imagePreview.src"
          :alt="layout.imagePreview.alt"
          draggable="false"
        />
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-bottom: 12px;
}
header h2 {
  flex: 1;
  margin: 0;
  font-size: 14px;
  font-weight: 500;
}
.image-viewer-stage {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
}
.image-viewer-stage img {
  display: block;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}
.image-viewer-stage.is-zoomed {
  display: block;
}
.image-viewer-stage.is-zoomed img {
  max-width: none;
  max-height: none;
  margin: auto;
}
</style>
