import { defineStore } from "pinia";
import { toRaw } from "vue";
import type { ComposerDraft } from "../lib/composer-submission";
import type {
  LayoutState,
  PanelId,
  PersistedNodePosition,
  PersistedViewport,
  SessionGraphLayout,
  SessionSnapshot,
} from "../../shared/types";
import { desktop } from "../api";
import { i18n } from "../i18n";
import type { SessionImage } from "../../shared/types";
import { sessionImageUrl } from "../lib/session-images";
import { useNoticeStore } from "./notice";

export type ContentSection = "home" | "files" | "browser" | "changes" | "terminal" | "output" | "events";
export type ContentTab = Exclude<ContentSection, "home">;
type GraphRunState = NonNullable<SessionSnapshot["graph"]>["runs"][number];

const defaultLayout = (): LayoutState => ({
  version: 5,
  navigatorPinned: false,
  activityBarPinned: true,
  widths: { navigator: 248, chat: 356, content: 320, settings: 260 },
  collapsed: { navigator: true, chat: true, content: true },
  minimap: false,
  utility: { open: false, collapsed: false, height: 250, activeTab: "terminal" },
});

const isTransientNodeId = (id: string) => id.startsWith("draft:") || id.startsWith("pending:");
export const graphLayoutCacheKey = (projectId: string, sessionPath: string) => JSON.stringify([projectId, sessionPath]);

function parseLoadedGraphLayout(value: unknown): SessionGraphLayout | null {
  if (!value || typeof value !== "object" || (value as { version?: unknown }).version !== 1) return null;
  return structuredClone(toRaw(value as SessionGraphLayout));
}

export function canonicalGraphLayoutJson(layout: SessionGraphLayout | null | undefined): string | null {
  if (!layout || layout.version !== 1) return null;
  const fields: Record<string, unknown> = {};
  if (layout.nodes) {
    const nodes: Record<string, PersistedNodePosition> = {};
    for (const id of Object.keys(layout.nodes).sort()) {
      if (!id.trim() || isTransientNodeId(id)) continue;
      const pos = layout.nodes[id];
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue;
      nodes[id] = pos.branch ? { x: pos.x, y: pos.y, branch: true } : { x: pos.x, y: pos.y };
    }
    if (Object.keys(nodes).length) fields.nodes = nodes;
  }
  if (layout.viewports) {
    const viewports: { canvas?: PersistedViewport; pixie?: PersistedViewport } = {};
    for (const mode of ["canvas", "pixie"] as const) {
      const vp = layout.viewports[mode];
      if (vp && Number.isFinite(vp.x) && Number.isFinite(vp.y) && Number.isFinite(vp.zoom) && vp.zoom > 0)
        viewports[mode] = { x: vp.x, y: vp.y, zoom: vp.zoom };
    }
    if (viewports.canvas || viewports.pixie) fields.viewports = viewports;
  }
  if (typeof layout.focusedNode === "string" && layout.focusedNode.trim() && !isTransientNodeId(layout.focusedNode))
    fields.focusedNode = layout.focusedNode;
  if (Array.isArray(layout.hiddenNodes)) {
    const seen = new Set<string>();
    const hiddenNodes: string[] = [];
    for (const id of layout.hiddenNodes) {
      if (typeof id !== "string" || !id.trim() || isTransientNodeId(id) || seen.has(id)) continue;
      seen.add(id);
      hiddenNodes.push(id);
    }
    if (hiddenNodes.length) fields.hiddenNodes = hiddenNodes;
  }
  if (!Object.keys(fields).length) return null;
  return JSON.stringify({ version: 1, ...fields });
}

