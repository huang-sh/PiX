import type { ProjectGroup, SessionSummary } from "../../shared/types";

/** The library marks of decorated project rows: adopted whenever a list arrives, read whenever one is filtered. */
export function projectMarks(projects: ProjectGroup[]): { pinned: string[]; archivedSessions: string[] } {
  const pinned: string[] = [],
    archivedSessions: string[] = [];
  for (const record of projects)
    for (const session of record.sessions) {
      if (session.pinned) pinned.push(session.path);
      if (session.archived) archivedSessions.push(session.path);
    }
  return { pinned, archivedSessions };
}

/**
 * The navigator's project list: rows matching the query, archived ones only
 * on request, and pinned sessions ranked first within their project.
 */
export function filterProjects(
  projects: ProjectGroup[],
  text: string,
  { showArchived, marks }: { showArchived: boolean; marks: { pinned: string[]; archivedSessions: string[] } },
): ProjectGroup[] {
  const query = text.trim().toLowerCase();
  const pinned = new Set(marks.pinned),
    archived = new Set(marks.archivedSessions);
  const marked = (sessions: SessionSummary[]) =>
    sessions.map((session) => ({
      ...session,
      pinned: pinned.has(session.path) || undefined,
      archived: archived.has(session.path) || undefined,
    }));
  // Pinned sessions top their project group; last-modified recency orders
  // the rest, whatever order the list's source (SDK, remote host, history
  // snapshot) handed over.
  const ranked = (sessions: SessionSummary[]) =>
    [...sessions].sort(
      (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.modified.localeCompare(a.modified),
    );
  return projects
    .map((record) => {
      const projectMatch =
        !query ||
        `${record.project.name} ${record.project.path} ${
          record.project.remote?.kind === "ssh" ? record.project.remote.host : (record.project.remote?.distro ?? "")
        }`
          .toLowerCase()
          .includes(query);
      const sessions = marked(
        projectMatch
          ? record.sessions
          : record.sessions.filter((session) =>
              `${session.name ?? ""} ${session.firstMessage} ${session.id}`.toLowerCase().includes(query),
            ),
      );
      return {
        ...record,
        sessions: ranked(sessions.filter((session) => showArchived || !session.archived)),
      };
    })
    .filter(
      (record) =>
        (showArchived || !record.archived) &&
        (!query || record.sessions.length || record.project.name.toLowerCase().includes(query)),
    );
}
