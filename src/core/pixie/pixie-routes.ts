import { existsSync, readFileSync } from "node:fs";
import type { SessionHistoryWindow, SessionSnapshot, SessionSummary } from "../../shared/types.js";
import { projectId } from "../../shared/types.js";
import type { RouteHandlers } from "../../shared/contracts.js";
import type { GraphRequestStatus } from "../../shared/request-status.js";
import { pixieProjectMemory, type ProjectMemoryIndex } from "../../shared/pixie-prompt.js";
import { resolvePixieSkillPolicy } from "../../shared/pixie-settings.js";
import type { PixieReadResult } from "../../shared/pixie-tools.js";
import type { MainController } from "../controller.js";
import { debugLog } from "../debug-log.js";
import { durableWrite } from "../durable-write.js";
import type { HostContext } from "../host-context.js";
import { canonicalPath, pixieSessionDirs, pixieWorkspace } from "../paths.js";
import { confirmDeletion } from "../route-confirmation.js";
import { createSkillControls } from "../agent/pi-sdk.js";
import { checkCanvasParent, taskOutput } from "./pixie-tasks.js";
import { headlessCanvas } from "./pixie-headless-canvas.js";
import { archiveDelegationTarget } from "./project-memory.js";
import { readPixieNotes } from "./pixie-notes.js";

/** The controller surface Pixie's routes act on. */
type PixieView = Pick<MainController, "pixie" | "host" | "project" | "invoke" | "platform" | "settings" | "library">;

