import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { toRaw } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ProviderBalances from "../../src/renderer/features/settings/ProviderBalances.vue";
import UsagePanel from "../../src/renderer/features/settings/UsagePanel.vue";
import UsageSettingsPanel from "../../src/renderer/features/settings/UsageSettingsPanel.vue";
import { useSettingsStore } from "../../src/renderer/stores/settings";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import { applyDiff } from "../../src/renderer/lib/settings-diff";
import type { SettingsBundle } from "../../src/shared/types";
import type { ProviderBalance } from "../../src/shared/provider-balances";
import { aggregateUsage, type UsageOverview, type UsageSessionInput } from "../../src/shared/usage";

enableAutoUnmount(afterEach);
const card = (provider: string, remaining = 12): ProviderBalance => ({
  provider,
  name: provider,
  amounts: [{ currency: "USD", remaining }],
  updatedAt: "2026-10-30T09:00:00Z",
});
const query = { url: "https://relay.example/balance", path: "data.balance", currency: "USD", multiplier: 1 };
const render = () => mount(ProviderBalances, { global: { plugins: [i18n] } });
beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = "en";
  useSettingsStore().settings = { app: { usage: { unbilledProviders: ["coding"] } } } as SettingsBundle;
  vi.mocked(desktop.invoke)
    .mockReset()
    .mockResolvedValue([card("one"), card("two")]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("shows balance currencies, stale timestamps and unsupported providers separately from estimated spend", async () => {
  vi.mocked(desktop.invoke).mockResolvedValue([
    { ...card("one", -1), stale: true, error: "rateLimited" },
    { provider: "coding", name: "Coding plan", amounts: [], error: "unsupported" },
  ]);
  const wrapper = render();
  await flushPromises();
  expect(wrapper.get('[data-balance-provider="one"]').text()).toContain("last successful reading");
  expect(wrapper.get('[data-balance-provider="one"] time').attributes("datetime")).toBe("2026-10-30T09:00:00Z");
  expect(wrapper.get(".balance-amount").classes()).toContain("depleted");
  expect(wrapper.get('[data-balance-provider="coding"]').text()).toContain("Automatic balance queries are unavailable");
  expect(wrapper.get('[data-balance-provider="coding"]').find(".balance-amount").exists()).toBe(false);
});

it("refreshes one provider without replacing another provider's card", async () => {
  const wrapper = render();
  await flushPromises();
  vi.mocked(desktop.invoke).mockResolvedValue([card("one", 8)]);
  await wrapper.get('[data-balance-refresh="one"]').trigger("click");
  await flushPromises();
  expect(desktop.invoke).toHaveBeenLastCalledWith("usage.balances", { provider: "one", refresh: true });
  expect(wrapper.get('[data-balance-provider="one"] .balance-amount').text()).toContain("8.00");
  expect(wrapper.get('[data-balance-provider="two"] .balance-amount').text()).toContain("12.00");
});

it("removes a logged-out provider when its card refresh returns no configured account", async () => {
  const wrapper = render();
  await flushPromises();
  vi.mocked(desktop.invoke).mockResolvedValue([]);
  await wrapper.get('[data-balance-refresh="one"]').trigger("click");
  await flushPromises();
  expect(wrapper.find('[data-balance-provider="one"]').exists()).toBe(false);
  expect(wrapper.get('[data-balance-provider="two"] .balance-amount').text()).toContain("12.00");
});

it("keeps displayed readings when the list refresh fails", async () => {
  const wrapper = render();
  await flushPromises();
  vi.mocked(desktop.invoke).mockRejectedValue(new Error("transport unavailable"));
  await wrapper.get("[data-balance-refresh-all]").trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("Could not load");
  expect(wrapper.findAll("[data-balance-provider]")).toHaveLength(2);
  vi.mocked(desktop.invoke).mockResolvedValue([card("one", 8)]);
  await wrapper.get('[data-balance-refresh="one"]').trigger("click");
  await flushPromises();
  expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  expect(wrapper.get('[data-balance-provider="one"] .balance-amount').text()).toContain("8.00");
});

it("saves plain query settings, resets only the selected query and keeps billing preferences", async () => {
  useSettingsStore().settings!.app.usage!.balanceQueries = {
    one: query,
    two: { ...query, url: "https://other.example/balance" },
  };
  const save = vi.spyOn(useSettingsStore(), "update").mockImplementation(async (_scope, patch) => {
    structuredClone(patch);
    const next = structuredClone(toRaw(useSettingsStore().settings!));
    applyDiff(next.app as unknown as Record<string, unknown>, patch);
    useSettingsStore().settings = next;
  });
  const wrapper = render();
  await flushPromises();
  await wrapper.get('[data-balance-configure="one"]').trigger("click");
  await wrapper.get("[data-balance-path]").setValue("data.total_available");
  await wrapper.get("[data-balance-multiplier]").setValue("0.000002");
  await wrapper.get("[data-balance-form]").trigger("submit");
  await flushPromises();
  expect(save).toHaveBeenLastCalledWith("app", {
    usage: {
      balanceQueries: {
        one: { ...query, path: "data.total_available", multiplier: 0.000002 },
      },
    },
  });
  expect(useSettingsStore().settings!.app.usage!.unbilledProviders).toEqual(["coding"]);
  expect(useSettingsStore().settings!.app.usage!.balanceQueries!.two).toEqual({
    ...query,
    url: "https://other.example/balance",
  });
  await wrapper.get('[data-balance-configure="one"]').trigger("click");
  await wrapper.get("[data-balance-reset]").trigger("click");
  await flushPromises();
  expect(save).toHaveBeenLastCalledWith("app", { usage: { balanceQueries: { one: null } } });
  expect(useSettingsStore().settings!.app.usage!.balanceQueries).toEqual({
    two: { ...query, url: "https://other.example/balance" },
  });
});

it("rejects invalid query fields without saving and retains the form on a save failure", async () => {
  const save = vi.spyOn(useSettingsStore(), "update").mockRejectedValue(new Error("save failed"));
  const wrapper = render();
  await flushPromises();
  await wrapper.get('[data-balance-configure="one"]').trigger("click");
  await wrapper.get("[data-balance-url]").setValue(query.url);
  await wrapper.get("[data-balance-path]").setValue("data.__proto__.balance");
  await wrapper.get("[data-balance-form]").trigger("submit");
  await flushPromises();
  expect(save).not.toHaveBeenCalled();
  expect(wrapper.get('[role="alert"]').text()).toContain("Check the HTTP(S)");
  await wrapper.get("[data-balance-path]").setValue(query.path);
  await wrapper.get("[data-balance-form]").trigger("submit");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("Could not save");
  expect(wrapper.find("[data-balance-form]").exists()).toBe(true);
});

it("refreshes while visible, pauses while hidden and clears its timer on unmount", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const wrapper = render();
  await flushPromises();
  expect(desktop.invoke).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  await flushPromises();
  expect(desktop.invoke).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue("hidden");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(desktop.invoke).toHaveBeenCalledTimes(2);
  wrapper.unmount();
  visibility.mockReturnValue("visible");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(desktop.invoke).toHaveBeenCalledTimes(2);
});

