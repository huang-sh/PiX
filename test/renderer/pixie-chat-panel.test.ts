import { inSplitter, measureSplitter, mouse } from "./splitter";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, getActivePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dom, ResizeObserverStub } from "./dom";
import { projectSession } from "../../src/shared/session";
import type { RawSessionEntry, SessionSnapshot, SettingsBundle } from "../../src/shared/types";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import PixieChatPanel from "../../src/renderer/features/pixie/PixieChatPanel.vue";
import PromptComposer from "../../src/renderer/components/PromptComposer.vue";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import { usePixieStore } from "../../src/renderer/stores/pixie";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";

enableAutoUnmount(afterEach);
beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = "en";
  vi.mocked(desktop.invoke)
    .mockReset()
    .mockImplementation(async (route, input) => {
      if (route === "workspace.read")
        return {
          path: (input as { path: string }).path,
          name: "README.md",
          content: "# Readme",
          language: "markdown",
          readonly: false,
          truncated: false,
        } as never;
      return {} as never;
    });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function snapshot(text = "[Readme](README.md)", streaming = false): SessionSnapshot {
  const entries: RawSessionEntry[] = text
    ? [
        {
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-11-12T10:00:00Z",
          message: { role: "user", content: "Explain the project" },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-11-12T10:00:01Z",
          message: { role: "assistant", content: text },
        },
      ]
    : [];
  return {
    session: {
      id: "pixie",
      path: "pixie.jsonl",
      cwd: ".",
      created: "",
      modified: "",
      messageCount: entries.length,
      firstMessage: "",
    },
    entries,
    projection: projectSession(entries, entries.at(-1)?.id ?? null),
    runtime: { isStreaming: streaming } as SessionSnapshot["runtime"],
  };
}

async function panel(text?: string, realComposer = false) {
  const layout = useLayoutStore();
  useSettingsStore().settings = { app: { openLinksInApp: true } } as SettingsBundle;
  useWorkspaceStore().project = { name: "demo", path: "/demo" };
  usePixieStore().snapshot = snapshot(text);
  layout.mode = "pixie";
  measureSplitter(380);
  const wrapper = mount(inSplitter(PixieChatPanel), {
    attachTo: document.body,
    global: {
      plugins: [getActivePinia()!, i18n],
      stubs: { PromptComposer: !realComposer },
    },
  });
  await flushPromises();
  return { wrapper, layout };
}

it("keeps model clamps local and persists only explicit Pixie level picks", async () => {
  const pixie = usePixieStore();
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  const save = vi.spyOn(pixie, "savePreference").mockImplementation(() => {});
  const { wrapper } = await panel("", true);
  pixie.models = [{ provider: "openai", id: "limited", thinkingLevels: ["off", "low"] }];
  pixie.thinking = "high";
  await flushPromises();
  await wrapper.get('[data-composer-menu-trigger="model"]').trigger("click");
  await flushPromises();
  await dom('[data-model-id="limited"]').trigger("click");
  expect(pixie.thinking).toBe("low");
  expect(save.mock.calls).toEqual([[{ lastModel: { provider: "openai", id: "limited" } }]]);
  await dom('[role="slider"]').trigger("keydown", { key: "Home" });
  expect(pixie.thinking).toBe("off");
  expect(save).toHaveBeenLastCalledWith({ lastThinkingLevel: "off" });
});

function touchEvent(type: "touchstart" | "touchmove", clientY: number) {
  const event = new Event(type, { bubbles: true });
  const touches = [{ clientY }];
  Object.defineProperties(event, {
    touches: { value: touches },
    changedTouches: { value: touches },
  });
  return event;
}

async function scrollingHarness(initialHeight = 500, realComposer = false) {
  const observers = new Set<ResizeObserverCallback>();
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe() {
        observers.add(this.callback);
      }
      disconnect() {
        observers.delete(this.callback);
      }
    },
  );
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(++id, fn);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => {
    frames.delete(key);
  });
  const { wrapper } = await panel(undefined, realComposer);
  const root = wrapper.get(".pixie-messages").element as HTMLElement;
  let height = initialHeight,
    top = 0;
  Object.defineProperties(root, {
    scrollHeight: { get: () => height },
    clientHeight: { get: () => 100 },
    scrollTop: {
      get: () => top,
      set: (value) => {
        top = Math.max(0, Math.min(height - 100, value));
      },
    },
  });
  return {
    root,
    top: () => top,
    setTop: (value: number) => {
      root.scrollTop = value;
    },
    grow: (value: number) => {
      height = value;
      for (const callback of observers) callback([], {} as ResizeObserver);
    },
    render: () => {
      for (const [key, callback] of [...frames]) {
        if (frames.delete(key)) callback(0);
      }
    },
  };
}

