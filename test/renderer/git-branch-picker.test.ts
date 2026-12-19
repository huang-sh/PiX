import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import GitBranchPicker from "../../src/renderer/components/GitBranchPicker.vue";
import BranchContextPanel from "../../src/renderer/features/branch-context/BranchContextPanel.vue";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import { useWorkspaceStore } from "../../src/renderer/stores/workspace";
import { useSessionStore } from "../../src/renderer/stores/session";
import { useNoticeStore } from "../../src/renderer/stores/notice";
import { projectSession } from "../../src/shared/session";
import type { FileDocument, GitStatus, RuntimeState, SessionSnapshot, SessionSummary } from "../../src/shared/types";

const git: GitStatus = { available: true, branch: "main", changes: [], ahead: 0, behind: 0, clean: true };
const summary: SessionSummary = {
  id: "fixture",
  path: "fixture",
  cwd: "/repo",
  created: "1",
  modified: "1",
  messageCount: 0,
  firstMessage: "",
};
const documentFile = (content: string): FileDocument => ({
  path: "file.txt",
  name: "file.txt",
  language: "text",
  content,
  readonly: false,
  truncated: false,
});
const runtime = (isStreaming = false): RuntimeState => ({
  available: true,
  model: null,
  thinkingLevel: "off",
  availableThinkingLevels: ["off"],
  isStreaming,
  isCompacting: false,
  isRetrying: false,
  autoCompactionEnabled: false,
  autoRetryEnabled: false,
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  pendingMessageCount: 0,
});
const calls: Array<{ route: string; payload: unknown }> = [];
const wrappers: VueWrapper[] = [];
const containers: HTMLElement[] = [];
let names: () => Promise<string[]>;
let status: () => Promise<GitStatus>;
let checkout: (input: unknown) => Promise<GitStatus>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function required(selector: string): HTMLElement {
  const element = document.querySelector(selector);
  if (!(element instanceof HTMLElement)) throw new Error(`Required target absent: ${selector}`);
  return element;
}
const menu = () => document.querySelector('[role="menu"]');
const branchNames = () =>
  Array.from(document.querySelectorAll("[data-git-branch]"), (e) => e.getAttribute("data-git-branch"));
const routed = (route: string) => calls.filter((call) => call.route === route);
function fixture(panel = false) {
  const element = document.createElement("div");
  document.body.append(element);
  containers.push(element);
  const wrapper = panel
    ? mount(BranchContextPanel, {
        attachTo: element,
        global: { plugins: [i18n], stubs: { PromptComposer: true, MarkdownRenderer: true } },
      })
    : mount(GitBranchPicker, { attachTo: element, global: { plugins: [i18n] } });
  wrappers.push(wrapper);
  return wrapper;
}
async function toggle(w: VueWrapper) {
  await w.get(".git-branch-picker").trigger("click");
  await flushPromises();
}
async function choose(branch = "feature/Next") {
  required(`[data-git-branch="${branch}"]`).click();
  await flushPromises();
}
beforeEach(() => {
  vi.restoreAllMocks();
  setActivePinia(createPinia());
  i18n.global.locale.value = "en";
  calls.length = 0;
  const workspace = useWorkspaceStore();
  workspace.hydrate({ name: "repo", path: "/repo" });
  workspace.git = { ...git };
  names = async () => ["main", "feature/Next"];
  status = async () => ({ ...git });
  checkout = async (input: unknown) => {
    if (!input || typeof input !== "object" || !("branch" in input) || typeof input.branch !== "string")
      throw new Error("Invalid mock checkout payload");
    return { ...git, branch: input.branch };
  };
  vi.spyOn(desktop, "invoke").mockImplementation(async (route: string, payload: unknown) => {
    calls.push({ route, payload: structuredClone(payload) });
    if (route === "git.branches") return names();
    if (route === "git.status") return status();
    if (route === "git.switch") return checkout(payload);
    if (route === "workspace.tree") return [];
    if (route === "workspace.read") return documentFile("new branch");
    throw new Error(`Unconfigured fixture route: ${route}`);
  });
});
afterEach(() => {
  for (const w of wrappers.splice(0)) w.unmount();
  for (const e of containers.splice(0)) e.remove();
  i18n.global.locale.value = "en";
});

