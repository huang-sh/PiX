import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { reactive } from "vue";
import { expect, it } from "vitest";
import PromptComposer from "../../src/renderer/components/PromptComposer.vue";
import type { ComposerDraft } from "../../src/renderer/lib/composer-submission";
import { i18n } from "../../src/renderer/i18n";

it.each(["success", "rejected", "error"])(
  "settles a %s submission on its original draft after the editor changes",
  async (outcome) => {
    const original = reactive<ComposerDraft>({
      text: "old question",
      images: [],
      busy: false,
      readingImages: false,
      error: "",
    });
    let finish!: (value: boolean) => void, fail!: (error: Error) => void;
    const pending = new Promise<boolean>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const wrapper = mount(PromptComposer, {
      props: {
        draftState: original,
        runnable: true,
        model: null,
        models: [],
        thinkingLevel: "off",
        onModel: () => {},
        onThinking: () => {},
        onSubmit: () => pending,
      },
      global: { plugins: [createPinia(), i18n] },
    });
    try {
      await wrapper.get("[data-action=composer-submit]").trigger("click");
      expect(original.busy).toBe(true);
      const next = reactive<ComposerDraft>({
        text: "new question",
        images: [],
        busy: true,
        readingImages: false,
        error: "new error",
      });
      await wrapper.setProps({ draftState: next });
      if (outcome === "error") fail(new Error("old error"));
      else finish(outcome === "success");
      await flushPromises();
      expect(next).toMatchObject({ text: "new question", busy: true, error: "new error" });
      expect(original.busy).toBe(false);
      expect(original.text).toBe(outcome === "success" ? "" : "old question");
      expect(original.error).toBe(outcome === "error" ? "old error" : "");
    } finally {
      finish(true);
      await flushPromises();
      wrapper.unmount();
    }
  },
);

it("keeps worktree isolation in the draft through failed submission and resets it after success", async () => {
  const draft = reactive<ComposerDraft>({
    text: "isolated task",
    images: [],
    busy: false,
    readingImages: false,
    error: "",
  });
  let succeed = false;
  const wrapper = mount(PromptComposer, {
    props: {
      draftState: draft,
      runnable: true,
      worktreeAvailable: true,
      model: null,
      models: [],
      thinkingLevel: "off",
      onModel: () => {},
      onThinking: () => {},
      onSubmit: async () => {
        expect(draft.worktree).toBe(true);
        expect(draft.worktreeBranch).toBe("feature/search");
        return succeed;
      },
    },
    attachTo: document.body,
    global: { plugins: [createPinia(), i18n] },
  });
  try {
    expect(document.querySelector(".composer-worktree-popover")).toBeNull();
    await wrapper.get(".composer-worktree-trigger").trigger("click");
    await flushPromises();
    const body = new DOMWrapper(document.body);
    expect(body.find(".composer-worktree-branch").exists()).toBe(false);
    await body.get(".composer-worktree [role=checkbox]").trigger("click");
    await body.get(".composer-worktree-branch").setValue("feature/search");
    expect(wrapper.get(".composer-worktree-trigger").attributes("data-variant")).toBe("secondary");
    expect(wrapper.get(".composer-worktree-trigger").attributes("aria-description")).toContain("feature/search");
    await body.get(".composer-worktree-branch").trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(document.querySelector(".composer-worktree-popover")).toBeNull();
    expect(draft.worktreeBranch).toBe("feature/search");
    await wrapper.get("[data-action=composer-submit]").trigger("click");
    await flushPromises();
    expect(draft.worktree).toBe(true);
    expect(draft.worktreeBranch).toBe("feature/search");
    expect(draft.text).toBe("isolated task");
    succeed = true;
    await wrapper.get("[data-action=composer-submit]").trigger("click");
    await flushPromises();
    expect(draft.worktree).toBeUndefined();
    expect(draft.worktreeBranch).toBeUndefined();
    expect(wrapper.get(".composer-worktree-trigger").attributes("data-variant")).toBe("ghost");
  } finally {
    wrapper.unmount();
  }
});
