import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { archiveHttpFixture } from "./archive-http-fixture.js";
import { GraphRuntime } from "../src/core/graph/graph-runtime.js";
import { PromptAdmissionRejected } from "../src/shared/request-status.js";
import type { RawSessionEntry } from "../src/shared/types.js";

// Keep unrelated graph tests independent of the archive worker and its files.
function testRuntime(...args: ConstructorParameters<typeof GraphRuntime>) {
  const runtime = new GraphRuntime(...args);
  runtime.setConversationArchiveEnabled(false);
  return runtime;
}

/** Snapshots carry the main line's window; branch history arrives via branchWindow. */
function allRuntimeEntries(runtime: GraphRuntime): RawSessionEntry[] {
  const snapshot = runtime.snapshot();
  const merged = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
  const branches = new Set(snapshot.projection.nodes.map((node) => node.branchId).filter((id) => id && id !== "main"));
  for (const id of branches) {
    // Walk from each branch's newest node so the window covers its whole line.
    const leaf = snapshot.projection.nodes.filter((node) => node.branchId === id).at(-1)!.leafEntryId;
    for (const entry of runtime.branchWindow(leaf, 500).entries) merged.set(entry.id, entry);
  }
  return [...merged.values()];
}
import { GraphFiles, type BranchRecord } from "../src/core/graph/graph-files.js";
import { durableWrite } from "../src/core/durable-write.js";
import { encodeSession, parseStrict } from "../src/core/session/session-codec.js";
import { readFileChange } from "../src/core/agent/file-changes.js";
import type { GraphRequestOrigin, SessionSnapshot } from "../src/shared/types.js";
import { PROMPT_DISPLAY_CUSTOM_TYPE } from "../src/shared/types.js";
import { projectSession, SNAPSHOT_TURN_LIMIT } from "../src/shared/session.js";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for graph state");
}

// The parent budget covers 21 sequential subtests that each open a runtime;
// under the full suite's parallel load their cumulative duration passes 30s.
test(
  "admitted prompts stay pending and busy throughout startup and model configuration",
  { timeout: 60000 },
  async (t) => {
    for (const stage of [
      "startup",
      "model",
      "model failure",
      "startup abort",
      "model abort",
      "open abort",
      "startup direct abort",
      "model direct abort",
    ])
      for (const target of ["main", "branch", "continuation"]) {
        if (stage === "open abort" && target === "main") continue;
        if (stage.includes("direct") && target !== "main") continue;
        await t.test(`${target}: ${stage}`, async () => {
          const home = mkdtempSync(join(tmpdir(), "pix-pending-startup-"));
          const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
          process.env.PIX_HOME = home;
          process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
          const runtime = testRuntime(
            home,
            join(home, "sessions"),
            () => {},
            async () => {},
          );
          const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
          const startup = stage.startsWith("startup"),
            cancelled = stage.endsWith("abort");
          let block = target === "main" && startup,
            entered = false;
          let release!: () => void;
          const blocked = new Promise<void>((resolve) => {
            release = resolve;
          });
          runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
            cwd,
            agentDir: home,
            settingsManager: pi.SettingsManager.inMemory({}),
            resourceLoaderOptions: {
              additionalExtensionPaths: [],
              noExtensions: true,
              extensionFactories: [
                (pi: any) =>
                  pi.on("session_start", async () => {
                    if (block && startup) {
                      entered = true;
                      await blocked;
                    }
                  }),
              ],
            },
          });
          const factory = runtime.main.factory.bind(runtime.main);
          runtime.main.factory = (pi) => async (args) => {
            const result = await factory(pi)(args);
            result.services.modelRuntime.registerNativeProvider(faux.provider);
            if (block && stage === "open abort") {
              entered = true;
              await blocked;
            }
            const setModel = result.session.setModel.bind(result.session);
            result.session.setModel = async (...args: any[]) => {
              if (block && stage.startsWith("model")) {
                entered = true;
                await blocked;
                if (stage === "model failure") throw new Error("simulated model configuration failure");
              }
              return setModel(...args);
            };
            return result;
          };
          let submitted: Promise<unknown> | undefined, stopped: Promise<unknown> | undefined;
          try {
            await runtime.create();
            if (!block) await runtime.control({ action: "commands" });
            const manager = runtime.main.runtime.session.sessionManager;
            manager.appendMessage({ role: "user", content: "parent", timestamp: 1 });
            manager.appendMessage(fauxAssistantMessage("parent reply"));
            let parentId = target === "main" ? runtime.snapshot().projection.activeNodeId : null;
            if (target === "continuation") {
              faux.setResponses([fauxAssistantMessage("branch reply")]);
              await runtime.control({
                action: "promptAt",
                requestId: "first-branch",
                nodeId: null,
                text: "branch parent",
                provider: "faux",
                modelId: "test",
              });
              await until(() => !runtime.busy);
              parentId = runtime.snapshot().graph!.runs.find((run) => run.requestId === "first-branch")!.nodeId;
              assert.ok(parentId);
            }
            block = true;
            faux.setResponses([fauxAssistantMessage("new reply")]);
            // The input metadata must survive refresh even before a user entry exists.
            submitted = runtime.control({
              action: "promptAt",
              requestId: "pending-request",
              nodeId: parentId,
              text: "pending question",
              provider: "faux",
              modelId: "test",
            });
            const failure = cancelled ? /Session operation cancelled/ : /simulated model configuration failure/;
            const rejected = cancelled || stage === "model failure" ? assert.rejects(submitted, failure) : undefined;
            assert.equal(runtime.busy, true, "queued admission must prevent session eviction");
            await until(
              () =>
                entered && Boolean(runtime.snapshot().graph!.runs.find((run) => run.requestId === "pending-request")),
            );
            const submittedAt = runtime.snapshot().graph!.runs.find((run) => run.requestId === "pending-request")!
              .pending!.timestamp;
            assert.ok(Number.isFinite(Date.parse(submittedAt!)));
            for (let refresh = 0; refresh < 2; refresh++) {
              const snapshot = runtime.snapshot();
              const run = snapshot.graph!.runs.find((run) => run.requestId === "pending-request")!;
              assert.equal(runtime.busy, true);
              assert.equal(run.status, "running");
              assert.equal(run.nodeId, null, "an old parent must never be acknowledged as the new turn");
              assert.equal(run.pending!.timestamp, submittedAt, "refresh must preserve the original submission time");
              assert.equal(run.pending!.text, "pending question");
              assert.equal(run.pending!.parentNodeId, parentId);
              assert.equal(run.pending!.model?.provider, "faux");
              assert.equal(run.pending!.model?.id, "test");
              assert.ok(!snapshot.projection.nodes.some((node) => node.title === "pending question"));
            }
            if (cancelled) {
              const run = runtime.snapshot().graph!.runs.find((run) => run.requestId === "pending-request")!;
              stopped = runtime.control(
                stage.includes("direct")
                  ? { action: "abort" }
                  : { action: "branchAbort", branchId: run.branchId, runId: run.runId },
              );
              void stopped.catch(() => {});
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
            release();
            if (rejected) await rejected;
            else await submitted;
            if (stopped) {
              const result = await stopped;
              const stoppedSnapshot = stage.includes("direct") ? runtime.snapshot() : (result as SessionSnapshot);
              assert.notEqual(
                stoppedSnapshot.graph!.runs.find((run) => run.requestId === "pending-request")?.status,
                "running",
              );
            }
            await until(() => !runtime.busy);
            const snapshot = runtime.snapshot();
            const run = snapshot.graph!.runs.find((run) => run.requestId === "pending-request")!;
            assert.notEqual(run.status, "running");
            assert.equal(run.pending, undefined);
            if (rejected) assert.match(run.error ?? "", failure);
            else {
              const node = snapshot.projection.nodes.find((node) => node.id === run.nodeId)!;
              assert.equal(node.title, "pending question");
              assert.equal(node.parentId, parentId);
              assert.match(JSON.stringify(allRuntimeEntries(runtime)), /new reply/);
            }
            if (cancelled) {
              assert.ok(!snapshot.projection.nodes.some((node) => node.title === "pending question"));
              assert.ok(
                !JSON.stringify(allRuntimeEntries(runtime)).includes("new reply"),
                "no model call may start after stop",
              );
              block = false;
              faux.setResponses([fauxAssistantMessage("after cancellation")]);
              await runtime.control({
                action: "promptAt",
                requestId: "after-stop",
                nodeId: parentId,
                text: "fresh question",
                provider: "faux",
                modelId: "test",
              });
              await until(() => !runtime.busy);
              assert.match(JSON.stringify(allRuntimeEntries(runtime)), /after cancellation/);
            }
          } finally {
            release();
            await submitted?.catch(() => {});
            await stopped?.catch(() => {});
            await runtime.close();
            if (previous.home === undefined) delete process.env.PIX_HOME;
            else process.env.PIX_HOME = previous.home;
            if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = previous.agent;
            rmSync(home, { recursive: true, force: true });
          }
        });
      }
  },
);

test(
  "model changes expose context compaction before the new user entry and resume afterwards",
  { timeout: 20000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), "pix-model-compaction-"));
    const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, "agent");
    const runtime = testRuntime(
      home,
      join(home, "sessions"),
      () => {},
      async () => {},
    );
    const faux = fauxProvider({
      models: [
        { id: "large", contextWindow: 200000 },
        { id: "small", contextWindow: 16384 },
      ],
    });
    let entered = false,
      release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
      cwd,
      agentDir: home,
      settingsManager: pi.SettingsManager.inMemory({
        compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 128 },
      }),
      resourceLoaderOptions: { noExtensions: true },
    });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      return result;
    };
    try {
      await runtime.create();
      for (const [index, text] of ["history ".repeat(20000), "recent ".repeat(256)].entries()) {
        faux.setResponses([fauxAssistantMessage("parent reply")]);
        await runtime.control({
          action: "promptAt",
          requestId: `parent-${index}`,
          nodeId: runtime.snapshot().projection.activeNodeId,
          text,
          provider: "faux",
          modelId: "large",
        });
        await until(() => !runtime.busy);
      }
      faux.setResponses([
        async () => {
          entered = true;
          await blocked;
          return fauxAssistantMessage("Earlier history summary.");
        },
        fauxAssistantMessage("Hello back"),
      ]);
      await runtime.control({
        action: "promptAt",
        requestId: "smaller-model",
        nodeId: runtime.snapshot().projection.activeNodeId,
        text: "hello",
        provider: "faux",
        modelId: "small",
      });
      await until(() => entered);
      const during = runtime.snapshot();
      const run = during.graph!.runs.find((run) => run.requestId === "smaller-model")!;
      assert.equal(run.runtime!.isCompacting, true);
      assert.equal(run.status, "running");
      assert.equal(run.nodeId, null);
      assert.equal(run.pending!.model!.id, "small");
      assert.ok(Number.isFinite(Date.parse(run.pending!.timestamp!)));
      assert.equal(run.runtime!.timing!.startedAt, run.pending!.timestamp);
      assert.equal(run.runtime!.timing!.agentStartedAt, undefined);
      assert.equal(run.runtime!.timing!.compactions[0]!.status, "running");
      assert.ok(!during.projection.nodes.some((node) => node.title === "hello"));
      release();
      await until(() => !runtime.busy);
      const after = runtime.snapshot();
      assert.ok(after.entries.some((entry) => entry.type === "compaction"));
      assert.ok(after.projection.nodes.some((node) => node.title === "hello" && node.preview.includes("Hello back")));
      const metrics = after.projection.nodes.find((node) => node.title === "hello")!.metrics!;
      assert.equal(metrics.startedAt, run.pending!.timestamp);
      assert.ok(metrics.agentStartedAt);
      assert.equal(metrics.compactions![0]!.status, "complete");
      assert.ok(metrics.compactions![0]!.tokensBefore! > 0);
      assert.ok(metrics.compactions![0]!.tokensAfter! > 0);
      assert.ok(
        after.entries.some(
          (entry) => entry.type === "compaction" && entry.timestamp === metrics.compactions![0]!.entryTimestamp,
        ),
      );
      assert.ok(metrics.durationMs! >= metrics.compactionDurationMs! + metrics.agentDurationMs!);
      assert.equal(after.graph!.runs.find((run) => run.requestId === "smaller-model")!.pending, undefined);
      const path = after.session.path;
      await runtime.close();
      const reopened = await runtime.open(path);
      assert.deepEqual(reopened.projection.nodes.find((node) => node.title === "hello")!.metrics, metrics);
    } finally {
      release();
      await runtime.close();
      if (previous.home === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous.home;
      if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous.agent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  "manual compaction cannot change a completed turn's timing or block later prompts",
  { timeout: 20000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), "pix-manual-compaction-timing-"));
    const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, "agent");
    const runtime = testRuntime(
      home,
      join(home, "sessions"),
      () => {},
      async () => {},
    );
    const faux = fauxProvider({ models: [{ id: "test", contextWindow: 200000 }] });
    runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
      cwd,
      agentDir: home,
      settingsManager: pi.SettingsManager.inMemory({
        compaction: { enabled: false, reserveTokens: 1024, keepRecentTokens: 128 },
      }),
      resourceLoaderOptions: { noExtensions: true },
    });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      return result;
    };
    const prompt = async (requestId: string, text: string) => {
      faux.setResponses([fauxAssistantMessage(`Reply to ${requestId}`)]);
      await runtime.control({
        action: "promptAt",
        requestId,
        nodeId: runtime.snapshot().projection.activeNodeId,
        text,
        provider: "faux",
        modelId: "test",
      });
      await until(() => !runtime.busy);
    };
    try {
      await runtime.create();
      await prompt("history", "history ".repeat(2048));
      await prompt("recent", "recent ".repeat(256));
      const before = runtime.snapshot();
      const footer = runtime.main.runtime.session.sessionManager
        .getEntries()
        .filter((entry: any) => entry.customType === "pix.node-footer")
        .at(-1);
      const savedTiming = structuredClone(footer.data.timing);
      faux.setResponses([fauxAssistantMessage("Earlier history summary.")]);
      await runtime.control({ action: "compact" });
      assert.ok(runtime.snapshot().entries.some((entry) => entry.type === "compaction"));
      assert.deepEqual(
        footer.data.timing,
        savedTiming,
        "manual compaction must not mutate an earlier completion footer",
      );
      await prompt("after-compaction", "Continue after compaction");
      const after = runtime.snapshot();
      assert.equal(runtime.needsReopen, false);
      assert.equal(after.graph!.storageError, undefined);
      assert.equal(after.runtime.available, true);
      assert.ok(after.projection.nodes.some((node) => node.preview.includes("Reply to after-compaction")));
      await runtime.close();
      const reopened = await runtime.open(before.session.path);
      assert.deepEqual(
        (reopened.entries.find((entry) => entry.id === footer.id)!.data as { timing: unknown }).timing,
        savedTiming,
      );
      await prompt("after-reopen", "Continue after reopening");
      assert.equal(runtime.needsReopen, false);
      assert.ok(runtime.snapshot().projection.nodes.some((node) => node.preview.includes("Reply to after-reopen")));
    } finally {
      await runtime.close();
      if (previous.home === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous.home;
      if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous.agent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("a closed session's parked manager serves its unchanged reopen", { timeout: 20000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "pix-parked-manager-"));
  const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
  process.env.PIX_HOME = home;
  process.env.PI_CODING_AGENT_DIR = join(home, "agent");
  const runtime = testRuntime(
    home,
    join(home, "sessions"),
    () => {},
    async () => {},
  );
  const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
  runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
    cwd,
    agentDir: home,
    settingsManager: pi.SettingsManager.inMemory({}),
    resourceLoaderOptions: { noExtensions: true },
  });
  const factory = runtime.main.factory.bind(runtime.main);
  runtime.main.factory = (pi) => async (args) => {
    const result = await factory(pi)(args);
    result.services.modelRuntime.registerNativeProvider(faux.provider);
    return result;
  };
  const prompt = async (requestId: string, text: string) => {
    faux.setResponses([fauxAssistantMessage(`Reply to ${requestId}`)]);
    await runtime.control({
      action: "promptAt",
      requestId,
      nodeId: runtime.snapshot().projection.activeNodeId,
      text,
      provider: "faux",
      modelId: "test",
    });
    await until(() => !runtime.busy);
  };
  try {
    await runtime.create();
    await prompt("one", "first question");
    const manager = runtime.main.runtime!.session.sessionManager;
    const path = runtime.snapshot().session.path;
    await runtime.close();
    const reopened = await runtime.open(path);
    assert.ok(reopened.entries.length > 0);
    assert.equal(
      runtime.main.runtime!.session.sessionManager,
      manager,
      "an unchanged file must reopen through its parked manager instead of re-parsing",
    );
    await prompt("two", "second question");
    assert.ok(runtime.snapshot().projection.nodes.some((node) => node.preview.includes("Reply to two")));
  } finally {
    await runtime.close();
    if (previous.home === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous.home;
    if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.agent;
    rmSync(home, { recursive: true, force: true });
  }
});

