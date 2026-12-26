import { nextTick } from "vue";
import { canvasRun, type CanvasCommand, type CanvasScope } from "../../../shared/pixie-tools";
import { GRAPH_FILTERS } from "../../../shared/graph-filter";
import { projectId, type GraphFilter, type GraphNode, type RuntimeModel } from "../../../shared/types";
import type { ComposerDraft } from "../../lib/composer-submission";
import { useSessionStore } from "../../stores/session";
import { useLayoutStore } from "../../stores/layout";
import { useSettingsStore } from "../../stores/settings";
import { useWorkspaceStore } from "../../stores/workspace";

const previewBefore = new Set<CanvasCommand["action"]>([
  "select",
  "openPanel",
  "compose",
  "send",
  "submit",
  "retry",
  "viewport",
  "center",
  "tidy",
]);
const previewAfter = new Set<CanvasCommand["action"]>([
  "openSession",
  "highlight",
  "draft",
  "label",
  "delete",
  "recover",
  "search",
  "filter",
  "move",
  "minimap",
]);

export interface CanvasView {
  generation(): string;
  draft(): {
    visible: boolean;
    parentId: string | null;
    state: ComposerDraft;
    model?: RuntimeModel | null;
    thinkingLevel: string;
  };
  viewport(): { x: number; y: number; zoom: number } | undefined;
  positions(): Array<{ id: string; x: number; y: number }>;
  filter(): GraphFilter;
  search(): { text: string; hits: string[] };
  compose(id: string | null, direction?: "up" | "down"): Promise<void>;
  rebuild(): void;
  model(model: RuntimeModel): Promise<void>;
  thinking(level: string): void;
  cancel(): void;
  submit(): Promise<boolean>;
  retry(id: string): Promise<void>;
  select(id: string): Promise<void>;
  openPanel(id: string): void | Promise<void>;
  delete(id: string): Promise<void>;
  export(id: string): Promise<unknown>;
  canLabel(id: string): boolean;
  setFilter(filter: GraphFilter): void;
  setSearch(text: string): Promise<void>;
  move(id: string, x: number, y: number, branch: boolean): void;
  setViewport(viewport: { x: number; y: number; zoom: number }): Promise<unknown>;
  center(id?: string): Promise<void>;
  tidy(): Promise<void>;
}

