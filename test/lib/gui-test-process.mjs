import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

// Own the process before waiting for CDP: failed startup still needs teardown.
export function spawnGuiTest(command, args, options, { timeoutMs = 180_000, graceMs = 1_000 } = {}) {
  const grouped = process.platform !== "win32";
  const child = spawn(command, args, { ...options, detached: grouped });
  // The caller awaits 'spawn'; retain an error listener during teardown too.
  child.on("error", () => {});
  const signalTree = (signal) => {
    if (!child.pid) return;
    if (!grouped) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  const onExit = () => signalTree("SIGKILL");
  const handlers = new Map(
    [
      ["SIGINT", 130],
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ].map(([signal, code]) => [signal, () => void stop().then(() => process.exit(code))]),
  );
  let stopping;
  function stop() {
    return (stopping ??= (async () => {
      clearTimeout(watchdog);
      signalTree("SIGTERM");
      // The leader can exit before its helpers. Kill the remaining group too.
      if (child.pid && grouped) await delay(graceMs);
      signalTree("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      process.off("exit", onExit);
      for (const [signal, handler] of handlers) process.off(signal, handler);
    })());
  }
  process.on("exit", onExit);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  const watchdog = setTimeout(() => {
    console.error(`GUI test exceeded ${timeoutMs}ms; closing its process tree`);
    void stop().then(() => process.exit(1));
  }, timeoutMs);
  watchdog.unref();
  return { child, stop };
}