function conversation(count: number, toolTurn?: number) {
  const data = snapshot("");
  const add = (id: string, role: string) => {
    data.entries.push({
      type: "message",
      id,
      parentId: data.entries.at(-1)?.id ?? null,
      timestamp: "2026-11-12T10:00:00Z",
      message: { role, content: id, ...(role === "toolResult" ? { toolName: "read" } : {}) },
    });
  };
  for (let i = 1; i <= count; i++) {
    add(`u${i}`, "user");
    if (i === toolTurn) {
      add(`step${i}`, "assistant");
      add(`result${i}`, "toolResult");
    }
    add(`a${i}`, "assistant");
  }
  data.projection = projectSession(data.entries, data.entries.at(-1)!.id);
  return data;
}

it("pages Pixie on upward scroll, preserving the reader through bursts and the last partial page", async () => {
  const { root, grow, render } = await scrollingHarness();
  const pixie = usePixieStore();
  const data = conversation(83);
  const ids = data.projection.nodes.map((node) => node.id);
  const shown = () => Array.from(root.querySelectorAll(".chat-turn"), (row) => row.getAttribute("data-message-id"));
  pixie.applySnapshot(data);
  await flushPromises();
  render();
  expect(shown()).toEqual(ids.slice(-40));
  for (const [count, height] of [
    [80, 900],
    [83, 930],
  ] as const) {
    const oldHeight = root.scrollHeight;
    root.scrollTop = 40;
    root.dispatchEvent(new Event("scroll"));
    root.scrollTop = 10;
    root.dispatchEvent(new Event("scroll"));
    grow(height);
    await flushPromises();
    render();
    expect(shown()).toEqual(ids.slice(-count));
    expect(root.scrollTop).toBe(10 + height - oldHeight);
  }
  expect(root.querySelector(".load-earlier-turns")).toBeNull();
  pixie.applySnapshot(conversation(84));
  await flushPromises();
  render();
  expect(shown()[0]).toBe(ids[0]);
  expect(root.scrollTop).toBe(40);
});

it("pages Pixie once when single-pixel scrolls reach the history threshold", async () => {
  const { root, grow, render } = await scrollingHarness();
  usePixieStore().applySnapshot(conversation(81));
  await flushPromises();
  render();
  const count = () => root.querySelectorAll(".chat-turn").length;
  const scrollTo = (top: number) => {
    root.scrollTop = top;
    root.dispatchEvent(new Event("scroll"));
  };
  scrollTo(100);
  for (let top = 99; top >= 96; top--) {
    expect(count()).toBe(40);
    root.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    scrollTo(top);
    if (top === 96) grow(900);
    await flushPromises();
  }
  expect(count()).toBe(80);
  expect(root.scrollTop).toBe(496);
  scrollTo(root.scrollTop); // Delayed event from restoring the anchor.
  render();
  await flushPromises();
  expect(count()).toBe(80);
  expect(root.scrollTop).toBe(496);
});

it.each(["tool disclosure", "appended snapshot"])(
  "pages on the first upward wheel after height changes without scrolling (%s)",
  async (change) => {
    const { root, grow, render } = await scrollingHarness();
    const pixie = usePixieStore();
    pixie.applySnapshot(conversation(81, 43));
    await flushPromises();
    render();
    root.scrollTop = 100;
    root.dispatchEvent(new Event("scroll"));
    if (change === "tool disclosure") root.querySelector<HTMLButtonElement>(".agent-process button")!.click();
    else pixie.applySnapshot(conversation(82, 43));
    await flushPromises();
    grow(600);
    render();
    const before = change === "tool disclosure" ? 40 : 41;
    expect(root.querySelectorAll(".chat-turn")).toHaveLength(before);
    expect(root.scrollTop).toBe(100);

    root.dispatchEvent(new WheelEvent("wheel", { deltaY: -680 }));
    root.scrollTop = 0;
    root.dispatchEvent(new Event("scroll"));
    grow(1000);
    await flushPromises();
    render();
    expect(root.querySelectorAll(".chat-turn")).toHaveLength(before + 40);
    expect(root.scrollTop).toBe(400);
  },
);

