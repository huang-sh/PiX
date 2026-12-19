import { defineComponent, h, type Component } from "vue";
import { vi, onTestFinished } from "vitest";
import { ResizablePanelGroup, ResizablePanel } from "@/components/ui/resizable";

export function inSplitter(component: Component) {
  return defineComponent({
    inheritAttrs: false,
    setup(_, { attrs }) {
      return () =>
        h(ResizablePanelGroup, { direction: "horizontal" }, () => [
          h(component, attrs),
          h(ResizablePanel, { order: 2, minSize: 0 }),
        ]);
    },
  });
}

// Reka hit-tests the mouse against measured handles, including in jsdom.
export function measureSplitter(left: number) {
  const measure = HTMLElement.prototype.getBoundingClientRect;
  const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-panel-group")) return new DOMRect(0, 0, 1000, 700);
    if (
      this.hasAttribute("data-resize-handle") &&
      this.matches(".navigator-resize, .settings-resize, .pixie-resize, .session-resize")
    )
      return new DOMRect(left, 0, 1, 700);
    return measure.call(this);
  });
  onTestFinished(() => spy.mockRestore());
}

export function mouse(handle: Element, type: "mousedown" | "mousemove" | "mouseup", clientX: number) {
  handle.dispatchEvent(
    new MouseEvent(type, { bubbles: true, clientX, clientY: 20, buttons: type === "mouseup" ? 0 : 1 }),
  );
}
