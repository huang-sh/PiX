import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import BranchContextPanel from "../../src/renderer/features/branch-context/BranchContextPanel.vue";
import GraphPanel from "../../src/renderer/features/graph/GraphPanel.vue";
import PromptNode from "../../src/renderer/features/graph/PromptNode.vue";
import LiveActivity from "../../src/renderer/features/branch-context/LiveActivity.vue";
import { useSessionStore } from "../../src/renderer/stores/session";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { projectSession } from "../../src/shared/session";
import type { AgentActivity, SessionSnapshot } from "../../src/shared/types";
import { i18n } from "../../src/renderer/i18n";

vi.mock("../../src/renderer/lib/frame", () => ({
  nextFrame: async () => {},
  whenVisible: async () => {},
  whenTransitionsSettle: async () => {},
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const source = { session: "/sessions/worktree.jsonl", entryId: "worktree:user" };
const activity: AgentActivity = {
  startedAt: "2026-12-11",
  pass: 1,
  active: true,
  items: [{ id: "stream", kind: "assistant", text: "`same.txt`", status: "running", pass: 1 }],
};
function setup() {
  const pinia = createPinia();
  setActivePinia(pinia);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const entries = [
    {
      type: "message",
      id: source.entryId,
      parentId: null,
      timestamp: "2026-12-11",
      message: { role: "user", content: "`same.txt`" },
    },
    {
      type: "message",
      id: "worktree:answer",
      parentId: source.entryId,
      timestamp: "2026-12-11",
      message: { role: "assistant", content: "`same.txt`" },
    },
  ];
  const session = useSessionStore();
  session.applySnapshot({
    session: { id: "s", path: source.session },
    entries,
    projection: projectSession(entries, "worktree:answer"),
    runtime: { available: true },
    graph: {
      id: source.session,
      epoch: "e",
      revision: 1,
      runs: [{ branchId: "worktree", runId: "run", nodeId: "turn:worktree:user", status: "running" }],
    },
  } as SessionSnapshot);
  session.focusedNode = "turn:worktree:user";
  session.branchActivities.worktree = { runId: "run", activity };
  const workspace = useWorkspaceStore();
  workspace.project = { name: "main", path: "/main" };
  useLayoutStore().layout.collapsed.chat = false;
  vi.mocked(window.pix!.invoke)
    .mockReset()
    .mockImplementation(async (route, input) => {
      if (route === "workspace.projectFiles") return input.source?.entryId === source.entryId ? input.paths : [];
      if (route === "workspace.readProjectFile")
        return {
          path: "../worktree/same.txt",
          name: "same.txt",
          content: "worktree result",
          language: "text",
          readonly: false,
          truncated: false,
        };
      if (route === "workspace.write") return { path: input.path, name: "same.txt", content: input.content };
      return {};
    });
  return { pinia, workspace };
}

it.each(["live", "hover user", "hover assistant"])(
  "opens and saves files from the owning worktree in %s output",
  async (view) => {
    const { pinia, workspace } = setup();
    const graph =
      view === "live" ? undefined : mount(GraphPanel, { global: { plugins: [pinia, i18n], stubs: { VueFlow: true } } });
    let card: ReturnType<typeof mount> | undefined;
    try {
      if (graph) {
        const state = (graph.vm as any).$.setupState;
        await vi.waitFor(() => expect(state.nodes.some((node: any) => node.type === "prompt")).toBe(true));
        const node = state.nodes.find((node: any) => node.type === "prompt");
        card = mount(PromptNode, {
          props: { id: node.id, data: node.data },
          attachTo: document.body,
          global: { plugins: [pinia, i18n], stubs: { Handle: true } },
        });
        await card.get(".prompt-node").trigger("mouseenter", { buttons: 0 });
      } else
        card = mount(BranchContextPanel, {
          attachTo: document.body,
          global: { plugins: [pinia, i18n], stubs: { PromptComposer: true } },
        });
      const selector = graph ? ".node-hover-card code[data-project-file]" : ".live code[data-project-file]";
      await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
      document.querySelectorAll<HTMLElement>(selector)[view === "hover assistant" ? 1 : 0]!.click();
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.readProjectFile", { path: "same.txt", source });
      expect(workspace.active?.document?.content).toBe("worktree result");
      await workspace.saveFile(workspace.active!, "edited worktree");
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.write", {
        path: "../worktree/same.txt",
        content: "edited worktree",
      });
    } finally {
      card?.unmount();
      graph?.unmount();
    }
  },
);

it("waits for a live source instead of falling back to the main checkout", async () => {
  const { pinia } = setup();
  const wrapper = mount(LiveActivity, {
    props: {
      activity: {
        ...activity,
        items: [{ ...activity.items[0]!, text: "`same.txt`\n\n[report](same.txt)\n\n[web](https://example.com)" }],
      },
      viewKey: "live",
      errorText: () => "",
    },
    global: { plugins: [pinia, i18n] },
  });
  try {
    await flushPromises();
    expect(wrapper.find("[data-project-file]").exists()).toBe(false);
    await wrapper.get("code").trigger("click");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    wrapper.get('a[href="same.txt"]').element.dispatchEvent(click);
    await flushPromises();
    expect(click.defaultPrevented).toBe(true);
    expect(
      vi
        .mocked(window.pix!.invoke)
        .mock.calls.some(([route]) => route === "workspace.read" || route === "app.openFileLink"),
    ).toBe(false);
    await wrapper.get('a[href="same.txt"]').trigger("contextmenu", { button: 2 });
    await flushPromises();
    const blocked = document.querySelector('[data-action="markdown-open-external"]');
    expect(blocked).not.toBeNull();
    expect(blocked!.hasAttribute("data-disabled")).toBe(true);
    const web = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    wrapper.get('a[href="https://example.com"]').element.dispatchEvent(web);
    expect(web.defaultPrevented).toBe(false);
    expect(vi.mocked(window.pix!.invoke).mock.calls.some(([route]) => route === "workspace.readProjectFile")).toBe(
      false,
    );
    await wrapper.setProps({ source });
    await flushPromises();
    expect(wrapper.get("code").attributes("role")).toBe("button");
    await wrapper.get("code").trigger("click");
    await flushPromises();
    expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.readProjectFile", { path: "same.txt", source });
  } finally {
    wrapper.unmount();
  }
});
