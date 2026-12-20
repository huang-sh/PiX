import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  readdirSync,
  renameSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { parse as parseYaml } from "yaml";
import { GraphFiles } from "../src/core/graph/graph-files.js";
import { readStrict } from "../src/core/session/session-codec.js";
import { archiveProjectDirectories } from "../src/core/archive/conversation-archive.js";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import {
  requestConversationArchive,
  setConversationArchiveProxyResolver,
} from "../src/core/archive/conversation-archive-client.js";
import { archiveHttpFixture } from "./archive-http-fixture.js";
import { summaryUsagePath } from "../src/core/usage/summary-usage.js";

const summaryUsage = (root: string) =>
  readFileSync(summaryUsagePath(root), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

const frontMatterOf = (path: string) => parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(readFileSync(path, "utf8"))![1]!);

async function fixture(
  t: test.TestContext,
  count = 1,
  reply: (input: string, signal: AbortSignal) => string | Promise<string> = () =>
    "## Goal\nIndependent process summary.",
) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pix-independent-summary-"))),
    agentDir = join(root, "agent");
  const server = await archiveHttpFixture(reply);
  server.install(agentDir);
  const source = (id: string) => {
    const path = join(root, `${id}.jsonl`),
      timestamp = "2026-11-14T00:00:00Z";
    const entries: any[] = [
      { type: "model_change", id: "model", parentId: null, timestamp, provider: "faux", modelId: "test" },
    ];
    for (let i = 0; i < count; i++)
      entries.push(
        {
          type: "message",
          id: `u${i}`,
          parentId: i ? "a0" : "model",
          timestamp,
          message: { role: "user", content: `Task ${i}` },
        },
        {
          type: "message",
          id: `a${i}`,
          parentId: `u${i}`,
          timestamp,
          message: {
            role: "assistant",
            provider: "faux",
            model: "test",
            content: [{ type: "text", text: "Synthetic evidence." }],
            timestamp: 0,
          },
        },
      );
    writeFileSync(
      path,
      [{ type: "session", version: 3, id, cwd: root, timestamp }, ...entries].map((e) => JSON.stringify(e)).join("\n") +
        "\n",
    );
    return { sessionPath: path, projectPath: root, agentDir };
  };
  t.after(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, source, server };
}

test(
  "standalone command reads sources and invokes its own SDK without any PiX runtime",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      request = f.source("standalone");
    const before = readFileSync(request.sessionPath, "utf8");
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../src/core/archive/conversation-archive-process.js", import.meta.url)),
        "--once",
        JSON.stringify(request),
      ],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: request.agentDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise((resolve) => child.on("exit", resolve));
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout);
    assert.equal(result.execution.processId, child.pid);
    assert.notEqual(result.execution.processId, process.pid);
    assert.equal(result.generated, 1);
    assert.equal(f.server.inputs.length, 2);
    assert.match(readFileSync(result.path, "utf8"), /Independent process summary/);
    assert.equal(readFileSync(request.sessionPath, "utf8"), before);
    const records = summaryUsage(f.root);
    assert.equal(records.length, 2);
    assert.deepEqual(
      records.map((record) => record.kind),
      ["node_summary", "session_summary"],
    );
    assert.ok(records[0].nodeId);
    assert.equal(records[1].nodeId, undefined);
    assert.ok(records.every((record) => record.sessionId === "standalone" && record.usage.totalTokens === 30));
    assert.equal(result.execution.summaryTokens, 60);
  },
);