it("ignores an old list response after query settings change", async () => {
  let old!: (value: ProviderBalance[]) => void;
  vi.mocked(desktop.invoke).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        old = resolve;
      }),
  );
  const wrapper = render();
  useSettingsStore().settings!.app.usage!.balanceQueries = { one: query };
  await flushPromises();
  old([card("outdated")]);
  await flushPromises();
  expect(wrapper.find('[data-balance-provider="outdated"]').exists()).toBe(false);
  expect(wrapper.find('[data-balance-provider="one"]').exists()).toBe(true);
});

it("separates statistics and balances, retains edits and filters, and pauses polling on the other tab", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.mocked(desktop.invoke).mockImplementation(async (route) =>
    route === "usage.overview" ? overview(2) : [card("one")],
  );
  const wrapper = mount(UsageSettingsPanel, { attachTo: document.body, global: { plugins: [i18n] } });
  await flushPromises();
  const balanceReads = () =>
    vi.mocked(desktop.invoke).mock.calls.filter(([route]) => route === "usage.balances").length;
  const switchTab = async (name: string) => {
    await wrapper.get(`[data-usage-tab="${name}"]`).trigger("mousedown", { button: 0, ctrlKey: false });
    await flushPromises();
    for (const panel of wrapper.findAll("[data-usage-panel]"))
      expect(panel.isVisible()).toBe(panel.attributes("data-usage-panel") === name);
  };
  expect(wrapper.get('[data-usage-tab="statistics"]').attributes("aria-selected")).toBe("true");
  expect(balanceReads()).toBe(0);
  await wrapper.get('[data-usage-range="today"]').trigger("click");
  await flushPromises();
  await switchTab("balances");
  expect(balanceReads()).toBe(1);
  await wrapper.get('[data-balance-configure="one"]').trigger("click");
  await wrapper.get("[data-balance-url]").setValue("https://relay.example/unsaved");
  await switchTab("statistics");
  expect(wrapper.get('[data-usage-range="today"]').attributes("aria-checked")).toBe("true");
  await vi.advanceTimersByTimeAsync(60_000);
  await flushPromises();
  expect(balanceReads()).toBe(1);
  await switchTab("balances");
  expect(balanceReads()).toBe(2);
  expect(wrapper.get<HTMLInputElement>("[data-balance-url]").element.value).toBe("https://relay.example/unsaved");
});

