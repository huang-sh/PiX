import type { ProjectGroup, SessionSummary } from "../../shared/types";
import { desktop } from "../api";
import { track, trackEvent } from "../experimental/history";
import { i18n } from "../i18n";
import { useLayoutStore } from "./layout";

// Display name for a session row, falling back to the raw path when the
// session has never been named or prompted.
export function displayName(session: SessionSummary): string {
  return session.name || session.firstMessage || session.id;
}
interface LibraryView {
  sessions: SessionSummary[];
  projects: ProjectGroup[];
  applyLibrary(result: { sessions?: SessionSummary[]; projects: ProjectGroup[] }): void;
}

async function changeMark(
  value: boolean,
  kind: Parameters<typeof track>[0]["kind"],
  label: string,
  apply: (enabled: boolean) => Promise<void>,
) {
  await apply(value);
  track({
    kind,
    label,
    undo: async () => {
      await apply(!value);
      return true;
    },
    redo: async () => {
      await apply(value);
      return true;
    },
  });
}

export const libraryActions = {
  async forgetProject(this: LibraryView, id: string) {
    const name = this.projects.find((record) => record.id === id)?.project.name ?? id;
    this.projects = await desktop.invoke("app.forgetProject", { id });
    useLayoutStore().dropGraphLayoutCache(id);
    trackEvent({ kind: "removeDirectory", label: i18n.global.t("history.removeDirectory", { name }) });
  },
  pin(this: LibraryView, path: string, pinned: boolean) {
    const target = this.sessions.find((session) => session.path === path);
    const label = i18n.global.t(pinned ? "history.pin" : "history.unpin", {
      name: target ? displayName(target) : path,
    });
    return changeMark(pinned, "pin", label, async (pinned) =>
      this.applyLibrary(await desktop.invoke("library.pin", { path, pinned })),
    );
  },
  archiveSession(this: LibraryView, path: string, archived: boolean) {
    const target = this.sessions.find((session) => session.path === path);
    const label = i18n.global.t(archived ? "history.archiveSession" : "history.restoreSession", {
      name: target ? displayName(target) : path,
    });
    return changeMark(archived, archived ? "archiveSession" : "restoreSession", label, async (archived) =>
      this.applyLibrary(await desktop.invoke("library.archiveSession", { path, archived })),
    );
  },
  archiveProject(this: LibraryView, id: string, archived: boolean) {
    const name = this.projects.find((record) => record.id === id)?.project.name ?? id;
    const label = i18n.global.t(archived ? "history.archiveDirectory" : "history.restoreDirectory", { name });
    return changeMark(archived, archived ? "archiveDirectory" : "restoreDirectory", label, async (archived) =>
      this.applyLibrary(await desktop.invoke("library.archiveProject", { id, archived })),
    );
  },
};