test("a large graph streams branch transcripts after the open snapshot", { timeout: 20000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "pix-lazy-branches-"));
  const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
  process.env.PIX_HOME = home;
  process.env.PI_CODING_AGENT_DIR = join(home, "agent");
  const runtime = testRuntime(
    home,
    join(home, "sessions"),
    () => {},
    async () => {},
  );
  runtime["lazyBranchBytes"] = 0;
  const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
  runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
    cwd,
    agentDir: home,
    settingsManager: pi.SettingsManager.inMemory({}),
    resourceLoaderOptions: { noExtensions: true },
  });
  const factory = runtime.main.factory.bind(runtime.main);
  runtime.main.factory = (pi) => async (args) => {
    const result = await factory(pi)(args);
    result.services.modelRuntime.registerNativeProvider(faux.provider);
    return result;
  };
  const prompt = async (requestId: string, text: string, nodeId?: string | null) => {
    faux.setResponses([fauxAssistantMessage(`Reply to ${requestId}`)]);
    await runtime.control({
      action: "promptAt",
      requestId,
      nodeId: nodeId === undefined ? runtime.snapshot().projection.activeNodeId : nodeId,
      text,
      provider: "faux",
      modelId: "test",
    });
    await until(() => !runtime.busy);
  };
  try {
    await runtime.create();
    await prompt("first", "first question");
    await prompt("branch-1", "branch question", null);
    const path = runtime.snapshot().session.path;
    const branchId = runtime.snapshot().graph!.runs.find((run) => run.requestId === "branch-1")!.branchId;
    const branchLeaf = runtime.snapshot().projection.nodes.find((node) => node.branchId === branchId)!.leafEntryId;
    assert.notEqual(branchId, "main");
    await runtime.close();
    const opened = await runtime.open(path);
    assert.equal(opened.graph!.branchCount, 1, "unloaded branches still make the graph nonempty");
    assert.equal(
      opened.graph!.runs.some((run) => run.branchId === branchId),
      false,
      "the open snapshot must carry only the main line",
    );
    assert.equal(runtime.graph!.records.size, 0, "opening must not parse the inherited history in the origin");
    const requested = runtime.branchWindow(branchLeaf, 40);
    assert.equal(runtime.graph!.records.size, 1, "paging reads the requested origin immediately");
    assert.ok(
      requested.entries.some((entry) => entry.id === branchLeaf),
      "paging hydrates the requested source before background loading runs",
    );
    await until(() => runtime.snapshot().graph!.runs.some((run) => run.branchId === branchId));
    const branchNode = runtime.snapshot().projection.nodes.find((node) => node.branchId === branchId);
    assert.ok(branchNode, "the hydrated branch must join the graph");
    await runtime.close();
    await runtime.open(path);
    await prompt("branch-2", "follow-up", branchNode.id);
    assert.ok(
      runtime.snapshot().graph!.runs.some((run) => run.requestId === "branch-2"),
      "the first prompt can target a branch before background loading runs",
    );
    await prompt("nested-branch", "nested question", branchNode.id);
    const childRun = runtime.snapshot().graph!.runs.find((run) => run.requestId === "nested-branch")!;
    assert.notEqual(childRun.branchId, branchId);
    const childLeaf = runtime.snapshot().projection.nodes.find((node) => node.id === childRun.nodeId)!.leafEntryId;
    await runtime.close();
    await runtime.open(path);
    assert.equal(runtime.graph!.records.size, 0);
    assert.ok(runtime.branchWindow(branchLeaf, 40).entries.some((entry) => entry.id === branchLeaf));
    assert.equal(runtime.graph!.records.size, 1, "a targeted read leaves unrelated origins deferred");
    await until(() => runtime.snapshot().graph!.runs.some((run) => run.branchId === childRun.branchId));
    // Directory order can hydrate a child before its parent after a cold open.
    runtime["workers"].get(branchId)!.snapshot = undefined;
    runtime.snapshot();
    assert.equal(runtime["snapshotCache"].entriesById.has(branchNode.userEntryId), false);
    assert.ok(
      runtime.branchWindow(childLeaf, 40).entries.some((entry) => entry.id === branchNode.userEntryId),
      "a page must hydrate missing ancestor sources too",
    );

    await runtime.close();
    await runtime.open(path);
    const abandoned = runtime.graph!;
    await runtime.close();

    writeFileSync(join(abandoned.dir, "broken.jsonl.origin.json"), "invalid");
    const initial = await runtime.open(path);
    await assert.rejects(
      runtime.control({ action: "exportBranchSession", graphId: path, nodeId: initial.projection.nodes[0]!.id }),
      /Branch metadata unavailable/,
    );
    assert.match(runtime.snapshot().graph!.storageError ?? "", /broken\.jsonl\.origin\.json/);
    await until(() => runtime.snapshot().graph!.runs.length === 3);
    assert.equal(runtime.snapshot().graph!.branchCount, 2, "unreadable origins must not leave phantom branches");
    assert.equal(abandoned.records.size, 0, "closing before the first background read cancels pending origins");
  } finally {
    await runtime.close();
    if (previous.home === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous.home;
    if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.agent;
    rmSync(home, { recursive: true, force: true });
  }
});

test(
  "stopping automatic compaction saves a cancelled record across close and reopen",
  { timeout: 20000 },
  async (t) => {
    for (const target of ["main", "branch"] as const)
      for (const action of ["abort", "close"] as const)
        await t.test(`${target}: ${action}`, async () => {
          const home = mkdtempSync(join(tmpdir(), "pix-close-compaction-"));
          const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
          process.env.PIX_HOME = home;
          process.env.PI_CODING_AGENT_DIR = join(home, "agent");
          let entered = false,
            shuttingDown = false;
          const lateEvents: unknown[] = [];
          const runtime = testRuntime(
            home,
            join(home, "sessions"),
            (event) => {
              if (shuttingDown && (event as { type?: string }).type === "agent") lateEvents.push(event);
            },
            async () => {},
          );
          const faux = fauxProvider({
            models: [{ id: "test", contextWindow: 16384 }],
            tokenSize: { min: 4096, max: 4096 },
          });
          runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
            cwd,
            agentDir: home,
            settingsManager: pi.SettingsManager.inMemory({
              compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 128 },
            }),
            resourceLoaderOptions: { noExtensions: true },
          });
          const factory = runtime.main.factory.bind(runtime.main);
          runtime.main.factory = (pi) => async (args) => {
            const result = await factory(pi)(args);
            result.services.modelRuntime.registerNativeProvider(faux.provider);
            return result;
          };
          try {
            await runtime.create();
            faux.setResponses([fauxAssistantMessage("First reply")]);
            await runtime.control({
              action: "promptAt",
              requestId: "first",
              nodeId: null,
              text: "history ".repeat(2048),
              provider: "faux",
              modelId: "test",
            });
            await until(() => !runtime.busy);
            const parentId = runtime.snapshot().projection.activeNodeId;
            if (target === "branch") {
              faux.setResponses([fauxAssistantMessage("Main reply")]);
              await runtime.control({
                action: "promptAt",
                requestId: "main-tail",
                nodeId: parentId,
                text: "Other main turn",
                provider: "faux",
                modelId: "test",
              });
              await until(() => !runtime.busy);
            }
            faux.setResponses([
              fauxAssistantMessage("Long reply ".repeat(6000)),
              async (_context, options) => {
                entered = true;
                const signal = options?.signal;
                assert.ok(signal);
                await new Promise<void>((resolve) => {
                  if (signal.aborted) resolve();
                  else signal.addEventListener("abort", () => resolve(), { once: true });
                });
                return fauxAssistantMessage("unused summary");
              },
            ]);
            await runtime.control({
              action: "promptAt",
              requestId: "compacting",
              nodeId: parentId,
              text: "recent ".repeat(256),
              provider: "faux",
              modelId: "test",
            });
            await until(() => entered);
            const during = runtime.snapshot(),
              path = during.session.path;
            const run = during.graph!.runs.find((run) => run.requestId === "compacting")!;
            assert.ok(run.nodeId, "compaction starts after this turn's reply was saved");
            assert.equal(run.runtime!.isCompacting, true);
            assert.equal(run.branchId === "main", target === "main");
            if (action === "close") {
              shuttingDown = true;
              await runtime.close();
              assert.equal(
                lateEvents.length,
                0,
                "closing must retain internal timing events without forwarding agent progress",
              );
              shuttingDown = false;
            } else {
              await runtime.control({ action: "branchAbort", branchId: run.branchId, runId: run.runId });
              await until(() => !runtime.busy);
              await runtime.close();
            }
            const reopened = await runtime.open(path);
            const node = reopened.projection.nodes.find((node) => node.id === run.nodeId)!;
            assert.equal(node.running, false);
            assert.ok(reopened.graph!.runs.every((run) => run.status !== "running"));
            const compaction = node.metrics!.compactions!.at(-1)!;
            assert.equal(compaction.status, "aborted");
            assert.ok(Number.isFinite(Date.parse(compaction.endedAt!)));
            assert.ok(Number.isFinite(compaction.durationMs) && compaction.durationMs! >= 0);
            const metrics = JSON.stringify(node.metrics);
            await runtime.close();
            const again = await runtime.open(path);
            assert.equal(
              JSON.stringify(again.projection.nodes.find((node) => node.id === run.nodeId)!.metrics),
              metrics,
            );
            assert.equal(runtime.needsReopen, false);
          } finally {
            await runtime.close();
            if (previous.home === undefined) delete process.env.PIX_HOME;
            else process.env.PIX_HOME = previous.home;
            if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = previous.agent;
            rmSync(home, { recursive: true, force: true });
          }
        });
  },
);

