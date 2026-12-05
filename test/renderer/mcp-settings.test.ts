import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, it, vi } from "vitest";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import McpPanel from "../../src/renderer/features/settings/McpPanel.vue";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";
import type { McpConfigBundle } from "../../src/shared/mcp";

function bundle(path: string): McpConfigBundle {
  return {
    global: { path: `${path}/agent/mcp.json`, text: '{"mcpServers":{}}', revision: "global" },
    project: { path: `${path}/.pi/mcp.json`, text: '{"mcpServers":{}}', revision: "project" },
    servers: [],
    errors: [],
  };
}

beforeEach(() => {
  vi.mocked(desktop.invoke).mockReset();
});
function panel() {
  const pinia = createPinia();
  setActivePinia(pinia);
  return mount(McpPanel, { global: { plugins: [pinia, i18n] } });
}

it("keeps each scope's draft and disables disk reload when either draft is unsaved", async () => {
  vi.mocked(desktop.invoke).mockResolvedValue(bundle("/first"));
  const wrapper = panel();
  try {
    await flushPromises();
    await wrapper.get("textarea").setValue('{"mcpServers":{"demo":{"command":"node"}}}');
    await wrapper.findAll(".mcp-scopes button")[1]!.trigger("click");
    expect((wrapper.get("textarea").element as HTMLTextAreaElement).value).toBe('{"mcpServers":{}}');
    expect(
      wrapper
        .findAll("button")
        .find((button) => button.text() === "Reload from disk")
        ?.attributes("disabled"),
    ).toBeDefined();
    await wrapper.findAll(".mcp-scopes button")[0]!.trigger("click");
    expect((wrapper.get("textarea").element as HTMLTextAreaElement).value).toContain('"demo"');
  } finally {
    wrapper.unmount();
  }
});

it("ignores a config response from a previously viewed host", async () => {
  let finishFirst: ((value: McpConfigBundle) => void) | undefined;
  vi.mocked(desktop.invoke).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishFirst = resolve;
      }),
  );
  vi.mocked(desktop.invoke).mockResolvedValue(bundle("/second"));
  const wrapper = panel();
  try {
    useWorkspaceStore().project = { name: "second", path: "/second", remote: { kind: "ssh", host: "example" } };
    await flushPromises();
    expect(wrapper.get("label").text()).toContain("/second/");
    finishFirst?.(bundle("/first"));
    await flushPromises();
    expect(wrapper.get("label").text()).toContain("/second/");
    expect(wrapper.text()).not.toContain("/first/");
  } finally {
    wrapper.unmount();
  }
});

it("keeps rejected configuration edits and reports the host error", async () => {
  vi.mocked(desktop.invoke).mockResolvedValue(bundle("/project"));
  const wrapper = panel();
  try {
    await flushPromises();
    await wrapper.get("textarea").setValue("{invalid");
    vi.mocked(desktop.invoke).mockRejectedValue(new Error("MCP config changed on disk"));
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Save configuration")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("changed on disk");
    expect((wrapper.get("textarea").element as HTMLTextAreaElement).value).toBe("{invalid");
  } finally {
    wrapper.unmount();
  }
});

it("supports native-valid server names that match object prototype properties", async () => {
  const data = bundle("/project");
  data.servers = [
    {
      name: "constructor",
      scope: "global",
      source: data.global.path,
      transport: "stdio",
      enabled: true,
      exposure: "codemode",
      oauth: false,
    },
  ];
  vi.mocked(desktop.invoke).mockResolvedValue(data);
  const wrapper = panel();
  try {
    await flushPromises();
    expect(wrapper.get(".mcp-server h3").text()).toBe("constructor");
    expect(wrapper.find(".mcp-server [role=status]").exists()).toBe(false);
    vi.mocked(desktop.invoke).mockResolvedValue({ kind: "connected", tools: [], resources: false });
    await wrapper.get(".mcp-server button").trigger("click");
    await flushPromises();
    expect(wrapper.get(".mcp-server [role=status]").text()).toBe("Connection succeeded");
  } finally {
    wrapper.unmount();
  }
});
