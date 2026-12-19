import { DOMWrapper, mount, flushPromises } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import WslConnectDialog from "../../src/renderer/features/workbench/WslConnectDialog.vue";
import { i18n } from "../../src/renderer/i18n";
const mounted: Array<{ unmount(): void }> = [];
const view = () => new DOMWrapper(document.body);

async function mountDialog(overrides: Record<string, unknown> = {}) {
  const wrapper = mount(WslConnectDialog, {
    attachTo: document.body,
    global: { plugins: [i18n] },
    props: {
      open: true,
      distributions: [],
      sshHosts: ["alpha", "beta", "gamma"],
      directories: [],
      directoryBusy: false,
      busy: false,
      ...overrides,
    },
  });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

describe("remote connect wizard", () => {
  afterEach(async () => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    await flushPromises();
    document.body.replaceChildren();
  });

  async function directoryStep(overrides: Record<string, unknown> = {}) {
    const wrapper = await mountDialog({
      connectedPath: "/old",
      directories: [{ name: "old-child", path: "/old/old-child", kind: "directory" }],
      ...overrides,
    });
    await wrapper.setProps({ connectedPath: "" });
    await wrapper.setProps({ connectedPath: "/old" });
    return wrapper;
  }

  it("hides stale folders immediately and debounces a typed path browse", async () => {
    vi.useFakeTimers();
    const wrapper = await directoryStep();
    const input = view().get("[data-wsl-path]");

    expect(view().find(".remote-folder-list").text()).toContain("old-child");
    await input.setValue("/new");

    expect(view().find(".remote-folder-list").text()).not.toContain("old-child");
    expect(view().get('[data-action="remote-open-folder"]').attributes("disabled")).toBeDefined();
    expect(view().get('[data-action="remote-browse-directory"]').attributes("disabled")).toBeUndefined();
    expect(wrapper.emitted("directoryDraft")?.at(-1)).toEqual(["/new"]);
    expect(wrapper.emitted("browseDirectory")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(399);
    expect(wrapper.emitted("browseDirectory")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(wrapper.emitted("browseDirectory")).toEqual([["/new"]]);
  });

  it("lets Go commit during the debounce window without sending the timer request twice", async () => {
    vi.useFakeTimers();
    const wrapper = await directoryStep();
    await view().get("[data-wsl-path]").setValue("/new");
    const go = view().get('[data-action="remote-browse-directory"]');

    expect(go.attributes("disabled")).toBeUndefined();
    expect(go.text()).toBe(i18n.global.t("common.go"));
    await go.trigger("click");
    expect(wrapper.emitted("browseDirectory")).toEqual([["/new"]]);
    await vi.advanceTimersByTimeAsync(500);
    expect(wrapper.emitted("browseDirectory")).toHaveLength(1);

    await wrapper.setProps({ directoryBusy: true });
    expect(go.attributes("disabled")).toBeDefined();
    expect(go.text()).toContain(i18n.global.t("remote.loading"));
    expect(view().get('[data-action="remote-open-folder"]').attributes("disabled")).toBeDefined();
  });

  it("commits Enter immediately, shows only the matching result, and allows retry after an error", async () => {
    vi.useFakeTimers();
    const wrapper = await directoryStep();
    const input = view().get("[data-wsl-path]");

    await input.setValue("/denied");
    await input.trigger("keydown.enter");
    expect(wrapper.emitted("browseDirectory")).toEqual([["/denied"]]);
    await vi.advanceTimersByTimeAsync(500);
    expect(wrapper.emitted("browseDirectory")).toHaveLength(1);

    await wrapper.setProps({ error: "EACCES: permission denied, scandir '/denied'" });
    expect(view().find(".wsl-dialog-error").text()).toContain("EACCES");
    expect(view().find(".remote-folder-list").text()).not.toContain("old-child");
    await view().get('[data-action="remote-browse-directory"]').trigger("click");
    expect(wrapper.emitted("browseDirectory")).toEqual([["/denied"], ["/denied"]]);

    await wrapper.setProps({
      error: "",
      connectedPath: "/denied",
      directories: [{ name: "current-child", path: "/denied/current-child", kind: "directory" }],
    });
    expect(view().find(".remote-folder-list").text()).toContain("current-child");
    expect(view().get('[data-action="remote-open-folder"]').attributes("disabled")).toBeUndefined();
  });

  it("lets Go recover the last successful path after a failed listing invalidates the root", async () => {
    vi.useFakeTimers();
    const wrapper = await directoryStep();
    const input = view().get("[data-wsl-path]");

    await input.setValue("/missing");
    await input.trigger("keydown.enter");
    await wrapper.setProps({
      connectedPath: "",
      directories: [],
      directoryBusy: false,
      error: "ENOENT: no such file or directory, scandir '/missing'",
    });
    expect(view().find("[data-wsl-path]").exists()).toBe(true);
    expect(view().find(".remote-folder-list").text()).not.toContain("old-child");

    await input.setValue("/old");
    const go = view().get('[data-action="remote-browse-directory"]');
    expect(go.attributes("disabled")).toBeUndefined();
    await go.trigger("click");
    expect(wrapper.emitted("browseDirectory")?.at(-1)).toEqual(["/old"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(wrapper.emitted("browseDirectory")).toHaveLength(2);

    await wrapper.setProps({
      connectedPath: "/old",
      directories: [{ name: "old-child", path: "/old/old-child", kind: "directory" }],
      error: "",
    });
    expect(view().find(".remote-folder-list").text()).toContain("old-child");
    expect(go.attributes("disabled")).toBeDefined();
  });

  it("keeps folder, parent, and open-folder keyboard navigation on the validated path", async () => {
    const wrapper = await directoryStep();
    await view()
      .findAll(".remote-folder-list button")
      .find((button) => button.text().includes("old-child"))!
      .trigger("click");
    expect(wrapper.emitted("browseDirectory")?.at(-1)).toEqual(["/old/old-child"]);

    await wrapper.setProps({ connectedPath: "/old/old-child", directories: [] });
    await view().find(".remote-folder-list button").trigger("click");
    expect(wrapper.emitted("browseDirectory")?.at(-1)).toEqual(["/old"]);

    await wrapper.setProps({ connectedPath: "/old", directories: [] });
    await view().get('[data-action="remote-open-folder"]').trigger("click");
    expect(wrapper.emitted("openDirectory")?.at(-1)).toEqual(["/old"]);
  });

  it("shows actual connection stages and allows cancellation while busy", async () => {
    const wrapper = await mountDialog();
    await view().find('[data-action="remote-next"]').trigger("click");
    await view().find("#remote-ssh-host").setValue("alpha");
    await view().find('[data-action="wsl-submit"]').trigger("click");
    await wrapper.setProps({ busy: true, stages: ["checking", "install"] });
    const log = view().get(".remote-stage-log");
    expect(log.text()).toContain(i18n.global.t("remote.stages.install"));
    expect(log.attributes("aria-label")).toBe(i18n.global.t("remote.connectionProgress"));
    expect(view().find('[data-action="wsl-close"]').attributes("disabled")).toBeUndefined();
    await view().find('[data-action="remote-cancel"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });
  it("advances from step 1 to step 2 and renders the ssh placeholder with a literal @", async () => {
    await mountDialog();
    await view().find('[data-action="remote-next"]').trigger("click");

    expect(view().find("h2").text()).toBe(i18n.global.t("remote.title2", { mode: "SSH" }));
    const placeholder = view().find("#remote-ssh-host").attributes("placeholder");
    expect(placeholder).toContain("user@server");
  });

  it("shows a checking hint instead of claiming no hosts while detection is in flight", async () => {
    const wrapper = await mountDialog({ sshHosts: [], sshLoading: true });
    await view().find('[data-action="remote-next"]').trigger("click");

    expect(view().find(".remote-config small").text()).toBe(i18n.global.t("remote.sshChecking"));

    await wrapper.setProps({ sshHosts: ["alpha"], sshLoading: false });
    expect(view().find(".remote-config small").text()).toBe(i18n.global.t("remote.sshHostsDetected"));
  });

  it("emits probeWsl only when the WSL branch is chosen", async () => {
    const wrapper = await mountDialog();

    expect(wrapper.emitted("probeWsl")).toBeUndefined();
    await view().find('[data-action="remote-method-wsl"]').trigger("click");
    expect(wrapper.emitted("probeWsl")).toHaveLength(1);
  });

  it("shows a detecting hint until the distribution home is resolved", async () => {
    const wrapper = await mountDialog({
      distributions: [{ name: "Ubuntu", home: "" }],
    });
    await view().find('[data-action="remote-method-wsl"]').trigger("click");
    await view().find('[data-action="remote-next"]').trigger("click");

    expect(view().find("[data-wsl-distro]").exists()).toBe(true);
    expect(view().find(".remote-config small").text()).toBe(i18n.global.t("remote.detectingHome"));

    await wrapper.setProps({ distributions: [{ name: "Ubuntu", home: "/home/dev" }] });
    expect(view().find(".remote-config small").text()).toBe(
      i18n.global.t("remote.initialDirectory", { path: "/home/dev" }),
    );
  });
});
