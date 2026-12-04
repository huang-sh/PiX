import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Workbench from "../../src/renderer/features/workbench/Workbench.vue";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSessionStore } from "../../src/renderer/stores/session";
import type { SessionSnapshot } from "../../src/shared/types";

let wrapper: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(desktop, "invoke").mockResolvedValue({} as never);
  setActivePinia(createPinia());
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
});

it("closes only the inline Pixie canvas preview and keeps the expand action", async () => {
  const layout = useLayoutStore();
  const session = useSessionStore();
  session.current = {
    session: { path: "canvas.jsonl" },
    projection: { nodes: [] },
    graph: { runs: [] },
  } as unknown as SessionSnapshot;
  layout.setMode("pixie");
  layout.setPixiePreviewOpen(true);

  wrapper = mount(Workbench, {
    global: {
      plugins: [i18n],
      stubs: {
        SplitterGroup: { template: "<div><slot /></div>" },
        SplitterPanel: {
          template: "<div><slot /></div>",
          methods: { collapse() {}, expand() {}, resize() {} },
        },
        SplitterResizeHandle: true,
        GraphPanel: true,
        ToolPanel: true,
        BranchContextPanel: true,
        PixieChatPanel: true,
        PixieSessionPanel: true,
      },
    },
  });
  await flushPromises();

  const close = wrapper.get('[data-action="pixie-close-canvas-preview"]');
  const expand = wrapper.get('[data-action="pixie-expand-canvas"]');
  expect(close.attributes("aria-label")).toBe("Close canvas preview");
  expect(close.attributes("title")).toBe("Close canvas preview");
  expect(expand.attributes("aria-label")).toBe("Open in Canvas mode");

  await close.trigger("click");
  expect(layout.mode).toBe("pixie");
  expect(layout.pixiePreviewOpen).toBe(false);
  expect(wrapper.find("[data-pixie-preview]").exists()).toBe(false);

  layout.setPixiePreviewOpen(true);
  await flushPromises();
  await wrapper.get('[data-action="pixie-expand-canvas"]').trigger("click");
  expect(layout.mode).toBe("canvas");
  expect(layout.pixiePreviewOpen).toBe(false);
});