it("distinguishes a clamp to zero from a wheel at the boundary that produces no scroll", async () => {
  const { root, grow, render } = await scrollingHarness();
  usePixieStore().applySnapshot(conversation(81));
  await flushPromises();
  render();
  root.scrollTop = 100;
  root.dispatchEvent(new Event("scroll"));
  grow(600);
  root.scrollTop = 0;
  root.dispatchEvent(new Event("scroll"));
  await flushPromises();
  render();
  expect(root.querySelectorAll(".chat-turn")).toHaveLength(40);
  const child = document.createElement("div");
  child.style.overflowY = "auto";
  Object.defineProperties(child, {
    scrollHeight: { value: 200 },
    clientHeight: { value: 50 },
    scrollTop: { value: 30 },
  });
  root.append(child);
  child.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -10 }));
  await flushPromises();
  expect(root.querySelectorAll(".chat-turn")).toHaveLength(40);

  root.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
  root.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
  grow(1000);
  await flushPromises();
  render();
  expect(root.querySelectorAll(".chat-turn")).toHaveLength(80);
  expect(root.scrollTop).toBe(400);
});

it("does not page Pixie for a layout shift near the top while reading history", async () => {
  const { root, grow, render } = await scrollingHarness();
  usePixieStore().applySnapshot(conversation(41));
  await flushPromises();
  render();
  root.scrollTop = 100;
  root.dispatchEvent(new Event("scroll"));
  grow(510);
  root.scrollTop = 95;
  root.dispatchEvent(new Event("scroll"));
  await flushPromises();
  render();
  expect(root.querySelectorAll(".chat-turn")).toHaveLength(40);
  expect(root.scrollTop).toBe(95);
});

it("pages complete Pixie turns including tools, localizes the manual fallback and resets on switch", async () => {
  i18n.global.locale.value = "zh-CN";
  const { root, render } = await scrollingHarness(500, true);
  const pixie = usePixieStore();
  pixie.applySnapshot(conversation(41, 2));
  await flushPromises();
  render();
  const button = () => root.querySelector<HTMLButtonElement>(".load-earlier-turns");
  expect(button()?.textContent?.trim()).toBe("加载更早的消息");
  expect(root.querySelector(".chat-turn .user p")?.textContent).toBe("u2");
  expect(root.querySelector(".chat-turn .agent-process")).not.toBeNull();
  button()!.click();
  await flushPromises();
  expect(root.querySelectorAll(".chat-turn")).toHaveLength(41);
  expect(button()).toBeNull();
  const other = conversation(42);
  other.session = { ...other.session, id: "other", path: "other.jsonl" };
  pixie.applySnapshot(other);
  await flushPromises();
  render();
  expect(root.querySelectorAll(".chat-turn")).toHaveLength(40);
  expect(root.scrollTop).toBe(400);
  pixie.applySnapshot(conversation(40));
  await flushPromises();
  expect(button()).toBeNull();
});

it("lets the user edit but not submit while switching and leaves focus on the selected row", async () => {
  const { wrapper } = await panel("existing", true);
  const pixie = usePixieStore();
  const opening = Promise.withResolvers<SessionSnapshot>();
  vi.mocked(desktop.invoke).mockReturnValueOnce(opening.promise);
  const pending = pixie.switchSession("next.jsonl");
  await flushPromises();
  const input = wrapper.get<HTMLTextAreaElement>("textarea");
  expect(input.element.disabled).toBe(false);
  await input.setValue("next draft");
  const submit = wrapper.get<HTMLButtonElement>('[data-action="composer-submit"]');
  expect(submit.element.disabled).toBe(true);
  const row = document.createElement("button");
  row.dataset.conversation = "next";
  document.body.append(row);
  try {
    row.focus();
    const next = snapshot("next");
    next.session = { ...next.session, id: "next", path: "next.jsonl" };
    opening.resolve(next);
    await pending;
    await flushPromises();
    expect(document.activeElement).toBe(row);
    expect(input.element.value).toBe("next draft");
    expect(submit.element.disabled).toBe(false);
  } finally {
    row.remove();
  }
});

