import { computed, ref, type ComputedRef } from "vue";
import { useLayoutStore } from "../stores/layout";

export interface PanelResize {
  width: ComputedRef<number>;
  expandedWidth: ComputedRef<number>;
  minWidth: ComputedRef<number>;
  maxWidth: ComputedRef<number>;
  collapsed: ComputedRef<boolean>;
  dragging: ComputedRef<boolean>;
  collapsible: boolean;
  setDragging(active: boolean): void;
  resized(size: number): void;
  keyboard(event: KeyboardEvent): void;
  reset(): void;
}

export function useSidebarResize(panel: "navigator" | "settings") {
  return usePanelResize(panel, () => ({
    minWidth: 210,
    maxWidth: 420,
    defaultWidth: panel === "settings" ? 260 : 248,
  }));
}

/** Sidebars persist pixels independently of the percentage-based workbench splitters. */
export function usePanelResize(
  panel: "pixie" | "pixieSession" | "navigator" | "settings",
  limits: () => { minWidth: number; maxWidth: number; defaultWidth: number },
): PanelResize {
  const layout = useLayoutStore();
  const minWidth = computed(() => limits().minWidth);
  const maxWidth = computed(() => Math.max(minWidth.value, limits().maxWidth));
  const clamp = (width: number) => Math.round(Math.min(maxWidth.value, Math.max(minWidth.value, width)));
  const storedWidth = computed(() => clamp(layout.layout.widths[panel] ?? limits().defaultWidth));
  const collapsible = panel === "pixieSession";
  const collapsed = computed(() => collapsible && layout.pixieSessionCollapsed);
  const width = computed(() => (collapsed.value ? 0 : storedWidth.value));
  const set = (value: number) => {
    layout.layout.widths[panel] = clamp(value);
  };
  const setCollapsed = (value: boolean) => {
    if (collapsible) layout.pixieSessionCollapsed = value;
  };
  const dragging = ref(false);
  // Electron can turn two quick drag releases into a double click.
  let origin = 0,
    moved = false,
    previousMoved = false;
  return {
    width,
    expandedWidth: storedWidth,
    minWidth,
    maxWidth,
    collapsed,
    collapsible,
    dragging: computed(() => dragging.value),
    setDragging(active) {
      if (dragging.value === active) return;
      dragging.value = active;
      if (active) {
        previousMoved = moved;
        moved = false;
        origin = width.value;
      } else if (width.value !== origin) void layout.save();
    },
    resized(size) {
      if (!dragging.value) return;
      moved ||= Math.abs(size - origin) > 4;
      // Keep Reka's full drag range available so the collapsed edge can
      // reopen before the pointer reaches the expanded minimum.
      if (collapsible && size < minWidth.value / 2) setCollapsed(true);
      else {
        setCollapsed(false);
        set(size);
      }
    },
    keyboard(event) {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (collapsible && (event.key === "Home" || (event.key === "ArrowLeft" && width.value <= minWidth.value))) {
        setCollapsed(true);
      } else {
        setCollapsed(false);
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
      if (panel === "settings" || panel === "navigator" || moved || previousMoved) return;
      setCollapsed(false);
      delete layout.layout.widths[panel];
      void layout.save();
    },
  };
}
