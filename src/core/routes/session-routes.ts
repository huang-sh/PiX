import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { RouteHandlers } from "../../shared/contracts.js";
import { isPromptImage } from "../../shared/images.js";
import { PromptAdmissionRejected } from "../../shared/request-status.js";
import {
  parseSessionJsonl,
  promptRecall,
  searchGraphNodeIds,
  unavailableRuntime,
  validateHistoryWindow,
  windowEntries,
} from "../../shared/session.js";
import {
  projectId,
  type AgentControl,
  type RawSessionEntry,
  type SessionHistoryWindow,
  type SessionSnapshot,
  type SessionSummary,
} from "../../shared/types.js";
import type { MainController } from "../controller.js";
import { catalogPolicy, isCatalogControl } from "../agent/catalog-control.js";
import { readProjectFile } from "../agent/pi-sdk.js";
import { debugLog } from "../debug-log.js";
import { sessionModifiedAt } from "../graph/graph-files.js";
import { readOnlySnapshot } from "../graph/graph-snapshot.js";
import { canonicalPath } from "../paths.js";
import { reloadPixie } from "../pixie/pixie-routes.js";
import { projectMemoryIndexes, projectSessionFile } from "../pixie/project-memory.js";
import { forwardRemoteRoute, migratesSession } from "./remote-routes.js";
import { confirmDeletion } from "../route-confirmation.js";
import { managedSessionFile, SessionFiles } from "../session/session-files.js";
import type { SessionEntry } from "../session/session-registry.js";
import type { RemoteHostClient } from "../remote/remote-host-client.js";

/**
 * A read-only snapshot of a session file and its branch sidecar, for a view
 * that owns no runtime for the session.
 */
export function fallback(path: string, files: SessionFiles, warn?: (message: string) => void): SessionSnapshot {
  const x = files.read(path),
    summary = files.list().find((s) => s.path === resolve(path)) ?? {
      id: String(x.header?.id ?? path),
      path: resolve(path),
      cwd: String(x.header?.cwd ?? files.cwd ?? path),
      created: String(x.header?.timestamp ?? new Date().toISOString()),
      modified: sessionModifiedAt(resolve(path), new Date().toISOString()),
      messageCount: x.entries.filter((e) => e.type === "message").length,
      firstMessage: "",
    };
  return readOnlySnapshot({ session: summary, entries: x.entries, runtime: unavailableRuntime() }, warn);
}

type SessionView = Pick<
  MainController,
  | "activeEntry"
  | "current"
  | "emit"
  | "entryFor"
  | "files"
  | "graphLayouts"
  | "host"
  | "platform"
  | "pixie"
  | "pool"
  | "progress"
  | "project"
  | "projectGroups"
  | "projectRuntime"
  | "registry"
  | "rememberProject"
  | "rememberSnapshot"
  | "remotePool"
  | "sessions"
  | "settings"
  | "sharedView"
  | "viewRequest"
  | "remoteClient"
>;