const overview = (cost: number, agents: UsageOverview["agents"] = []): UsageOverview => ({
  generatedAt: "",
  range: "today",
  sessionCount: 1,
  totals: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost },
  today: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost },
  estimatedCost: 0,
  days: [],
  models: [],
  projects: [],
  agents,
  sessions: [],
  summaries: {
    requests: 0,
    unavailable: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    estimatedCost: 0,
    records: [],
  },
});

it("keeps the newest usage period when earlier reads finish late", async () => {
  const pending: Array<(value: UsageOverview) => void> = [];
  vi.mocked(desktop.invoke).mockImplementation(
    () =>
      new Promise((resolve) => {
        pending.push(resolve);
      }),
  );
  const wrapper = mount(UsagePanel, { global: { plugins: [i18n] } });
  await wrapper.get('[data-usage-range="today"]').trigger("click");
  pending[1]!(overview(2));
  await flushPromises();
  pending[0]!(overview(99));
  await flushPromises();
  expect(wrapper.get(".usage-card-cost strong").text()).toBe("$2.00");
});

it("compares agents compactly and expands exact token details on demand", async () => {
  vi.mocked(desktop.invoke).mockImplementation(async (route) =>
    route === "usage.overview"
      ? overview(1.25, [
          {
            agent: "pixie",
            sessions: 2,
            usage: { input: 30, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0.25 },
            estimatedCost: 0,
          },
          {
            agent: "canvas",
            sessions: 1,
            usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: 1 },
            estimatedCost: 0,
          },
        ])
      : [],
  );
  const wrapper = mount(UsagePanel, { global: { plugins: [i18n] } });
  await flushPromises();
  const rows = wrapper.findAll("[data-usage-agent]");
  expect(rows).toHaveLength(2);
  expect(rows[0]!.attributes("data-usage-agent")).toBe("canvas");
  expect(rows[0]!.text()).toContain("Canvas agents");
  expect(rows[0]!.text()).toContain("$1.00");
  expect(rows[1]!.text()).toContain("Pixie");
  expect(rows[1]!.text()).toContain("$0.2500");
  // Totals stay the sum of both agents.
  expect(wrapper.get(".usage-card-cost strong").text()).toBe("$1.25");
  expect(wrapper.find(".usage-agent-details").exists()).toBe(false);
  await wrapper.get('[data-agent-toggle="canvas"]').trigger("click");
  expect(wrapper.get('[data-agent-toggle="canvas"]').attributes("aria-expanded")).toBe("true");
  expect(wrapper.get(".usage-agent-details").text()).toContain("100");
  await wrapper.get('[data-agent-toggle="pixie"]').trigger("click");
  expect(wrapper.get('[data-agent-toggle="canvas"]').attributes("aria-expanded")).toBe("false");
  expect(wrapper.get(".usage-agent-details").text()).toContain("30");
});

