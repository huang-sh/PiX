import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProjectInfo } from "../../shared/types.js";
import { projectId } from "../../shared/types.js";
import type { HostHandle } from "../../shared/remote-protocol.js";
import { debugLog } from "../debug-log.js";
import { pixHome } from "../paths.js";

/** Host workspace paths may differ from the slot's by a trailing slash. */
export const sameHostPath = (a: string, b: string) => a.replace(/\/+$/u, "") === b.replace(/\/+$/u, "");
export const sameHostHandle = (expected: HostHandle, candidate: HostHandle | undefined) =>
  candidate?.pid === expected.pid &&
  candidate.token === expected.token &&
  candidate.port === expected.port &&
  candidate.kind === expected.kind &&
  candidate.target === expected.target;

/** A persisted reattachment handle: lingering hosts outlive desktop sessions. */
export interface StoredHostHandle extends HostHandle {
  /** The host's canonical project path, so differently spelled lookups match. */
  path: string;
  /** Providers whose credentials this desktop deployed (removed on revoke). */
  pushedProviders?: string[];
}

/**
 * The hosts earlier desktop sessions left running, persisted so a later
 * session reattaches to a lingering host instead of racing a second one.
 */
export class RemoteHostHandles {
  private readonly handles = this.load();

  /** The handle of a lingering host that may own this project, by any spelling. */
  find(remote: NonNullable<ProjectInfo["remote"]>, cwd: string): { key: string; handle: StoredHostHandle } | undefined {
    const key = projectId({ name: "", path: cwd, remote });
    const direct = this.handles.get(key);
    if (direct) return { key, handle: direct };
    const target = remote.kind === "ssh" ? remote.host : remote.distro;
    for (const [id, handle] of this.handles)
      if (handle.kind === remote.kind && handle.target === target && sameHostPath(handle.path, cwd))
        return { key: id, handle };
    return undefined;
  }
  /** Remembers a live host so later sessions reattach instead of racing it. */
  remember(id: string, handle: HostHandle | undefined, path: string) {
    if (!handle) return;
    const previous = this.handles.get(id);
    this.handles.set(id, { ...handle, path, pushedProviders: previous?.pushedProviders });
    this.store();
  }
  /** Forgets a host; with its handle, only while that is still the remembered one. */
  forget(id: string, expected?: HostHandle) {
    if (expected && !sameHostHandle(expected, this.handles.get(id))) return;
    if (!this.handles.delete(id)) return;
    this.store();
  }
  /** Providers whose credentials this desktop deployed on the host. */
  pushed(id: string): string[] {
    return this.handles.get(id)?.pushedProviders ?? [];
  }
  setPushed(id: string, providers: string[]) {
    const handle = this.handles.get(id);
    if (!handle) return;
    handle.pushedProviders = providers;
    this.store();
  }
  /** Every remembered host with its pool key. */
  entries(): [string, StoredHostHandle][] {
    return [...this.handles.entries()];
  }
  private load(): Map<string, StoredHostHandle> {
    try {
      const raw = JSON.parse(readFileSync(join(pixHome(), ".pix", "remote-hosts.json"), "utf8")) as Record<
        string,
        StoredHostHandle
      >;
      return new Map(Object.entries(raw));
    } catch {
      return new Map();
    }
  }
  private store() {
    try {
      const file = join(pixHome(), ".pix", "remote-hosts.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(Object.fromEntries(this.handles), null, 2));
    } catch (error) {
      debugLog("remote-host-handles: store handles", error);
    }
  }
}