/** Session and agent routes: the view's own domain, served through its registry and the runtimes. */
export function createSessionRoutes(view: SessionView) {
  /** Entries read from the remote host's history, for the images a windowed snapshot no longer holds. */
  let remoteImages:
    | {
        client: RemoteHostClient;
        session: string;
        epoch?: string;
        source?: WeakRef<SessionSnapshot>;
        bytes: number;
        entries: Map<string, { promise: Promise<RawSessionEntry | undefined>; bytes: number }>;
      }
    | undefined;
  /** Keeps a background project's own history in step with what happened to one of its sessions. */
  const rememberOwnerProject = (entry: SessionEntry, update: (sessions: SessionSummary[]) => SessionSummary[]) => {
    if (!view.project || projectId(entry.project) === projectId(view.project)) return;
    const record = view.settings.projectHistory().find((item) => item.id === projectId(entry.project));
    if (record) view.settings.rememberProject(entry.project, update(record.sessions));
  };
  /** The snapshot a full-history read (paging, search, recall) falls back to
   * when no runtime serves the session: the view's own snapshot or a session
   * entry's read-only one. A live window whose runtime is gone cannot answer
   * those reads — serving it would fabricate the end of history — so it counts
   * as not open and the caller keeps its state and retries. */
  const readableSnapshotOf = (session: string, entry?: SessionEntry): SessionSnapshot => {
    const snapshot =
      view.current?.session.path === resolve(session)
        ? view.current
        : entry
          ? view.registry.snapshotOf(entry)
          : undefined;
    if (snapshot?.entriesComplete) return snapshot;
    throw new Error("Session is not open");
  };
  /** Older hosts expose image bytes through history pages. Share that read
   * across thumbnails/full-size views and all images in the same message. */
  const remoteImageEntry = async (snapshot: SessionSnapshot, entryId: string) => {
    const client = view.remoteClient!;
    const sameHistory = (other?: SessionSnapshot) =>
      other?.session.path === snapshot.session.path &&
      (snapshot.graph?.epoch ? other.graph?.epoch === snapshot.graph.epoch : other === snapshot);
    let cache = remoteImages;
    const epoch = snapshot.graph?.epoch;
    if (
      !cache ||
      cache.client !== client ||
      cache.session !== snapshot.session.path ||
      cache.epoch !== epoch ||
      (!epoch && cache.source?.deref() !== snapshot)
    )
      remoteImages = cache = {
        client,
        session: snapshot.session.path,
        epoch,
        source: epoch ? undefined : new WeakRef(snapshot),
        bytes: 0,
        entries: new Map(),
      };
    const valid = () => view.remoteClient === client && sameHistory(view.current);
    let item = cache.entries.get(entryId);
    if (item) {
      cache.entries.delete(entryId);
      cache.entries.set(entryId, item);
    } else {
      const target = cache;
      const trim = () => {
        while (target.bytes > 48 * 1024 * 1024 || target.entries.size > 128) {
          const key = target.entries.keys().next().value!;
          target.bytes -= target.entries.get(key)!.bytes;
          target.entries.delete(key);
        }
      };
      item = { bytes: 0, promise: Promise.resolve(undefined) };
      const pending = item;
      item.promise = forwardRemoteRoute(
        view,
        {
          route: "session.branchWindow",
          input: {
            session: snapshot.session.path,
            leafId: entryId,
            limit: 1,
            bytes: 4 << 20,
          },
        },
        view.viewRequest,
      )
        .then((value) => {
          const page = value as SessionHistoryWindow;
          validateHistoryWindow(page, snapshot.session.path, snapshot.graph?.epoch);
          if (!valid()) throw new Error("Session changed; reopen the image");
          const record = page.entries.find((entry) => entry.id === entryId);
          if (target.entries.get(entryId) === pending) {
            pending.bytes = record ? JSON.stringify(record).length * 2 : 0;
            target.bytes += pending.bytes;
            // Evict settled data as well as bounding the number of pending reads.
            trim();
            if (!record) target.entries.delete(entryId);
          }
          return record;
        })
        .catch((error) => {
          if (target.entries.get(entryId) === pending) target.entries.delete(entryId);
          throw error;
        });
      cache.entries.set(entryId, item);
      trim();
    }
    const record = await item.promise;
    if (!valid()) throw new Error("Session changed; reopen the image");
    return record;
  };
  /**
   * Re-binds an entry whose runtime moved to another session file (fork,
   * clone, deletion recovery). The key keeps the canonical realpath spelling
   * the registry compares; a miss falls back to the runtime's own spelling.
   */
  const followRuntimeFile = (entry: SessionEntry) => {
    let file = "";
    try {
      file = entry.runtime?.state().sessionFile ?? "";
    } catch {
      /* closed underneath us */
    }
    if (!file || file === entry.path) return;
    try {
      file = managedSessionFile(entry.dir, file);
    } catch {
      /* keep the runtime's spelling */
    }
    view.registry.rekey(entry, file);
  };
  /** Points every open session runtime at the project runtime's broker catalog. */
  const adoptProjectBroker = async () => {
    for (const entry of view.registry.liveEntries()) await entry.runtime?.adoptBroker(view.projectRuntime);
  };
  /** Re-reads the project runtime's catalog change into every open session, Pixie's worker included. */
  const pushCatalogs = async (input: AgentControl) => {
    for (const entry of view.registry.liveEntries())
      // Best-effort per session: one stale runtime must not fail the settings reply.
      try {
        await entry.runtime?.adoptCatalog(input);
      } catch (e) {
        debugLog("controller: adoptCatalog", e);
      }
    await reloadPixie(view.host);
  };
  /** Routes project defaults and catalogs independently of the selected session. */
  const controlAgent = async (
    input: AgentControl,
    sessionPath?: string,
  ): Promise<{ result: unknown; entry?: SessionEntry }> => {
    if (input.action === "setPromptCustomization") {
      // Remote desktops sync a host-wide default, including future sessions.
      // Existing runtimes and workers read this same source before each run.
      view.host.promptCustomization = input.customization;
      return { result: { ok: true } };
    }
    if (input.action === "newSession") {
      const entry = view.activeEntry();
      // A failed node deletion recovers by reusing the old close-and-create
      // semantics on the same runtime; otherwise a new session is a new entry
      // and the previous one keeps running in the background.
      if (
        entry?.runtime?.recovering &&
        !view.sharedView &&
        entry.dir &&
        view.files.dir &&
        canonicalPath(entry.dir) === canonicalPath(view.files.dir)
      ) {
        const result = await entry.runtime.control(input);
        followRuntimeFile(entry);
        return { result, entry };
      }
      if (!view.project) throw new Error("Open a project first");
      const project = view.project;
      const files = view.files;
      const result = await view.registry.create(
        project,
        files.dir,
        // Canonicalize through the session files service so junctioned and
        // symlinked projects key and look up the same entry.
        async () => files.managed(await view.projectRuntime.createSessionFile(input.sessionName)),
      );
      return { result, entry: view.registry.entry((result as SessionSnapshot).session.path) };
    }
    if (isCatalogControl(input)) {
      const result = await view.projectRuntime.control(input);
      // Every open session holds its own copy of the catalog, so a change has
      // to be pushed or the new model is invisible until the session reopens.
      if (input.action === "setBrokerProviders") await adoptProjectBroker();
      else if (["deploy", "sync", "revoke"].includes(catalogPolicy[input.action])) await pushCatalogs(input);
      return { result };
    }
    // The prompt preview works with or without an open session: an open one
    // answers with its live rendering, otherwise the project runtime builds a
    // throwaway in-memory session so the settings page never goes blank.
    if (input.action === "systemPromptPreview") {
      const entry = sessionPath ? view.entryFor(sessionPath)?.entry : view.activeEntry();
      const result = await (entry?.runtime ?? view.projectRuntime).control(input);
      return { result, entry };
    }
    const entry = sessionPath ? view.entryFor(sessionPath)?.entry : view.activeEntry();
    if (!entry?.runtime) throw new Error("Open a session first");
    if (view.sharedView && (input.action === "fork" || input.action === "clone")) {
      const runtime = entry.runtime;
      const result = await view.registry.create(entry.project, entry.dir, () =>
        runtime.copySession(input.action === "fork" ? input.entryId : undefined),
      );
      return { result, entry: view.registry.entry(result.session.path) };
    }
    const result = await entry.runtime.control(input);
    // Fork and clone move this runtime to the new session file they created;
    // the entry's key must follow it or the old row would serve the new file.
    if (migratesSession(input.action)) followRuntimeFile(entry);
    return { result, entry };
  };
  const stopSession = async (path: string, owner?: string) => {
    const entry = view.entryFor(path)?.entry;
    if (entry?.runtime && (!owner || projectId(entry.project) === owner)) {
      const runtime = entry.runtime;
      const runs = view.registry.snapshotOf(entry)?.graph?.runs.filter((run) => run.status === "running") ?? [];
      // Aborts are best-effort per run: one refusal must not fail the stop
      // while the other runs' aborts are already in flight.
      await Promise.allSettled(
        runs.map((run) => runtime.control({ action: "branchAbort", branchId: run.branchId, runId: run.runId })),
      );
      view.host.scheduleHistoryRefresh(entry);
      if (runtime.needsReopen)
        throw new Error(runtime.snapshot().graph?.storageError ?? "Session storage needs recovery");
      return { stopped: Boolean(runs.length) };
    }
    const slot = owner ? view.remotePool?.slot(owner) : view.remotePool?.active();
    if (slot) {
      if (!slot.client.connected) throw new Error("Remote host is not connected");
      slot.lastActivity = Date.now();
      // The desktop project id selects the host; the host resolves its own path.
      const result = await slot.client.request<{ stopped: boolean }>("session.stop", { path });
      const sessions = await slot.client.request<SessionSummary[]>("session.list");
      view.rememberProject(sessions, slot.project);
      view.emit({ type: "sessions", payload: { projects: view.projectGroups() } });
      return result;
    }
    if (owner && /^(?:ssh|wsl):/u.test(owner)) throw new Error("Remote host is not connected");
    return { stopped: false };
  };
  return {
    "session.image": async (v) => {
      // Read only already-opened snapshots, including cached remote images.
      // Look up the entry by ID so deletion cannot make an old index show a different image.
      const current = view.current?.session.path === v.session ? view.current : undefined;
      const entry = current ? view.activeEntry() : view.entryFor(v.session)?.entry;
      const snapshot = current ?? (entry ? view.registry.snapshotOf(entry) : undefined);
      let image: unknown;
      if (snapshot) {
        if (v.epoch && snapshot.graph?.epoch !== v.epoch) throw new Error("Session changed; reopen the image");
        // The snapshot's entries are a bounded window; the runtime holds the rest.
        let record = entry?.runtime?.entryById(v.entryId) ?? snapshot.entries.find((item) => item.id === v.entryId);
        if (!record && current && view.remoteClient) record = await remoteImageEntry(snapshot, v.entryId);
        const message = record?.message as { content?: unknown } | undefined;
        image = Array.isArray(message?.content) ? message.content[v.index] : undefined;
      } else {
        // Pixie's conversation worker is intentionally separate from the graph-session registry.
        image = await view.pixie.image(v);
      }
      if (!isPromptImage(image)) throw new Error("Image unavailable; reopen the session and try again");
      if (
        v.digest &&
        v.digest !== createHash("sha256").update(image.mimeType).update("\0").update(image.data).digest("hex")
      )
        throw new Error("Image changed; reopen the image");
      return image;
    },
    "session.branchWindow": async (v) => {
      const leafId = v.leafId ?? null;
      if (v.cold || v.canvasId) {
        if (!view.project || !leafId)
          throw new Error("A project and branch leaf are required for a persisted history read");
        return view.host.taskHistoryPage(view.project, v.session, leafId, v.limit, v.canvasId);
      }
      const entry =
        view.entryFor(v.session)?.entry ??
        (view.current?.session.path === resolve(v.session) ? view.activeEntry() : undefined);
      const byteLimit = v.bytes;
      if (entry?.runtime) return entry.runtime.branchWindow(leafId, v.limit, byteLimit);
      // A read-only fallback keeps its full entries; window them the same way.
      const snapshot = readableSnapshotOf(v.session, entry);
      return {
        ...windowEntries(snapshot.entries, leafId, v.limit, byteLimit),
        session: snapshot.session.path,
        epoch: snapshot.graph?.epoch,
      };
    },
    "memory.indexes": async () => {
      return projectMemoryIndexes(view.project!.path);
    },
    "memory.read": async (v) => {
      return readProjectFile(view.project!.path, v);
    },
    "session.search": async (v) => {
      const entry =
        view.entryFor(v.session)?.entry ??
        (view.current?.session.path === resolve(v.session) ? view.activeEntry() : undefined);
      if (entry?.runtime) return { nodeIds: entry.runtime.searchEntries(v.query) };
      const snapshot = readableSnapshotOf(v.session, entry);
      return { nodeIds: searchGraphNodeIds(snapshot.projection, snapshot.entries, v.query) };
    },
    "session.prompts": async (v) => {
      const entry =
        view.entryFor(v.session)?.entry ??
        (view.current?.session.path === resolve(v.session) ? view.activeEntry() : undefined);
      if (entry?.runtime) return { prompts: entry.runtime.promptRecall() };
      return { prompts: promptRecall(readableSnapshotOf(v.session, entry).entries) };
    },
    "session.stop": async (v) => {
      return stopSession(v.path, v.projectId);
    },
    "session.list": async (_v, request) => {
      return view.sessions().then((sessions) => {
        if (request === view.viewRequest) view.rememberProject(sessions);
        return sessions;
      });
    },
    "session.snapshot": async (v, _request, sessionPath) => {
      if (v.cold) {
        if (!view.project || !sessionPath)
          throw new Error("A project and session are required for a persisted snapshot");
        return view.host.canvasSnapshot(view.project, sessionPath, v.nodeId);
      }
      const entry = sessionPath ? view.entryFor(sessionPath)?.entry : view.activeEntry();
      const current = entry?.runtime ? entry.runtime.snapshot(v.nodeId) : sessionPath ? undefined : view.current;
      if (current && !v.nodeId && (!sessionPath || (entry && view.registry.isActive(entry)))) {
        view.current = current;
        view.emit({ type: "sessions", payload: { current, resync: true } });
        // Replay only the session in view; other buckets wait for their turn.
        const ledger =
          view.sharedView && view.registry.entry(current.graph?.id ?? "") ? view.host.progress : view.progress;
        for (const progress of ledger.replay(current.graph?.id)) view.emit(progress);
      }
      return current;
    },
    "session.prepare": async (v) => {
      const project = view.project!;
      const path = await projectSessionFile(view.files, v.path, v.canvasId);
      if (view.project !== project) throw new Error("Project selection changed");
      await view.registry.openBackground(project, dirname(path), path);
      return { path };
    },
    "session.requestStatus": async (v) =>
      view.host.taskRequestStatus(view.project!, v.session, v.requestId, v.canvasId, v.waitForNode),
    "session.open": async (v, request) => {
      const project = view.project!;
      const files = view.files;
      const p =
        v.projectOnly || v.canvasId ? await projectSessionFile(files, v.path, v.canvasId) : files.managed(v.path);
      if (request !== view.viewRequest) throw new Error("Project selection changed");
      const runtime = view.registry.entry(p)?.runtime;
      if (v.canvasId && runtime && runtime.snapshot().session.id !== v.canvasId)
        throw new Error("Canvas session identity changed");
      const snapshot = await view.registry.open(project, dirname(p), p, (error) => {
        const warn = (message: string) => {
          if (request === view.viewRequest) view.emit({ type: "notice", payload: { level: "warning", message } });
        };
        warn(`Read-only session: ${error instanceof Error ? error.message : String(error)}`);
        return fallback(p, files, warn);
      });
      // The registry refuses a snapshot for an entry it no longer owns, and a
      // concurrent delete or project removal can dispose this one between the
      // two steps; publishing then would resurrect what was just removed.
      if (!view.registry.entry(p)) throw new Error("Session was closed while opening");
      if (request === view.viewRequest && view.registry.isActive(view.registry.entry(p)!)) view.current = snapshot;
      view.rememberSnapshot(project, snapshot);
      return snapshot;
    },
    "session.import": async (v) => {
      const p = v?.path ?? (await view.platform.pickSession());
      if (!p) return null;
      try {
        await view.projectRuntime.validate(p);
      } catch (e) {
        debugLog("controller: session import validation", e);
      }
      const imported = view.files.import(p);
      return { imported, sessions: await view.sessions() };
    },
    "session.rename": async (v) => {
      const raw = v.path,
        name = v.name;
      const resolved = view.entryFor(raw);
      let renamed: SessionSnapshot | undefined;
      if (resolved?.entry.runtime) {
        // Renames go through the owning runtime; a static append would race
        // the background session's own writes.
        renamed = (await resolved.entry.runtime.control({ action: "setName", name })) as SessionSnapshot;
        // A list shows an open session as the host last confirmed it; nothing
        // else confirms the rename before the runtime's next snapshot.
        view.host.publishSnapshot(resolved.entry.project, renamed);
        if (view.registry.isActive(resolved.entry)) view.current = renamed;
      } else {
        // Unopened or read-only sessions append the rename on disk; the
        // path is either entry-validated or checked against the project in view.
        const p = resolved?.path ?? view.files.managed(raw);
        try {
          await view.projectRuntime.rename(p, name);
        } catch {
          view.files.renameAt(p, name);
        }
      }
      if (resolved)
        rememberOwnerProject(resolved.entry, (sessions) =>
          sessions.map((session) =>
            session.path === resolved.path || session.path === raw
              ? (renamed?.session ?? { ...session, name })
              : session,
          ),
        );
      const sessions = await view.sessions();
      view.rememberProject(sessions);
      return { sessions, current: view.current };
    },
    "session.delete": async (v) => {
      const resolved = view.entryFor(v.path);
      const p = resolved?.path ?? view.files.managed(v.path);
      if (!(await confirmDeletion(view.platform, view.settings.bundle(), p, v.confirmed)))
        return { cancelled: true, sessions: await view.sessions() };
      if (resolved?.entry && view.registry.busy(resolved.entry))
        throw new Error("Stop the running session before deleting it");
      if (v.pristineOnly === true) {
        // Undo of "create session" must never destroy a file that grew
        // content behind the journal's back: only a message-free file may
        // be unlinked, and anything unreadable counts as grown.
        let pristine = false;
        try {
          pristine = !parseSessionJsonl(readFileSync(p, "utf8")).entries.some((e) => e.type === "message");
        } catch {}
        if (!pristine) return { skipped: true, sessions: await view.sessions() };
      }
      // Disposal drains an open still in flight for this file — its late
      // settlement would otherwise resurrect the deleted session — and the
      // unlink runs inside the blocked window so no new open can build a
      // runtime between the close and the missing file.
      await view.registry.dispose(p, () => view.files.deleteAt(p));
      const ownerProject = resolved?.entry.project ?? view.project;
      if (ownerProject) {
        const pid = projectId(ownerProject);
        try {
          view.graphLayouts.delete(pid, p);
          if (v.path !== p) view.graphLayouts.delete(pid, v.path);
        } catch (error) {
          console.warn("[pix] graph layout cleanup failed:", error);
        }
      }
      // A racing open can have settled the view during the drain; capture
      // the viewed path only now so that view still clears.
      const currentPath = view.current?.session.path;
      const deletingCurrent = Boolean(currentPath && canonicalPath(currentPath) === p);
      if (resolved)
        rememberOwnerProject(resolved.entry, (sessions) =>
          sessions.filter((session) => session.path !== p && session.path !== v.path),
        );
      if (deletingCurrent) view.current = undefined;
      const sessions = await view.sessions();
      view.rememberProject(sessions);
      view.emit({ type: "sessions", payload: { deletedPath: deletingCurrent ? currentPath : v.path, sessions } });
      return { sessions };
    },
    "agent.control": async (v, request, sessionPath) => {
      const target = sessionPath ? view.entryFor(sessionPath)?.entry : undefined;
      const AdmissionError = v.action === "promptAt" ? PromptAdmissionRejected : Error;
      if (sessionPath && !target) throw new AdmissionError("Target session is not open");
      const owner = target ? projectId(target.project) : view.project ? projectId(view.project) : "";
      const startsWork = ["prompt", "promptAt", "steer", "followUp", "bash", "compact"].includes(v.action);
      if (startsWork && view.host.gitSwitches.has(owner))
        throw new AdmissionError("Wait for the Git branch switch to finish");
      if (startsWork) view.host.pendingAgentControls.set(owner, (view.host.pendingAgentControls.get(owner) ?? 0) + 1);
      try {
        const { result: r, entry } = await controlAgent(v, sessionPath);
        if (
          request === view.viewRequest &&
          r &&
          typeof r === "object" &&
          "projection" in r &&
          entry &&
          view.registry.isActive(entry)
        ) {
          view.current = r as SessionSnapshot;
          // Mutating actions append entries after the last agent event (e.g.
          // the node-footer usage record written when a prompt settles), and
          // the invoke reply only reaches the page that started the action —
          // a page reloaded mid-run loses it. Broadcast so every attached
          // renderer converges on the settled state. A background run's reply
          // carries its own snapshot and never drives the view.
          view.emit({ type: "sessions", payload: { current: view.current } });
        }
        return r;
      } finally {
        if (startsWork) {
          const remaining = view.host.pendingAgentControls.get(owner)! - 1;
          if (remaining) view.host.pendingAgentControls.set(owner, remaining);
          else view.host.pendingAgentControls.delete(owner);
        }
      }
    },
  } satisfies Partial<RouteHandlers>;
}