it("keeps all sources visible when Pixie has no usage", async () => {
  vi.mocked(desktop.invoke).mockImplementation(async (route) =>
    route === "usage.overview"
      ? overview(1, [
          {
            agent: "pixie",
            sessions: 0,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
            estimatedCost: 0,
          },
          {
            agent: "canvas",
            sessions: 1,
            usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: 1 },
            estimatedCost: 0,
          },
        ])
      : [],
  );
  const wrapper = mount(UsagePanel, { global: { plugins: [i18n] } });
  await flushPromises();
  expect(wrapper.findAll("[data-usage-agent]")).toHaveLength(2);
  expect(wrapper.get('[data-usage-agent="pixie"]').text()).toContain("$0");
});

it("shows summary request status and unavailable usage without presenting it as free", async () => {
  const data = overview(0);
  data.sessionCount = 0;
  data.summaries = {
    ...data.summaries,
    requests: 12,
    unavailable: 12,
    records: Array.from({ length: 12 }, (_, i) => ({
      id: String(i),
      timestamp: "2026-11-17T10:00:00Z",
      sessionPath: "/project/session.jsonl",
      sessionName: "Fix login",
      model: "test/summary",
      scope: "session",
      status: "aborted",
      reported: false,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      estimatedCost: 0,
    })),
  };
  vi.mocked(desktop.invoke).mockResolvedValue(data);
  const wrapper = mount(UsagePanel, { global: { plugins: [i18n] } });
  await flushPromises();
  expect(wrapper.find("[data-summary-history]").exists()).toBe(false);
  await wrapper.get('[data-usage-detail="summaries"]').trigger("click");
  expect(wrapper.findAll("[data-summary-record]")).toHaveLength(10);
  expect(wrapper.get("[data-summary-history]").text()).toContain("Usage not reported");
  expect(wrapper.get("[data-summary-record]").text()).toContain("Cancelled");
  expect(wrapper.get("[data-summary-record]").text()).not.toContain("$0");
  expect(wrapper.text()).not.toContain("No recorded usage yet");
  expect(wrapper.get("[data-summary-cost]").text()).toBe("—");
  expect(wrapper.get("[data-summary-history]").text()).toContain("Included in agent usage");
  await wrapper.get("[data-summary-next]").trigger("click");
  expect(wrapper.findAll("[data-summary-record]")).toHaveLength(2);
  expect(wrapper.get("[data-summary-next]").attributes("disabled")).toBeDefined();
  await wrapper.get("[data-summary-search]").setValue("nonexistent");
  expect(wrapper.findAll("[data-summary-record]")).toHaveLength(0);
  expect(wrapper.get("[data-summary-prev]").attributes("disabled")).toBeDefined();
  await wrapper.get("[data-summary-clear]").trigger("click");
  await wrapper.get("[data-summary-status]").setValue("completed");
  expect(wrapper.text()).toContain("No matching records");
  await wrapper.get("[data-summary-status]").setValue("unreported");
  expect(wrapper.findAll("[data-summary-record]")).toHaveLength(10);
  await wrapper.get("[data-summary-record] button").trigger("click");
  expect(wrapper.get(".usage-record-expanded").text()).toContain("/project/session.jsonl");
  expect(wrapper.get(".usage-record-expanded").text()).toContain("Cache read");
});