it("starts closed, never loads without a usable project, and loads exactly once per open", async () => {
  const workspace = useWorkspaceStore();
  workspace.hydrate(null);
  const w = fixture();
  expect(w.find("button").exists()).toBe(false);
  expect(calls).toEqual([]);
  workspace.hydrate({ name: "repo", path: "/repo" });
  await flushPromises();
  expect(w.find("button").exists()).toBe(false);
  workspace.git = { ...git };
  await flushPromises();
  expect(menu()).toBeNull();
  expect(calls).toEqual([]);
  await toggle(w);
  expect(routed("git.branches")).toEqual([{ route: "git.branches", payload: undefined }]);
  expect(routed("git.status")).toEqual([{ route: "git.status", payload: undefined }]);
  await toggle(w);
  expect(menu()).toBeNull();
  expect(routed("git.branches")).toHaveLength(1);
  await toggle(w);
  expect(routed("git.branches")).toHaveLength(2);
  expect(routed("git.status")).toHaveLength(2);
});
it("keeps the original trigger label, HEAD fallback, hint, summary and full branch identities", async () => {
  const workspace = useWorkspaceStore();
  workspace.git.branch = "";
  const w = fixture();
  expect(w.get("button").attributes("aria-label")).toBe(i18n.global.t("tools.gitSwitch"));
  expect(w.get("button").text()).toContain("HEAD");
  expect(w.get("button").attributes("aria-description")).toBe(i18n.global.t("tools.gitSwitchHint", { branch: "" }));
  await toggle(w);
  expect(branchNames()).toEqual(["main", "feature/Next"]);
  expect(menu()?.textContent).toContain(i18n.global.t("tools.gitSwitchScope"));
  expect(required('[data-git-branch="feature/Next"]').getAttribute("aria-description")).toBe("feature/Next");
  expect(routed("git.switch")).toHaveLength(0);
});
it("keeps loading until both branch and status requests settle", async () => {
  const a = deferred<string[]>(),
    b = deferred<GitStatus>();
  names = () => a.promise;
  status = () => b.promise;
  const w = fixture();
  await toggle(w);
  expect(menu()?.textContent).toContain(i18n.global.t("tools.gitLoading"));
  expect(branchNames()).toEqual([]);
  a.resolve(["main", "feature/Next"]);
  await flushPromises();
  expect(branchNames()).toEqual([]);
  expect(menu()?.textContent).toContain(i18n.global.t("tools.gitLoading"));
  b.resolve(git);
  await flushPromises();
  expect(branchNames()).toEqual(["main", "feature/Next"]);
  expect(menu()?.textContent).not.toContain(i18n.global.t("tools.gitLoading"));
});
it("shows empty results, then reloads fresh data on reopen", async () => {
  names = async () => [];
  const w = fixture();
  await toggle(w);
  expect(branchNames()).toEqual([]);
  expect(menu()?.textContent).toContain(i18n.global.t("tools.gitNoBranches"));
  await toggle(w);
  names = async () => ["main", "retry"];
  await toggle(w);
  expect(branchNames()).toEqual(["main", "retry"]);
  expect(routed("git.branches")).toHaveLength(2);
});
it("shows load error without a checkout/notice, and clears it on retry", async () => {
  names = async () => {
    throw new Error("branches denied");
  };
  const w = fixture();
  await toggle(w);
  expect(required('[role="alert"]').textContent).toBe("Error: branches denied");
  expect(useNoticeStore().notice).toBeUndefined();
  expect(routed("git.switch")).toHaveLength(0);
  await toggle(w);
  names = async () => ["main", "retry"];
  await toggle(w);
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(branchNames()).toEqual(["main", "retry"]);
});
it("preserves the old status-failure behavior: unavailable Git removes the trigger/menu", async () => {
  status = async () => {
    throw new Error("status denied");
  };
  const w = fixture();
  await toggle(w);
  expect(useWorkspaceStore().git.available).toBe(false);
  expect(w.find("button").exists()).toBe(false);
  expect(menu()).toBeNull();
  expect(routed("git.switch")).toHaveLength(0);
});
it("does not select the current branch through click or keyboard", async () => {
  const w = fixture();
  const owner = vi.spyOn(useWorkspaceStore(), "switchGitBranch");
  await toggle(w);
  const current = required('[data-git-branch="main"]');
  const disabled = current.getAttribute("aria-disabled");
  current.click();
  current.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await flushPromises();
  expect(owner).not.toHaveBeenCalled();
  expect(routed("git.switch")).toHaveLength(0);
  expect(disabled).toBe("true");
  expect(menu()).not.toBeNull();
});
for (const kind of ["running-list", "streaming-current", "unsaved", "switching"] as const) {
  it(`blocks ${kind} before opening and disables existing items without selecting`, async () => {
    const w = fixture();
    await toggle(w);
    const workspace = useWorkspaceStore(),
      session = useSessionStore();
    if (kind === "running-list") session.sessions = [{ ...summary, running: true }];
    if (kind === "streaming-current")
      session.current = {
        session: summary,
        entries: [],
        projection: projectSession([], null),
        runtime: runtime(true),
      };
    if (kind === "unsaved")
      workspace.tabs = [
        { id: "file", kind: "file", title: "file", document: documentFile("draft"), savedContent: "saved" },
      ];
    if (kind === "switching") workspace.gitSwitching = true;
    await flushPromises();
    expect(w.get("button").attributes("disabled")).toBeDefined();
    expect(w.get("button").attributes("aria-description")).toBe(
      i18n.global.t(
        kind === "unsaved" ? "tools.gitUnsaved" : kind === "switching" ? "tools.gitSwitching" : "tools.gitBusy",
      ),
    );
    expect(required('[data-git-branch="feature/Next"]').getAttribute("aria-disabled")).toBe("true");
    await choose();
    expect(routed("git.switch")).toHaveLength(0);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(menu()).toBeNull();
    await toggle(w);
    expect(routed("git.branches")).toHaveLength(1);
  });
}
it("hands the exact target to the real store/IPC fixture once and shares the new label without changing historical nodes", async () => {
  const session = useSessionStore();
  const snapshot: SessionSnapshot = {
    session: summary,
    entries: [],
    projection: projectSession(
      [{ id: "u", parentId: null, type: "message", timestamp: "1", message: { role: "user", content: "fixture" } }],
      "u",
    ),
    runtime: runtime(),
  };
  session.current = snapshot;
  session.current.projection.nodes[0]!.gitBranch = "old-branch";
  const w = fixture(),
    second = fixture();
  const owner = vi.spyOn(useWorkspaceStore(), "switchGitBranch");
  await toggle(w);
  await choose();
  expect(owner.mock.calls).toEqual([["feature/Next"]]);
  expect(routed("git.switch")).toEqual([{ route: "git.switch", payload: { branch: "feature/Next", cwd: "/repo" } }]);
  expect(w.get("button").text()).toContain("feature/Next");
  expect(second.get("button").text()).toContain("feature/Next");
  expect(session.current.projection.nodes[0]!.gitBranch).toBe("old-branch");
  expect(menu()).toBeNull();
});
it("closes on select while checkout is pending, blocks reopening and releases on success", async () => {
  const done = deferred<GitStatus>();
  checkout = () => done.promise;
  const w = fixture();
  await toggle(w);
  await choose();
  expect(menu()).toBeNull();
  expect(useWorkspaceStore().gitSwitching).toBe(true);
  expect(w.get("button").attributes("disabled")).toBeDefined();
  expect(w.get("button").text()).toContain("main");
  await toggle(w);
  expect(routed("git.branches")).toHaveLength(1);
  expect(routed("git.switch")).toHaveLength(1);
  done.resolve({ ...git, branch: "feature/Next" });
  await flushPromises();
  expect(useWorkspaceStore().gitSwitching).toBe(false);
  expect(w.get("button").attributes("disabled")).toBeUndefined();
  expect(w.get("button").text()).toContain("feature/Next");
});
it("reports rejected checkout once, preserves label and recovers on retry", async () => {
  checkout = async () => {
    throw new Error("Local changes would be overwritten");
  };
  const w = fixture();
  const notice = vi.spyOn(useNoticeStore(), "showNotice");
  await toggle(w);
  await choose();
  expect(notice.mock.calls).toEqual([["Local changes would be overwritten", "error"]]);
  expect(useWorkspaceStore().gitSwitching).toBe(false);
  expect(w.get("button").text()).toContain("main");
  expect(menu()).toBeNull();
  checkout = async () => ({ ...git, branch: "feature/Next" });
  await toggle(w);
  await choose();
  expect(routed("git.switch")).toHaveLength(2);
  expect(w.get("button").text()).toContain("feature/Next");
});
it("prevents dirty-file checkout at the real store boundary", async () => {
  const workspace = useWorkspaceStore();
  workspace.tabs = [
    { id: "dirty", kind: "file", title: "dirty", document: documentFile("draft"), savedContent: "saved" },
  ];
  await expect(workspace.switchGitBranch("feature/Next")).rejects.toThrow("Save your open files");
  expect(routed("git.switch")).toHaveLength(0);
});
it("ignores older close/reopen results resolved after the latest response", async () => {
  const a = deferred<string[]>(),
    b = deferred<string[]>();
  let n = 0;
  names = () => (++n === 1 ? a.promise : b.promise);
  const w = fixture();
  await toggle(w);
  await toggle(w);
  await toggle(w);
  b.resolve(["main", "fresh"]);
  await flushPromises();
  expect(branchNames()).toEqual(["main", "fresh"]);
  a.resolve(["main", "obsolete"]);
  await flushPromises();
  expect(branchNames()).toEqual(["main", "fresh"]);
  expect(routed("git.branches")).toHaveLength(2);
});
it("does not let an old rejection replace a reopened successful menu", async () => {
  const old = deferred<string[]>();
  let n = 0;
  names = () => (++n === 1 ? old.promise : Promise.resolve(["main", "fresh"]));
  const w = fixture();
  await toggle(w);
  await toggle(w);
  await toggle(w);
  old.reject(new Error("obsolete error"));
  await flushPromises();
  expect(branchNames()).toEqual(["main", "fresh"]);
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
it("does not cancel a closed request, but reloads rather than reusing its cached names", async () => {
  const old = deferred<string[]>();
  names = () => old.promise;
  const w = fixture();
  await toggle(w);
  await toggle(w);
  old.resolve(["main", "closed"]);
  await flushPromises();
  expect(menu()).toBeNull();
  names = async () => ["main", "reopened"];
  await toggle(w);
  expect(branchNames()).toEqual(["main", "reopened"]);
  expect(routed("git.branches")).toHaveLength(2);
});
it("invalidates pending A data on project B and preserves newer B when A resolves last", async () => {
  const a = deferred<string[]>(),
    b = deferred<string[]>();
  const sa = deferred<GitStatus>(),
    sb = deferred<GitStatus>();
  let n = 0,
    s = 0;
  names = () => (++n === 1 ? a.promise : b.promise);
  status = () => (++s === 1 ? sa.promise : sb.promise);
  const w = fixture();
  await toggle(w);
  const workspace = useWorkspaceStore();
  workspace.hydrate({ name: "B", path: "/B" });
  workspace.git = { ...git, branch: "B" };
  await flushPromises();
  expect(menu()).toBeNull();
  await toggle(w);
  b.resolve(["B", "B-next"]);
  sb.resolve({ ...git, branch: "B" });
  await flushPromises();
  expect(branchNames()).toEqual(["B", "B-next"]);
  a.resolve(["main", "A-old"]);
  sa.resolve(git);
  await flushPromises();
  expect(branchNames()).toEqual(["B", "B-next"]);
  expect(workspace.git.branch).toBe("B");
});
it("does not report obsolete checkout failure after switching projects", async () => {
  const old = deferred<GitStatus>();
  checkout = () => old.promise;
  const w = fixture();
  await toggle(w);
  await choose();
  useWorkspaceStore().hydrate({ name: "B", path: "/B" });
  useWorkspaceStore().git = { ...git, branch: "B" };
  old.reject(new Error("A failed"));
  await flushPromises();
  expect(useNoticeStore().notice).toBeUndefined();
  expect(useWorkspaceStore().git.branch).toBe("B");
});
it("discards stale switch/status results and does not apply old editor refresh to B", async () => {
  const a = deferred<GitStatus>(),
    b = deferred<GitStatus>();
  status = () => a.promise;
  checkout = () => b.promise;
  const workspace = useWorkspaceStore();
  const pendingStatus = workspace.loadGit(),
    pendingSwitch = workspace.switchGitBranch("feature/Next");
  workspace.hydrate({ name: "B", path: "/B" });
  workspace.git = { ...git, branch: "B" };
  a.resolve(git);
  b.resolve({ ...git, branch: "feature/Next" });
  await Promise.all([pendingStatus, pendingSwitch]);
  expect(workspace.git.branch).toBe("B");
  expect(workspace.gitSwitching).toBe(false);
  expect(routed("workspace.read")).toHaveLength(0);
});
it("refreshes clean editors while preserving edits typed during checkout", async () => {
  const workspace = useWorkspaceStore();
  workspace.tabs = [
    { id: "clean", kind: "file", title: "clean", path: "clean", document: documentFile("old"), savedContent: "old" },
    { id: "typing", kind: "file", title: "typing", path: "typing", document: documentFile("old"), savedContent: "old" },
    { id: "diff", kind: "changes", title: "Changes" },
  ];
  const done = deferred<GitStatus>();
  checkout = () => done.promise;
  const pending = workspace.switchGitBranch("feature/Next");
  workspace.tabs[1]!.document!.content = "typing during checkout";
  done.resolve({ ...git, branch: "feature/Next" });
  await pending;
  expect(workspace.tabs.map((tab) => tab.document?.content)).toEqual(["new branch", "typing during checkout"]);
  expect(workspace.tabs[0]!.savedContent).toBe("new branch");
  expect(routed("workspace.tree")).toEqual([{ route: "workspace.tree", payload: { path: "" } }]);
});
it("does not render old pending names into a newly mounted owner", async () => {
  const old = deferred<string[]>();
  let n = 0;
  names = () => (++n === 1 ? old.promise : Promise.resolve(["main", "new-owner"]));
  const w = fixture();
  await toggle(w);
  w.unmount();
  wrappers.splice(wrappers.indexOf(w), 1);
  const next = fixture();
  await toggle(next);
  old.resolve(["main", "old-owner"]);
  await flushPromises();
  expect(branchNames()).toEqual(["main", "new-owner"]);
  expect(routed("git.branches")).toHaveLength(2);
});
it("unmount does not cancel pending store reads or a started checkout", async () => {
  const branchRead = deferred<string[]>(),
    gitRead = deferred<GitStatus>();
  names = () => branchRead.promise;
  status = () => gitRead.promise;
  const first = fixture();
  await toggle(first);
  first.unmount();
  wrappers.splice(wrappers.indexOf(first), 1);
  branchRead.resolve(["main", "feature/Next"]);
  gitRead.resolve({ ...git, branch: "late-status" });
  await flushPromises();
  expect(menu()).toBeNull();
  expect(useWorkspaceStore().git.branch).toBe("late-status");
  expect(routed("git.branches")).toHaveLength(1);
  expect(routed("git.status")).toHaveLength(1);
  const done = deferred<GitStatus>();
  checkout = () => done.promise;
  const second = fixture();
  await toggle(second);
  await choose();
  expect(useWorkspaceStore().gitSwitching).toBe(true);
  second.unmount();
  wrappers.splice(wrappers.indexOf(second), 1);
  done.resolve({ ...git, branch: "feature/Next" });
  await flushPromises();
  expect(menu()).toBeNull();
  expect(useWorkspaceStore().git.branch).toBe("feature/Next");
  expect(useWorkspaceStore().gitSwitching).toBe(false);
  expect(routed("git.switch")).toHaveLength(1);
  expect(useNoticeStore().notice).toBeUndefined();
});
it("uses the sole real BranchContextPanel caller with an exact once target checkout", async () => {
  const w = fixture(true);
  await toggle(w);
  await choose();
  expect(routed("git.switch")).toEqual([{ route: "git.switch", payload: { branch: "feature/Next", cwd: "/repo" } }]);
  expect(w.get(".git-branch-picker").text()).toContain("feature/Next");
});
it("preserves translated title and scope copy across English and Chinese", async () => {
  const w = fixture();
  for (const locale of ["en", "zh-CN"] as const) {
    i18n.global.locale.value = locale;
    await flushPromises();
    expect(w.get("button").attributes("aria-label")).toBe(i18n.global.t("tools.gitSwitch"));
    await toggle(w);
    expect(menu()?.textContent).toContain(i18n.global.t("tools.gitSwitchScope"));
    await toggle(w);
  }
});

it("keeps the new branch file when an older preview returns during checkout refresh", async () => {
  const workspace = useWorkspaceStore();
  await workspace.openFile("file.txt");
  let previewDone!: (value: FileDocument) => void, refreshDone!: (value: FileDocument) => void;
  vi.mocked(desktop.invoke).mockImplementation(async (route) => {
    if (route === "workspace.readProjectFile")
      return new Promise<FileDocument>((resolve) => {
        previewDone = resolve;
      }) as never;
    if (route === "workspace.read")
      return new Promise<FileDocument>((resolve) => {
        refreshDone = resolve;
      }) as never;
    if (route === "git.switch") return { ...git, branch: "feature/Next" } as never;
    return [] as never;
  });
  const preview = workspace.openFile("./file.txt", undefined, undefined, true);
  const switching = workspace.switchGitBranch("feature/Next");
  await flushPromises();
  previewDone(documentFile("old branch"));
  expect(await preview).toBe(false);
  refreshDone(documentFile("new branch"));
  await switching;
  expect(workspace.active?.document?.content).toBe("new branch");
  expect(workspace.active?.savedContent).toBe("new branch");
});
