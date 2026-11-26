import { readFileSync } from "node:fs";
import type { SessionSnapshot, SessionSummary } from "../shared/types.js";
import { projectId } from "../shared/types.js";
import type { RouteHandlers } from "../shared/contracts.js";
import { pixieProjectMemory, type ProjectMemoryIndex } from "../shared/pixie-prompt.js";
import type { MainController } from "./controller.js";
import { durableWrite } from "./durable-write.js";
import { headlessCanvas } from "./pixie-headless-canvas.js";
import { pixieWorkspace } from "./paths.js";

/** The controller surface Pixie's routes act on. */
type PixieView = Pick<MainController, "pixie" | "host" | "project" | "invoke" | "platform" | "settings">;

/** A headless canvas for terminal-driven Pixie turns: this project's session tree, no view. */
export function headlessCanvasFor(conversation: SessionSnapshot, view: PixieView) {
  const stateFile = conversation.session.path + ".canvas";
  const project = view.project && projectId(view.project);
  let path: string | undefined;
  try {
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    if (saved?.project === project && typeof saved.path === "string") path = saved.path;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return headlessCanvas({
    project: () => view.project,
    listSessions: () => view.project ? view.invoke("session.list") as Promise<SessionSummary[]> : Promise.resolve([]),
    openSession: path => view.invoke("session.open", { path, projectOnly: true }) as Promise<SessionSnapshot>,
    createSession: () => view.invoke("agent.control", { action: "newSession" }) as Promise<SessionSnapshot>,
    control: (path, input) => view.invoke("agent.control", input, path) as Promise<SessionSnapshot>,
  }, path, selected => durableWrite(stateFile, JSON.stringify({ project, path: selected })));
}

/** Keeps Pixie's project context on the project the view shows; a host without Pixie ignores it. */
export function selectPixieProject(view: PixieView, switched = false, viewChange = false) {
  const project = view.project;
  view.host.pixie?.selectProject(project, async () => {
    if (project && (!view.project || projectId(view.project) !== projectId(project))) throw new Error("Project changed");
    const indexes = project ? await view.invoke("memory.indexes") as ProjectMemoryIndex[] : [];
    return pixieProjectMemory(indexes, Boolean(project?.remote));
  }, switched, async input => {
    if (!project || !view.project || projectId(view.project) !== projectId(project)) throw new Error("Project changed");
    return view.invoke("memory.read", input) as Promise<string>;
  }, view, viewChange, async path => {
    if (!project || project !== view.project) throw new Error("Project changed");
    const prepared = await view.invoke("session.prepare", { path }) as { path: string };
    if (project !== view.project) throw new Error("Project changed");
    return { project, session: prepared.path };
  });
}

/** Pixie's host routes for one client view. */
export function createPixieRoutes(view: PixieView) {
  const selectProject = () => selectPixieProject(view);
  return {
    "pixie.ensure": async (v) => {
      return view.pixie.ensureForProject(view.project, selectProject, v.prewarm === true);
    },
    "pixie.send": async (v) => {
      // Live turns drive the desktop's visible canvas; headless turns (the
      // terminal) address the host's session tree without one.
      const { canvas: mode, ...input } = v;
      return view.pixie.send(input, mode === "headless" ? { forSession: snapshot => headlessCanvasFor(snapshot, view) } : command => {
        if (!view.platform.canvas) throw new Error("This client has no canvas");
        return view.platform.canvas(command);
      }, selectProject);
    },
    "pixie.stop": async () => {
      return view.pixie.stop();
    },
    "pixie.newSession": async () => {
      return view.pixie.newSession(selectProject);
    },
    "pixie.sessions": async () => {
      return { sessions: await view.pixie.sessions() };
    },
    "pixie.switchSession": async (v) => {
      return view.pixie.switchSession(v.path, selectProject);
    },
    "pixie.tasks": async (v) => ({ tasks: view.pixie.tasks.rows(v.conversationId) }),
    "pixie.previewPrompt": async (v) => {
      return { text: await view.pixie.promptPreview(v) };
    },
    "pixie.reveal": async () => {
      view.platform.showItemInFolder(pixieWorkspace());
      return;
    },
    "pixie.clearHistory": async () => {
      if (
        view.settings.bundle().app.confirmDestructiveActions &&
        !(await view.platform.confirm("Delete every Pixie conversation and cancel its pending follow-ups?", pixieWorkspace()))
      )
        return { cancelled: true };
      return view.pixie.clearHistory(selectProject);
    },
    "pixie.reload": async () => {
      return view.pixie.reload();
    },
  } satisfies Partial<RouteHandlers>;
}