it("switches the trend metric and supports keyboard navigation of days and detail tabs", async () => {
  const data = overview(1);
  data.days = [
    { day: "2026-11-16", cost: 0.25, estimatedCost: 0, tokens: 200 },
    { day: "2026-11-17", cost: 0.75, estimatedCost: 0, tokens: 300 },
  ];
  vi.mocked(desktop.invoke).mockResolvedValue(data);
  const wrapper = mount(UsagePanel, { attachTo: document.body, global: { plugins: [i18n] } });
  await flushPromises();
  await wrapper.get('[data-trend-metric="tokens"]').trigger("click");
  expect(wrapper.get(".usage-trend-readout strong").text()).toBe("300");
  await wrapper.get('[data-usage-day="2026-11-17"]').trigger("keydown", { key: "ArrowLeft" });
  expect(wrapper.get(".usage-trend-readout strong").text()).toBe("200");
  await wrapper.get('[data-usage-detail="models"]').trigger("click");
  wrapper.get<HTMLButtonElement>('[data-usage-detail="models"]').element.focus();
  await wrapper.get('[data-usage-detail="models"]').trigger("keydown", { key: "ArrowRight" });
  await vi.waitFor(() =>
    expect(wrapper.get('[data-usage-detail="summaries"]').attributes("aria-selected")).toBe("true"),
  );
  await wrapper.get('[data-usage-detail="projects"]').trigger("click");
  expect(wrapper.get('[data-usage-detail="projects"]').attributes("aria-selected")).toBe("true");
  expect(wrapper.find('[data-usage-detail="sessions"]').exists()).toBe(true);
  expect(wrapper.get("[role=tabpanel]").attributes("aria-labelledby")).toBe(
    wrapper.get('[data-usage-detail="projects"]').attributes("id"),
  );
  wrapper.unmount();
});

it("combines project/session/source filters, retains source on drilldown, and clears an incompatible session", async () => {
  const data = overview(1);
  data.choices = {
    projects: [
      { id: "p1", name: "One", path: "/one" },
      { id: "p2", name: "Two", path: "/two" },
    ],
    sessions: [
      { key: "s1", name: "First", path: "/one/session", projectId: "p1" },
      { key: "s2", name: "Second", path: "/two/session", projectId: "p2" },
    ],
  };
  data.projects = [{ ...data.choices.projects[0]!, sessions: 1, usage: data.totals, estimatedCost: 0 }];
  data.sessions = [
    {
      key: "s1",
      id: "same",
      name: "First",
      path: "/one/session",
      firstMessage: "Prompt",
      modified: "",
      messageCount: 2,
      usage: data.totals,
      estimatedCost: 0,
      project: data.choices.projects[0],
    },
  ];
  vi.mocked(desktop.invoke).mockResolvedValue(data);
  const wrapper = mount(UsagePanel, { global: { plugins: [i18n] } });
  await flushPromises();
  await wrapper.get("[data-usage-source]").setValue("summary");
  await flushPromises();
  expect(desktop.invoke).toHaveBeenLastCalledWith("usage.overview", { range: "30d", scope: "all", source: "summary" });
  await wrapper.get('[data-usage-project-row="p1"]').trigger("click");
  await flushPromises();
  expect(wrapper.get('[data-usage-detail="sessions"]').attributes("aria-selected")).toBe("true");
  expect(wrapper.findAll("[data-usage-session] option")).toHaveLength(2);
  await wrapper.get('[data-usage-session-row="s1"]').trigger("click");
  await flushPromises();
  expect(desktop.invoke).toHaveBeenLastCalledWith("usage.overview", {
    range: "30d",
    scope: "all",
    source: "summary",
    projectId: "p1",
    sessionKey: "s1",
  });
  await wrapper.get("[data-usage-project]").setValue("p2");
  await flushPromises();
  expect(desktop.invoke).toHaveBeenLastCalledWith("usage.overview", {
    range: "30d",
    scope: "all",
    source: "summary",
    projectId: "p2",
  });
  expect(wrapper.get<HTMLSelectElement>("[data-usage-session]").element.value).toBe("");
  await wrapper.get("[data-usage-reset]").trigger("click");
  await flushPromises();
  expect(desktop.invoke).toHaveBeenLastCalledWith("usage.overview", { range: "30d", scope: "all", source: "all" });
});

