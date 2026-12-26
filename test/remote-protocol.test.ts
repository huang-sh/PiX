import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { desktopRoutes, parseRoute, runsOnHost } from "../src/shared/contracts.js";
import { isProjectRoute, PIX_HOST_VERSION } from "../src/shared/remote-protocol.js";

test("desktop, remote host and package locks share the product version", () => {
  for (const path of ["package.json", "package-lock.json", "server/package.json", "server/package-lock.json"]) {
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(manifest.version, PIX_HOST_VERSION, path);
    if (manifest.packages) assert.equal(manifest.packages[""].version, PIX_HOST_VERSION, `${path} root package`);
  }
});

test("remote host exposes project operations and host lifecycle RPCs", () => {
  for (const route of [
    "workspace.read",
    "workspace.directories",
    "workspace.open",
    "terminal.create",
    "terminal.write",
    "agent.control",
    "session.prepare",
    "session.stop",
    "memory.indexes",
    "memory.read",
    "ui.pending",
    "ui.respond",
    "settings.update",
    "host.activity",
    "host.delegate",
    "host.shutdown",
  ])
    assert.equal(isProjectRoute(route), true, route);
});

test("local host execution and remote exposure are independent", () => {
  assert.equal(runsOnHost(parseRoute("pixie.send", { text: "hello" })), true);
  assert.equal(Object.hasOwn(desktopRoutes, "host.delegate"), false);
  for (const route of Object.keys(desktopRoutes).filter((route) => route.startsWith("pixie.")))
    assert.equal(isProjectRoute(route), false, route);
  for (const route of [
    "app.bootstrap",
    "app.quit",
    "layout.save",
    "session.import",
    "usage.balances",
    "remote.openProject",
    "ssh.connect",
    "wsl.connect",
    "constructor",
    "__proto__",
    null,
  ])
    assert.equal(isProjectRoute(route), false, String(route));
});
