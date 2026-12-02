import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellService, HANGUP_GRACE_MS } from "../src/core/shell-service.js";
import type { IPty } from "node-pty";

/** A shell in a home of its own, as the host opens one for a terminal. */
function openShell() {
  const home = mkdtempSync(join(tmpdir(), "pix-terminal-processes-"));
  const previous = { HOME: process.env.HOME, SHELL: process.env.SHELL };
  let output = "";
  let onExit: () => void;
  const exited = new Promise<void>((resolve) => {
    onExit = resolve;
  });
  const shell = new ShellService(home, (event) => {
    const payload = (event as { payload?: { data?: string; exitCode?: number } }).payload;
    output += payload?.data ?? "";
    if (payload?.exitCode !== undefined) onExit();
  });
  let id: string, pid: number;
  try {
    // A plain sh also works: child-process checks do not need shell integration.
    process.env.HOME = home;
    process.env.SHELL = "/bin/sh";
    ({ id } = shell.create(80, 24));
    pid = shell.terminals.get(id)!.pid;
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return {
    shell,
    id,
    pid,
    home,
    exited,
    output: () => output,
    /** Closes the terminal. A shell that outlives it fails the test instead of parking this process. */
    close: async () => {
      try {
        shell.dispose();
        await settlesWithin(exited, HANGUP_GRACE_MS + 5_000, "The shell outlived the close of its terminal");
      } catch (error) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
        throw error;
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  };
}
type OpenShell = ReturnType<typeof openShell>;

/** Waits for the shell to have run a command. */
async function atPrompt({ shell, id, output }: OpenShell) {
  shell.writeTerminal(
    id,
    process.platform === "win32" ? "Write-Output ('PIx_'+'READY')\r" : "printf 'PIx_%s\\n' READY\r",
  );
  await until(() => output().includes("PIx_READY"));
}

/** Fails instead of never settling. */
function settlesWithin(promise: Promise<unknown>, ms: number, message: string) {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms).unref()),
  ]);
}

async function terminalFixture(
  job: (shell: ShellService, id: string, untilOutput: (text: string) => Promise<void>) => Promise<void>,
) {
  const session = openShell();
  const { shell, id } = session;
  try {
    await atPrompt(session);
    const untilOutput = (text: string) => until(() => session.output().includes(text));
    await job(shell, id, untilOutput);
  } finally {
    await session.close();
  }
}

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for terminal child processes");
}

test("terminal child processes distinguish an idle shell from a foreground command", { timeout: 20000 }, async () => {
  await terminalFixture(async (shell, id) => {
    assert.deepEqual(await shell.terminalWork(), { commands: 0, unknown: 0 });
    shell.writeTerminal(id, process.platform === "win32" ? "ping.exe -n 60 127.0.0.1\r" : "sleep 60\r");
    await until(async () => (await shell.terminalWork()).commands === 1);
    shell.writeTerminal(id, "\x03");
    await until(async () => (await shell.terminalWork()).commands === 0);
    assert.equal((await shell.terminalWork()).unknown, 0);
  });
});

test(
  "a returned prompt still counts live background child processes",
  { skip: process.platform === "win32", timeout: 15000 },
  async () => {
    await terminalFixture(async (shell, id, untilOutput) => {
      try {
        shell.writeTerminal(id, "sleep 60 & printf 'PIx_%s\\n' BACKGROUND\r");
        await untilOutput("PIx_BACKGROUND");
        assert.deepEqual(await shell.terminalWork(), { commands: 1, unknown: 0 });
      } finally {
        shell.writeTerminal(id, "kill %1\r");
        await until(async () => (await shell.terminalWork()).commands === 0);
      }
    });
  },
);

test(
  "shell-only loops are outside the simple child-process check",
  { skip: process.platform === "win32", timeout: 15000 },
  async () => {
    await terminalFixture(async (shell, id, untilOutput) => {
      shell.writeTerminal(id, "printf 'PIx_%s\\n' BUILTIN; while :; do :; done\r");
      await untilOutput("PIx_BUILTIN");
      assert.deepEqual(await shell.terminalWork(), { commands: 0, unknown: 0 });
      shell.writeTerminal(id, "\x03");
    });
  },
);

