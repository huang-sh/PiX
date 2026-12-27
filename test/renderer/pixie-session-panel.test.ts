import { inSplitter, measureSplitter, mouse } from "./splitter";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { SessionSnapshot, SessionSummary } from "../../src/shared/types";
import { projectSession } from "../../src/shared/session";
import { i18n } from "../../src/renderer/i18n";
import { usePanelResize } from "../../src/renderer/composables/usePanelResize";
import AppTitlebar from "../../src/renderer/features/workbench/AppTitlebar.vue";
import { useLayoutStore } from "../../src/renderer/stores/layout";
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
  const resize = usePanelResize("pixieSession", () => ({ minWidth: 184, maxWidth: 600, defaultWidth: 220 }));
  measureSplitter(220);
  const wrapper = mount(inSplitter(PixieSessionPanel), {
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
  return { wrapper, pixie, pinia };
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
  expect(elsewhere.attributes("aria-description")).toBe(
    `elsewhere prompt\n${i18n.global.t("pixie.foreignConversation")}`,
  );
  expect(rows(wrapper)[1]!.get(".conversation-title-text").text()).toBe("newer prompt");
  expect(rows(wrapper)[1]!.attributes("aria-description")).toBe("newer prompt");

  // The open conversation stays in the main list wherever it was recorded.
  const switchSession = vi.spyOn(pixie, "switchSession").mockResolvedValue();
  await rows(wrapper)[4]!.trigger("click");
  expect(switchSession).toHaveBeenCalledWith("/sessions/remote.jsonl");
  pixie.applySnapshot(conversation("remote"));
  await flushPromises();
  expect(ids(wrapper)).toEqual(["pinned", "remote", "newer", "older", "elsewhere"]);
  expect(rows(wrapper)[1]!.attributes("aria-current")).toBe("true");
});

async function switchingPanel() {
  const sessions = ["a", "b", "c", "d"].map((id) => row(id));
  const { wrapper, pixie } = await panel(sessions);
  let live = conversation("a");
  pixie.applySnapshot(live);
  await flushPromises();
  const requests: string[] = [];
  const first = Promise.withResolvers<SessionSnapshot>();
  const next = Promise.withResolvers<SessionSnapshot>();
  const conflicts: string[] = [];
  vi.mocked(window.pix!.invoke).mockImplementation(async (route, input) => {
    if (route === "pixie.sessions") return { sessions };
    if (route === "pixie.ensure") return live;
    if (route === "pixie.switchSession") {
      requests.push((input as { path: string }).path);
      live = await (requests.length === 1 ? first : next).promise;
      return live;
    }
    conflicts.push(route);
    return live;
  });
  const button = (id: string) => wrapper.get<HTMLButtonElement>(`[data-conversation="${id}"]`).element;
  const select = async (id: string) => {
    button(id).focus();
    button(id).click();
    await flushPromises();
  };
  const selected = () => wrapper.get('[aria-current="true"]').attributes("data-conversation");
  const broadcast = (payload: SessionSnapshot) => pixie.onEvent({ type: "snapshot", payload });
  return { pixie, button, select, selected, requests, first, next, broadcast, conflicts };
}

it("selects immediately and keeps every history button usable while opening a running chat", async () => {
  const { pixie, button, select, selected, first, next, requests, broadcast } = await switchingPanel();
  pixie.applySnapshot(conversation("a", { isStreaming: true }));
  const c = button("c");
  await select("b");
  expect(selected()).toBe("b");
  expect(pixie.snapshot?.session.id).toBe("a");
  expect(button("a").dataset.running).toBe("true");
  expect(button("b").dataset.running).toBeUndefined();
  for (const id of ["a", "b", "c", "d"]) expect(button(id).disabled).toBe(false);
  await select("d");
  await select("c");
  await select("c");
  expect(selected()).toBe("c");
  expect(requests).toEqual([row("b").path]);
  broadcast(conversation("b"));
  expect(pixie.snapshot?.session.id).toBe("a");
  first.resolve(conversation("b"));
  await flushPromises();
  expect(requests).toEqual([row("b").path, row("c").path]);
  expect(pixie.snapshot?.session.id).toBe("a");
  const running = conversation("c", { isStreaming: true });
  broadcast(running);
  next.resolve(running);
  await flushPromises();
  expect(pixie.snapshot?.session.id).toBe("c");
  expect(pixie.running).toBe(true);
  expect(button("c")).toBe(c);
  expect(document.activeElement).toBe(c);
});

