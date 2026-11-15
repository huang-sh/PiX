import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectSession } from "../../src/shared/session";
import type { RawSessionEntry, SessionSnapshot, SettingsBundle } from "../../src/shared/types";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import PixieChatPanel from "../../src/renderer/features/pixie/PixieChatPanel.vue";
import ActivityBar from "../../src/renderer/features/workbench/ActivityBar.vue";
import PromptComposer from "../../src/renderer/components/PromptComposer.vue";
import { revealWorkbenchKey } from "../../src/renderer/lib/workbench-navigation";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { usePixieStore } from "../../src/renderer/stores/pixie";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";

enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.stubGlobal("innerWidth", 1280);
  setActivePinia(createPinia());
  i18n.global.locale.value = "en";
  vi.mocked(desktop.invoke).mockReset().mockImplementation(async (route, input) => {
    if (route === "workspace.read") return { path: (input as { path: string }).path,
      name: "README.md", content: "# Readme", language: "markdown", readonly: false, truncated: false } as never;
    return {} as never;
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function snapshot(text = "[Readme](README.md)", streaming = false): SessionSnapshot {
  const entries: RawSessionEntry[] = text ? [
    { type: "message", id: "u1", parentId: null, timestamp: "2026-11-12T10:00:00Z", message: { role: "user", content: "Explain the project" } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-12T10:00:01Z", message: { role: "assistant", content: text } },
  ] : [];
  return { session: { id: "pixie", path: "pixie.jsonl", cwd: ".", created: "", modified: "", messageCount: entries.length, firstMessage: "" },
    entries, projection: projectSession(entries, entries.at(-1)?.id ?? null),
    runtime: { isStreaming: streaming } as SessionSnapshot["runtime"] };
}

async function panel(text?: string, realComposer = false) {
  const layout = useLayoutStore();
  layout.settings = { app: { openLinksInApp: true } } as SettingsBundle;
  useWorkspaceStore().project = { name: "demo", path: "/demo" };
  usePixieStore().snapshot = snapshot(text);
  usePixieStore().visible = true;
  const wrapper = mount(PixieChatPanel, { attachTo: document.body, global: {
    plugins: [i18n], stubs: { PromptComposer: !realComposer },
  } });
  await flushPromises();
  return { wrapper, layout };
}

function touchEvent(type: "touchstart" | "touchmove", clientY: number) {
  const event = new Event(type, { bubbles: true });
  const touches = [{ clientY }];
  Object.defineProperties(event, {
    touches: { value: touches }, changedTouches: { value: touches },
  });
  return event;
}

async function scrollingHarness() {
  let resized = () => {};
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resized = callback; }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => { frame = undefined; });
  const { wrapper } = await panel();
  const root = wrapper.get(".pixie-messages").element as HTMLElement;
  let height = 500, top = 0;
  Object.defineProperties(root, {
    scrollHeight: { get: () => height }, clientHeight: { get: () => 100 },
    scrollTop: { get: () => top, set: value => { top = Math.max(0, Math.min(height - 100, value)); } },
  });
  return {
    root,
    top: () => top,
    setTop: (value: number) => { root.scrollTop = value; },
    grow: (value: number) => { height = value; resized(); },
    render: () => { const callback = frame; frame = undefined; callback?.(0); },
  };
}

it("resizes with pointer and keyboard, saves the preference, and temporarily clamps to the window", async () => {
  const { wrapper, layout } = await panel();
  const handle = wrapper.get("[data-pixie-resize]");
  (handle.element as HTMLElement).setPointerCapture = vi.fn();
  for (const [type, clientX] of [["pointerdown", 380], ["pointermove", 500], ["pointerup", 500]] as const) {
    const event = new MouseEvent(type, { button: 0, clientX, bubbles: true });
    Object.defineProperty(event, "pointerId", { value: 1 });
    handle.element.dispatchEvent(event);
  }
  await flushPromises();
  expect(layout.layout.widths.pixie).toBe(500);
  expect(desktop.invoke).toHaveBeenCalledWith("layout.save", expect.objectContaining({ layout: expect.objectContaining({ widths: expect.objectContaining({ pixie: 500 }) }) }));
  await handle.trigger("keydown", { key: "ArrowRight" });
  expect(layout.layout.widths.pixie).toBe(510);
  vi.stubGlobal("innerWidth", 700);
  window.dispatchEvent(new Event("resize"));
  await flushPromises();
  expect(handle.attributes("aria-valuenow")).toBe("372");
  expect(layout.layout.widths.pixie).toBe(510);
  vi.stubGlobal("innerWidth", 1280);
  window.dispatchEvent(new Event("resize"));
  await flushPromises();
  expect(handle.attributes("aria-valuenow")).toBe("510");
  // Drag releases may generate dblclick; they must not reset the width.
  await handle.trigger("dblclick");
  expect(layout.layout.widths.pixie).toBe(510);
  for (let click = 0; click < 2; click++) {
    handle.element.dispatchEvent(new MouseEvent("pointerdown", { button: 0 }));
    handle.element.dispatchEvent(new MouseEvent("pointerup", { button: 0 }));
  }
  await handle.trigger("dblclick");
  expect(layout.layout.widths.pixie).toBe(380);
});

it("updates the resize limit when the activity bar hides without losing the preferred width", async () => {
  vi.stubGlobal("innerWidth", 900);
  const { wrapper, layout } = await panel();
  layout.layout.widths.pixie = 700;
  await flushPromises();
  const handle = wrapper.get("[data-pixie-resize]");
  expect(handle.attributes("aria-valuemax")).toBe("572");
  expect(handle.attributes("aria-valuenow")).toBe("572");
  await layout.setActivityBarPinned(false);
  await flushPromises();
  expect(handle.attributes("aria-valuemax")).toBe("620");
  expect(handle.attributes("aria-valuenow")).toBe("620");
  expect(layout.layout.widths.pixie).toBe(700);
  await layout.setActivityBarPinned(true);
  await flushPromises();
  expect(handle.attributes("aria-valuemax")).toBe("572");
  expect(handle.attributes("aria-valuenow")).toBe("572");
  expect(layout.layout.widths.pixie).toBe(700);
});

it("temporarily makes room for Tools without discarding the preferred Pixie width", async () => {
  const { wrapper, layout } = await panel();
  layout.layout.widths.pixie = 800;
  await flushPromises();
  expect(wrapper.get("[data-pixie-resize]").attributes("aria-valuenow")).toBe("800");
  await layout.openTool("files");
  await flushPromises();
  expect(wrapper.get("[data-pixie-resize]").attributes("aria-valuenow")).toBe("631");
  expect(layout.layout.widths.pixie).toBe(800);
  await layout.setCollapsed("content", true);
  expect(wrapper.get("[data-pixie-resize]").attributes("aria-valuenow")).toBe("800");
});

it("keeps one manually anchored scroll root throughout an empty streaming activity gap", async () => {
  const pixie = usePixieStore();
  pixie.snapshot = snapshot("", true);
  pixie.visible = true;
  const wrapper = mount(PixieChatPanel, { attachTo: document.body, global: {
    plugins: [i18n], stubs: { PromptComposer: true },
  } });
  await flushPromises();

  const root = wrapper.get(".pixie-messages").element;
  expect(getComputedStyle(root).overflowAnchor).toBe("none");
  expect(wrapper.get(".waiting").exists()).toBe(true);

  pixie.activity = { startedAt: "2026-11-12T10:00:00Z", active: true, pass: 1, items: [] };
  await flushPromises();
  expect(wrapper.get(".pixie-messages").element).toBe(root);

  pixie.activity = undefined;
  await flushPromises();
  expect(wrapper.get(".pixie-messages").element).toBe(root);
  expect(wrapper.get(".waiting").exists()).toBe(true);
});

it("follows delayed growth, preserves older output, and ignores its own scroll events", async () => {
  let resized = () => {};
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resized = callback; }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => { frame = undefined; });
  const { wrapper } = await panel();
  const root = wrapper.get(".pixie-messages").element;
  let height = 320, top = 0;
  Object.defineProperties(root, {
    scrollHeight: { get: () => height }, clientHeight: { get: () => 100 },
    scrollTop: { get: () => top, set: value => { top = Math.max(0, Math.min(height - 100, value)); } },
  });
  const render = () => { const callback = frame; frame = undefined; callback?.(0); };
  render();
  expect(top).toBe(220);
  root.scrollTop = 50;
  root.dispatchEvent(new Event("scroll"));
  height = 500;
  resized();
  render();
  expect(top).toBe(50);
  root.scrollTop = 400;
  root.dispatchEvent(new Event("scroll"));
  height = 700;
  resized();
  render();
  expect(top).toBe(600);

  // The browser dispatches this asynchronously after our programmatic write.
  // It must not release following, even if more content arrives immediately.
  root.dispatchEvent(new Event("scroll"));
  height = 800;
  resized();
  render();
  expect(top).toBe(700);
});

