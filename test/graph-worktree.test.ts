import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { GraphRuntime } from "../src/core/graph/graph-runtime.js";
import { GraphFiles } from "../src/core/graph/graph-files.js";
import { GitService } from "../src/core/git-service.js";
import { validateRouteInput } from "../src/shared/contracts.js";
import { canvasCommand, canvasToolCommand } from "../src/shared/pixie-tools.js";
import type { AgentControl, PromptOverrideInput } from "../src/shared/types.js";
import { GIT_WORKTREE_FAILURE_CUSTOM_TYPE } from "../src/shared/worktree-context.js";

async function fixture(t: test.TestContext, repository = true) {
  const home = mkdtempSync(join(tmpdir(), "pix-graph-worktree-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
  if (repository) {
    git("init", "--initial-branch=main");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(cwd, "tracked.txt"), "committed\n");
    git("add", "tracked.txt");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "initial",
    );
    writeFileSync(join(cwd, "tracked.txt"), "dirty main\n");
  }
  const previous = { home: process.env.PIX_HOME, agent: process.env.PI_CODING_AGENT_DIR };
  process.env.PIX_HOME = home;
  process.env.PI_CODING_AGENT_DIR = join(home, "agent");
  const runtime = new GraphRuntime(
    cwd,
    join(home, "sessions"),
    () => {},
    async () => {},
  );
  runtime.setConversationArchiveEnabled(false);
  const faux = fauxProvider({ models: [{ id: "test" }] });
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
  await runtime.create();
  const idle = async () => {
    for (let i = 0; i < 1000 && runtime.snapshot().graph!.runs.some((run) => run.status === "running"); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(
      runtime.snapshot().graph!.runs.every((run) => run.status === "idle"),
      "runs finish successfully",
    );
  };
  const send = async (
    text: string,
    nodeId: string | null,
    options: {
      worktree?: boolean;
      worktreeBranch?: string;
      forceFork?: boolean;
      promptOverride?: PromptOverrideInput;
    } = {},
  ) => {
    let systemPrompt = "";
    faux.setResponses([
      (context) => {
        const systems = context.messages.filter((message) => message.role === "system");
        assert.equal(systems.length, 1);
        systemPrompt = systems.map(getSystemMessageText).join("\n");
        return fauxAssistantMessage(fauxToolCall("write", { path: "isolated.txt", content: text }), {
          stopReason: "toolUse",
        });
      },
      fauxAssistantMessage("done"),
    ]);
    const input = {
      action: "promptAt",
      requestId: randomUUID(),
      nodeId,
      text,
      provider: "faux",
      modelId: "test",
      ...options,
    } satisfies AgentControl;
    await runtime.control(input);
    await idle();
    const node = runtime.snapshot().projection.nodes.find((node) => node.title === text)!;
    assert.ok(node);
    const run = runtime.snapshot().graph!.runs.find((run) => run.branchId === node.branchId)!;
    const header = JSON.parse(
      readFileSync(
        run.branchId === "main"
          ? runtime.snapshot().session.path
          : new GraphFiles(runtime.snapshot().session.path).path(run.branchId),
        "utf8",
      ).split("\n")[0]!,
    );
    return { node, input, cwd: header.cwd as string, systemPrompt };
  };
  return { runtime, cwd, home, git, send, idle, faux };
}

test(
  "worktree branches isolate real tool writes and retain their cwd through continuations and reopen",
  { timeout: 60000 },
  async (t) => {
    const { runtime, cwd, git, send } = await fixture(t);
    const first = await send("first isolated task", null, { worktree: true });
    const assertWorktreePrompt = (sent: typeof first) => {
      assert.ok(sent.systemPrompt.includes(`<branch>${sent.node.gitBranch}</branch>`));
      assert.ok(sent.systemPrompt.includes(`<cwd>${sent.cwd.replaceAll("\\", "/")}</cwd>`));
      assert.equal(sent.systemPrompt.split("<git_worktree>").length, 2);
    };
    assertWorktreePrompt(first);
    assert.notEqual(first.cwd, cwd);
    assert.equal(readFileSync(join(first.cwd, "isolated.txt"), "utf8"), "first isolated task");
    assert.equal(readFileSync(join(first.cwd, "tracked.txt"), "utf8"), "committed\n");
    assert.equal(readFileSync(join(cwd, "tracked.txt"), "utf8"), "dirty main\n");
    assert.equal(existsSync(join(cwd, "isolated.txt")), false);
    assert.match(first.node.gitBranch!, /^pix\//);
    assert.equal(git("branch", "--show-current"), "main");
    const originalWorktrees = git("worktree", "list");
    await runtime.control(first.input);
    assert.equal(git("worktree", "list"), originalWorktrees);
    const continued = await send("same isolated task", first.node.id);
    assertWorktreePrompt(continued);
    assert.equal(continued.cwd, first.cwd);
    assert.equal(continued.node.branchId, first.node.branchId);
    const second = await send("second isolated task", first.node.id, { worktree: true });
    assertWorktreePrompt(second);
    assert.notEqual(second.cwd, first.cwd);
    assert.equal(readFileSync(join(first.cwd, "isolated.txt"), "utf8"), "same isolated task");
    assert.equal(readFileSync(join(second.cwd, "isolated.txt"), "utf8"), "second isolated task");
    const inherited = await send("inherited isolated directory", continued.node.id, { forceFork: true });
    assertWorktreePrompt(inherited);
    assert.equal(inherited.cwd, first.cwd);
    assert.notEqual(inherited.node.branchId, first.node.branchId, "forking starts another logical agent");
    const repaired = await send("repair on original developer", continued.node.id);
    assert.equal(repaired.node.branchId, first.node.branchId, "verification does not take over development");
    assert.equal(repaired.cwd, first.cwd);
    const rechecked = await send("verify repaired result", repaired.node.id, { forceFork: true });
    assert.notEqual(rechecked.node.branchId, inherited.node.branchId, "reverification uses a new agent");
    assert.notEqual(rechecked.node.branchId, first.node.branchId);
    const sessionPath = runtime.snapshot().session.path;
    await runtime.open(sessionPath);
    const reopened = await send("continued after reopen", second.node.id);
    assertWorktreePrompt(reopened);
    assert.equal(reopened.cwd, second.cwd);
    assert.equal(reopened.node.branchId, second.node.branchId);
    assert.equal(readFileSync(join(second.cwd, "isolated.txt"), "utf8"), "continued after reopen");
    assert.equal(git("status", "--porcelain"), "M tracked.txt");
  },
);

test("non-Git worktree failures start the model with the original request and failure context", async (t) => {
  const { runtime, cwd, send, faux, idle } = await fixture(t, false);
  const requestId = randomUUID();
  const input = {
    action: "promptAt",
    requestId,
    nodeId: null,
    text: "isolated",
    worktree: true,
    provider: "faux",
    modelId: "test",
  } satisfies AgentControl;
  let prompt = "";
  let calls = 0;
  faux.setResponses([
    (context) => {
      calls++;
      prompt = context.messages
        .filter((message) => message.role === "system")
        .map(getSystemMessageText)
        .join("\n");
      return fauxAssistantMessage("Cannot create a worktree until Git is initialized.");
    },
  ]);
  await runtime.control(input);
  await idle();
  await runtime.control(input);
  assert.equal(calls, 1);
  assert.match(prompt, /<git_worktree_creation_failed>/);
  assert.match(prompt, /not a git repository/i);
  assert.ok(prompt.includes(`<source_cwd>${cwd.replaceAll("\\", "/")}</source_cwd>`));
  assert.equal(runtime.snapshot().projection.nodes.find((node) => node.title === input.text)?.title, input.text);
  const ordinary = await send("ordinary task", null);
  assert.ok(!ordinary.systemPrompt.includes("<git_worktree>"));
});

test("worktree model context refreshes renamed branches, escapes XML and matches strict-persona previews", async (t) => {
  const { runtime, cwd, git, send } = await fixture(t);
  const ordinary = await send("ordinary repository task", null);
  assert.ok(!ordinary.systemPrompt.includes("<git_worktree>"));
  const first = await send("named context task", ordinary.node.id, {
    worktree: true,
    worktreeBranch: "feature/context&",
  });
  assert.ok(first.systemPrompt.includes("<branch>feature/context&amp;</branch>"));
  assert.ok(!first.systemPrompt.includes("<branch>feature/context&</branch>"));
  execFileSync("git", ["branch", "-m", "feature/renamed"], { cwd: first.cwd });
  const renamed = await send("renamed context task", first.node.id);
  assert.equal(renamed.node.gitBranch, "feature/renamed");
  assert.ok(renamed.systemPrompt.includes("<branch>feature/renamed</branch>"));
  assert.ok(!renamed.systemPrompt.includes("feature/context&amp;"));
  await runtime.control({
    action: "setPromptCustomization",
    customization: { preamble: "Customized worktree persona.", rules: "Keep changes in this worktree." },
  });
  const customized = await send("customized worktree task", renamed.node.id);
  assert.ok(customized.systemPrompt.startsWith("Customized worktree persona."));
  assert.ok(customized.systemPrompt.includes("<branch>feature/renamed</branch>"));
  const strict = await send("strict worktree task", customized.node.id, {
    promptOverride: { mode: "strict", name: "reviewer", text: "Only review this task." },
  });
  assert.ok(strict.systemPrompt.startsWith("Only review this task."));
  assert.ok(strict.systemPrompt.includes("<branch>feature/renamed</branch>"));
  assert.ok(strict.systemPrompt.includes(`<cwd>${strict.cwd.replaceAll("\\", "/")}</cwd>`));
  assert.equal(strict.systemPrompt.split("<git_worktree>").length, 2);
  const preview = runtime.main.fork(() => {}, strict.cwd);
  try {
    await preview.open(new GraphFiles(runtime.snapshot().session.path).path(strict.node.branchId!));
    assert.equal((await preview.previewSystemPrompt()).text, strict.systemPrompt);
  } finally {
    await preview.close();
  }
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(readFileSync(join(cwd, "tracked.txt"), "utf8"), "dirty main\n");
});

test("worktree input is validated on the remote and Pixie boundaries", () => {
  const input = { action: "promptAt", requestId: "new-worktree", nodeId: null, text: "task", worktree: true };
  assert.equal((validateRouteInput("agent.control", input) as { worktree?: boolean }).worktree, true);
  assert.throws(() => validateRouteInput("agent.control", { ...input, worktree: "true" }), /worktree/);
  assert.equal(
    canvasToolCommand("delegate", { canvasId: "ctx", nodeId: null, text: "task", acceptance: "tests", worktree: true })
      .worktree,
    true,
  );
  assert.throws(
    () =>
      canvasCommand({
        action: "delegate",
        canvasId: "ctx",
        nodeId: null,
        text: "task",
        acceptance: "tests",
        worktree: "true",
      }),
    /worktree/,
  );
  assert.throws(() => canvasCommand({ action: "inspect", worktree: true }), /worktree/);
  const named = { ...input, worktreeBranch: "feature/search" };
  assert.equal(
    (validateRouteInput("agent.control", named) as { worktreeBranch?: string }).worktreeBranch,
    "feature/search",
  );
  assert.equal(
    canvasToolCommand("delegate", {
      canvasId: "ctx",
      nodeId: null,
      text: "task",
      acceptance: "tests",
      worktree: true,
      worktreeBranch: "feature/search",
    }).worktreeBranch,
    "feature/search",
  );
  for (const worktreeBranch of ["", "  ", 42]) {
    assert.throws(() => validateRouteInput("agent.control", { ...input, worktreeBranch }), /worktreeBranch/);
    assert.throws(
      () =>
        canvasCommand({
          action: "delegate",
          canvasId: "ctx",
          nodeId: null,
          text: "task",
          acceptance: "tests",
          worktree: true,
          worktreeBranch,
        }),
      /worktreeBranch/,
    );
  }
  assert.throws(() => validateRouteInput("agent.control", { ...named, worktree: false }), /requires worktree=true/);
  assert.throws(
    () =>
      canvasCommand({
        action: "delegate",
        canvasId: "ctx",
        nodeId: null,
        text: "task",
        acceptance: "tests",
        worktreeBranch: "feature/search",
      }),
    /requires worktree=true/,
  );
});

test(
  "named worktrees hand duplicate or invalid names to the model without changing existing files",
  { timeout: 30000 },
  async (t) => {
    const { runtime, cwd, git, send, faux, idle } = await fixture(t);
    const first = await send("named isolated task", null, { worktree: true, worktreeBranch: "feature/search" });
    assert.equal(first.node.gitBranch, "feature/search");
    assert.equal(
      execFileSync("git", ["branch", "--show-current"], { cwd: first.cwd, encoding: "utf8" }).trim(),
      "feature/search",
    );
    assert.ok(!first.cwd.includes("feature/search"));
    const worktrees = git("worktree", "list");
    for (const name of ["feature/search", "bad name", "-unsafe", "@{-1}", "HEAD"]) {
      const input = {
        action: "promptAt",
        requestId: randomUUID(),
        nodeId: first.node.id,
        text: `handle failed branch ${name}`,
        worktree: true,
        worktreeBranch: name,
        provider: "faux",
        modelId: "test",
      } satisfies AgentControl;
      let prompt = "";
      faux.setResponses([
        (context) => {
          prompt = context.messages
            .filter((message) => message.role === "system")
            .map(getSystemMessageText)
            .join("\n");
          return fauxAssistantMessage("Inspecting the failed branch request.");
        },
      ]);
      await runtime.control(input);
      await idle();
      await runtime.control(input);
      assert.match(prompt, /<git_worktree_creation_failed>/);
      assert.match(prompt, name === "feature/search" ? /already exists/ : /branch name|check-ref-format/);
      assert.ok(prompt.includes(`<requested_branch>${name}</requested_branch>`));
      assert.equal(git("worktree", "list"), worktrees);
    }
    assert.equal(readFileSync(join(first.cwd, "isolated.txt"), "utf8"), "named isolated task");
    assert.equal(readFileSync(join(cwd, "tracked.txt"), "utf8"), "dirty main\n");
    assert.equal(git("branch", "--show-current"), "main");
    const continued = await send("continue named task", first.node.id);
    assert.equal(continued.cwd, first.cwd);
    assert.equal(continued.node.gitBranch, "feature/search");
  },
);

test("worktree creation rejects invalid identities and unborn repositories", async (t) => {
  const { cwd, git } = await fixture(t, false);
  const service = new GitService(cwd);
  await assert.rejects(service.createWorktree("../escape"), /Invalid worktree ID/);
  git("init", "--initial-branch=main");
  await assert.rejects(service.createWorktree(randomUUID()), /HEAD|valid object/);
  assert.equal(git("branch", "--show-current"), "main");
});

test(
  "parallel graph tasks write to separate worktrees while both branches are running",
  { timeout: 30000 },
  async (t) => {
    const { runtime, cwd, send, faux, idle } = await fixture(t);
    const root = await send("root", null);
    const started = new Set<string>();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const control = (text: string) =>
      runtime.control({
        action: "promptAt",
        requestId: randomUUID(),
        nodeId: root.node.id,
        text,
        provider: "faux",
        modelId: "test",
        worktree: true,
      });
    const respond: FauxResponseFactory = async (context) => {
      const userIndex = context.messages.map((message) => message.role).lastIndexOf("user");
      const user = context.messages[userIndex];
      assert.ok(user?.role === "user");
      const text =
        typeof user.content === "string"
          ? user.content
          : user.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n");
      assert.ok(text === "parallel first" || text === "parallel second");
      if (context.messages.slice(userIndex + 1).some((message) => message.role === "toolResult"))
        return fauxAssistantMessage("done");
      started.add(text);
      await gate;
      return fauxAssistantMessage(fauxToolCall("write", { path: "isolated.txt", content: text }), {
        stopReason: "toolUse",
      });
    };
    faux.setResponses([respond, respond, respond, respond]);
    try {
      await control("parallel first");
      await control("parallel second");
      for (let i = 0; i < 500 && started.size < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual([...started].sort(), ["parallel first", "parallel second"]);
      assert.ok(runtime.snapshot().graph!.runs.filter((run) => run.status === "running").length >= 2);
    } finally {
      release();
    }
    await idle();
    const files = new GraphFiles(runtime.snapshot().session.path);
    const dirs = runtime
      .snapshot()
      .projection.nodes.filter((node) => node.title.startsWith("parallel "))
      .map((node) => {
        const header = JSON.parse(readFileSync(files.path(node.branchId!), "utf8").split("\n")[0]!);
        assert.equal(readFileSync(join(header.cwd, "isolated.txt"), "utf8"), node.title);
        return header.cwd;
      });
    assert.equal(new Set(dirs).size, 2);
    assert.equal(readFileSync(join(cwd, "isolated.txt"), "utf8"), "root");
  },
);

test("worktree creation from a linked checkout preserves the project's repository subdirectory", async (t) => {
  const { cwd, git } = await fixture(t);
  mkdirSync(join(cwd, "nested"));
  writeFileSync(join(cwd, "nested", "file.txt"), "nested project");
  git("add", "nested/file.txt");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "nested",
  );
  const first = await new GitService(join(cwd, "nested")).createWorktree(randomUUID());
  const second = await new GitService(first).createWorktree(randomUUID());
  assert.notEqual(first, second);
  assert.ok(first.endsWith("nested"));
  assert.ok(second.endsWith("nested"));
  assert.equal(readFileSync(join(second, "file.txt"), "utf8"), "nested project");
  assert.equal(git("branch", "--show-current"), "main");
});

test("worktrees do not inherit source-only instructions or dependencies", async (t) => {
  const { cwd, send } = await fixture(t);
  writeFileSync(join(cwd, "AGENTS.md"), "SOURCE_CHECKOUT_ONLY_INSTRUCTION\n");
  mkdirSync(join(cwd, "node_modules", "worktree-fixture"), { recursive: true });
  writeFileSync(join(cwd, "node_modules", "worktree-fixture", "index.js"), "module.exports = 'source-only';\n");
  const task = await send("independent context", null, { worktree: true });
  const rel = relative(cwd, task.cwd);
  assert.ok(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
  assert.equal(task.systemPrompt.includes("SOURCE_CHECKOUT_ONLY_INSTRUCTION"), false);
  const resolvePackage = execFileSync(
    process.execPath,
    [
      "-e",
      "try { require.resolve('worktree-fixture'); process.exit(1); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }",
    ],
    { cwd: task.cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
  );
  assert.equal(resolvePackage.length, 0);
});

test("worktree creation rejects a nested profile and an uncommitted project subdirectory before creating a branch", async (t) => {
  const { cwd, git } = await fixture(t);
  const profile = process.env.PIX_HOME;
  process.env.PIX_HOME = cwd;
  try {
    await assert.rejects(
      new GitService(cwd).createWorktree(randomUUID(), "feature/nested-profile"),
      /outside the source checkout/,
    );
  } finally {
    process.env.PIX_HOME = profile;
  }
  const child = join(cwd, "new-project");
  mkdirSync(child);
  await assert.rejects(
    new GitService(child).createWorktree(randomUUID(), "feature/missing-subdir"),
    /not present in HEAD/,
  );
  assert.equal(git("branch", "--list", "feature/nested-profile", "feature/missing-subdir"), "");
  assert.equal((git("worktree", "list", "--porcelain").match(/^worktree /gm) ?? []).length, 1);
});

test(
  "Windows short paths retain canonical identity and cannot bypass worktree profile isolation",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { cwd, git } = await fixture(t);
    const shortCwd = execFileSync("cmd.exe", ["/d", "/c", "for %I in (.) do @echo %~fsI"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const longCwd = resolve(git("rev-parse", "--show-toplevel"));
    if (shortCwd.toLowerCase() === longCwd.toLowerCase()) {
      t.skip("8.3 short names are unavailable on this volume");
      return;
    }
    const id = randomUUID();
    assert.deepEqual(await new GitService(shortCwd).planWorktree(id), await new GitService(longCwd).planWorktree(id));
    const profile = process.env.PIX_HOME;
    process.env.PIX_HOME = shortCwd;
    try {
      await assert.rejects(new GitService(longCwd).planWorktree(randomUUID()), /outside the source checkout/);
    } finally {
      process.env.PIX_HOME = profile;
    }
  },
);

test("worktree creation resumes registered detached and unborn checkouts and remains idempotent", async (t) => {
  const { cwd, git } = await fixture(t);
  const service = new GitService(cwd);
  for (const stage of ["planned", "detached", "unborn", "attached"] as const) {
    const plan = await service.planWorktree(randomUUID(), `feature/${stage}`);
    if (stage !== "planned") git("worktree", "add", "--detach", plan.path, plan.revision);
    if (stage === "unborn" || stage === "attached")
      git("-C", plan.path, "symbolic-ref", "HEAD", `refs/heads/${plan.branch}`);
    if (stage === "attached") git("update-ref", `refs/heads/${plan.branch}`, plan.revision, "");
    const path = await service.ensureWorktree(plan);
    assert.equal(await service.ensureWorktree(plan), path);
    assert.equal(git("-C", path, "branch", "--show-current"), plan.branch);
    assert.equal(git("-C", path, "rev-parse", "HEAD"), plan.revision);
  }
});

test("saved worktree plans reject unrelated branches and tampered destinations", async (t) => {
  const { cwd, git, home } = await fixture(t);
  const service = new GitService(cwd);
  const plan = await service.planWorktree(randomUUID(), "feature/claimed-elsewhere");
  git("branch", plan.branch);
  await assert.rejects(service.ensureWorktree(plan), /already exists/);
  assert.equal(git("-C", plan.path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
  await assert.rejects(service.ensureWorktree({ ...plan, path: cwd }), /Invalid saved/);
  await assert.rejects(service.ensureWorktree({ ...plan, commonDir: home }), /another repository/);
  await assert.rejects(service.ensureWorktree({ ...plan, prefix: "../escape" }), /Invalid saved/);
  assert.equal(git("branch", "--show-current"), "main");
});

test("queued worktree creation recovers after persistence failure without changing its source revision", async (t) => {
  const { runtime, cwd, git, faux, idle } = await fixture(t);
  const input = {
    action: "promptAt",
    requestId: randomUUID(),
    nodeId: null,
    text: "recovered worktree task",
    provider: "faux",
    modelId: "test",
    worktree: true,
    worktreeBranch: "feature/recovery",
  } satisfies AgentControl;
  const session = runtime.snapshot().session.path;
  const files = new GraphFiles(session);
  const create = GraphFiles.prototype.create;
  GraphFiles.prototype.create = () => {
    throw new Error("injected branch persistence failure");
  };
  try {
    await assert.rejects(runtime.control(input), /injected branch persistence/);
  } finally {
    GraphFiles.prototype.create = create;
  }
  const saved = JSON.parse(readFileSync(files.requestFile(input.requestId), "utf8"));
  assert.equal(saved.state, "queued");
  assert.equal(git("-C", saved.worktreePlan.path, "branch", "--show-current"), input.worktreeBranch);
  const worktreeCount = (git("worktree", "list", "--porcelain").match(/^worktree /gm) ?? []).length;
  git("switch", "-c", "other-source");
  writeFileSync(join(cwd, "tracked.txt"), "later source revision\n");
  git("add", "tracked.txt");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "new source",
  );
  await runtime.close();
  await runtime.open(session);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: "isolated.txt", content: "recovered" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("done"),
  ]);
  await runtime.control(input);
  await idle();
  assert.equal((git("worktree", "list", "--porcelain").match(/^worktree /gm) ?? []).length, worktreeCount);
  assert.equal(readFileSync(join(saved.worktreePlan.path, "tracked.txt"), "utf8"), "committed\n");
  assert.equal(readFileSync(join(saved.worktreePlan.path, "isolated.txt"), "utf8"), "recovered");
  assert.equal(JSON.parse(readFileSync(files.requestFile(input.requestId), "utf8")).state, "settled");
  assert.equal(runtime.snapshot().projection.nodes.filter((node) => node.title === input.text).length, 1);
});

test("queued worktree creation resumes after the branch record was persisted", async (t) => {
  const { runtime, faux, idle, git } = await fixture(t);
  const input = {
    action: "promptAt",
    requestId: randomUUID(),
    nodeId: null,
    text: "partial record recovery",
    provider: "faux",
    modelId: "test",
    worktree: true,
    worktreeBranch: "feature/partial-record",
  } satisfies AgentControl;
  const session = runtime.snapshot().session.path;
  const create = GraphFiles.prototype.create;
  GraphFiles.prototype.create = function (record, data) {
    create.call(this, record, data);
    throw new Error("injected after branch persistence");
  };
  try {
    await assert.rejects(runtime.control(input), /injected after branch/);
  } finally {
    GraphFiles.prototype.create = create;
  }
  const worktrees = git("worktree", "list");
  await runtime.close();
  await runtime.open(session);
  faux.setResponses([fauxAssistantMessage("recovered once")]);
  await runtime.control(input);
  await idle();
  assert.equal(git("worktree", "list"), worktrees);
  assert.equal(runtime.snapshot().projection.nodes.filter((node) => node.title === input.text).length, 1);
  assert.equal(JSON.parse(readFileSync(new GraphFiles(session).requestFile(input.requestId), "utf8")).state, "settled");
});

test("entry paths retain the original checkout of inherited historical messages", async (t) => {
  const { runtime, cwd, send } = await fixture(t);
  const main = await send("main path", null);
  const first = await send("worktree path", main.node.id, { worktree: true });
  const second = await send("another worktree path", first.node.id, { worktree: true });
  assert.equal(runtime.resolveEntryPath(main.node.userEntryId, "tracked.txt"), join(cwd, "tracked.txt"));
  assert.equal(runtime.resolveEntryPath(first.node.userEntryId, "tracked.txt"), join(first.cwd, "tracked.txt"));
  assert.equal(runtime.resolveEntryPath(second.node.userEntryId, "tracked.txt"), join(second.cwd, "tracked.txt"));
  const session = runtime.snapshot().session.path;
  await runtime.close();
  await runtime.open(session);
  // Source entries hydrate when their historical turn is requested.
  runtime.branchWindow(second.node.leafEntryId, 100);
  assert.equal(runtime.resolveEntryPath(first.node.userEntryId, "tracked.txt"), join(first.cwd, "tracked.txt"));
  assert.throws(() => runtime.resolveEntryPath("missing", "tracked.txt"), /source session entry/);
});

test("worktree initialization does not launch from an interrupted native checkout", async (t) => {
  const { cwd, git } = await fixture(t);
  const service = new GitService(cwd);
  const plan = await service.planWorktree(randomUUID(), "feature/incomplete-checkout");
  git("worktree", "add", "--no-checkout", "--detach", plan.path, plan.revision);
  git("worktree", "lock", "--reason", "initializing", plan.path);
  writeFileSync(join(plan.path, "user-note.txt"), "preserve these files\n");
  await assert.rejects(service.ensureWorktree(plan), /Repair the incomplete Git checkout before retrying/);
  assert.equal(git("branch", "--list", plan.branch), "");
  assert.equal(git("-C", plan.path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
  assert.equal(existsSync(join(plan.path, "tracked.txt")), false);
  assert.equal(readFileSync(join(plan.path, "user-note.txt"), "utf8"), "preserve these files\n");
});

test("profile isolation preserves significant whitespace in Git paths", async (t) => {
  const { home, git } = await fixture(t);
  const spaced = join(home, process.platform === "win32" ? " project" : "project ");
  git("init", "--initial-branch=main", spaced);
  writeFileSync(join(spaced, "file.txt"), "fixture\n");
  git("-C", spaced, "add", ".");
  git(
    "-C",
    spaced,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "fixture",
  );
  const profile = process.env.PIX_HOME;
  process.env.PIX_HOME = spaced;
  try {
    await assert.rejects(new GitService(spaced).planWorktree(randomUUID()), /outside the source checkout/);
  } finally {
    process.env.PIX_HOME = profile;
  }
  assert.equal(git("-C", spaced, "branch", "--show-current"), "main");
  assert.equal((git("-C", spaced, "worktree", "list", "--porcelain").match(/^worktree /gm) ?? []).length, 1);
});

test("failed checkout context persists across reopen and is omitted in a later successful worktree", async (t) => {
  const { runtime, cwd, faux, idle, send } = await fixture(t);
  const input = {
    action: "promptAt",
    requestId: randomUUID(),
    nodeId: null,
    text: "inspect worktree failure",
    worktree: true,
    worktreeBranch: "feature/failed-checkout",
    provider: "faux",
    modelId: "test",
  } satisfies AgentControl;
  const ensure = GitService.prototype.ensureWorktree;
  let attempts = 0;
  GitService.prototype.ensureWorktree = async () => {
    attempts++;
    throw new Error("checkout could not finish");
  };
  let prompt = "";
  faux.setResponses([
    (context) => {
      prompt = context.messages
        .filter((message) => message.role === "system")
        .map(getSystemMessageText)
        .join("\n");
      return fauxAssistantMessage("I will inspect the checkout failure.");
    },
  ]);
  try {
    await runtime.control(input);
    await idle();
  } finally {
    GitService.prototype.ensureWorktree = ensure;
  }
  assert.equal(attempts, 1);
  assert.match(prompt, /<git_worktree_creation_failed>/);
  assert.match(prompt, /<requested_branch>feature\/failed-checkout<\/requested_branch>/);
  const node = runtime.snapshot().projection.nodes.find((node) => node.title === input.text)!;
  const session = runtime.snapshot().session.path;
  const branch = new GraphFiles(session).path(node.branchId!);
  const lines = readFileSync(branch, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(lines[0].cwd, cwd);
  const failure = lines.find((entry) => entry.customType === GIT_WORKTREE_FAILURE_CUSTOM_TYPE)?.data;
  assert.equal(failure.sourceCwd, cwd);
  assert.equal(failure.error, "checkout could not finish");
  assert.ok(prompt.includes(`<target_path>${failure.targetPath.replaceAll("\\", "/")}</target_path>`));
  assert.ok(prompt.includes(`<source_revision>${failure.revision}</source_revision>`));
  await runtime.close();
  await runtime.open(session);
  faux.setResponses([
    (context) => {
      prompt = context.messages
        .filter((message) => message.role === "system")
        .map(getSystemMessageText)
        .join("\n");
      return fauxAssistantMessage("The prior creation failure remains recorded.");
    },
  ]);
  await runtime.control({
    action: "promptAt",
    requestId: randomUUID(),
    nodeId: node.id,
    text: "continue inspecting",
    provider: "faux",
    modelId: "test",
    promptOverride: { mode: "strict", name: "recover", text: "Inspect the saved setup failure." },
  });
  await idle();
  assert.ok(prompt.startsWith("Inspect the saved setup failure."));
  assert.match(prompt, /<git_worktree_creation_failed>/);
  const preview = runtime.main.fork(() => {}, cwd);
  try {
    await preview.open(branch);
    assert.equal((await preview.previewSystemPrompt()).text, prompt);
  } finally {
    await preview.close();
  }
  const successful = await send("new isolated directory", node.id, { worktree: true });
  assert.match(successful.systemPrompt, /<git_worktree>/);
  assert.ok(!successful.systemPrompt.includes("<git_worktree_creation_failed>"));
});

test("the model can repair failed setup with real Git and absolute writes without a program retry", async (t) => {
  const { runtime, cwd, git, faux, idle } = await fixture(t);
  const ensure = GitService.prototype.ensureWorktree;
  let attempts = 0;
  GitService.prototype.ensureWorktree = async function (plan) {
    attempts++;
    git("worktree", "add", "--no-checkout", "--detach", plan.path, plan.revision);
    git("worktree", "lock", "--reason", "initializing", plan.path);
    writeFileSync(join(plan.path, "keep.txt"), "preserve incomplete checkout");
    return ensure.call(this, plan);
  };
  let source = "",
    intended = "",
    revision = "",
    target = "",
    prompt = "";
  const field = (xml: string, name: string) => {
    const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
    assert.ok(match, `Missing ${name}`);
    return match[1]!;
  };
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  // Resolve the absolute destination only after reading the actual model prompt.
  faux.setResponses([
    (context) => {
      prompt = context.messages
        .filter((message) => message.role === "system")
        .map(getSystemMessageText)
        .join("\n");
      source = field(prompt, "source_cwd");
      intended = field(prompt, "target_path");
      revision = field(prompt, "source_revision");
      target = `${intended}-model-repaired`;
      return fauxAssistantMessage(
        fauxToolCall("bash", {
          command: `git -C ${quote(source)} worktree add -b feature/model-recovery ${quote(target)} ${quote(revision)}`,
        }),
        { stopReason: "toolUse" },
      );
    },
    () =>
      fauxAssistantMessage(
        fauxToolCall("write", { path: join(target, "recovered.txt"), content: "model recovery completed" }),
        { stopReason: "toolUse" },
      ),
    fauxAssistantMessage("Recovered setup and completed work."),
  ]);
  try {
    await runtime.control({
      action: "promptAt",
      requestId: randomUUID(),
      nodeId: null,
      text: "create isolated work and recover setup if needed",
      worktree: true,
      worktreeBranch: "feature/model-recovery",
      provider: "faux",
      modelId: "test",
    });
    await idle();
  } finally {
    GitService.prototype.ensureWorktree = ensure;
  }
  assert.equal(attempts, 1);
  assert.equal(source, cwd.replaceAll("\\", "/"));
  assert.match(prompt, /<git_worktree_creation_failed>/);
  assert.equal(readFileSync(join(target, "recovered.txt"), "utf8"), "model recovery completed");
  assert.equal(readFileSync(join(intended, "keep.txt"), "utf8"), "preserve incomplete checkout");
  assert.equal(existsSync(join(cwd, "recovered.txt")), false);
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(git("-C", target, "branch", "--show-current"), "feature/model-recovery");
  assert.equal(readFileSync(join(cwd, "tracked.txt"), "utf8"), "dirty main\n");
});

test("missing historical worktree sources hand off from the existing main directory", async (t) => {
  const { runtime, cwd, git, faux, idle, send } = await fixture(t);
  let missingNodeId = "";
  for (const replacement of ["missing", "file"]) {
    const first = await send(`temporary ${replacement} source`, null, { worktree: true });
    git("worktree", "remove", "--force", first.cwd);
    if (replacement === "file") writeFileSync(first.cwd, "not a directory");
    if (replacement === "missing") missingNodeId = first.node.id;
    let prompt = "",
      modelCalls = 0;
    faux.setResponses([
      (context) => {
        modelCalls++;
        prompt = context.messages
          .filter((message) => message.role === "system")
          .map(getSystemMessageText)
          .join("\n");
        return fauxAssistantMessage("I will inspect the missing source before setting up the worktree.");
      },
    ]);
    const text = `new worktree from ${replacement} historical source`;
    await runtime.control({
      action: "promptAt",
      requestId: randomUUID(),
      nodeId: first.node.id,
      text,
      worktree: true,
      worktreeBranch: `feature/${replacement}-source-recovery`,
      provider: "faux",
      modelId: "test",
    });
    await idle();
    assert.equal(modelCalls, 1);
    assert.match(prompt, /<git_worktree_creation_failed>/);
    assert.ok(prompt.includes(`<source_cwd>${cwd.replaceAll("\\", "/")}</source_cwd>`));
    assert.ok(prompt.includes(`<attempted_source_cwd>${first.cwd.replaceAll("\\", "/")}</attempted_source_cwd>`));
    const node = runtime.snapshot().projection.nodes.find((node) => node.title === text)!;
    const branch = new GraphFiles(runtime.snapshot().session.path).path(node.branchId!);
    const entries = readFileSync(branch, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(entries[0].cwd, cwd);
    const failure = entries.find(
      (entry) => entry.customType === GIT_WORKTREE_FAILURE_CUSTOM_TYPE && entry.data.attemptedSourceCwd === first.cwd,
    )?.data;
    assert.equal(failure.sourceCwd, cwd);
    assert.equal(failure.attemptedSourceCwd, first.cwd);
    assert.equal(readFileSync(join(cwd, "tracked.txt"), "utf8"), "dirty main\n");
  }
  await assert.rejects(
    runtime.control({
      action: "promptAt",
      requestId: randomUUID(),
      nodeId: missingNodeId,
      text: "ordinary continuation",
      provider: "faux",
      modelId: "test",
    }),
    /working directory does not exist/,
  );
});