it("honors a return to the visible chat while another selection is in flight", async () => {
  const { pixie, select, selected, first, next, requests, broadcast } = await switchingPanel();
  await select("b");
  await select("a");
  broadcast(conversation("b"));
  first.resolve(conversation("b"));
  await flushPromises();
  expect(requests).toEqual([row("b").path, row("a").path]);
  expect(selected()).toBe("a");
  expect(pixie.snapshot?.session.id).toBe("a");
  next.resolve(conversation("a"));
  await flushPromises();
  expect(pixie.snapshot?.session.id).toBe("a");
});

it.each(["finished", "streaming", "restarted"])("reconciles a %s turn when returning before B opens", async (turn) => {
  const { pixie, select, first, next, broadcast } = await switchingPanel();
  const sent = Promise.withResolvers<SessionSnapshot>();
  const rpc = vi.mocked(window.pix!.invoke).mockReturnValueOnce(sent.promise);
  const sending = pixie.send("first");
  const start = () => pixie.onEvent({ type: "agent", payload: { type: "agent_start" } });
  start();
  await select("b");
  await select("a");
  if (turn !== "streaming") {
    sent.resolve(conversation("a"));
    await sending;
  }
  broadcast(conversation("b"));
  first.resolve(conversation("b"));
  await flushPromises();
  const a = conversation("a", { isStreaming: turn === "streaming" });
  broadcast(a);
  if (turn === "restarted") {
    start();
    pixie.onEvent({
      type: "agent",
      payload: {
        type: "message_start",
        message: { role: "assistant", content: [{ type: "text", text: "new reply" }] },
      },
    });
  }
  next.resolve(a);
  await flushPromises();
  expect(pixie.snapshot?.session.id).toBe("a");
  if (turn === "finished") {
    expect(pixie.running).toBe(false);
    expect(await pixie.send("second")).toBe(true);
    expect(rpc).toHaveBeenCalledWith("pixie.send", { text: "second", expectedSessionId: "a" });
  } else {
    expect(pixie.activity?.active).toBe(true);
    if (turn === "restarted") expect(pixie.activity?.items.at(-1)?.text).toBe("new reply");
    expect(pixie.running).toBe(true);
    expect(await pixie.send("too soon")).toBe(false);
    pixie.onEvent({ type: "agent", payload: { type: "agent_settled" } });
    sent.resolve(conversation("a"));
    await sending;
    expect(pixie.running).toBe(false);
  }
});

it("settles A while its return snapshot is still being read behind B", async () => {
  const { pixie, select, first, next, broadcast } = await switchingPanel();
  const sent = Promise.withResolvers<SessionSnapshot>();
  const rpc = vi.mocked(window.pix!.invoke).mockReturnValueOnce(sent.promise);
  const sending = pixie.send("first");
  const agent = (type: string) => ({ type: "agent", conversationId: "a", payload: { type } });
  pixie.onEvent(agent("agent_start"));
  await select("b");
  await select("a");
  first.resolve(conversation("b"));
  await flushPromises();
  pixie.onEvent(agent("agent_settled"));
  const sampled = conversation("a", { isStreaming: true });
  broadcast(sampled);
  next.resolve(sampled);
  await flushPromises();
  broadcast(conversation("a"));
  sent.resolve(conversation("a"));
  await sending;
  expect(pixie.running).toBe(false);
  expect(await pixie.send("second")).toBe(true);
  expect(rpc).toHaveBeenCalledWith("pixie.send", { text: "second", expectedSessionId: "a" });
});