it.each([
  ["wheel", () => new WheelEvent("wheel", { deltaY: -100, bubbles: true })],
  ["scrollbar pointer", () => new Event("pointerdown", { bubbles: true })],
  ["keyboard", () => new KeyboardEvent("keydown", { key: "PageUp", bubbles: true })],
] as const)("lets %s input cancel a queued follow before scrolling up", async (_name, input) => {
  let resized = () => {};
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resized = callback; }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => { frame = undefined; });
  const { wrapper } = await panel();
  const root = wrapper.get(".pixie-messages").element;
  let height = 500, top = 0;
  Object.defineProperties(root, {
    scrollHeight: { get: () => height }, clientHeight: { get: () => 100 },
    scrollTop: { get: () => top, set: value => { top = Math.max(0, Math.min(height - 100, value)); } },
  });
  const render = () => { const callback = frame; frame = undefined; callback?.(0); };
  render();
  expect(top).toBe(400);

  height = 700;
  resized(); // Queue a follow to 600 before the user's input arrives.
  root.dispatchEvent(input());
  root.scrollTop = 250;
  root.dispatchEvent(new Event("scroll"));
  render();
  expect(top).toBe(250);

  height = 900;
  resized();
  render();
  expect(top).toBe(250);
});

it("keeps following when a bottom touch continues toward newer output", async () => {
  const { root, top, grow, render } = await scrollingHarness();
  render();
  expect(top()).toBe(400);

  grow(700); // A follow to the new 600px bottom is pending.
  root.dispatchEvent(touchEvent("touchstart", 200));
  root.dispatchEvent(touchEvent("touchmove", 100)); // Finger up: scroll toward newer output.
  render();
  expect(top()).toBe(600);

  grow(900);
  render();
  expect(top()).toBe(800);

  const link = document.createElement("a");
  root.append(link);
  grow(1000);
  link.dispatchEvent(touchEvent("touchstart", 100));
  link.dispatchEvent(touchEvent("touchmove", 105)); // A slight link movement is still a tap.
  render();
  expect(top()).toBe(900);
});

