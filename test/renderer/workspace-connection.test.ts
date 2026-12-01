import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "../../src/renderer/api";
import { i18n } from "../../src/renderer/i18n";
import { useWorkspaceConnection } from "../../src/renderer/features/workbench/use-workspace-connection";
import type { DirectoryListing } from "../../src/shared/types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function listing(path: string, name: string): DirectoryListing {
  return { path, entries: [{ name, path: `${path}/${name}`, kind: "directory" }] };
}

beforeEach(() => {
  vi.clearAllMocks();
  setActivePinia(createPinia());
});
afterEach(() => vi.restoreAllMocks());

function setup() {
  let connection!: ReturnType<typeof useWorkspaceConnection>;
  const wrapper = mount(
    defineComponent({
      setup() {
        connection = useWorkspaceConnection();
        return () => null;
      },
    }),
    { global: { plugins: [i18n] } },
  );
  return { connection, wrapper };
}

it("keeps the newest remote directory request when replies finish out of order", async () => {
  const oldRequest = deferred<DirectoryListing>();
  const newRequest = deferred<DirectoryListing>();
  vi.spyOn(desktop, "invoke").mockImplementation((async (route, input?: { path?: string }) => {
    if (route !== "remote.directories") return [];
    return input?.path === "/old" ? oldRequest.promise : newRequest.promise;
  }) as typeof desktop.invoke);
  const { connection, wrapper } = setup();
  try {
    const oldBrowse = connection.browseRemoteDirectory("/old");
    const newBrowse = connection.browseRemoteDirectory("/new");
    expect(connection.remoteDirectoryBusy.value).toBe(true);
    expect(connection.remoteDirectories.value).toEqual([]);

    newRequest.resolve(listing("/new", "new-child"));
    await newBrowse;
    expect(connection.remoteBrowseRoot.value).toBe("/new");
    expect(connection.remoteDirectories.value.map((entry) => entry.name)).toEqual(["new-child"]);
    expect(connection.remoteDirectoryBusy.value).toBe(false);

    oldRequest.resolve(listing("/old", "stale-child"));
    await oldBrowse;
    expect(connection.remoteBrowseRoot.value).toBe("/new");
    expect(connection.remoteDirectories.value.map((entry) => entry.name)).toEqual(["new-child"]);
  } finally {
    wrapper.unmount();
  }
});

it("invalidates the in-flight listing as soon as the user edits the path draft", async () => {
  const pending = deferred<DirectoryListing>();
  vi.spyOn(desktop, "invoke").mockImplementation((async (route) => {
    if (route === "remote.directories") return pending.promise;
    return [];
  }) as typeof desktop.invoke);
  const { connection, wrapper } = setup();
  try {
    connection.remoteBrowseRoot.value = "/old";
    const browsing = connection.browseRemoteDirectory("/old");
    connection.draftRemoteDirectory();
    expect(connection.remoteDirectoryBusy.value).toBe(false);
    expect(connection.remoteDirectories.value).toEqual([]);

    pending.resolve(listing("/old", "stale-child"));
    await browsing;
    expect(connection.remoteBrowseRoot.value).toBe("");
    expect(connection.remoteDirectories.value).toEqual([]);
  } finally {
    wrapper.unmount();
  }
});

it("clears stale entries on failure and retries the same typed path", async () => {
  let attempts = 0;
  vi.spyOn(desktop, "invoke").mockImplementation((async (route) => {
    if (route !== "remote.directories") return [];
    if (++attempts === 1) return listing("/old", "old-child");
    if (attempts === 2) throw new Error("EACCES: permission denied, scandir '/denied'");
    return listing("/denied", "recovered-child");
  }) as typeof desktop.invoke);
  const { connection, wrapper } = setup();
  try {
    await connection.browseRemoteDirectory("/old");
    expect(connection.remoteDirectories.value).toHaveLength(1);

    await connection.browseRemoteDirectory("/denied");
    expect(connection.remoteBrowseRoot.value).toBe("");
    expect(connection.remoteDirectories.value).toEqual([]);
    expect(connection.wslError.value).toContain("EACCES");

    await connection.browseRemoteDirectory("/denied");
    expect(connection.remoteBrowseRoot.value).toBe("/denied");
    expect(connection.remoteDirectories.value.map((entry) => entry.name)).toEqual(["recovered-child"]);
    expect(connection.wslError.value).toBe("");
  } finally {
    wrapper.unmount();
  }
});

it("invalidates a pending listing and removes the previous host contents when the host changes", async () => {
  const stale = deferred<DirectoryListing>();
  const connect = deferred<never>();
  vi.spyOn(desktop, "invoke").mockImplementation((async (route) => {
    if (route === "remote.directories") return stale.promise;
    if (route === "ssh.connect") return connect.promise;
    return [];
  }) as typeof desktop.invoke);
  const { connection, wrapper } = setup();
  try {
    connection.remoteBrowseRoot.value = "/old-host";
    connection.remoteDirectories.value = listing("/old-host", "old-host-child").entries;
    const browsing = connection.browseRemoteDirectory("/old-host/slow");
    const switching = connection.connectSsh({ host: "fixture-two", cwd: "~", browse: true });

    expect(connection.remoteBrowseRoot.value).toBe("");
    expect(connection.remoteDirectories.value).toEqual([]);
    expect(connection.remoteDirectoryBusy.value).toBe(false);

    stale.resolve(listing("/old-host/slow", "stale-child"));
    await browsing;
    expect(connection.remoteBrowseRoot.value).toBe("");
    expect(connection.remoteDirectories.value).toEqual([]);

    connect.reject(new Error("fixture host unavailable"));
    await switching;
    expect(connection.wslError.value).toBe("fixture host unavailable");
    expect(connection.remoteDirectories.value).toEqual([]);
  } finally {
    wrapper.unmount();
  }
});
