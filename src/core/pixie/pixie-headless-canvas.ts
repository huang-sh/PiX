import { createHash } from "node:crypto";
import type { CanvasCommand } from "../../shared/pixie-tools.js";
import { projectId } from "../../shared/types.js";
import type { AgentControl, ProjectInfo, SessionSnapshot, SessionSummary } from "../../shared/types.js";

/**
 * Canvas answers without a desktop view: terminal-driven Pixie turns address
 * the host's session tree directly. Branch work (inspect, new_session,
 * delegate, steer, follow_up, stop) mirrors the renderer's semantics; view,
 * draft and panel operations belong to a visible canvas and fail with a clear
 * reason. Delegation itself never arrives here — PixieRuntime resolves it
 * through inspect and the shared task journal.
 */
export interface HeadlessCanvasDeps {
  project(): ProjectInfo | null;
  listSessions(): Promise<SessionSummary[]>;
  openSession(path: string): Promise<SessionSnapshot>;
  createSession(sessionName?: string): Promise<SessionSnapshot>;
  control(path: string, input: AgentControl): Promise<SessionSnapshot>;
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

export function headlessCanvas(deps: HeadlessCanvasDeps, currentPath?: string, remember?: (path: string) => void) {
  const select = (path: string) => {
    remember?.(path);
    currentPath = path;
  };
  const resolvePath = async (checkProject: () => void) => {
    if (currentPath) return currentPath;
    const recent = (await deps.listSessions()).sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified))[0];
    checkProject();
    if (!currentPath && recent) select(recent.path);
    return currentPath;
  };
  const context = () => {
    const project = deps.project();
    const scope = JSON.stringify([project && projectId(project), currentPath ?? null]);
    return "h:" + createHash("sha256").update(scope).digest("hex").slice(0, 16);
  };
  const checkContext = (command: CanvasCommand) => {
    if (command.context !== context()) throw new Error("The canvas session changed. Inspect it again before acting.");
  };
  const scope = (snapshot: SessionSnapshot) => ({
    context: context(),
    project: deps.project(),
    session: { id: snapshot.session.id, path: snapshot.session.path },
    available: snapshot.runtime.available,
  });
  /** The running run of a node's branch, mirroring the renderer's queue target. */
  const runningRun = (snapshot: SessionSnapshot, nodeId: string) => {
    const node = snapshot.projection.nodes.find((node) => node.id === nodeId);
    if (!node) throw new Error(`Canvas node not found: ${nodeId}. Inspect the canvas for current IDs.`);
    const run = snapshot.graph?.runs.find(
      (run) => run.branchId === (node.branchId ?? "main") && run.status === "running",
    );
    if (!run) throw new Error("That branch is no longer running");
    return { graphId: snapshot.graph!.id, branchId: run.branchId, runId: run.runId };
  };

  return async (command: CanvasCommand): Promise<unknown> => {
    const project = deps.project();
    const checkProject = () => {
      if (deps.project() !== project) throw new Error("The project changed; inspect again");
    };
    if (command.action === "inspect") {
      if (command.context) checkContext(command);
      const path = await resolvePath(checkProject);
      const expectedContext = context();
      checkProject();
      if (!path)
        return {
          context: context(),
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
      const snapshot = await deps.openSession(path);
      checkContext({ ...command, context: expectedContext });
      checkProject();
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
    }
    if (command.action === "openSession") {
      checkContext(command);
      const snapshot = await deps.openSession(command.sessionPath!);
      checkContext(command);
      checkProject();
      select(snapshot.session.path);
      return { ok: true, action: command.action, ...scope(snapshot) };
    }
    // newSession is how an empty project gets its first session; it must not
    // be blocked by the no-session guard below.
    if (command.action === "newSession") {
      checkContext(command);
      const snapshot = await deps.createSession(command.sessionName);
      checkContext(command);
      checkProject();
      select(snapshot.session.path);
      return { ok: true, action: command.action, ...scope(snapshot) };
    }
    const path = await resolvePath(checkProject);
    checkProject();
    if (!path) throw new Error("No session exists yet; create one with canvas_new_session");
    checkContext(command);
    const snapshot = await deps.openSession(path);
    checkProject();
    checkContext(command);
    switch (command.action) {
      case "steer":
      case "followUp": {
        if (!command.text?.trim() && !command.images?.length) throw new Error("Provide text or images");
        await deps.control(
          path,
          snapshot.graph
            ? {
                action: command.action,
                text: command.text ?? "",
                images: command.images,
                ...runningRun(snapshot, command.nodeId!),
              }
            : { action: command.action, text: command.text ?? "", images: command.images },
        );
        return { ok: true, context: context(), action: command.action, nodeId: command.nodeId };
      }
      case "stop": {
        await deps.control(
          path,
          snapshot.graph ? { action: "branchAbort", ...runningRun(snapshot, command.nodeId!) } : { action: "abort" },
        );
        return { ok: true, context: context(), action: command.action, nodeId: command.nodeId };
      }
      default:
        throw new Error(`This headless context cannot ${command.action}; that operation needs the desktop canvas`);
    }
  };
}