/** Agent and pointer actions share the actual canvas/store operations. */
export function createCanvasActions(view: CanvasView) {
  const session = useSessionStore(),
    layout = useLayoutStore(),
    settings = useSettingsStore(),
    workspace = useWorkspaceStore();
  const chatColumns = () => (layout.mode === "canvas" ? layout.chatColumns : []);
  function showPreview() {
    if (layout.mode === "pixie" && !layout.pixiePreviewOpen) layout.setPixiePreviewOpen(true);
  }
  const nodeSummary = (node: GraphNode) => ({
    id: node.id,
    parentId: node.parentId,
    title: node.title,
    label: node.label,
    preview: node.preview.slice(0, 240),
    ...(node.preview.length > 240 ? { previewTruncated: true } : {}),
    running: node.running,
    hasError: node.hasError,
    forkable: node.forkable,
    continuable: node.continuable,
  });
  function scope() {
    const current = session.current;
    return {
      canvasId: current?.session.id ?? null,
      project: workspace.project,
      session: current ? { id: current.session.id, path: current.session.path } : null,
      available: current?.runtime.available ?? false,
    };
  }
  function draftSummary() {
    const draft = view.draft();
    return {
      visible: draft.visible,
      parentId: draft.parentId,
      text: draft.state.text,
      imageCount: draft.state.images.length,
      busy: draft.state.busy,
      error: draft.state.error,
      model: draft.model ? { provider: draft.model.provider, id: draft.model.id } : draft.model,
      thinkingLevel: draft.thinkingLevel,
      promptOverride: draft.state.promptOverride,
      worktree: draft.state.worktree ?? false,
      worktreeBranch: draft.state.worktreeBranch,
    };
  }
  function inspect(command: CanvasCommand) {
    const current = session.current,
      nodes = current?.projection.nodes ?? [];
    const offset = command.offset ?? 0,
      limit = command.limit ?? 40;
    const include = new Set(command.include);
    return {
      ...scope(),
      selectedNodeId: session.highlightedNode || session.focusedNode,
      nodes: nodes.slice(offset, offset + limit).map(nodeSummary),
      totalNodes: nodes.length,
      offset,
      nextOffset: offset + limit < nodes.length ? offset + limit : null,
      runs: current?.graph?.runs
        .filter((run) => run.nodeId || run.runId || run.error || run.status !== "idle")
        .map((run) => ({
          nodeId: run.nodeId ?? (run.runId ? `pending:${run.runId}` : null),
          status: run.status,
          error: run.error,
          ...(include.has("queue") ? { queuedMessages: run.runtime?.queuedMessages } : {}),
        })),
      ...(include.has("draft") ? { draft: draftSummary() } : {}),
      ...(include.has("models")
        ? {
            models: session.models.map(({ provider, id, name, input, thinkingLevels, reasoning, contextWindow }) => ({
              provider,
              id,
              name,
              input,
              thinkingLevels,
              reasoning,
              contextWindow,
            })),
          }
        : {}),
      ...(include.has("personas")
        ? { personas: (settings.settings?.app.personas ?? []).map(({ name }) => ({ name })) }
        : {}),
      ...(include.has("layout")
        ? {
            focusedNodeId: session.focusedNode,
            chatColumns: chatColumns(),
            viewport: view.viewport(),
            positions: view.positions().slice(offset, offset + limit),
            filter: view.filter(),
            filters: GRAPH_FILTERS,
            search: view.search(),
            minimap: layout.minimapEnabled,
          }
        : {}),
    };
  }
  function node(id: string | null | undefined) {
    const found = session.current?.projection.nodes.find((node) => node.id === id);
    if (!found)
      throw new Error(`Canvas node not found: ${id ?? "(missing nodeId)"}. Inspect the canvas for current IDs.`);
    return found;
  }
  function target(id: string | null) {
    if (id !== null && (node(id).running || node(id).forkable === false))
      throw new Error("This node cannot start a new branch");
    if (!session.current?.runtime.available) throw new Error("The current session is read-only or unavailable");
    if (
      id === null &&
      (session.current.projection.nodes.length ||
        session.current.graph?.runs.some((run) => run.status === "running") ||
        session.pendingPrompt)
    )
      throw new Error(
        "This session already has a root or a running prompt. Select a relevant settled nodeId to continue or fork. A new session is appropriate only when its work needs a separate root.",
      );
    if (!session.current.graph && (session.current.runtime.isStreaming || session.pendingPrompt))
      throw new Error("The current session is still running");
    return id;
  }
  function text(command: CanvasCommand) {
    if (command.text === undefined) throw new Error("text is required");
    return command.text;
  }
  function queueTarget(command: CanvasCommand) {
    if (!command.nodeId || !session.current) throw new Error("A running nodeId is required");
    return canvasRun(session.current, command.nodeId, command.queueId);
  }
  async function editDraft(command: CanvasCommand, check: () => void) {
    const draft = view.draft();
    if (!draft.visible) throw new Error("Open a draft with compose first");
    if (draft.state.busy || draft.state.readingImages) throw new Error("The draft is busy");
    if (command.provider !== undefined || command.modelId !== undefined) {
      const model = session.models.find((model) => model.provider === command.provider && model.id === command.modelId);
      if (!model) throw new Error("Choose provider/modelId from inspect's models list");
      await view.model(model);
      check();
    }
    if (command.thinkingLevel !== undefined) view.thinking(command.thinkingLevel);
    if (command.promptOverride !== undefined) {
      if (
        command.promptOverride &&
        !settings.settings?.app.personas?.some((persona) => persona.name === command.promptOverride?.name)
      )
        throw new Error("Choose an existing persona from inspect");
      draft.state.promptOverride = command.promptOverride;
    }
    if (command.worktree !== undefined) draft.state.worktree = command.worktree;
    if (command.worktreeBranch !== undefined) draft.state.worktreeBranch = command.worktreeBranch;
    if (command.text !== undefined) draft.state.text = command.text;
    if (command.images !== undefined) draft.state.images = command.images;
    view.rebuild();
  }
  return async (command: CanvasCommand, resolved?: CanvasScope): Promise<unknown> => {
    const generation = view.generation(),
      request = session.viewRequest;
    const project = workspace.project;
    const check = () => {
      if (
        generation !== view.generation() ||
        request !== session.viewRequest ||
        project !== workspace.project ||
        (resolved && (!project || projectId(project) !== resolved.projectId)) ||
        (command.action !== "openSession" &&
          command.canvasId !== undefined &&
          (session.loading ||
            session.creating ||
            command.canvasId !== session.current?.session.id ||
            (resolved && resolved.path !== session.current.session.path)))
      )
        throw new Error("The canvas session changed. Inspect it again before acting.");
    };
    check();
    if (command.action === "inspect") return inspect(command);
    if (
      command.action === "read" ||
      command.action === "updateTask" ||
      command.action === "delegate" ||
      command.action === "tasks"
    )
      throw new Error("Tasks require the delegation host");
    if (command.action === "compose" || command.action === "send") target(command.nodeId);
    else if (command.action === "submit") target(view.draft().parentId);
    else if (command.action === "retry") {
      target(command.nodeId);
      if (!node(command.nodeId).hasError) throw new Error("Only a failed node can be retried");
    } else if (command.nodeId && previewBefore.has(command.action)) node(command.nodeId);
    if (previewBefore.has(command.action) && layout.mode === "pixie" && !layout.pixiePreviewOpen) {
      showPreview();
      await nextTick();
      check();
    }
    let result: unknown;
    switch (command.action) {
      case "openSession": {
        const project = workspace.project;
        if (!resolved?.path) throw new Error("An authorized canvasId is required to open a session");
        await session.open(resolved.path, undefined, true, command.canvasId);
        if (
          workspace.project !== project ||
          session.current?.session.path !== resolved.path ||
          session.current.session.id !== command.canvasId
        )
          throw new Error("The session changed while opening; inspect again");
        break;
      }
      case "newSession": {
        const project = workspace.project;
        if (!project) throw new Error("Open a project before creating a session");
        if (session.creating) throw new Error("A new session is already being prepared");
        const created = await session.createFresh(command.sessionName);
        await nextTick();
        if (!created || workspace.project !== project || session.current?.session.path !== created.session.path)
          throw new Error("The session changed while creating it; inspect again");
        showPreview();
        return { ok: true, action: command.action, ...scope() };
      }
      case "select":
        await view.select(node(command.nodeId).id);
        break;
      case "highlight":
        session.highlightedNode = node(command.nodeId).id;
        break;
      case "openPanel":
        if (!session.current?.graph) throw new Error("Side panels require a graph session");
        await view.openPanel(node(command.nodeId).id);
        break;
      case "closePanel": {
        const id = node(command.nodeId).id;
        if (layout.mode === "canvas") layout.closeChatColumn(id);
        else if (session.focusedNode === id) await layout.setCollapsed("chat", true);
        break;
      }
      case "compose":
      case "send":
        if (view.draft().state.busy) throw new Error("The draft is being submitted");
        if (command.action === "send" && !command.text?.trim() && !command.images?.length)
          throw new Error("Provide text or images to send");
        await view.compose(target(command.nodeId), command.direction);
        check();
        await editDraft(command, check);
        check();
        if (command.action === "compose") break;
        // Recheck after asynchronous draft edits in case a root was created meanwhile.
        target(command.nodeId);
        // send uses the same visible draft and submission path as the human.
        if (!(await view.submit())) throw new Error(view.draft().state.error || "The task could not be submitted");
        result = { submitted: true, nodeId: session.focusedNode };
        break;
      case "draft":
        await editDraft(command, check);
        check();
        break;
      case "submit": {
        await editDraft(command, check);
        check();
        const draft = view.draft();
        target(draft.parentId);
        if (!draft.state.text.trim() && !draft.state.images.length && !draft.state.files?.length)
          throw new Error("The draft is empty");
        if (!(await view.submit())) throw new Error(draft.state.error || "The task could not be submitted");
        result = { submitted: true, nodeId: session.focusedNode };
        break;
      }
      case "cancelDraft":
        if (view.draft().state.busy) throw new Error("The draft is being submitted");
        view.cancel();
        break;
      case "retry": {
        const value = node(command.nodeId);
        target(value.id);
        if (!value.hasError) throw new Error("Only a failed node can be retried");
        await view.retry(value.id);
        break;
      }
      case "stop":
      case "steer":
      case "followUp":
        throw new Error("Run controls require the execution host");
      case "editQueued":
      case "removeQueued":
      case "steerQueued":
        if (!command.queueId) throw new Error("queueId is required");
        await session.control({
          action: "updateQueuedMessage",
          id: command.queueId,
          ...(command.action === "editQueued"
            ? { operation: "edit", text: text(command) }
            : { operation: command.action === "removeQueued" ? "remove" : "steer" }),
          ...queueTarget(command),
        });
        break;
      case "clearQueue":
        await session.control({ action: "clearQueue", ...queueTarget(command) });
        break;
      case "label": {
        const value = node(command.nodeId);
        if (!view.canLabel(value.id))
          throw new Error("This node cannot be labeled while its branch is running or read-only");
        await session.control({ action: "setLabel", entryId: value.userEntryId, label: text(command) });
        break;
      }
      case "delete":
        if (!session.current?.runtime.available || node(command.nodeId).running)
          throw new Error("That node is running or read-only");
        if (session.deleteBlockedReason) throw new Error(session.deleteBlockedReason);
        await view.delete(node(command.nodeId).id);
        break;
      case "export": {
        if (!session.current?.graph) throw new Error("Export requires a graph session");
        const value = node(command.nodeId);
        if (value.running || !session.current.runtime.available) throw new Error("That node is running or read-only");
        result = await view.export(value.id);
        break;
      }
      case "recover":
        if (!session.current) throw new Error("No session is open");
        await session.open(session.current.session.path, undefined, true, command.canvasId);
        break;
      case "search":
        await view.setSearch(text(command));
        break;
      case "filter":
        if (!GRAPH_FILTERS.includes(command.filter as GraphFilter)) throw new Error("Unknown canvas filter");
        view.setFilter(command.filter as GraphFilter);
        break;
      case "move":
        if (command.x === undefined || command.y === undefined) throw new Error("x and y are required");
        view.move(node(command.nodeId).id, command.x, command.y, command.branch ?? false);
        break;
      case "viewport": {
        const viewport = view.viewport();
        if (!viewport) throw new Error("The canvas viewport is not ready");
        const zoom = command.zoom ?? viewport.zoom;
        if (zoom < 0.25 || zoom > 1.6) throw new Error("zoom must be between 0.25 and 1.6");
        await view.setViewport({ x: command.x ?? viewport.x, y: command.y ?? viewport.y, zoom });
        break;
      }
      case "center":
        await view.center(command.nodeId ? node(command.nodeId).id : undefined);
        break;
      case "tidy":
        await view.tidy();
        break;
      case "minimap":
        if (command.enabled === undefined) throw new Error("enabled is required");
        if (command.enabled && layout.mode === "pixie" && !session.current)
          throw new Error("Open a canvas session before showing the minimap");
        if (layout.minimapEnabled !== command.enabled) await layout.toggleMinimap();
        break;
    }
    if (command.action !== "openSession" && command.action !== "recover") check();
    if (
      previewAfter.has(command.action) &&
      (command.action !== "search" || command.text) &&
      (command.action !== "minimap" || command.enabled)
    )
      showPreview();
    await nextTick();
    if (command.action !== "openSession" && command.action !== "recover") check();
    else if (session.current?.session.id !== command.canvasId || workspace.project !== project)
      throw new Error("The canvas session changed");
    const reply = { ok: true, canvasId: command.canvasId, action: command.action, nodeId: command.nodeId };
    switch (command.action) {
      case "openSession":
      case "recover":
        return { ...reply, ...scope() };
      case "compose":
      case "draft":
      case "retry":
      case "cancelDraft":
        return { ...reply, draft: draftSummary() };
      case "send":
      case "submit":
      case "export":
        return { ...reply, result };
      case "select":
      case "highlight":
        return { ...reply, selectedNodeId: session.highlightedNode || session.focusedNode };
      case "openPanel":
      case "closePanel":
        return { ...reply, chatColumns: chatColumns() };
      case "search":
        return { ...reply, search: view.search() };
      case "filter":
        return { ...reply, filter: view.filter() };
      case "viewport":
      case "center":
      case "tidy":
        return { ...reply, viewport: view.viewport() };
      case "move":
        return {
          ...reply,
          position: view.positions().find((item) => item.id === command.nodeId),
          branch: command.branch ?? false,
        };
      case "minimap":
        return { ...reply, enabled: layout.minimapEnabled };
      case "label":
        return { ...reply, label: node(command.nodeId).label ?? "" };
      case "editQueued":
      case "removeQueued":
      case "steerQueued":
        return { ...reply, queueId: command.queueId };
      default:
        return reply;
    }
  };
}