test("index and summary retain physical branch IDs across extension state and repeated sibling IDs", async (t) => {
  const f = await fixture(t);
  const request = f.source("incident #1");
  const graph = new GraphFiles(request.sessionPath);
  const main = readStrict(graph.main);
  graph.acquire();
  try {
    for (const id of ["left", "right"]) {
      const header = { ...main.header, id };
      const record = {
        id,
        parentId: "main",
        forkEntryId: "a0",
        requestId: id,
        request: { text: id },
        inherited: Object.fromEntries(main.entries.map((entry) => [entry.id, entry.id])),
        header,
        baseline: main.entries,
        runId: id,
        status: "idle" as const,
      };
      graph.create(record, {
        header,
        entries: [
          ...main.entries,
          {
            type: "message",
            id: "check",
            parentId: "a0",
            timestamp: "2026-11-14",
            message: { role: "user", content: id },
          },
          {
            type: "custom",
            customType: id === "left" ? "codemode-store" : "other.extension",
            id: "state",
            parentId: "check",
            data: { key: "private-extension-state" },
            timestamp: "2026-11-14",
          },
          {
            type: "custom_message",
            customType: "context",
            id: "context",
            parentId: "state",
            content: "Visible branch context",
            details: { key: "private-extension-details" },
            display: true,
            timestamp: "2026-11-14",
          },
          {
            type: "message",
            id: "report",
            parentId: "context",
            timestamp: "2026-11-14",
            message: { role: "assistant", content: [{ type: "text", text: `Verdict for ${id}` }] },
          },
        ],
      });
    }
  } finally {
    graph.release();
  }
  const before = readFileSync(graph.path("left"), "utf8");
  const index = await requestConversationArchive({ ...request, mode: "index" }, new AbortController().signal);
  assert.equal(index.sourceNodeCount, 3);
  assert.equal(index.execution.summaryTokens, 0);
  assert.equal(f.server.requests.length, 0);
  const indexed = readFileSync(join(dirname(index.path), "meta.json"), "utf8");
  for (const id of ["left", "right"]) assert.ok(indexed.includes(`turn:${id}:check`));
  assert.doesNotMatch(indexed, /private-extension/);
  const result = await requestConversationArchive(request, new AbortController().signal);
  assert.equal(result.path, index.path);
  assert.equal(readFileSync(graph.path("left"), "utf8"), before);
  assert.doesNotMatch(JSON.stringify(f.server.requests), /private-extension/);
  assert.doesNotMatch(readFileSync(join(dirname(result.path), "meta.json"), "utf8"), /private-extension/);
  const frontMatter = (path: string) => frontMatterOf(path).source_jsonl;
  assert.deepEqual(frontMatter(join(dirname(dirname(result.path)), "index.md")), [graph.main]);
  assert.deepEqual(frontMatter(result.path), {
    main: graph.main,
    "branch:left": graph.path("left"),
    "branch:right": graph.path("right"),
  });
  assert.equal(frontMatterOf(result.path).session_id, main.header.id);
  const transmitted = f.server.requests.map((req) =>
    (req.messages as { content: string | { text: string }[] }[])
      .map((m) => (typeof m.content === "string" ? m.content : m.content.map((part) => part.text).join("")))
      .join("\n"),
  );
  assert.ok(
    transmitted.some((text) => text.includes('[entry_id="a0" source="main"]\n[Assistant]: Synthetic evidence.')),
  );
  for (const id of ["left", "right"]) {
    const alias = `branch:${id}`;
    const text = transmitted.find((text) => text.includes(`[Assistant]: Verdict for ${id}`))!;
    assert.ok(text.includes("Visible branch context"));
    assert.ok(text.includes(`[entry_id="report" source="${alias}"]\n[Assistant]: Verdict for ${id}`));
    const nodes = join(dirname(result.path), "nodes");
    const page = join(
      nodes,
      readdirSync(nodes).find((name) => name.startsWith(id + "--"))!,
    );
    const files = frontMatter(page);
    assert.deepEqual(files, { main: graph.main, [alias]: graph.path(id) });
    const raw = readStrict(files[alias]!).entries.find((entry) => entry.id === "report");
    assert.deepEqual(raw?.message, { role: "assistant", content: [{ type: "text", text: `Verdict for ${id}` }] });
    const metadata = frontMatterOf(page);
    const pathPage = join(dirname(result.path), "paths", basename(page));
    assert.deepEqual(frontMatterOf(pathPage), metadata);
    assert.equal(metadata.node_id, `turn:${id}:check`);
    const row = readFileSync(pathPage, "utf8")
      .split("\n")
      .find((line) => line.includes(`[${id}](`));
    assert.ok(row?.includes(`turn:${id}:check`), row);
    assert.equal(metadata.session_id, main.header.id);
    assert.deepEqual(Object.keys(metadata).sort(), ["node_id", "session_id", "source_jsonl"]);
  }
});

