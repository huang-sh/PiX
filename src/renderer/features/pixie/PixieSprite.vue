<script setup lang="ts">
import { useResizeObserver } from "@vueuse/core";
import { spriteObstacles } from "./sprite-obstacles";
import ActionHint from "@/components/ActionHint.vue";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { EyeOff, MessageSquare, MessageSquarePlus, Settings } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { usePixieStore } from "../../stores/pixie";
import { useLayoutStore } from "../../stores/layout";
import { useNoticeStore } from "../../stores/notice";
import { useSettingsStore } from "../../stores/settings";

// Moods map 1:1 onto resources/pixie (built from assets/pixie/animations-v1):
// an animated webp per mood plus a static poster of its first frame, shown
// instead under prefers-reduced-motion. Loop lengths mirror manifest.json so
// one-shot moods hand back to idle on a frame boundary.
type Mood = "idle" | "wave" | "think" | "happy";
const LOOP_MS: Record<Mood, number> = { idle: 2270, wave: 1880, think: 2860, happy: 2050 };
const SIZE = 96;
// A still window (no pointer, no keys) sends the sprite to sleep; any input
// wakes it. Sleep is derived, not a mood, so a run or a greeting overrides it.
const SLEEP_AFTER_MS = 10 * 60_000;

const pixie = usePixieStore();
const layout = useLayoutStore();
const notice = useNoticeStore();
const settings = useSettingsStore();
const { t } = useI18n();

// Layout adjustments must not overwrite the user's pinned position.
const dragging = ref<{ left: number; top: number }>();
const mood = ref<Mood>("idle");
const sleeping = ref(false);
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const reduced = ref(reducedMotion.matches);

let moodTimer: number | undefined;
let sleepCheck: number | undefined;
let lastActivity = Date.now();
let drag:
  | { element: HTMLElement; id: number; grabX: number; grabY: number; startX: number; startY: number; moved: boolean }
  | undefined;
let suppressClick = false;

const enabled = computed(() => layout.hydrated && settings.settings?.app.pixie?.sprite !== false);
// Relative on purpose: the built page loads over file://, where an absolute
// /pixie/… would resolve to the drive root instead of the renderer directory
// (same reason WelcomeScreen binds "icon.png" at runtime).
const image = computed(
  () => `pixie/${sleeping.value && mood.value === "idle" ? "sleep" : mood.value}.${reduced.value ? "png" : "webp"}`,
);

function playOnce(next: "wave" | "happy", loops: number) {
  mood.value = next;
  clearTimeout(moodTimer);
  moodTimer = window.setTimeout(() => (mood.value = "idle"), LOOP_MS[next] * loops);
}

function noteActivity() {
  lastActivity = Date.now();
  sleeping.value = false;
}

// --- Dragging and activation -------------------------------------------------
const obstacles = shallowRef<DOMRect[]>([]);
function measure() {
  const boxes: DOMRect[] = [];
  for (const el of spriteObstacles) {
    const box = el.getBoundingClientRect();
    if (box.width && box.height && !el.closest("[inert]")) boxes.push(box);
  }
  // Avoid the footer before the controls stacked above it.
  obstacles.value = boxes.sort((a, b) => b.top - a.top);
}
useResizeObserver(() => [document.documentElement, ...spriteObstacles], measure);

const position = computed(() => {
  const preferred = dragging.value ?? layout.layout.pixieSprite;
  let left = Math.max(8, Math.min(preferred?.left ?? window.innerWidth - SIZE - 18, window.innerWidth - SIZE - 8));
  let top = Math.max(44, Math.min(preferred?.top ?? window.innerHeight - SIZE - 64, window.innerHeight - SIZE - 8));
  for (const box of obstacles.value) {
    if (left >= box.right || left + SIZE <= box.left || top >= box.bottom || top + SIZE <= box.top) continue;
    if (box.top - SIZE >= 44) top = box.top - SIZE;
    else if (box.left - SIZE >= 8) left = box.left - SIZE;
    else if (box.right + SIZE <= window.innerWidth - 8) left = box.right;
    else if (box.bottom + SIZE <= window.innerHeight - 8) top = box.bottom;
  }
  return { left, top };
});
function startDrag(event: PointerEvent) {
  if (event.button !== 0) return;
  const element = event.currentTarget as HTMLElement;
  const rect = element.getBoundingClientRect();
  drag = {
    element,
    id: event.pointerId,
    grabX: event.clientX - rect.left,
    grabY: event.clientY - rect.top,
    startX: event.clientX,
    startY: event.clientY,
    moved: false,
  };
}
function dragMove(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.id) return;
  if (!drag.moved) {
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
    drag.moved = true;
    // Capture only once dragging is real: capturing on pointerdown would
    // swallow the click a plain tap must still produce.
    drag.element.setPointerCapture(event.pointerId);
  }
  dragging.value = { left: event.clientX - drag.grabX, top: event.clientY - drag.grabY };
}
function endDrag(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.id) return;
  // The click following a drag's pointerup must not toggle the card. A
  // cancelled drag gets no click at all, so the guard clears itself on the
  // next tick instead of poisoning a later keyboard activation.
  if (drag.moved) {
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 0);
    void layout.setPixieSprite(position.value);
    dragging.value = undefined;
  }
  drag = undefined;
}
function toggle() {
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  if (pixie.visible) pixie.hide();
  else pixie.show();
}
function openPixieSettings() {
  layout.settingsCategory = "pixie";
  layout.screen = "settings";
}
function hideSprite() {
  settings
    .update("app", { pixie: { sprite: false } })
    .catch((error) => notice.showNotice(error instanceof Error ? error.message : String(error), "error"));
}

