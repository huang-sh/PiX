import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const helper = new URL("./lib/gui-test-process.mjs", import.meta.url).href;
const descendant = `process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000);`;
const desktop = `
  const { spawn } = require('node:child_process');
  process.on('SIGTERM', () => {});
  const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}]);
  child.stdout.once('data', data => console.log(JSON.stringify({ child: process.pid, descendant: Number(String(data)) })));
  setInterval(() => {}, 1000);
`;

for (const mode of ["success", "startup-failure", "SIGINT", "SIGTERM", "SIGHUP", "timeout", "exit"]) {
  test(`GUI process cleanup: ${mode}`, { skip: process.platform === "win32", timeout: 10_000 }, async () => {
    const runner = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { spawnGuiTest } from ${JSON.stringify(helper)};
      import { once } from 'node:events';
      const app = spawnGuiTest(process.execPath, ['-e', ${JSON.stringify(desktop)}], {}, { graceMs: 50, timeoutMs: ${mode === "timeout" ? 1000 : 5000} });
      app.child.stdout.pipe(process.stdout);
      await once(app.child.stdout, 'data');
      if (${JSON.stringify(mode)} === 'exit') process.exit(7);
      if (['success', 'startup-failure'].includes(${JSON.stringify(mode)})) {
        try {
          if (${JSON.stringify(mode)} === 'startup-failure') throw new Error('CDP startup failed');
        } catch { process.exitCode = 1; }
        finally { await app.stop(); await app.stop(); }
      }
    `,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const exited = once(runner, "exit");
    let pids;
    try {
      let output = "";
      for await (const chunk of runner.stdout) {
        output += chunk;
        if (output.includes("\n")) {
          pids = JSON.parse(output.trim());
          break;
        }
      }
      assert.ok(pids, "fixture must launch both processes");
      if (mode.startsWith("SIG")) runner.kill(mode);
      const [code] = await exited;
      const expected = {
        success: 0,
        "startup-failure": 1,
        SIGINT: 130,
        SIGTERM: 143,
        SIGHUP: 129,
        timeout: 1,
        exit: 7,
      };
      assert.equal(code, expected[mode]);
      for (const pid of Object.values(pids)) {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0);
          } catch (error) {
            if (error.code === "ESRCH") break;
            throw error;
          }
          await delay(25);
        }
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      }
    } finally {
      runner.kill("SIGKILL");
      for (const pid of Object.values(pids ?? {})) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
  });
}

test("GUI process cleanup after spawn failure", async () => {
  const { spawnGuiTest } = await import("./lib/gui-test-process.mjs");
  const before = process.listenerCount("SIGTERM");
  const app = spawnGuiTest("/nonexistent/pix-test-electron", [], {});
  try {
    await assert.rejects(once(app.child, "spawn"), { code: "ENOENT" });
  } finally {
    await app.stop();
  }
  assert.equal(process.listenerCount("SIGTERM"), before);
});