it("keeps C when B switched but its reply was lost and its broadcast arrives late", async () => {
  const { pixie, select, first, next, broadcast } = await switchingPanel();
  await select("b");
  await select("c");
  first.reject(new Error("reply lost"));
  await flushPromises();
  broadcast(conversation("c"));
  next.resolve(conversation("c"));
  await flushPromises();
  broadcast(conversation("b"));
  expect(pixie.snapshot?.session.id).toBe("c");
  expect(pixie.openFailure).toBeUndefined();
});

it("rejects a superseded same-millisecond broadcast but accepts live updates and a new switch", async () => {
  const { pixie, select, selected, first, next, broadcast } = await switchingPanel();
  await select("b");
  await select("c");
  first.resolve(conversation("b"));
  next.resolve(conversation("c"));
  await flushPromises();
  expect(selected()).toBe("c");
  broadcast(conversation("b"));
  expect(pixie.snapshot?.session.id).toBe("c");
  broadcast(conversation("c", { isStreaming: true }));
  expect(pixie.running).toBe(true);
  broadcast(conversation("d"));
  await flushPromises();
  expect(pixie.snapshot?.session.id).toBe("d");
  vi.mocked(window.pix!.invoke).mockResolvedValueOnce(conversation("b"));
  await select("b");
  expect(selected()).toBe("b");
});

it("keeps newer live updates, not a superseded error or a stale switch reply", async () => {
  const { pixie, select, first, next, broadcast } = await switchingPanel();
  await select("b");
  await select("c");
  broadcast(conversation("a", { isStreaming: true }));
  expect(pixie.running).toBe(true);
  first.reject(new Error("gone"));
  await flushPromises();
  expect(pixie.openFailure).toBeUndefined();
  const c = conversation("c", { isStreaming: true });
  const settled = conversation("c");
  settled.session.modified = "2026-11-02T00:00:00Z";
  broadcast(c);
  broadcast(settled);
  next.resolve(c);
  await flushPromises();
  broadcast(conversation("b"));
  expect(pixie.snapshot?.session.id).toBe("c");
  expect(pixie.running).toBe(false);
  expect(pixie.openFailure).toBeUndefined();
});

it("recovers the actual intermediate chat if the last selection fails and can retry", async () => {
  const { pixie, select, selected, first, next, broadcast } = await switchingPanel();
  await select("b");
  await select("c");
  const b = conversation("b", { isStreaming: true });
  broadcast(b);
  first.resolve(b);
  await flushPromises();
  expect(pixie.snapshot?.session.id).toBe("a");
  next.reject(new Error("missing C"));
  await flushPromises();
  expect(selected()).toBe("b");
  expect(pixie.running).toBe(true);
  expect(pixie.openFailure).toEqual({ path: row("c").path, message: "missing C" });
  vi.mocked(window.pix!.invoke).mockResolvedValueOnce(conversation("c"));
  await select("c");
  expect(pixie.snapshot?.session.id).toBe("c");
  expect(pixie.openFailure).toBeUndefined();
});

it("protects writes and stops until the last selection settles without clearing the draft", async () => {
  const { pixie, select, first, next, conflicts } = await switchingPanel();
  const image = { type: "image", mimeType: "image/png", data: "aGVsbG8=" } as const;
  pixie.draft.images = [image];
  await select("b");
  await select("c");
  first.resolve(conversation("b"));
  await flushPromises();
  pixie.draft.text = "still editing";
  await pixie.stop();
  await pixie.newSession();
  expect(await pixie.send("wrong destination")).toBe(false);
  expect(conflicts).toEqual([]);
  next.resolve(conversation("c"));
  await flushPromises();
  expect(pixie.draft).toMatchObject({ text: "still editing", images: [image] });
  await pixie.send("confirmed");
  expect(window.pix!.invoke).toHaveBeenCalledWith("pixie.send", { text: "confirmed", expectedSessionId: "c" });
});

