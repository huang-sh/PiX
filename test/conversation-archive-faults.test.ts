import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { requestConversationArchive } from "../src/core/archive/conversation-archive-client.js";
import { archiveConversationTree } from "../src/core/archive/conversation-archive.js";

test("disconnecting a worker settles its requests even if its replacement starts before exit", async (t) => {
  class Child extends EventEmitter {
    connected = true;
    channel = { ref() {}, unref() {} };
    messages: any[] = [];
    ref() {}
    unref() {}
    send(message: any, callback: (error?: Error) => void) {
      this.messages.push(message);
      callback();
    }
  }
  const children: Child[] = [];
  t.mock.method(childProcess, "spawn", () => {
    const child = new Child();
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    for (const child of children) child.emit("exit", 1);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const request = {
    projectPath: "/synthetic",
    sessionPath: "/synthetic/session",
    agentDir: "/synthetic/disconnect-test",
  };
  const first = requestConversationArchive(request, new AbortController().signal).then(
    () => "resolved",
    () => "rejected",
  );
  const old = children[0]!;
  old.connected = false;
  old.emit("disconnect");
  const next = requestConversationArchive(request, new AbortController().signal);
  const replacement = children[1]!;
  old.emit("exit", 1);
  replacement.emit("message", { id: replacement.messages[0].id, result: { generated: 0 } });
  await next;
  assert.equal(
    await Promise.race([first, delay(50).then(() => "pending")]),
    "rejected",
    "the disconnected process must not leave an old summary permanently busy",
  );
});

test(
  "a staging cleanup error must not leave the session permanently locked",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pix-summary-permission-"));
    let locked: string | undefined;
    t.after(() => {
      if (locked && existsSync(locked)) chmodSync(locked, 0o700);
      rmSync(root, { recursive: true, force: true });
    });
    const options = {
      root,
      projectPath: "/synthetic",
      sessionPath: "/synthetic/session.jsonl",
      data: {
        header: { type: "session", version: 3, id: "permission-test" },
        entries: [
          {
            type: "message",
            id: "user",
            parentId: null,
            timestamp: "2026-11-14T00:00:00Z",
            message: { role: "user", content: "original" },
          },
        ],
      },
      agent: { model: "synthetic", summarize: async () => "Original summary" },
    };
    const first = await archiveConversationTree(options);
    const before = readFileSync(first.path, "utf8"),
      project = dirname(dirname(first.path));
    options.data.entries[0]!.message.content = "changed";
    options.agent.summarize = async () => {
      locked = join(
        project,
        readdirSync(project).find((name) => name.startsWith(".pending-"))!,
      );
      writeFileSync(join(locked, "inaccessible"), "synthetic fault");
      chmodSync(locked, 0);
      return "Changed summary";
    };
    await assert.rejects(archiveConversationTree(options), /EACCES|EPERM/);
    assert.equal(readFileSync(first.path, "utf8"), before);
    chmodSync(locked!, 0o700);
    options.agent.summarize = async () => "Recovered summary";
    const retry = await archiveConversationTree(options);
    assert.match(readFileSync(retry.path, "utf8"), /Recovered summary/);
  },
);

test("restart recovers the previous tree and retries a temporarily blocked publish", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pix-summary-publication-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = {
    root,
    projectPath: "/synthetic",
    sessionPath: "/synthetic/session.jsonl",
    data: {
      header: { type: "session", version: 3, id: "publication-test" },
      entries: [
        {
          type: "message",
          id: "user",
          parentId: null,
          timestamp: "2026-11-14T00:00:00Z",
          message: { role: "user", content: "Keep the published summary" },
        },
      ],
    },
    agent: { model: "synthetic", summarize: async () => "Previously published summary" },
  };
  const initial = await archiveConversationTree(options);
  const session = dirname(initial.path),
    project = dirname(session);
  // Staging and backup keep the hash identity: the visible session directory may be renamed.
  const key = createHash("sha256")
    .update(JSON.stringify(String(options.data.header.id)))
    .digest("hex")
    .slice(0, 20);
  const backup = join(project, `.previous-${key}`),
    stage = join(project, `.pending-${key}`);
  renameSync(session, backup);
  mkdirSync(stage);
  writeFileSync(join(stage, "partial"), "unfinished generation");
  options.agent.summarize = async () => {
    throw new Error("Recovered summaries must be reused");
  };
  const rename = fs.promises.rename;
  let publishAttempts = 0;
  const mock = t.mock.method(fs.promises, "rename", async (...[from, to]: Parameters<typeof rename>) => {
    if (from === stage && to === session && ++publishAttempts === 1)
      throw Object.assign(new Error("Staged directory is busy"), { code: "EPERM" });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  let retry: Awaited<ReturnType<typeof archiveConversationTree>>;
  try {
    retry = await archiveConversationTree(options);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(publishAttempts, 2);
  assert.equal(retry.generated, 0);
  assert.equal(retry.reused, 1);
  assert.match(readFileSync(retry.path, "utf8"), /Previously published summary/);
  assert.equal(existsSync(stage), false);
  assert.equal(existsSync(backup), false);

  const controller = new AbortController();
  const published = readFileSync(retry.path, "utf8");
  const index = join(project, "index.md");
  const publishedIndex = readFileSync(index, "utf8");
  const busy = Object.assign(new Error("Staged directory is busy"), { code: "EPERM" });
  let cancel = false;
  const blocked = t.mock.method(fs.promises, "rename", async (...[from, to]: Parameters<typeof rename>) => {
    if (from === stage && to === session) {
      if (cancel) controller.abort();
      throw busy;
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(archiveConversationTree(options), (error: unknown) => error === busy);
    assert.equal(readFileSync(retry.path, "utf8"), published);
    assert.equal(readFileSync(index, "utf8"), publishedIndex);
    assert.equal(existsSync(stage), false);
    assert.equal(existsSync(backup), false);
    cancel = true;
    await assert.rejects(archiveConversationTree({ ...options, signal: controller.signal }), { name: "AbortError" });
  } finally {
    blocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(retry.path, "utf8"), published);
  assert.equal(readFileSync(index, "utf8"), publishedIndex);
  assert.equal(existsSync(stage), false);
  assert.equal(existsSync(backup), false);
});

test("cancelling a lock waiter leaves the owner's staging files intact and permits a later retry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pix-summary-lock-cancel-"));
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  t.after(() => {
    release();
    rmSync(root, { recursive: true, force: true });
  });
  const options = {
    root,
    projectPath: "/synthetic",
    sessionPath: "/synthetic/session.jsonl",
    data: {
      header: { type: "session", version: 3, id: "lock-cancel" },
      entries: [
        {
          type: "message",
          id: "user",
          parentId: null,
          timestamp: "2026-11-15T00:00:00Z",
          message: { role: "user", content: "Retain the owner's files" },
        },
      ],
    },
    agent: {
      model: "synthetic",
      summarize: async () => {
        entered();
        await held;
        return "Owner summary";
      },
    },
  };
  const owner = archiveConversationTree(options);
  await started;
  const project = join(root, readdirSync(root)[0]!);
  const stage = join(
    project,
    readdirSync(project).find((name) => name.startsWith(".pending-"))!,
  );
  const sentinel = join(stage, "owner-sentinel");
  writeFileSync(sentinel, "owned");
  // A fresh module has its own in-memory guard, so the second writer must wait on the filesystem lock.
  const independent = await import(
    new URL("../src/core/archive/conversation-archive.js?lock-cancel-test", import.meta.url).href
  );
  let calls = 0;
  const abort = new AbortController();
  const waiter = independent.archiveConversationTree({
    ...options,
    signal: abort.signal,
    agent: {
      model: "synthetic",
      summarize: async () => {
        calls++;
        return "Must not run";
      },
    },
  });
  const cancelled = assert.rejects(waiter, { name: "AbortError" });
  await delay(100);
  abort.abort();
  await cancelled;
  assert.equal(calls, 0);
  assert.equal(readFileSync(sentinel, "utf8"), "owned");
  release();
  const published = await owner;
  const retry = await independent.archiveConversationTree({
    ...options,
    agent: {
      model: "synthetic",
      summarize: async () => {
        throw new Error("Must reuse owner's result");
      },
    },
  });
  assert.equal(retry.reused, 1);
  assert.match(readFileSync(published.path, "utf8"), /Owner summary/);
  assert.ok(readdirSync(project).every((name) => !name.startsWith(".pending-") && !name.endsWith(".lock")));
});
