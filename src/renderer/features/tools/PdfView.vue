<script setup lang="ts">
import { Alert } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";
import ActionHint from "@/components/ActionHint.vue";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { Minus, Plus } from "@lucide/vue";
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const props = defineProps<{ dataUrl: string }>();

const pages = shallowRef<HTMLCanvasElement[]>([]);
const pageCount = ref(0);
const zoom = ref(1);
const loading = ref(true);
const failed = ref(false);
const pagesEl = ref<HTMLElement>();
const { t } = useI18n();

// Each render pass bumps `run`; async work from older passes (getPage,
// renderTask) is discarded so zoom changes and unmounts cancel cleanly.
let pdf: PDFDocumentProxy | undefined;
let loadingTask: PDFDocumentLoadingTask | undefined;
let renderTask: RenderTask | undefined;
let run = 0;

function clampZoom(next: number) {
  zoom.value = Math.min(3, Math.max(0.25, Math.round(next * 100) / 100));
}

// Decoding inline sidesteps fetch(): the app CSP's connect-src does not
// allow data: URLs, while atob needs no network permission at all.
function decodeDataUrl(dataUrl: string): Uint8Array {
  const binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
  const data = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) data[index] = binary.charCodeAt(index);
  return data;
}

async function load() {
  const id = ++run;
  renderTask?.cancel();
  renderTask = undefined;
  loading.value = true;
  failed.value = false;
  pages.value = [];
  try {
    const next = pdfjs.getDocument({ data: decodeDataUrl(props.dataUrl) });
    const book = await next.promise;
    await loadingTask?.destroy();
    loadingTask = next;
    pdf = book;
    pageCount.value = book.numPages;
    await render();
  } catch {
    // A newer load may already be underway (tab switch); its state wins.
    if (id === run) {
      failed.value = true;
      loading.value = false;
    }
  }
}

async function render() {
  if (!pdf) return;
  const id = ++run;
  renderTask?.cancel();
  renderTask = undefined;
  failed.value = false;
  loading.value = true;
  pages.value = [];
  // jsdom and hidden panels measure 0; a 1:1 viewport keeps tests and the
  // first paint deterministic until the container has a real width.
  const available = (pagesEl.value?.clientWidth ?? 0) - 32;
  const canvases: HTMLCanvasElement[] = [];
  try {
    const first = await pdf.getPage(1);
    const fit = available > 0 ? available / first.getViewport({ scale: 1 }).width : 1;
    const scale = fit * zoom.value;
    const dpr = window.devicePixelRatio || 1;
    const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
    for (let number = 1; number <= pdf.numPages; number++) {
      if (id !== run) return;
      const page = await pdf.getPage(number);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      const task = page.render({ canvas, viewport, transform });
      renderTask = task;
      await task.promise;
      if (id !== run) return;
      canvases.push(canvas);
      pages.value = [...canvases];
    }
    loading.value = false;
  } catch (error) {
    // A cancelled pass belongs to a newer zoom/load, not to this view.
    if (id === run && !(error instanceof Error && error.name === "RenderingCancelledException")) {
      failed.value = true;
      loading.value = false;
    }
  }
}

watch(pages, (list) => pagesEl.value?.replaceChildren(...list));
watch(zoom, () => void render());
watch(
  () => props.dataUrl,
  () => {
    loading.value = true;
    pages.value = [];
    void load();
  },
);
onMounted(() => void load());
onBeforeUnmount(() => {
  run++;
  renderTask?.cancel();
  void loadingTask?.destroy();
  loadingTask = undefined;
  pdf = undefined;
});
</script>

<template>
  <div class="pdf-view" data-pdf-view>
    <div class="pdf-toolbar">
      <ActionHint :label="t('tools.pdfZoomOut')"
        ><Button
          variant="ghost"
          size="icon"
          :disabled="zoom <= 0.25"
          data-action="pdf-zoom-out"
          @click="clampZoom(zoom - 0.25)"
        >
          <Minus data-icon="inline-start" /> </Button
      ></ActionHint>
      <span class="pdf-zoom-level">{{ Math.round(zoom * 100) }}%</span>
      <ActionHint :label="t('tools.pdfZoomIn')"
        ><Button
          variant="ghost"
          size="icon"
          :disabled="zoom >= 3"
          data-action="pdf-zoom-in"
          @click="clampZoom(zoom + 0.25)"
        >
          <Plus data-icon="inline-start" /> </Button
      ></ActionHint>
      <span v-if="pageCount" class="pdf-page-count">{{ t("tools.pdfPages", { count: pageCount }) }}</span>
    </div>
    <div class="pdf-pages">
      <Alert v-if="failed" variant="destructive">{{ t("tools.pdfFailed") }}</Alert>
      <p
        v-else-if="loading && !pages.length"
        role="status"
        class="flex items-center justify-center gap-2 p-3 text-muted-foreground"
      >
        <Spinner />{{ t("tools.pdfLoading") }}
      </p>
      <!-- Canvas host is written imperatively by the pages watcher; Vue only
           owns the empty element, so patches never collide with canvases. -->
      <div ref="pagesEl" class="pdf-canvas-stack"></div>
    </div>
  </div>
</template>

<style scoped>
.pdf-view {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  background: var(--muted-surface);
}
.pdf-toolbar {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 34px;
  padding: 0 8px;
  border-bottom: 1px solid var(--border);
}
.pdf-zoom-level {
  min-width: 44px;
  color: var(--muted);
  font: var(--font-size-code)/1 var(--font-mono);
  text-align: center;
}
.pdf-page-count {
  margin-left: auto;
  color: var(--faint);
  font-size: var(--font-size-caption);
}
.pdf-pages {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 24px;
}
.pdf-canvas-stack {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
}
.pdf-pages canvas {
  box-shadow: var(--shadow);
  background: white;
}
</style>