it("keeps the current Pixie history on open failure and retries the selected conversation", async () => {
  i18n.global.locale.value = "zh-CN";
  const { wrapper } = await panel("existing", true);
  const pixie = usePixieStore();
  const other = snapshot("recovered");
  other.session = { ...other.session, id: "saved", path: "saved.jsonl" };
  vi.mocked(desktop.invoke).mockRejectedValueOnce(new Error("offline"));
  await pixie.switchSession(other.session.path);
  expect(wrapper.text()).toContain("无法加载会话");
  expect(wrapper.text()).toContain("existing");
  vi.mocked(desktop.invoke).mockResolvedValueOnce(other);
  await wrapper.get('[data-action="pixie-retry"]').trigger("click");
  await flushPromises();
  expect(pixie.snapshot?.session.path).toBe(other.session.path);
  expect(wrapper.text()).toContain("recovered");
  expect(wrapper.text()).not.toContain("无法加载会话");
});

it("toggles the canvas preview from the chat header", async () => {
  const { wrapper, layout } = await panel();
  const toggle = wrapper.get('[data-action="pixie-toggle-preview"]');
  expect(toggle.attributes("aria-expanded")).toBe("false");
  await toggle.trigger("click");
  expect(layout.pixiePreviewOpen).toBe(true);
  expect(toggle.attributes("aria-expanded")).toBe("true");
  await toggle.trigger("click");
  expect(layout.pixiePreviewOpen).toBe(false);
});

it("resizes with pointer and keyboard, clamps the preference, and resets to the responsive default", async () => {
  const { wrapper, layout } = await panel();
  const handle = wrapper.get("[data-pixie-resize]");
  mouse(handle.element, "mousedown", 380);
  mouse(handle.element, "mousemove", 500);
  mouse(handle.element, "mouseup", 500);
  await flushPromises();
  expect(layout.layout.widths.pixie).toBe(500);
  expect(desktop.invoke).toHaveBeenCalledWith(
    "layout.save",
    expect.objectContaining({ layout: expect.objectContaining({ widths: expect.objectContaining({ pixie: 500 }) }) }),
  );
  await handle.trigger("keydown", { key: "ArrowRight" });
  expect(layout.layout.widths.pixie).toBe(510);
  await wrapper.setProps({ maxWidth: 372 });
  expect(handle.attributes("aria-valuetext")).toBe("372px");
  expect(layout.layout.widths.pixie).toBe(510);
  await wrapper.setProps({ maxWidth: 800, defaultWidth: 580 });
  expect(handle.attributes("aria-valuetext")).toBe("510px");
  // Drag releases may generate dblclick; they must not reset the width.
  await handle.trigger("dblclick");
  expect(layout.layout.widths.pixie).toBe(510);
  for (let click = 0; click < 2; click++) {
    mouse(handle.element, "mousedown", 380);
    mouse(handle.element, "mouseup", 380);
  }
  await handle.trigger("dblclick");
  expect(layout.layout.widths).not.toHaveProperty("pixie");
  expect(handle.attributes("aria-valuetext")).toBe("580px");
  await wrapper.setProps({ defaultWidth: 620 });
  expect(handle.attributes("aria-valuetext")).toBe("620px");
  await wrapper.setProps({ maxWidth: 450 });
  expect(handle.attributes("aria-valuetext")).toBe("450px");
  await wrapper.setProps({ maxWidth: 1_200, defaultWidth: 950 });
  expect(handle.attributes("aria-valuetext")).toBe("950px");
});

it("keeps one manually anchored scroll root throughout an empty streaming activity gap", async () => {
  const pixie = usePixieStore();
  pixie.snapshot = snapshot("", true);
  useLayoutStore().mode = "pixie";
  measureSplitter(380);
  const wrapper = mount(inSplitter(PixieChatPanel), {
    attachTo: document.body,
    global: {
      plugins: [i18n],
      stubs: { PromptComposer: true },
    },
  });
  await flushPromises();

  const root = wrapper.get(".pixie-messages").element;
  expect(root.getAttribute("role")).toBe("region");
  expect(wrapper.get("[role=log]").attributes("aria-label")).toBe("Pixie");
  expect(root.getAttribute("aria-label")).toBe("Pixie");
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
  const { root, top, grow, render } = await scrollingHarness(320);
  render();
  expect(top()).toBe(220);
  root.scrollTop = 50;
  root.dispatchEvent(new Event("scroll"));
  grow(500);
  render();
  expect(top()).toBe(50);
  root.scrollTop = 400;
  root.dispatchEvent(new Event("scroll"));
  grow(700);
  render();
  expect(top()).toBe(600);

  // The browser dispatches this asynchronously after our programmatic write.
  // It must not release following, even if more content arrives immediately.
  root.dispatchEvent(new Event("scroll"));
  grow(800);
  render();
  expect(top()).toBe(700);
});

