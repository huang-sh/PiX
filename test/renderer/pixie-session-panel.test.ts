import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { SessionSnapshot, SessionSummary } from "../../src/shared/types";
import { projectSession } from "../../src/shared/session";
import { i18n } from "../../src/renderer/i18n";
import { usePanelResize } from "../../src/renderer/composables/usePanelResize";
import PixieSessionPanel from "../../src/renderer/features/pixie/PixieSessionPanel.vue";
import { usePixieStore } from "../../src/renderer/stores/pixie";
import { useNoticeStore } from "../../src/renderer/stores/notice";

const row = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  path: `/sessions/${id}.jsonl`,
  cwd: "/pixie",
  created: "2026-11-01T00:00:00Z",
  modified: "2026-11-01T00:00:00Z",
  messageCount: 1,
  firstMessage: `${id} prompt`,
  ...extra,
});
const conversation = (id: string, extra: { path?: string; isStreaming?: boolean } = {}): SessionSnapshot =>
  ({
    session: { ...row(id), path: extra.path ?? `/sessions/${id}.jsonl` },
    entries: [],
    projection: projectSession([], null),
    runtime: { isStreaming: Boolean(extra.isStreaming) },
  }) as unknown as SessionSnapshot;

beforeEach(() => {
  i18n.global.locale.value = "en";
  vi.mocked(window.pix!.invoke!).mockImplementation(async () => ({}));
});

async function panel(rows: SessionSummary[]) {
  const pinia = createPinia();
  setActivePinia(pinia);
  vi.mocked(window.pix!.invoke!).mockImplementation(async (route) =>
    route === "pixie.sessions" ? { sessions: rows } : undefined,
  );
  const pixie = usePixieStore();
  pixie.sessions = rows;
  const resize = usePanelResize("pixieSession", () => ({ minWidth: 184, maxWidth: 600, defaultWidth: 220 }), {
    collapsible: true,
  });
  const wrapper = mount(PixieSessionPanel, {
    attachTo: document.body,
    props: { resize },
    global: { plugins: [pinia, i18n] },
  });
  // The menu portals are teleported into the body: unmount first, then clear what is left.
  onTestFinished(() => {
    wrapper.unmount();
    document.body.innerHTML = "";
  });
  await flushPromises();
  return { wrapper, pixie };
}
const rows = (wrapper: VueWrapper) => wrapper.findAll("[data-pixie-sessions] .pixie-session");
const ids = (wrapper: VueWrapper) => rows(wrapper).map((row) => row.attributes("data-conversation"));
const menuItem = (action: string) =>
  document.querySelector<HTMLElement>(`[data-pixie-menu] [data-action="pixie-session-${action}"]`)!;
const choose = async (row: Awaited<ReturnType<typeof rows>>[number], action: string) => {
  await row!.trigger("contextmenu", { button: 2, clientX: 100, clientY: 100 });
  await flushPromises();
  menuItem(action).click();
  await flushPromises();
};

it("lists the project's conversations with pinned ones on top and other projects behind a disclosure", async () => {
  const { wrapper, pixie } = await panel([
    row("older", { modified: "2026-11-01T00:00:00Z" }),
    row("newer", { modified: "2026-11-03T00:00:00Z" }),
    row("pinned", { modified: "2026-10-01T00:00:00Z", pinned: true }),
    row("elsewhere", {
      modified: "2026-11-05T00:00:00Z",
      foreign: true,
      project: { id: "local:/elsewhere", name: "elsewhere", cwd: "/elsewhere" },
      tasks: { total: 3, running: 0, attention: 0 },
    }),
    row("remote", {
      modified: "2026-11-04T00:00:00Z",
      foreign: true,
      project: { id: "wsl:Ubuntu:/srv", name: "srv", cwd: "/srv" },
    }),
  ]);
  expect(ids(wrapper)).toEqual(["pinned", "newer", "older"]);
  const toggle = wrapper.get('[data-action="pixie-other-projects"]');
  expect(toggle.text()).toBe("Other projects (2)");
  expect(toggle.attributes("aria-expanded")).toBe("false");

  await toggle.trigger("click");
  expect(ids(wrapper)).toEqual(["pinned", "newer", "older", "elsewhere", "remote"]);
  const elsewhere = rows(wrapper)[3]!;
  expect(elsewhere.get(".conversation-meta-text").text()).toBe("elsewhere");
  expect(elsewhere.get(".conversation-foreign").exists()).toBe(true);
  expect(elsewhere.attributes("title")).toBe(`elsewhere prompt\n${i18n.global.t("pixie.foreignConversation")}`);
  expect(rows(wrapper)[1]!.get(".conversation-title-text").text()).toBe("newer prompt");
  expect(rows(wrapper)[1]!.attributes("title")).toBe("newer prompt");

  // The open conversation stays in the main list wherever it was recorded.
  const switchSession = vi.spyOn(pixie, "switchSession").mockResolvedValue();
  await rows(wrapper)[4]!.trigger("click");
  expect(switchSession).toHaveBeenCalledWith("/sessions/remote.jsonl");
  pixie.applySnapshot(conversation("remote"));
  await flushPromises();
  expect(ids(wrapper)).toEqual(["pinned", "remote", "newer", "older", "elsewhere"]);
  expect(rows(wrapper)[1]!.attributes("aria-current")).toBe("true");
});

