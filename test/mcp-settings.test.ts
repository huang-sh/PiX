import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { bundledCuaDriver } from "../src/core/agent/cua-driver.js";
import { McpSettings } from "../src/core/agent/mcp-settings.js";
import { loginMcpServer, logoutMcpServer, testMcpConnection } from "../src/core/agent/sdk-internals.js";
import { parseRoute, shouldForward } from "../src/shared/contracts.js";
import { isProjectRoute } from "../src/shared/remote-protocol.js";
import { MainController } from "../src/core/controller.js";
import type { Platform } from "../src/core/platform.js";
import { remoteRequestTimeout } from "../src/core/remote/remote-request-timeout.js";

const fixture = resolve("test/fixtures/mcp-server.mjs");
function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pix-mcp-settings-"));
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(project);
  mkdirSync(agentDir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, project, agentDir, settings: new McpSettings(project, agentDir) };
}

test("Cua Driver resolves only the bundled desktop and prepared development binaries", (t) => {
  const { root } = workspace(t);
  const binary = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
  for (const [host, directory] of [
    ["app.asar", join(root, "cua-driver")],
    ["server", join(root, "build", "cua-driver", `${process.platform}-${process.arch}`)],
  ] as const) {
    const core = join(root, host, "dist", "core");
    assert.equal(bundledCuaDriver(core), undefined);
    mkdirSync(directory, { recursive: true });
    const command = join(directory, binary);
    writeFileSync(command, "");
    const driver = bundledCuaDriver(core);
    assert.equal(driver?.name, "cua-driver");
    assert.equal(driver?.source, command);
    assert.ok(driver && "command" in driver.config);
    assert.equal(driver.config.command, command);
    assert.deepEqual(driver.config.args, ["mcp", "--direct"]);
    assert.equal(driver.config.exposure, "codemode");
  }
  assert.equal(bundledCuaDriver(join(root, "remote-version", "dist", "core")), undefined);
});

test("Cua Driver is visible without writing config and yields to disabled or renamed namespaces", async (t) => {
  const { root, agentDir, project } = workspace(t);
  const binary = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
  mkdirSync(join(root, "cua-driver"));
  writeFileSync(join(root, "cua-driver", binary), "");
  const driver = bundledCuaDriver(join(root, "app.asar", "dist", "core"));
  assert.ok(driver);
  const settings = new McpSettings(project, agentDir, driver);
  assert.equal(await settings.bundledDriver(), driver);
  const defaults = await settings.get();
  assert.equal(defaults.global.revision, null);
  assert.equal(defaults.project?.revision, null);
  assert.deepEqual(defaults.servers, [
    {
      name: driver.name,
      source: driver.source,
      scope: "builtin",
      enabled: true,
      exposure: "codemode",
      transport: "stdio",
      oauth: false,
    },
  ]);
  assert.deepEqual((await settings.connectionOptions(driver.name)).entry, driver);
  const disabled = await settings.save({
    scope: "global",
    revision: null,
    text: '{"mcpServers":{"cua-driver":{"command":"cua-driver","enabled":false}}}',
  });
  assert.equal(disabled.servers.length, 1);
  assert.equal(disabled.servers[0]?.enabled, false);
  assert.equal(await settings.bundledDriver(), undefined);
  assert.deepEqual(await testMcpConnection(await settings.connectionOptions(driver.name)), { kind: "disabled" });
  await settings.save({ scope: "global", revision: disabled.global.revision, text: '{"mcpServers":{}}' });
  assert.equal(await settings.bundledDriver(), driver);
  const alternate = await settings.save({
    scope: "project",
    revision: null,
    text: '{"mcpServers":{"cua_driver":{"command":"custom"}}}',
  });
  assert.deepEqual(
    alternate.servers.map((server) => server.name),
    ["cua_driver"],
  );
  assert.equal(await settings.bundledDriver(), undefined);
});