test("broker model preflight respects cancellation before a prompt starts", { timeout: 15000 }, async (t) => {
  for (const action of ["run", "abort", "branchAbort", "close"] as const)
    await t.test(action, async (t) => {
      const home = mkdtempSync(join(tmpdir(), "pix-broker-preflight-"));
      const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
      process.env.PIX_HOME = home;
      process.env.PI_CODING_AGENT_DIR = join(home, "agent");
      const runtime = testRuntime(
        home,
        join(home, "sessions"),
        () => {},
        async () => {},
      );
      const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
      const factory = runtime.main.factory.bind(runtime.main);
      runtime.main.factory = (pi) => async (args) => {
        const result = await factory(pi)(args);
        result.services.modelRuntime.registerNativeProvider(faux.provider);
        return result;
      };
      let entered!: () => void, release!: () => void;
      const updating = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let stopped: Promise<unknown> | undefined;
      try {
        await runtime.create();
        await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
        const session = runtime.main.runtime.session,
          manager = session.sessionManager;
        runtime.main.broker.providers.add("faux");
        const getModel = session.modelRuntime.getModel.bind(session.modelRuntime);
        t.mock.method(session.modelRuntime, "getModel", (provider: string, id: string) => {
          const model = getModel(provider, id);
          return model ? { ...model, name: "updated broker model" } : model;
        });
        const setModel = session.setModel.bind(session);
        const updatingModel = t.mock.method(session, "setModel", async (...args: unknown[]) => {
          entered();
          await blocked;
          return setModel(...args);
        });
        faux.setResponses([fauxAssistantMessage("preflight reply")]);
        await runtime.control({
          action: "promptAt",
          requestId: "broker-preflight",
          nodeId: null,
          text: "pending broker question",
        });
        await updating;
        const run = runtime.snapshot().graph!.runs.find((run) => run.requestId === "broker-preflight")!;
        assert.equal(run.status, "running");
        assert.equal(run.nodeId, null);
        if (action !== "run") {
          stopped =
            action === "close"
              ? runtime.close()
              : runtime.control(
                  action === "abort"
                    ? { action: "abort" }
                    : { action: "branchAbort", branchId: run.branchId, runId: run.runId },
                );
          void stopped.catch(() => {});
          if (action === "close") {
            await Promise.all([
              assert.rejects(
                runtime.control({ action: "promptAt", requestId: "during-close", nodeId: null, text: "fresh" }),
                PromptAdmissionRejected,
              ),
              assert.rejects(
                runtime.control({ action: "promptAt", requestId: "broker-preflight", nodeId: null, text: "retry" }),
                (error) => error instanceof Error && !(error instanceof PromptAdmissionRejected),
              ),
            ]);
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        release();
        await stopped;
        await until(() => !runtime.busy);
        assert.equal(updatingModel.mock.callCount(), 1);
        const entries = JSON.stringify(
          manager
            .getEntries()
            .filter(
              (entry: { message?: { role?: string } }) =>
                entry.message?.role === "user" || entry.message?.role === "assistant",
            ),
        );
        if (action === "run") {
          assert.match(entries, /pending broker question/);
          assert.match(entries, /preflight reply/);
          assert.equal(session.model.name, "updated broker model");
        } else {
          assert.doesNotMatch(entries, /pending broker question|preflight reply/);
          if (action === "close") assert.equal(runtime.main.runtime, undefined);
          else {
            assert.match(
              runtime.snapshot().graph!.runs.find((run) => run.requestId === "broker-preflight")?.error ?? "",
              /cancelled/,
            );
            faux.setResponses([fauxAssistantMessage("reply after stop")]);
            await runtime.control({
              action: "promptAt",
              requestId: "after-broker-stop",
              nodeId: null,
              text: "fresh question",
            });
            await until(() => !runtime.busy);
            assert.match(JSON.stringify(allRuntimeEntries(runtime)), /reply after stop/);
          }
        }
      } finally {
        release();
        await stopped?.catch(() => {});
        await runtime.close();
        if (previous.home === undefined) delete process.env.PIX_HOME;
        else process.env.PIX_HOME = previous.home;
        if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous.agent;
        rmSync(home, { recursive: true, force: true });
      }
    });
});

test(
  "each branch waits for its own extension startup without blocking the main session",
  { timeout: 15000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), "pix-branch-startup-"));
    const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
    const events: any[] = [];
    const runtime = testRuntime(
      home,
      join(home, "sessions"),
      (event) => {
        events.push(event);
      },
      async () => {},
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let starts = 0,
      invoked = 0,
      shutdown = 0;
    runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
      cwd,
      agentDir: home,
      settingsManager: pi.SettingsManager.inMemory({}),
      resourceLoaderOptions: {
        additionalExtensionPaths: [],
        noExtensions: true,
        extensionFactories: [
          (pi: any) => {
            let ready = false;
            pi.on("session_start", async () => {
              if (++starts > 1) await blocked;
              ready = true;
            });
            pi.on("session_shutdown", () => {
              assert.equal(ready, true);
              shutdown++;
            });
            pi.registerCommand("startup-test", {
              handler: () => {
                assert.equal(ready, true);
                invoked++;
              },
            });
          },
        ],
      },
    });
    try {
      const root = await runtime.create();
      await runtime.control({ action: "commands" });
      runtime.main.runtime.session.sessionManager.appendMessage({ role: "user", content: "root", timestamp: 1 });
      for (const requestId of ["branch-one", "branch-two"])
        await runtime.control({ action: "promptAt", requestId, nodeId: null, text: "/startup-test" });
      let mainCommandsReady = false;
      const commands = runtime.control({ action: "commands" }).then(() => {
        mainCommandsReady = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(starts, 3);
      assert.equal(invoked, 0, "branch commands must wait for their own hooks");
      assert.equal(shutdown, 0, "a pending branch must not shut down before startup finishes");
      assert.equal(mainCommandsReady, true, "worker startup must not replace main readiness");
      release();
      await commands;
      await until(() => !runtime.busy);
      assert.equal(invoked, 2);
      assert.equal(shutdown, 2);
      assert.ok(
        events
          .filter((event) => event.type === "sessions" && event.payload.current)
          .every((event) => event.payload.current.session.path === root.session.path),
        "worker snapshots stay inside the root graph",
      );
    } finally {
      release();
      await runtime.close();
      if (previous.home === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous.home;
      if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous.agent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  "restart can continue main and branch turns left without a reply or tool result",
  { timeout: 30000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "pix-crash-followup-"));
    const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
    const cwd = join(home, "workspace");
    mkdirSync(cwd);
    try {
      for (const branch of [false, true])
        for (const toolCall of [false, true]) {
          await t.test(
            `${branch ? "branch" : "main"}: ${toolCall ? "missing tool result" : "user message only"}`,
            async () => {
              const path = join(home, `${branch}-${toolCall}.jsonl`);
              const manager = SessionManager.inMemory(cwd);
              manager.appendModelChange("faux", "test");
              const baselineCount = manager.getEntries().length;
              const userId = manager.appendMessage({
                role: "user",
                content: [{ type: "text", text: "interrupted prompt" }],
                timestamp: 1,
              });
              if (toolCall)
                manager.appendMessage(
                  fauxAssistantMessage(
                    [
                      {
                        type: "toolCall",
                        id: "unfinished",
                        name: "bash",
                        arguments: { command: "echo must-not-replay" },
                      },
                    ],
                    { stopReason: "toolUse" },
                  ),
                );
              const data = parseStrict(
                [manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n"),
              );
              const baseline = data.entries.slice(0, baselineCount);
              const files = new GraphFiles(path);
              files.acquire();
              if (branch) {
                durableWrite(path, encodeSession({ header: data.header, entries: baseline }));
                const record: BranchRecord = {
                  id: "crashed",
                  parentId: "main",
                  forkEntryId: "",
                  requestId: "crashed",
                  request: { text: "interrupted prompt" },
                  inherited: Object.fromEntries(baseline.map((entry) => [entry.id, entry.id])),
                  header: data.header,
                  baseline,
                  status: "running",
                  runId: "crashed-run",
                };
                files.create(record, data);
              } else durableWrite(path, encodeSession(data));
              files.release();

              const events: unknown[] = [];
              const runtime = testRuntime(
                cwd,
                home,
                (event) => {
                  events.push(event);
                },
                async () => {},
              );
              const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
              const factory = runtime.main.factory.bind(runtime.main);
              runtime.main.factory = (pi) => async (args) => {
                const result = await factory(pi)(args);
                result.services.modelRuntime.registerNativeProvider(faux.provider);
                return result;
              };
              try {
                const restored = await runtime.open(path);
                const nodeId = `turn:${branch ? "crashed:" : ""}${userId}`;
                const node = restored.projection.nodes.find((node) => node.id === nodeId)!;
                assert.equal(restored.runtime.available, true);
                assert.equal(runtime.busy, false);
                assert.equal(node.running, false);
                assert.equal(
                  node.forkable,
                  true,
                  "the restored turn must unlock the composer and pass promptAt admission",
                );
                if (branch)
                  assert.equal(restored.graph!.runs.find((run) => run.branchId === "crashed")?.status, "interrupted");
                const retained = structuredClone(allRuntimeEntries(runtime));
                faux.setResponses([fauxAssistantMessage("continued after restart")]);
                await runtime.control({
                  action: "promptAt",
                  requestId: "followup",
                  nodeId,
                  text: "continue",
                  provider: "faux",
                  modelId: "test",
                });
                await until(() => !runtime.busy);
                assert.match(JSON.stringify(allRuntimeEntries(runtime)), /continued after restart/);
                const all = allRuntimeEntries(runtime);
                for (const entry of retained)
                  assert.deepEqual(
                    all.find((value) => value.id === entry.id),
                    entry,
                  );
                assert.ok(
                  runtime
                    .snapshot()
                    .projection.nodes.some(
                      (node: { title?: string; parentId?: string | null }) =>
                        node.title === "continue" && node.parentId === nodeId,
                    ),
                );
                assert.ok(
                  !JSON.stringify(events).includes('"tool_execution_start"'),
                  "old tool calls must not be replayed",
                );
                await runtime.close();
                assert.equal(
                  (await runtime.open(path)).projection.nodes.find((node) => node.id === nodeId)?.forkable,
                  true,
                );
              } finally {
                await runtime.close();
              }
            },
          );
        }
    } finally {
      if (previous.home === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous.home;
      if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous.agent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  "interrupted turns resume and retain native bookmarks across branches, restart, export and removal",
  { timeout: 20000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), "pix-abort-followup-"));
    const previous = process.env.PIX_HOME,
      previousAgent = process.env.PI_CODING_AGENT_DIR;
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
    const cwd = join(home, "workspace");
    mkdirSync(cwd);
    const runtime = testRuntime(
      cwd,
      join(home, "sessions"),
      () => {},
      async () => {},
    );
    const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      return result;
    };
    try {
      await runtime.create();
      await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
      let started = false;
      faux.setResponses([
        async (_context, options) => {
          started = true;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          return fauxAssistantMessage("", { stopReason: "aborted" });
        },
        fauxAssistantMessage("after interrupt"),
      ]);
      await runtime.control({
        action: "promptAt",
        requestId: "interrupted",
        label: "Fix Root Causes",
        nodeId: null,
        text: "first",
        provider: "faux",
        modelId: "test",
      });
      await until(() => started);
      assert.equal(
        runtime.snapshot().projection.nodes.find((node) => node.title === "first")?.label,
        "Fix Root Causes",
      );
      const running = runtime.snapshot().graph!.runs.find((run) => run.status === "running")!;
      await runtime.control({ action: "branchAbort", branchId: running.branchId, runId: running.runId });
      assert.equal(runtime.snapshot().graph!.runs.find((run) => run.branchId === "main")?.status, "idle");
      const target = runtime.snapshot().projection.activeNodeId;
      await runtime.control({
        action: "promptAt",
        requestId: "followup",
        nodeId: target,
        text: "second",
        provider: "faux",
        modelId: "test",
      });
      await until(
        () =>
          runtime.snapshot().projection.nodes.some((node) => node.title === "second") &&
          runtime.snapshot().graph!.runs.every((run) => run.status !== "running"),
      );
      assert.ok(JSON.stringify(allRuntimeEntries(runtime)).includes("after interrupt"));

      let branchStarted = false;
      faux.setResponses([
        async (_context, options) => {
          branchStarted = true;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          return fauxAssistantMessage("", { stopReason: "aborted" });
        },
        fauxAssistantMessage("branch after interrupt"),
      ]);
      await runtime.control({
        action: "promptAt",
        requestId: "branch-interrupted",
        label: "自定义审查",
        nodeId: null,
        text: "branch first",
        provider: "faux",
        modelId: "test",
      });
      await until(() => branchStarted);
      const branch = runtime.snapshot().graph!.runs.find((run) => run.requestId === "branch-interrupted")!;
      assert.equal(branch.status, "running");
      const busyNode = runtime.snapshot().projection.nodes.find((node) => node.title === "branch first");
      if (busyNode)
        await assert.rejects(
          runtime.control({ action: "setLabel", entryId: busyNode.userEntryId, label: "busy" }),
          /finish/,
        );

      await runtime.control({ action: "branchAbort", branchId: branch.branchId, runId: branch.runId });
      assert.equal(runtime.snapshot().graph!.runs.find((run) => run.branchId === branch.branchId)?.status, "idle");
      const branchNode = runtime.snapshot().projection.nodes.find((node) => node.title === "branch first")!;
      assert.equal(branchNode.label, "自定义审查");
      await runtime.control({
        action: "promptAt",
        requestId: "branch-followup",
        label: "Prove It Works",
        nodeId: branchNode.id,
        text: "branch second",
        provider: "faux",
        modelId: "test",
      });
      await until(
        () =>
          runtime.snapshot().projection.nodes.some((node) => node.title === "branch second") &&
          runtime.snapshot().graph!.runs.every((run) => run.status !== "running"),
      );
      assert.ok(JSON.stringify(allRuntimeEntries(runtime)).includes("branch after interrupt"));
      const tree = runtime.snapshot(),
        path = tree.session.path;
      const main = tree.projection.nodes.find((node) => node.title === "first")!;
      const label = async (entryId: string, value?: string) =>
        runtime.control({ action: "setLabel", entryId, label: value }) as Promise<SessionSnapshot>;
      await label(main.userEntryId, "Main bookmark");
      const marked = await label(branchNode.userEntryId, "分支测试通过");
      assert.equal(marked.projection.nodes.find((node) => node.id === main.id)?.label, "Main bookmark");
      assert.equal(marked.projection.nodes.find((node) => node.id === branchNode.id)?.label, "分支测试通过");
      assert.equal(marked.projection.nodes.length, tree.projection.nodes.length);
      faux.setResponses([fauxAssistantMessage("after bookmark")]);
      await runtime.control({
        action: "promptAt",
        requestId: "labeled-fork",
        nodeId: main.id,
        text: "fork after labels",
        provider: "faux",
        modelId: "test",
      });
      await until(() => runtime.snapshot().graph!.runs.every((run) => run.status !== "running"));
      await assert.rejects(label("unknown", "bad"), /not found/);
      await assert.rejects(label(main.userEntryId, "bad\nlabel"), /single-line/);
      await runtime.close();
      await runtime.open(path);
      assert.equal(runtime.snapshot().projection.nodes.find((node) => node.id === main.id)?.label, "Main bookmark");
      assert.equal(
        runtime.snapshot().projection.nodes.find((node) => node.id === branchNode.id)?.label,
        "分支测试通过",
      );
      assert.equal(
        runtime.snapshot().projection.nodes.find((node) => node.title === "branch second")?.label,
        "Prove It Works",
      );
      const exportPath = join(cwd, "chosen export.jsonl");
      const exported = (await runtime.control({ action: "exportJsonl", outputPath: exportPath })) as { path: string };
      assert.equal(exported.path, exportPath);
      await assert.rejects(runtime.control({ action: "exportJsonl", outputPath: exportPath }), /already exists/);
      const data = parseStrict(readFileSync(exported.path, "utf8"));
      assert.ok(
        projectSession(data.entries, data.entries.at(-1)?.id ?? null).nodes.some(
          (node) => node.label === "Prove It Works",
        ),
      );
      assert.ok(
        data.entries.some(
          (entry) =>
            entry.type === "label" && entry.targetId === branchNode.userEntryId && entry.label === "分支测试通过",
        ),
      );
      const exportedBranch = (await runtime.control({
        action: "exportBranchSession",
        graphId: path,
        nodeId: main.id,
      })) as { path: string };
      const exportedData = parseStrict(readFileSync(exportedBranch.path, "utf8"));
      assert.ok(
        exportedData.entries.some(
          (entry) => entry.type === "label" && entry.targetId === main.userEntryId && entry.label === "Main bookmark",
        ),
      );
      await label(branchNode.userEntryId);
      await runtime.close();
      await runtime.open(path);
      assert.equal(runtime.snapshot().projection.nodes.find((node) => node.id === branchNode.id)?.label, undefined);
      assert.equal(runtime.snapshot().projection.nodes.find((node) => node.id === main.id)?.label, "Main bookmark");
    } finally {
      await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("failed persistence after abort blocks writes until the graph is reopened", { timeout: 20000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pix-abort-storage-"));
  const previous = process.env.PIX_HOME,
    previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PIX_HOME = home;
  process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
  const cwd = join(home, "workspace");
  mkdirSync(cwd);
  const runtime = testRuntime(
    cwd,
    join(home, "sessions"),
    () => {},
    async () => {},
  );
  const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
  const factory = runtime.main.factory.bind(runtime.main);
  runtime.main.factory = (pi) => async (args) => {
    const result = await factory(pi)(args);
    result.services.modelRuntime.registerNativeProvider(faux.provider);
    return result;
  };
  const interrupted = (started: () => void) => async (_context: unknown, options?: { signal?: AbortSignal }) => {
    started();
    await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
    return fauxAssistantMessage("", { stopReason: "aborted" });
  };
  try {
    await runtime.create();
    await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
    const path = runtime.graph!.main;
    let mainStarted = false;
    faux.setResponses([
      interrupted(() => {
        mainStarted = true;
      }),
    ]);
    await runtime.control({
      action: "promptAt",
      requestId: "main-fault",
      nodeId: null,
      text: "first",
      provider: "faux",
      modelId: "test",
    });
    await until(() => mainStarted);
    const sealMain = t.mock.method(runtime.graph!, "sealMain", () => {
      throw new Error("simulated main EIO");
    });
    const main = runtime.snapshot().graph!.runs.find((run) => run.status === "running")!;
    await assert.rejects(
      runtime.control({ action: "branchAbort", branchId: main.branchId, runId: main.runId }),
      /storage failure.*main EIO/,
    );
    assert.equal(runtime.snapshot().runtime.available, false);
    assert.match(runtime.snapshot().graph!.storageError ?? "", /Reopen this session.*main EIO/);
    await assert.rejects(
      runtime.control({ action: "promptAt", requestId: "blocked-main", nodeId: null, text: "must not send" }),
      /Reopen this session/,
    );
    assert.equal(
      readdirSync(runtime.graph!.dir).some((name) => name.includes("blocked-main")),
      false,
    );
    sealMain.mock.restore();
    await runtime.open(path);
    assert.equal(runtime.snapshot().runtime.available, true);

    let branchStarted = false;
    faux.setResponses([
      interrupted(() => {
        branchStarted = true;
      }),
    ]);
    await runtime.control({
      action: "promptAt",
      requestId: "branch-fault",
      nodeId: null,
      text: "branch",
      provider: "faux",
      modelId: "test",
    });
    await until(() => branchStarted);
    const sealBranch = t.mock.method(runtime.graph!, "seal", () => {
      throw new Error("simulated branch EIO");
    });
    const branch = runtime.snapshot().graph!.runs.find((run) => run.requestId === "branch-fault")!;
    await assert.rejects(
      runtime.control({ action: "branchAbort", branchId: branch.branchId, runId: branch.runId }),
      /storage failure.*branch EIO/,
    );
    assert.equal(runtime.snapshot().runtime.available, false);
    await assert.rejects(
      runtime.control({ action: "promptAt", requestId: "blocked-branch", nodeId: null, text: "must not send" }),
      /Reopen this session/,
    );
    sealBranch.mock.restore();
    await runtime.open(path);
    assert.equal(runtime.snapshot().runtime.available, true);
    faux.setResponses([fauxAssistantMessage("after reopen")]);
    await runtime.control({
      action: "promptAt",
      requestId: "recovered",
      nodeId: runtime.snapshot().projection.activeNodeId,
      text: "safe again",
      provider: "faux",
      modelId: "test",
    });
    await until(() => runtime.snapshot().graph!.runs.every((run) => run.status !== "running"));
    assert.ok(JSON.stringify(allRuntimeEntries(runtime)).includes("after reopen"));
    const failedCursor = t.mock.method(runtime.graph!, "saveLeaf", () => {
      throw new Error("simulated cursor EIO");
    });
    await assert.rejects(runtime.close(), /simulated cursor EIO/);
    assert.equal(runtime.graph, undefined, "a failed close releases graph ownership");
    failedCursor.mock.restore();
    await runtime.open(path);
    assert.equal(runtime.snapshot().runtime.available, true);
  } finally {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    rmSync(home, { recursive: true, force: true });
  }
});

test(
  "permanent node deletion preserves tools and deduplication, and recovers failed commits",
  { timeout: 30000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "pix-delete-runtime-"));
    const previous = process.env.PIX_HOME,
      previousAgent = process.env.PI_CODING_AGENT_DIR;
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
    const cwd = join(home, "workspace");
    mkdirSync(cwd);
    let broadcast: SessionSnapshot | undefined;
    const runtime = testRuntime(
      cwd,
      join(home, "sessions"),
      (event) => {
        const current = (event as { payload?: { current?: SessionSnapshot } }).payload?.current;
        if (current) broadcast = current;
      },
      async () => {},
    );
    const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      return result;
    };
    let release!: () => void;
    try {
      await runtime.create();
      await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
      async function prompt(requestId: string, nodeId: string | null, text: string) {
        faux.setResponses([fauxAssistantMessage(`answer ${text}`)]);
        await runtime.control({ action: "promptAt", requestId, nodeId, text, provider: "faux", modelId: "test" });
        await until(() => runtime.snapshot().graph!.runs.every((run) => run.status !== "running"));
        return runtime.snapshot().projection.nodes.find((node) => node.title === text)!.id;
      }
      const root = await prompt("root", null, "root");
      const graphId = runtime.graph!.main;
      faux.setResponses([
        async () => {
          await new Promise<void>((r) => {
            release = r;
          });
          return fauxAssistantMessage("main answer");
        },
      ]);
      await runtime.control({ action: "promptAt", requestId: "main", nodeId: root, text: "main" });
      await until(() => Boolean(release));
      await assert.rejects(runtime.control({ action: "deleteNode", graphId, nodeId: root }), /Stop running tasks/);
      release();
      await until(() => runtime.snapshot().graph!.runs.every((run) => run.status !== "running"));
      const a = await prompt("a", root, "DELETE_A_SECRET");
      const a2 = await prompt("a2", a, "DELETE_A2_SECRET");
      const b = await prompt("b", a, "DELETE_B_SECRET");
      const sibling = await prompt("sibling", root, "sibling");
      await assert.rejects(
        runtime.control({ action: "deleteNode", graphId: "another-session", nodeId: a2 }),
        /same writable graph/,
      );
      await runtime.control({ action: "setTools", names: ["read"] });
      let closing = 0;
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const workers = [...runtime["workers"].values()];
      assert.ok(workers.length > 1);
      const closes = workers.map((worker) => {
        const close = worker.pi.close.bind(worker.pi);
        return t.mock.method(worker.pi, "close", async () => {
          closing++;
          await closeGate;
          await close();
        });
      });
      const remove = t.mock.method(runtime.graph!, "deleteNode");
      const beforeDeletion = runtime.snapshot();
      const deletion = runtime.control({ action: "deleteNode", graphId, nodeId: a2 });
      try {
        await until(() => closing === workers.length);
        assert.equal(remove.mock.callCount(), 0, "all writers must stop before any deletion is committed");
      } finally {
        releaseClose();
        await deletion;
        closes.forEach((close) => close.mock.restore());
        remove.mock.restore();
      }
      assert.notEqual(
        runtime.snapshot().graph!.epoch,
        beforeDeletion.graph!.epoch,
        "deletion invalidates every client's history pool",
      );
      assert.equal(broadcast?.graph?.epoch, runtime.snapshot().graph!.epoch, "other clients receive the new epoch too");
      const afterDeletionEpoch = runtime.snapshot().graph!.epoch;
      assert.equal((await runtime.open(graphId)).graph!.epoch, afterDeletionEpoch, "an unchanged open keeps its epoch");
      assert.deepEqual(runtime.main.runtime.session.getActiveToolNames(), ["read"]);
      assert.ok(runtime.snapshot().projection.nodes.some((node) => node.id === a));
      assert.ok(runtime.snapshot().projection.nodes.some((node) => node.id === b));
      assert.ok(!JSON.stringify(runtime.snapshot()).includes("DELETE_A2_SECRET"));
      async function retryOldRequests() {
        const ids = runtime
          .snapshot()
          .projection.nodes.map((node) => node.id)
          .sort();
        for (const request of [
          { requestId: "root", nodeId: null, text: "root" },
          { requestId: "a", nodeId: root, text: "DELETE_A_SECRET" },
          { requestId: "a2", nodeId: a, text: "DELETE_A2_SECRET" },
        ])
          await runtime.control({ action: "promptAt", ...request, provider: "faux", modelId: "test" });
        assert.deepEqual(
          runtime
            .snapshot()
            .projection.nodes.map((node) => node.id)
            .sort(),
          ids,
          "retries never recreate deleted turns or rerun surviving turns",
        );
        assert.ok(runtime.snapshot().graph!.runs.every((run) => run.status !== "running"));
      }
      await retryOldRequests();
      const continued = await prompt("continue-a", a, "continued");
      assert.equal(runtime.snapshot().projection.nodes.find((node) => node.id === continued)!.parentId, a);
      await runtime.control({ action: "deleteNode", graphId, nodeId: a });
      assert.ok(runtime.snapshot().projection.nodes.some((node) => node.id === sibling));
      assert.ok(!runtime.snapshot().projection.nodes.some((node) => [a, b, continued].includes(node.id)));
      for (const name of readdirSync(runtime.graph!.dir))
        assert.ok(!readFileSync(join(runtime.graph!.dir, name), "utf8").includes("DELETE_"), name);
      const exported = (await runtime.control({ action: "exportJsonl" })) as { path: string };
      assert.ok(!readFileSync(exported.path, "utf8").includes("DELETE_"));
      const ids = runtime
        .snapshot()
        .projection.nodes.map((node) => node.id)
        .sort();
      const beforeReopen = runtime.snapshot().graph!.epoch;
      await runtime.close();
      await runtime.open(graphId);
      assert.notEqual(runtime.snapshot().graph!.epoch, beforeReopen, "a reloaded history must not reuse the old pool");
      assert.deepEqual(
        runtime
          .snapshot()
          .projection.nodes.map((node) => node.id)
          .sort(),
        ids,
      );
      await retryOldRequests();
      const mainNode = runtime.snapshot().projection.nodes.find((node) => node.title === "main")!;
      await runtime.control({ action: "deleteNode", graphId, nodeId: mainNode.id });
      assert.equal(runtime.snapshot().projection.activeNodeId, root);
      assert.ok(
        !JSON.stringify(runtime.main.runtime.session.sessionManager.buildSessionContext()).includes("main answer"),
      );
      await retryOldRequests();
      await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
      await runtime.control({ action: "deleteNode", graphId, nodeId: root });
      assert.equal(runtime.snapshot().projection.nodes.length, 0);
      assert.equal(runtime.state().model?.provider, "faux");
      assert.equal(runtime.state().model?.id, "test");
      assert.ok(
        runtime.main.runtime.session.sessionManager
          .buildSessionContext()
          .messages.every((message: { role: string }) => message.role === "system"),
        "deletion leaves no conversation messages in model context",
      );
      const fresh = await prompt("fresh", null, "fresh");
      assert.equal(runtime.snapshot().projection.nodes.length, 1);
      const failingChild = await prompt("failure-child", fresh, "failure child");
      await runtime.control({ action: "setTools", names: ["read"] });
      const graph = runtime.graph!;
      const commitFailure = t.mock.method(graph, "finishDeletion", () => {
        const plan = JSON.parse(readFileSync(join(graph.dir, "delete-pending.json"), "utf8"));
        durableWrite(graph.main, plan.writes.main); // Fail after one file has already committed.
        throw new Error("simulated EACCES");
      });
      await assert.rejects(
        runtime.control({ action: "deleteNode", graphId, nodeId: failingChild }),
        /simulated EACCES/,
      );
      assert.equal(commitFailure.mock.callCount(), 2);
      commitFailure.mock.restore();
      assert.equal(Boolean(runtime.main.runtime), false);
      assert.equal(runtime.snapshot().runtime.available, false);
      assert.equal(broadcast?.runtime.available, false, "every connected renderer sees the unavailable state");
      assert.match(broadcast?.graph?.storageError ?? "", /Reopen this session/);
      await assert.rejects(
        runtime.control({ action: "promptAt", requestId: "blocked", nodeId: fresh, text: "blocked" }),
        /Reopen this session/,
      );
      const openFailure = t.mock.method(runtime.main, "factory", () => async () => {
        throw new Error("simulated open failure");
      });
      await assert.rejects(runtime.open(graphId), /simulated open failure/);
      openFailure.mock.restore();
      assert.equal(runtime.snapshot().runtime.available, false);
      await runtime.open(graphId);
      assert.equal(runtime.snapshot().runtime.available, true);
      assert.equal(runtime.snapshot().graph?.storageError, undefined);
      assert.deepEqual(
        runtime.main.runtime.session.getActiveToolNames(),
        ["read"],
        "recovery restores tool restrictions even after a failed reopen",
      );
      assert.ok(!runtime.snapshot().projection.nodes.some((node) => node.id === failingChild));
      const last = await prompt("after-recovery", fresh, "after recovery");
      const prepareFailure = t.mock.method(runtime.graph!, "deleteNode", () => {
        throw new Error("simulated validation failure");
      });
      await assert.rejects(
        runtime.control({ action: "deleteNode", graphId, nodeId: last }),
        /simulated validation failure/,
      );
      prepareFailure.mock.restore();
      assert.equal(
        runtime.snapshot().runtime.available,
        true,
        "a pre-commit failure restores the usable original session",
      );
      assert.equal(runtime.snapshot().projection.activeNodeId, last);
      assert.deepEqual(runtime.main.runtime.session.getActiveToolNames(), ["read"]);
    } finally {
      release?.();
      await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);
test("exports carry stored file-change diffs", { timeout: 20000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "pix-export-diffs-"));
  const previous = process.env.PIX_HOME,
    previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PIX_HOME = home;
  process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
  const cwd = join(home, "workspace");
  mkdirSync(cwd);
  const runtime = testRuntime(
    cwd,
    join(home, "sessions"),
    () => {},
    async () => {},
  );
  const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
  const factory = runtime.main.factory.bind(runtime.main);
  runtime.main.factory = (pi) => async (args) => {
    const result = await factory(pi)(args);
    result.services.modelRuntime.registerNativeProvider(faux.provider);
    return result;
  };
  try {
    await runtime.create();
    await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
    faux.setResponses([fauxAssistantMessage("done")]);
    await runtime.control({ action: "prompt", text: "change a file" });
    await until(() => runtime.snapshot().graph!.runs.every((r) => r.status !== "running"));
    // Drive the real write tool through the same agent hooks a live run uses,
    // so the file-changes extension appends its entry and snapshot.
    writeFileSync(join(cwd, "a.txt"), "before\n");
    const toolCall = { id: randomUUID(), name: "write", arguments: { path: "a.txt", content: "after\n" } };
    await runtime.main.runtime.session.agent.beforeToolCall({ toolCall, args: toolCall.arguments });
    const result = await (await runtime.main.pi()).createWriteTool(cwd).execute(toolCall.id, toolCall.arguments);
    await runtime.main.runtime.session.agent.afterToolCall({
      toolCall,
      args: toolCall.arguments,
      result,
      isError: false,
    });
    const snapshot = runtime.snapshot();
    const change = snapshot.projection.nodes.at(-1)!.fileChanges![0]!;
    const exported = (await runtime.control({ action: "exportJsonl" })) as { path: string };
    const entries = parseStrict(readFileSync(exported.path, "utf8")).entries;
    assert.equal(
      await readFileChange(exported.path, entries, change.ref),
      await readFileChange(snapshot.session.path, snapshot.entries, change.ref),
    );
    assert.match(await readFileChange(exported.path, entries, change.ref), /\+after/);
  } finally {
    await runtime.close();
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    rmSync(home, { recursive: true, force: true });
  }
});
test(
  "independent branches persist without merging; export during a run preserves the live runtime",
  { timeout: 30000 },
  async () => {
    const home = realpathSync.native(mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "pix-p-")));
    const previous = process.env.PIX_HOME,
      previousAgent = process.env.PI_CODING_AGENT_DIR;
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
    const cwd = join(home, "w");
    mkdirSync(cwd);
    const runtime = testRuntime(
      cwd,
      join(home, "sessions"),
      () => {},
      async () => {},
    );
    const summaryInputs: string[] = [];
    const summaryServer = await archiveHttpFixture((input) => {
      // Session overviews include pending node titles; only interval requests
      // consume source turns, whose isolation is asserted below.
      if (!input.includes("Write a concise session summary from the complete summaryTree.")) summaryInputs.push(input);
      return "Conversation summary";
    });
    summaryServer.install(join(home, ".pix", "agent"));
    runtime.setConversationArchiveEnabled(true);
    const sessionOptions = runtime.main["sessionServicesOptions"].bind(runtime.main);
    runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
      ...sessionOptions(pi, cwd),
      agentDir: join(home, "host-agent"),
    });
    const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      return result;
    };
    let releaseMain!: () => void;
    let releaseA!: () => void;
    try {
      await runtime.create();
      await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
      // Real providers keep optional fields in memory which Pi omits from JSONL.
      faux.setResponses([{ ...fauxAssistantMessage("root answer"), errorMessage: undefined }]);
      await runtime.control({ action: "prompt", text: "root prompt" });
      const manager = runtime.main.runtime.session.sessionManager as SessionManager;
      const answer = manager
        .getEntries()
        .find((entry) => entry.type === "message" && entry.message.role === "assistant")!;
      manager.appendContextEdit(answer.id, { content: "edited root context" });
      manager.appendUsage("cache_warm", "faux", "test", fauxAssistantMessage("").usage);
      await runtime.main.runtime.session.refreshContext();
      const root = runtime.snapshot().projection.activeNodeId!;
      faux.setResponses([
        async (context) => {
          assert.ok(JSON.stringify(context.messages).includes("edited root context"));
          assert.ok(!JSON.stringify(context.messages).includes("root answer"));
          await new Promise<void>((r) => {
            releaseMain = r;
          });
          return fauxAssistantMessage("main answer");
        },
        fauxAssistantMessage("A answer"),
        async (_context, options) => {
          await new Promise<void>((r) => {
            releaseA = r;
            options?.signal?.addEventListener("abort", () => r(), { once: true });
          });
          return fauxAssistantMessage("A continuation");
        },
        fauxAssistantMessage("B answer"),
      ]);
      await runtime.control({ action: "promptAt", requestId: "main-run", nodeId: root, text: "main question" });
      await until(() => Boolean(releaseMain));
      const mainFile = runtime.graph!.main;
      const runningMain = readFileSync(mainFile, "utf8");
      await runtime.control({ action: "promptAt", requestId: "A-run", nodeId: root, text: "A question" });
      await until(() => {
        const run = runtime.snapshot().graph!.runs.find((r) => r.requestId === "A-run");
        if (run?.status === "interrupted") throw new Error(run.error);
        return run?.status === "idle";
      });
      const a = runtime.snapshot().graph!.runs.find((r) => r.requestId === "A-run")!;
      assert.equal(
        runtime.snapshot().session.firstMessage,
        "root prompt",
        "branch snapshots retain the main session title",
      );
      assert.equal(runtime.main.runtime.session.isStreaming, true);
      assert.equal(summaryServer.inputs.length, 0, "settled branches only trigger indexing");
      await runtime.control({ action: "archiveConversation", graphId: mainFile });
      assert.ok(summaryInputs.some((input) => input.includes("A answer")));
      assert.ok(
        !summaryInputs.some((input) => input.includes("main question")),
        "unfinished main turn must not enter interval summaries",
      );
      assert.equal(readFileSync(mainFile, "utf8"), runningMain, "main file is untouched by finished child");
      const beforeContinuation = runtime.graph!.records.size;
      await runtime.control({ action: "promptAt", requestId: "A-next", nodeId: a.nodeId, text: "A next question" });
      await until(() => Boolean(releaseA));
      assert.equal(runtime.graph!.records.size, beforeContinuation, "continuing an idle leaf reuses its session");
      await runtime.control({ action: "promptAt", requestId: "B-run", nodeId: a.nodeId, text: "B question" });
      await until(() => runtime.snapshot().graph!.runs.some((r) => r.requestId === "B-run" && r.status === "idle"));
      assert.ok(!summaryInputs.some((input) => input.includes("B answer")));
      await runtime.control({ action: "archiveConversation", graphId: mainFile });
      assert.ok(summaryInputs.some((input) => input.includes("B answer")));
      assert.ok(
        !summaryInputs.some((input) => input.includes("A next question")),
        "unfinished A must not block B or enter its summary",
      );
      const b = runtime.snapshot().graph!.runs.find((r) => r.requestId === "B-run")!;
      assert.equal(runtime.snapshot().projection.nodes.find((n) => n.id === b.nodeId)!.parentId, a.nodeId);
      const count = runtime.graph!.records.size;
      await runtime.control({ action: "promptAt", requestId: "B-run", nodeId: a.nodeId, text: "B question" });
      assert.equal(runtime.graph!.records.size, count);
      const continuing = runtime.snapshot().graph!.runs.find((r) => r.requestId === "A-next")!;
      await assert.rejects(
        runtime.control({ action: "branchAbort", branchId: continuing.branchId, runId: "stale-run" }),
        /stale/,
      );
      assert.equal(runtime.snapshot().graph!.runs.find((r) => r.requestId === "A-next")!.status, "running");
      await runtime.control({ action: "branchAbort", branchId: continuing.branchId, runId: continuing.runId });
      assert.equal(runtime.main.runtime.session.isStreaming, true, "stopping A does not stop the main run");
      const live = runtime.main.runtime;
      const exported = (await runtime.control({ action: "exportJsonl" })) as { path: string };
      assert.ok(readFileSync(exported.path, "utf8").includes("B answer"));
      assert.equal(runtime.main.runtime, live, "export never replaces the active runtime");
      assert.equal(runtime.main.runtime.session.isStreaming, true);
      assert.equal(readFileSync(mainFile, "utf8"), runningMain);
      const html = (await runtime.control({ action: "exportHtml" })) as { path: string };
      assert.ok(readFileSync(html.path, "utf8").includes("<!DOCTYPE html>"));
      await assert.rejects(runtime.control({ action: "exportHtml", outputPath: mainFile }), /already exists/);
      releaseMain();
      await until(() => runtime.snapshot().graph!.runs.every((r) => r.status !== "running"));
      await new Promise((r) => setTimeout(r, 600));
      const done = runtime.snapshot();
      assert.equal(done.graph!.storageError, undefined);
      assert.ok(!readFileSync(mainFile, "utf8").includes("B answer"), "idle sessions never merge automatically");
      const messages = runtime.main.runtime.session.sessionManager.buildSessionContext().messages;
      assert.ok(messages.some((m: any) => JSON.stringify(m).includes("main answer")));
      assert.ok(!messages.some((m: any) => JSON.stringify(m).includes("B answer")));
      const nodes = new Map(
        done.projection.nodes.map((n) => [n.id, { parentId: n.parentId, leafEntryId: n.leafEntryId }]),
      );
      await runtime.close();
      await runtime.open(mainFile);
      // Source files are enumerated by filename after restart, not creation order.
      assert.deepEqual(
        new Map(
          runtime.snapshot().projection.nodes.map((n) => [n.id, { parentId: n.parentId, leafEntryId: n.leafEntryId }]),
        ),
        nodes,
      );
      assert.ok(
        JSON.stringify(runtime.main.runtime.session.sessionManager.buildSessionContext()).includes(
          "edited root context",
        ),
      );
      runtime.main.runtime.session.sessionManager.resetLeaf();
      await runtime.close();
      await runtime.open(mainFile);
      assert.equal(
        runtime.main.runtime.session.sessionManager.buildSessionContext().messages.length,
        0,
        "an explicitly empty main context survives reopening, even if SDK startup appends settings",
      );
    } finally {
      releaseA?.();
      releaseMain?.();
      await runtime.close();
      await summaryServer.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);
