import { defineStore } from "pinia";
import type { DesktopEvent, FileDocument, FileNode, GitStatus, ProjectInfo, SessionSnapshot } from "../../shared/types";
import { desktop } from "../api";
import type { FileChange } from "../../shared/file-changes";
import type { ValidatedInput } from "../../shared/contracts";

export type WorkspaceFileSource = Pick<ValidatedInput<"workspace.resolvePath">, "session" | "entryId">;

export interface WorkspaceTab {
  id: string;
  kind: "file" | "browser" | "changes" | "turn-change";
  title: string;
  path?: string;
  /** Pending line navigation, consumed when the Files editor is visible. */
  line?: number;
  url?: string;
  document?: FileDocument;
  fileSequence?: number;
  savedContent?: string;
  patch?: string;
}

const unavailableGit = (): GitStatus => ({
  available: false,
  ahead: 0,
  behind: 0,
  changes: [],
  clean: true,
});

// The shell/preview buffer must stay bounded like the desktop-side aggregate;
// past the cap the oldest output is dropped and only recent lines are kept.
export const MAX_UTILITY_OUTPUT = 2 * 1024 * 1024;

export const useWorkspaceStore = defineStore("workspace", {
  state: () => ({
    project: undefined as ProjectInfo | undefined,
    files: [] as FileNode[],
    filesRequest: 0,
    git: unavailableGit(),
    gitRequest: 0,
    gitSwitching: false,
    diff: "",
    tabs: [] as WorkspaceTab[],
    closedFiles: new Map<string, number>(),
    fileSequence: 0,
    activeTab: "",
    utilityOutput: "",
    events: [] as string[],
    browserUrl: "https://pi.dev",
  }),
  getters: {
    active(state) {
      return state.tabs.find((tab) => tab.id === state.activeTab) ?? state.tabs[0];
    },
  },
  actions: {
    hydrate(project: ProjectInfo | null | undefined, browserHome?: string) {
      const previous = this.project;
      const next = project ?? undefined;
      // Entering the project-less state (welcome screen) must drop the
      // previous project's files, git state and tabs.
      const changed =
        !next ||
        (previous &&
          (previous.path !== next.path ||
            previous.remote?.kind !== next.remote?.kind ||
            JSON.stringify(previous.remote) !== JSON.stringify(next.remote)));
      this.project = next;
      this.browserUrl = browserHome || "https://pi.dev";
      if (changed) {
        this.filesRequest++;
        this.gitRequest++;
        this.files = [];
        this.git = unavailableGit();
        this.diff = "";
        this.tabs = [];
        this.closedFiles.clear();
        this.activeTab = "";
        this.utilityOutput = "";
      }
    },
    async load() {
      if (!this.project) {
        this.files = [];
        this.git = unavailableGit();
        return;
      }
      await Promise.all([this.loadFiles(), this.loadGit()]);
    },
    async loadFiles() {
      if (!this.project) return;
      const project = this.project;
      const request = ++this.filesRequest;
      const current = () => this.project === project && this.filesRequest === request;
      const refresh = async (path: string, previous: FileNode[]): Promise<FileNode[]> => {
        try {
          const entries = await desktop.invoke("workspace.tree", { path });
          if (!current()) return previous;
          const old = new Map(previous.map((node) => [node.path, node]));
          return await Promise.all(
            entries.map(async (entry) => {
              const existing = old.get(entry.path);
              const node = existing?.kind === entry.kind ? Object.assign(existing, entry) : entry;
              if (node.kind === "directory" && node.children !== undefined) {
                const children = await refresh(node.path, node.children);
                if (current()) node.children = children;
              }
              return node;
            }),
          );
        } catch {
          // Keep the last listing during transient local or remote failures.
          return previous;
        }
      };
      const files = await refresh("", this.files);
      if (current()) this.files = files;
    },
    async loadChildren(node: FileNode) {
      if (node.kind !== "directory" || node.children) return;
      node.children = [];
      try {
        node.children = await desktop.invoke("workspace.tree", { path: node.path });
      } catch {
        node.children = undefined;
      }
    },
    async loadGit() {
      const project = this.project;
      const request = ++this.gitRequest;
      try {
        const status = await desktop.invoke("git.status");
        if (this.project === project && this.gitRequest === request) this.git = status;
      } catch {
        if (this.project === project && this.gitRequest === request) this.git = unavailableGit();
      }
    },
    async loadBranches(): Promise<string[]> {
      return desktop.invoke("git.branches");
    },
    async switchGitBranch(branch: string) {
      const project = this.project;
      if (!project || this.gitSwitching) return;
      if (this.tabs.some((tab) => tab.kind === "file" && tab.document?.content !== tab.savedContent))
        throw new Error("Save your open files before switching Git branches");
      this.gitSwitching = true;
      try {
        const status = await desktop.invoke("git.switch", { branch, cwd: project.path });
        if (this.project !== project) return;
        this.gitRequest++;
        this.git = status;
        this.diff = "";
        for (const tab of this.tabs.filter((tab) => tab.kind === "changes")) this.closeTab(tab.id);
        await Promise.all([
          this.loadFiles(),
          ...this.tabs
            .filter((tab) => tab.kind === "file")
            .map(async (tab) => {
              if (!tab.path) return;
              tab.fileSequence = ++this.fileSequence;
              const previous = tab.document;
              const unchanged = () =>
                this.project === project && tab.document === previous && previous?.content === tab.savedContent;
              try {
                const document = await desktop.invoke("workspace.read", { path: tab.path });
                if (unchanged()) {
                  tab.document = document;
                  tab.savedContent = document.content;
                  tab.fileSequence = ++this.fileSequence;
                }
              } catch {
                if (unchanged()) this.closeTab(tab.id);
              }
            }),
        ]);
      } finally {
        this.gitSwitching = false;
      }
    },
    async openFile(path: string, line?: number, source?: WorkspaceFileSource, projectOnly = false) {
      const project = this.project;
      const sequence = ++this.fileSequence;
      if (source && !projectOnly) {
        path = await desktop.invoke("workspace.resolvePath", { ...source, path });
        if (this.project !== project) return false;
      }
      const old = this.tabs.find((tab) => tab.kind === "file" && tab.path === path);
      if (old && !projectOnly) {
        if ((old.fileSequence ?? 0) > sequence) return false;
        old.fileSequence = sequence;
        old.line = line;
        this.activeTab = old.id;
        return true;
      }
      const document = projectOnly
        ? await desktop.invoke("workspace.readProjectFile", { path, ...(source ? { source } : {}) })
        : await desktop.invoke("workspace.read", { path });
      if (this.project !== project) return false;
      // A later close takes precedence over this pending open, including aliases.
      if ((this.closedFiles.get(document.path) ?? 0) > sequence) return false;
      const existing = this.tabs.find((tab) => tab.kind === "file" && tab.document?.path === document.path);
      if (existing) {
        if ((existing.fileSequence ?? 0) > sequence) return false;
        if (existing.document?.readonly || existing.document?.content === existing.savedContent) {
          existing.document = document;
          existing.savedContent = document.content;
        }
        existing.fileSequence = sequence;
        existing.line = line;
        this.activeTab = existing.id;
        return true;
      }
      const tab: WorkspaceTab = {
        id: `file:${document.path}`,
        kind: "file",
        title: document.name,
        path: projectOnly ? document.path : path,
        line,
        document,
        fileSequence: sequence,
        savedContent: document.content,
      };
      this.tabs.push(tab);
      this.activeTab = tab.id;
      return true;
    },
    async saveFile(tab: WorkspaceTab, content: string) {
      if (!tab.path) return;
      const previous = tab.document;
      const document = await desktop.invoke("workspace.write", {
        path: tab.path,
        content,
      });
      // The canonical name may classify this editable alias as a binary preview.
      tab.document = { ...(previous ?? document), path: document.path, content };
      tab.savedContent = tab.document.content;
      tab.fileSequence = ++this.fileSequence;
    },
    async openChange(path?: string) {
      this.diff = await desktop.invoke("git.diff", { path });
      let tab = this.tabs.find((item) => item.kind === "changes");
      if (!tab) {
        tab = { id: "changes", kind: "changes", title: "Changes" };
        this.tabs.push(tab);
      }
      tab.path = path;
      this.activeTab = tab.id;
    },
    async openTurnChange(session: string, change: FileChange) {
      const id = `change:${session}:${change.ref}`;
      const old = this.tabs.find((tab) => tab.id === id);
      if (old) return void (this.activeTab = id);
      const project = this.project;
      const patch = await desktop.invoke("changes.read", { session, ref: change.ref });
      if (this.project !== project) return;
      this.tabs.push({
        id,
        kind: "turn-change",
        title: change.path.split("/").at(-1) ?? change.path,
        path: change.path,
        patch,
      });
      this.activeTab = id;
    },
    openBrowser(raw?: string) {
      let url = (raw ?? this.browserUrl).trim() || "https://pi.dev";
      if (!/^[a-z]+:/i.test(url)) url = `https://${url}`;
      const parsed = new URL(url);
      let tab = this.tabs.find((item) => item.kind === "browser");
      if (!tab) {
        tab = { id: "browser", kind: "browser", title: parsed.hostname || "Browser" };
        this.tabs.push(tab);
      }
      tab.url = parsed.href;
      tab.title = parsed.hostname || "Browser";
      this.browserUrl = parsed.href;
      this.activeTab = tab.id;
    },
    closeTab(id: string) {
      const tab = this.tabs.find((tab) => tab.id === id);
      if (tab?.kind === "file" && tab.document) this.closedFiles.set(tab.document.path, ++this.fileSequence);
      this.tabs = this.tabs.filter((tab) => tab.id !== id);
      this.activeTab = this.tabs.at(-1)?.id ?? "";
    },
    appendUtility(text: string) {
      if (!text) return;
      this.utilityOutput = `${this.utilityOutput}${text}`.slice(-MAX_UTILITY_OUTPUT);
    },
    async runShell(command: string) {
      this.appendUtility(`\n$ ${command}\n`);
      const result = await desktop.invoke("shell.run", { command });
      this.appendUtility(result.output);
    },
    record(event: DesktopEvent) {
      if (event.type === "terminal") return;
      const payload = event.payload as
        | {
            type?: string;
            branchId?: string;
            runId?: string;
            toolName?: string;
            current?: SessionSnapshot;
            deletedPath?: string;
          }
        | undefined;
      // Progress is already displayed in activity. Diagnostics must not retain
      // or stringify every cumulative token payload or the full session tree.
      if (event.type === "agent" && ["message_update", "tool_execution_update"].includes(payload?.type ?? "")) return;
      const detail =
        event.type === "agent"
          ? { type: payload?.type, branchId: payload?.branchId, runId: payload?.runId, toolName: payload?.toolName }
          : event.type === "sessions"
            ? {
                path: payload?.current?.session.path,
                revision: payload?.current?.graph?.revision,
                nodes: payload?.current?.projection.nodes.length,
                deletedPath: payload?.deletedPath,
              }
            : event.payload;
      this.events.unshift(`${new Date().toLocaleTimeString()} ${event.type} ${JSON.stringify(detail)?.slice(0, 700)}`);
      if (this.events.length > 200) this.events.length = 200;
      if (event.type === "shell") {
        const payload = event.payload;
        if (payload.chunk) this.appendUtility(payload.chunk);
      }
      if (event.type === "notice") {
        const payload = event.payload;
        if (payload.source === "extension" && payload.message) this.appendUtility(`${payload.message}\n`);
      }
    },
  },
});
