import { type CanvasScope, type CanvasCommand } from "../../shared/pixie-tools.js";
import { projectId } from "../../shared/types.js";
import type { ProjectInfo, SessionSnapshot, SessionSummary } from "../../shared/types.js";

export interface HeadlessCanvasDeps {
  project(): ProjectInfo | null;
  listSessions(): Promise<SessionSummary[]>;
  openSession(path: string, canvasId: string): Promise<SessionSnapshot>;
  snapshot(path: string): Promise<SessionSnapshot>;
  createSession(sessionName?: string): Promise<SessionSnapshot>;
}

const nodeSummary = (node: SessionSnapshot["projection"]["nodes"][number]) => {
  return {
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
  };
};

export function headlessCanvas(
  deps: HeadlessCanvasDeps,
  currentPath?: string,
  remember?: (path: string, canvasId: string) => void,
  currentId?: string,
) {
  const select = ({ path, id }: SessionSummary) => {
    remember?.(path, id);
    currentPath = path;
    currentId = id;
  };
  const scope = (snapshot: SessionSnapshot) => ({
    canvasId: snapshot.session.id,
    project: deps.project(),
    session: { id: snapshot.session.id, path: snapshot.session.path },
    available: snapshot.runtime.available,
  });
  return async (command: CanvasCommand, resolved?: CanvasScope): Promise<unknown> => {
    const project = deps.project();
    const initial = currentPath;
    const check = () => {
      if (deps.project() !== project || (resolved && (!project || projectId(project) !== resolved.projectId)))
        throw new Error("The project changed; inspect again");
      if (currentPath !== initial) throw new Error("The canvas session changed");
    };
    check();
    if (command.action === "newSession") {
      if (!project) throw new Error("Open a project before creating a canvas");
      const snapshot = await deps.createSession(command.sessionName);
      check();
      select(snapshot.session);
      return { ok: true, action: command.action, ...scope(snapshot) };
    }
    if (command.action !== "inspect" && command.action !== "openSession")
      throw new Error(`Cannot ${command.action}; that operation needs the desktop canvas`);
    let path = initial;
    if (command.canvasId) {
      if (!resolved?.path) throw new Error("An authorized canvasId is required");
      if (command.action !== "openSession" && path !== resolved.path) throw new Error("The canvas session changed");
      path = resolved.path;
    } else if (!path) {
      const sessions = await deps.listSessions();
      check();
      path = sessions.sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified))[0]?.path;
    }
    if (!path && command.action === "inspect") {
      return {
        canvasId: null,
        project: deps.project(),
        session: null,
        available: false,
        selectedNodeId: null,
        nodes: [],
        totalNodes: 0,
        offset: command.offset ?? 0,
        nextOffset: null,
        runs: [],
      };
    }
    if (!path) throw new Error("No session is selected");
    const snapshot =
      command.action === "openSession" ? await deps.openSession(path, command.canvasId) : await deps.snapshot(path);
    check();
    if (
      snapshot.session.path !== path ||
      (command.canvasId && command.canvasId !== snapshot.session.id) ||
      (command.action === "inspect" && currentId && currentId !== snapshot.session.id)
    )
      throw new Error("The canvas session changed");
    if (command.action === "openSession") {
      select(snapshot.session);
      return { ok: true, action: command.action, ...scope(snapshot) };
    }
    if (!currentId) select(snapshot.session);
    const offset = command.offset ?? 0,
      limit = command.limit ?? 40;
    const nodes = snapshot.projection.nodes;
    return {
      selectedNodeId: null,
      ...scope(snapshot),
      nodes: nodes.slice(offset, offset + limit).map(nodeSummary),
      totalNodes: nodes.length,
      offset,
      nextOffset: offset + limit < nodes.length ? offset + limit : null,
      runs:
        snapshot.graph?.runs
          .filter((run) => run.nodeId || run.runId || run.error || run.status !== "idle")
          .map((run) => ({
            nodeId: run.nodeId ?? (run.runId ? `pending:${run.runId}` : null),
            status: run.status,
            error: run.error,
          })) ?? [],
    };
  };
}
