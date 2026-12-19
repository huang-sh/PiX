import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { VueFlow } from "@vue-flow/core";
import "@vue-flow/core/dist/style.css";
import { ConfigProvider, DropdownMenuItem as RekaDropdownMenuItem } from "reka-ui";
import MarkdownRenderer from "../../src/renderer/components/MarkdownRenderer.vue";
import ExtensionDialogHost from "../../src/renderer/components/ExtensionDialogHost.vue";
import PromptNode, { type PromptNodeData } from "../../src/renderer/features/graph/PromptNode.vue";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";
import { i18n } from "../../src/renderer/i18n";
import type { DesktopEvent, GraphNode } from "../../src/shared/types";

const url = "https://example.invalid/a?q=a%26b#part";
const content = `[**link**](${url})`;
let wrappers: Array<ReturnType<typeof mount>> = [];
let attempts: Array<{ route: string; payload: unknown }> = [];
let receive: ((event: DesktopEvent) => void) | undefined;

beforeEach(() => {
  setActivePinia(createPinia());
  useWorkspaceStore().project = { name: "fixture", path: "/fixture/repo" };
  i18n.global.locale.value = "en";
  attempts = [];
  receive = undefined;
  vi.mocked(window.pix!.invoke)
    .mockReset()
    .mockImplementation(async (route: string, payload: unknown) => {
      attempts.push({ route, payload });
      if (route === "ui.pending") return [];
      if (route === "app.openExternal") return;
      throw new Error(`Unconfigured memory transport: ${route}`);
    });
  vi.mocked(window.pix!.copy!)
    .mockReset()
    .mockImplementation(async (text) => {
      attempts.push({ route: "clipboard.copy", payload: text });
    });
  vi.mocked(window.pix!.onEvent)
    .mockReset()
    .mockImplementation((listener) => {
      receive = listener;
      return () => {
        receive = undefined;
      };
    });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(async () => {
  for (const wrapper of wrappers) wrapper.unmount();
  wrappers = [];
  await flushPromises();
  vi.unstubAllGlobals();
});
function required(selector: string) {
  const element = document.querySelector(selector);
  if (!(element instanceof HTMLElement)) throw new Error(`Missing real element: ${selector}`);
  return element;
}
async function context(anchor: HTMLElement) {
  anchor.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 137, clientY: 91 }),
  );
  await flushPromises();
  return required('[role="menu"]');
}
async function keyboard(element: HTMLElement, key: string) {
  element.focus();
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  await flushPromises();
}
async function markdown(policy?: "body" | "local") {
  const wrapper = mount(MarkdownRenderer, {
    props: { content, customId: "host-contract", ...(policy ? { linkMenuPortal: policy } : {}) },
    attachTo: document.body,
    global: { plugins: [i18n] },
  });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}
const selected = () => attempts.filter((call) => call.route !== "ui.pending");

