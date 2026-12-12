import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SettingsBundle } from "../../src/shared/types";
import { i18n } from "../../src/renderer/i18n";
import MarkdownRenderer from "../../src/renderer/components/MarkdownRenderer.vue";
import { useLayoutStore } from "../../src/renderer/stores/layout";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import { useNoticeStore } from "../../src/renderer/stores/notice";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";
import { validateRouteInput } from "../../src/shared/contracts";

const project = { name: "demo", path: "D:\\dev\\PiX\\test\\workspace" } as ProjectInfo;
const macProject = { name: "demo", path: "/Users/foo/project" } as ProjectInfo;

function settingsWith(openLinksInApp: boolean): SettingsBundle {
  return {
    app: {
      language: "system",
      theme: "system",
      density: "comfortable",
      confirmDestructiveActions: true,
      browserHome: "https://pi.dev",
      openLastSessionOnStartup: false,
      enterToSend: true,
      openLinksInApp,
      closeToTray: true,
      canvasDotGrid: true,
      canvasDotGridSpacing: 24,
      canvasDotGridDotSize: 4,
    },
    piGlobal: {},
    piProject: {},
    effective: {},
    paths: { app: "", global: "", project: null },
  };
}

async function mountWithLink(markdown: string, streaming = false, filePath?: string) {
  const wrapper = mount(MarkdownRenderer, {
    props: { content: markdown, customId: "assistant:1", streaming, filePath },
    // Attached so click events bubble past the wrapper root; the
    // defaultPrevented assertion listens on the document.
    attachTo: document.body,
    global: { plugins: [i18n] },
  });
  await flushPromises();
  return wrapper;
}

/** True when a trusted-style click on the first link got preventDefault'ed. */
async function clickFirstLink(
  wrapper: { get: (sel: string) => { trigger: (t: string, o?: object) => Promise<void> } },
  options?: object,
) {
  const prevented: boolean[] = [];
  const record = (event: Event) => prevented.push(event.defaultPrevented);
  document.addEventListener("click", record);
  await wrapper.get("a").trigger("click", options);
  document.removeEventListener("click", record);
  return prevented.at(-1) === true;
}