it("lets a touch toward older output preempt a pending follow", async () => {
  const { root, top, setTop, grow, render } = await scrollingHarness();
  render();
  expect(top()).toBe(400);

  grow(700);
  root.dispatchEvent(touchEvent("touchstart", 100));
  root.dispatchEvent(touchEvent("touchmove", 180)); // Finger down: scroll toward older output.
  setTop(250);
  root.dispatchEvent(new Event("scroll"));
  render();
  expect(top()).toBe(250);

  grow(900);
  render();
  expect(top()).toBe(250);
});

it("keeps outer following when a scrollable descendant consumes the touch", async () => {
  const { root, top, grow, render } = await scrollingHarness();
  render();
  const child = document.createElement("div");
  child.style.overflowY = "auto";
  Object.defineProperties(child, {
    scrollHeight: { value: 300 }, clientHeight: { value: 100 }, scrollTop: { value: 80, writable: true },
  });
  root.append(child);

  grow(700);
  child.dispatchEvent(touchEvent("touchstart", 100));
  child.dispatchEvent(touchEvent("touchmove", 180));
  child.scrollTop = 20; // The inner scroller, not the transcript, consumed it.
  render();
  expect(top()).toBe(600);

  grow(900);
  render();
  expect(top()).toBe(800);
});

it("opens historical Markdown file links in Tools and offers this conversation's prompt recall", async () => {
  const { wrapper, layout } = await panel();
  expect(wrapper.findComponent(PromptComposer).props("history")).toEqual(["Explain the project"]);
  await wrapper.get(".final-response a").trigger("click");
  await flushPromises();
  expect(desktop.invoke).toHaveBeenCalledWith("workspace.read", { path: "README.md" });
  expect(layout.contentSection).toBe("files");
  expect(layout.layout.collapsed.content).toBe(false);
});

