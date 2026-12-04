import childProcess, { type SpawnOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

export function useSshShim(t: TestContext, script: string) {
  const spawn = childProcess.spawn;
  const mocked = t.mock.method(childProcess, "spawn", ((
    command: string,
    args: readonly string[] = [],
    options: SpawnOptions = {},
  ) =>
    command === "ssh"
      ? spawn(process.execPath, [script, ...args], options)
      : spawn(command, args, options)) as typeof spawn);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}