describe("Markdown link menu host contract with real renderer and parts", () => {
  it.each([undefined, "body", "local"] as const)(
    "keeps the actual Portal in its declared scope: %s",
    async (policy) => {
      const wrapper = await markdown(policy);
      expect(document.querySelector('[role="menu"]')).toBeNull();
      const menu = await context(wrapper.get("a").element);
      expect(menu.closest(".agent-markdown")).toBe(policy === "local" ? wrapper.element : null);
      expect(menu.closest("body")).toBe(document.body);
      expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
    },
  );
  it("body default overrides a parent provider teleport target", async () => {
    const elsewhere = document.createElement("div");
    document.body.append(elsewhere);
    const wrapper = mount(
      defineComponent({
        setup: () => () =>
          h(
            ConfigProvider,
            { teleportTo: elsewhere },
            { default: () => h(MarkdownRenderer, { content, customId: "outer-provider" }) },
          ),
      }),
      { attachTo: document.body, global: { plugins: [i18n] } },
    );
    wrappers.push(wrapper);
    await flushPromises();
    const menu = await context(required(".agent-markdown a"));
    expect(elsewhere.contains(menu)).toBe(false);
    expect(menu.closest(".agent-markdown")).toBeNull();
    elsewhere.remove();
  });
  it.each(["en", "zh-CN"] as const)("declares the localized menu name without a Trigger: %s", async (locale) => {
    i18n.global.locale.value = locale;
    const wrapper = await markdown("local");
    const menu = await context(wrapper.get("a").element);
    expect(menu.getAttribute("aria-label")).toBe(locale === "en" ? "Link actions" : "链接操作");
    expect(wrapper.find('[data-slot="dropdown-menu-trigger"]').exists()).toBe(false);
  });
  for (const policy of ["body", "local"] as const)
    for (const action of ["copy-address", "open-external"] as const)
      it.each(["Enter", " "])(`public select exactly once and anchor focus: ${policy}/${action}/%s`, async (key) => {
        const wrapper = await markdown(policy);
        const anchor = wrapper.get("a").element;
        await context(anchor);
        const component = wrapper
          .findAllComponents(RekaDropdownMenuItem)
          .find((item) => item.attributes("data-action") === `markdown-${action}`);
        if (!component) throw new Error("Missing real public DropdownMenuItem");
        await keyboard(required(`[data-action="markdown-${action}"]`), key);
        expect(component.emitted("select")).toHaveLength(1);
        expect(selected()).toEqual([
          {
            route: action === "copy-address" ? "clipboard.copy" : "app.openExternal",
            payload: action === "copy-address" ? url : { url },
          },
        ]);
        expect(document.activeElement).toBe(anchor);
      });
  it.each([0, 1])("real PromptNode site %s consumes Escape without unmounting its card", async (site) => {
    const node: GraphNode = {
      id: "turn:fixture",
      parentId: null,
      title: "Fixture",
      preview: "Fixture",
      timestamp: "2026-01-01",
      userEntryId: "user",
      rawEntryIds: ["user", "answer:1"],
      leafEntryId: "answer:1",
      hasError: false,
      depth: 0,
      toolCallCount: 0,
    };
    const data: PromptNodeData = {
      node,
      active: true,
      current: true,
      runnable: false,
      blockedReason: "fixture",
      content: () => ({ user: content, assistant: content }),
      onCompose: () => {},
    };
    const wrapper = mount(VueFlow, {
      props: {
        nodes: [{ id: node.id, type: "prompt", position: { x: 40, y: 40 }, data }],
        edges: [],
        style: { width: "800px", height: "400px" },
      },
      slots: {
        "node-prompt": ({ id, data, selected }: { id: string; data: PromptNodeData; selected: boolean }) =>
          h(PromptNode, { id, data, selected }),
      },
      attachTo: document.body,
      global: { plugins: [i18n] },
    });
    wrappers.push(wrapper);
    await flushPromises();
    required(".prompt-node").dispatchEvent(new MouseEvent("mouseenter", { buttons: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    const card = required(".node-hover-card");
    const anchors = card.querySelectorAll<HTMLAnchorElement>(".agent-markdown a");
    const anchor = anchors[site];
    if (!anchor) throw new Error("Missing real hover Markdown site");
    const menu = await context(anchor);
    expect(card.contains(menu)).toBe(true);
    await keyboard(required('[data-action="markdown-copy-address"]'), "Escape");
    expect(document.querySelector(".node-hover-card")).toBe(card);
    expect(document.activeElement).toBe(anchor);
    expect(selected()).toEqual([]);
  });
  it.each(["Escape", "outside-input"])(
    "real Dialog retains modal ownership and correct focus: %s",
    async (operation) => {
      const wrapper = mount(ExtensionDialogHost, { attachTo: document.body, global: { plugins: [i18n] } });
      wrappers.push(wrapper);
      await flushPromises();
      if (!receive) throw new Error("Missing real Dialog event subscription");
      receive({
        type: "ui.request",
        payload: { id: "host-dialog", title: "Fixture", kind: "input", source: "memory only", message: content },
      });
      await flushPromises();
      const parent = required("[data-extension-dialog]");
      const anchor = required("[data-extension-dialog] .agent-markdown a");
      const menu = await context(anchor);
      expect(parent.contains(menu)).toBe(true);
      if (operation === "Escape") {
        await keyboard(required('[data-action="markdown-copy-address"]'), "Escape");
        expect(document.activeElement).toBe(anchor);
      } else {
        const input = required("[data-extension-dialog] input");
        input.focus();
        await flushPromises();
        expect(document.activeElement).toBe(input);
      }
      expect(document.querySelector("[data-extension-dialog]")).toBe(parent);
      expect(document.body.style.pointerEvents).toBe("none");
      expect(selected()).toEqual([]);
    },
  );
});