it("keeps archived conversations out of the list until asked, except the open one", async () => {
  const { wrapper, pixie } = await panel([
    row("archived", { archived: true, modified: "2026-11-05T00:00:00Z" }),
    row("open", { archived: true, modified: "2026-11-02T00:00:00Z" }),
    row("recent", { modified: "2026-11-04T00:00:00Z" }),
  ]);
  pixie.applySnapshot(conversation("open"));
  await flushPromises();
  expect(ids(wrapper)).toEqual(["recent", "open"]);
  expect(rows(wrapper)[1]!.get(".archived-tag").text()).toBe("Archived");

  const toggle = wrapper.get('[data-action="pixie-show-archived"]');
  expect(toggle.text()).toBe("Show archived");
  expect(toggle.attributes("aria-pressed")).toBe("false");
  await toggle.trigger("click");
  expect(ids(wrapper)).toEqual(["archived", "recent", "open"]);
  expect(toggle.text()).toBe("Hide archived");
  expect(toggle.attributes("aria-pressed")).toBe("true");
});

it("shows task status without a task count and marks which conversation is answering", async () => {
  const { wrapper, pixie } = await panel([
    row("running", { tasks: { total: 3, running: 1, attention: 0 } }),
    row("failed", { tasks: { total: 2, running: 0, attention: 1 } }),
    row("single", { tasks: { total: 1, running: 0, attention: 1 } }),
    row("quiet", { modified: new Date().toISOString() }),
  ]);
  const byId = (id: string) => rows(wrapper).find((row) => row.attributes("data-conversation") === id)!;
  const running = byId("running"),
    failed = byId("failed"),
    quiet = byId("quiet");
  expect(running.get(".conversation-task-running").exists()).toBe(true);
  expect(running.find(".conversation-meta-text").exists()).toBe(false);
  expect(running.get(".conversation-meta").attributes("title")).toBe("1 running");
  expect(failed.get(".conversation-attention").exists()).toBe(true);
  expect(failed.find(".conversation-meta-text").exists()).toBe(false);
  expect(failed.get(".conversation-meta").attributes("title")).toBe("1 needs a look");
  expect(byId("single").find(".conversation-meta-text").exists()).toBe(false);
  expect(byId("single").get(".conversation-meta").attributes("title")).toBe("1 needs a look");
  expect(quiet.find(".conversation-meta-text").exists()).toBe(false);
  expect(quiet.get("time").text()).toBe(i18n.global.t("time.now"));
  expect(wrapper.find(".conversation-running").exists()).toBe(false);

  // While Pixie answers, its own row shows that and the others wait.
  pixie.applySnapshot(conversation("failed", { isStreaming: true }));
  await flushPromises();
  expect(byId("failed").get(".conversation-running").exists()).toBe(true);
  expect(byId("failed").attributes("disabled")).toBeUndefined();
  expect(byId("failed").attributes("aria-current")).toBe("true");
  for (const id of ["running", "single", "quiet"]) expect(byId(id).attributes("disabled")).toBeDefined();
});

it("renames, pins, archives, reveals, copies and deletes from a row's context menu", async () => {
  const plans = row("plans", { name: "Plans" });
  const { wrapper } = await panel([plans]);
  const target = rows(wrapper)[0]!;
  // A row is one button: nothing interactive is nested inside it.
  expect(target.findAll("button")).toHaveLength(0);

  await choose(target, "rename");
  expect(wrapper.emitted("renameConversation")).toEqual([["/sessions/plans.jsonl", "Plans"]]);

  await choose(target, "pin");
  expect(window.pix!.invoke).toHaveBeenCalledWith("library.pin", { path: "/sessions/plans.jsonl", pinned: true });
  await choose(target, "archive");
  expect(window.pix!.invoke).toHaveBeenCalledWith("library.archiveSession", {
    path: "/sessions/plans.jsonl",
    archived: true,
  });
  // Each mark is confirmed by a fresh list.
  expect(window.pix!.invoke).toHaveBeenCalledWith("pixie.sessions");

  await choose(target, "reveal");
  expect(window.pix!.invoke).toHaveBeenCalledWith("pixie.reveal", { path: "/sessions/plans.jsonl" });
  await choose(target, "copy-path");
  expect(window.pix!.copy).toHaveBeenLastCalledWith("/sessions/plans.jsonl");
  expect(useNoticeStore().notice?.message).toBe(i18n.global.t("common.copied"));

  await choose(target, "delete");
  expect(wrapper.emitted("removeConversation")).toEqual([[plans]]);
  expect(document.querySelector("[data-pixie-menu]")).toBeNull();
});