test("MCP config saves validate natively, merge scopes and keep private files", async (t) => {
  const { settings, agentDir } = workspace(t);
  const initial = await settings.get();
  assert.equal(initial.global.revision, null);
  assert.equal(initial.project?.revision, null);
  const global = await settings.save({
    scope: "global",
    revision: null,
    text: JSON.stringify({
      mcpServers: { local: { command: process.execPath, args: [fixture] }, remote: { url: "https://example.com/mcp" } },
    }),
  });
  assert.equal(global.servers.length, 2);
  assert.deepEqual(
    global.servers.map((server) => server.transport),
    ["stdio", "http"],
  );
  if (process.platform !== "win32") assert.equal(statSync(join(agentDir, "mcp.json")).mode & 0o777, 0o600);
  const merged = await settings.save({
    scope: "project",
    revision: null,
    text: JSON.stringify({ mcpServers: { local: { enabled: false, exposure: "direct" } } }),
  });
  assert.equal(merged.servers.find((server) => server.name === "local")?.enabled, false);
  assert.equal(merged.servers.find((server) => server.name === "local")?.scope, "project");
  assert.equal(merged.servers.find((server) => server.name === "local")?.exposure, "direct");
  assert.equal((await settings.connectionOptions("local")).entry.config.enabled, false);
  assert.deepEqual(await testMcpConnection(await settings.connectionOptions("local")), { kind: "disabled" });
  assert.equal(global.servers.find((server) => server.name === "remote")?.oauth, true);
});

test("invalid and stale saves leave the original config intact; corrupt JSON can be repaired explicitly", async (t) => {
  const { settings, agentDir } = workspace(t);
  const saved = await settings.save({
    scope: "global",
    revision: null,
    text: '{"mcpServers":{"demo":{"command":"node"}}}',
  });
  const path = join(agentDir, "mcp.json");
  const original = readFileSync(path, "utf8");
  for (const text of [
    "{",
    "[]",
    '{"mcpServers":[]}',
    '{"mcpServers":{"bad":{"type":"sse","url":"https://example.com/sse"}}}',
    '{"mcpServers":{"demo":{"command":3}}}',
  ]) {
    await assert.rejects(settings.save({ scope: "global", revision: saved.global.revision, text }));
    assert.equal(readFileSync(path, "utf8"), original);
  }
  writeFileSync(path, '{"mcpServers":{},"external":true}');
  await assert.rejects(
    settings.save({ scope: "global", revision: saved.global.revision, text: '{"mcpServers":{}}' }),
    /changed on disk/,
  );
  writeFileSync(path, "{broken");
  const corrupt = await settings.get();
  assert.ok(corrupt.errors.length);
  assert.equal(corrupt.global.text, "{broken");
  await settings.save({ scope: "global", revision: corrupt.global.revision, text: '{"mcpServers":{}}' });
  assert.deepEqual((await settings.get()).errors, []);
});

test("project overrides and auth respect native restrictions, names cannot share namespaces", async (t) => {
  const { settings, agentDir } = workspace(t);
  await settings.save({ scope: "global", revision: null, text: '{"mcpServers":{"a-b":{"command":"node"}}}' });
  for (const text of [
    '{"mcpServers":{"missing":{"enabled":false}}}',
    '{"mcpServers":{"a-b":{"headers":{}}}}',
    '{"mcpServers":{"a_b":{"command":"node"}}}',
    '{"mcpServers":{"secret":{"url":"https://example.com/mcp","auth":{"provider":"openai"}}}}',
  ])
    await assert.rejects(settings.save({ scope: "project", revision: null, text }));
  await assert.rejects(
    new McpSettings(null, agentDir).save({ scope: "project", revision: null, text: '{"mcpServers":{}}' }),
    /Open a project/,
  );
});