it("hides Pixie in Settings without losing its width, draft, or prior visibility", async () => {
  const { wrapper, layout } = await panel();
  const pixie = usePixieStore();
  pixie.draft.text = "unfinished prompt";
  layout.layout.widths.pixie = 500;
  layout.screen = "settings";
  await flushPromises();
  expect(wrapper.get("[data-pixie-card]").isVisible()).toBe(false);
  expect(pixie.visible).toBe(true);
  expect(pixie.draft.text).toBe("unfinished prompt");
  layout.screen = "workbench";
  await flushPromises();
  expect(wrapper.get("[data-pixie-card]").isVisible()).toBe(true);
  expect(wrapper.get("[data-pixie-resize]").attributes("aria-valuenow")).toBe("500");
  pixie.hide();
  layout.screen = "settings";
  await flushPromises();
  layout.screen = "workbench";
  await flushPromises();
  expect(wrapper.get("[data-pixie-card]").isVisible()).toBe(false);
});

it("honors Settings cancellation before opening Pixie from the activity bar", async () => {
  const layout = useLayoutStore();
  layout.hydrated = true;
  layout.screen = "settings";
  const pixie = usePixieStore();
  pixie.visible = true;
  const show = vi.spyOn(pixie, "show").mockImplementation(() => {});
  const reveal = vi.fn(async () => false);
  const wrapper = mount(ActivityBar, { global: {
    plugins: [i18n], provide: { [revealWorkbenchKey as symbol]: reveal },
  } });
  const button = wrapper.get('[data-action="activity-pixie"]');
  expect(button.attributes("aria-expanded")).toBe("false");
  await button.trigger("click");
  await flushPromises();
  expect(reveal).toHaveBeenCalledOnce();
  expect(show).not.toHaveBeenCalled();
  expect(pixie.visible).toBe(true);
  reveal.mockImplementation(async () => { layout.screen = "workbench"; return true; });
  await button.trigger("click");
  await flushPromises();
  expect(show).toHaveBeenCalledOnce();
  expect(button.attributes("aria-expanded")).toBe("true");
});

it.each([false, true])("returns focus after the previous panel restores, respecting newer focus (%s)", async redirect => {
  const { wrapper, layout } = await panel(undefined, true);
  const pixie = usePixieStore();
  vi.spyOn(pixie, "ensure").mockResolvedValue(undefined);
  const previousPanel = document.createElement("section");
  const previous = document.createElement("input");
  const other = document.createElement("button");
  previousPanel.append(previous);
  document.body.append(previousPanel, other);
  try {
    pixie.hide();
    await flushPromises();
    previous.focus();
    pixie.show();
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get("textarea").element);
    previousPanel.setAttribute("inert", "");
    layout.layout.collapsed.chat = true;
    layout.spaceCollapsed = ["chat"];
    pixie.hide();
    await flushPromises();
    expect(document.activeElement).not.toBe(previous);
    if (redirect) other.focus();
    previousPanel.removeAttribute("inert");
    await layout.restoreSpacePanels();
    await flushPromises();
    expect(document.activeElement).toBe(redirect ? other : previous);
  } finally { previousPanel.remove(); other.remove(); }
});

it("shares streaming links, expandable long output, tool duration and image preview with Chat", async () => {
  const { wrapper, layout } = await panel();
  usePixieStore().activity = { startedAt: "2026-11-12T10:00:00Z", active: true, pass: 1, items: [
    { id: "assistant", kind: "assistant", status: "running", pass: 1, text: "[Website](https://example.com)" },
    { id: "tool", kind: "tool", status: "running", pass: 1, title: "read", text: "HEAD" + "x".repeat(33000),
      durationMs: 1200, images: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }] },
  ] };
  await flushPromises();
  await wrapper.get(".live a").trigger("click");
  await flushPromises();
  expect(layout.contentSection).toBe("browser");
  expect(useWorkspaceStore().tabs.some(tab => tab.kind === "browser")).toBe(true);
  expect(wrapper.get(".live .tool-duration").text()).toContain("1.2");
  expect(wrapper.get(".live pre").text()).not.toContain("HEAD");
  await wrapper.get(".live .load-earlier-turns").trigger("click");
  expect(wrapper.get(".live pre").text()).toContain("HEAD");
  await wrapper.get(".live .message-images button").trigger("click");
  await flushPromises();
  expect(layout.imagePreview?.src).toMatch(/^data:image\/png;/);
});
