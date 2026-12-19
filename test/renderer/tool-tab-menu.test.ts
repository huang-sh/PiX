import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { toRaw } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ToolPanel from "../../src/renderer/features/tools/ToolPanel.vue";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import { useLayoutStore, type ContentTab } from "../../src/renderer/stores/layout";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";

const calls: Array<{ route: string; payload: unknown }> = [];
const wrappers: VueWrapper[] = [];
const hosts: HTMLElement[] = [];
function required(selector: string): HTMLElement {
  const e = document.querySelector(selector);
  if (!(e instanceof HTMLElement)) throw new Error(`Missing ${selector}`);
  return e;
}
function fixture(tabs: ContentTab[] = ["output"]) {
  const layout = useLayoutStore();
  layout.contentTabs = [...tabs];
  layout.contentSection = tabs[0] ?? "home";
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const w = mount(ToolPanel, {
    attachTo: host,
    global: {
      plugins: [i18n],
      stubs: {
        TerminalView: true,
        FileTree: true,
        FileDiff: true,
        PdfView: true,
        MarkdownRenderer: true,
        webview: true,
      },
    },
  });
  wrappers.push(w);
  return w;
}
async function open() {
  required('[data-action="add-tool-tab"]').click();
  await flushPromises();
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
}
async function choose(tool: ContentTab) {
  required(`[data-tool-menu="${tool}"]`).click();
  await flushPromises();
}
beforeEach(() => {
  vi.restoreAllMocks();
  setActivePinia(createPinia());
  i18n.global.locale.value = "en";
  calls.length = 0;
  vi.spyOn(desktop, "invoke").mockImplementation(async (route: string, payload: unknown) => {
    calls.push({ route, payload: structuredClone(payload) });
    if (route === "layout.save") return undefined;
    throw new Error(`Unconfigured tool-tab fixture route: ${route}`);
  });
});
afterEach(async () => {
  for (const w of wrappers.splice(0)) w.unmount();
  for (const h of hosts.splice(0)) h.remove();
  await flushPromises();
  i18n.global.locale.value = "en";
});

it("has no add trigger with no tabs, but preserves the separate home tool actions", () => {
  const w = fixture([]);
  expect(w.find('[data-action="add-tool-tab"]').exists()).toBe(false);
  expect(w.findAll("[data-tool-section]").map((e) => e.attributes("data-tool-section"))).toEqual([
    "files",
    "terminal",
    "browser",
  ]);
  expect(calls).toEqual([]);
});

it.each(["en", "zh-CN"] as const)(
  "keeps the complete ordered action labels and trigger label in %s",
  async (locale) => {
    i18n.global.locale.value = locale;
    const w = fixture();
    const trigger = w.get('[data-action="add-tool-tab"]');
    expect(trigger.element).toBeInstanceOf(HTMLButtonElement);
    expect(trigger.attributes("aria-label")).toBe(i18n.global.t("tools.newToolTab"));
    expect(trigger.attributes("title")).toBeUndefined();
    expect(trigger.text()).toBe("");
    expect(trigger.attributes("disabled")).toBeUndefined();
    expect(trigger.attributes("aria-expanded")).toBe("false");
    await open();
    const items = Array.from(document.querySelectorAll("[data-tool-menu]"));
    expect(items.map((e) => e.getAttribute("data-tool-menu"))).toEqual(["files", "terminal", "browser"]);
    expect(items.map((e) => e.textContent?.trim())).toEqual([
      i18n.global.t("tools.files"),
      i18n.global.t("tools.terminal"),
      i18n.global.t("tools.browser"),
    ]);
    expect(items.every((e) => e.getAttribute("role") === "menuitem" && !e.hasAttribute("data-disabled"))).toBe(true);
    expect(trigger.attributes("aria-expanded")).toBe("true");
    expect(calls).toEqual([]);
  },
);