it("keeps archived conversations out of the list except for the open one", async () => {
  const { wrapper, pixie } = await panel([
    row("archived", { archived: true, modified: "2026-11-05T00:00:00Z" }),
    row("open", { archived: true, modified: "2026-11-02T00:00:00Z" }),
    row("recent", { modified: "2026-11-04T00:00:00Z" }),
  ]);
  pixie.applySnapshot(conversation("open"));
  await flushPromises();
  expect(ids(wrapper)).toEqual(["recent", "open"]);
  expect(rows(wrapper)[1]!.get(".conversation-title").text()).toBe("open prompt");
  expect(wrapper.find('[data-action="pixie-show-archived"]').exists()).toBe(false);
  expect(wrapper.find(".conversation-footer").exists()).toBe(false);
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
  expect(running.get(".conversation-meta").attributes("aria-description")).toBe("1 running");
  expect(failed.get(".conversation-attention").exists()).toBe(true);
  expect(failed.find(".conversation-meta-text").exists()).toBe(false);
  expect(failed.get(".conversation-meta").attributes("aria-description")).toBe("1 needs a look");
  expect(byId("single").find(".conversation-meta-text").exists()).toBe(false);
  expect(byId("single").get(".conversation-meta").attributes("aria-description")).toBe("1 needs a look");
  expect(quiet.find(".conversation-meta-text").exists()).toBe(false);
  expect(quiet.get("time").text()).toBe(i18n.global.t("time.now"));
  expect(wrapper.find(".conversation-running").exists()).toBe(false);

  // While Pixie answers, its own row shows that and other conversations remain selectable.
  pixie.applySnapshot(conversation("failed", { isStreaming: true }));
  await flushPromises();
  expect(byId("failed").get(".conversation-running").exists()).toBe(true);
  expect(byId("failed").attributes("disabled")).toBeUndefined();
  expect(byId("failed").attributes("aria-current")).toBe("true");
  for (const id of ["running", "single", "quiet"]) expect(byId(id).attributes("disabled")).toBeUndefined();
  const switchSession = vi.spyOn(pixie, "switchSession").mockResolvedValue();
  await byId("quiet").trigger("click");
  expect(switchSession).toHaveBeenCalledWith("/sessions/quiet.jsonl");
});

it("renames, pins, archives, reveals, copies and deletes from a row's context menu", async () => {
  const plans = row("plans", { name: "Plans", deleteToken: "listed" });
  const { wrapper } = await panel([plans]);
  const target = rows(wrapper)[0]!;
  // A row is one button: nothing interactive is nested inside it.
  expect(target.findAll("button")).toHaveLength(0);

  await choose(target, "rename");
  expect(wrapper.getComponent(PixieSessionPanel).emitted("renameConversation")).toEqual([
    ["/sessions/plans.jsonl", "Plans"],
  ]);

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
  expect(wrapper.getComponent(PixieSessionPanel).emitted("removeConversation")).toEqual([[plans]]);
  expect(document.querySelector("[data-pixie-menu]")).toBeNull();
});

