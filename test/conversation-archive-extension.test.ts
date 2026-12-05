import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundArchive } from "../src/core/archive/extensions/conversation-archive.js";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { archiveHttpFixture } from "./archive-http-fixture.js";
import { GraphRuntime } from "../src/core/graph/graph-runtime.js";

async function until(check: () => boolean) {
  for (let i = 0; i < 1500; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Timed out waiting for extension state");
}

test(
  "inline extension toggles immediately without reloading or interrupting agent turns",
  { timeout: 30000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "pix-summary-extension-"));
    const agentDir = join(home, "agent"),
      cwd = join(home, "project");
    mkdirSync(agentDir);
    mkdirSync(cwd);
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ conversationArchive: { enabled: false } }));
    const oldProfile = process.env.PI_CODING_AGENT_DIR;
    const notices: unknown[] = [];
    const runtime = new GraphRuntime(
      cwd,
      join(home, "sessions"),
      (event) => {
        if ((event as any).type === "notice") notices.push(event);
      },
      async () => {},
    );
    runtime.main.agentDir = () => agentDir;
    runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
      cwd,
      agentDir: join(home, "host-agent"),
      settingsManager: pi.SettingsManager.create(cwd, agentDir),
      resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true },
    });
    const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      result.session.setActiveToolsByName([]);
      return result;
    };
    let releaseTurn = () => {};
    let calls = 0,
      signal: AbortSignal | undefined,
      release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = await archiveHttpFixture(async (_input, current) => {
      signal = current;
      calls++;
      await held;
      return "## Goal\nKeep each branch separate.";
    });
    server.install(agentDir);
    t.after(async () => {
      release();
      releaseTurn();
      await runtime.close();
      await server.close();
      if (oldProfile === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldProfile;
      rmSync(home, { recursive: true, force: true });
    });
    await runtime.create();
    await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
    faux.setResponses([fauxAssistantMessage("root reply")]);
    await runtime.control({ action: "prompt", text: "root question" });
    await until(() => !runtime.busy);
    assert.equal(calls, 0, "persisted disabled setting must not summarize");
    await assert.rejects(runtime.control({ action: "archiveConversation", graphId: runtime.graph!.main }), /disabled/);

    runtime.setConversationArchiveEnabled(true);
    await until(() => calls === 1);
    const active = (runtime as any).archive;
    const activeWork = active.work;
    assert.equal(runtime.busy, false, "a held summary never marks an agent busy");
    const originalSession = runtime.main.runtime.session;
    let turnEntered = false;
    faux.setResponses([
      async () => {
        await new Promise<void>((resolve) => {
          releaseTurn = resolve;
          turnEntered = true;
        });
        return fauxAssistantMessage("second reply");
      },
    ]);
    const turn = runtime.control({ action: "prompt", text: "continue while summary waits" });
    await until(() => turnEntered);
    assert.equal(signal?.aborted, false, "an ordinary turn does not abort the summary");
    runtime.setConversationArchiveEnabled(false);
    assert.equal(originalSession.isStreaming, true, "disabling summaries must not stop the active agent");
    releaseTurn();
    await turn;
    await until(() => !runtime.busy);
    assert.match(JSON.stringify(originalSession.sessionManager.getEntries()), /second reply/);
    assert.equal(active.enabled, false);
    assert.equal(runtime.main.runtime.session, originalSession, "switching never reloads the SDK session");
    await until(() => signal?.aborted === true);
    await assert.rejects(activeWork, /abort/i);
    assert.equal(calls, 1);
    assert.ok(
      readdirSync(join(cwd, ".pix", "memory"), { recursive: true }).every((path) => !String(path).endsWith("index.md")),
      "cancelled work cannot publish",
    );
    await assert.rejects(runtime.control({ action: "archiveConversation", graphId: runtime.graph!.main }), /disabled/);
    faux.setResponses([fauxAssistantMessage("third reply")]);
    await runtime.control({ action: "prompt", text: "continue while summaries are disabled" });
    await until(() => !runtime.busy);
    assert.equal(calls, 1);
    release();

    runtime.setConversationArchiveEnabled(true);
    await until(() => calls === 4 && !(runtime as any).archive?.work && !(runtime as any).archive?.check);
    const before = readFileSync(runtime.graph!.main, "utf8");
    const result = (await runtime.control({ action: "archiveConversation", graphId: runtime.graph!.main })) as {
      path: string;
    };
    assert.match(readFileSync(result.path, "utf8"), /Keep each branch separate/);
    assert.equal(readFileSync(runtime.graph!.main, "utf8"), before, "summary does not mutate the source session");
    assert.equal(calls, 4, "reenable summarizes the root, settled tail and overview; refresh reuses all three");
    assert.deepEqual(notices, []);
  },
);

test("closing a session drains cancelled summary file work before returning", { timeout: 10000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pix-summary-close-"));
  const path = join(home, "summary");
  const lockfile = createRequire(import.meta.url)("proper-lockfile");
  const runtime = new GraphRuntime(
    home,
    null,
    () => {},
    async () => {},
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let signal: AbortSignal | undefined;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const background = ((runtime as any).archive = new BackgroundArchive({
    canRun: () => true,
    generate: async (current: AbortSignal) => {
      signal = current;
      const unlock = await lockfile.lock(path, { realpath: false });
      entered();
      try {
        await new Promise<void>((resolve) => current.addEventListener("abort", () => resolve(), { once: true }));
        current.throwIfAborted();
        throw new Error("Expected cancellation");
      } finally {
        await held;
        await unlock();
        writeFileSync(path, "cleanup complete");
      }
    },
    onError: () => assert.fail("cancel is not an error notice"),
  }));
  t.after(async () => {
    release();
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const work = background.run();
  const cancelled = assert.rejects(work, { name: "AbortError" });
  await started;
  assert.equal(existsSync(`${path}.lock`), true);
  let closed = false;
  const closing = runtime.close().then(() => {
    closed = true;
  });
  assert.equal(background.disposed, true);
  assert.equal(signal?.aborted, true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(closed, false, "close must wait for the cancelled job to release its files");
  release();
  await closing;
  await cancelled;
  assert.equal(existsSync(`${path}.lock`), false);
  assert.equal(readFileSync(path, "utf8"), "cleanup complete");
});

test("rapid disable/enable retains a follow-up while cancelled work is still cleaning up", async () => {
  let release!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0,
    active = 0,
    maxActive = 0;
  const errors: unknown[] = [];
  const background = new BackgroundArchive({
    canRun: () => true,
    generate: async (signal) => {
      const call = ++calls;
      maxActive = Math.max(maxActive, ++active);
      try {
        if (call === 1) {
          await cleanup;
          signal.throwIfAborted();
        }
        return { path: "summary.md", generated: 1, reused: 0, nodeCount: 1, pendingCount: 0, sourceNodeCount: 1 };
      } finally {
        active--;
      }
    },
    onError: (error) => errors.push(error),
  });
  try {
    background.schedule();
    await until(() => calls === 1);
    const cancelled = assert.rejects(background.work!, { name: "AbortError" });
    for (let i = 0; i < 20; i++) {
      background.setEnabled(false);
      background.setEnabled(true);
      background.schedule();
    }
    assert.equal(calls, 1, "reenabling must wait for cancelled work to finish cleanup");
    release();
    await cancelled;
    await until(() => calls === 2 && !background.work && !background.check);
    assert.equal(maxActive, 1);
    assert.equal(background.dirty, false);
    assert.deepEqual(errors, []);
  } finally {
    release();
    await background.dispose();
  }
});