it.each(["files", "terminal", "browser"] as const)(
  "selects %s once through actual store and content panel persistence",
  async (tool) => {
    fixture();
    const layout = useLayoutStore();
    const workspace = useWorkspaceStore();
    workspace.utilityOutput = "keep output";
    workspace.events = ["keep event"];
    const before = structuredClone(toRaw(layout.layout));
    const owner = vi.spyOn(layout, "openTool");
    const panel = vi.spyOn(layout, "setCollapsed");
    await open();
    await choose(tool);
    expect(owner).toHaveBeenCalledTimes(1);
    expect(owner).toHaveBeenCalledWith(tool);
    expect(panel).toHaveBeenCalledTimes(1);
    expect(panel).toHaveBeenCalledWith("content", false);
    expect(layout.contentTabs).toEqual(["output", tool]);
    expect(layout.contentSection).toBe(tool);
    expect(layout.layout).toEqual({ ...before, collapsed: { ...before.collapsed, content: false } });
    expect(calls).toEqual([
      { route: "layout.save", payload: { layout: { ...before, collapsed: { ...before.collapsed, content: false } } } },
    ]);
    expect(workspace.utilityOutput).toBe("keep output");
    expect(workspace.events).toEqual(["keep event"]);
    expect(workspace.tabs).toEqual([]);
    expect(document.querySelector("webview")).toBeNull();
    expect(document.querySelector('[role="menu"]')).toBeNull();
  },
);

it.each(["files", "terminal", "browser"] as const)(
  "reselects existing %s without reordering or duplicating and still invokes once",
  async (tool) => {
    fixture(["events", tool, "output"]);
    const layout = useLayoutStore();
    const owner = vi.spyOn(layout, "openTool");
    await open();
    await choose(tool);
    expect(owner).toHaveBeenCalledTimes(1);
    expect(owner).toHaveBeenCalledWith(tool);
    expect(layout.contentTabs).toEqual(["events", tool, "output"]);
    expect(layout.contentSection).toBe(tool);
    expect(calls).toHaveLength(1);
  },
);

it("reopens and closes without a store or transport action", async () => {
  const w = fixture();
  const owner = vi.spyOn(useLayoutStore(), "openTool");
  await open();
  await w.get('[data-action="add-tool-tab"]').trigger("click");
  await flushPromises();
  expect(document.querySelector('[role="menu"]')).toBeNull();
  await open();
  required('[role="menu"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await flushPromises();
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(owner).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});

it("moves focus and selection together when navigating tool tabs by keyboard", async () => {
  fixture(["output", "events"]);
  await flushPromises();
  const output = required('[data-tool-tab="output"] [role=tab]');
  const events = required('[data-tool-tab="events"] [role=tab]');
  output.focus();
  output.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await vi.waitFor(() => expect(document.activeElement).toBe(events));
  expect(useLayoutStore().contentSection).toBe("events");
  expect(events.getAttribute("aria-selected")).toBe("true");
  expect(output.getAttribute("aria-selected")).toBe("false");
  expect(required("[role=tabpanel]").id).toBe(events.getAttribute("aria-controls"));
});

it("keeps tab selection and close order, collapses only content on the last close", async () => {
  const w = fixture(["files", "terminal", "browser"]);
  const layout = useLayoutStore();
  const before = structuredClone(toRaw(layout.layout));
  await w.get('[data-tool-tab="terminal"] .tool-tab-main').trigger("click");
  expect(layout.contentSection).toBe("terminal");
  expect(calls).toEqual([]);
  await w.get('[data-tool-tab="terminal"] .tool-tab-close').trigger("click");
  expect(layout.contentTabs).toEqual(["files", "browser"]);
  expect(layout.contentSection).toBe("browser");
  await w.get('[data-tool-tab="files"] .tool-tab-close').trigger("click");
  expect(layout.contentSection).toBe("browser");
  await w.get('[data-tool-tab="browser"] .tool-tab-close').trigger("click");
  expect(layout.contentTabs).toEqual([]);
  expect(layout.contentSection).toBe("home");
  expect(w.find('[data-action="add-tool-tab"]').exists()).toBe(false);
  expect(calls).toEqual([
    { route: "layout.save", payload: { layout: { ...before, collapsed: { ...before.collapsed, content: true } } } },
  ]);
});

it.each(["tabs", "owner"] as const)("releases modal body lock when %s is removed while open", async (removed) => {
  const w = fixture();
  const oldPointer = document.body.style.pointerEvents;
  await open();
  expect(document.body.style.pointerEvents).toBe("none");
  if (removed === "tabs") useLayoutStore().contentTabs = [];
  else w.unmount();
  await flushPromises();
  await vi.waitFor(() => expect(document.body.style.pointerEvents).toBe(oldPointer));
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(calls).toEqual([]);
});

it("keeps project absence and collapsed content from inventing a disabled menu policy", async () => {
  fixture();
  expect(useWorkspaceStore().project).toBeUndefined();
  expect(useLayoutStore().layout.collapsed.content).toBe(true);
  await open();
  expect(document.querySelectorAll('[role="menuitem"][data-disabled]')).toHaveLength(0);
  expect(document.querySelectorAll("[data-tool-menu]")).toHaveLength(3);
});
