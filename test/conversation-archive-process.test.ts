import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { archiveProjectDirectory } from "../src/main/conversation-archive.js";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { requestConversationArchive, setConversationArchiveProxyResolver } from "../src/main/conversation-archive-client.js";
import { archiveHttpFixture } from "./archive-http-fixture.js";

async function fixture(t: test.TestContext, count = 1,
  reply: (input: string, signal: AbortSignal) => string | Promise<string> = () => "## Goal\nIndependent process summary.") {
  const root = mkdtempSync(join(tmpdir(), "pix-independent-summary-")), agentDir = join(root, "agent");
  const server = await archiveHttpFixture(reply);
  server.install(agentDir);
  const source = (id: string) => {
    const path = join(root, `${id}.jsonl`), timestamp = "2026-11-14T00:00:00Z";
    const entries: any[] = [{ type: "model_change", id: "model", parentId: null, timestamp, provider: "faux", modelId: "test" }];
    for (let i = 0; i < count; i++) entries.push(
      { type: "message", id: `u${i}`, parentId: i ? "a0" : "model", timestamp, message: { role: "user", content: `Task ${i}` } },
      { type: "message", id: `a${i}`, parentId: `u${i}`, timestamp, message: { role: "assistant", provider: "faux", model: "test", content: [{ type: "text", text: "Synthetic evidence." }], timestamp: 0 } },
    );
    writeFileSync(path, [{ type: "session", version: 3, id, cwd: root, timestamp }, ...entries].map(e => JSON.stringify(e)).join("\n") + "\n");
    return { sessionPath: path, projectPath: root, agentDir };
  };
  t.after(async () => { await server.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, source, server };
}

test("standalone command reads sources and invokes its own SDK without any PiX runtime", { timeout: 30000 }, async t => {
  const f = await fixture(t), request = f.source("standalone");
  const before = readFileSync(request.sessionPath, "utf8");
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/main/conversation-archive-process.js", import.meta.url)), "--once", JSON.stringify(request)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: request.agentDir }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  const code = await new Promise(resolve => child.on("exit", resolve));
  assert.equal(code, 0, stderr);
  const result = JSON.parse(stdout);
  assert.equal(result.execution.processId, child.pid);
  assert.notEqual(result.execution.processId, process.pid);
  assert.equal(result.generated, 1);
  assert.equal(f.server.inputs.length, 1);
  assert.match(readFileSync(result.path, "utf8"), /Independent process summary/);
  assert.equal(readFileSync(request.sessionPath, "utf8"), before);
});

test("killing an active model request rejects work and restart removes abandoned staging files", { timeout: 30000 }, async t => {
  let hold = false;
  const f = await fixture(t, 1, async (_input, signal) => {
    if (hold) await new Promise<void>(resolve => {
      if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return "## Goal\nRecovered after a process crash.";
  });
  const request = f.source("crash"), signal = new AbortController().signal;
  const first = await requestConversationArchive(request, signal);
  const before = readFileSync(first.path, "utf8");
  writeFileSync(request.sessionPath, readFileSync(request.sessionPath, "utf8").replace("Task 0", "Changed task 0"));
  hold = true;
  const failed = assert.rejects(requestConversationArchive(request, signal), /exited|disconnected|channel/i);
  while (f.server.inputs.length < 2) await new Promise(resolve => setTimeout(resolve, 5));
  process.kill(first.execution.processId, "SIGKILL");
  await failed;
  assert.equal(readFileSync(first.path, "utf8"), before);
  hold = false;
  const retry = await requestConversationArchive(request, signal);
  assert.equal(retry.generated, 1);
  assert.notEqual(retry.execution.processId, first.execution.processId);
  assert.deepEqual(readdirSync(dirname(dirname(retry.path))).filter(name => name.startsWith(".pending-") || name.startsWith(".previous-")), []);
});

test("concurrent session publication retains project navigation and a worker crash can be retried", { timeout: 30000 }, async t => {
  const f = await fixture(t), one = f.source("one"), two = f.source("two");
  const [a, b] = await Promise.all([one, two].map(request => requestConversationArchive(request, new AbortController().signal)));
  assert.ok(a && b);
  const index = readFileSync(join(dirname(dirname(a.path)), "index.md"), "utf8");
  assert.match(index, /\[one\]\(\.\/one\/index\.md\)/); assert.match(index, /\[two\]\(\.\/two\/index\.md\)/);
  assert.equal(a.execution.processId, b.execution.processId);
  process.kill(a.execution.processId, "SIGKILL");
  await new Promise(resolve => setTimeout(resolve, 100));
  const retry = await requestConversationArchive(one, new AbortController().signal);
  assert.notEqual(retry.execution.processId, a.execution.processId);
  assert.equal(retry.generated, 0); assert.equal(retry.reused, 1);
});

test("cancelling cached writes preserves the last published tree without stopping the host loop", { timeout: 30000 }, async t => {
  const f = await fixture(t, 200), request = f.source("wide");
  const initial = await requestConversationArchive(request, new AbortController().signal);
  const metaPath = join(dirname(initial.path), "meta.json"), before = readFileSync(metaPath, "utf8");
  let ticks = 0;
  const timer = setInterval(() => ticks++, 2);
  const abort = new AbortController();
  const work = requestConversationArchive(request, abort.signal);
  setTimeout(() => abort.abort(), 30);
  await assert.rejects(work, /cancelled/);
  clearInterval(timer);
  assert.ok(ticks >= 2, "host timers keep running during service work");
  assert.equal(readFileSync(metaPath, "utf8"), before);
  assert.ok(existsSync(initial.path));
});

test("a fresh request immediately after cancellation waits for the old session job to release its files", { timeout: 60000 }, async t => {
  const f = await fixture(t, 500), request = f.source("reopen");
  await requestConversationArchive(request, new AbortController().signal);
  const abort = new AbortController();
  const cancelled = assert.rejects(requestConversationArchive(request, abort.signal), /cancelled/);
  await new Promise(resolve => setTimeout(resolve, 30));
  abort.abort();
  const fresh = requestConversationArchive(request, new AbortController().signal);
  const [, result] = await Promise.all([cancelled, fresh]);
  assert.equal(result.generated, 0);
  assert.equal(result.reused, 500);
});

test("a standalone process cannot overwrite a session while another summary process owns its staging files", { timeout: 30000 }, async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, 1, async input => {
    if (input.includes("Task 0")) await held;
    return "## Goal\nSummary from the owning process.";
  });
  const request = f.source("two-processes");
  const first = requestConversationArchive(request, new AbortController().signal);
  void first.catch(() => {});
  try {
    while (!f.server.inputs.length) await new Promise(resolve => setTimeout(resolve, 5));
    writeFileSync(request.sessionPath, readFileSync(request.sessionPath, "utf8").replace("Task 0", "New task"));
    const child = spawn(process.execPath, [fileURLToPath(new URL("../src/main/conversation-archive-process.js", import.meta.url)), "--once", JSON.stringify(request)],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: request.agentDir }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", finished = false;
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    const exited = new Promise(resolve => child.on("exit", code => { finished = true; resolve(code); }));
    await new Promise(resolve => setTimeout(resolve, 4000));
    assert.equal(finished, false, "the second process must wait for the existing owner");
    assert.equal(f.server.inputs.length, 1, "the waiting writer must not spend summary tokens");
    release(); await first;
    assert.equal(await exited, 0, stderr);
    assert.equal(JSON.parse(stdout).generated, 1);
  } finally { release(); await first.catch(() => {}); }
  const retry = await requestConversationArchive(request, new AbortController().signal);
  assert.equal(retry.generated, 0, "the latest source was already summarized by the second process");
});

test("separate processes serialize project-index publication without serializing their model requests", { timeout: 30000 }, async t => {
  const f = await fixture(t), one = f.source("index-one"), two = f.source("index-two");
  const projectKey = archiveProjectDirectory(f.root);
  const index = join(f.root, ".pix", "summaries", projectKey, "index.md");
  const service = new URL("../src/main/conversation-archive-service.js", import.meta.url).href;
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === process.argv[2]) {
        process.send({ type: 'publishing' });
        await new Promise(resolve => process.once('message', resolve));
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { generateConversationArchive } = await import(${JSON.stringify(service)});
    await generateConversationArchive(JSON.parse(process.argv[1]), new AbortController().signal);
    process.disconnect();
  `;
  const first = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(one), index],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: one.agentDir } });
  t.after(() => { first.kill(); });
  const firstExit = new Promise(resolve => first.on("exit", resolve));
  await new Promise(resolve => first.once("message", resolve));
  const second = spawn(process.execPath, [fileURLToPath(new URL("../src/main/conversation-archive-process.js", import.meta.url)), "--once", JSON.stringify(two)],
    { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: two.agentDir } });
  t.after(() => { second.kill(); });
  let finished = false;
  const secondExit = new Promise(resolve => second.on("exit", code => { finished = true; resolve(code); }));
  while (f.server.inputs.length < 2) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(finished, false, "the second process waits only for publication, not its model call");
  first.send({ type: "resume" });
  assert.equal(await firstExit, 0); assert.equal(await secondExit, 0);
  const text = readFileSync(index, "utf8");
  assert.match(text, /\[index-one\]\(\.\/index-one\/index\.md\)/); assert.match(text, /\[index-two\]\(\.\/index-two\/index\.md\)/);
});

test("host IPC disconnect aborts model work, releases files and exits the summary process", { timeout: 30000 }, async t => {
  const f = await fixture(t, 1, async (_input, signal) => {
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return "Must not be published";
  });
  const request = f.source("disconnect"), source = readFileSync(request.sessionPath, "utf8");
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/main/conversation-archive-process.js", import.meta.url))],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: request.agentDir } });
  t.after(() => { child.kill(); });
  const exited = new Promise(resolve => child.on("exit", resolve));
  child.send({ type: "run", id: "disconnect-test", request });
  while (!f.server.inputs.length) await new Promise(resolve => setTimeout(resolve, 5));
  child.disconnect();
  assert.equal(await exited, 0);
  assert.equal(readFileSync(request.sessionPath, "utf8"), source);
  const files = readdirSync(join(f.root, ".pix", "summaries"), { recursive: true }).map(String);
  assert.ok(!files.some(path => path.endsWith("index.md") || path.includes(".pending-") || path.endsWith(".lock")));
});

test("summary worker follows desktop system proxy decisions without routing model bodies through the host", { timeout: 30000 }, async t => {
  const f = await fixture(t), request = f.source("system-proxy");
  const modelsPath = join(request.agentDir, "models.json");
  const models = JSON.parse(readFileSync(modelsPath, "utf8"));
  const origin = new URL(models.providers.faux.baseUrl);
  models.providers.faux.baseUrl = "http://memory-model.invalid/v1";
  writeFileSync(modelsPath, JSON.stringify(models));
  const sockets = new Set<Socket>();
  let tunnels = 0;
  const proxy = createServer();
  proxy.on("connect", (incoming, client, head) => {
    assert.equal(incoming.url, "memory-model.invalid:80"); tunnels++;
    const upstream = connect(Number(origin.port), origin.hostname, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head); client.pipe(upstream).pipe(client);
    });
    sockets.add(upstream);
    upstream.on("error", () => client.destroy()); client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
  });
  proxy.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const port = (proxy.address() as { port: number }).port, lookups: string[] = [];
  setConversationArchiveProxyResolver(async url => { lookups.push(url); return `PROXY 127.0.0.1:${port}`; });
  t.after(async () => {
    setConversationArchiveProxyResolver(async () => "DIRECT");
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  });
  const result = await requestConversationArchive(request, new AbortController().signal);
  assert.equal(result.generated, 1); assert.notEqual(result.execution.processId, process.pid);
  assert.ok(tunnels > 0); assert.equal(f.server.inputs.length, 1);
  assert.ok(lookups.length > 0 && lookups.every(url => url.startsWith("http://memory-model.invalid/")));
});