it("validates custom dates before querying and preserves other filters", async () => {
  vi.mocked(desktop.invoke).mockResolvedValue(overview(1));
  const wrapper = mount(UsagePanel, { global: { plugins: [i18n] } });
  await flushPromises();
  await wrapper.get("[data-usage-source]").setValue("summary");
  await flushPromises();
  await wrapper.get('[data-usage-range="custom"]').trigger("click");
  await flushPromises();
  await wrapper.get("[data-usage-from]").setValue("2026-01-01");
  await wrapper.get("[data-usage-to]").setValue("2026-01-31");
  await flushPromises();
  expect(desktop.invoke).toHaveBeenLastCalledWith("usage.overview", {
    range: "custom",
    scope: "all",
    source: "summary",
    from: "2026-01-01",
    to: "2026-01-31",
  });
  vi.mocked(desktop.invoke).mockClear();
  await wrapper.get("[data-usage-from]").setValue("2026-02-01");
  await flushPromises();
  expect(desktop.invoke).not.toHaveBeenCalled();
  expect(wrapper.find('[role="alert"]').exists()).toBe(true);
  expect(wrapper.find(".usage-card-cost").exists()).toBe(false);
});

it("presents Memory alongside Canvas and Pixie with filtering and exact details", async () => {
  const data = overview(1);
  data.summaries = {
    requests: 2,
    unavailable: 0,
    usage: { input: 20, output: 10, cacheRead: 5, cacheWrite: 0, cost: 0.3 },
    estimatedCost: 0,
    records: [],
  };
  vi.mocked(desktop.invoke).mockResolvedValue(data);
  const wrapper = mount(UsagePanel, { global: { plugins: [i18n] } });
  await flushPromises();
  expect(wrapper.findAll("[data-usage-source-row]")).toHaveLength(3);
  expect(wrapper.get('[data-usage-source-row="summary"]').text()).toContain("Memory");
  expect(wrapper.get('[data-usage-source-row="summary"]').text()).toContain("$0.3000");
  await wrapper.get('[data-agent-toggle="summary"]').trigger("click");
  expect(wrapper.get(".usage-agent-details").text()).toContain("20");
  expect(wrapper.get(".usage-agent-details").text()).toContain("Cache read");
  await wrapper.get('[data-usage-source-select="summary"]').trigger("click");
  await flushPromises();
  expect(desktop.invoke).toHaveBeenLastCalledWith("usage.overview", { range: "30d", scope: "all", source: "summary" });
  expect(wrapper.get<HTMLSelectElement>("[data-usage-source]").element.value).toBe("summary");
  expect(wrapper.get('[data-usage-source-select="summary"]').attributes("aria-pressed")).toBe("true");
  await wrapper.get('[data-usage-source-select="summary"]').trigger("click");
  await flushPromises();
  expect(wrapper.get<HTMLSelectElement>("[data-usage-source]").element.value).toBe("all");
});