// The export round-trips several real session trees; the slowest CI runner
// (macos-15-intel) exceeds 60s for it under full-suite load.
test(
  "branch export copies a node and all descendants into a standalone graph without touching the source",
  { timeout: 120000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), "pix-export-branch-"));
    const previous = process.env.PIX_HOME,
      previousAgent = process.env.PI_CODING_AGENT_DIR;
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
    const cwd = join(home, "workspace");
    mkdirSync(cwd);
    const sessions = join(home, "sessions");
    const runtime = testRuntime(
      cwd,
      sessions,
      () => {},
      async () => {},
    );
    const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      return result;
    };
    let releaseHeld!: () => void;
    try {
      await runtime.create();
      await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
      async function turn(requestId: string, nodeId: string | null, text: string, answer: string) {
        faux.setResponses([fauxAssistantMessage(answer)]);
        await runtime.control({
          action: "promptAt",
          requestId,
          nodeId,
          text,
          provider: "faux",
          modelId: "test",
          ...(requestId === "a"
            ? { promptOverride: { mode: "append" as const, name: "reviewer", text: "Review carefully" } }
            : {}),
        });
        await until(() => runtime.snapshot().graph!.runs.every((run) => run.status !== "running"));
        return runtime.snapshot().projection.nodes.find((node) => node.title === text)!.id;
      }
      const root = await turn("root", null, "root prompt", "root answer");
      // Advance main past the root so prompts at the historical root fork parallel branches.
      const main = await turn("main", root, "main question", "main answer");
      const a = await turn("a", root, "A question", "A answer");
      const a2 = await turn("a-next", a, "A next question", "A next answer");
      const b = await turn("b", a, "B question", "B answer");
      const graphId = runtime.graph!.main;
      const graphBefore = readFileSync(graphId, "utf8");
      const recordsBefore = runtime.graph!.records.size;
      const nodesBefore = runtime
        .snapshot()
        .projection.nodes.map((node) => node.id)
        .sort();

      await assert.rejects(
        runtime.control({ action: "exportBranchSession", graphId: "other", nodeId: a2 }),
        /same graph/,
      );
      await assert.rejects(
        runtime.control({ action: "exportBranchSession", graphId, nodeId: "turn:gone" }),
        /no longer exists/,
      );
      // The selected node becomes the root; every following branch stays connected.
      const midExport = (await runtime.control({ action: "exportBranchSession", graphId, nodeId: a })) as {
        path: string;
      };
      const midRaw = readFileSync(midExport.path, "utf8");
      for (const text of ["A question", "A answer", "A next question", "B question"])
        assert.ok(midRaw.includes(text), text);
      for (const text of ["root prompt", "root answer", "main question"]) assert.ok(!midRaw.includes(text), text);
      const midData = parseStrict(midRaw);
      const midProjection = projectSession(midData.entries, midData.entries.at(-1)!.id);
      assert.equal(midProjection.nodes.find((node) => node.title === "A question")!.parentId, null);
      assert.equal(midProjection.nodes.find((node) => node.title === "A question")!.promptOverride?.name, "reviewer");
      for (const title of ["A next question", "B question"])
        assert.equal(midProjection.nodes.find((node) => node.title === title)!.parentId, a);
      const beforeExport = (await runtime.control({
        action: "exportBranchSession",
        graphId,
        nodeId: a,
        direction: "ancestors",
      })) as { path: string };
      const beforeData = parseStrict(readFileSync(beforeExport.path, "utf8"));
      const beforeManager = SessionManager.inMemory(cwd, undefined, [beforeData.header, ...beforeData.entries] as any);
      assert.deepEqual(
        projectSession(beforeData.entries, beforeManager.getLeafId()).nodes.map((n) => n.title),
        ["root prompt", "A question"],
      );
      const afterManager = SessionManager.inMemory(cwd, undefined, [midData.header, ...midData.entries] as any);
      assert.equal(
        projectSession(beforeData.entries, beforeManager.getLeafId()).nodes.at(-1)!.promptOverride?.name,
        "reviewer",
      );
      assert.match(beforeManager.getSessionName()!, /^↑ [a-f0-9]{6} · A question$/);
      assert.match(afterManager.getSessionName()!, /^↓ [a-f0-9]{6} · A question$/);
      const repeatExport = (await runtime.control({
        action: "exportBranchSession",
        graphId,
        nodeId: a,
        direction: "ancestors",
      })) as { path: string };
      assert.notEqual(
        SessionManager.open(repeatExport.path).getSessionName()!.slice(0, 8),
        beforeManager.getSessionName()!.slice(0, 8),
        "repeated exports remain distinguishable when the session list truncates long titles",
      );

      const rootExport = (await runtime.control({ action: "exportBranchSession", graphId, nodeId: root })) as {
        path: string;
      };
      const rootRaw = readFileSync(rootExport.path, "utf8");
      assert.ok(rootRaw.includes("root answer"));
      for (const text of ["A question", "A next question", "B question", "main question"])
        assert.ok(rootRaw.includes(text), text);

      const exported = (await runtime.control({ action: "exportBranchSession", graphId, nodeId: a2 })) as {
        path: string;
      };
      const raw = readFileSync(exported.path, "utf8");
      assert.ok(exported.path.startsWith(sessions), "the exported session lands in the session directory");
      for (const text of ["A next question", "A next answer"]) assert.ok(raw.includes(text), text);
      for (const text of [
        "root prompt",
        "root answer",
        "A question",
        "A answer",
        "main question",
        "B question",
        "B answer",
      ])
        assert.ok(!raw.includes(text), text);
      const parsed = parseStrict(raw);
      assert.notEqual(parsed.header.id, parseStrict(graphBefore).header.id);
      assert.equal(parsed.header.parentSession, graphId);
      const manager = SessionManager.inMemory(cwd, undefined, [parsed.header, ...parsed.entries] as any);
      assert.equal(manager.getTree().length, 1, "the exported leaf is a standalone turn");
      assert.equal(readFileSync(graphId, "utf8"), graphBefore);
      assert.equal(runtime.graph!.records.size, recordsBefore);
      assert.deepEqual(
        runtime
          .snapshot()
          .projection.nodes.map((node) => node.id)
          .sort(),
        nodesBefore,
      );

      const exportedB = (await runtime.control({ action: "exportBranchSession", graphId, nodeId: b })) as {
        path: string;
      };
      const rawB = readFileSync(exportedB.path, "utf8");
      assert.ok(rawB.includes("B answer"));
      for (const text of ["root prompt", "A question", "A next question"]) assert.ok(!rawB.includes(text), text);

      faux.setResponses([
        async () => {
          await new Promise<void>((r) => {
            releaseHeld = r;
          });
          return fauxAssistantMessage("held answer");
        },
      ]);
      await runtime.control({
        action: "promptAt",
        requestId: "held",
        nodeId: a2,
        text: "held question",
        provider: "faux",
        modelId: "test",
      });
      await until(() => {
        const run = runtime.snapshot().graph!.runs.find((r) => r.requestId === "held");
        return run?.status === "running" && Boolean(run.nodeId);
      });
      const held = runtime.snapshot().graph!.runs.find((r) => r.requestId === "held")!;
      await assert.rejects(
        runtime.control({ action: "exportBranchSession", graphId, nodeId: held.nodeId! }),
        /Wait for all turns/,
      );
      await assert.rejects(
        runtime.control({ action: "exportBranchSession", graphId, nodeId: a }),
        /Wait for all turns/,
      );
      const beforeWhileRunning = (await runtime.control({
        action: "exportBranchSession",
        graphId,
        nodeId: a,
        direction: "ancestors",
      })) as { path: string };
      assert.ok(
        !readFileSync(beforeWhileRunning.path, "utf8").includes("held question"),
        "running descendants do not block exporting earlier history",
      );
      await assert.rejects(
        runtime.control({ action: "exportBranchSession", graphId, nodeId: held.nodeId!, direction: "ancestors" }),
        /Wait for all turns/,
      );
      releaseHeld();
      await until(() => runtime.snapshot().graph!.runs.every((run) => run.status !== "running"));

      // A process exit can leave an interrupted run with an intact transcript.
      const aRecord = runtime.graph!.records.get(
        runtime.snapshot().projection.nodes.find((node) => node.id === a)!.branchId!,
      )!;
      aRecord.status = "running";
      runtime.graph!.save(aRecord);
      await runtime.close();
      await runtime.open(graphId);
      assert.match(runtime.graph!.records.get(aRecord.id)!.error!, /Execution interrupted/);
      const interruptedExport = (await runtime.control({ action: "exportBranchSession", graphId, nodeId: b })) as {
        path: string;
      };
      assert.ok(
        readFileSync(interruptedExport.path, "utf8").includes("B answer"),
        "an interrupted ancestor with intact data remains exportable",
      );

      // An unrelated damaged branch must not block a healthy path. The damaged
      // branch's recovered preview must never be mistaken for its full source.
      const bRecord = runtime.graph!.records.get(
        runtime.snapshot().projection.nodes.find((node) => node.id === b)!.branchId!,
      )!;
      const bPath = runtime.graph!.path(bRecord.id);
      const bOriginal = readFileSync(bPath, "utf8");
      await runtime.close();
      durableWrite(bPath, bOriginal + '{"type":"message"');
      await runtime.open(graphId);
      assert.ok(runtime.graph!.recoveryMessages.length);
      const healthyExport = (await runtime.control({ action: "exportBranchSession", graphId, nodeId: a2 })) as {
        path: string;
      };
      const healthyRaw = readFileSync(healthyExport.path, "utf8");
      assert.ok(healthyRaw.includes("A next answer"));
      assert.ok(!healthyRaw.includes("B question"));
      const healthyBefore = (await runtime.control({
        action: "exportBranchSession",
        graphId,
        nodeId: a,
        direction: "ancestors",
      })) as { path: string };
      const healthyBeforeData = parseStrict(readFileSync(healthyBefore.path, "utf8"));
      assert.deepEqual(
        projectSession(healthyBeforeData.entries, healthyBeforeData.entries.at(-1)!.id).nodes.map((n) => n.title),
        ["root prompt", "A question"],
      );
      const healthyMain = (await runtime.control({ action: "exportBranchSession", graphId, nodeId: main })) as {
        path: string;
      };
      assert.ok(readFileSync(healthyMain.path, "utf8").includes("main answer"));
      await assert.rejects(
        runtime.control({ action: "exportBranchSession", graphId, nodeId: root }),
        /Invalid session JSON/,
      );
      const filesBefore = readdirSync(sessions).sort();
      await assert.rejects(
        runtime.control({ action: "exportBranchSession", graphId, nodeId: b }),
        /Invalid session JSON/,
      );
      assert.deepEqual(
        readdirSync(sessions).sort(),
        filesBefore,
        "failed validation produces no export or temporary output",
      );
      assert.equal(readFileSync(bPath, "utf8"), bOriginal + '{"type":"message"');
      await assert.rejects(runtime.control({ action: "exportJsonl" }), /source data needs recovery/);

      // A descendant that cannot even be displayed is still a required source.
      const bCheckpoint = runtime.graph!.checkpointPath(bRecord.id);
      await runtime.close();
      rmSync(bPath);
      rmSync(bCheckpoint);
      await runtime.open(graphId);
      assert.ok(!runtime.snapshot().projection.nodes.some((node) => node.id === b));
      await assert.rejects(
        runtime.control({ action: "exportBranchSession", graphId, nodeId: a }),
        /Branch source unavailable/,
      );

      // Successfully recovered cursor metadata does not make conversation data invalid.
      await runtime.close();
      durableWrite(bPath, bOriginal);
      durableWrite(bCheckpoint, bOriginal);
      durableWrite(join(`${graphId}.pix-tree`, "cursor.json"), "broken");
      await runtime.open(graphId);
      assert.ok(runtime.graph!.recoveryMessages.some((message) => message.includes("Recovered metadata")));
      // Origin parentId is provenance; deletion may have reparented the path.
      const selectedRecord = runtime.graph!.records.get(bRecord.id)!;
      selectedRecord.parentId = "removed-original-parent";
      const recoveredExport = (await runtime.control({ action: "exportBranchSession", graphId, nodeId: b })) as {
        path: string;
      };
      assert.ok(readFileSync(recoveredExport.path, "utf8").includes("B answer"));
      selectedRecord.parentId = bRecord.parentId;
      // Unreadable origin metadata hides the entire descendant from records and
      // projection. Export must not silently succeed with that branch omitted.
      const bOrigin = `${bPath}.origin.json`;
      await runtime.close();
      const originBefore = readFileSync(bOrigin, "utf8");
      durableWrite(bOrigin, "broken");
      rmSync(`${bOrigin}.bak`, { force: true });
      await runtime.open(graphId);
      assert.equal(runtime.graph!.records.has(bRecord.id), false);
      const beforeMissingMetadataExport = readdirSync(sessions).sort();
      await assert.rejects(
        runtime.control({ action: "exportBranchSession", graphId, nodeId: a }),
        /Branch metadata unavailable/,
      );
      assert.deepEqual(readdirSync(sessions).sort(), beforeMissingMetadataExport);
      await runtime.close();
      durableWrite(bOrigin, originBefore);
      await runtime.open(graphId);
      const aPath = runtime.graph!.path(aRecord.id);
      await runtime.close();
      durableWrite(aPath, readFileSync(aPath, "utf8") + '{"type":"message"');
      await runtime.open(graphId);
      await assert.rejects(
        runtime.control({ action: "exportBranchSession", graphId, nodeId: b }),
        /Invalid session JSON/,
        "a damaged ancestor cannot be replaced with its recovered preview",
      );

      // The export is a live, standalone session: it reopens and continues on its own.
      await runtime.close();
      await runtime.open(midExport.path);
      assert.deepEqual(
        runtime
          .snapshot()
          .projection.nodes.map((node) => node.title)
          .sort(),
        ["A next question", "A question", "B question"],
      );
      assert.equal(runtime.snapshot().projection.nodes.find((node) => node.id === a)!.parentId, null);
      for (const id of [a2, b])
        assert.equal(runtime.snapshot().projection.nodes.find((node) => node.id === id)!.parentId, a);
      await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
      faux.setResponses([fauxAssistantMessage("exported continuation")]);
      await runtime.control({ action: "prompt", text: "continue exported" });
      await until(() => runtime.snapshot().graph!.runs.every((run) => run.status !== "running"));
      assert.equal(runtime.snapshot().projection.nodes.length, 4);
      assert.equal(runtime.snapshot().projection.nodes.at(-1)!.title, "continue exported");
      assert.equal(runtime.snapshot().projection.nodes.at(-1)!.promptOverride?.name, "reviewer");
      const fork = await turn("export-fork", a, "new fork after export", "new fork answer");
      assert.equal(runtime.snapshot().projection.nodes.find((n) => n.id === fork)!.parentId, a);
      const reopenedGraph = runtime.graph!.main;
      const sourceBeforeRepeat = readFileSync(reopenedGraph, "utf8");
      for (const direction of ["ancestors", "descendants"] as const) {
        const repeated = (await runtime.control({
          action: "exportBranchSession",
          graphId: reopenedGraph,
          nodeId: fork,
          direction,
        })) as { path: string };
        const data = parseStrict(readFileSync(repeated.path, "utf8"));
        const manager = SessionManager.open(repeated.path);
        assert.deepEqual(
          projectSession(data.entries, manager.getLeafId()).nodes.map((n) => n.title),
          direction === "ancestors" ? ["A question", "new fork after export"] : ["new fork after export"],
        );
        const context = JSON.stringify(manager.buildSessionContext().messages);
        assert.ok(context.includes("new fork answer"));
        assert.equal(context.includes("A answer"), direction === "ancestors");
        assert.ok(!context.includes("B answer") && !context.includes("root answer"));
      }
      assert.equal(readFileSync(reopenedGraph, "utf8"), sourceBeforeRepeat);
    } finally {
      releaseHeld?.();
      await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  "explicit branches fork main and child tips while ordinary prompts keep continuing their branch",
  { timeout: 30000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), "pix-explicit-fork-"));
    const previous = process.env.PIX_HOME,
      previousAgent = process.env.PI_CODING_AGENT_DIR;
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, "agent");
    const runtime = testRuntime(
      home,
      join(home, "sessions"),
      () => {},
      async () => {},
    );
    const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      return result;
    };
    try {
      await runtime.create();
      async function turn(text: string, nodeId: string | null, forceFork = false) {
        faux.setResponses([fauxAssistantMessage(`Answer ${text}`)]);
        const input = {
          action: "promptAt" as const,
          requestId: text,
          text,
          nodeId,
          forceFork,
          provider: "faux",
          modelId: "test",
        };
        await runtime.control(input);
        await until(() => runtime.snapshot().graph!.runs.every((r) => r.status !== "running"));
        const node = runtime.snapshot().projection.nodes.find((n) => n.title === text)!;
        await runtime.control(input);
        assert.equal(runtime.snapshot().projection.nodes.filter((n) => n.title === text).length, 1);
        return node;
      }
      const root = await turn("root", null);
      const mainBefore = readFileSync(runtime.graph!.main, "utf8");
      const child = await turn("child", root.id, true);
      assert.notEqual(child.branchId, "main");
      assert.equal(child.parentId, root.id);
      assert.equal(readFileSync(runtime.graph!.main, "utf8"), mainBefore);
      const continuation = await turn("child-next", child.id);
      assert.equal(continuation.branchId, child.branchId);
      const childPath = runtime.graph!.path(child.branchId!);
      const childBefore = readFileSync(childPath, "utf8");
      const nested = await turn("nested", continuation.id, true);
      assert.notEqual(nested.branchId, child.branchId);
      assert.equal(nested.parentId, continuation.id);
      assert.equal(runtime.graph!.records.get(nested.branchId!)!.parentId, child.branchId);
      assert.equal(readFileSync(childPath, "utf8"), childBefore);
      const childAfterFork = await turn("child-after-fork", continuation.id);
      assert.equal(childAfterFork.branchId, child.branchId);
      assert.equal(childAfterFork.parentId, continuation.id);
      assert.equal(runtime.graph!.records.size, 2);
      const mainNext = await turn("main-next", root.id);
      assert.equal(mainNext.branchId, "main");
      const graphId = runtime.graph!.main;
      await runtime.close();
      await runtime.open(graphId);
      assert.equal(runtime.snapshot().projection.nodes.find((n) => n.id === nested.id)!.branchId, nested.branchId);
      const resumed = await turn("nested-next", nested.id);
      assert.equal(resumed.branchId, nested.branchId);
      assert.equal(resumed.parentId, nested.id);
      const childResumed = await turn("child-after-restart", childAfterFork.id);
      assert.equal(childResumed.branchId, child.branchId);
      assert.equal(childResumed.parentId, childAfterFork.id);
      assert.equal(runtime.graph!.records.size, 2);
      const flag = (id: string) => runtime.snapshot().projection.nodes.find((node) => node.id === id)?.continuable;
      assert.equal(flag(root.id), false, "a passed-over main tip loses in-place continuation");
      assert.notEqual(flag(mainNext.id), false, "the main tip keeps it");
      assert.equal(flag(child.id), false);
      assert.notEqual(flag(childResumed.id), false, "a branch tip keeps it");
      assert.equal(flag(nested.id), false);
    } finally {
      await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  "a long session ships a bounded window while paging, search, lookups and forks see the whole history",
  { timeout: 30000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "pix-window-"));
    const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
    mkdirSync(join(home, "sessions"), { recursive: true });
    const runtime = testRuntime(
      home,
      join(home, "sessions"),
      () => {},
      async () => {},
    );
    const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      return result;
    };
    t.after(async () => {
      await runtime.close();
      if (previous.home === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous.home;
      if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous.agent;
      rmSync(home, { recursive: true, force: true });
    });
    const history: RawSessionEntry[] = [];
    let parentId: string | null = null;
    for (let i = 0; i < SNAPSHOT_TURN_LIMIT + 20; i++) {
      history.push({
        type: "message",
        id: `u${i}`,
        parentId,
        timestamp: String(i),
        message: { role: "user", content: [{ type: "text", text: `needle ${i}` }] },
      });
      history.push({
        type: "message",
        id: `a${i}`,
        parentId: `u${i}`,
        timestamp: String(i),
        message: { role: "assistant", content: [{ type: "text", text: `answer ${i}` }] },
      });
      parentId = `a${i}`;
    }
    const path = join(home, "sessions", "long.jsonl");
    writeFileSync(
      path,
      encodeSession({
        header: { type: "session", version: 3, id: "long", timestamp: "2026-01-01T00:00:00.000Z", cwd: home },
        entries: history,
      }),
    );
    await runtime.open(path);
    // A read-side route that arrives before the first snapshot still sees history.
    assert.ok(runtime.branchWindow(null, SNAPSHOT_TURN_LIMIT).entries.length > 0, "an early window is not empty");
    const snapshot = runtime.snapshot();
    const turns = (list: RawSessionEntry[]) =>
      list.filter((entry) => entry.type === "message" && (entry.message as { role?: string }).role === "user").length;
    assert.equal(turns(snapshot.entries), SNAPSHOT_TURN_LIMIT, "the wire carries only the newest turns");
    assert.equal(snapshot.projection.messagesHasEarlier, true);
    assert.equal(turns(runtime.fullEntries()), SNAPSHOT_TURN_LIMIT + 20, "the runtime keeps the whole history");
    assert.equal(runtime.entryById("u0")?.id, "u0", "an entry outside the window still resolves");
    const all = runtime.branchWindow(snapshot.projection.leafId, SNAPSHOT_TURN_LIMIT + 40);
    assert.equal(all.hasEarlier, false);
    assert.equal(turns(all.entries), SNAPSHOT_TURN_LIMIT + 20, "paging back reaches the true root");
    const page = runtime.branchWindow(snapshot.projection.leafId, 10);
    assert.equal(page.hasEarlier, true, "a short page reports the older history it left behind");
    assert.equal(turns(page.entries), 10);
    assert.ok(runtime.searchEntries("needle 0").length > 0, "search reads beyond the window");
    // Forking from a node the window paged out must still find the branch point
    // and copy the full prefix up to it, not the wire's bounded window.
    const oldNode = snapshot.projection.nodes.find((n) => n.leafEntryId === "a5")!;
    assert.ok(oldNode, "the projection still exposes paged-out nodes");
    faux.setResponses([fauxAssistantMessage("fork reply")]);
    await runtime.control({
      action: "promptAt",
      requestId: "old-fork",
      text: "old fork",
      nodeId: oldNode.id,
      forceFork: true,
      provider: "faux",
      modelId: "test",
    });
    await until(() => runtime.snapshot().projection.nodes.some((n) => n.title === "old fork"));
    await until(() => runtime.snapshot().graph!.runs.every((r) => r.status !== "running"));
    const fork = runtime.snapshot().projection.nodes.find((n) => n.title === "old fork")!;
    assert.notEqual(fork.branchId, "main");
    const baseline = runtime.graph!.records.get(fork.branchId!)!.baseline;
    assert.ok(
      baseline.some((e) => e.id === "u0"),
      "the fork copies history from before the window",
    );
    assert.ok(
      baseline.some((e) => e.id === "a5"),
      "the fork copies its branch point",
    );
    assert.ok(!baseline.some((e) => e.id === "u20"), "the fork stops at the branch point");
  },
);

