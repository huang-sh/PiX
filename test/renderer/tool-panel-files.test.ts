import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileDocument, SettingsBundle } from "../../src/shared/types";
import ToolPanel from "../../src/renderer/features/tools/ToolPanel.vue";
import { i18n } from "../../src/renderer/i18n";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";

function fileDocument(partial: Partial<FileDocument> & { path: string }): FileDocument {
  return { name: partial.path, content: "", language: "markdown", readonly: false, truncated: false, ...partial };
}

async function mountWithFile(...documents: FileDocument[]) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const layout = useLayoutStore();
  const workspace = useWorkspaceStore();
  layout.contentTabs = ["files"];
  layout.contentSection = "files";
  workspace.project = { name: "project", path: "/project" };
  workspace.tabs = documents.map((doc) => ({
    id: `file:${doc.path}`,
    kind: "file" as const,
    title: doc.name,
    path: doc.path,
    document: doc,
    savedContent: doc.content,
  }));
  workspace.activeTab = workspace.tabs[0]!.id;
  const wrapper = mount(ToolPanel, { global: { plugins: [pinia, i18n], stubs: { PdfView: true } } });
  await flushPromises();
  return { wrapper, workspace };
}

describe("tool panel file previews", () => {
  beforeEach(() => {
    i18n.global.locale.value = "en";
  });

  it("renders markdown files as a preview and toggles into the editor", async () => {
    const { wrapper } = await mountWithFile(
      fileDocument({ path: "notes.md", content: "# Title\n\nSome markdown text" }),
    );
    await vi.waitFor(() => expect(wrapper.get("[data-markdown-preview]").text()).toContain("Some markdown text"));

    const toggle = wrapper.get('[data-action="toggle-markdown-edit"]');
    expect(toggle.text()).toBe(i18n.global.t("tools.edit"));
    await toggle.trigger("click");
    expect(wrapper.find("[data-markdown-preview]").exists()).toBe(false);
    expect((wrapper.get(".file-editor").element as HTMLTextAreaElement).value).toBe("# Title\n\nSome markdown text");
    expect(wrapper.get('[data-action="toggle-markdown-edit"]').text()).toBe(i18n.global.t("tools.preview"));

    await wrapper.get('[data-action="toggle-markdown-edit"]').trigger("click");
    await vi.waitFor(() => expect(wrapper.get("[data-markdown-preview]").text()).toContain("Some markdown text"));
  });

  it("resets the editor toggle when switching markdown files", async () => {
    const { wrapper, workspace } = await mountWithFile(
      fileDocument({ path: "a.md", content: "alpha" }),
      fileDocument({ path: "b.md", content: "beta" }),
    );
    await wrapper.get('[data-action="toggle-markdown-edit"]').trigger("click");
    expect(wrapper.find(".file-editor").exists()).toBe(true);

    workspace.activeTab = "file:b.md";
    await flushPromises();
    expect(wrapper.find(".file-editor").exists()).toBe(false);
    await vi.waitFor(() => expect(wrapper.get("[data-markdown-preview]").text()).toContain("beta"));
  });

  it.each([".pix/memory/project/index.md", "C:\\project\\.pix\\memory\\session\\paths\\branch.md"])(
    "hides generated source metadata only in the Memory preview of %s",
    async (path) => {
      const guide = path.endsWith("index.md") ? "session_guide: |\n  Recent card 20+3\n" : "";
      const content =
        "---\n" + guide + "source_jsonl:\n  main: /example.jsonl\nsession_id: example\n---\n\n# Path history";
      const { wrapper, workspace } = await mountWithFile(
        fileDocument({ path, content }),
        fileDocument({ path: "notes.md", content }),
      );
      try {
        const preview = () => wrapper.get("[data-markdown-preview]").text();
        await vi.waitFor(() => expect(preview()).toContain("Path history"));
        expect(preview()).not.toContain("example.jsonl");
        expect(preview()).not.toContain("Recent card");
        await wrapper.get('[data-action="toggle-markdown-edit"]').trigger("click");
        expect((wrapper.get(".file-editor").element as HTMLTextAreaElement).value).toBe(content);
        workspace.activeTab = workspace.tabs[1]!.id;
        await vi.waitFor(() => expect(preview()).toContain("example.jsonl"));
      } finally {
        wrapper.unmount();
      }
    },
  );

  it("navigates from an archive index to a session and back to its parent", async () => {
    const { wrapper, workspace } = await mountWithFile(
      fileDocument({ path: ".pix/memory/project/index.md", content: "[session](./session/index.md)" }),
      fileDocument({ path: ".pix/memory/project/session/index.md", content: "[parent](../index.md)" }),
    );
    try {
      useSettingsStore().settings = { app: { openLinksInApp: true } } as SettingsBundle;
      await wrapper.get("[data-markdown-preview] a").trigger("click");
      await flushPromises();
      expect(workspace.activeTab).toBe(workspace.tabs[1]!.id);
      await wrapper.get("[data-markdown-preview] a").trigger("click");
      await flushPromises();
      expect(workspace.activeTab).toBe(workspace.tabs[0]!.id);
      expect(workspace.tabs).toHaveLength(2);
    } finally {
      wrapper.unmount();
    }
  });

  it("opens pdf documents in the pdf view instead of the editor", async () => {
    const { wrapper } = await mountWithFile(
      fileDocument({ path: "paper.pdf", language: "pdf", readonly: true, dataUrl: "data:application/pdf;base64,AAAA" }),
    );
    expect(wrapper.find("pdf-view-stub").exists()).toBe(true);
    expect(wrapper.find(".file-editor").exists()).toBe(false);
    expect(wrapper.find('[data-action="toggle-markdown-edit"]').exists()).toBe(false);
  });

  it.each(["cache/blob", "cache/blob.png", "cache/blob.pdf"])(
    "preserves the selected alias format after saving to %s",
    async (path) => {
      const { wrapper, workspace } = await mountWithFile(fileDocument({ path, name: "notes.md", content: "# Before" }));
      vi.mocked(window.pix!.invoke).mockResolvedValueOnce(
        fileDocument({
          path,
          name: "blob",
          language: path.endsWith(".png") ? "image" : path.endsWith(".pdf") ? "pdf" : "text",
          content: path === "cache/blob" ? "# After" : "",
          readonly: path !== "cache/blob",
          dataUrl: path === "cache/blob" ? undefined : "data:image/png;base64,AFTER",
        }),
      );
      try {
        await workspace.saveFile(workspace.active!, "# After");
        await flushPromises();
        expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.write", { path, content: "# After" });
        expect(wrapper.get("[data-markdown-preview]").text()).toContain("After");
        expect(workspace.active?.document?.name).toBe("notes.md");
        expect(workspace.active?.document?.readonly).toBe(false);
        expect(workspace.active?.savedContent).toBe("# After");
      } finally {
        wrapper.unmount();
      }
    },
  );

  it.each(["changes", "browser"] as const)("keeps file-preview context in the %s workspace", async (section) => {
    const { wrapper, workspace } = await mountWithFile(
      fileDocument({
        path: "docs/report.md",
        content: "Inline: `images/chart.png`\n\n[image](images/chart.png)",
      }),
    );
    const open = vi.spyOn(workspace, "openFile").mockResolvedValue(true);
    try {
      useLayoutStore().contentSection = section;
      await flushPromises();
      expect(wrapper.find("[data-project-file]").exists()).toBe(false);
      await wrapper.get("[data-markdown-preview] code").trigger("click", { button: 0 });
      expect(open).not.toHaveBeenCalled();
      await wrapper.get("[data-markdown-preview] a").trigger("click", { button: 0 });
      await flushPromises();
      expect(open).toHaveBeenCalledExactlyOnceWith("docs/images/chart.png", undefined, undefined);
    } finally {
      open.mockRestore();
      wrapper.unmount();
    }
  });

  it("reveals linked lines in existing files, including repeated clicks and clamped lines", async () => {
    const { wrapper, workspace } = await mountWithFile(
      fileDocument({ path: "notes.md", content: "# Title\n\nTarget line\nLast line" }),
    );
    try {
      for (const [line, selected] of [
        [3, "Target line"],
        [3, "Target line"],
        [999, "Last line"],
      ] as const) {
        await workspace.openFile("notes.md", line);
        await flushPromises();
        const editor = wrapper.get(".file-editor").element as HTMLTextAreaElement;
        expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe(selected);
        expect(workspace.active?.line).toBeUndefined();
        expect(workspace.tabs).toHaveLength(1);
      }
    } finally {
      wrapper.unmount();
    }
  });

  it("waits for the Files panel before revealing a linked line", async () => {
    const { wrapper, workspace } = await mountWithFile(
      fileDocument({ path: "notes.md", content: "# Title\nTarget line", readonly: true }),
    );
    try {
      const layout = useLayoutStore();
      layout.contentSection = "home";
      await flushPromises();
      await workspace.openFile("notes.md", 2);
      await flushPromises();
      expect(workspace.active?.line).toBe(2);
      layout.contentSection = "files";
      await flushPromises();
      const editor = wrapper.get(".file-editor").element as HTMLTextAreaElement;
      expect(editor.readOnly).toBe(true);
      expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe("Target line");
      expect(workspace.active?.line).toBeUndefined();
      expect(wrapper.find('[data-action="toggle-markdown-edit"]').exists()).toBe(true);
      await wrapper.get('[data-action="toggle-markdown-edit"]').trigger("click");
      await vi.waitFor(() => expect(wrapper.get("[data-markdown-preview]").text()).toContain("Target line"));
      expect(wrapper.find(".file-editor").exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it("shows a notice for oversized binary documents", async () => {
    const { wrapper } = await mountWithFile(
      fileDocument({ path: "big.pdf", language: "pdf", readonly: true, truncated: true }),
    );
    expect(wrapper.find("[data-file-too-large]").exists()).toBe(true);
    expect(wrapper.find("pdf-view-stub").exists()).toBe(false);
  });

  it("copies absolute paths and opens files externally from the tree menu", async () => {
    const { wrapper, workspace } = await mountWithFile(fileDocument({ path: "notes.md", content: "# Title" }));
    workspace.files = [{ name: "README.md", path: "README.md", kind: "file" }];
    await flushPromises();
    vi.mocked(window.pix!.copy).mockClear();

    await wrapper.get('[data-file-path="README.md"]').trigger("contextmenu", { button: 2 });
    await vi.waitFor(() => expect(document.querySelector('[data-action="tree-copy-path"]')).toBeTruthy());
    document.querySelector<HTMLElement>('[data-action="tree-copy-path"]')!.click();
    await flushPromises();
    expect(vi.mocked(window.pix!.copy)).toHaveBeenCalledWith("/project/README.md");

    await wrapper.get('[data-file-path="README.md"]').trigger("contextmenu", { button: 2 });
    await vi.waitFor(() => expect(document.querySelector('[data-action="tree-open-external"]')).toBeTruthy());
    document.querySelector<HTMLElement>('[data-action="tree-open-external"]')!.click();
    await flushPromises();
    expect(vi.mocked(window.pix!.invoke)).toHaveBeenCalledWith("app.openPath", { path: "README.md" });

    await wrapper.get('[data-file-path="README.md"]').trigger("contextmenu", { button: 2 });
    await vi.waitFor(() => expect(document.querySelector('[data-action="tree-open-with"]')).toBeTruthy());
    document.querySelector<HTMLElement>('[data-action="tree-open-with"]')!.click();
    await flushPromises();
    expect(vi.mocked(window.pix!.invoke)).toHaveBeenCalledWith("app.openWith", { path: "README.md" });
  });
});
