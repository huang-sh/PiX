import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GraphLayoutStore } from "../src/core/graph/graph-layout-store.js";
import { createAppRoutes } from "../src/core/routes/app-routes.js";
import { forwardRemoteRoute } from "../src/core/routes/remote-routes.js";
import { createSessionRoutes } from "../src/core/routes/session-routes.js";
import { createSettingsRoutes } from "../src/core/routes/settings-routes.js";
import { projectId, type ProjectInfo, type SessionGraphLayout } from "../src/shared/types.js";

test("GraphLayoutStore persists per-session layouts under ~/.pix/graph-layouts and isolates local & remote projects", () => {
  const home = mkdtempSync(join(tmpdir(), "pix-graph-layout-store-"));
  try {
    const store = new GraphLayoutStore(home);
    const localProject = "local:/workspace/app";
    const remoteProject = "ssh:devbox:/srv/app";
    const sessionA = "/workspace/app/sessions/a.jsonl";
    const remoteSessionA = "/srv/app/sessions/a.jsonl";

    assert.equal(store.get(localProject, sessionA), null);

    const localLayout: SessionGraphLayout = {
      version: 1,
      sessionId: "sess-a",
      nodes: {
        "turn:1": { x: 420, y: 180 },
        "turn:2": { x: 840, y: 310, branch: true },
      },
      viewports: {
        canvas: { x: -120, y: 40, zoom: 0.9 },
        pixie: { x: 10, y: 20, zoom: 0.65 },
      },
      focusedNode: "turn:2",
    };
    const remoteLayout: SessionGraphLayout = {
      version: 1,
      nodes: { "turn:r1": { x: 100, y: 200 } },
      viewports: { canvas: { x: 5, y: 15, zoom: 1.1 } },
    };

    store.save(localProject, sessionA, localLayout);
    store.save(remoteProject, remoteSessionA, remoteLayout);

    // Local and remote sessions use separate files under ~/.pix/graph-layouts.
    const localFile = store.filePath(localProject, sessionA);
    const remoteFile = store.filePath(remoteProject, remoteSessionA);
    assert.notEqual(localFile, remoteFile);
    assert.ok(localFile.startsWith(join(home, ".pix", "graph-layouts")));
    assert.ok(existsSync(localFile));
    assert.ok(existsSync(remoteFile));

    const loadedLocal = store.get(localProject, sessionA);
    assert.deepEqual(loadedLocal, {
      ...localLayout,
      projectId: localProject,
      sessionPath: sessionA,
    });
    const loadedRemote = store.get(remoteProject, remoteSessionA);
    assert.deepEqual(loadedRemote, {
      ...remoteLayout,
      projectId: remoteProject,
      sessionPath: remoteSessionA,
    });

    // Immediate back-to-back overwrites are visible right away (cache coherence).
    store.save(localProject, sessionA, {
      version: 1,
      nodes: { "turn:1": { x: 555, y: 222 } },
      focusedNode: "turn:1",
    });
    assert.deepEqual(store.get(localProject, sessionA)?.nodes, { "turn:1": { x: 555, y: 222 } });
    assert.equal(store.get(localProject, sessionA)?.focusedNode, "turn:1");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("GraphLayoutStore deletes empty layout files and empty project directories", () => {
  const home = mkdtempSync(join(tmpdir(), "pix-graph-layout-empty-"));
  try {
    const store = new GraphLayoutStore(home);
    const project = "local:/proj";
    const session = "/proj/s1.jsonl";

    store.save(project, session, { version: 1, nodes: { "turn:1": { x: 300, y: 150 } } });
    assert.equal(existsSync(store.filePath(project, session)), true);

    store.save(project, session, { version: 1 });
    assert.equal(store.get(project, session), null);
    assert.equal(existsSync(store.filePath(project, session)), false);
    assert.equal(existsSync(store.projectDir(project)), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("GraphLayoutStore tolerates corrupt files and cleans up on delete / deleteProject", () => {
  const home = mkdtempSync(join(tmpdir(), "pix-graph-layout-faults-"));
  try {
    const store = new GraphLayoutStore(home);
    const project = "wsl:Ubuntu-22.04:/home/dev/repo";
    const s1 = "/home/dev/repo/s1.jsonl";
    const s2 = "/home/dev/repo/s2.jsonl";

    // Corrupt JSON on disk returns null instead of throwing.
    const corruptFile = store.filePath(project, s1);
    mkdirSync(dirname(corruptFile), { recursive: true });
    writeFileSync(corruptFile, "{not valid json");
    assert.equal(store.get(project, s1), null);

    // Invalid fields inside valid JSON are dropped while valid fields survive.
    writeFileSync(
      corruptFile,
      JSON.stringify({
        version: 1,
        nodes: {
          "turn:ok": { x: 10, y: 20, branch: true },
          "draft:root": { x: 1, y: 2 },
          "pending:run1": { x: 1, y: 2 },
          "turn:bad": { x: "nope", y: 5 },
        },
        viewports: {
          canvas: { x: 1, y: 2, zoom: 0 },
          pixie: { x: 3, y: 4, zoom: 0.8 },
        },
        focusedNode: "pending:run1",
      }),
    );
    assert.deepEqual(store.get(project, s1), {
      version: 1,
      nodes: { "turn:ok": { x: 10, y: 20, branch: true } },
      viewports: { pixie: { x: 3, y: 4, zoom: 0.8 } },
    });

    // Deleting a single session leaves siblings intact; deleteProject removes everything.
    store.save(project, s2, { version: 1, focusedNode: "turn:2" });
    store.delete(project, s1);
    assert.equal(store.get(project, s1), null);
    assert.equal(store.get(project, s2)?.focusedNode, "turn:2");

    store.deleteProject(project);
    assert.equal(store.get(project, s2), null);
    assert.equal(existsSync(store.projectDir(project)), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("settings routes expose graphLayout.get, save, and delete", async () => {
  const home = mkdtempSync(join(tmpdir(), "pix-graph-layout-routes-"));
  try {
    const graphLayouts = new GraphLayoutStore(home);
    const routes = createSettingsRoutes({ graphLayouts } as never);
    const target = { projectId: "local:/demo", sessionPath: "/demo/s.jsonl" };

    assert.equal(await routes["graphLayout.get"](target), null);
    await routes["graphLayout.save"]({
      ...target,
      layout: { version: 1, nodes: { "turn:a": { x: 12, y: 34 } } },
    });
    assert.deepEqual((await routes["graphLayout.get"](target))?.nodes, { "turn:a": { x: 12, y: 34 } });

    await routes["graphLayout.delete"](target);
    assert.equal(await routes["graphLayout.get"](target), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("session.delete (local and remote) and app.forgetProject clean up persisted graph layouts", async () => {
  const home = mkdtempSync(join(tmpdir(), "pix-graph-layout-cleanup-"));
  try {
    const graphLayouts = new GraphLayoutStore(home);

    // 1. Local session.delete
    const localProject: ProjectInfo = { name: "local-app", path: join(home, "local-app") };
    const localSession = join(home, "local-app", "s1.jsonl");
    const localPid = projectId(localProject);
    graphLayouts.save(localPid, localSession, { version: 1, nodes: { "turn:1": { x: 10, y: 20 } } });
    const sessionRoutes = createSessionRoutes({
      graphLayouts,
      project: localProject,
      entryFor: () => undefined,
      files: { managed: (p: string) => p, deleteAt: () => {} },
      platform: { confirm: async () => true },
      settings: { bundle: () => ({ app: { confirmDestructiveActions: false } }) },
      registry: {
        busy: () => false,
        dispose: async (_p: string, fn: () => void) => fn(),
      },
      sessions: async () => [],
      rememberProject: () => {},
      emit: () => {},
      current: undefined,
    } as never);
    await sessionRoutes["session.delete"]({ path: localSession, confirmed: true });
    assert.equal(graphLayouts.get(localPid, localSession), null);

    // 2. Remote session.delete via forwardRemoteRoute
    const remoteProject: ProjectInfo = {
      name: "remote-app",
      path: "/srv/remote-app",
      remote: { kind: "ssh", host: "devbox" },
    };
    const remoteSession = "/srv/remote-app/s2.jsonl";
    const remotePid = projectId(remoteProject);
    graphLayouts.save(remotePid, remoteSession, { version: 1, focusedNode: "turn:2" });
    const remoteSlot = {
      project: remoteProject,
      settings: { app: {} },
      client: { request: async () => ({ sessions: [] }) },
    };
    await forwardRemoteRoute(
      {
        graphLayouts,
        platform: { confirm: async () => true },
        settings: { bundle: () => ({ app: { confirmDestructiveActions: false } }) },
        pool: { active: () => remoteSlot, touch: () => {}, slot: () => remoteSlot },
        rememberProject: () => {},
        rememberSnapshot: () => {},
        viewRequest: 1,
      } as never,
      { route: "session.delete", input: { path: remoteSession, confirmed: true } },
      1,
    );
    assert.equal(graphLayouts.get(remotePid, remoteSession), null);

    // 3. app.forgetProject removes the entire project layout directory
    const forgotten: ProjectInfo = { name: "old-app", path: join(home, "old-app") };
    const forgottenPid = projectId(forgotten);
    graphLayouts.save(forgottenPid, join(home, "old-app", "a.jsonl"), { version: 1, focusedNode: "turn:a" });
    graphLayouts.save(forgottenPid, join(home, "old-app", "b.jsonl"), { version: 1, focusedNode: "turn:b" });
    const appRoutes = createAppRoutes({
      graphLayouts,
      project: localProject,
      viewRequest: 1,
      pool: { slot: () => undefined, forgetHost: () => {} },
      registry: { hasBusy: () => false, disposeProject: async () => {} },
      settings: { forgetProject: () => {} },
      projectGroups: () => [],
    } as never);
    await appRoutes["app.forgetProject"]({ id: forgottenPid }, 1);
    assert.equal(existsSync(graphLayouts.projectDir(forgottenPid)), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("layout cleanup failures do not break local/remote session.delete or app.forgetProject", async () => {
  const failingLayouts = {
    delete: () => {
      throw new Error("EBUSY: layout file locked");
    },
    deleteProject: () => {
      throw new Error("EPERM: layout directory locked");
    },
  };
  const localProject: ProjectInfo = { name: "local-app", path: "/tmp/local-app" };
  const localSession = "/tmp/local-app/s1.jsonl";
  const emitted: unknown[] = [];
  const sessionRoutes = createSessionRoutes({
    graphLayouts: failingLayouts,
    project: localProject,
    entryFor: () => undefined,
    files: { managed: (p: string) => p, deleteAt: () => {} },
    platform: { confirm: async () => true },
    settings: { bundle: () => ({ app: { confirmDestructiveActions: false } }) },
    registry: {
      busy: () => false,
      dispose: async (_p: string, fn: () => void) => fn(),
    },
    sessions: async () => [],
    rememberProject: () => {},
    emit: (event: unknown) => emitted.push(event),
    current: { session: { path: localSession } },
  } as never);
  const localResult = await sessionRoutes["session.delete"]({ path: localSession, confirmed: true });
  assert.deepEqual(localResult, { sessions: [] });
  assert.ok(emitted.length > 0);

  const remoteProject: ProjectInfo = {
    name: "remote-app",
    path: "/srv/remote-app",
    remote: { kind: "ssh", host: "devbox" },
  };
  const remoteSlot = {
    project: remoteProject,
    settings: { app: {} },
    client: { request: async () => ({ sessions: [] }) },
  };
  let remembered = false;
  const remoteResult = await forwardRemoteRoute(
    {
      graphLayouts: failingLayouts,
      platform: { confirm: async () => true },
      settings: { bundle: () => ({ app: { confirmDestructiveActions: false } }) },
      pool: { active: () => remoteSlot, touch: () => {}, slot: () => remoteSlot },
      rememberProject: () => {
        remembered = true;
      },
      rememberSnapshot: () => {},
      viewRequest: 1,
    } as never,
    { route: "session.delete", input: { path: "/srv/remote-app/s2.jsonl", confirmed: true } },
    1,
  );
  assert.deepEqual(remoteResult, { sessions: [] });
  assert.equal(remembered, true);

  const appRoutes = createAppRoutes({
    graphLayouts: failingLayouts,
    project: localProject,
    viewRequest: 1,
    pool: { slot: () => undefined, forgetHost: () => {} },
    registry: { hasBusy: () => false, disposeProject: async () => {} },
    settings: { forgetProject: () => {} },
    projectGroups: () => [{ id: "remaining" }],
  } as never);
  const groups = await appRoutes["app.forgetProject"]({ id: "local:/tmp/old-app" }, 1);
  assert.deepEqual(groups, [{ id: "remaining" }]);
});
