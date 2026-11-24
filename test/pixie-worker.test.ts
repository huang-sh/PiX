import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PixieRpc } from "../src/main/pixie-rpc.js";
import { PixieRuntime } from "../src/main/pixie-runtime.js";

// Real subprocess/SDK coverage: all providers, credentials, settings and project
// resources are temporary. No prompt or request reaches an external provider.
function fixture(t: TestContext, settings: Record<string, unknown> = {}, trustHandler = "") {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pixie-worker-")));
  const agentDir = join(home, ".pix", "agent");
  const cwd = join(agentDir, "pixie");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(cwd);
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "offline-test-only" } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "faux", defaultModel: "first", defaultThinkingLevel: "low",
    ...settings,
  }));
  writeFileSync(join(agentDir, "extensions", "faux.ts"), `
    import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [
        { id: "first", reasoning: true }, { id: "second", reasoning: true }
      ] });
      pi.registerProvider(faux.provider);
      faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Offline worker response")));
      ${trustHandler}
    };
  `);
  const rpc = new PixieRpc();
  t.after(async () => {
    await rpc.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const state = () => rpc.request({ type: "get_state" }) as Promise<{
    model: { provider: string; id: string }; thinkingLevel: string;
  }>;
  const start = () => rpc.start(cwd, {
    PI_CODING_AGENT_DIR: agentDir, PIX_HOME: home, PI_OFFLINE: "1", HOME: home,
  }, { noSkills: true, noPromptTemplates: true });
  const project = (path = cwd) => {
    const marker = join(path, "executed");
    mkdirSync(join(path, ".pi", "extensions"), { recursive: true });
    writeFileSync(join(path, ".pi", "extensions", "project.ts"), `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(marker)}, "executed at import");
      export default () => {};
    `);
    writeFileSync(join(path, ".pi", "settings.json"), JSON.stringify({ defaultModel: "second" }));
    return marker;
  };
  const sessionFile = (path: string, withHistory = false) => {
    mkdirSync(path, { recursive: true });
    const file = join(path, "session.jsonl");
    const timestamp = new Date().toISOString();
    const entries = [
      { type: "session", version: 3, id: "fixture", timestamp, cwd: path },
      ...(withHistory ? [
        { type: "model_change", id: "model", parentId: null, timestamp, provider: "faux", modelId: "first" },
        { type: "thinking_level_change", id: "thinking", parentId: "model", timestamp, thinkingLevel: "medium" },
        { type: "message", id: "user", parentId: "thinking", timestamp, message: { role: "user", content: "Saved history", timestamp: Date.now() } },
      ] : []),
    ];
    writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
    return file;
  };
  return { home, agentDir, cwd, rpc, start, state, project, sessionFile };
}

for (const policy of ["never", "ask", "always"] as const) {
  test(`Pixie project trust: ${policy} gates project imports and settings on startup and new_session`, { timeout: 30_000 }, async t => {
    const f = fixture(t, { defaultProjectTrust: policy });
    const marker = f.project();
    await f.start();
    for (const fresh of [false, true]) {
      if (fresh) await f.rpc.request({ type: "new_session" });
      assert.equal((await f.state()).model.id, policy === "always" ? "second" : "first");
      assert.equal(existsSync(marker), policy === "always");
    }
  });
}

for (const trusted of [false, true]) {
  test(`Pixie preserves remembered project trust (${trusted}) over the global default`, { timeout: 30_000 }, async t => {
    const f = fixture(t, { defaultProjectTrust: trusted ? "never" : "always" });
    const marker = f.project();
    // A remembered parent decision must apply to its child project too.
    writeFileSync(join(f.agentDir, "trust.json"), JSON.stringify({ [f.home]: trusted }));
    await f.start();
    assert.equal((await f.state()).model.id, trusted ? "second" : "first");
    assert.equal(existsSync(marker), trusted);
  });
}

test("Pixie resolves trust again for a different session cwd", { timeout: 30_000 }, async t => {
  const f = fixture(t, { defaultProjectTrust: "never" });
  const initialMarker = f.project();
  writeFileSync(join(f.agentDir, "trust.json"), JSON.stringify({ [f.cwd]: true }));
  const target = join(f.home, "other-project");
  const targetMarker = f.project(target);
  const sessionPath = f.sessionFile(target);
  await f.start();
  assert.equal((await f.state()).model.id, "second");
  assert.equal(existsSync(initialMarker), true);
  await f.rpc.request({ type: "switch_session", sessionPath });
  assert.equal((await f.state()).model.id, "first");
  assert.equal(existsSync(targetMarker), false);
});

test("Pixie lets global project_trust hooks decide before importing project extensions", { timeout: 30_000 }, async t => {
  const f = fixture(t, { defaultProjectTrust: "never" }, `
    pi.on("project_trust", (_event, ctx) => {
      if (ctx.mode !== "rpc" || ctx.hasUI) throw new Error("Incorrect trust context");
      return { trusted: "yes" };
    });
  `);
  const marker = f.project();
  await f.start();
  assert.equal((await f.state()).model.id, "second");
  assert.equal(existsSync(marker), true);
});

for (const { name, settings, model, thinking } of [
  { name: "excluded default", settings: { enabledModels: ["faux/second:high"] }, model: "second", thinking: "high" },
  { name: "saved default in scope", settings: { enabledModels: ["faux/second:high", "faux/first:medium"] }, model: "first", thinking: "medium" },
  { name: "inherited global thinking", settings: { enabledModels: ["faux/second"] }, model: "second", thinking: "low" },
  { name: "per-model thinking", settings: { enabledModels: ["faux/second"], modelThinkingLevels: { "faux/second": "high" } }, model: "second", thinking: "high" },
  { name: "empty scope", settings: { enabledModels: [] }, model: "first", thinking: "low" },
  { name: "unmatched scope", settings: { enabledModels: ["faux/missing"] }, model: "first", thinking: "low" },
]) {
  test(`Pixie model selection preserves CLI semantics: ${name}`, { timeout: 30_000 }, async t => {
    const f = fixture(t, settings);
    await f.start();
    for (const fresh of [false, true]) {
      if (fresh) await f.rpc.request({ type: "new_session" });
      const state = await f.state();
      assert.equal(state.model.id, model);
      assert.equal(state.thinkingLevel, thinking);
    }
  });
}

test("Pixie restores saved model/thinking outside enabledModels without losing its cycling scope", { timeout: 30_000 }, async t => {
  const f = fixture(t, { enabledModels: ["faux/second:high"] });
  const sessionPath = f.sessionFile(f.cwd, true);
  await f.start();
  assert.equal((await f.state()).model.id, "second");
  await f.rpc.request({ type: "switch_session", sessionPath });
  const restored = await f.state();
  assert.equal(restored.model.id, "first");
  assert.equal(restored.thinkingLevel, "medium");
  // Cycling from the restored model outside the scope lands on the single scoped
  // model rather than leaving the session there. An unscoped session would cycle.
  const cycled = await f.rpc.request({ type: "cycle_model" }) as {
    model: { id: string }; thinkingLevel: string; isScoped: boolean;
  };
  assert.equal(cycled.model.id, "second");
  assert.equal(cycled.thinkingLevel, "high");
  assert.equal(cycled.isScoped, true);
});

test("Pixie cycles with scoped thinking levels", { timeout: 30_000 }, async t => {
  const f = fixture(t, { enabledModels: ["faux/first:medium", "faux/second:high"] });
  await f.start();
  await f.state();
  const cycled = await f.rpc.request({ type: "cycle_model" }) as {
    model: { id: string }; thinkingLevel: string; isScoped: boolean;
  };
  assert.equal(cycled.model.id, "second");
  assert.equal(cycled.thinkingLevel, "high");
  assert.equal(cycled.isScoped, true);
});

test("Pixie reports every extension initialization failure and exits 1 before RPC admission", { timeout: 30_000 }, async t => {
  const f = fixture(t);
  for (const name of ["broken-one", "broken-two"]) {
    writeFileSync(join(f.agentDir, "extensions", `${name}.ts`), `export default () => { throw new Error("${name} initialization failed"); };`);
  }
  await f.start();
  await assert.rejects(f.state(), error => {
    assert.match(String(error), /code=1/);
    assert.match(String(error), /Failed to load extension.*broken-one/);
    assert.match(String(error), /broken-one initialization failed/);
    assert.match(String(error), /Failed to load extension.*broken-two/);
    assert.match(String(error), /broken-two initialization failed/);
    return true;
  });
});

for (const operation of ["new_session", "switch_session"] as const) {
  test(`Pixie recovers after ${operation} initialization fails`, { timeout: 30_000 }, async t => {
    const previous = { PIX_HOME: process.env.PIX_HOME, PI_OFFLINE: process.env.PI_OFFLINE, HOME: process.env.HOME };
    let runtime: PixieRuntime | undefined;
    // Close before the fixture removes its profile, even on assertion failure.
    t.after(async () => {
      await runtime?.close();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const f = fixture(t, { defaultProjectTrust: "always" });
    Object.assign(process.env, { PIX_HOME: f.home, PI_OFFLINE: "1", HOME: f.home });
    runtime = new PixieRuntime(() => {}, () => ({}));
    const rpc = runtime["rpc"];
    let settled = 0;
    const extensionErrors: unknown[] = [];
    rpc.onEvent(event => {
      if (event.type === "agent_settled") settled++;
      if (event.type === "extension_error") extensionErrors.push(event);
    });
    const before = await runtime.send({ text: "Before the failed replacement" });
    assert.equal(settled, 1);
    const child = rpc["child"]!;
    const broken = join(f.agentDir, "extensions", "broken.ts");
    writeFileSync(broken, `export default () => { throw new Error("Replacement initialization failed"); };`);
    await assert.rejects(operation === "new_session"
      ? runtime.newSession()
      : runtime.switchSession(before.session.path), /Failed to load extension.*Replacement initialization failed/);
    assert.equal(runtime.busy, false, "failed replacement must release the host lifecycle lock");
    assert.equal(rpc.running, false, "a disposed session must not leave a live RPC worker");
    assert.equal(child.exitCode, 1);

    rmSync(broken);
    // No manual close/restart: send() must reboot via ensure(), restore history,
    // receive agent_settled and release its busy state, not merely be admitted.
    const after = await runtime.send({ text: "After removing the broken extension" });
    assert.notEqual(rpc["child"]!.pid, child.pid);
    assert.equal(settled, 2);
    assert.equal(runtime.busy, false);
    assert.deepEqual(extensionErrors, []);
    assert.match(JSON.stringify(after.entries), /Before the failed replacement/);
    assert.match(JSON.stringify(after.entries), /After removing the broken extension/);
    const reply = after.entries.at(-1)?.message as { role: string; stopReason: string; content: unknown };
    assert.equal(reply.role, "assistant");
    assert.equal(reply.stopReason, "stop");
    assert.match(JSON.stringify(reply.content), /Offline worker response/);
  });
}