test("usage survives overview rejection and cached refresh adds no requests", { timeout: 30000 }, async (t) => {
  let rejectOverview = false;
  const f = await fixture(t, 1, (input) =>
    rejectOverview && input.includes("complete summaryTree") ? "" : "## Goal\nRecorded evidence.",
  );
  const request = f.source("usage"),
    signal = new AbortController().signal;
  const first = await requestConversationArchive(request, signal);
  const before = readFileSync(first.path, "utf8");
  const ledger = readFileSync(summaryUsagePath(f.root), "utf8");
  await requestConversationArchive(request, signal);
  assert.equal(readFileSync(summaryUsagePath(f.root), "utf8"), ledger);
  writeFileSync(request.sessionPath, readFileSync(request.sessionPath, "utf8").replace("Task 0", "Changed task"));
  rejectOverview = true;
  await assert.rejects(requestConversationArchive(request, signal), /empty/i);
  assert.equal(readFileSync(first.path, "utf8"), before);
  const records = summaryUsage(f.root);
  assert.equal(records.length, 4);
  assert.equal(
    records.reduce((total, record) => total + record.usage.totalTokens, 0),
    120,
  );
});

test("legacy summaries migrate to memory without regenerating cached summaries", { timeout: 30000 }, async (t) => {
  const f = await fixture(t),
    request = f.source("migration");
  const signal = new AbortController().signal;
  const first = await requestConversationArchive(request, signal);
  const root = join(f.root, ".pix", "memory"),
    legacy = join(f.root, ".pix", "summaries");
  const metaPath = join(dirname(first.path), "meta.json");
  const previous = JSON.parse(readFileSync(metaPath, "utf8"));
  const calls = f.server.inputs.length;
  renameSync(root, legacy);
  const migrated = await requestConversationArchive(request, signal);
  assert.equal(migrated.path, first.path);
  assert.ok(existsSync(root));
  assert.equal(existsSync(legacy), false);
  assert.equal(migrated.generated, 0);
  assert.equal(f.server.inputs.length, calls);
  assert.deepEqual(JSON.parse(readFileSync(metaPath, "utf8")).overview, previous.overview);
  // A pre-existing legacy directory must never overwrite the memory directory.
  mkdirSync(legacy);
  writeFileSync(join(legacy, "keep.txt"), "legacy data");
  await requestConversationArchive(request, signal);
  assert.equal(readFileSync(join(legacy, "keep.txt"), "utf8"), "legacy data");
  assert.equal(f.server.inputs.length, calls);
});