export const useLayoutStore = defineStore("layout", {
  state: () => ({
    hydrated: false,
    panelsSettled: false,
    screen: "workbench" as "workbench" | "settings",
    mode: "canvas" as "canvas" | "pixie",
    pixiePreviewOpen: false,
    pixiePreviewMinimap: false,
    pixieBranchCollapsed: true,
    pixieSessionCollapsed: false,
    settingsCategory: "general",
    layout: defaultLayout(),
    contentSection: "home" as ContentSection,
    contentTabs: [] as ContentTab[],
    // Node ids pinned to extra chat columns (session-scoped, like contentTabs;
    // the primary column always follows the graph selection). The width they
    // widened the slot from/to persists in layout.chatPinWidth so a boot
    // without pins can restore the user's width.
    chatColumns: [] as string[],
    // null selects the primary column, even when its node is also pinned.
    activeChatColumn: null as string | null,
    // Parent node per in-flight pin. A settled run carries no pending of its
    // own, so the last frame that showed the run in flight is remembered to
    // revert a failed column to the node the prompt was submitted from.
    chatColumnParents: {} as Record<string, string>,
    // A pinned column remounts when its node advances. Keep its editor state
    // here so an in-flight submission can restore its draft after a failure.
    chatColumnComposers: {} as Record<string, { open: boolean; draft: ComposerDraft }>,
    commandOpen: false,
    commandQuery: "",
    imagePreview: undefined as { src: string; alt: string; error?: string } | undefined,
    // Per-session canvas layout cache (undefined = not loaded yet, null = none on disk).
    graphLayouts: {} as Record<string, SessionGraphLayout | null>,
    graphLayoutSavedJson: {} as Record<string, string | null>,
    graphLayoutSaveSeq: {} as Record<string, number>,
    graphLayoutPendingSaves: {} as Record<string, number>,
    graphLayoutEviction: null as { id: number; projectId: string; sessionPath?: string } | null,
  }),
  getters: {
    chatCollapsed(state): boolean {
      return state.mode === "pixie" ? state.pixieBranchCollapsed : state.layout.collapsed.chat;
    },
    minimapEnabled(state): boolean {
      return state.mode === "pixie" ? state.pixiePreviewMinimap : state.layout.minimap;
    },
  },
  actions: {
    // Leaving Pixie mode closes its canvas preview with it.
    setMode(mode: "canvas" | "pixie") {
      this.mode = mode;
      if (mode === "canvas") this.setPixiePreviewOpen(false);
    },
    async previewImage(image: SessionImage, alt: string) {
      this.imagePreview = { src: "", alt };
      const preview = this.imagePreview;
      try {
        const src = await sessionImageUrl(image);
        if (this.imagePreview === preview) preview.src = src;
      } catch {
        if (this.imagePreview === preview) preview.error = i18n.global.t("draft.imageLoadError");
      }
    },
    hydrate(layout?: LayoutState) {
      // Callers may pass reactive store state; toRaw keeps structuredClone happy.
      this.layout = structuredClone(toRaw(layout ?? defaultLayout()));
      const version = this.layout.version ?? 0;
      // The chat panel opens on demand (node double-click, prompt submit) and is
      // never restored expanded: every boot/workspace reload starts with it closed.
      this.layout.collapsed.chat = true;
      this.setPixiePreviewOpen(false);
      // Composer expansion is per-column ephemeral state; saved layouts may
      // still carry the old global flag.
      delete (this.layout as { composer?: unknown }).composer;
      if ((this.layout.version ?? 0) < 3) {
        const defaults = defaultLayout();
        if ((this.layout.version ?? 0) < 2) {
          this.layout.widths.navigator = defaults.widths.navigator;
          this.layout.widths.chat = defaults.widths.chat;
        }
        this.layout.collapsed.chat = true;
      }
      if (typeof this.layout.activityBarPinned !== "boolean") this.layout.activityBarPinned = true;
      if (typeof this.layout.navigatorPinned !== "boolean") this.layout.navigatorPinned = false;
      // Layouts saved before the settings sidebar became resizable carry no
      // width for it; the default restores the fixed width it used to have.
      if (typeof this.layout.widths.settings !== "number") this.layout.widths.settings = 260;
      const pixieWidth = this.layout.widths.pixie;
      // Version 4 wrote 380px for anyone without a width preference.
      if (!Number.isFinite(pixieWidth) || (pixieWidth ?? 0) <= 0 || (version < 5 && pixieWidth === 380))
        delete this.layout.widths.pixie;
      const pixieSessionWidth = this.layout.widths.pixieSession;
      if (!Number.isFinite(pixieSessionWidth) || (pixieSessionWidth ?? 0) <= 0) delete this.layout.widths.pixieSession;
      const sprite = this.layout.pixieSprite;
      if (!sprite || !Number.isFinite(sprite.left) || !Number.isFinite(sprite.top)) this.layout.pixieSprite = undefined;
      const pixieSize = this.layout.pixieSize;
      if (
        !pixieSize ||
        !Number.isFinite(pixieSize.width) ||
        !Number.isFinite(pixieSize.height) ||
        pixieSize.width <= 0 ||
        pixieSize.height <= 0
      )
        this.layout.pixieSize = undefined;
      if (!this.layout.navigatorPinned) this.layout.collapsed.navigator = true;
      if (version < 5) {
        this.layout.version = 5;
        void this.save();
      }
      if (!this.contentTabs.length) this.layout.collapsed.content = true;
      // Pins never survive a boot; settle the width they widened, if it stuck.
      this.settleChatWidth();
      this.hydrated = true;
    },
    setPixiePreviewOpen(open: boolean) {
      this.pixiePreviewOpen = open;
      if (!open) {
        this.pixieBranchCollapsed = true;
        this.pixiePreviewMinimap = false;
      }
    },
    async setCollapsed(panel: PanelId, collapsed: boolean) {
      if (panel === "chat" && this.mode === "pixie") {
        if (!collapsed) this.setPixiePreviewOpen(true);
        this.pixieBranchCollapsed = collapsed;
        return;
      }
      this.layout.collapsed[panel] = collapsed;
      await this.save();
    },
    async toggle(panel: PanelId) {
      await this.setCollapsed(panel, !(panel === "chat" ? this.chatCollapsed : this.layout.collapsed[panel]));
    },
    async setActivityBarPinned(pinned: boolean) {
      this.layout.activityBarPinned = pinned;
      await this.save();
    },
    toggleSessionPanel() {
      if (this.mode === "pixie") this.pixieSessionCollapsed = !this.pixieSessionCollapsed;
      else return this.toggle("navigator");
    },
    async toggleNavigatorPinned() {
      this.layout.navigatorPinned = !this.layout.navigatorPinned;
      this.layout.collapsed.navigator = false;
      await this.save();
    },
    async setWidth(panel: PanelId, width: number) {
      this.layout.widths[panel] = Math.round(width);
      await this.save();
    },
    async toggleMinimap() {
      if (this.mode === "pixie") {
        this.pixiePreviewMinimap = !this.pixiePreviewMinimap;
        return;
      }
      this.layout.minimap = !this.layout.minimap;
      await this.save();
    },
    async setPixieSprite(position: { left: number; top: number }) {
      this.layout.pixieSprite = { left: Math.round(position.left), top: Math.round(position.top) };
      await this.save();
    },
    async openTool(section: ContentSection) {
      if (section !== "home" && !this.contentTabs.includes(section)) this.contentTabs.push(section);
      this.contentSection = section;
      await this.setCollapsed("content", false);
    },
    selectTool(section: ContentTab) {
      this.contentSection = section;
    },
    async closeTool(section: ContentTab) {
      const index = this.contentTabs.indexOf(section);
      if (index < 0) return;
      this.contentTabs.splice(index, 1);
      if (!this.contentTabs.length) {
        this.contentSection = "home";
        await this.setCollapsed("content", true);
      } else if (this.contentSection === section) {
        this.contentSection = this.contentTabs[Math.min(index, this.contentTabs.length - 1)]!;
      }
    },
    // Two pinned columns beside the selection-following primary column.
    async openChatColumn(nodeId: string) {
      if (this.chatColumns.includes(nodeId)) {
        this.activeChatColumn = nodeId;
        await this.setCollapsed("chat", false);
        return;
      }
      if (this.chatColumns.length >= 2) {
        useNoticeStore().showNotice(i18n.global.t("branch.panelLimit"), "warning");
        return;
      }
      this.chatColumns.push(nodeId);
      this.activeChatColumn = nodeId;
      // Equal-width columns need room; the default width fits only one. Manual
      // resizes in between are respected — only the widened value restores.
      const width = (this.chatColumns.length + 1) * 320;
      if (this.layout.widths.chat < width) {
        const previous = this.layout.chatPinWidth;
        const from = previous && previous.to === this.layout.widths.chat ? previous.from : this.layout.widths.chat;
        this.layout.chatPinWidth = { from, to: width };
        this.layout.widths.chat = width;
      }
      await this.setCollapsed("chat", false);
    },
    closeChatColumn(nodeId: string) {
      if (this.activeChatColumn === nodeId) this.activeChatColumn = null;
      this.chatColumns = this.chatColumns.filter((id) => id !== nodeId);
      delete this.chatColumnParents[nodeId];
      delete this.chatColumnComposers[nodeId];
      this.settleChatWidth();
    },
    clearChatColumns() {
      this.activeChatColumn = null;
      if (this.chatColumns.length) this.chatColumns = [];
      this.chatColumnParents = {};
      this.chatColumnComposers = {};
      this.pixieBranchCollapsed = true;
      this.settleChatWidth();
    },
    // A pinned column that submitted follows its branch to the new node.
    // Advancing onto an already-pinned node merges the two into one column
    // instead of producing a duplicate id (and a duplicate v-for key).
    advanceChatColumn(from: string, to: string) {
      if (!this.chatColumns.includes(from) || from === to) return;
      if (this.activeChatColumn === from) this.activeChatColumn = to;
      delete this.chatColumnParents[from];
      // The editor follows the column across its remount; a merge onto an
      // already-pinned node keeps that column's own draft and expansion.
      const composer = this.chatColumnComposers[from];
      delete this.chatColumnComposers[from];
      if (composer !== undefined && !(to in this.chatColumnComposers)) this.chatColumnComposers[to] = composer;
      const merged: string[] = [];
      for (const id of this.chatColumns) {
        const next = id === from ? to : id;
        if (!merged.includes(next)) merged.push(next);
      }
      this.chatColumns = merged;
    },
    // Closing the last pin puts back the width the slot had before pinning —
    // unless the user resized it themselves in the meantime. The memo persists
    // so a boot without pins (pins never survive a restart) restores too.
    settleChatWidth() {
      const pin = this.layout.chatPinWidth;
      if (this.chatColumns.length || pin === undefined) return;
      this.layout.chatPinWidth = undefined;
      if (this.layout.widths.chat === pin.to) this.layout.widths.chat = pin.from;
      void this.save();
    },
    // Keeps pinned columns healthy: a column dies with its node or session, and
    // a column that submitted follows its branch — a pending pin resolves to
    // the real node once the run creates it, and a failed run falls back to the
    // node the prompt was submitted from.
    trackChatColumns(nodeIds: ReadonlySet<string>, runs: GraphRunState[]) {
      if (!this.chatColumns.length) return;
      // Iterate a copy: advancing or closing rebuilds the list.
      for (const id of [...this.chatColumns]) {
        if (nodeIds.has(id)) continue;
        if (!id.startsWith("pending:")) {
          this.closeChatColumn(id);
          continue;
        }
        const run = runs.find((run) => `pending:${run.runId}` === id);
        if (run?.nodeId && nodeIds.has(run.nodeId)) this.advanceChatColumn(id, run.nodeId);
        else if (run && run.status !== "running") {
          // A settled run carries no pending of its own; the parent comes from
          // the last frame that saw the run in flight.
          const parent = run.pending?.parentNodeId ?? this.chatColumnParents[id];
          if (parent && nodeIds.has(parent)) this.advanceChatColumn(id, parent);
          else this.closeChatColumn(id);
        } else if (run?.pending?.parentNodeId) this.chatColumnParents[id] = run.pending.parentNodeId;
        else if (!run) this.closeChatColumn(id);
      }
      this.settleChatWidth();
    },
    async save() {
      const layout = structuredClone(toRaw(this.layout));
      await desktop.invoke("layout.save", { layout });
    },
    cachedGraphLayout(projectId: string, sessionPath: string): SessionGraphLayout | null | undefined {
      if (!projectId || !sessionPath) return undefined;
      const key = graphLayoutCacheKey(projectId, sessionPath);
      return Object.hasOwn(this.graphLayouts, key) ? this.graphLayouts[key] : undefined;
    },
    async loadGraphLayout(projectId: string, sessionPath: string, force = false): Promise<SessionGraphLayout | null> {
      if (!projectId || !sessionPath) return null;
      const key = graphLayoutCacheKey(projectId, sessionPath);
      if (!force && Object.hasOwn(this.graphLayouts, key)) return this.graphLayouts[key] ?? null;
      const raw = await desktop.invoke("graphLayout.get", { projectId, sessionPath });
      const parsed = parseLoadedGraphLayout(raw);
      if (!Object.hasOwn(this.graphLayouts, key) || force) {
        this.graphLayouts[key] = parsed;
        this.graphLayoutSavedJson[key] = canonicalGraphLayoutJson(parsed);
      }
      return this.graphLayouts[key] ?? null;
    },
    async saveGraphLayout(projectId: string, sessionPath: string, layout: SessionGraphLayout): Promise<boolean> {
      if (!projectId || !sessionPath) return false;
      const key = graphLayoutCacheKey(projectId, sessionPath);
      const existingHidden = this.graphLayouts[key]?.hiddenNodes;
      const merged: SessionGraphLayout =
        layout.hiddenNodes === undefined && existingHidden?.length
          ? { ...layout, hiddenNodes: [...existingHidden] }
          : layout;
      const nextJson = canonicalGraphLayoutJson(merged);
      const savedKnown = Object.hasOwn(this.graphLayoutSavedJson, key);
      const previousJson = savedKnown ? this.graphLayoutSavedJson[key] : null;
      const hasPending = (this.graphLayoutPendingSaves[key] ?? 0) > 0;
      if (previousJson === nextJson && !hasPending) return false;
      const seq = (this.graphLayoutSaveSeq[key] ?? 0) + 1;
      this.graphLayoutSaveSeq[key] = seq;
      this.graphLayoutPendingSaves[key] = (this.graphLayoutPendingSaves[key] ?? 0) + 1;
      const cloned = nextJson ? structuredClone(toRaw(merged)) : null;
      this.graphLayouts[key] = cloned;
      try {
        if (nextJson === null && merged.hiddenNodes !== undefined) {
          await desktop.invoke("graphLayout.delete", { projectId, sessionPath });
        } else {
          // When hiddenNodes is omitted and all other fields are empty, send { version: 1 }
          // through graphLayout.save so GraphLayoutStore preserves any on-disk hiddenNodes
          // written by another window and deletes the file automatically if none exist.
          await desktop.invoke("graphLayout.save", {
            projectId,
            sessionPath,
            layout: cloned ?? { version: 1 },
          });
        }
        if (this.graphLayoutSaveSeq[key] === seq) this.graphLayoutSavedJson[key] = nextJson;
      } finally {
        const remaining = (this.graphLayoutPendingSaves[key] ?? 1) - 1;
        if (remaining > 0) this.graphLayoutPendingSaves[key] = remaining;
        else delete this.graphLayoutPendingSaves[key];
      }
      return true;
    },
    flushGraphLayoutUnload(projectId: string, sessionPath: string, layout: SessionGraphLayout): boolean {
      if (!projectId || !sessionPath) return false;
      const key = graphLayoutCacheKey(projectId, sessionPath);
      const existingHidden = this.graphLayouts[key]?.hiddenNodes;
      const merged: SessionGraphLayout =
        layout.hiddenNodes === undefined && existingHidden?.length
          ? { ...layout, hiddenNodes: [...existingHidden] }
          : layout;
      const nextJson = canonicalGraphLayoutJson(merged);
      const savedKnown = Object.hasOwn(this.graphLayoutSavedJson, key);
      const previousJson = savedKnown ? this.graphLayoutSavedJson[key] : null;
      const hasPending = (this.graphLayoutPendingSaves[key] ?? 0) > 0;
      if (previousJson === nextJson && !hasPending) return false;
      this.graphLayoutSaveSeq[key] = (this.graphLayoutSaveSeq[key] ?? 0) + 1;
      const cloned = nextJson ? structuredClone(toRaw(merged)) : null;
      this.graphLayouts[key] = cloned;
      this.graphLayoutSavedJson[key] = nextJson;
      const payload = {
        projectId,
        sessionPath,
        layout: cloned ?? {
          version: 1 as const,
          ...(merged.hiddenNodes !== undefined ? { hiddenNodes: merged.hiddenNodes } : {}),
        },
      };
      if (desktop.flushGraphLayout) desktop.flushGraphLayout(payload);
      else {
        void (
          nextJson === null && merged.hiddenNodes !== undefined
            ? desktop.invoke("graphLayout.delete", { projectId, sessionPath })
            : desktop.invoke("graphLayout.save", payload)
        ).catch(() => {});
      }
      return true;
    },
    dropGraphLayoutCache(projectId: string, sessionPath?: string) {
      if (!projectId) return;
      if (sessionPath) {
        const key = graphLayoutCacheKey(projectId, sessionPath);
        delete this.graphLayouts[key];
        delete this.graphLayoutSavedJson[key];
        delete this.graphLayoutSaveSeq[key];
        delete this.graphLayoutPendingSaves[key];
      } else {
        const prefix = `${JSON.stringify([projectId]).slice(0, -1)},`;
        for (const key of Object.keys(this.graphLayouts)) {
          if (key.startsWith(prefix)) {
            delete this.graphLayouts[key];
            delete this.graphLayoutSavedJson[key];
            delete this.graphLayoutSaveSeq[key];
            delete this.graphLayoutPendingSaves[key];
          }
        }
      }
      this.graphLayoutEviction = {
        id: (this.graphLayoutEviction?.id ?? 0) + 1,
        projectId,
        ...(sessionPath ? { sessionPath } : {}),
      };
    },
  },
});