onMounted(() => {
  // Warm the decoder so mood switches never show a blank frame.
  for (const name of ["idle", "wave", "think", "happy", "sleep"])
    new Image().src = `pixie/${name}.${reduced.value ? "png" : "webp"}`;
  noteActivity();
  // pointerdown too: a click without any move must wake a sleeping sprite.
  window.addEventListener("pointerdown", noteActivity, { passive: true });
  window.addEventListener("pointermove", noteActivity, { passive: true });
  window.addEventListener("keydown", noteActivity);
  document.addEventListener("pointermove", dragMove);
  document.addEventListener("pointerup", endDrag);
  document.addEventListener("pointercancel", endDrag);
  reducedMotion.addEventListener("change", onReducedMotionChange);
  sleepCheck = window.setInterval(() => {
    if (!sleeping.value && Date.now() - lastActivity >= SLEEP_AFTER_MS) sleeping.value = true;
  }, 30_000);
  // The launch greeting; a timed hand-back to idle.
  playOnce("wave", 2);
});
function onReducedMotionChange() {
  reduced.value = reducedMotion.matches;
}
onBeforeUnmount(() => {
  clearTimeout(moodTimer);
  clearInterval(sleepCheck);
  window.removeEventListener("pointerdown", noteActivity);
  window.removeEventListener("pointermove", noteActivity);
  window.removeEventListener("keydown", noteActivity);
  document.removeEventListener("pointermove", dragMove);
  document.removeEventListener("pointerup", endDrag);
  document.removeEventListener("pointercancel", endDrag);
  reducedMotion.removeEventListener("change", onReducedMotionChange);
});

// A finished run celebrates unless it failed. Entering Pixie mode greets,
// a new or ongoing run always thinks.
watch(
  () => pixie.running,
  (running, wasRunning) => {
    if (running) {
      clearTimeout(moodTimer);
      mood.value = "think";
    } else if (wasRunning && !pixie.error) playOnce("happy", 2);
  },
);
watch(
  () => pixie.visible,
  (visible) => {
    if (visible) playOnce("wave", 2);
  },
);
</script>

<template>
  <Teleport to="body">
    <ContextMenu v-if="enabled && layout.screen === 'workbench'">
      <ContextMenuTrigger as-child
        ><ActionHint :description="`${t('pixie.open')} · ${t('pixie.dragHint')}`">
          <Button
            variant="ghost"
            size="sm"
            type="button"
            class="pixie-sprite size-auto transition-none"
            :style="{ left: `${position.left}px`, top: `${position.top}px` }"
            :aria-label="t('pixie.title')"
            data-pixie-sprite
            @pointerdown="startDrag"
            @lostpointercapture="endDrag"
            @click="toggle"
          >
            <img :src="image" :width="SIZE" :height="SIZE" alt="" draggable="false" />
          </Button> </ActionHint
      ></ContextMenuTrigger>
      <ContextMenuContent data-pixie-menu>
        <ContextMenuGroup>
          <ContextMenuItem data-action="pixie-menu-toggle" @select="toggle">
            <MessageSquare /> {{ pixie.visible ? t("pixie.returnToCanvas") : t("pixie.menuOpen") }}
          </ContextMenuItem>
          <ContextMenuItem
            data-action="pixie-menu-new"
            :disabled="pixie.running || pixie.changingSession"
            @select="pixie.newSession()"
          >
            <MessageSquarePlus /> {{ t("pixie.newSession") }}
          </ContextMenuItem>
          <ContextMenuItem data-action="pixie-menu-settings" @select="openPixieSettings">
            <Settings /> {{ t("pixie.menuSettings") }}
          </ContextMenuItem>
          <ContextMenuItem data-action="pixie-menu-hide" @select="hideSprite">
            <EyeOff /> {{ t("pixie.menuHide") }}
          </ContextMenuItem>
        </ContextMenuGroup>
      </ContextMenuContent>
    </ContextMenu>
  </Teleport>
</template>

<style scoped>
/* Above workbench panels and below dialogs and toasts. */
.pixie-sprite {
  position: fixed;
  z-index: 130;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: grab;
  user-select: none;
  touch-action: none;
  border-radius: 12px;
}
.pixie-sprite:active {
  cursor: grabbing;
  translate: none;
}
.pixie-sprite img {
  display: block;
  width: 96px;
  height: 96px;
  pointer-events: none;
}
</style>