it("cannot confirm a path-only row or retarget its open menu after a refresh", async () => {
  const { wrapper, pixie } = await panel([row("b")]);
  await rows(wrapper)[0]!.trigger("contextmenu", { button: 2, clientX: 100, clientY: 100 });
  await flushPromises();
  expect(menuItem("delete").getAttribute("aria-disabled")).toBe("true");
  pixie.sessions = [row("b", { deleteToken: "replacement" })];
  await flushPromises();
  expect(document.querySelector("[data-pixie-menu]")).toBeNull();
  expect(wrapper.getComponent(PixieSessionPanel).emitted("removeConversation")).toBeUndefined();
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
  const { wrapper, pixie, pinia } = await panel([row("one"), row("two")]);
  const layout = useLayoutStore();
  layout.hydrated = true;
  layout.setMode("pixie");
  const titlebar = mount(AppTitlebar, { global: { plugins: [pinia, i18n] } });
  onTestFinished(() => titlebar.unmount());
  const toggle = () => titlebar.get('.app-titlebar-left [aria-controls="pixie-session-panel"]');
  expect(toggle().attributes("aria-expanded")).toBe("true");
  const aside = wrapper.get("#pixie-session-panel");
  const handle = wrapper.get("[data-pixie-session-resize]");
  mouse(handle.element, "mousedown", 220);
  mouse(handle.element, "mousemove", 40);
  mouse(handle.element, "mouseup", 40);
  await flushPromises();
  expect(aside.attributes("style")).toContain("width: 0px");
  expect(aside.attributes("data-collapsed")).toBe("true");
  expect(handle.attributes("aria-valuetext")).toBe("0px");
  const list = wrapper.get(".conversation-content");
  expect(list.attributes("inert")).toBeDefined();
  expect(list.attributes("style")).toContain("width: 220px");

  expect(toggle().attributes("aria-expanded")).toBe("false");
  await toggle().trigger("click");
  expect(aside.attributes("style")).toContain("width: 220px");
  expect(list.attributes("inert")).toBeUndefined();
  expect(rows(wrapper)).toHaveLength(2);
  const switchSession = vi.spyOn(pixie, "switchSession").mockResolvedValue();
  await rows(wrapper)[1]!.trigger("click");
  expect(switchSession).toHaveBeenCalledWith("/sessions/two.jsonl");

  expect(toggle().attributes("aria-expanded")).toBe("true");
  expect(layout.layout.collapsed.navigator).toBe(true);
  await toggle().trigger("click");
  expect(aside.attributes("style")).toContain("width: 0px");
  await handle.trigger("keydown", { key: "ArrowRight" });
  expect(handle.attributes("aria-valuetext")).toBe("230px");
  expect(toggle().attributes("aria-expanded")).toBe("true");
});

it("reopens the collapsed edge after crossing half the minimum and starts the next drag at the displayed width", async () => {
  const { wrapper } = await panel([row("plans")]);
  const handle = wrapper.get("[data-pixie-session-resize]");
  await handle.trigger("keydown", { key: "Home" });
  mouse(handle.element, "mousedown", 220);
  mouse(handle.element, "mousemove", 340);
  mouse(handle.element, "mouseup", 340);
  await flushPromises();
  expect(handle.attributes("aria-valuetext")).toBe("184px");
  mouse(handle.element, "mousedown", 220);
  mouse(handle.element, "mousemove", 256);
  mouse(handle.element, "mouseup", 256);
  await flushPromises();
  expect(handle.attributes("aria-valuetext")).toBe("220px");
});

it("resizes with the pointer and the keyboard, and a double click restores the default", async () => {
  const { wrapper } = await panel([row("plans")]);
  const handle = wrapper.get("[data-pixie-session-resize]");
  mouse(handle.element, "mousedown", 220);
  mouse(handle.element, "mousemove", 300);
  mouse(handle.element, "mouseup", 300);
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
  expect(handle.attributes("aria-valuetext")).toBe("290px");
  await handle.trigger("keydown", { key: "End" });
  expect(handle.attributes("aria-valuetext")).toBe("600px");
  // A drag release must not pass for a double click.
  await handle.trigger("dblclick");
  expect(handle.attributes("aria-valuetext")).toBe("600px");

  for (let click = 0; click < 2; click++) {
    mouse(handle.element, "mousedown", 220);
    mouse(handle.element, "mouseup", 220);
  }
  await handle.trigger("dblclick");
  await flushPromises();
  expect(handle.attributes("aria-valuetext")).toBe("220px");
});