test("a failed branch run keeps the branch's full history paged and searchable", { timeout: 30000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pix-failed-branch-"));
  const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
  process.env.PIX_HOME = home;
  process.env.PI_CODING_AGENT_DIR = join(home, ".pix", "agent");
  const cwd = join(home, "workspace");
  mkdirSync(cwd);
  const runtime = testRuntime(
    cwd,
    home,
    () => {},
    async () => {},
  );
  const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
  const factory = runtime.main.factory.bind(runtime.main);
  runtime.main.factory = (pi) => async (args) => {
    const result = await factory(pi)(args);
    result.services.modelRuntime.registerNativeProvider(faux.provider);
    return result;
  };
  t.after(async () => {
    await runtime.close();
    if (previous.home === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous.home;
    if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.agent;
    rmSync(home, { recursive: true, force: true });
  });
  const history: RawSessionEntry[] = [];
  let parentId: string | null = null;
  for (let i = 0; i < SNAPSHOT_TURN_LIMIT + 20; i++) {
    history.push({
      type: "message",
      id: `u${i}`,
      parentId,
      timestamp: String(i),
      message: { role: "user", content: [{ type: "text", text: `needle ${i}` }] },
    });
    history.push({
      type: "message",
      id: `a${i}`,
      parentId: `u${i}`,
      timestamp: String(i),
      message: { role: "assistant", content: [{ type: "text", text: `answer ${i}` }] },
    });
    parentId = `a${i}`;
  }
  const header = { type: "session", version: 3, id: "failed-branch", timestamp: "2026-01-01T00:00:00.000Z", cwd };
  const baseline = history.slice(0, 2); // the fork point stays on main
  const path = join(home, "failed-branch.jsonl");
  const files = new GraphFiles(path);
  files.acquire();
  durableWrite(path, encodeSession({ header, entries: baseline }));
  files.create(
    {
      id: "long",
      parentId: "main",
      forkEntryId: "",
      requestId: "seeded",
      request: { text: "needle 1" },
      inherited: Object.fromEntries(baseline.map((entry) => [entry.id, entry.id])),
      header,
      baseline,
      status: "idle",
      runId: "seeded-run",
    } as BranchRecord,
    { header, entries: history },
  );
  files.release();

  await runtime.open(path);
  const tip = runtime
    .snapshot()
    .projection.nodes.filter((node) => node.branchId === "long")
    .at(-1)!;
  assert.ok(tip, "the seeded branch hydrates into the graph");
  assert.ok(runtime.searchEntries("needle 1").length > 0, "search covers the branch's oldest turn before the failure");

  // The prompt itself succeeds; sealing fails after it, which routes the run
  // through executeBranch's failure path with the branch file already long.
  const graph = runtime["graph"] as GraphFiles;
  const seal = graph.seal.bind(graph);
  graph.seal = ((record: BranchRecord, data: unknown) => {
    throw new Error("simulated seal failure");
  }) as typeof graph.seal;
  faux.setResponses([fauxAssistantMessage("sealed never")]);
  await runtime.control({
    action: "promptAt",
    requestId: "boom",
    nodeId: tip.id,
    text: "fail here",
    provider: "faux",
    modelId: "test",
  });
  await until(() => runtime.snapshot().graph!.runs.find((run) => run.branchId === "long")?.status === "interrupted");
  graph.seal = seal;
  // The failed run must retain the branch's full history, not its live window.
  assert.ok(runtime.searchEntries("needle 1").length > 0, "search still covers the branch's oldest turn");
  const all = runtime.branchWindow(tip.leafEntryId, SNAPSHOT_TURN_LIMIT + 40);
  assert.equal(all.hasEarlier, false, "the walk reaches the true root, not a truncated one");
  // Branch-owned entries carry their canonical branch prefix in the merged history.
  assert.ok(
    all.entries.some((entry) => entry.id === "long:u1"),
    "paging back reaches the branch's oldest own turn",
  );
  assert.ok(
    all.entries.some((entry) => entry.id === "u0"),
    "paging back crosses into the inherited baseline",
  );
});

test("empty-session admission serializes root creation and rejects a second root", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pix-single-root-")));
  const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
  process.env.PIX_HOME = home;
  process.env.PI_CODING_AGENT_DIR = join(home, "agent");
  const runtime = testRuntime(
    home,
    join(home, "sessions"),
    () => {},
    async () => {},
  );
  const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
  runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
    cwd,
    agentDir: home,
    settingsManager: pi.SettingsManager.inMemory({}),
    resourceLoaderOptions: { noExtensions: true },
  });
  const factory = runtime.main.factory.bind(runtime.main);
  runtime.main.factory = (pi) => async (args) => {
    const result = await factory(pi)(args);
    result.services.modelRuntime.registerNativeProvider(faux.provider);
    return result;
  };
  try {
    await runtime.create();
    faux.setResponses([fauxAssistantMessage("First reply")]);
    const root = {
      action: "promptAt" as const,
      nodeId: null,
      requireEmptySession: true,
      text: "First root",
      provider: "faux",
      modelId: "test",
    };
    const results = await Promise.allSettled([
      runtime.control({ ...root, requestId: "first-root" }),
      runtime.control({ ...root, requestId: "second-root" }),
    ]);
    assert.equal(results[0]!.status, "fulfilled");
    assert.equal(results[1]!.status, "rejected");
    if (results[1]!.status === "rejected") assert.ok(results[1]!.reason instanceof PromptAdmissionRejected);
    const denied = runtime.requestStatus("second-root")!;
    assert.equal(denied.status, "rejected");
    assert.match(denied.error ?? "", /already has a root/);
    await until(() => !runtime.busy);
    // Retrying the admitted request remains idempotent after the session is populated.
    await runtime.control({ ...root, requestId: "first-root" });
    await assert.rejects(runtime.control({ ...root, requestId: "third-root" }), /already has a root/);
    assert.equal(runtime.snapshot().projection.nodes.filter((node) => node.parentId === null).length, 1);
    faux.setResponses([fauxAssistantMessage("Continuation")]);
    await runtime.control({
      ...root,
      requireEmptySession: undefined,
      requestId: "continuation",
      nodeId: runtime.snapshot().projection.activeNodeId,
    });
    await until(() => !runtime.busy);
    assert.equal(runtime.snapshot().projection.nodes.length, 2);
    const path = runtime.snapshot().session.path;
    await runtime.close();
    assert.deepEqual(new GraphFiles(path).requestStatus("second-root"), denied);
    await runtime.open(path);
    await assert.rejects(runtime.control({ ...root, requestId: "second-root" }), PromptAdmissionRejected);
    assert.deepEqual(
      runtime.snapshot().graph!.recoveredInputs,
      [],
      "rejected roots must not reappear as interrupted work after reopening",
    );
  } finally {
    await runtime.close();
    if (previous.home === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous.home;
    if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.agent;
    rmSync(home, { recursive: true, force: true });
  }
});