it("keeps following when a shorter layout's scroll clamp arrives after new output", async () => {
  const { root, top, setTop, grow, render } = await scrollingHarness();
  render();
  expect(top()).toBe(400);

  grow(1436);
  setTop(35);
  root.dispatchEvent(new Event("scroll"));
  render();

  expect(top()).toBe(1336);
});

it.each([
  ["wheel", () => new WheelEvent("wheel", { deltaY: -100, bubbles: true })],
  ["scrollbar pointer", () => new Event("pointerdown", { bubbles: true })],
  ["keyboard", () => new KeyboardEvent("keydown", { key: "PageUp", bubbles: true })],
] as const)("lets %s input cancel a queued follow before scrolling up", async (_name, input) => {
  const { root, top, grow, render } = await scrollingHarness(500);
  render();
  expect(top()).toBe(400);

  grow(700); // Queue a follow to 600 before the user's input arrives.
  root.dispatchEvent(input());
  root.scrollTop = 250;
  root.dispatchEvent(new Event("scroll"));
  render();
  expect(top()).toBe(250);

  grow(900);
  render();
  expect(top()).toBe(250);
});

it.each([399.5, 410])("keeps following when layout moves the scroll top to %s during growth", async (position) => {
  const { root, top, setTop, grow, render } = await scrollingHarness();
  render();
  expect(top()).toBe(400);

  grow(700);
  setTop(position);
  root.dispatchEvent(new Event("scroll"));
  render();
  expect(top()).toBe(600);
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
    scrollHeight: { value: 300 },
    clientHeight: { value: 100 },
    scrollTop: { value: 80, writable: true },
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

it("preserves Pixie mode, chat width and draft while visiting Settings", async () => {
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
  expect(wrapper.get("[data-pixie-resize]").attributes("aria-valuetext")).toBe("500px");
  pixie.hide();
  layout.screen = "settings";
  await flushPromises();
  layout.screen = "workbench";
  await flushPromises();
  expect(wrapper.get("[data-pixie-card]").isVisible()).toBe(false);
});

it.each([false, true])(
  "returns focus to the prior control when switching to Canvas, respecting newer focus (%s)",
  async (redirect) => {
    const { wrapper } = await panel(undefined, true);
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
      pixie.hide();
      if (redirect) other.focus();
      await flushPromises();
      expect(document.activeElement).toBe(redirect ? other : previous);
    } finally {
      previousPanel.remove();
      other.remove();
    }
  },
);

it("follows streaming reasoning without reopening it after a manual collapse and exposes failed tool output", async () => {
  const { wrapper } = await panel();
  const pixie = usePixieStore();
  pixie.activity = {
    startedAt: "2026-11-12T10:00:00Z",
    active: true,
    pass: 1,
    items: [
      { id: "think", kind: "assistant", status: "running", pass: 1, thinking: "First thought", text: "" },
      { id: "tool", kind: "tool", status: "error", pass: 1, title: "read", input: "notes.md", text: "File missing" },
    ],
  };
  await flushPromises();
  const reasoning = wrapper.get('.process-thinking[data-slot="trace-collapsible"]');
  expect(reasoning.text()).toContain("First thought");
  await reasoning.get("button").trigger("click");
  pixie.activity.items[0]!.thinking += " continued";
  await flushPromises();
  expect(reasoning.get("button").attributes("aria-expanded")).toBe("false");
  await reasoning.get("button").trigger("click");
  expect(reasoning.text()).toContain("First thought continued");
  pixie.activity.items[0]!.status = "complete";
  await flushPromises();
  expect(wrapper.get('.process-thinking[data-slot="trace-collapsible"] button').attributes("aria-expanded")).toBe(
    "false",
  );
  const failed = wrapper.get('.process-tool[data-slot="trace-collapsible"]');
  const trigger = failed.get("button");
  expect(trigger.get("[data-slot=trace-line]").attributes("data-status")).toBe("error");
  expect(trigger.text()).toContain("notes.md");
  await trigger.trigger("click");
  expect(failed.get("pre").text()).toBe("File missing");
});

it("keeps tool history searchable and defers formatting and copy until first expansion", async () => {
  const { wrapper } = await panel();
  const history = conversation(1, 1);
  const raw = '{"ok":true}';
  history.projection.messages.find((message) => message.role === "tool")!.text = raw;
  usePixieStore().applySnapshot(history);
  await flushPromises();
  await wrapper.get(".agent-process button").trigger("click");
  const tool = wrapper.get(".process-tool");
  const trigger = tool.get("button");
  expect(tool.get("pre").text()).toBe(raw);
  expect(tool.find(".copy-button").exists()).toBe(false);

  await trigger.trigger("click");
  const formatted = '{\n  "ok": true\n}';
  expect(tool.get("pre").text()).toBe(formatted);
  expect(tool.get(".copy-button").attributes("aria-label")).toBe("Copy");
  await trigger.trigger("click");
  expect(tool.get("pre").text()).toBe(formatted);
});

it("indents completed JSON without rewriting values and copies the original tool output", async () => {
  const { wrapper } = await panel();
  const raw = String.raw`{"task":[{"id":9007199254740993,"label":"中文 }, \"[a,b]\""},null],"2":1e+10,"1":-0,"1":[]}`;
  const copy = vi.spyOn(desktop, "copy").mockResolvedValue(undefined);
  const pixie = usePixieStore();
  pixie.activity = {
    startedAt: "2026-11-12T10:00:00Z",
    active: true,
    pass: 1,
    items: [{ id: "call", kind: "tool", title: "canvas_delegate", status: "running", pass: 1, text: raw }],
  };
  await flushPromises();
  expect(wrapper.get(".process-tool pre").text()).toBe(raw);
  expect(wrapper.find(".process-tool .copy-button").exists()).toBe(false);

  const call = pixie.activity.items[0]!;
  call.status = "complete";
  await flushPromises();
  const tool = wrapper.get(".process-tool");
  const trigger = tool.get("button");
  await trigger.trigger("click");
  expect(tool.get("pre").text()).toBe(String.raw`{
  "task": [
    {
      "id": 9007199254740993,
      "label": "中文 }, \"[a,b]\""
    },
    null
  ],
  "2": 1e+10,
  "1": -0,
  "1": []
}`);
  await tool.get(".copy-button").trigger("click");
  expect(copy).toHaveBeenCalledWith(raw);
  expect(trigger.attributes("aria-expanded")).toBe("true");

  call.text = "[true,{}]";
  await flushPromises();
  expect(tool.get("pre").text()).toBe("[\n  true,\n  {}\n]");
  for (const text of [
    '{"unfinished":',
    "[not JSON]",
    '"plain"',
    `["${"x".repeat(80000)}"]`,
    "[".repeat(500) + "]".repeat(500),
  ]) {
    call.text = text;
    await flushPromises();
    expect(tool.get("pre").text()).toBe(text);
  }

  call.text = "";
  await flushPromises();
  expect(tool.get("pre").text()).toBe("(no output)");
  expect(tool.find(".copy-button").exists()).toBe(false);
});

it("shares streaming links, expandable long output, tool duration and image preview with Chat", async () => {
  const { wrapper, layout } = await panel();
  usePixieStore().activity = {
    startedAt: "2026-11-12T10:00:00Z",
    active: true,
    pass: 1,
    items: [
      { id: "assistant", kind: "assistant", status: "running", pass: 1, text: "[Website](https://example.com)" },
      {
        id: "tool",
        kind: "tool",
        status: "running",
        pass: 1,
        title: "read",
        text: "HEAD" + "x".repeat(33000),
        durationMs: 1200,
        images: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
      },
    ],
  };
  await flushPromises();
  await wrapper.get(".live a").trigger("click");
  await flushPromises();
  expect(layout.contentSection).toBe("browser");
  expect(useWorkspaceStore().tabs.some((tab) => tab.kind === "browser")).toBe(true);
  expect(wrapper.get(".live .tool-duration").text()).toContain("1.2");
  expect(wrapper.get(".live pre").text()).not.toContain("HEAD");
  await wrapper.get(".live .load-earlier-turns").trigger("click");
  expect(wrapper.get(".live pre").text()).toContain("HEAD");
  await wrapper.get(".live .message-images button").trigger("click");
  await flushPromises();
  expect(layout.imagePreview?.src).toMatch(/^data:image\/png;/);
});
