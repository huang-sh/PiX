import type { DesktopEvent } from "../../shared/types.js";
import { projectId } from "../../shared/types.js";
import { sameHostPath } from "./remote-host-handles.js";
import type { RemotePoolHost, RemoteSlot } from "./remote-pool.js";

/**
 * Routes one event of a pooled host. Its history is remembered whichever
 * workspace is in view; live events and notices reach the desktop only from
 * the workspace currently shown.
 */
export function routeRemoteEvent(event: DesktopEvent, slot: RemoteSlot, host: RemotePoolHost): void {
  const project = slot.project;
  if (event.type === "ui.request" || event.type === "ui.dismiss") {
    const id = projectId(project);
    host.emit(
      event.type === "ui.request"
        ? { ...event, payload: { ...event.payload, projectId: id } }
        : { ...event, payload: { ...event.payload, projectId: id } },
    );
    return;
  }
  const viewed = host.view.project();
  const active = viewed?.remote ? projectId(viewed) === projectId(project) : false;
  if (event.type === "sessions") {
    const payload = event.payload;
    // A host's history uses host-local project ids; only this workspace's
    // rows belong to the slot, never to the project currently on screen.
    const sessions =
      payload.sessions ??
      payload.projects?.find((record) => !record.project.remote && sameHostPath(record.project.path, project.path))
        ?.sessions;
    if (sessions) host.rememberProject(sessions, project);
    if (payload.current) host.rememberSnapshot(project, payload.current);
    if (sessions || payload.current) host.emit({ type: "sessions", payload: { projects: host.projectGroups() } });
    if (!active) return;
    if (payload.deletedPath) {
      if (payload.deletedPath === slot.activePath) {
        slot.activePath = "";
        host.view.setCurrent(undefined);
      }
      // The deletion broadcast carries the surviving rows; without them it
      // would wipe the project's list in the renderer, so it is dropped.
      if (sessions) host.emit({ type: "sessions", payload: { deletedPath: payload.deletedPath, sessions } });
      return;
    }
    if (payload.current) {
      if (payload.current.session.path !== slot.activePath) return;
      host.view.setCurrent(payload.current);
    } else if (payload.projects || payload.sessions) return;
  }
  // Background hosts replay their own progress on session.snapshot. Keeping
  // it here by path would conflate identical paths on different machines,
  // and their notices are dropped too: an invisible workspace must not toast.
  if (!active) return;
  if (event.type === "agent") {
    const graphId = (event.payload as { graphId?: string } | null)?.graphId;
    if (graphId && graphId !== host.view.current()?.graph?.id) return;
  }
  host.emit(event);
}