it("shows unavailable Memory consistently in totals, trend and grouped details", async () => {
  const timestamp = new Date().toISOString();
  const input: UsageSessionInput = {
    id: "unknown",
    path: "/project/unknown.jsonl",
    name: "Unknown",
    created: timestamp,
    modified: timestamp,
    messageCount: 0,
    firstMessage: "",
    project: { id: "p1", path: "/project", name: "Project" },
    records: [
      {
        timestamp,
        model: "test/memory",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        summary: { scope: "session", status: "aborted", reported: false },
      },
    ],
  };
  vi.mocked(desktop.invoke).mockResolvedValue(aggregateUsage([input], "today"));
  const wrapper = mount(UsagePanel, { global: { plugins: [i18n] } });
  await flushPromises();
  await wrapper.get("[data-usage-source]").setValue("summary");
  await flushPromises();
  expect(wrapper.get(".usage-card-cost strong").text()).toBe("—");
  expect(wrapper.get(".usage-card-cost b").text()).toBe("—");
  expect(wrapper.findAll(".usage-total-metrics dd").map((cell) => cell.text())).toEqual(["—", "—", "—", "—"]);
  expect(wrapper.get("[data-usage-unavailable]").text()).toContain("1 requests");
  expect(wrapper.get(".usage-trend-readout strong").text()).toBe("—");
  expect(wrapper.find("[data-slot=chart]").exists()).toBe(false);
  expect(wrapper.get('[data-usage-source-row="canvas"] .usage-agent-amount strong').text()).toBe("—");
  expect(wrapper.get('[data-usage-source-row="summary"] .usage-agent-amount strong').text()).toBe("—");
  for (const tab of ["projects", "sessions", "models"]) {
    await wrapper.get(`[data-usage-detail="${tab}"]`).trigger("click");
    expect(wrapper.get(".usage-detail-panel tbody tr").text()).not.toContain("$0");
    expect(wrapper.get(".usage-detail-panel tbody tr").text()).toContain("—");
  }
  input.records[0]!.summary!.reported = true;
  vi.mocked(desktop.invoke).mockResolvedValue(aggregateUsage([input], "today"));
  await wrapper.get('[data-action="usage-refresh"]').trigger("click");
  await flushPromises();
  expect(wrapper.get(".usage-card-cost strong").text()).toBe("$0");
  expect(wrapper.find("[data-usage-unavailable]").exists()).toBe(false);
});

it("clears table searches and Memory status along with global filters", async () => {
  const data = overview(1);
  data.sessions = [
    {
      key: "one",
      id: "one",
      path: "/one.jsonl",
      name: "One",
      firstMessage: "Hello",
      modified: "",
      messageCount: 1,
      usage: data.totals,
      estimatedCost: 0,
    },
  ];
  data.summaries = {
    ...data.summaries,
    requests: 1,
    records: [
      {
        id: "memory",
        timestamp: new Date().toISOString(),
        sessionPath: "/one.jsonl",
        sessionName: "One",
        model: "test/memory",
        scope: "session",
        status: "completed",
        reported: true,
        usage: data.totals,
        estimatedCost: 0,
      },
    ],
  };
  vi.mocked(desktop.invoke).mockResolvedValue(data);
  const wrapper = mount(UsagePanel, { global: { plugins: [i18n] } });
  await flushPromises();
  await wrapper.get('[data-usage-detail="sessions"]').trigger("click");
  await wrapper.get("[data-usage-session-search]").setValue("nonexistent");
  expect(wrapper.findAll("[data-usage-session-row]")).toHaveLength(0);
  await wrapper.get('[data-usage-detail="summaries"]').trigger("click");
  await wrapper.get("[data-summary-search]").setValue("nonexistent");
  await wrapper.get("[data-summary-status]").setValue("aborted");
  expect(wrapper.findAll("[data-summary-record]")).toHaveLength(0);
  await wrapper.get("[data-usage-reset]").trigger("click");
  await flushPromises();
  expect(wrapper.get<HTMLInputElement>("[data-summary-search]").element.value).toBe("");
  expect(wrapper.get<HTMLSelectElement>("[data-summary-status]").element.value).toBe("all");
  expect(wrapper.findAll("[data-summary-record]")).toHaveLength(1);
  await wrapper.get('[data-usage-detail="sessions"]').trigger("click");
  expect(wrapper.get<HTMLInputElement>("[data-usage-session-search]").element.value).toBe("");
  expect(wrapper.findAll("[data-usage-session-row]")).toHaveLength(1);
});
