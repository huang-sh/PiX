import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MarkdownRenderer from "../../src/renderer/components/MarkdownRenderer.vue";
import { i18n } from "../../src/renderer/i18n";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useNoticeStore } from "../../src/renderer/stores/notice";
import type { ProjectInfo } from "../../src/shared/types";

const project: ProjectInfo = { name: "fixture", path: "/fixture/repo" };
const source = { session: "/fixture/session", entryId: "answer:1" };
let pending: (() => void) | undefined;
let mode: "ok" | "pending" | "fail" = "ok";
let wrappers: Array<ReturnType<typeof mount>> = [];
let attempts: Array<{ route: string; input: unknown }> = [];
beforeEach(() => {
  setActivePinia(createPinia());
  useWorkspaceStore().project = project;
  i18n.global.locale.value = "en";
  attempts = [];
  mode = "ok";
  pending = undefined;
  vi.mocked(window.pix!.invoke)
    .mockReset()
    .mockImplementation(async (route: string, input: unknown) => {
      attempts.push({ route, input });
      if (!["app.openExternal", "app.openFileLink", "workspace.resolvePath"].includes(route))
        throw new Error(`Unconfigured test transport: ${route}`);
      if (mode === "pending")
        await new Promise<void>((resolve) => {
          pending = resolve;
        });
      if (mode === "fail") throw new Error("fixture refusal");
      return route === "workspace.resolvePath" ? "/fixture/resolved/report.pdf" : undefined;
    });
  vi.mocked(window.pix!.copy!)
    .mockReset()
    .mockImplementation(async () => {
      if (mode === "pending")
        await new Promise<void>((resolve) => {
          pending = resolve;
        });
      if (mode === "fail") throw new Error("fixture clipboard refusal");
    });
});
afterEach(() => {
  pending?.();
  for (const wrapper of wrappers) wrapper.unmount();
  wrappers = [];
});
async function surface(href = "https://example.invalid/a?q=a%26b#part", props = {}) {
  const wrapper = mount(MarkdownRenderer, {
    attachTo: document.body,
    props: {
      content: "plain [**link**](https://example.invalid) and [second](https://second.invalid)",
      customId: "menu-contract",
      ...props,
    },
    global: { plugins: [i18n] },
  });
  wrappers.push(wrapper);
  await flushPromises();
  wrapper.get("a").element.setAttribute("href", href);
  return wrapper;
}
async function context(wrapper: Awaited<ReturnType<typeof surface>>, selector = "a strong", x = 137, y = 91) {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y });
  wrapper.get(selector).element.dispatchEvent(event);
  await flushPromises();
  return event;
}
function item(action: "open-external" | "copy-address") {
  const element = document.querySelector(`[data-action="markdown-${action}"]`);
  if (!(element instanceof HTMLElement)) throw new Error(`Missing ${action}`);
  return element;
}
async function select(action: "open-external" | "copy-address", key?: "Enter" | " ") {
  const element = item(action);
  if (key) {
    element.focus();
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  } else element.click();
  await flushPromises();
}