test(
  "request receipts persist an interruption for an actual stopped main or branch prompt",
  { timeout: 20_000 },
  async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "pix-request-stop-")));
    const previous = process.env.PIX_HOME,
      previousAgent = process.env.PI_CODING_AGENT_DIR;
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, "agent");
    const runtime = testRuntime(
      home,
      join(home, "sessions"),
      () => {},
      async () => {},
    );
    const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
    runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
      cwd,
      agentDir: home,
      settingsManager: pi.SettingsManager.inMemory({}),
      resourceLoaderOptions: { noExtensions: true },
    });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      return result;
    };
    try {
      const {
        session: { path },
      } = await runtime.create();
      const requests = [];
      for (const branch of ["main", "fork"]) {
        const requestId = `stopped-${branch}`;
        let started = false;
        faux.setResponses([
          async (_context, options) => {
            started = true;
            const signal = options?.signal;
            if (!signal?.aborted)
              await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
            return fauxAssistantMessage("", { stopReason: "aborted" });
          },
        ]);
        await runtime.control({
          action: "promptAt",
          requestId,
          text: requestId,
          provider: "faux",
          modelId: "test",
          nodeId: branch === "main" ? null : runtime.snapshot().projection.activeNodeId,
          forceFork: branch === "fork",
        });
        await until(() => started);
        const run = runtime.snapshot().graph!.runs.find((run) => run.requestId === requestId)!;
        await runtime.control({ action: "branchAbort", branchId: run.branchId, runId: run.runId });
        const stopped = runtime.requestStatus(requestId);
        assert.equal(stopped?.status, "interrupted");
        assert.equal(stopped.nodeId, runtime.snapshot().projection.nodes.find((node) => node.title === requestId)?.id);
        assert.match(stopped.error ?? "", /abort|stop/i);
        requests.push(stopped);
      }
      await runtime.close();
      const cold = new GraphFiles(path);
      for (const stopped of requests) assert.deepEqual(cold.requestStatus(stopped.requestId), stopped);
      const oldFile = cold.requestFile(requests[0]!.requestId);
      const oldReceipt = { ...JSON.parse(readFileSync(oldFile, "utf8")), state: "settled" };
      cold.saveRequest(oldReceipt);
      assert.deepEqual(cold.requestStatus(oldReceipt.requestId), requests[0]);
      assert.equal(
        JSON.parse(readFileSync(oldFile, "utf8")).state,
        "settled",
        "looking up old receipts does not rewrite them",
      );
      await runtime.open(path);
      assert.deepEqual(runtime.snapshot().graph!.recoveredInputs, [], "a stopped turn is already present in the graph");
    } finally {
      await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  "request receipts preserve exact results after follow-ups, branch reuse and reopening",
  { timeout: 30_000 },
  async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "pix-request-status-")));
    const previous = process.env.PIX_HOME,
      previousAgent = process.env.PI_CODING_AGENT_DIR;
    process.env.PIX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, "agent");
    const runtime = testRuntime(
      home,
      join(home, "sessions"),
      () => {},
      async () => {},
    );
    const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000 }] });
    runtime.main["sessionServicesOptions"] = (pi, cwd) => ({
      cwd,
      agentDir: home,
      settingsManager: pi.SettingsManager.inMemory({}),
      resourceLoaderOptions: { noExtensions: true },
    });
    const factory = runtime.main.factory.bind(runtime.main);
    runtime.main.factory = (pi) => async (args) => {
      const result = await factory(pi)(args);
      result.services.modelRuntime.registerNativeProvider(faux.provider);
      return result;
    };
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseLater!: () => void;
    const blockedLater = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    let releaseBranch!: () => void;
    const blockedBranch = new Promise<void>((resolve) => {
      releaseBranch = resolve;
    });
    try {
      const {
        session: { path },
      } = await runtime.create();
      const cold = new GraphFiles(path);
      const submit = (requestId: string, nodeId: string | null, origin: GraphRequestOrigin = "direct") =>
        runtime.control(
          {
            action: "promptAt",
            requestId,
            nodeId,
            text: requestId,
            provider: "faux",
            modelId: "test",
          },
          origin,
        );
      let entered = false,
        enteredLater = false;
      faux.setResponses([
        async () => {
          entered = true;
          await blocked;
          return fauxAssistantMessage("The delegated result");
        },
        async (_context, options) => {
          enteredLater = true;
          await Promise.race([
            blockedLater,
            new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true })),
          ]);
          return fauxAssistantMessage("A later queued result", { stopReason: "aborted" });
        },
      ]);
      await submit("original-request", null, "delegation");
      await until(() => entered);
      const running = runtime.requestStatus("original-request");
      assert.equal(running?.status, "running");
      assert.ok(running?.nodeId && running.leafId);
      assert.ok(runtime.entryById(running.leafId));
      assert.match(
        JSON.stringify(runtime.branchWindow(running.leafId, 10).entries),
        /original-request/,
        "the exact live leaf is readable before a snapshot is requested",
      );
      assert.equal(
        cold.requestStatus("original-request")?.status,
        "unknown",
        "a cold reader cannot classify a live owner",
      );
      await runtime.control({
        action: "followUp",
        text: "later follow-up",
        graphId: path,
        branchId: "main",
        runId: running!.runId!,
      });
      release();
      await until(() => enteredLater);
      const active = runtime.snapshot().graph!.runs.find((run) => run.requestId === "original-request")!;
      const stillRunning = runtime.requestStatus("original-request")!;
      assert.equal(active.status, "running");
      assert.notEqual(active.nodeId, running.nodeId, "ordinary canvas controls follow the branch tip");
      assert.equal(active.requestOrigin, "delegation");
      assert.equal(active.requestNodeId, running.nodeId, "the delegated request keeps its own node");
      assert.equal(stillRunning.status, "running");
      assert.equal(stillRunning.nodeId, running.nodeId);
      assert.equal(stillRunning.leafId, active.requestLeafId);
      const runningEntries = JSON.stringify(runtime.branchWindow(stillRunning.leafId!, 10).entries);
      assert.match(runningEntries, /The delegated result/);
      assert.doesNotMatch(runningEntries, /later follow-up/);
      await runtime.control({ action: "branchAbort", branchId: active.branchId, runId: active.runId });
      await until(() => !runtime.busy);

      const original = runtime.requestStatus("original-request");
      assert.equal(original?.status, "settled");
      assert.equal(original?.resultKnown, true);
      assert.equal(original.runId, running?.runId);
      assert.equal(
        original.nodeId,
        runtime.snapshot().projection.nodes.find((node) => node.title === "original-request")?.id,
      );
      assert.ok(original.leafId);
      assert.ok(
        runtime
          .fullEntries()
          .some(
            (entry) =>
              entry.customType === PROMPT_DISPLAY_CUSTOM_TYPE &&
              JSON.stringify(entry.data) === '{"requestId":"original-request"}',
          ),
        "plain prompts persist identity without duplicating text",
      );
      assert.ok(runtime.snapshot().projection.nodes.some((node) => node.title === "later follow-up"));
      const originalEntries = JSON.stringify(runtime.branchWindow(original.leafId, 10).entries);
      assert.match(originalEntries, /The delegated result/);
      assert.doesNotMatch(originalEntries, /A later queued result/);

      let enteredBranch = false;
      faux.setResponses([
        async () => {
          enteredBranch = true;
          await blockedBranch;
          return fauxAssistantMessage("The first branch result");
        },
      ]);
      // A direct retry of an acknowledged input must not replace its origin or follow the newer tip.
      cold.saveRequest({
        requestId: "branch-first",
        requestOrigin: "delegation",
        state: "queued",
        nodeId: original.nodeId,
        text: "branch-first",
      });
      await submit("branch-first", active.nodeId);
      await until(() => enteredBranch);
      const liveBranch = runtime.requestStatus("branch-first")!;
      assert.ok(liveBranch.leafId && runtime.entryById(liveBranch.leafId));
      const branchRun = runtime.snapshot().graph!.runs.find((run) => run.requestId === "branch-first")!;
      assert.equal(liveBranch.status, "running");
      assert.equal(liveBranch.requestOrigin, "delegation");
      assert.equal(branchRun.requestOrigin, "delegation");
      assert.notEqual(branchRun.branchId, "main");
      assert.equal(
        runtime.snapshot().projection.nodes.find((n) => n.id === liveBranch.nodeId)?.parentId,
        original.nodeId,
      );
      assert.ok(liveBranch.nodeId?.startsWith(`turn:${branchRun.branchId}:`));
      assert.equal(liveBranch.nodeId, branchRun.requestNodeId);
      assert.equal(liveBranch.leafId, branchRun.requestLeafId);
      releaseBranch();
      await until(() => !runtime.busy);
      const branch = runtime.requestStatus("branch-first");
      assert.equal(branch?.status, "settled");
      assert.ok(branch.nodeId && branch.leafId);
      faux.setResponses([fauxAssistantMessage("The next branch result")]);
      await submit("branch-next", branch.nodeId);
      await until(() => !runtime.busy);
      assert.equal(runtime.requestStatus("branch-next")?.branchId, branch.branchId);
      assert.equal(runtime.requestStatus("branch-next")?.requestOrigin, "direct");
      assert.notEqual(runtime.requestStatus("branch-next")?.runId, branch.runId);
      assert.ok(
        !runtime.snapshot().graph?.runs.some((run) => run.requestId === "branch-first"),
        "only the latest run is shown for the branch",
      );

      await runtime.close();
      const names = readdirSync(cold.dir).sort();
      assert.ok(!names.includes("owner.json"));
      assert.deepEqual(cold.requestStatus("original-request"), original);
      assert.deepEqual(cold.requestStatus("branch-first"), branch);
      assert.equal(cold.requestStatus("never-admitted"), undefined);
      assert.deepEqual(readdirSync(cold.dir).sort(), names, "cold lookups never acquire ownership or write");

      await runtime.open(path);
      assert.ok(!runtime.snapshot().graph?.runs.some((run) => run.requestId === "original-request"));
      assert.deepEqual(runtime.requestStatus("original-request"), original);
      assert.deepEqual(runtime.requestStatus("branch-first"), branch);
      assert.equal(
        runtime.snapshot().graph!.runs.find((run) => run.requestId === "branch-next")?.requestOrigin,
        "direct",
      );

      // An interrupted preflight left its marker but never appended a user.
      // A later untracked prompt cannot become its result.
      assert.ok(runtime.graph && runtime.main.runtime);
      const manager = runtime.main.runtime.session.sessionManager;
      manager.appendCustomEntry(PROMPT_DISPLAY_CUSTOM_TYPE, { requestId: "orphan" });
      runtime.graph.saveRequest({ requestId: "orphan", state: "prepared", branchId: "main", text: "orphaned input" });
      await runtime.control({ action: "setModel", provider: "faux", modelId: "test" });
      faux.setResponses([fauxAssistantMessage("Untracked reply")]);
      await runtime.control({ action: "prompt", text: "untracked input" });
      const orphan = runtime.requestStatus("orphan");
      assert.equal(orphan?.status, "interrupted");
      assert.equal(orphan.nodeId, undefined);
      assert.equal(orphan.leafId, undefined);

      const next = runtime.requestStatus("branch-next")!;
      await runtime.control({ action: "deleteNode", graphId: path, nodeId: next.nodeId! });
      assert.equal(runtime.requestStatus("branch-next")?.status, "cancelled");
      assert.deepEqual(
        runtime.requestStatus("branch-first"),
        branch,
        "deleting a later turn preserves the earlier receipt",
      );
      assert.ok(
        runtime
          .fullEntries()
          .every((entry) => (entry.data as { requestId?: string } | undefined)?.requestId !== "branch-next"),
        "deleting a plain prompt also removes its request marker",
      );
    } finally {
      release();
      releaseLater();
      releaseBranch();
      await runtime.close();
      if (previous === undefined) delete process.env.PIX_HOME;
      else process.env.PIX_HOME = previous;
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("a recycled owner PID does not leave a cold request pending", (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pix-reused-owner-pid-")));
  const graph = new GraphFiles(join(home, "session.jsonl"));
  const spawn = t.mock.method(childProcess, "spawnSync", () => ({ status: 0, stdout: "unrelated-app" }));
  syncBuiltinESMExports();
  try {
    mkdirSync(graph.dir);
    const owner = join(graph.dir, "owner.json");
    const lock = JSON.stringify({ pid: process.pid, host: hostname() });
    writeFileSync(owner, lock);
    graph.saveRequest({ requestId: "saved-input", state: "prepared", text: "Run task" });
    assert.equal(graph.requestStatus("saved-input")?.status, "interrupted");
    assert.equal(spawn.mock.callCount(), 1);
    assert.equal(readFileSync(owner, "utf8"), lock, "cold status reads never change graph ownership");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  }
});
