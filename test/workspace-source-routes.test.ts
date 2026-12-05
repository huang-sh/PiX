import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MainController } from "../src/core/controller.js";
import type { Platform } from "../src/core/platform.js";
import { GraphFiles, type BranchRecord } from "../src/core/graph/graph-files.js";
import { encodeSession } from "../src/core/session/session-codec.js";
import type { FileDocument, RawSessionEntry, SessionSnapshot } from "../src/shared/types.js";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pix-source-files-")));
process.env.PIX_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

const platform: Platform = {
  async pickProject() {
    return undefined;
  },
  async pickSession() {
    return undefined;
  },
  async confirm() {
    return false;
  },
  async openExternal() {},
  async openPath() {},
  async openWith() {},
  async openWithApps() {
    return [];
  },
  async openWithApp() {},
  showItemInFolder() {},
  quit() {},
};

test("historical worktree file routes resolve source entries and reject stale or unknown sources", async () => {
  const project = join(home, "project");
  const worktree = join(home, "worktree");
  mkdirSync(project);
  mkdirSync(worktree);
  writeFileSync(join(project, "same.txt"), "original checkout");
  writeFileSync(join(worktree, "same.txt"), "worktree result");
  const controller = new MainController(project, platform, "remote-project");
  const session = join(controller.files.dir!, "history.jsonl");
  const timestamp = "2026-01-01T00:00:00Z";
  const header = { type: "session", version: 3, id: "history", cwd: project, timestamp };
  const message = (id: string, parentId: string | null, role: string): RawSessionEntry => ({
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role, content: id },
  });
  const baseline = [message("root", null, "user"), message("root-answer", "root", "assistant")];
  const branch: BranchRecord = {
    id: "worktree",
    parentId: "main",
    forkEntryId: "root-answer",
    requestId: "task",
    request: { text: "task" },
    inherited: { root: "root", "root-answer": "root-answer" },
    baseline,
    header: { ...header, id: "worktree", cwd: worktree },
    status: "idle",
    runId: "task-run",
  };
  const graph = new GraphFiles(session);
  try {
    mkdirSync(controller.files.dir!, { recursive: true });
    writeFileSync(session, encodeSession({ header, entries: baseline }));
    graph.acquire();
    graph.create(branch, {
      header: branch.header,
      entries: [...baseline, message("task", "root-answer", "user"), message("answer", "task", "assistant")],
    });
    graph.release();
    const opened = (await controller.invoke("session.open", { path: session })) as SessionSnapshot;
    const sourceSession = opened.session.path;
    await controller.invoke("session.branchWindow", {
      session: sourceSession,
      leafId: "worktree:answer",
      limit: 2,
      bytes: 4 << 20,
    });
    const input = { session: sourceSession, entryId: "worktree:task", path: "same.txt" };
    const path = await controller.invoke("workspace.resolvePath", input);
    assert.equal(path, join(worktree, "same.txt"));
    const document = (await controller.invoke("workspace.read", { path })) as FileDocument;
    assert.equal(document.content, "worktree result");
    assert.equal(
      await controller.invoke("workspace.resolvePath", { ...input, entryId: "root" }),
      join(project, "same.txt"),
    );
    assert.equal(
      await controller.invoke("workspace.resolvePath", { ...input, path: join(project, "same.txt") }),
      join(project, "same.txt"),
    );
    await assert.rejects(
      controller.invoke("workspace.resolvePath", { ...input, session: "another-session" }),
      /Session changed/,
    );
    await assert.rejects(
      controller.invoke("workspace.resolvePath", { ...input, entryId: "unknown" }),
      /source session entry/i,
    );
  } finally {
    graph.release();
    await controller.closeAll();
  }
});