test(
  "killing an active model request rejects work and restart removes abandoned staging files",
  { timeout: 30000 },
  async (t) => {
    let hold = false;
    const f = await fixture(t, 1, async (_input, signal) => {
      if (hold)
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      return "## Goal\nRecovered after a process crash.";
    });
    const request = f.source("crash"),
      signal = new AbortController().signal;
    const first = await requestConversationArchive(request, signal);
    const before = readFileSync(first.path, "utf8");
    writeFileSync(request.sessionPath, readFileSync(request.sessionPath, "utf8").replace("Task 0", "Changed task 0"));
    hold = true;
    const failed = assert.rejects(requestConversationArchive(request, signal), /exited|disconnected|channel/i);
    while (f.server.inputs.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    process.kill(first.execution.processId, "SIGKILL");
    await failed;
    assert.equal(readFileSync(first.path, "utf8"), before);
    hold = false;
    const retry = await requestConversationArchive(request, signal);
    assert.equal(retry.generated, 1);
    assert.notEqual(retry.execution.processId, first.execution.processId);
    assert.deepEqual(
      readdirSync(dirname(dirname(retry.path))).filter(
        (name) => name.startsWith(".pending-") || name.startsWith(".previous-"),
      ),
      [],
    );
  },
);

test(
  "concurrent session publication retains project navigation and a worker crash can be retried",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      one = f.source("one"),
      two = f.source("two");
    const [a, b] = await Promise.all(
      [one, two].map((request) => requestConversationArchive(request, new AbortController().signal)),
    );
    assert.ok(a && b);
    const index = readFileSync(join(dirname(dirname(a.path)), "index.md"), "utf8");
    for (const result of [a, b])
      assert.ok(index.includes(`](./${encodeURIComponent(basename(dirname(result.path)))}/index.md)`));
    assert.equal(a.execution.processId, b.execution.processId);
    process.kill(a.execution.processId, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const retry = await requestConversationArchive(one, new AbortController().signal);
    assert.notEqual(retry.execution.processId, a.execution.processId);
    assert.equal(retry.generated, 0);
    assert.equal(retry.reused, 1);
  },
);

test(
  "cancelling cached writes preserves the last published tree without stopping the host loop",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 200),
      request = f.source("wide");
    const initial = await requestConversationArchive(request, new AbortController().signal);
    const metaPath = join(dirname(initial.path), "meta.json"),
      before = readFileSync(metaPath, "utf8");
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
  },
);

test(
  "a fresh request immediately after cancellation waits for the old session job to release its files",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t, 500),
      request = f.source("reopen");
    await requestConversationArchive(request, new AbortController().signal);
    const abort = new AbortController();
    const cancelled = assert.rejects(requestConversationArchive(request, abort.signal), /cancelled/);
    await new Promise((resolve) => setTimeout(resolve, 30));
    abort.abort();
    const fresh = requestConversationArchive(request, new AbortController().signal);
    const [, result] = await Promise.all([cancelled, fresh]);
    assert.equal(result.generated, 0);
    assert.equal(result.reused, 500);
  },
);

test(
  "a standalone process cannot overwrite a session while another summary process owns its staging files",
  { timeout: 30000 },
  async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture(t, 1, async (input) => {
      if (input.includes("Task 0")) await held;
      return "## Goal\nSummary from the owning process.";
    });
    const request = f.source("two-processes");
    const first = requestConversationArchive(request, new AbortController().signal);
    void first.catch(() => {});
    try {
      while (!f.server.inputs.length) await new Promise((resolve) => setTimeout(resolve, 5));
      writeFileSync(request.sessionPath, readFileSync(request.sessionPath, "utf8").replace("Task 0", "New task"));
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL("../src/core/archive/conversation-archive-process.js", import.meta.url)),
          "--once",
          JSON.stringify(request),
        ],
        {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: request.agentDir },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "",
        stderr = "",
        finished = false;
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const exited = new Promise((resolve) =>
        child.on("exit", (code) => {
          finished = true;
          resolve(code);
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 4000));
      assert.equal(finished, false, "the second process must wait for the existing owner");
      assert.equal(f.server.inputs.length, 1, "the waiting writer must not spend summary tokens");
      release();
      await first;
      assert.equal(await exited, 0, stderr);
      assert.equal(JSON.parse(stdout).generated, 1);
    } finally {
      release();
      await first.catch(() => {});
    }
    const retry = await requestConversationArchive(request, new AbortController().signal);
    assert.equal(retry.generated, 0, "the latest source was already summarized by the second process");
  },
);