test("a failed process lookup keeps terminal activity unknown", { timeout: 15000 }, async () => {
  await terminalFixture(async (shell) => {
    const previous = process.env.PATH;
    try {
      process.env.PATH = join(tmpdir(), "pix-missing-process-tools");
      assert.deepEqual(await shell.terminalWork(), { commands: 0, unknown: 1 });
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    }
  });
});

test("terminal close escalates a stubborn Unix shell after the grace period without signalling ConPTY", async (t) => {
  const shell = new ShellService(null, () => {});
  const signals: (string | undefined)[] = [];
  shell.terminals.set("stubborn", {
    pid: process.pid,
    kill: (signal?: string) => {
      signals.push(signal);
    },
  } as unknown as IPty);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal(shell.killTerminal("stubborn"), true);
  assert.deepEqual(signals, [undefined]);
  t.mock.timers.tick(HANGUP_GRACE_MS - 1);
  assert.deepEqual(signals, [undefined]);
  t.mock.timers.tick(1);
  assert.deepEqual(signals, process.platform === "win32" ? [undefined] : [undefined, "SIGKILL"]);
  shell.dispose();
});

test(
  "a shell that exits on its hangup is not signalled again",
  { skip: process.platform === "win32", timeout: 15000 },
  async (t) => {
    const session = openShell();
    try {
      await atPrompt(session);
      const terminal = session.shell.terminals.get(session.id)!;
      const signals: (string | undefined)[] = [];
      const kill = terminal.kill.bind(terminal);
      terminal.kill = (signal) => {
        signals.push(signal);
        kill(signal);
      };
      // Only timers created from here on are mocked, which leaves the escalation's alone.
      t.mock.timers.enable({ apis: ["setTimeout"] });
      session.shell.killTerminal(session.id);
      await session.exited;
      t.mock.timers.tick(HANGUP_GRACE_MS);
      assert.deepEqual(signals, [undefined]);
    } finally {
      await session.close();
    }
  },
);

test(
  "an interrupt that lands with the hangup does not keep a closed terminal alive",
  { skip: process.platform === "win32", timeout: 20000 },
  async () => {
    const session = openShell();
    try {
      await atPrompt(session);
      // bash 3.2, macOS's /bin/sh, abandons its exit when SIGINT lands while it is
      // handling SIGHUP, and then ignores every later signal. Both are pending for
      // the shell at once when a user interrupts and closes in the same instant; a
      // stopped shell is held in exactly that state, whatever the machine's load.
      process.kill(session.pid, "SIGSTOP");
      await new Promise((resolve) => setTimeout(resolve, 30));
      session.shell.killTerminal(session.id);
      process.kill(session.pid, "SIGINT");
      process.kill(session.pid, "SIGCONT");
      await session.close();
    } catch (error) {
      await session.close().catch(() => {});
      throw error;
    }
  },
);

for (const changed of [false, true])
  test(
    `a slow process lookup stays responsive and rejects stale idle results (input=${changed})`,
    { skip: process.platform === "win32" },
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "pix-slow-process-"));
      const previous = process.env.PATH;
      const shell = new ShellService(null, () => {});
      shell.terminals.set("fixture", { pid: process.pid, write() {}, kill() {} } as any);
      writeFileSync(join(directory, "ps"), "#!/bin/sh\n/bin/sleep 0.3\n", { mode: 0o700 });
      let complete = false;
      let lookup: Promise<{ commands: number; unknown: number }> | undefined;
      try {
        process.env.PATH = directory;
        // The lookup's 1.5s budget is a product responsiveness guarantee; a loaded
        // machine can legitimately blow it and take the timeout path, so the
        // classification only counts from a lookup that ran inside the budget.
        for (let attempt = 0; ; attempt++) {
          complete = false;
          lookup = Promise.resolve(shell.terminalWork()).then((result) => {
            complete = true;
            return result;
          });
          if (changed) shell.writeTerminal("fixture", "sleep 60\r");
          await new Promise((resolve) => setTimeout(resolve, 20));
          assert.equal(complete, false, "process inspection must not block input, events or other host requests");
          const result = await lookup;
          if (result.commands === 0 && result.unknown === Number(changed)) break;
          assert.ok(attempt < 3, `process lookup kept hitting its timeout budget: ${JSON.stringify(result)}`);
        }
      } finally {
        await lookup;
        if (previous === undefined) delete process.env.PATH;
        else process.env.PATH = previous;
        shell.dispose();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