describe("MarkdownRenderer", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(window.pix!.invoke)
      .mockReset()
      .mockImplementation(async (route, input) =>
        route === "workspace.projectFiles"
          ? input.paths
          : route === "workspace.read"
            ? { path: validateRouteInput(route, input).path, name: "file", content: "" }
            : {},
      );
    vi.mocked(window.pix!.copy!).mockReset().mockResolvedValue(undefined);
  });

  it("updates one safe Markdown surface from streaming to final", async () => {
    const wrapper = await mountWithLink("# Res", true);
    const surface = wrapper.get(".agent-markdown").element;
    for (const content of ["# Result\n\n收到", "# Result\n\n收到多少", "# Result\n\n收到多少就显示多少"]) {
      await wrapper.setProps({ content });
      expect(wrapper.get("p").text()).toBe(content.split("\n\n")[1]);
    }
    await wrapper.setProps({
      content: "# Result\n\n- **done**\n\n<script>window.unsafe = true</script>",
      streaming: false,
    });
    await flushPromises();

    expect(wrapper.get(".agent-markdown").element).toBe(surface);
    expect(wrapper.get("h1").text()).toBe("Result");
    expect(wrapper.get("strong").text()).toBe("done");
    expect(wrapper.find("script").exists()).toBe(false);
    wrapper.unmount();
  });

  it("resizes list gutters as streaming counters grow and shrink", async () => {
    const wrapper = await mountWithLink("999. item", true);
    try {
      for (const [content, indent] of [
        ["999. item", "5ch"],
        ["1000. item", "6ch"],
        ["9999. item\n10000. item", "7ch"],
        ["999999999. item", "11ch"],
        ["1. item", "3ch"],
      ]) {
        await wrapper.setProps({ content });
        await vi.waitFor(() =>
          expect((wrapper.get("ol").element as HTMLOListElement).style.getPropertyValue("--ms-flow-list-indent")).toBe(
            indent,
          ),
        );
      }
      await wrapper.setProps({ streaming: false });
      expect(wrapper.get("li").attributes("value")).toBe("1");
    } finally {
      wrapper.unmount();
    }
  });

  it("sizes nested and sibling ordered lists independently", async () => {
    const wrapper = await mountWithLink("99999. outer\n\n       1. inner\n\n## Separate\n\n1. sibling\n\n- bullet");
    try {
      await vi.waitFor(() =>
        expect(
          wrapper
            .findAll("ol")
            .map((list) => (list.element as HTMLOListElement).style.getPropertyValue("--ms-flow-list-indent")),
        ).toEqual(["7ch", "3ch", "3ch"]),
      );
      expect((wrapper.get("ul").element as HTMLUListElement).style.getPropertyValue("--ms-flow-list-indent")).toBe("");
    } finally {
      wrapper.unmount();
    }
  });

  it("routes plain link clicks to the built-in browser when enabled", async () => {
    useSettingsStore().settings = settingsWith(true);
    const workspace = useWorkspaceStore();
    const wrapper = await mountWithLink("see [pi docs](https://pi.dev/docs/guide)");

    expect(await clickFirstLink(wrapper)).toBe(true);

    expect(workspace.browserUrl).toBe("https://pi.dev/docs/guide");
    const tab = workspace.tabs.find((tab) => tab.kind === "browser");
    expect(tab?.url).toBe("https://pi.dev/docs/guide");
    expect(workspace.activeTab).toBe(tab?.id);
    expect(useLayoutStore().contentSection).toBe("browser");
    wrapper.unmount();
  });

  it("leaves modified clicks to the OS browser path", async () => {
    useSettingsStore().settings = settingsWith(true);
    const wrapper = await mountWithLink("see [pi docs](https://pi.dev/docs/guide)");

    await wrapper.get("a").trigger("click", { ctrlKey: true });
    wrapper.unmount();

    expect(useWorkspaceStore().browserUrl).toBe("https://pi.dev");
    expect(useLayoutStore().contentSection).toBe("home");
  });

  it("does not intercept when the setting is off", async () => {
    useSettingsStore().settings = settingsWith(false);
    const wrapper = await mountWithLink("see [pi docs](https://pi.dev/docs/guide)");

    await wrapper.get("a").trigger("click");
    wrapper.unmount();

    expect(useWorkspaceStore().browserUrl).toBe("https://pi.dev");
    expect(useLayoutStore().contentSection).toBe("home");
  });

  it("does not intercept non-web links such as mailto", async () => {
    useSettingsStore().settings = settingsWith(true);
    const wrapper = await mountWithLink("write [support](mailto:support@example.com)");

    await wrapper.get("a").trigger("click");
    wrapper.unmount();

    expect(useWorkspaceStore().tabs).toHaveLength(0);
    expect(useNoticeStore().notice).toBeUndefined();
  });

  it.each([
    // A binary project file the built-in viewer cannot show: the system's
    // default application takes it instead of a "not found" notice.
    ["binary project file", "[data](./assets/model.onnx)", "./assets/model.onnx", "Binary file"],
    // An outside file unavailable to the built-in viewer can still have a
    // system handler.
    [
      "outside project",
      "[manual](</Users/foo/Downloads/manual.docx>)",
      "/Users/foo/Downloads/manual.docx",
      "ENOENT: no such file",
    ],
  ])(
    "opens what the built-in viewer cannot show with the system app: %s",
    async (_name, markdown, expectedHref, readError) => {
      const layout = useLayoutStore();
      useSettingsStore().settings = settingsWith(true);
      const workspace = useWorkspaceStore();
      workspace.project = macProject;
      const invoke = vi.mocked(window.pix!.invoke).mockImplementation(async (route) => {
        if (route === "workspace.read") throw new Error(readError);
        return {};
      });
      const wrapper = await mountWithLink(markdown);
      try {
        await wrapper.get("a").trigger("click");
        await flushPromises();
        expect(invoke).toHaveBeenCalledWith("app.openFileLink", { href: expectedHref });
        expect(useNoticeStore().notice).toBeUndefined();
        expect(workspace.tabs).toHaveLength(0);
      } finally {
        wrapper.unmount();
      }
    },
  );

  it("still reports not found when no application path works", async () => {
    const layout = useLayoutStore();
    useSettingsStore().settings = settingsWith(true);
    const workspace = useWorkspaceStore();
    workspace.project = macProject;
    vi.mocked(window.pix!.invoke).mockImplementation(async (route) => {
      if (route === "workspace.read") throw new Error("ENOENT: no such file or directory");
      throw new Error("Path was not found or is inaccessible");
    });
    const wrapper = await mountWithLink("[missing](./nope.yaml)");
    try {
      await wrapper.get("a").trigger("click");
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("app.openFileLink", { href: "./nope.yaml" });
      expect(useNoticeStore().notice?.message).toContain("nope.yaml");
      expect(useNoticeStore().notice?.level).toBe("warning");
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    [macProject, "[report](<./My Report.pdf>)"],
    [macProject, "[report](</Users/foo/project/My Report.pdf:12>)"],
    [macProject, "[literal](./report%3A12)"],
    [macProject, "[folder](./docs)"],
    [macProject, "[parent](../report.pdf)"],
    [macProject, "[外部文档](</Users/foo/Downloads/中文 文档/技术白皮书.docx>)"],
    [macProject, "[外部行号](file:///Users/foo/Downloads/report.md:12)"],
    [project, "[notes](file:///D:/dev/PiX/test/workspace/docs/notes.md:3)"],
    [project, "[notes](D:/dev/PiX/test/workspace/notes.md)"],
    [project, "[外部文档](<D:/Downloads/中文 文档/报告.docx:3>)"],
  ])("opens file links with the default app from their context menu: %s %s", async (root, markdown) => {
    const layout = useLayoutStore();
    useSettingsStore().settings = settingsWith(false);
    const workspace = useWorkspaceStore();
    workspace.project = root;
    const wrapper = await mountWithLink(markdown);
    try {
      await wrapper.get("a").trigger("contextmenu", { button: 2, clientX: 100, clientY: 100 });
      await flushPromises();
      const item = document.querySelector<HTMLElement>('[data-action="markdown-open-external"]');
      expect(item).not.toBeNull();
      expect(item!.hasAttribute("data-disabled")).toBe(false);
      item!.click();
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("app.openFileLink", {
        href: wrapper.get("a").attributes("href"),
      });
      expect(workspace.tabs).toHaveLength(0);
      expect(layout.contentSection).toBe("home");
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["https://pi.dev/docs", "mailto:support@example.com"])(
    "opens external links through the system handler: %s",
    async (url) => {
      useSettingsStore().settings = settingsWith(true);
      const wrapper = await mountWithLink(`[**link**](${url})`);
      try {
        await wrapper.get("a strong").trigger("contextmenu", { button: 2 });
        await flushPromises();
        document.querySelector<HTMLElement>('[data-action="markdown-open-external"]')!.click();
        await flushPromises();
        expect(window.pix!.invoke).toHaveBeenCalledWith("app.openExternal", { url });
        expect(useWorkspaceStore().tabs).toHaveLength(0);
      } finally {
        wrapper.unmount();
      }
    },
  );

  it.each(["remote", "changed project"])("disables local opening for %s", async (scenario) => {
    const workspace = useWorkspaceStore();
    workspace.project = scenario === "remote" ? { ...macProject, remote: { kind: "ssh", host: "server" } } : macProject;
    const wrapper = await mountWithLink("[report](report.pdf)");
    try {
      await wrapper.get("a").trigger("contextmenu", { button: 2 });
      if (scenario === "changed project") workspace.project = { name: "other", path: "/other" };
      await flushPromises();
      const item = document.querySelector<HTMLElement>('[data-action="markdown-open-external"]')!;
      expect(item.hasAttribute("data-disabled")).toBe(true);
      item.click();
      await flushPromises();
      expect(window.pix!.invoke).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    [
      "[文档](https://example.com/report?q=a%20b%26c%3Dd#section)",
      "https://example.com/report?q=a%20b%26c%3Dd#section",
      false,
    ],
    ["[报告](<./My Report.pdf:12>)", "./My Report.pdf:12", false],
    ["[中文文件](示例文档.txt)", "示例文档.txt", false],
    ["[特殊文件](./a%2Bb%23c%3Fd%2520.txt)", "./a+b#c?d%20.txt", false],
    ["[本地文件](file:///Users/foo/project/中文%20报告%23A.pdf)", "/Users/foo/project/中文 报告#A.pdf", false],
    ["[Windows文件](file:///D:/project/中文%20报告.md:12)", "D:/project/中文 报告.md:12", false],
    ["[异常编码](./bad%ZZ.txt)", "./bad%ZZ.txt", false],
    ["[远程文档](docs/report.md:12)", "docs/report.md:12", true],
  ])("copies the link address instead of its label: %s", async (markdown, address, remote) => {
    useWorkspaceStore().project = remote ? { ...macProject, remote: { kind: "ssh", host: "server" } } : macProject;
    const wrapper = await mountWithLink(markdown);
    try {
      await wrapper.get("a").trigger("contextmenu", { button: 2 });
      await flushPromises();
      const item = document.querySelector<HTMLElement>('[data-action="markdown-copy-address"]')!;
      expect(item.hasAttribute("data-disabled")).toBe(false);
      item.click();
      await flushPromises();
      expect(window.pix!.copy).toHaveBeenCalledWith(address);
      expect(useNoticeStore().notice?.message).toBe(i18n.global.t("common.copied"));
      expect(window.pix!.invoke).not.toHaveBeenCalled();
      expect(useWorkspaceStore().tabs).toHaveLength(0);
    } finally {
      wrapper.unmount();
    }
  });

  it("reports clipboard failures without reporting success", async () => {
    const wrapper = await mountWithLink("[docs](https://example.com/docs)");
    vi.mocked(window.pix!.copy!).mockRejectedValueOnce(new Error("clipboard unavailable"));
    try {
      await wrapper.get("a").trigger("contextmenu", { button: 2 });
      await flushPromises();
      document.querySelector<HTMLElement>('[data-action="markdown-copy-address"]')!.click();
      await flushPromises();
      expect(useNoticeStore().notice?.message).toBe(i18n.global.t("common.copyFailed"));
      expect(useNoticeStore().notice?.level).toBe("error");
    } finally {
      wrapper.unmount();
    }
  });

  it("leaves non-link context menus alone and does not offer anchors to the OS", async () => {
    const wrapper = await mountWithLink("text [section](#section)");
    try {
      for (const selector of ["p", "a"]) {
        const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
        wrapper.get(selector).element.dispatchEvent(event);
        await flushPromises();
        expect(event.defaultPrevented).toBe(false);
        expect(document.querySelector('[data-action="markdown-open-external"]')).toBeNull();
      }
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    [".tmp/slide-1.png", ".tmp/slide-1.png"],
    ["./中文 报告%20#A+.pdf", "中文 报告%20#A+.pdf"],
    ["D:\\dev\\PiX\\test\\workspace\\image.svg", "image.svg"],
    ["output/results.csv", "output/results.csv"],
    ["./.env", ".env"],
    ["output/README", "output/README"],
    ["My Report.pdf", "My Report.pdf"],
    ["reports 2026/chart.png", "reports 2026/chart.png"],
    ["cat output/results.csv", "cat output/results.csv"],
  ])("opens an inline file path through the project-only preview: %s", async (path, resolved) => {
    const workspace = useWorkspaceStore();
    workspace.project = project;
    const wrapper = await mountWithLink(`See \`${path}\``);
    vi.mocked(window.pix!.invoke).mockResolvedValue({
      path: resolved,
      name: "preview",
      language: "image",
      content: "",
    });
    try {
      expect(wrapper.get("code").attributes("role")).toBe("button");
      expect(wrapper.get("code").attributes("tabindex")).toBe("0");
      expect(wrapper.get("code").attributes("title")).toBe(i18n.global.t("links.openPreview"));
      expect(workspace.tabs).toHaveLength(0);
      expect(
        vi.mocked(window.pix!.invoke).mock.calls.filter(([route]) => route === "workspace.readProjectFile"),
      ).toHaveLength(0);
      await wrapper.get("code").trigger("click", { button: 0 });
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.readProjectFile", { path });
      expect(workspace.active?.path).toBe(resolved);
      expect(useLayoutStore().contentSection).toBe("files");
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["File is outside this project", "ENOENT: missing.png"])(
    "reports inline file failures without opening a system app: %s",
    async (error) => {
      useWorkspaceStore().project = project;
      const wrapper = await mountWithLink("`../outside/image.png`");
      vi.mocked(window.pix!.invoke).mockRejectedValue(new Error(error));
      try {
        await wrapper.get("code").trigger("contextmenu", { button: 2 });
        await flushPromises();
        document.querySelector<HTMLElement>('[data-action="markdown-open-project-file"]')!.click();
        await flushPromises();
        expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.readProjectFile", {
          path: "../outside/image.png",
        });
        expect(useWorkspaceStore().tabs).toHaveLength(0);
        expect(useNoticeStore().notice?.message).toContain(error);
      } finally {
        wrapper.unmount();
      }
    },
  );

  it.each([
    ["```txt\noutput/image.png\n```", undefined],
    ["`const value = 1`", undefined],
    ["`a / b`", undefined],
    ["`https://example.com/image.png`", undefined],
    ["`output/image.png`", "docs/readme.md"],
  ])("leaves code examples and file-preview inline code alone: %s", async (markdown, filePath) => {
    const wrapper = await mountWithLink(markdown!, false, filePath);
    try {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
      wrapper.get("code").element.dispatchEvent(event);
      await flushPromises();
      expect(event.defaultPrevented).toBe(false);
      expect(document.querySelector('[data-action="markdown-open-project-file"]')).toBeNull();
      expect(wrapper.find("[data-project-file]").exists()).toBe(false);
      await wrapper.get("code").trigger("click", { button: 0 });
      expect(
        vi.mocked(window.pix!.invoke).mock.calls.filter(([route]) => route === "workspace.readProjectFile"),
      ).toHaveLength(0);
    } finally {
      wrapper.unmount();
    }
  });

  it("leaves expressions, commands and missing files as ordinary inline code", async () => {
    useWorkspaceStore().project = project;
    const paths = ["Math.PI", "foo.bar", "a/b", "npm run test/renderer", "missing.pdf", "docs/中文 报告.pdf"];
    vi.mocked(window.pix!.invoke).mockResolvedValue([paths[5]]);
    const wrapper = await mountWithLink(paths.map((path) => "`" + path + "`").join(" "));
    try {
      expect(wrapper.findAll("[data-project-file]").map((code) => code.text())).toEqual([paths[5]]);
      for (const code of wrapper.findAll("code").slice(0, -1)) {
        expect(code.attributes("tabindex")).toBeUndefined();
        expect(code.attributes("role")).toBeUndefined();
        await code.trigger("click");
        await code.trigger("keydown", { key: "Enter" });
        await code.trigger("contextmenu", { button: 2 });
      }
      expect(document.querySelector('[data-action="markdown-open-project-file"]')).toBeNull();
      expect(vi.mocked(window.pix!.invoke).mock.calls.every(([route]) => route === "workspace.projectFiles")).toBe(
        true,
      );
    } finally {
      wrapper.unmount();
    }
  });

  it("discards path confirmations from a previous worktree", async () => {
    useWorkspaceStore().project = project;
    let finish!: (paths: string[]) => void;
    vi.mocked(window.pix!.invoke)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue([]);
    const wrapper = await mountWithLink("`same.md`");
    try {
      await wrapper.setProps({ source: { session: "s", entryId: "other" } });
      finish(["same.md"]);
      await flushPromises();
      expect(wrapper.find("[data-project-file]").exists()).toBe(false);
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.projectFiles", {
        paths: ["same.md"],
        source: { session: "s", entryId: "other" },
      });
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["Enter", " "])("opens an inline file with the %s key", async (key) => {
    const workspace = useWorkspaceStore();
    workspace.project = project;
    const wrapper = await mountWithLink("`report.md`");
    vi.mocked(window.pix!.invoke).mockResolvedValue({ path: "report.md", name: "report.md", content: "report" });
    try {
      await wrapper.get("code").trigger("keydown", { key });
      await flushPromises();
      expect(
        vi.mocked(window.pix!.invoke).mock.calls.filter(([route]) => route === "workspace.readProjectFile"),
      ).toEqual([["workspace.readProjectFile", { path: "report.md" }]]);
      expect(useLayoutStore().contentSection).toBe("files");
    } finally {
      wrapper.unmount();
    }
  });

  it("updates path affordances during streaming and removes them in file previews", async () => {
    useWorkspaceStore().project = project;
    const wrapper = await mountWithLink("`output/image.png`", true);
    try {
      expect(wrapper.get("code").attributes("data-project-file")).toBe("output/image.png");
      await wrapper.setProps({ content: "`const value = 1`" });
      await flushPromises();
      expect(wrapper.find("[data-project-file]").exists()).toBe(false);
      await wrapper.setProps({ content: "`docs/report.md`", streaming: false });
      await flushPromises();
      expect(wrapper.get("code").attributes("data-project-file")).toBe("docs/report.md");
      await wrapper.setProps({ filePath: "docs/readme.md" });
      await flushPromises();
      expect(wrapper.find("[data-project-file]").exists()).toBe(false);
      expect(
        vi.mocked(window.pix!.invoke).mock.calls.filter(([route]) => route === "workspace.readProjectFile"),
      ).toHaveLength(0);
    } finally {
      wrapper.unmount();
    }
  });

  it("keeps text selection and modified clicks from opening inline files", async () => {
    useWorkspaceStore().project = project;
    const wrapper = await mountWithLink("`docs/report.md`");
    const selection = window.getSelection()!;
    try {
      await wrapper.get("code").trigger("click", { button: 0, ctrlKey: true });
      const range = document.createRange();
      range.selectNodeContents(wrapper.get("code").element);
      selection.removeAllRanges();
      selection.addRange(range);
      await wrapper.get("code").trigger("click", { button: 0 });
      expect(
        vi.mocked(window.pix!.invoke).mock.calls.filter(([route]) => route === "workspace.readProjectFile"),
      ).toHaveLength(0);
    } finally {
      selection.removeAllRanges();
      wrapper.unmount();
    }
  });

  it("copies inline filenames literally without URL decoding", async () => {
    useWorkspaceStore().project = project;
    const path = "output/中文%20#A+.png";
    const wrapper = await mountWithLink(`\`${path}\``);
    try {
      await wrapper.get("code").trigger("contextmenu", { button: 2 });
      await flushPromises();
      document.querySelector<HTMLElement>('[data-action="markdown-copy-address"]')!.click();
      await flushPromises();
      expect(window.pix!.copy).toHaveBeenCalledWith(path);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["report.md", "./report.md", "D:/dev/PiX/test/workspace/report.md"])(
    "reuses a validated cached file and preserves unsaved edits: %s",
    async (path) => {
      const workspace = useWorkspaceStore();
      workspace.project = project;
      vi.mocked(window.pix!.invoke).mockImplementation(async () => ({
        path: "report.md",
        name: "report.md",
        content: "saved",
        language: "markdown",
        readonly: false,
        truncated: false,
      }));
      await workspace.openFile("report.md");
      workspace.tabs[0]!.document!.content = "edited";
      await workspace.openFile(path, undefined, undefined, true);
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.readProjectFile", { path });
      expect(workspace.tabs).toHaveLength(1);
      expect(workspace.active?.document?.content).toBe("edited");
      vi.mocked(window.pix!.invoke).mockRejectedValueOnce(new Error("File is outside this project"));
      await expect(workspace.openFile(path, undefined, undefined, true)).rejects.toThrow("outside this project");
    },
  );

  it.each(["image", "clean text", "edited text"])(
    "refreshes a cached %s without overwriting edits made during reading",
    async (kind) => {
      const workspace = useWorkspaceStore();
      workspace.project = project;
      const original = {
        path: "output/result",
        name: "result",
        content: kind === "image" ? "" : "original",
        language: kind === "image" ? "image" : "text",
        readonly: kind === "image",
        truncated: false,
        dataUrl: kind === "image" ? "data:image/png;base64,OLD" : undefined,
      };
      vi.mocked(window.pix!.invoke).mockResolvedValueOnce(original);
      await workspace.openFile("output/result", undefined, undefined, true);
      let finish!: (value: unknown) => void;
      vi.mocked(window.pix!.invoke).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const reading = workspace.openFile("./output/result", undefined, undefined, true);
      if (kind === "edited text") workspace.active!.document!.content = "local edit";
      finish({
        ...original,
        content: kind === "image" ? "" : "changed on disk",
        dataUrl: kind === "image" ? "data:image/png;base64,NEW" : undefined,
      });
      await reading;
      expect(workspace.tabs).toHaveLength(1);
      if (kind === "image") expect(workspace.active?.document?.dataUrl).toBe("data:image/png;base64,NEW");
      else expect(workspace.active?.document?.content).toBe(kind === "edited text" ? "local edit" : "changed on disk");
      expect(workspace.active?.savedContent).toBe(
        kind === "image" ? "" : kind === "edited text" ? "original" : "changed on disk",
      );
    },
  );

  it.each([
    ["new tab", "older first"],
    ["new tab", "newer first"],
    ["cached", "older first"],
    ["cached", "newer first"],
  ])("keeps the latest preview with a %s and replies arriving %s", async (stage, order) => {
    const workspace = useWorkspaceStore();
    workspace.project = project;
    const image = (dataUrl: string) => ({
      path: "chart.png",
      name: "chart.png",
      content: "",
      language: "image",
      readonly: true,
      truncated: false,
      dataUrl,
    });
    if (stage === "cached") {
      vi.mocked(window.pix!.invoke).mockResolvedValueOnce(image("initial"));
      await workspace.openFile("chart.png", undefined, undefined, true);
    }
    let finishOlder!: (value: unknown) => void, finishNewer!: (value: unknown) => void;
    vi.mocked(window.pix!.invoke)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOlder = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishNewer = resolve;
          }),
      );
    const older = workspace.openFile("./chart.png", undefined, undefined, true);
    const newer = workspace.openFile("chart.png", undefined, undefined, true);
    if (order === "older first") {
      finishOlder(image("stale"));
      expect(await older).toBe(true);
      finishNewer(image("newest"));
      expect(await newer).toBe(true);
    } else {
      finishNewer(image("newest"));
      expect(await newer).toBe(true);
      finishOlder(image("stale"));
      expect(await older).toBe(false);
    }
    expect(workspace.tabs).toHaveLength(1);
    expect(workspace.active?.document?.dataUrl).toBe("newest");
  });

  it.each(["existing", "opened concurrently"])(
    "does not replace a saved edit in a %s file with an older read",
    async (stage) => {
      const workspace = useWorkspaceStore();
      workspace.project = project;
      const original = {
        path: "report.md",
        name: "report.md",
        content: "original",
        language: "markdown",
        readonly: false,
        truncated: false,
      };
      vi.mocked(window.pix!.invoke).mockResolvedValue(original);
      if (stage === "existing") await workspace.openFile("report.md", undefined, undefined, true);
      let finish!: (value: unknown) => void;
      vi.mocked(window.pix!.invoke).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const reading = workspace.openFile("report.md", undefined, undefined, true);
      if (stage === "opened concurrently") await workspace.openFile("./report.md", undefined, undefined, true);
      workspace.active!.document!.content = "local edit";
      vi.mocked(window.pix!.invoke).mockResolvedValueOnce({ ...original, content: "local edit" });
      await workspace.saveFile(workspace.active!, "local edit");
      finish({ ...original, content: "stale" });
      expect(await reading).toBe(false);
      expect(workspace.active?.document?.content).toBe("local edit");
      expect(workspace.active?.savedContent).toBe("local edit");
    },
  );

  it("does not let a delayed source link admit an older preview over newer content", async () => {
    const workspace = useWorkspaceStore();
    workspace.project = macProject;
    const absolute = `${macProject.path}/report.md`;
    const file = (content: string) => ({
      path: "report.md",
      name: "report.md",
      content,
      language: "markdown",
      readonly: false,
      truncated: false,
    });
    vi.mocked(window.pix!.invoke).mockResolvedValueOnce(file("initial"));
    await workspace.openFile(absolute);
    let resolveSource!: (value: string) => void, finishOlder!: (value: unknown) => void;
    vi.mocked(window.pix!.invoke)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSource = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOlder = resolve;
          }),
      )
      .mockResolvedValueOnce(file("latest"));
    const sourceOpening = workspace.openFile("report.md", 2, { session: "session.jsonl", entryId: "answer" });
    const older = workspace.openFile("./report.md", undefined, undefined, true);
    await workspace.openFile("report.md", undefined, undefined, true);
    resolveSource(absolute);
    expect(await sourceOpening).toBe(false);
    finishOlder(file("stale"));
    expect(await older).toBe(false);
    expect(workspace.active?.document?.content).toBe("latest");
  });

  it.each(["existing", "opened concurrently"])(
    "keeps a %s file closed when its pending inline open finishes",
    async (stage) => {
      const workspace = useWorkspaceStore();
      workspace.project = project;
      const document = {
        path: "report.md",
        name: "report.md",
        content: "saved",
        language: "markdown",
        readonly: false,
        truncated: false,
      };
      const wrapper = await mountWithLink("`./report.md`");
      vi.mocked(window.pix!.invoke).mockResolvedValue(document);
      if (stage === "existing") await workspace.openFile("report.md");
      let finish!: (value: unknown) => void;
      vi.mocked(window.pix!.invoke).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      try {
        await wrapper.get("code").trigger("contextmenu", { button: 2 });
        await flushPromises();
        globalThis.document.querySelector<HTMLElement>('[data-action="markdown-open-project-file"]')!.click();
        await flushPromises();
        if (stage === "opened concurrently") await workspace.openFile("report.md");
        workspace.closeTab("file:report.md");
        finish(document);
        await flushPromises();
        expect(workspace.tabs).toHaveLength(0);
        expect(useLayoutStore().contentSection).toBe("home");
      } finally {
        wrapper.unmount();
      }
    },
  );

  it("opens and saves an inline worktree file in its source directory", async () => {
    const workspace = useWorkspaceStore();
    workspace.project = macProject;
    const source = { session: "/sessions/one.jsonl", entryId: "worktree:answer" };
    vi.mocked(window.pix!.invoke).mockImplementation(async (route, input) => {
      if (route === "workspace.projectFiles") return input.paths;
      if (route === "workspace.readProjectFile")
        return {
          path: "../../worktree/result.csv",
          name: "result.csv",
          content: "original",
          language: "text",
          readonly: false,
          truncated: false,
        };
      if (route === "workspace.write") return { path: input.path, name: "result.csv", content: input.content };
      return {};
    });
    const wrapper = await mountWithLink("`result.csv`");
    await wrapper.setProps({ source });
    await flushPromises();
    try {
      await wrapper.get("code").trigger("contextmenu", { button: 2 });
      await flushPromises();
      document.querySelector<HTMLElement>('[data-action="markdown-open-project-file"]')!.click();
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.readProjectFile", { path: "result.csv", source });
      await workspace.saveFile(workspace.active!, "updated");
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.write", {
        path: "../../worktree/result.csv",
        content: "updated",
      });
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["before opening", "during reading"])("ignores an inline file after a project switch %s", async (stage) => {
    const workspace = useWorkspaceStore();
    workspace.project = project;
    let finish!: (value: unknown) => void;
    const wrapper = await mountWithLink("`output/image.png`");
    vi.mocked(window.pix!.invoke).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    try {
      await wrapper.get("code").trigger("contextmenu", { button: 2 });
      await flushPromises();
      if (stage === "before opening") workspace.hydrate(macProject);
      document.querySelector<HTMLElement>('[data-action="markdown-open-project-file"]')!.click();
      await flushPromises();
      if (stage === "during reading") {
        workspace.hydrate(macProject);
        finish({ name: "image.png", content: "", language: "image" });
        await flushPromises();
      }
      expect(workspace.tabs).toHaveLength(0);
      expect(useLayoutStore().contentSection).toBe("home");
      expect(useNoticeStore().notice).toBeUndefined();
      if (stage === "before opening")
        expect(
          vi.mocked(window.pix!.invoke).mock.calls.filter(([route]) => route === "workspace.readProjectFile"),
        ).toHaveLength(0);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    "no default application",
    "Path was not found or is inaccessible: /project/report.docx",
    "EACCES: permission denied",
  ])("reports the actual link opening failure: %s", async (error) => {
    useWorkspaceStore().project = macProject;
    const wrapper = await mountWithLink("[report](report.pdf)");
    vi.mocked(window.pix!.invoke).mockRejectedValueOnce(new Error(error));
    try {
      await wrapper.get("a").trigger("contextmenu", { button: 2 });
      await flushPromises();
      document.querySelector<HTMLElement>('[data-action="markdown-open-external"]')!.click();
      await flushPromises();
      expect(useNoticeStore().notice?.message).toBe(i18n.global.t("links.openFailed", { error }));
      expect(useWorkspaceStore().tabs).toHaveLength(0);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    ["./session/index.md", ".pix/memory/project/session/index.md"],
    ["../index.md", ".pix/memory/index.md"],
    ["/README.md", "README.md"],
    ["file:///Users/foo/project/README.md", "README.md"],
  ])("resolves file preview links from the document directory: %s", async (href, path) => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = macProject;
    const wrapper = await mountWithLink(`[link](${href})`, false, ".pix/memory/project/index.md");
    try {
      await clickFirstLink(wrapper);
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path });
    } finally {
      wrapper.unmount();
    }
  });

  it("uses the document directory for system opening and preserves literal percent signs", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = macProject;
    const wrapper = await mountWithLink("[report](./report.pdf)", false, "docs/100%20/index.md");
    try {
      await wrapper.get("a").trigger("contextmenu", { button: 2 });
      await flushPromises();
      document.querySelector<HTMLElement>('[data-action="markdown-open-external"]')!.click();
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("app.openFileLink", { href: "docs/100%2520/./report.pdf" });
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    ["./session/index.md", ".pix/memory/project/session/index.md"],
    ["../index.md", ".pix/memory/index.md"],
  ])("keeps file preview navigation working when chat link routing is disabled: %s", async (href, path) => {
    useSettingsStore().settings = settingsWith(false);
    useWorkspaceStore().project = macProject;
    const wrapper = await mountWithLink(`[link](${href})`, false, ".pix/memory/project/index.md");
    try {
      expect(await clickFirstLink(wrapper)).toBe(true);
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path });
    } finally {
      wrapper.unmount();
    }
  });

  it("opens relative links to project files in the Files tool", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = project;
    const workspace = useWorkspaceStore();
    const wrapper = await mountWithLink("edit [example](./src/example.ts) and [root readme](/README.md)");

    expect(await clickFirstLink(wrapper)).toBe(true);
    await flushPromises();
    expect(workspace.tabs.map((tab) => tab.path)).toContain("src/example.ts");
    expect(useLayoutStore().contentSection).toBe("files");

    const links = wrapper.findAll("a");
    await links[1]!.trigger("click");
    await flushPromises();
    expect(workspace.tabs.map((tab) => tab.path)).toContain("README.md");
    expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "src/example.ts" });
    wrapper.unmount();
  });

  it("resolves chat links in their source worktree while preserving explicit absolute destinations", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = macProject;
    const source = { session: "/sessions/one.jsonl", entryId: "branch:answer" };
    vi.mocked(window.pix!.invoke).mockImplementation(async (route, input) => {
      if (route === "workspace.resolvePath") {
        const { path } = validateRouteInput(route, input);
        return path.startsWith("/") ? path : `/worktree/${path}`;
      }
      return route === "workspace.read"
        ? { path: validateRouteInput(route, input).path, name: "example.ts", content: "worktree" }
        : {};
    });
    const wrapper = await mountWithLink("[relative](./src/example.ts) [absolute](/Users/foo/project/other.ts)");
    await wrapper.setProps({ source });
    try {
      await clickFirstLink(wrapper);
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.resolvePath", { ...source, path: "src/example.ts" });
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "/worktree/src/example.ts" });
      await wrapper.findAll("a")[1]!.trigger("click");
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.resolvePath", {
        ...source,
        path: "/Users/foo/project/other.ts",
      });
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "/Users/foo/project/other.ts" });
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["src/example.ts", "/"])(
    "does not fall back to the main checkout for an unavailable source of %s",
    async (href) => {
      useSettingsStore().settings = settingsWith(true);
      useWorkspaceStore().project = macProject;
      vi.mocked(window.pix!.invoke).mockImplementation(async (route) => {
        if (route === "workspace.resolvePath") throw new Error("Unknown source entry");
        return {};
      });
      const wrapper = await mountWithLink(`[file](${href})`);
      await wrapper.setProps({ source: { session: "/one", entryId: "missing" } });
      try {
        await clickFirstLink(wrapper);
        await flushPromises();
        expect(window.pix!.invoke).not.toHaveBeenCalledWith("workspace.read", expect.anything());
        expect(window.pix!.invoke).not.toHaveBeenCalledWith("app.openFileLink", expect.anything());
        expect(useWorkspaceStore().tabs).toHaveLength(0);
      } finally {
        wrapper.unmount();
      }
    },
  );

  it("opens file:// links under the project root as workspace files", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = project;
    const wrapper = await mountWithLink("see [notes](file:///D:/dev/PiX/test/workspace/docs/notes.md)");

    await wrapper.get("a").trigger("click");
    await flushPromises();

    expect(useWorkspaceStore().tabs.map((tab) => tab.path)).toContain("docs/notes.md");
    expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "docs/notes.md" });
    wrapper.unmount();
  });

  it("opens drive-letter links under the project root as workspace files", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = project;
    const wrapper = await mountWithLink("see [example](D:/dev/PiX/test/workspace/src/example.ts)");

    expect(await clickFirstLink(wrapper)).toBe(true);
    await flushPromises();

    expect(useWorkspaceStore().tabs.map((tab) => tab.path)).toContain("src/example.ts");
    expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "src/example.ts" });
    wrapper.unmount();
  });

  it("opens backslash drive-letter links under the project root", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = project;
    const wrapper = await mountWithLink("see [example](D:\\dev\\PiX\\test\\workspace\\src\\example.ts)");

    expect(await clickFirstLink(wrapper)).toBe(true);
    await flushPromises();

    expect(useWorkspaceStore().tabs.map((tab) => tab.path)).toContain("src/example.ts");
    expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "src/example.ts" });
    wrapper.unmount();
  });

  it("opens drive-letter links outside the project root in the Files tool", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = project;
    const wrapper = await mountWithLink("see [qc](D:/project/shuang/QC_overview.png)");

    expect(await clickFirstLink(wrapper)).toBe(true);
    await flushPromises();

    expect(useWorkspaceStore().tabs.map((tab) => tab.path)).toContain("D:/project/shuang/QC_overview.png");
    expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "D:/project/shuang/QC_overview.png" });
    expect(useNoticeStore().notice).toBeUndefined();
    wrapper.unmount();
  });

  it("opens POSIX absolute links under the project root as workspace files", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = macProject;
    const wrapper = await mountWithLink("see [example](/Users/foo/project/src/example.ts)");

    expect(await clickFirstLink(wrapper)).toBe(true);
    await flushPromises();

    expect(useWorkspaceStore().tabs.map((tab) => tab.path)).toContain("src/example.ts");
    expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "src/example.ts" });
    wrapper.unmount();
  });

  it("keeps lone-slash links root-relative on POSIX-style roots", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = macProject;
    const wrapper = await mountWithLink("see [readme](/README.md)");

    await wrapper.get("a").trigger("click");
    await flushPromises();

    expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "README.md" });
    wrapper.unmount();
  });

  it.each([
    [macProject, "[example.ts:12](/Users/foo/project/src/example.ts:12)", "src/example.ts", 12],
    [macProject, "[My Report.md](</Users/foo/project/My Project/My Report.md>)", "My Project/My Report.md", undefined],
    [macProject, "[报告.md:12](</Users/foo/project/My Project/报告.md:12>)", "My Project/报告.md", 12],
    [project, "[example.ts:12](D:/dev/PiX/test/workspace/src/example.ts:12)", "src/example.ts", 12],
    [
      project,
      "[My Report.md:12](<D:/dev/PiX/test/workspace/My Project/My Report.md:12>)",
      "My Project/My Report.md",
      12,
    ],
    [project, "[notes:3](file:///D:/dev/PiX/test/workspace/docs/notes.md:3)", "docs/notes.md", 3],
    [macProject, "[literal colon](/Users/foo/project/notes%3A12)", "notes:12", undefined],
  ])("opens formatted file links: %s %s", async (root, markdown, path, line) => {
    useSettingsStore().settings = settingsWith(true);
    const workspace = useWorkspaceStore();
    workspace.project = root;
    vi.mocked(window.pix!.invoke).mockImplementation(async (route, payload) => {
      if (route === "workspace.read" && (payload as { path: string }).path !== path)
        throw new Error("ENOENT: no such file or directory");
      return {};
    });
    const wrapper = await mountWithLink(markdown);
    try {
      expect(await clickFirstLink(wrapper)).toBe(true);
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path });
      expect(workspace.active?.path).toBe(path);
      expect(workspace.active?.line).toBe(line);
      expect(useLayoutStore().contentSection).toBe("files");
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    ["[report](/Users/foo/project/report:12)", "report:12"],
    ["[report](./report:12)", "report:12"],
    ["[report](file:///Users/foo/project/report:12)", "report:12"],
    ["[report](./:12)", ":12"],
  ])("preserves literal POSIX filenames ending in colon and digits: %s", async (markdown, path) => {
    useSettingsStore().settings = settingsWith(true);
    const workspace = useWorkspaceStore();
    workspace.project = macProject;
    const wrapper = await mountWithLink(markdown);
    try {
      await clickFirstLink(wrapper);
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path });
      expect(window.pix!.invoke).not.toHaveBeenCalledWith("workspace.read", { path: path.replace(/:\d+$/, "") });
      expect(workspace.active?.path).toBe(path);
      expect(workspace.active?.line).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["//server/share/project", "\\\\server\\share\\project"])(
    "resolves line links on Windows UNC projects without probing alternate data streams: %s",
    async (root) => {
      useSettingsStore().settings = settingsWith(true);
      const workspace = useWorkspaceStore();
      workspace.project = { name: "project", path: root };
      const wrapper = await mountWithLink("[example](./src/example.ts:12)");
      try {
        await clickFirstLink(wrapper);
        await flushPromises();
        expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "src/example.ts" });
        expect(window.pix!.invoke).not.toHaveBeenCalledWith("workspace.read", { path: "src/example.ts:12" });
        expect(workspace.active?.line).toBe(12);
      } finally {
        wrapper.unmount();
      }
    },
  );

  it.each(["EACCES: permission denied", "Binary file"])(
    "does not reinterpret an unreadable literal file as a line link: %s",
    async (error) => {
      const layout = useLayoutStore();
      useSettingsStore().settings = settingsWith(true);
      useWorkspaceStore().project = macProject;
      vi.mocked(window.pix!.invoke).mockRejectedValueOnce(new Error(error));
      const wrapper = await mountWithLink("[report](/Users/foo/project/report:12)");
      try {
        await clickFirstLink(wrapper);
        await flushPromises();
        expect(window.pix!.invoke).not.toHaveBeenCalledWith("workspace.read", { path: "report" });
        expect(useWorkspaceStore().tabs).toHaveLength(0);
        // Unreadable for the built-in viewer, but the file exists: the system's
        // default application takes over instead of a "not found" notice.
        expect(window.pix!.invoke).toHaveBeenCalledWith("app.openFileLink", { href: "/Users/foo/project/report:12" });
        expect(useNoticeStore().notice).toBeUndefined();
      } finally {
        wrapper.unmount();
      }
    },
  );

  it.each(["ENOENT", "ENOTDIR"])(
    "does not treat an errno name in a denied filename as the error code: %s",
    async (name) => {
      const layout = useLayoutStore();
      useSettingsStore().settings = settingsWith(true);
      const workspace = useWorkspaceStore();
      workspace.project = macProject;
      vi.mocked(window.pix!.invoke).mockImplementation(async (route, payload) => {
        if (route === "workspace.read" && (payload as { path: string }).path === `${name}:12`)
          throw new Error(`EACCES: permission denied, open '/Users/foo/project/${name}:12'`);
        return {};
      });
      const wrapper = await mountWithLink(`[report](/Users/foo/project/${name}:12)`);
      try {
        await clickFirstLink(wrapper);
        await flushPromises();
        expect(window.pix!.invoke).not.toHaveBeenCalledWith("workspace.read", { path: name });
        expect(workspace.tabs).toHaveLength(0);
        expect(window.pix!.invoke).toHaveBeenCalledWith("app.openFileLink", { href: `/Users/foo/project/${name}:12` });
        expect(useNoticeStore().notice).toBeUndefined();
      } finally {
        wrapper.unmount();
      }
    },
  );

  it.each(["ENOENT", "ENOTDIR"])(
    "resolves a line link only when the errno prefix means the literal file is missing: %s",
    async (code) => {
      const layout = useLayoutStore();
      useSettingsStore().settings = settingsWith(true);
      const workspace = useWorkspaceStore();
      workspace.project = macProject;
      vi.mocked(window.pix!.invoke).mockRejectedValueOnce(
        new Error(`${code}: cannot open '/Users/foo/project/report.ts:12'`),
      );
      const wrapper = await mountWithLink("[report](/Users/foo/project/report.ts:12)");
      try {
        await clickFirstLink(wrapper);
        await flushPromises();
        expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "report.ts:12" });
        expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "report.ts" });
        expect(workspace.active?.path).toBe("report.ts");
        expect(workspace.active?.line).toBe(12);
        expect(useNoticeStore().notice).toBeUndefined();
      } finally {
        wrapper.unmount();
      }
    },
  );

  it("does not resolve an old project's line link against a newly selected project", async () => {
    const layout = useLayoutStore();
    useSettingsStore().settings = settingsWith(true);
    const workspace = useWorkspaceStore();
    workspace.project = macProject;
    let reject!: (error: Error) => void;
    vi.mocked(window.pix!.invoke).mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const wrapper = await mountWithLink("[report](/Users/foo/project/report:12)");
    try {
      await clickFirstLink(wrapper);
      workspace.project = { name: "other", path: "/other" };
      reject(new Error("ENOENT: no such file or directory"));
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledTimes(1);
      expect(workspace.tabs).toHaveLength(0);
      expect(useNoticeStore().notice).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    ["../../outside/report.txt", "../../outside/report.txt"],
    ["./docs/../../../outside/report.txt", "../../outside/report.txt"],
    ["C:/outside/report.txt", "C:/outside/report.txt"],
    ["file:///C:/outside/report.txt", "C:/outside/report.txt"],
    ["%2F%2Fserver/share/report.txt", "//server/share/report.txt"],
    ["/home/dev/report.txt", "/home/dev/report.txt"],
    ["file:///report.txt", "/report.txt"],
  ])("opens outside links in the Files tool: %s", async (href, path) => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = project;
    const wrapper = await mountWithLink(`[report](${href})`);

    expect(await clickFirstLink(wrapper)).toBe(true);
    await flushPromises();

    expect(useWorkspaceStore().tabs.map((tab) => tab.path)).toContain(path);
    expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path });
    expect(useNoticeStore().notice).toBeUndefined();
    wrapper.unmount();
  });

  it("preserves differently cased POSIX directories outside the project", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = { name: "project", path: "/home/dev/Project" };
    const wrapper = await mountWithLink("[report](/home/dev/project/report.txt)");
    try {
      await clickFirstLink(wrapper);
      await flushPromises();
      expect(window.pix!.invoke).toHaveBeenCalledWith("workspace.read", { path: "/home/dev/project/report.txt" });
    } finally {
      wrapper.unmount();
    }
  });

  it("warns when the resolved file does not exist", async () => {
    useSettingsStore().settings = settingsWith(true);
    useWorkspaceStore().project = project;
    const layout = useLayoutStore();
    vi.mocked(window.pix!.invoke).mockImplementation(async (route) => {
      if (route === "workspace.read") throw new Error("not found");
      throw new Error("Path was not found or is inaccessible");
    });
    const wrapper = await mountWithLink("see [ghost](missing.md)");

    await wrapper.get("a").trigger("click");
    await flushPromises();

    expect(useWorkspaceStore().tabs).toHaveLength(0);
    expect(useNoticeStore().notice?.message).toContain("missing.md");
    wrapper.unmount();
  });

  it("handles in-message anchors without touching the app URL", async () => {
    useSettingsStore().settings = settingsWith(true);
    const wrapper = await mountWithLink("jump to [section](#section)");

    expect(await clickFirstLink(wrapper)).toBe(true);
    expect(useWorkspaceStore().tabs).toHaveLength(0);
    expect(useNoticeStore().notice).toBeUndefined();
    expect(window.location.hash).toBe("");
    wrapper.unmount();
  });
});