describe("Markdown link context action contract with real menu parts", () => {
  it.each(["en", "zh-CN"] as const)("offers exactly both actions in order from nested target: %s", async (locale) => {
    i18n.global.locale.value = locale;
    const wrapper = await surface();
    const event = await context(wrapper);
    expect(event.defaultPrevented).toBe(true);
    expect([...document.querySelectorAll('[role="menuitem"]')].map((e) => e.getAttribute("data-action"))).toEqual([
      "markdown-open-external",
      "markdown-copy-address",
    ]);
    expect(item("open-external").textContent?.trim()).toBe(i18n.global.t("tools.openExternally"));
    expect(item("copy-address").textContent?.trim()).toBe(i18n.global.t("links.copyAddress"));
    expect(document.querySelector('[role="menu"]')?.getAttribute("aria-modal")).toBeNull();
    expect(attempts).toEqual([]);
  });
  it.each(["https://example.invalid/a?q=a%26b#part", "http://example.invalid/", "mailto:hello@example.invalid"])(
    "passes exact allowed external payload once: %s",
    async (href) => {
      const wrapper = await surface(href);
      await context(wrapper);
      await select("open-external");
      expect(attempts).toEqual([{ route: "app.openExternal", input: { url: href } }]);
      expect(useWorkspaceStore().tabs).toEqual([]);
      expect(useLayoutStore().contentSection).toBe("home");
      expect(window.pix!.copy).not.toHaveBeenCalled();
    },
  );
  it.each([undefined, "Enter", " "] as const)("single selection invokes once, input %s", async (key) => {
    const wrapper = await surface("./report.pdf");
    await context(wrapper);
    await select("open-external", key);
    expect(attempts).toEqual([{ route: "app.openFileLink", input: { href: "./report.pdf" } }]);
  });
  it.each([undefined, "Enter", " "] as const)("single copy invokes once, input %s", async (key) => {
    const wrapper = await surface("file:///fixture/中文%20a%2Bb%23c.pdf");
    await context(wrapper);
    await select("copy-address", key);
    expect(window.pix!.copy).toHaveBeenCalledExactlyOnceWith("/fixture/中文 a+b#c.pdf");
    expect(attempts).toEqual([]);
  });
  it.each(["#part", "javascript:alert(1)", "data:text/plain,x", "ftp://example.invalid/x", "tel:123", ""])(
    "does not intercept excluded href %s",
    async (href) => {
      const wrapper = await surface(href);
      expect((await context(wrapper)).defaultPrevented).toBe(false);
      expect(document.querySelector('[role="menu"]')).toBeNull();
      expect(attempts).toEqual([]);
    },
  );
  it("does not intercept prose", async () => {
    const wrapper = await surface();
    expect((await context(wrapper, "p")).defaultPrevented).toBe(false);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
  it.each(["missing", "remote", "stale"])(
    "blocks file opening at renderer layer but keeps copy for %s project",
    async (kind) => {
      const workspace = useWorkspaceStore();
      if (kind === "missing") workspace.project = undefined;
      if (kind === "remote") workspace.project = { ...project, remote: { kind: "ssh", host: "fixture.invalid" } };
      const wrapper = await surface("report.pdf");
      await context(wrapper);
      if (kind === "stale") workspace.project = { ...project, path: "/fixture/other" };
      await flushPromises();
      expect(item("open-external").hasAttribute("data-disabled")).toBe(true);
      if (kind === "remote")
        expect(item("open-external").getAttribute("aria-description")).toBe(
          i18n.global.t("tools.openExternallyRemote"),
        );
      await select("open-external");
      expect(attempts).toEqual([]);
      await select("copy-address");
      expect(window.pix!.copy).toHaveBeenCalledExactlyOnceWith("report.pdf");
    },
  );
  it.each(["/", "./", "../", "./bad%ZZ.pdf", "C:\\fixture\\a.pdf", "file://server/share/a%20b.pdf"])(
    "pins renderer/transport boundary for path %s",
    async (href) => {
      const wrapper = await surface(href);
      await context(wrapper);
      expect(item("open-external").hasAttribute("data-disabled")).toBe(["./"].includes(href));
      if (!item("open-external").hasAttribute("data-disabled")) {
        await select("open-external");
        expect(attempts).toEqual([{ route: "app.openFileLink", input: { href } }]);
      }
    },
  );
  it("resolves exact source tuple before opening; prop change does not replace captured source", async () => {
    const wrapper = await surface("./docs/report.pdf", { source });
    await context(wrapper);
    await wrapper.setProps({ source: { session: "/fixture/new", entryId: "new" } });
    await select("open-external");
    expect(attempts).toEqual([
      { route: "workspace.resolvePath", input: { ...source, path: "docs/report.pdf" } },
      { route: "app.openFileLink", input: { href: "/fixture/resolved/report.pdf" } },
    ]);
  });
  it("passes unavailable source to transport, without fallback after refusal", async () => {
    const wrapper = await surface("./report.pdf", { source });
    await context(wrapper);
    mode = "fail";
    await select("open-external");
    expect(attempts).toEqual([{ route: "workspace.resolvePath", input: { ...source, path: "report.pdf" } }]);
    expect(useNoticeStore().notice?.level).toBe("error");
  });
  it("does not open resolved file after project changes while resolution is pending", async () => {
    const wrapper = await surface("report.pdf", { source });
    await context(wrapper);
    mode = "pending";
    await select("open-external");
    expect(attempts).toEqual([{ route: "workspace.resolvePath", input: { ...source, path: "report.pdf" } }]);
    useWorkspaceStore().project = { name: "other", path: "/fixture/other" };
    mode = "ok";
    pending?.();
    await flushPromises();
    expect(attempts).toHaveLength(1);
    expect(useNoticeStore().notice).toBeUndefined();
  });
  it("captures document path before later prop change", async () => {
    const wrapper = await surface("./report.pdf", { filePath: "docs/100%20/index.md" });
    await context(wrapper);
    await wrapper.setProps({ filePath: "other/index.md" });
    await select("open-external");
    expect(attempts).toEqual([{ route: "app.openFileLink", input: { href: "docs/100%2520/./report.pdf" } }]);
  });
  it.each(["open-external", "copy-address"] as const)(
    "pending %s closes immediately, preserves in-flight effect and can reopen",
    async (action) => {
      const wrapper = await surface();
      await context(wrapper);
      mode = "pending";
      await select(action);
      expect(document.querySelector('[role="menu"]')).toBeNull();
      await context(wrapper);
      expect(document.querySelector('[role="menu"]')).not.toBeNull();
      mode = "ok";
      pending?.();
      await flushPromises();
      expect(action === "open-external" ? attempts.length : vi.mocked(window.pix!.copy!).mock.calls.length).toBe(1);
    },
  );
  it.each(["open-external", "copy-address"] as const)(
    "%s failure reports error, reopen retries once",
    async (action) => {
      const wrapper = await surface();
      await context(wrapper);
      mode = "fail";
      await select(action);
      expect(useNoticeStore().notice?.level).toBe("error");
      await context(wrapper);
      mode = "ok";
      await select(action);
      expect(action === "open-external" ? attempts.length : vi.mocked(window.pix!.copy!).mock.calls.length).toBe(2);
    },
  );
  it("Escape dismissal calls nothing and preserves nonmodal pointer state", async () => {
    const wrapper = await surface();
    await context(wrapper);
    const menu = document.querySelector('[role="menu"]');
    menu?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.body.style.pointerEvents).not.toBe("none");
    expect(attempts).toEqual([]);
    expect(window.pix!.copy).not.toHaveBeenCalled();
  });
  it("a second context gesture updates captured link", async () => {
    const wrapper = await surface();
    await context(wrapper);
    await context(wrapper, "a:nth-of-type(2)", 201, 202);
    await select("copy-address");
    expect(window.pix!.copy).toHaveBeenCalledExactlyOnceWith("https://second.invalid");
  });
});