test("connection tests discover real stdio tools and close their process; failures remain actionable", async (t) => {
  const { settings, root, project } = workspace(t);
  const record = join(root, "processes.jsonl");
  await settings.save({
    scope: "global",
    revision: null,
    text: JSON.stringify({
      mcpServers: {
        fixture: { command: process.execPath, args: [fixture, "--record", record] },
        broken: { command: join(root, "no-such-command") },
      },
    }),
  });
  const result = await testMcpConnection(await settings.connectionOptions("fixture"));
  assert.equal(result.kind, "connected");
  if (result.kind === "connected")
    assert.deepEqual(
      result.tools.map((tool) => tool.name),
      ["echo", "fail"],
    );
  const events = readFileSync(record, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(events[0].cwd, realpathSync(project));
  assert.equal(events.at(-1).kind, "stop");
  const failed = await testMcpConnection(await settings.connectionOptions("broken"));
  assert.equal(failed.kind, "failed");
  if (failed.kind === "failed") assert.match(failed.message, /no-such-command/);
});

test("MCP routes validate scope and revision, forward to remote hosts and allow sign-in time", () => {
  for (const route of ["mcp.get", "mcp.save", "mcp.test", "mcp.login", "mcp.logout"] as const) {
    assert.equal(isProjectRoute(route), true);
  }
  assert.throws(() => parseRoute("mcp.save", { scope: "app", text: "{}", revision: null }));
  assert.throws(() => parseRoute("mcp.save", { scope: "global", text: "{}" }));
  assert.throws(() => parseRoute("mcp.test", { path: "/arbitrary/config.json" }));
  assert.equal(shouldForward(parseRoute("mcp.get", undefined)), true);
  assert.equal(remoteRequestTimeout("mcp.login"), 0);
});

test("OAuth tests report needs-auth, support pasted redirects, store credentials privately and sign out", async (t) => {
  const { settings, agentDir, root, project } = workspace(t);
  let origin = "";
  const server = createServer(async (request, response) => {
    if (request.url === "/mcp") {
      response.writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${origin}/resource"` }).end();
    } else if (request.url === "/resource" || request.url?.startsWith("/.well-known/oauth-protected-resource")) {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin] }));
    } else if (request.url?.startsWith("/.well-known/oauth-authorization-server") || request.url === "/metadata") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          grant_types_supported: ["authorization_code", "refresh_token"],
        }),
      );
    } else if (request.url === "/register") {
      response
        .writeHead(201, { "Content-Type": "application/json" })
        .end(JSON.stringify({ client_id: "pix-test-client" }));
    } else if (request.url === "/token") {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ access_token: "fixture-access-token", token_type: "Bearer", expires_in: 3600 }));
    } else response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
  await settings.save({
    scope: "global",
    revision: null,
    text: JSON.stringify({
      mcpServers: {
        oauth: {
          url: `${origin}/mcp`,
          oauth: { clientRegistration: "dcr", authServerMetadataUrl: `${origin}/metadata` },
        },
      },
    }),
  });
  const options = await settings.connectionOptions("oauth");
  assert.equal((await testMcpConnection(options)).kind, "needs-auth");
  let authorization: URL | undefined;
  await loginMcpServer({
    ...options,
    signal: AbortSignal.timeout(10_000),
    showAuthorizationUrl: (url) => {
      authorization = url;
    },
    promptForRedirectUrl: async () => {
      assert.ok(authorization);
      const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
      redirect.searchParams.set("code", "fixture-code");
      redirect.searchParams.set("state", authorization.searchParams.get("state")!);
      return redirect.href;
    },
  });
  const authFile = join(agentDir, "mcp-auth.json");
  assert.match(readFileSync(authFile, "utf8"), /fixture-access-token/);
  if (process.platform !== "win32") assert.equal(statSync(authFile).mode & 0o777, 0o600);
  await logoutMcpServer(options);
  assert.doesNotMatch(readFileSync(authFile, "utf8"), /fixture-access-token/);
  await assert.rejects(
    loginMcpServer({
      ...options,
      signal: AbortSignal.timeout(10_000),
      showAuthorizationUrl: () => {},
      promptForRedirectUrl: async () => undefined,
    }),
    /cancel/i,
  );
  const previousHome = process.env.PIX_HOME;
  process.env.PIX_HOME = root;
  let openedUrl = "";
  const platform: Platform = {
    pickProject: async () => undefined,
    pickSession: async () => undefined,
    confirm: async () => false,
    openExternal: async (url) => {
      openedUrl = url;
    },
    openPath: async () => {},
    openWith: async () => {},
    openWithApps: async () => [],
    openWithApp: async () => {},
    showItemInFolder: () => {},
    quit: () => {},
  };
  const controller = new MainController(project, platform, "remote-project");
  try {
    await controller.invoke("mcp.save", {
      scope: "global",
      revision: null,
      text: readFileSync(join(agentDir, "mcp.json"), "utf8"),
    });
    assert.equal(((await controller.invoke("mcp.test", { name: "oauth" })) as { kind: string }).kind, "needs-auth");
    let requested = false;
    controller.onEvent((event) => {
      if (event.type === "ui.request") {
        requested = true;
        assert.equal(event.payload.kind, "oauth");
        assert.equal(event.payload.source, "oauth");
        assert.ok(event.payload.message?.includes("/authorize"));
        controller.dialogs.respond(event.payload.id);
      }
    });
    await assert.rejects(controller.invoke("mcp.login", { name: "oauth" }), /cancel/i);
    assert.equal(requested, true);
    assert.ok(openedUrl.includes("/authorize"));
    assert.deepEqual(controller.dialogs.list(), []);
    await controller.invoke("mcp.logout", { name: "oauth" });
  } finally {
    await controller.closeAll();
    controller.dispose();
    if (previousHome === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previousHome;
  }
});