/** A headless canvas for terminal-driven Pixie turns: this project's session tree, no view. */
export function headlessCanvasFor(conversation: SessionSnapshot, view: Pick<PixieView, "project" | "invoke">) {
  const stateFile = conversation.session.path + ".canvas";
  const project = view.project && projectId(view.project);
  let path: string | undefined, canvasId: string | undefined;
  try {
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    if (saved?.project === project && typeof saved.path === "string") {
      path = saved.path;
      if (typeof saved.canvasId === "string") canvasId = saved.canvasId;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return headlessCanvas(
    {
      project: () => view.project,
      listSessions: () =>
        view.project ? (view.invoke("session.list") as Promise<SessionSummary[]>) : Promise.resolve([]),
      openSession: (path, canvasId) =>
        view.invoke("session.open", { path, projectOnly: true, canvasId }) as Promise<SessionSnapshot>,
      snapshot: (path) => view.invoke("session.snapshot", { cold: true }, path) as Promise<SessionSnapshot>,
      createSession: (sessionName) =>
        view.invoke("agent.control", { action: "newSession", sessionName }) as Promise<SessionSnapshot>,
    },
    path,
    (selected, id) => durableWrite(stateFile, JSON.stringify({ project, path: selected, canvasId: id })),
    canvasId,
  );
}

/**
 * Pixie's task host for the remote workspaces a view has pooled: every read
 * and control of a delegated run crosses its workspace's link.
 */
export function registerRemotePixieTasks(view: PixieView & Pick<MainController, "pool">) {
  return view.pixie.registerTaskHost({
    available: (project) => !!project.remote && Boolean(view.pool.slot(projectId(project))?.client.connected),
    canvases: (project) => view.pool.slot(projectId(project))!.client.request<SessionSummary[]>("session.list"),
    snapshot: (target) =>
      view.pool
        .slot(projectId(target.project))!
        .client.request<SessionSnapshot>("session.snapshot", undefined, undefined, target.session),
    prepare: async (target, nodeId) => {
      const client = view.pool.slot(projectId(target.project))?.client;
      if (!client?.connected) throw new Error("Remote task host is disconnected");
      const input = nodeId ? { nodeId } : undefined;
      const current = await client.request<SessionSnapshot | undefined>(
        "session.snapshot",
        { ...input, cold: true },
        undefined,
        target.session,
      );
      if (current?.runtime.available && current.graph) return current;
      if (!current) throw new Error("Remote canvas snapshot unavailable; reconnect its owning host");
      checkCanvasParent(current, target, nodeId ?? null);
      const { path } = await client.request<{ path: string }>("session.prepare", {
        path: target.session,
        canvasId: target.canvasId,
      });
      return client.request<SessionSnapshot>("session.snapshot", input, undefined, path);
    },
    requestStatus: (target) => {
      const client = view.pool.slot(projectId(target.project))?.client;
      if (!client?.hello?.requestStatus) return;
      return (requestId, waitForNode) =>
        client.request<GraphRequestStatus | undefined>("session.requestStatus", {
          session: target.session,
          canvasId: target.canvasId,
          requestId,
          ...(waitForNode ? { waitForNode } : {}),
        });
    },
    control: async (target, input) => {
      const slot = view.pool.slot(projectId(target.project));
      if (!slot?.client.connected) throw new Error("Remote task host is disconnected");
      slot.lastActivity = Date.now();
      if (input.action === "promptAt")
        return slot.client.request<SessionSnapshot>(
          "host.delegate",
          { ...input, canvasId: target.canvasId },
          undefined,
          target.session,
        );
      return slot.client.request<SessionSnapshot>("agent.control", input, undefined, target.session);
    },
    read: async (target, leafId, selection = 40) => {
      const client = view.pool.slot(projectId(target.project))?.client;
      if (!client?.connected) throw new Error("Remote task host is disconnected");
      const page = await client.request<SessionHistoryWindow>(
        "session.branchWindow",
        {
          session: target.session,
          canvasId: target.canvasId,
          leafId,
          limit: typeof selection === "number" ? selection : 1,
          bytes: 4 << 20,
          ...(client.hello?.requestStatus ? { cold: true } : {}),
        },
        undefined,
        target.session,
      );
      return taskOutput(leafId, selection, page);
    },
  });
}

/** Re-reads a model catalog change into Pixie's worker; a failed reload must not fail the settings reply. */
export async function reloadPixie(host: HostContext) {
  try {
    await host.pixie?.reload();
  } catch (e) {
    debugLog("pixie: reload after a catalog change", e);
  }
}

/**
 * Pixie's own session directories, appended to every usage scan: the
 * orchestrator's usage is counted as its own agent category in both scopes,
 * separate from the canvas execution sessions of any project.
 */
export function pixieUsageScans(host: HostContext): Array<{ dir: string }> {
  if (!host.pixie) return [];
  return pixieSessionDirs()
    .map((dir) => canonicalPath(dir))
    .filter((dir) => existsSync(dir))
    .map((dir) => ({ dir }));
}

/** Keeps Pixie's project context on the project the view shows; a host without Pixie ignores it. */
export function selectPixieProject(view: PixieView, switched = false, viewChange = false) {
  const project = view.project;
  view.host.pixie?.selectProject(project, {
    memory: async () => {
      if (project && (!view.project || projectId(view.project) !== projectId(project)))
        throw new Error("Project changed");
      const [indexes, notes] = await Promise.all([
        project ? (view.invoke("memory.indexes") as Promise<ProjectMemoryIndex[]>) : [],
        project && !project.remote ? readPixieNotes(project.path) : undefined,
      ]);
      return pixieProjectMemory(
        indexes,
        Boolean(project?.remote),
        resolvePixieSkillPolicy(view.settings.bundle().app.pixie).enabled,
        notes,
      );
    },
    readFile: async (input, conversation) => {
      const owner = project && projectId(project);
      if (!owner || !view.project || projectId(view.project) !== owner) throw new Error("Project changed");
      const result = (await view.invoke("memory.read", input)) as PixieReadResult;
      if (!view.project || projectId(view.project) !== owner) throw new Error("Project changed");
      const first = result.content[0];
      const target = first?.type === "text" && archiveDelegationTarget(input.path, first.text);
      if (target && target.legacyPath && target.nodeId && conversation) {
        const canvasId = await view.pixie.tasks.archivedCanvasId(
          view.project,
          conversation,
          target.legacyPath,
          target.nodeId,
        );
        if (!view.project || projectId(view.project) !== owner) throw new Error("Project changed");
        if (canvasId) return { ...result, details: { canvasId } };
      }
      return result;
    },
    view,
    switched,
    viewChange,
  });
}

/** Pixie's host routes for one client view. */
export function createPixieRoutes(view: PixieView) {
  const selectProject = () => selectPixieProject(view);
  const currentProject = () => (view.project ? projectId(view.project) : "");
  return {
    "pixie.ensure": async (v) => {
      return view.pixie.ensureForProject(view.project, selectProject, v.prewarm === true);
    },
    "pixie.send": async (v) => {
      // Live turns drive the desktop's visible canvas; headless turns (the
      // terminal) address the host's session tree without one.
      const { canvas: mode, ...input } = v;
      return view.pixie.send(
        input,
        mode === "headless"
          ? { forSession: (snapshot) => headlessCanvasFor(snapshot, view) }
          : (command, scope) => {
              if (scope && (!view.project || scope.projectId !== projectId(view.project)))
                throw new Error("Project changed");
              if (!view.platform.canvas) throw new Error("This client has no canvas");
              return view.platform.canvas(command, scope);
            },
        selectProject,
      );
    },
    "pixie.stop": async () => {
      return view.pixie.stop();
    },
    "pixie.newSession": async () => {
      return view.pixie.newSession(selectProject);
    },
    "pixie.sessions": async () => {
      // Pins and archives are the library's, keyed by path like a canvas session's.
      const { pinned, archivedSessions } = view.library.marks();
      const tasks = view.pixie.tasks.counts();
      const sessions = (await view.pixie.sessions(currentProject())).map((row) => ({
        ...row,
        tasks: tasks.get(row.id),
        pinned: pinned.includes(row.path) || undefined,
        archived: archivedSessions.includes(row.path) || undefined,
      }));
      return { sessions };
    },
    "pixie.switchSession": async (v) => {
      return view.pixie.switchSession(v.path, selectProject);
    },
    "pixie.rename": async (v) => {
      return (await view.pixie.renameSession(v.path, v.name)) ?? null;
    },
    "pixie.delete": async (v) => {
      const snapshot = await view.pixie.deleteSession(
        v.path,
        () => confirmDeletion(view.platform, view.settings.bundle(), v.path, v.confirmed),
        v.confirmed ? { token: v.deleteToken, currentProject } : { currentProject },
      );
      return snapshot === null ? { cancelled: true } : { snapshot };
    },
    "pixie.tasks": async (v) => {
      await view.pixie.tasks.restoreCanvasIds(v.conversationId);
      return { tasks: view.pixie.tasks.rows(v.conversationId) };
    },
    "pixie.previewPrompt": async (v) => {
      return { text: await view.pixie.promptPreview(v) };
    },
    "pixie.skills": async (input) => (await createSkillControls("pixie", pixieWorkspace())).run(input),
    "pixie.outputStyles": async () => ({ styles: await view.pixie.outputStyles() }),
    "pixie.reveal": async (v) => {
      view.platform.showItemInFolder(v.path ? view.pixie.conversationPath(v.path) : pixieWorkspace());
      return;
    },
    "pixie.clearHistory": async (v) => {
      if (
        !v.confirmed &&
        view.settings.bundle().app.confirmDestructiveActions &&
        !(await view.platform.confirm(
          "Delete every Pixie conversation and cancel its pending follow-ups?",
          pixieWorkspace(),
        ))
      )
        return { cancelled: true };
      return view.pixie.clearHistory(selectProject);
    },
    "pixie.reload": async () => {
      return view.pixie.reload();
    },
  } satisfies Partial<RouteHandlers>;
}
