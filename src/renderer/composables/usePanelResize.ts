import { computed, ref, type ComputedRef } from "vue";
import { useLayoutStore } from "../stores/layout";

export interface PanelResize {
  width: ComputedRef<number>;
  minWidth: ComputedRef<number>;
  maxWidth: ComputedRef<number>;
  collapsed: ComputedRef<boolean>;
  start(event: PointerEvent): void;
  move(event: PointerEvent): void;
  finish(): void;
  keyboard(event: KeyboardEvent): void;
  reset(): void;
  collapse(): void;
  expand(): void;
}

/** Drag, keyboard and double-click resizing of one persisted Pixie panel width; unset, it follows the default. */
export function usePanelResize(
  panel: "pixie" | "pixieSession",
  limits: () => { minWidth: number; maxWidth: number; defaultWidth: number },
  options: { collapsible?: boolean } = {},
): PanelResize {
  const layout = useLayoutStore();
  const minWidth = computed(() => limits().minWidth);
  const maxWidth = computed(() => Math.max(minWidth.value, limits().maxWidth));
  const clamp = (width: number) => Math.round(Math.min(maxWidth.value, Math.max(minWidth.value, width)));
  const storedWidth = computed(() => clamp(layout.layout.widths[panel] ?? limits().defaultWidth));
  const isCollapsed = ref(false);
  const collapsed = computed(() => options.collapsible === true && isCollapsed.value);
  const width = computed(() => (collapsed.value ? 0 : storedWidth.value));
  const set = (value: number) => {
    layout.layout.widths[panel] = clamp(value);
  };
  const collapse = () => {
    if (options.collapsible) isCollapsed.value = true;
  };
  const expand = () => {
    isCollapsed.value = false;
  };
  let drag: { id: number; x: number; width: number } | undefined;
  // The OS folds two quick releases into a double click, so each press keeps
  // its own travel: a drag release must never pass for a reset gesture.
  let travel = 0,
    previousTravel = 0;
  return {
    width,
    minWidth,
    maxWidth,
    collapsed,
    start(event) {
      if (event.button !== 0) return;
      previousTravel = travel;
      travel = 0;
      drag = { id: event.pointerId, x: event.clientX, width: width.value };
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    },
    move(event) {
      if (!drag || event.pointerId !== drag.id) return;
      travel = Math.max(travel, Math.abs(event.clientX - drag.x));
      const requested = drag.width + event.clientX - drag.x;
      if (options.collapsible && requested < minWidth.value / 2) {
        collapse();
        return;
      }
      expand();
      set(requested);
    },
    finish() {
      if (!drag) return;
      drag = undefined;
      void layout.save();
    },
    keyboard(event) {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      if (
        options.collapsible &&
        (event.key === "Home" || (event.key === "ArrowLeft" && width.value <= minWidth.value))
      ) {
        collapse();
      } else {
        expand();
        set(
          event.key === "Home"
            ? minWidth.value
            : event.key === "End"
              ? maxWidth.value
              : width.value + (event.key === "ArrowLeft" ? -10 : 10),
        );
      }
      void layout.save();
    },
    reset() {
      if (travel > 4 || previousTravel > 4) return;
      expand();
      delete layout.layout.widths[panel];
      void layout.save();
    },
    collapse,
    expand,
  };
}