test(
  "separate processes serialize project-index publication without serializing their model requests",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      one = f.source("index-one"),
      two = f.source("index-two");
    const root = f.root;
    two.projectPath = join(f.root, "project-alias");
    symlinkSync(root, two.projectPath, process.platform === "win32" ? "junction" : "dir");
    // A long workspace path can select the compact project directory on Windows.
    const indexes = archiveProjectDirectories(root).map((dir) => join(root, ".pix", "memory", dir, "index.md"));
    const service = new URL("../src/core/archive/conversation-archive-service.js", import.meta.url).href;
    const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (process.argv.slice(2).includes(to)) {
        process.send(to);
        await new Promise(resolve => process.once('message', resolve));
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { generateConversationArchive } = await import(${JSON.stringify(service)});
    await generateConversationArchive(JSON.parse(process.argv[1]), new AbortController().signal);
    process.disconnect();
  `;
    const first = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(one), ...indexes], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: one.agentDir },
    });
    t.after(() => {
      first.kill();
    });
    const firstExit = new Promise((resolve) => first.on("exit", resolve));
    const index = await new Promise<string>((resolve, reject) => {
      first.once("message", (path) => resolve(String(path)));
      first.once("exit", (code) =>
        reject(new Error(`Archive worker exited before publishing the project index (${code})`)),
      );
    });
    assert.ok(indexes.includes(index));
    const second = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../src/core/archive/conversation-archive-process.js", import.meta.url)),
        "--once",
        JSON.stringify(two),
      ],
      {
        stdio: ["ignore", "ignore", "inherit"],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: two.agentDir },
      },
    );
    t.after(() => {
      second.kill();
    });
    let finished = false;
    const secondExit = new Promise((resolve) =>
      second.on("exit", (code) => {
        finished = true;
        resolve(code);
      }),
    );
    while (f.server.inputs.length < 4) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(finished, false, "the second process waits only for publication, not its model call");
    first.send({ type: "resume" });
    assert.equal(await firstExit, 0);
    assert.equal(await secondExit, 0);
    const text = readFileSync(index, "utf8");
    const sessions = [...text.matchAll(/^\- \[Task 0\]\(\.\/([^/]+)\/index.md\)/gm)].map(
      (match) =>
        JSON.parse(readFileSync(join(dirname(index), decodeURIComponent(match[1]!), "meta.json"), "utf8")).sessionId,
    );
    assert.deepEqual(sessions.sort(), ["index-one", "index-two"]);
  },
);

test(
  "host IPC disconnect aborts model work, releases files and exits the summary process",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 1, async (_input, signal) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return "Must not be published";
    });
    const request = f.source("disconnect"),
      source = readFileSync(request.sessionPath, "utf8");
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../src/core/archive/conversation-archive-process.js", import.meta.url))],
      {
        stdio: ["ignore", "ignore", "inherit", "ipc"],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: request.agentDir },
      },
    );
    t.after(() => {
      child.kill();
    });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    child.send({ type: "run", id: "disconnect-test", request });
    while (!f.server.inputs.length) await new Promise((resolve) => setTimeout(resolve, 5));
    child.disconnect();
    assert.equal(await exited, 0);
    assert.equal(readFileSync(request.sessionPath, "utf8"), source);
    const files = readdirSync(join(f.root, ".pix", "memory"), { recursive: true }).map(String);
    assert.ok(!files.some((path) => path.endsWith("index.md") || path.includes(".pending-") || path.endsWith(".lock")));
    const records = summaryUsage(f.root);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, "aborted");
    assert.equal(records[0].usageStatus, "unavailable");
  },
);

test("worker disconnect waits for returned usage blocked on another ledger writer", { timeout: 30000 }, async (t) => {
  const f = await fixture(t),
    request = f.source("blocked-usage");
  const path = summaryUsagePath(f.root);
  mkdirSync(dirname(path), { recursive: true });
  const lockfile = createRequire(import.meta.url)("proper-lockfile");
  const release = await lockfile.lock(path, { realpath: false, stale: 10000, update: 2000 });
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../src/core/archive/conversation-archive-process.js", import.meta.url))],
    {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PI_CODING_AGENT_DIR: request.agentDir },
    },
  );
  t.after(() => {
    child.kill();
  });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  try {
    child.send({ type: "run", id: "blocked-usage", request });
    while (!f.server.inputs.length) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 300));
    child.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(child.exitCode, null, "the worker must retain its pending ledger append after the provider timeout");
  } finally {
    await release();
  }
  assert.equal(await exited, 0);
  const records = summaryUsage(f.root);
  assert.equal(records.length, 1);
  assert.equal(records[0].usage.totalTokens, 30);
});

test(
  "summary worker follows desktop system proxy decisions without routing model bodies through the host",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      request = f.source("system-proxy");
    const modelsPath = join(request.agentDir, "models.json");
    const models = JSON.parse(readFileSync(modelsPath, "utf8"));
    const origin = new URL(models.providers.faux.baseUrl);
    models.providers.faux.baseUrl = "http://memory-model.invalid/v1";
    writeFileSync(modelsPath, JSON.stringify(models));
    const sockets = new Set<Socket>();
    let tunnels = 0;
    const proxy = createServer();
    proxy.on("connect", (incoming, client, head) => {
      assert.equal(incoming.url, "memory-model.invalid:80");
      tunnels++;
      const upstream = connect(Number(origin.port), origin.hostname, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      sockets.add(upstream);
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
      client.on("close", () => upstream.destroy());
    });
    proxy.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const port = (proxy.address() as { port: number }).port,
      lookups: string[] = [];
    setConversationArchiveProxyResolver(async (url) => {
      lookups.push(url);
      return `PROXY 127.0.0.1:${port}`;
    });
    t.after(async () => {
      setConversationArchiveProxyResolver(async () => "DIRECT");
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    });
    const result = await requestConversationArchive(request, new AbortController().signal);
    assert.equal(result.generated, 1);
    assert.notEqual(result.execution.processId, process.pid);
    assert.ok(tunnels > 0);
    assert.equal(f.server.inputs.length, 2);
    assert.ok(lookups.length > 0 && lookups.every((url) => url.startsWith("http://memory-model.invalid/")));
  },
);

test(
  "summary model preference preserves existing summaries and uses the selected model for changed content",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      request = f.source("model-preference");
    const modelsPath = join(request.agentDir, "models.json");
    const models = JSON.parse(readFileSync(modelsPath, "utf8"));
    models.providers.faux.models.push({ ...models.providers.faux.models[0], id: "summary/model" });
    writeFileSync(modelsPath, JSON.stringify(models));
    const original = readFileSync(request.sessionPath, "utf8");
    const signal = new AbortController().signal;
    const first = await requestConversationArchive(request, signal);
    assert.match(JSON.parse(readFileSync(join(dirname(first.path), "meta.json"), "utf8")).model, /^faux\/test:/);
    const setModel = (model: string) =>
      writeFileSync(join(request.agentDir, "settings.json"), JSON.stringify({ conversationArchive: { model } }));
    setModel("faux/summary/model");
    const changed = await requestConversationArchive(request, signal);
    assert.equal(changed.generated, 0);
    assert.equal(changed.reused, 1);
    assert.equal(f.server.inputs.length, 2);
    assert.match(JSON.parse(readFileSync(join(dirname(changed.path), "meta.json"), "utf8")).model, /^faux\/test:/);
    const updated = original.replace("Task 0", "Updated task");
    writeFileSync(request.sessionPath, updated);
    const refreshed = await requestConversationArchive(request, signal);
    assert.equal(refreshed.generated, 1);
    assert.match(
      JSON.parse(readFileSync(join(dirname(refreshed.path), "meta.json"), "utf8")).model,
      /^faux\/summary\/model:/,
    );
    assert.equal((await requestConversationArchive(request, signal)).reused, 1);
    setModel("faux/missing");
    assert.equal((await requestConversationArchive(request, signal)).reused, 1, "cache reuse needs no available model");
    writeFileSync(request.sessionPath, updated.replace("Updated task", "Changed again"));
    await assert.rejects(requestConversationArchive(request, signal), /cannot resolve model faux\/missing/);
    writeFileSync(request.sessionPath, updated);
    assert.equal(f.server.inputs.length, 4, "missing explicit model must not silently fall back");
    setModel("session");
    const restored = await requestConversationArchive(request, signal);
    assert.equal(restored.generated, 0);
    assert.equal(restored.reused, 1);
    assert.equal(f.server.inputs.length, 4);
    assert.match(
      JSON.parse(readFileSync(join(dirname(restored.path), "meta.json"), "utf8")).model,
      /^faux\/summary\/model:/,
    );
    assert.equal(readFileSync(request.sessionPath, "utf8"), updated);
    writeFileSync(request.sessionPath, updated.replace("Updated task", "Another task"));
    assert.equal((await requestConversationArchive(request, signal)).generated, 1);
    assert.deepEqual(
      f.server.requests.map((body) => body.model),
      ["test", "test", "summary/model", "summary/model", "test", "test"],
    );
  },
);

test(
  "independent summary model uses its own thinking preference and malformed disk settings fail clearly",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      request = f.source("thinking-preference");
    const path = join(request.agentDir, "models.json");
    const models = JSON.parse(readFileSync(path, "utf8"));
    models.providers.faux.models.push({ ...models.providers.faux.models[0], id: "reasoner", reasoning: true });
    writeFileSync(path, JSON.stringify(models));
    const settingsPath = join(request.agentDir, "settings.json");
    for (const model of [false, 42, {}, ""]) {
      writeFileSync(settingsPath, JSON.stringify({ conversationArchive: { model } }));
      await assert.rejects(
        requestConversationArchive(request, new AbortController().signal),
        /conversationArchive.model/,
      );
    }
    writeFileSync(
      settingsPath,
      JSON.stringify({
        conversationArchive: { model: "faux/reasoner" },
        defaultThinkingLevel: "high",
        modelThinkingLevels: { "faux/reasoner": "low" },
      }),
    );
    const result = await requestConversationArchive(request, new AbortController().signal);
    const meta = JSON.parse(readFileSync(join(dirname(result.path), "meta.json"), "utf8"));
    assert.match(meta.model, /^faux\/reasoner:low:/);
    assert.equal(f.server.requests[0]!.model, "reasoner");
    assert.equal(f.server.requests[0]!.reasoning_effort, "low");
    assert.deepEqual(meta.models, [meta.model]);
    assert.equal(f.server.inputs.length, 2);
  },
);

for (const scope of ["global", "project"] as const)
  test(
    `unreadable ${scope} summary settings reject generation without falling back but allow cached summaries`,
    { timeout: 30000 },
    async (t) => {
      const f = await fixture(t),
        request = f.source("unreadable-settings");
      const settingsPath = join(
        scope === "global" ? request.agentDir : join(request.projectPath, ".pi"),
        "settings.json",
      );
      mkdirSync(dirname(settingsPath), { recursive: true });
      const signal = new AbortController().signal;
      writeFileSync(settingsPath, '{"conversationArchive":');
      await assert.rejects(requestConversationArchive(request, signal), /settings.*unreadable/i);
      assert.equal(f.server.requests.length, 0, "invalid settings must not send requests to a fallback model");
      writeFileSync(settingsPath, JSON.stringify({ conversationArchive: { model: "faux/test" } }));
      const first = await requestConversationArchive(request, signal);
      const before = readFileSync(first.path, "utf8");
      writeFileSync(settingsPath, '{"conversationArchive":');
      assert.equal((await requestConversationArchive(request, signal)).reused, 1);
      writeFileSync(request.sessionPath, readFileSync(request.sessionPath, "utf8").replace("Task 0", "Changed task"));
      await assert.rejects(requestConversationArchive(request, signal), /settings.*unreadable/i);
      assert.equal(f.server.requests.length, 2);
      assert.equal(readFileSync(first.path, "utf8"), before);
    },
  );
