import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { DelegationDestination, PixieTaskRow } from "../../src/shared/types";
import { i18n } from "../../src/renderer/i18n";
import PixieTaskList from "../../src/renderer/features/pixie/PixieTaskList.vue";

enableAutoUnmount(afterEach);
beforeEach(() => {
  i18n.global.locale.value = "en";
});

function task(
  id: string,
  sessionPath: string,
  state: PixieTaskRow["state"],
  extra: Partial<PixieTaskRow> = {},
): PixieTaskRow {
  return {
    nodeId: id,
    state,
    revision: 1,
    purpose: `Purpose ${id}`,
    createdAt: "",
    updatedAt: "",
    destination: {
      canvasId: "canvas-" + sessionPath,
      nodeId: id,
      projectId: "project",
      sessionPath,
      purpose: `Purpose ${id}`,
    },
    ...extra,
  };
}
function list(tasks: PixieTaskRow[]) {
  return mount(PixieTaskList, {
    attachTo: document.body,
    props: { tasks, canvasName: ({ sessionPath }: DelegationDestination) => `Canvas ${sessionPath}` },
    global: { plugins: [i18n] },
  });
}
const rows = (wrapper: VueWrapper) => wrapper.findAll(".pixie-canvas-row");

it("lists one row per delegated session, newest session first", async () => {
  const wrapper = list([
    task("c", "b.jsonl", "running"),
    task("b", "a.jsonl", "settled"),
    task("a", "a.jsonl", "settled"),
  ]);
  expect(wrapper.get('[data-action="pixie-tasks"]').attributes()).toMatchObject({
    "aria-label": "Nodes",
  });
  await flushPromises();
  expect(wrapper.get("#pixie-tasks-title").text()).toBe("Nodes");
  expect(
    rows(wrapper).map((row) => [row.get("strong").text(), row.get("small").text(), row.attributes("data-pixie-task")]),
  ).toEqual([
    ["Canvas b.jsonl", "Running", "c"],
    ["Canvas a.jsonl", "Completed · 2 nodes", "b"],
  ]);
  await rows(wrapper)[1]!.trigger("click");
  expect(wrapper.emitted("open")).toEqual([
    [{ canvasId: "canvas-a.jsonl", nodeId: "b", projectId: "project", sessionPath: "a.jsonl", purpose: "Purpose b" }],
  ]);

  // The same path in another project is another session.
  await wrapper.setProps({
    tasks: [
      task("d", "a.jsonl", "running", {
        destination: {
          canvasId: "canvas-a.jsonl",
          nodeId: "d",
          projectId: "other",
          sessionPath: "a.jsonl",
          purpose: "Purpose d",
        },
      }),
      task("b", "a.jsonl", "settled"),
    ],
  });
  expect(rows(wrapper).map((row) => [row.attributes("data-pixie-task"), row.attributes("data-task-state")])).toEqual([
    ["d", "running"],
    ["b", "completed"],
  ]);
});

it("lets a live delegation lead its session before its newest one", async () => {
  const wrapper = list([
    task("newest", "a.jsonl", "settled"),
    task("queued", "a.jsonl", "submitting"),
    task("running", "a.jsonl", "running"),
  ]);
  await flushPromises();
  const row = rows(wrapper)[0]!;
  expect([row.attributes("data-pixie-task"), row.attributes("data-task-state"), row.get("small").text()]).toEqual([
    "running",
    "running",
    "Running · 3 nodes",
  ]);
  await row.trigger("click");
  expect(wrapper.emitted("open")).toEqual([
    [
      {
        canvasId: "canvas-a.jsonl",
        nodeId: "running",
        projectId: "project",
        sessionPath: "a.jsonl",
        purpose: "Purpose running",
      },
    ],
  ]);

  // Running outranks queued even when the queued delegation is the newer one.
  await wrapper.setProps({ tasks: [task("queued", "a.jsonl", "submitting"), task("running", "a.jsonl", "running")] });
  expect(rows(wrapper)[0]!.attributes("data-pixie-task")).toBe("running");
});

it("keeps each delegation's purpose, state and error in the tooltip", async () => {
  const wrapper = list([task("queued", "a.jsonl", "submitting"), task("older", "a.jsonl", "settled")]);
  await flushPromises();
  expect(rows(wrapper)[0]!.attributes("data-task-state")).toBe("queued");

  // With nothing live, the newest delegation decides the state of the session.
  await wrapper.setProps({
    tasks: [task("newest", "a.jsonl", "settled", { error: "boom" }), task("older", "a.jsonl", "interrupted")],
  });
  expect(rows(wrapper)[0]!.attributes()).toMatchObject({
    "data-pixie-task": "newest",
    "data-task-state": "failed",
    "aria-description": "Purpose newest — Failed\nboom\nPurpose older — Interrupted",
  });
});

it("uses node wording for the card states in English and Chinese", async () => {
  const wrapper = list([]);
  const toggle = wrapper.get('[data-action="pixie-tasks"]');
  await toggle.trigger("click");
  expect(wrapper.get('[data-slot="empty"]').text()).toBe("No nodes in this conversation yet.");

  i18n.global.locale.value = "zh-CN";
  await wrapper.vm.$nextTick();
  expect(toggle.attributes()).toMatchObject({ "aria-label": "节点" });
  expect(wrapper.get("#pixie-tasks-title").text()).toBe("节点");
  expect(wrapper.get('[data-slot="empty"]').text()).toBe("本对话还没有节点。");
});

it("skips tasks that name no session", () => {
  const wrapper = list([{ ...task("global", "a.jsonl", "running"), destination: undefined }]);
  expect(rows(wrapper)).toHaveLength(0);
  expect(wrapper.find("[data-pixie-tasks]").exists()).toBe(false);
});