it("offers nothing to manage for a conversation that is not saved yet", async () => {
  const { wrapper, pixie } = await panel([]);
  pixie.applySnapshot(conversation("fresh", { path: "" }));
  await flushPromises();
  expect(ids(wrapper)).toEqual(["fresh"]);
  expect(rows(wrapper)[0]!.get(".conversation-title-text").text()).toBe(i18n.global.t("pixie.untitledConversation"));

  await rows(wrapper)[0]!.trigger("contextmenu", { button: 2, clientX: 100, clientY: 100 });
  await flushPromises();
  for (const action of ["rename", "pin", "archive", "reveal", "copy-path", "delete"])
    expect(menuItem(action).getAttribute("aria-disabled")).toBe("true");
});

it("collapses to zero by dragging or clicking, restores its width, and keeps session selection usable", async () => {
  const { wrapper, pixie } = await panel([row("one"), row("two")]);
  const aside = wrapper.get("#pixie-session-panel");
  const handle = wrapper.get("[data-pixie-session-resize]");
  (handle.element as HTMLElement).setPointerCapture = vi.fn();

  for (const [type, clientX] of [
    ["pointerdown", 220],
    ["pointermove", 40],
    ["pointerup", 40],
  ] as const) {
    const event = new MouseEvent(type, { button: 0, clientX, bubbles: true });
    Object.defineProperty(event, "pointerId", { value: 1 });
    handle.element.dispatchEvent(event);
  }
  await flushPromises();
  expect(aside.attributes("style")).toContain("width: 0px");
  expect(aside.attributes("data-collapsed")).toBe("true");
  expect(handle.attributes("aria-valuenow")).toBe("0");
  expect(wrapper.get(".conversation-content").attributes("style")).toContain("display: none");

  await wrapper.get('[data-action="pixie-expand-sessions"]').trigger("click");
  expect(aside.attributes("style")).toContain("width: 220px");
  expect(rows(wrapper)).toHaveLength(2);
  const switchSession = vi.spyOn(pixie, "switchSession").mockResolvedValue();
  await rows(wrapper)[1]!.trigger("click");
  expect(switchSession).toHaveBeenCalledWith("/sessions/two.jsonl");

  await wrapper.get('[data-action="pixie-collapse-sessions"]').trigger("click");
  expect(aside.attributes("style")).toContain("width: 0px");
  await handle.trigger("keydown", { key: "ArrowRight" });
  expect(handle.attributes("aria-valuenow")).toBe("230");
});

it("resizes with the pointer and the keyboard, and a double click restores the default", async () => {
  const { wrapper } = await panel([row("plans")]);
  const handle = wrapper.get("[data-pixie-session-resize]");
  (handle.element as HTMLElement).setPointerCapture = vi.fn();
  for (const [type, clientX] of [
    ["pointerdown", 220],
    ["pointermove", 300],
    ["pointerup", 300],
  ] as const) {
    const event = new MouseEvent(type, { button: 0, clientX, bubbles: true });
    Object.defineProperty(event, "pointerId", { value: 1 });
    handle.element.dispatchEvent(event);
  }
  await flushPromises();
  expect(wrapper.get("#pixie-session-panel").attributes("style")).toContain("width: 300px");
  expect(window.pix!.invoke).toHaveBeenCalledWith(
    "layout.save",
    expect.objectContaining({
      layout: expect.objectContaining({
        widths: expect.objectContaining({ pixieSession: 300 }),
      }),
    }),
  );
  await handle.trigger("keydown", { key: "ArrowLeft" });
  expect(handle.attributes("aria-valuenow")).toBe("290");
  await handle.trigger("keydown", { key: "End" });
  expect(handle.attributes("aria-valuenow")).toBe("600");
  // A drag release must not pass for a double click.
  await handle.trigger("dblclick");
  expect(handle.attributes("aria-valuenow")).toBe("600");

  for (let click = 0; click < 2; click++) {
    handle.element.dispatchEvent(new MouseEvent("pointerdown", { button: 0 }));
    handle.element.dispatchEvent(new MouseEvent("pointerup", { button: 0 }));
  }
  await handle.trigger("dblclick");
  await flushPromises();
  expect(handle.attributes("aria-valuenow")).toBe("220");
});
